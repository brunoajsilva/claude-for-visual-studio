using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Cli;
using ClaudeForVisualStudio.Infrastructure;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>Commit, push and pull requests (Azure DevOps through az, GitHub through gh) from the Claude window.</summary>
    internal static class GitService
    {
        private const int MaxDiffLength = 60_000;
        private static readonly string[] FallbackDefaultBranches = { "develop", "main", "master" };

        private enum HostingProvider
        {
            Other,
            AzureDevOps,
            GitHub,
        }

        /// <summary>Runs git and returns trimmed stdout; throws with git's error message on failure.</summary>
        public static async Task<string> RunGitAsync(string workingDirectory, string arguments, int timeoutMs = 120_000)
        {
            var result = await ProcessRunner.RunAsync("git", arguments, workingDirectory, null, timeoutMs);
            if (!result.Succeeded)
            {
                throw new InvalidOperationException(result.Summary() is var summary && summary.Length > 0 ? summary : $"git {arguments} failed.");
            }

            return result.Output.TrimEnd();
        }

        /// <summary>Repository state for the commit and pull request dialog.</summary>
        public static async Task<JObject> GetStatusAsync(string workingDirectory, bool fetch)
        {
            var root = await RunGitAsync(workingDirectory, "rev-parse --show-toplevel");
            if (fetch)
            {
                await TryGitAsync(root, "fetch --prune --quiet", 20_000); // keeps the branch list current; offline is fine
            }

            var branch = await RunGitAsync(root, "rev-parse --abbrev-ref HEAD");
            var remote = await TryGitAsync(root, "remote get-url origin") ?? string.Empty;
            var remoteHead = await TryGitAsync(root, "symbolic-ref --short refs/remotes/origin/HEAD");
            var remoteBranches = ParseRemoteBranches(await TryGitAsync(root, "branch -r --format=%(refname:short)"));
            var defaultBranch = remoteHead != null && remoteHead.StartsWith("origin/", StringComparison.Ordinal)
                ? remoteHead.Substring("origin/".Length)
                : FallbackDefaultBranches.FirstOrDefault(remoteBranches.Contains);
            var ahead = await TryGitAsync(root, "rev-list --count @{u}..HEAD");

            return new JObject
            {
                ["repo"] = root.Replace('/', '\\'),
                ["branch"] = branch,
                ["remote"] = remote,
                ["provider"] = ProviderName(DetectProvider(remote)),
                ["defaultBranch"] = defaultBranch,
                ["remoteBranches"] = new JArray(remoteBranches.OrderBy(b => b == defaultBranch ? 0 : 1).ThenBy(b => b, StringComparer.Ordinal)),
                ["hasUpstream"] = ahead != null,
                ["ahead"] = int.TryParse(ahead, out var count) ? count : 0,
                ["files"] = await GetChangedFilesAsync(root),
            };
        }

        /// <summary>
        /// Asks Claude (a one-shot "claude -p") for a commit message and a pull request title and description,
        /// following the style of the repository's recent commits.
        /// </summary>
        public static async Task<JObject> SuggestMessagesAsync(string workingDirectory, string sessionContext, CliInfo cli)
        {
            var root = await RunGitAsync(workingDirectory, "rev-parse --show-toplevel");
            var diff = (await TryGitAsync(root, "diff HEAD --stat") ?? string.Empty) + "\n\n" + (await TryGitAsync(root, "diff HEAD") ?? string.Empty);
            if (diff.Length > MaxDiffLength)
            {
                diff = diff.Substring(0, MaxDiffLength) + "\n[diff truncated]";
            }

            var untracked = await TryGitAsync(root, "ls-files --others --exclude-standard") ?? string.Empty;
            var recentSubjects = await TryGitAsync(root, "log -8 --pretty=format:%s") ?? string.Empty;

            var prompt = new StringBuilder()
                .AppendLine("Write a git commit message and a pull request title and description for the changes below.")
                .AppendLine("Follow the language and style of the recent commit subjects (if they are in Portuguese, write in Portuguese).")
                .AppendLine("The commit subject must be at most 72 characters. The PR description should explain what changed and why, in short markdown (a summary and a bullet list), and how it was verified if known.")
                .AppendLine("Reply with ONLY a JSON object, no code fences: {\"commit\": \"subject\\n\\nbody\", \"title\": \"...\", \"description\": \"...\"}")
                .AppendLine();
            if (!string.IsNullOrWhiteSpace(sessionContext))
            {
                prompt.AppendLine("What the developer asked for in this session:").AppendLine(sessionContext).AppendLine();
            }

            prompt.AppendLine("Recent commit subjects:").AppendLine(recentSubjects).AppendLine();
            if (!string.IsNullOrWhiteSpace(untracked))
            {
                prompt.AppendLine("New files:").AppendLine(untracked).AppendLine();
            }

            prompt.AppendLine("Diff:").Append(diff);

            var result = await ProcessRunner.RunAsync(cli.Path, "-p --output-format text", root, prompt.ToString(), 180_000);
            if (!result.Succeeded)
            {
                throw new InvalidOperationException("Claude could not write the message: " + result.Summary(4));
            }

            var text = result.Output.Trim();
            var json = Regex.Match(text, @"\{[\s\S]*\}");
            if (!json.Success)
            {
                return new JObject { ["commit"] = text, ["title"] = text.Split('\n')[0], ["description"] = string.Empty };
            }

            JObject parsed;
            try
            {
                parsed = JObject.Parse(json.Value);
            }
            catch (Newtonsoft.Json.JsonException)
            {
                return new JObject { ["commit"] = text, ["title"] = text.Split('\n')[0], ["description"] = string.Empty };
            }

            return new JObject
            {
                ["commit"] = (string)parsed["commit"] ?? string.Empty,
                ["title"] = (string)parsed["title"] ?? string.Empty,
                ["description"] = (string)parsed["description"] ?? string.Empty,
            };
        }

        /// <summary>Stages everything and commits, optionally on a new branch first.</summary>
        public static async Task<JObject> CommitAsync(string workingDirectory, string message, string newBranch)
        {
            if (string.IsNullOrWhiteSpace(message))
            {
                throw new ArgumentException("The commit message is empty.");
            }

            var root = await RunGitAsync(workingDirectory, "rev-parse --show-toplevel");
            if (!string.IsNullOrWhiteSpace(newBranch))
            {
                if (!Regex.IsMatch(newBranch, @"^[\w.][\w.\-/]*\z"))
                {
                    throw new ArgumentException("Branch names can only contain letters, digits, '.', '-', '_' and '/', and cannot start with '-' or '/'.");
                }

                await RunGitAsync(root, "switch -c " + newBranch);
            }

            await RunGitAsync(root, "add -A");
            var messageFile = WriteTempFile("commit-message.txt", message.Replace("\r\n", "\n"));
            try
            {
                await RunGitAsync(root, "commit -F " + ProcessRunner.Quote(messageFile));
            }
            finally
            {
                TryDeleteDirectory(Path.GetDirectoryName(messageFile));
            }

            return new JObject
            {
                ["sha"] = await RunGitAsync(root, "rev-parse --short HEAD"),
                ["branch"] = await RunGitAsync(root, "rev-parse --abbrev-ref HEAD"),
            };
        }

        public static async Task PushAsync(string workingDirectory)
        {
            var root = await RunGitAsync(workingDirectory, "rev-parse --show-toplevel");
            await RunGitAsync(root, "push -u origin HEAD", 300_000);
        }

        /// <summary>Creates a pull request from the current branch into <paramref name="targetBranch"/>.</summary>
        public static async Task<JObject> CreatePullRequestAsync(string workingDirectory, string targetBranch, string title, string description, bool draft, string workItems)
        {
            if (string.IsNullOrWhiteSpace(targetBranch))
            {
                throw new ArgumentException("Choose the target branch of the pull request.");
            }

            var root = await RunGitAsync(workingDirectory, "rev-parse --show-toplevel");
            var sourceBranch = await RunGitAsync(root, "rev-parse --abbrev-ref HEAD");
            if (string.Equals(sourceBranch, targetBranch, StringComparison.OrdinalIgnoreCase))
            {
                throw new ArgumentException($"You are already on {targetBranch}. Create a new branch for the pull request.");
            }

            RequireSafeBranchName(sourceBranch);
            RequireSafeBranchName(targetBranch);

            var remote = await TryGitAsync(root, "remote get-url origin") ?? string.Empty;

            // Title and description go through files: no quoting issues with ", & or % in cmd.exe.
            var titleFile = WriteTempFile("title.txt", (title ?? string.Empty).Trim());
            var bodyFile = Path.Combine(Path.GetDirectoryName(titleFile), "body.md");
            File.WriteAllText(bodyFile, (description ?? string.Empty).Replace("\r\n", "\n"), new UTF8Encoding(false));
            try
            {
                switch (DetectProvider(remote))
                {
                    case HostingProvider.AzureDevOps:
                        return await CreateAzureDevOpsPullRequestAsync(root, sourceBranch, targetBranch, titleFile, bodyFile, draft, workItems);
                    case HostingProvider.GitHub:
                        return await CreateGitHubPullRequestAsync(root, sourceBranch, targetBranch, title, bodyFile, draft);
                    default:
                        throw new InvalidOperationException("The remote is neither Azure DevOps nor GitHub: the branch was pushed, create the pull request on your git server.");
                }
            }
            finally
            {
                TryDeleteDirectory(Path.GetDirectoryName(titleFile));
            }
        }

        /// <summary>Removes a worktree created for an isolated session. The branch is kept.</summary>
        public static async Task RemoveWorktreeAsync(string worktreePath)
        {
            var worktreeRoot = await RunGitAsync(worktreePath, "rev-parse --show-toplevel");
            var commonGitDirectory = await RunGitAsync(worktreeRoot, "rev-parse --path-format=absolute --git-common-dir");
            var mainRepository = Path.GetDirectoryName(commonGitDirectory.Replace('/', '\\').TrimEnd('\\'));
            await RunGitAsync(mainRepository, "worktree remove " + ProcessRunner.Quote(worktreeRoot));
        }

        private static async Task<JObject> CreateAzureDevOpsPullRequestAsync(string root, string source, string target, string titleFile, string bodyFile, bool draft, string workItems)
        {
            var az = ProcessRunner.FindOnPath("az.cmd") ?? ProcessRunner.FindOnPath("az.exe") ?? @"C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin\az.cmd";
            if (!File.Exists(az))
            {
                throw new InvalidOperationException("The Azure CLI (az) is not installed. Install it and the azure-devops extension to create pull requests on Azure DevOps.");
            }

            // "@file" makes the Azure CLI read the argument value from a file.
            var arguments = new StringBuilder($"repos pr create --detect true --source-branch {ProcessRunner.Quote(source)} --target-branch {ProcessRunner.Quote(target)} --title @{ProcessRunner.Quote(titleFile)} --description @{ProcessRunner.Quote(bodyFile)} --output json");
            if (draft)
            {
                arguments.Append(" --draft true");
            }

            var ids = Regex.Matches(workItems ?? string.Empty, @"\d+").Cast<Match>().Select(m => m.Value).ToList();
            if (ids.Count > 0)
            {
                arguments.Append(" --work-items ").Append(string.Join(" ", ids));
            }

            var result = await ProcessRunner.RunAsync(az, arguments.ToString(), root, null, 120_000);
            if (!result.Succeeded)
            {
                throw new InvalidOperationException("az could not create the pull request:\n" + result.Summary(10));
            }

            var pullRequest = JObject.Parse(result.Output);
            var id = (int?)pullRequest["pullRequestId"];
            var webUrl = (string)pullRequest["repository"]?["webUrl"];
            return new JObject
            {
                ["id"] = id,
                ["url"] = webUrl != null && id != null ? $"{webUrl}/pullrequest/{id}" : null,
                ["provider"] = "azure",
            };
        }

        private static async Task<JObject> CreateGitHubPullRequestAsync(string root, string source, string target, string title, string bodyFile, bool draft)
        {
            var gh = ProcessRunner.FindOnPath("gh.exe")
                ?? throw new InvalidOperationException("The GitHub CLI (gh) is not installed: the branch was pushed, create the pull request on github.com.");
            var arguments = $"pr create --base {ProcessRunner.Quote(target)} --head {ProcessRunner.Quote(source)} --title {ProcessRunner.Quote((title ?? string.Empty).Trim())} --body-file {ProcessRunner.Quote(bodyFile)}" + (draft ? " --draft" : string.Empty);
            var result = await ProcessRunner.RunAsync(gh, arguments, root, null, 120_000);
            if (!result.Succeeded)
            {
                throw new InvalidOperationException("gh could not create the pull request:\n" + result.Summary(10));
            }

            return new JObject { ["url"] = result.Output.Trim().Split('\n').LastOrDefault(), ["provider"] = "github" };
        }

        private static async Task<JArray> GetChangedFilesAsync(string root)
        {
            var lineCounts = new Dictionary<string, Tuple<int, int>>(StringComparer.OrdinalIgnoreCase);
            foreach (var line in (await TryGitAsync(root, "diff HEAD --numstat") ?? string.Empty).Split('\n'))
            {
                var parts = line.Split('\t');
                if (parts.Length == 3)
                {
                    int.TryParse(parts[0], out var added);
                    int.TryParse(parts[1], out var deleted);
                    lineCounts[parts[2]] = Tuple.Create(added, deleted);
                }
            }

            var files = new JArray();
            foreach (var line in (await TryGitAsync(root, "status --porcelain=v1 -uall") ?? string.Empty).Split('\n'))
            {
                if (line.Length < 4)
                {
                    continue;
                }

                var code = line.Substring(0, 2);
                var path = line.Substring(3).Trim('"');
                var renameArrow = path.IndexOf(" -> ", StringComparison.Ordinal);
                if (renameArrow >= 0)
                {
                    path = path.Substring(renameArrow + 4);
                }

                lineCounts.TryGetValue(path, out var counts);
                files.Add(new JObject
                {
                    ["path"] = path,
                    ["status"] = code.Contains("?") || code.Contains("A") ? "new" : code.Contains("D") ? "deleted" : code.Contains("R") ? "renamed" : "modified",
                    ["add"] = counts?.Item1 ?? 0,
                    ["del"] = counts?.Item2 ?? 0,
                });
            }

            return files;
        }

        private static List<string> ParseRemoteBranches(string output)
        {
            return (output ?? string.Empty)
                .Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries)
                .Select(b => b.Trim())
                .Where(b => b.StartsWith("origin/", StringComparison.Ordinal) && b != "origin/HEAD")
                .Select(b => b.Substring("origin/".Length))
                .Distinct()
                .ToList();
        }

        private static async Task<string> TryGitAsync(string workingDirectory, string arguments, int timeoutMs = 120_000)
        {
            var result = await ProcessRunner.RunAsync("git", arguments, workingDirectory, null, timeoutMs);
            return result.Succeeded ? result.Output.TrimEnd() : null;
        }

        private static HostingProvider DetectProvider(string remoteUrl)
        {
            if (Regex.IsMatch(remoteUrl, @"dev\.azure\.com|visualstudio\.com", RegexOptions.IgnoreCase))
            {
                return HostingProvider.AzureDevOps;
            }

            return Regex.IsMatch(remoteUrl, @"github\.com", RegexOptions.IgnoreCase) ? HostingProvider.GitHub : HostingProvider.Other;
        }

        private static string ProviderName(HostingProvider provider)
        {
            switch (provider)
            {
                case HostingProvider.AzureDevOps:
                    return "azure";
                case HostingProvider.GitHub:
                    return "github";
                default:
                    return "other";
            }
        }

        /// <summary>
        /// Refuses names that could change the command line. az is a .cmd, so cmd.exe reads its arguments: a quote ends
        /// the quoted text (what follows could be another command) and %NAME% is expanded even inside quotes.
        /// </summary>
        private static void RequireSafeBranchName(string branch)
        {
            if (branch.StartsWith("-", StringComparison.Ordinal) || branch.Any(c => c == '"' || c == '%' || char.IsControl(c)))
            {
                throw new ArgumentException($"The branch name \"{branch}\" has characters that are not safe on a command line. Rename the branch, or create the pull request on the server's web page.");
            }
        }

        private static string WriteTempFile(string name, string content)
        {
            var directory = Path.Combine(Path.GetTempPath(), "ClaudeForVisualStudio", "git-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(directory);
            var path = Path.Combine(directory, name);
            File.WriteAllText(path, content, new UTF8Encoding(false));
            return path;
        }

        private static void TryDeleteDirectory(string directory)
        {
            try
            {
                Directory.Delete(directory, true);
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Temporary files; Windows cleans %TEMP% eventually.
            }
        }
    }
}
