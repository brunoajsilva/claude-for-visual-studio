using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Cli;
using ClaudeForVisualStudio.Infrastructure;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>What a session needs from the context panel when it starts.</summary>
    internal sealed class ContextLaunch
    {
        /// <summary>Extra CLI arguments (empty when the solution has no context files).</summary>
        public List<string> Arguments { get; } = new List<string>();

        /// <summary>Something the user should know, shown in the session; null when everything is fine.</summary>
        public string Warning { get; set; }
    }

    /// <summary>
    /// Context files for Claude Code, managed from the Context panel.
    /// <list type="bullet">
    /// <item>Solution files are stored in <see cref="ContextStore"/> and passed to each session of that solution with
    /// <c>--append-system-prompt-file</c>, so they also work in print mode, where Claude Code cannot ask to approve imports.</item>
    /// <item>Global files are <c>@path</c> imports in <c>~/.claude/rules/claude-vs-shared.md</c>, which Claude Code loads
    /// in every project and in the terminal without any approval.</item>
    /// <item>Existing rules in <c>~/.claude/rules</c> can be turned off by moving them to <c>~/.claude/rules-disabled</c>.</item>
    /// </list>
    /// The user's own files are never edited or deleted, except a rule the user explicitly deletes in the panel.
    /// </summary>
    internal static class ContextService
    {
        public const string ManagedHeader = "<!-- Managed by Claude Code for Visual Studio. Edit through the Context panel. -->";

        private const int MaxContextBytes = 256 * 1024;
        private static readonly ConcurrentDictionary<string, string> SessionFiles = new ConcurrentDictionary<string, string>();
        private static int _staleCleaned;

        private static string UserProfile => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        public static string ClaudeHome => Path.Combine(UserProfile, ".claude");

        public static string RulesFolder => Path.Combine(ClaudeHome, "rules");

        public static string DisabledRulesFolder => Path.Combine(ClaudeHome, "rules-disabled");

        public static string SharedFile => Path.Combine(RulesFolder, "claude-vs-shared.md");

        private static string TempFolder => Path.Combine(Path.GetTempPath(), "ClaudeForVisualStudio");

        // ---------- Listing ----------

        public static JObject List(string solutionRoot)
        {
            var solution = new JArray(ContextStore.GetFiles(solutionRoot).Select(Describe));
            var global = new JArray(ReadSharedEntries().Select(Describe));

            var files = 0;
            var tokens = 0;
            foreach (var item in solution.Concat(global).OfType<JObject>())
            {
                if ((bool)item["exists"])
                {
                    files++;
                    tokens += (int)item["tokens"];
                }
            }

            return new JObject
            {
                ["solution"] = solution,
                ["global"] = global,
                ["rules"] = ListRules(),
                ["cli"] = ListFilesLoadedByCli(solutionRoot),
                ["sharedFile"] = SharedFile,
                ["totals"] = new JObject { ["files"] = files, ["tokens"] = tokens },
            };
        }

        private static JObject Describe(string path)
        {
            var item = new JObject
            {
                ["path"] = path,
                ["name"] = Path.GetFileName(path),
                ["dir"] = Path.GetDirectoryName(path) ?? string.Empty,
                ["exists"] = false,
                ["bytes"] = 0,
                ["tokens"] = 0,
                ["imports"] = 0,
                ["missingImports"] = 0,
            };

            try
            {
                if (!File.Exists(path))
                {
                    return item;
                }

                var resolved = ImportResolver.Resolve(path);
                item["exists"] = true;
                item["bytes"] = new FileInfo(path).Length;
                item["tokens"] = EstimateTokens(resolved.Text);
                item["imports"] = resolved.Imported.Count;
                item["missingImports"] = resolved.Missing.Count;
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is ArgumentException || ex is NotSupportedException)
            {
                item["exists"] = false; // unreadable files are shown like missing ones
            }

            return item;
        }

        /// <summary>A rough token count (about four characters per token), good enough to show the weight of a file.</summary>
        private static int EstimateTokens(string text) => (text.Length + 3) / 4;

        private static JArray ListRules()
        {
            var rules = new List<JObject>();
            AddRules(rules, RulesFolder, enabled: true);
            AddRules(rules, DisabledRulesFolder, enabled: false);
            return new JArray(rules.OrderBy(r => (string)r["name"], StringComparer.OrdinalIgnoreCase));
        }

        private static void AddRules(List<JObject> rules, string folder, bool enabled)
        {
            if (!Directory.Exists(folder))
            {
                return;
            }

            IEnumerable<string> files;
            try
            {
                files = Directory.EnumerateFiles(folder, "*.md", SearchOption.AllDirectories).ToList();
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                return;
            }

            foreach (var file in files)
            {
                if (enabled && string.Equals(file, SharedFile, StringComparison.OrdinalIgnoreCase))
                {
                    continue; // the managed file is shown as the Global section
                }

                var item = Describe(file);
                item["name"] = PathUtilities.ToDisplay(file.Substring(folder.TrimEnd('\\').Length + 1));
                item["enabled"] = enabled;
                rules.Add(item);
            }
        }

        /// <summary>Files Claude Code loads by itself; shown read-only so the user sees the whole picture.</summary>
        private static JArray ListFilesLoadedByCli(string solutionRoot)
        {
            var list = new JArray();
            void AddIfExists(string path, string kind)
            {
                if (File.Exists(path))
                {
                    list.Add(new JObject { ["path"] = path, ["name"] = Path.GetFileName(path), ["kind"] = kind });
                }
            }

            AddIfExists(Path.Combine(ClaudeHome, "CLAUDE.md"), "user");
            if (string.IsNullOrWhiteSpace(solutionRoot))
            {
                return list;
            }

            var projectFile = Path.Combine(solutionRoot, "CLAUDE.md");
            AddIfExists(projectFile, "project");
            AddIfExists(Path.Combine(solutionRoot, ".claude", "CLAUDE.md"), "project");
            AddIfExists(Path.Combine(solutionRoot, "CLAUDE.local.md"), "local");

            if (File.Exists(projectFile))
            {
                try
                {
                    foreach (var imported in ImportResolver.Resolve(projectFile).Imported)
                    {
                        AddIfExists(imported, "import");
                    }
                }
                catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
                {
                    // An unreadable CLAUDE.md simply shows without its imports.
                }
            }

            return list;
        }

        // ---------- Files per solution and global ----------

        public static JObject Add(string scope, IList<string> paths, string solutionRoot)
        {
            var full = new List<string>();
            foreach (var path in paths.Where(p => !string.IsNullOrWhiteSpace(p)))
            {
                if (!File.Exists(path))
                {
                    throw new FileNotFoundException("File not found: " + path);
                }

                full.Add(Path.GetFullPath(path));
            }

            if (scope == "global")
            {
                foreach (var path in full)
                {
                    if (path.StartsWith("\\\\", StringComparison.Ordinal) && !path.StartsWith("\\\\wsl$", StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException("Claude Code does not follow imports on network paths. Copy the file to a local folder first: " + path);
                    }
                }

                var entries = ReadSharedEntries();
                foreach (var path in full)
                {
                    if (!entries.Contains(path, StringComparer.OrdinalIgnoreCase))
                    {
                        entries.Add(path);
                    }
                }

                WriteSharedEntries(entries);
            }
            else if (scope == "solution")
            {
                var files = ContextStore.GetFiles(solutionRoot);
                foreach (var path in full)
                {
                    if (!files.Contains(path, StringComparer.OrdinalIgnoreCase))
                    {
                        files.Add(path);
                    }
                }

                ContextStore.SetFiles(solutionRoot, files);
            }
            else
            {
                throw new ArgumentException("Unknown scope: " + scope);
            }

            return List(solutionRoot);
        }

        public static JObject Remove(string scope, string path, string solutionRoot)
        {
            if (scope == "global")
            {
                var entries = ReadSharedEntries();
                entries.RemoveAll(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase));
                WriteSharedEntries(entries);
            }
            else if (scope == "solution")
            {
                var files = ContextStore.GetFiles(solutionRoot);
                files.RemoveAll(p => string.Equals(p, path, StringComparison.OrdinalIgnoreCase));
                ContextStore.SetFiles(solutionRoot, files);
            }
            else
            {
                throw new ArgumentException("Unknown scope: " + scope);
            }

            return List(solutionRoot);
        }

        private static List<string> ReadSharedEntries()
        {
            var entries = new List<string>();
            if (!File.Exists(SharedFile))
            {
                return entries;
            }

            try
            {
                foreach (var line in File.ReadAllLines(SharedFile))
                {
                    var trimmed = line.Trim();
                    if (trimmed.StartsWith("- @", StringComparison.Ordinal) && trimmed.Length > 3)
                    {
                        entries.Add(trimmed.Substring(3).Replace("\\ ", " ").Replace('/', '\\'));
                    }
                }
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                // Treated as empty; the next successful write recreates the file.
            }

            return entries;
        }

        private static bool IsManagedSharedFile()
        {
            if (!File.Exists(SharedFile))
            {
                return true; // nothing there yet: the extension may create it
            }

            var first = File.ReadLines(SharedFile).FirstOrDefault(l => l.Trim().Length > 0);
            return first != null && first.Trim() == ManagedHeader;
        }

        private static void WriteSharedEntries(List<string> entries)
        {
            if (!IsManagedSharedFile())
            {
                throw new InvalidOperationException(SharedFile + " already exists and was not created by this extension. Rename or remove it first.");
            }

            if (entries.Count == 0)
            {
                if (File.Exists(SharedFile))
                {
                    File.Delete(SharedFile);
                }

                return;
            }

            var text = new StringBuilder();
            text.Append(ManagedHeader).Append("\n\n");
            foreach (var entry in entries)
            {
                // Forward slashes work on Windows and keep "\ " free to mean an escaped space, as Claude Code expects.
                text.Append("- @").Append(PathUtilities.ToDisplay(entry).Replace(" ", "\\ ")).Append('\n');
            }

            Directory.CreateDirectory(RulesFolder);
            File.WriteAllText(SharedFile, text.ToString(), new UTF8Encoding(false));
        }

        // ---------- Existing rules ----------

        public static JObject SetRuleEnabled(string path, bool enabled, string solutionRoot)
        {
            var from = enabled ? DisabledRulesFolder : RulesFolder;
            var to = enabled ? RulesFolder : DisabledRulesFolder;
            RequireInside(path, from);
            RequireNotShared(path);

            var relative = Path.GetFullPath(path).Substring(Path.GetFullPath(from).TrimEnd('\\').Length + 1);
            var target = Path.Combine(to, relative);
            if (File.Exists(target))
            {
                throw new InvalidOperationException("A rule with the same name already exists in " + to);
            }

            Directory.CreateDirectory(Path.GetDirectoryName(target));
            File.Move(path, target);
            return List(solutionRoot);
        }

        public static JObject DeleteRule(string path, string solutionRoot)
        {
            RequireNotShared(path);
            var full = Path.GetFullPath(path);
            if (!IsInside(full, RulesFolder) && !IsInside(full, DisabledRulesFolder))
            {
                throw new InvalidOperationException("Only rules inside ~/.claude/rules can be deleted here.");
            }

            File.Delete(full);
            return List(solutionRoot);
        }

        private static void RequireNotShared(string path)
        {
            if (string.Equals(Path.GetFullPath(path), Path.GetFullPath(SharedFile), StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("This file is managed by the Global section of the Context panel.");
            }
        }

        private static void RequireInside(string path, string folder)
        {
            if (!IsInside(Path.GetFullPath(path), folder) || !File.Exists(path))
            {
                throw new InvalidOperationException("The file is not in " + folder);
            }
        }

        private static bool IsInside(string fullPath, string folder) =>
            fullPath.StartsWith(Path.GetFullPath(folder).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);

        // ---------- File picker ----------

        /// <summary>Native multi-select file dialog. Must run on the UI thread.</summary>
        public static JObject PickFiles(string title)
        {
            using (var dialog = new System.Windows.Forms.OpenFileDialog
            {
                Title = string.IsNullOrWhiteSpace(title) ? "Choose context files" : title,
                Multiselect = true,
                CheckFileExists = true,
                Filter = "Markdown and text (*.md;*.markdown;*.txt)|*.md;*.markdown;*.txt|All files (*.*)|*.*",
            })
            {
                var chosen = dialog.ShowDialog() == System.Windows.Forms.DialogResult.OK;
                return new JObject { ["paths"] = chosen ? JArray.FromObject(dialog.FileNames) : new JArray() };
            }
        }

        // ---------- Sessions ----------

        /// <summary>
        /// Writes the solution's context files into one temporary file and returns the CLI arguments that load it.
        /// Never throws: a problem becomes <see cref="ContextLaunch.Warning"/> and the session starts without the context.
        /// </summary>
        public static async Task<ContextLaunch> PrepareSessionAsync(string sessionId, string solutionRoot, CliInfo cli, string extraArguments)
        {
            var launch = new ContextLaunch();
            try
            {
                var files = ContextStore.GetFiles(solutionRoot);
                if (files.Count == 0)
                {
                    return launch;
                }

                if (!string.IsNullOrEmpty(extraArguments) && extraArguments.IndexOf("--append-system-prompt-file", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    launch.Warning = "The extra arguments in Tools > Options already pass --append-system-prompt-file, so the context files from the Context panel were not added.";
                    return launch;
                }

                var path = await Task.Run(() => BuildSessionFile(sessionId, files, launch));
                if (path == null)
                {
                    return launch;
                }

                SessionFiles[sessionId] = path;
                launch.Arguments.Add("--append-system-prompt-file");
                launch.Arguments.Add(path);

                var version = await CliVersion.GetAsync(cli, solutionRoot);
                if (CliVersion.AtLeast(version, 2, 1, 261))
                {
                    launch.Arguments.Add("--append-subagent-system-prompt-file");
                    launch.Arguments.Add(path);
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                launch.Arguments.Clear();
                launch.Warning = "The context files could not be prepared: " + ex.Message;
            }

            return launch;
        }

        private static string BuildSessionFile(string sessionId, List<string> files, ContextLaunch launch)
        {
            CleanupStale();

            var text = new StringBuilder();
            text.Append("# Additional context\n\nThe user added the files below in the Visual Studio extension. Follow them like project instructions.\n");

            var included = 0;
            var notFound = 0;
            var missingImports = 0;
            foreach (var file in files)
            {
                if (!File.Exists(file))
                {
                    notFound++;
                    continue;
                }

                var resolved = ImportResolver.Resolve(file);
                missingImports += resolved.Missing.Count;
                text.Append('\n').Append(resolved.Text);
                included++;
            }

            var warnings = new List<string>();
            if (notFound > 0)
            {
                warnings.Add(notFound + " context file(s) were not found and were skipped.");
            }

            if (missingImports > 0)
            {
                warnings.Add(missingImports + " import(s) inside the context files were not found.");
            }

            var bytes = new UTF8Encoding(false).GetBytes(text.ToString());
            if (included == 0)
            {
                launch.Warning = string.Join(" ", warnings);
                return null;
            }

            if (bytes.Length > MaxContextBytes)
            {
                launch.Warning = "The context files add up to more than 256 KB, so none of them were added. Remove some in the Context panel.";
                return null;
            }

            Directory.CreateDirectory(TempFolder);
            var path = Path.Combine(TempFolder, "ctx-" + SafeFileName(sessionId) + ".md");
            File.WriteAllBytes(path, bytes);
            launch.Warning = warnings.Count == 0 ? null : string.Join(" ", warnings);
            return path;
        }

        /// <summary>Deletes the temporary context file of a session that ended.</summary>
        public static void CleanupSession(string sessionId)
        {
            if (sessionId != null && SessionFiles.TryRemove(sessionId, out var path))
            {
                DeleteQuietly(path);
            }
        }

        private static void CleanupStale()
        {
            if (System.Threading.Interlocked.Exchange(ref _staleCleaned, 1) == 1 || !Directory.Exists(TempFolder))
            {
                return;
            }

            try
            {
                foreach (var file in Directory.EnumerateFiles(TempFolder, "ctx-*.md"))
                {
                    if (File.GetLastWriteTimeUtc(file) < DateTime.UtcNow.AddDays(-1))
                    {
                        DeleteQuietly(file);
                    }
                }
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                // Leftover temporary files are harmless.
            }
        }

        private static string SafeFileName(string id) =>
            new string((id ?? "session").Select(c => char.IsLetterOrDigit(c) || c == '-' || c == '_' ? c : '_').ToArray());

        private static void DeleteQuietly(string path)
        {
            try
            {
                File.Delete(path);
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                // Removed by the stale-file cleanup on a later start.
            }
        }
    }
}
