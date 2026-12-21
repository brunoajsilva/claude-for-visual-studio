using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Infrastructure;
using EnvDTE80;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>The solution folder, the file index used by @-mentions, and git worktrees for isolated sessions.</summary>
    internal sealed class WorkspaceService
    {
        private const int MaxIndexedFiles = 30_000;
        private const int MaxSearchResults = 30;
        private static readonly TimeSpan IndexLifetime = TimeSpan.FromSeconds(30);

        private static readonly HashSet<string> IgnoredDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".git", ".vs", ".idea", "bin", "obj", "node_modules", "packages", "TestResults", ".claude-worktrees", "artifacts", "dist", ".nuget",
        };

        private static readonly string[] WorktreeAdjectives = { "agile", "brisk", "calm", "clear", "keen", "lucid", "quiet", "sharp", "steady", "swift" };
        private static readonly string[] WorktreeNouns = { "beacon", "bridge", "compass", "harbor", "lantern", "meadow", "river", "spark", "summit", "trail" };

        private readonly object _indexLock = new object();
        private EnvDTE.SolutionEvents _solutionEvents; // must be kept alive, or DTE stops raising the events
        private List<string> _indexedFiles = new List<string>();
        private string _indexedRoot;
        private DateTime _indexedAt = DateTime.MinValue;
        private Task _indexing;

        private WorkspaceService()
        {
        }

        /// <summary>Raised on the UI thread when a solution is opened or closed.</summary>
        public event Action Changed;

        public static WorkspaceService Instance { get; } = new WorkspaceService();

        public void Start()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_solutionEvents != null || !(Package.GetGlobalService(typeof(EnvDTE.DTE)) is DTE2 dte))
            {
                return;
            }

            _solutionEvents = dte.Events.SolutionEvents;
            _solutionEvents.Opened += OnSolutionChanged;
            _solutionEvents.AfterClosing += OnSolutionChanged;
        }

        /// <summary>The working folder: the folder of the .sln, or the folder opened with "Open Folder".</summary>
        public string GetRoot()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                if (Package.GetGlobalService(typeof(SVsSolution)) is IVsSolution solution &&
                    solution.GetSolutionInfo(out var directory, out _, out _) == 0 &&
                    !string.IsNullOrEmpty(directory))
                {
                    return directory.TrimEnd('\\', '/');
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // The solution is loading or closing; fall back to the user folder.
            }

            return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        }

        public string GetSolutionName()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var fullName = (Package.GetGlobalService(typeof(EnvDTE.DTE)) as DTE2)?.Solution?.FullName;
            return string.IsNullOrEmpty(fullName) ? Path.GetFileName(GetRoot()) : Path.GetFileNameWithoutExtension(fullName);
        }

        /// <summary>Files matching <paramref name="query"/> for @-mentions, best matches first.</summary>
        public async Task<JArray> SearchFilesAsync(string root, string query)
        {
            await EnsureIndexAsync(root);
            List<string> files;
            lock (_indexLock)
            {
                files = _indexedFiles;
            }

            query = (query ?? string.Empty).Replace('/', '\\').Trim();
            IEnumerable<string> matches;
            if (query.Length == 0)
            {
                matches = files.Take(MaxSearchResults);
            }
            else
            {
                var lowerQuery = query.ToLowerInvariant();
                matches = files
                    .Select(f => new { File = f, Score = Score(f, lowerQuery) })
                    .Where(x => x.Score > 0)
                    .OrderByDescending(x => x.Score)
                    .ThenBy(x => x.File.Length)
                    .Take(MaxSearchResults)
                    .Select(x => x.File);
            }

            return new JArray(matches.Select(relative => new JObject { ["path"] = Path.Combine(root, relative), ["rel"] = relative }));
        }

        /// <summary>
        /// Creates a git worktree on a new "claude/&lt;name&gt;" branch, so a session can change code
        /// in parallel with others without conflicts.
        /// </summary>
        public async Task<JObject> CreateWorktreeAsync(string workingDirectory, string configuredRoot)
        {
            var repositoryRoot = (await GitService.RunGitAsync(workingDirectory, "rev-parse --show-toplevel")).Replace('/', '\\');
            var random = new Random();
            var name = $"{WorktreeAdjectives[random.Next(WorktreeAdjectives.Length)]}-{WorktreeNouns[random.Next(WorktreeNouns.Length)]}-{random.Next(100, 999)}";
            var baseDirectory = !string.IsNullOrWhiteSpace(configuredRoot)
                ? Environment.ExpandEnvironmentVariables(configuredRoot)
                : Path.Combine(Path.GetDirectoryName(repositoryRoot) ?? repositoryRoot, Path.GetFileName(repositoryRoot) + ".claude-worktrees");
            Directory.CreateDirectory(baseDirectory);

            var path = Path.Combine(baseDirectory, name);
            var branch = "claude/" + name;
            await GitService.RunGitAsync(repositoryRoot, $"worktree add -b {branch} {ProcessRunner.Quote(path)}");

            // Start the session in the same sub-folder the solution lives in.
            var relative = PathUtilities.MakeRelative(workingDirectory, repositoryRoot);
            var sessionDirectory = relative != workingDirectory && !string.IsNullOrEmpty(relative) ? Path.Combine(path, relative) : path;
            return new JObject
            {
                ["path"] = Directory.Exists(sessionDirectory) ? sessionDirectory : path,
                ["branch"] = branch,
                ["repo"] = repositoryRoot,
            };
        }

        /// <summary>Opens Explorer with the file selected. A missing file is an error the page shows.</summary>
        public static void RevealInExplorer(string path)
        {
            if (string.IsNullOrWhiteSpace(path))
            {
                throw new ArgumentException("No file given.");
            }

            var full = Path.GetFullPath(path);
            if (!File.Exists(full))
            {
                throw new FileNotFoundException("File not found: " + full);
            }

            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"), "/select,\"" + full + "\"") { UseShellExecute = true })?.Dispose();
        }

        /// <summary>Opens an http(s) URL in the default browser. Other schemes are ignored.</summary>
        public static void OpenExternal(string url)
        {
            if (string.IsNullOrEmpty(url) ||
                !(url.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || url.StartsWith("http://", StringComparison.OrdinalIgnoreCase)))
            {
                return;
            }

            try
            {
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // No browser registered, or the URL is malformed.
            }
        }

        private static int Score(string relativePath, string lowerQuery)
        {
            var lower = relativePath.ToLowerInvariant();
            var name = Path.GetFileName(lower);
            if (name == lowerQuery)
            {
                return 1000;
            }

            if (name.StartsWith(lowerQuery, StringComparison.Ordinal))
            {
                return 800 - name.Length;
            }

            if (name.Contains(lowerQuery))
            {
                return 600 - name.Length;
            }

            if (lower.Contains(lowerQuery))
            {
                return 400 - (lower.Length / 4);
            }

            // Subsequence match, e.g. "ordsvc" -> OrderService.cs
            var matched = 0;
            foreach (var ch in name)
            {
                if (matched < lowerQuery.Length && ch == lowerQuery[matched])
                {
                    matched++;
                }
            }

            return matched == lowerQuery.Length ? 200 - name.Length : 0;
        }

        private static void Walk(string root, string directory, List<string> files)
        {
            if (files.Count >= MaxIndexedFiles)
            {
                return;
            }

            try
            {
                foreach (var file in Directory.EnumerateFiles(directory))
                {
                    files.Add(file.Substring(root.Length).TrimStart('\\'));
                    if (files.Count >= MaxIndexedFiles)
                    {
                        return;
                    }
                }

                foreach (var child in Directory.EnumerateDirectories(directory))
                {
                    var name = Path.GetFileName(child);
                    if (!IgnoredDirectories.Contains(name) && !name.StartsWith(".", StringComparison.Ordinal))
                    {
                        Walk(root, child, files);
                    }
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Skip folders we cannot read or that disappeared while walking.
            }
        }

        private void OnSolutionChanged()
        {
            _indexedAt = DateTime.MinValue;
            Changed?.Invoke();
        }

        private Task EnsureIndexAsync(string root)
        {
            lock (_indexLock)
            {
                var hasIndexForRoot = _indexedRoot == root && _indexedFiles.Count > 0;
                if (_indexedRoot == root && DateTime.UtcNow - _indexedAt < IndexLifetime)
                {
                    return Task.CompletedTask;
                }

                if (_indexing == null || _indexing.IsCompleted)
                {
                    _indexing = Task.Run(() =>
                    {
                        var files = new List<string>();
                        Walk(root, root, files);
                        lock (_indexLock)
                        {
                            _indexedFiles = files;
                            _indexedRoot = root;
                            _indexedAt = DateTime.UtcNow;
                        }
                    });
                }

                // Refresh in the background and answer from the previous index when there is one.
                return hasIndexForRoot ? Task.CompletedTask : _indexing;
            }
        }
    }
}
