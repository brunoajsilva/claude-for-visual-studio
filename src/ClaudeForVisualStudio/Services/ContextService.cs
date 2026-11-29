using System;
using System.Collections.Concurrent;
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

        /// <summary>Above this many tokens a file is flagged as heavy.</summary>
        private const int HeavyTokens = 5000;

        /// <summary>
        /// What the Context panel shows: two groups (all projects, this solution) made of files the CLI loads by itself,
        /// rules from ~/.claude/rules and files added through the extension. Only enabled files that exist and do not
        /// depend on a path pattern count towards the tokens read at the start of a session.
        /// </summary>
        public static JObject List(string solutionRoot)
        {
            var hasSolution = !string.IsNullOrWhiteSpace(solutionRoot);
            var global = new List<JObject>();
            var solution = new List<JObject>();

            AddCliFile(global, Path.Combine(ClaudeHome, "CLAUDE.md"), "user", "global");
            global.AddRange(ListRules());
            var sharedEntries = ReadSharedEntries().Select(p => new ContextEntry(p, true))
                .Concat(ContextStore.GetGlobalDisabled().Select(p => new ContextEntry(p, false)));
            global.AddRange(ListAdded(sharedEntries, "global"));

            if (hasSolution)
            {
                AddCliFile(solution, Path.Combine(solutionRoot, "CLAUDE.md"), "project", "solution");
                AddCliFile(solution, Path.Combine(solutionRoot, ".claude", "CLAUDE.md"), "projectDir", "solution");
                AddCliFile(solution, Path.Combine(solutionRoot, "CLAUDE.local.md"), "local", "solution");
                solution.AddRange(ListAdded(ContextStore.GetEntries(solutionRoot), "solution"));
            }

            var all = global.Concat(solution).ToList();
            var globalTokens = StartTokens(global);
            var solutionTokens = StartTokens(solution);

            return new JObject
            {
                ["hasSolution"] = hasSolution,
                ["sharedFile"] = SharedFile,
                ["groups"] = new JObject
                {
                    ["global"] = Group(global, globalTokens),
                    ["solution"] = Group(solution, solutionTokens),
                },
                ["totals"] = new JObject
                {
                    ["startTokens"] = globalTokens + solutionTokens,
                    ["globalTokens"] = globalTokens,
                    ["solutionTokens"] = solutionTokens,
                    ["onDemandTokens"] = all.Where(i => IsLoaded(i) && IsOnDemand(i)).Sum(i => (int)i["tokens"]),
                    ["missingFiles"] = all.Count(i => (string)i["kind"] == "added" && !(bool)i["exists"]),
                    ["missingImports"] = all.Where(IsLoaded).Sum(i => ((JArray)i["imports"]).Count(x => !(bool)x["exists"])),
                    ["heavyFiles"] = all.Count(i => (bool)i["enabled"] && (bool)i["heavy"]),
                },
            };
        }

        private static JObject Group(List<JObject> items, int tokens) =>
            new JObject { ["items"] = new JArray(items), ["count"] = items.Count, ["tokens"] = tokens };

        private static bool IsLoaded(JObject item) => (bool)item["exists"] && (bool)item["enabled"];

        private static bool IsOnDemand(JObject item) => item["appliesTo"] != null && item["appliesTo"].Type != JTokenType.Null;

        private static int StartTokens(IEnumerable<JObject> items) =>
            items.Where(i => IsLoaded(i) && !IsOnDemand(i)).Sum(i => (int)i["tokens"]);

        private static JObject Describe(string path, string kind, string scope, bool enabled, string role = null)
        {
            var item = new JObject
            {
                ["path"] = path,
                ["name"] = Path.GetFileName(path),
                ["dir"] = Path.GetDirectoryName(path) ?? string.Empty,
                ["kind"] = kind,
                ["role"] = role == null ? (JToken)JValue.CreateNull() : new JValue(role),
                ["scope"] = scope,
                ["exists"] = false,
                ["enabled"] = enabled,
                ["tokens"] = 0,
                ["heavy"] = false,
                ["imports"] = new JArray(),
                ["appliesTo"] = JValue.CreateNull(),
            };

            try
            {
                if (!File.Exists(path))
                {
                    return item;
                }

                var resolved = ImportResolver.Resolve(path);
                var tokens = EstimateTokens(resolved.Text);
                item["exists"] = true;
                item["tokens"] = tokens;
                item["heavy"] = tokens > HeavyTokens;
                var imports = (JArray)item["imports"];
                foreach (var imported in resolved.Imported)
                {
                    imports.Add(new JObject { ["path"] = imported, ["exists"] = true });
                }

                foreach (var missing in resolved.Missing)
                {
                    imports.Add(new JObject { ["path"] = missing, ["exists"] = false });
                }
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is ArgumentException || ex is NotSupportedException)
            {
                item["exists"] = false; // unreadable files are shown like missing ones
            }

            return item;
        }

        /// <summary>A rough token count (about four characters per token), good enough to show the weight of a file.</summary>
        private static int EstimateTokens(string text) => (text.Length + 3) / 4;

        /// <summary>Files Claude Code loads by itself; shown without a switch so the user sees the whole picture.</summary>
        private static void AddCliFile(List<JObject> items, string path, string role, string scope)
        {
            if (File.Exists(path))
            {
                items.Add(Describe(path, "cli", scope, true, role));
            }
        }

        private static List<JObject> ListAdded(IEnumerable<ContextEntry> entries, string scope)
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var items = new List<JObject>();
            foreach (var entry in entries)
            {
                if (seen.Add(entry.Path))
                {
                    items.Add(Describe(entry.Path, "added", scope, entry.Enabled));
                }
            }

            return items
                .OrderBy(i => (string)i["name"], StringComparer.OrdinalIgnoreCase)
                .ThenBy(i => (string)i["path"], StringComparer.OrdinalIgnoreCase)
                .ToList();
        }

        private static List<JObject> ListRules()
        {
            var rules = new List<JObject>();
            AddRules(rules, RulesFolder, enabled: true);
            AddRules(rules, DisabledRulesFolder, enabled: false);
            return rules.OrderBy(r => (string)r["name"], StringComparer.OrdinalIgnoreCase).ToList();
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
                    continue; // the managed file is shown through the files added for all projects
                }

                var item = Describe(file, "rule", "global", enabled);
                item["name"] = PathUtilities.ToDisplay(file.Substring(folder.TrimEnd('\\').Length + 1));
                var patterns = ReadRulePaths(file);
                if (patterns != null)
                {
                    item["appliesTo"] = patterns;
                }

                rules.Add(item);
            }
        }

        /// <summary>The <c>paths:</c> patterns of a rule's front matter (inline list, block list or one value); null when it has none.</summary>
        private static JArray ReadRulePaths(string file)
        {
            string text;
            try
            {
                text = File.ReadAllText(file);
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                return null;
            }

            var match = Regex.Match(text, @"\A﻿?---[ \t]*\r?\n(.*?)\r?\n---", RegexOptions.Singleline);
            if (!match.Success)
            {
                return null;
            }

            var lines = match.Groups[1].Value.Split('\n').Select(l => l.TrimEnd('\r')).ToList();
            var patterns = new List<string>();
            for (var i = 0; i < lines.Count; i++)
            {
                var header = Regex.Match(lines[i], @"^paths[ \t]*:[ \t]*(.*)$");
                if (!header.Success)
                {
                    continue;
                }

                var rest = header.Groups[1].Value.Trim();
                if (rest.Length == 0)
                {
                    for (var j = i + 1; j < lines.Count; j++)
                    {
                        var entry = Regex.Match(lines[j], @"^[ \t]*-[ \t]+(.+)$");
                        if (!entry.Success)
                        {
                            break;
                        }

                        patterns.Add(Unquote(entry.Groups[1].Value));
                    }
                }
                else if (rest[0] == '[' && rest[rest.Length - 1] == ']')
                {
                    patterns.AddRange(SplitOutsideBraces(rest.Substring(1, rest.Length - 2)).Select(Unquote));
                }
                else
                {
                    patterns.Add(Unquote(rest));
                }

                break;
            }

            patterns = patterns.Where(p => p.Length > 0).ToList();
            return patterns.Count == 0 ? null : new JArray(patterns);
        }

        /// <summary>Splits on commas that are not inside {braces} or quotes, so "**/*.{ts,tsx}" stays one pattern.</summary>
        private static IEnumerable<string> SplitOutsideBraces(string text)
        {
            var current = new StringBuilder();
            var depth = 0;
            var quote = '\0';
            foreach (var c in text)
            {
                if (quote != '\0')
                {
                    if (c == quote)
                    {
                        quote = '\0';
                    }
                }
                else if (c == '"' || c == '\'')
                {
                    quote = c;
                }
                else if (c == '{')
                {
                    depth++;
                }
                else if (c == '}' && depth > 0)
                {
                    depth--;
                }
                else if (c == ',' && depth == 0)
                {
                    yield return current.ToString();
                    current.Clear();
                    continue;
                }

                current.Append(c);
            }

            yield return current.ToString();
        }

        private static string Unquote(string value)
        {
            value = value.Trim();
            if (value.Length >= 2 && ((value[0] == '"' && value[value.Length - 1] == '"') || (value[0] == '\'' && value[value.Length - 1] == '\'')))
            {
                value = value.Substring(1, value.Length - 2);
            }

            return value.Trim();
        }

        // ---------- Files per solution and for all projects ----------

        public static JObject Add(string scope, IList<string> paths, string solutionRoot)
        {
            AddCore(scope, paths, solutionRoot);
            return List(solutionRoot);
        }

        public static JObject Remove(string scope, string path, string solutionRoot)
        {
            RemoveCore(scope, path, solutionRoot);
            return List(solutionRoot);
        }

        /// <summary>Switches a file added through the panel on or off. A file that is off stays in the list but is not loaded.</summary>
        public static JObject SetEnabled(string scope, string path, bool enabled, string solutionRoot)
        {
            SetEnabledCore(scope, path, enabled, solutionRoot);
            return List(solutionRoot);
        }

        /// <summary>Moves an added file from one scope to the other, keeping its switch.</summary>
        public static JObject Move(string path, string from, string to, string solutionRoot)
        {
            if (string.Equals(from, to, StringComparison.Ordinal))
            {
                throw new ArgumentException("The file is already in " + to + ".");
            }

            var enabled = IsEnabled(from, path, solutionRoot);
            AddCore(to, new[] { path }, solutionRoot); // may refuse (network path, missing file): nothing has changed yet
            RemoveCore(from, path, solutionRoot);
            if (!enabled)
            {
                SetEnabledCore(to, path, false, solutionRoot);
            }

            return List(solutionRoot);
        }

        private static void RequireSolution(string solutionRoot)
        {
            if (string.IsNullOrWhiteSpace(solutionRoot))
            {
                throw new InvalidOperationException("Open a solution to use files that apply only to it.");
            }
        }

        private static bool SamePath(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

        private static void AddCore(string scope, IEnumerable<string> paths, string solutionRoot)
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
                var disabled = ContextStore.GetGlobalDisabled();
                foreach (var path in full)
                {
                    if (!entries.Any(e => SamePath(e, path)) && !disabled.Any(d => SamePath(d, path)))
                    {
                        entries.Add(path);
                    }
                }

                WriteSharedEntries(entries);
            }
            else if (scope == "solution")
            {
                RequireSolution(solutionRoot);
                var files = ContextStore.GetEntries(solutionRoot);
                foreach (var path in full)
                {
                    if (!files.Any(f => SamePath(f.Path, path)))
                    {
                        files.Add(new ContextEntry(path, true));
                    }
                }

                ContextStore.SetEntries(solutionRoot, files);
            }
            else
            {
                throw new ArgumentException("Unknown scope: " + scope);
            }
        }

        private static void RemoveCore(string scope, string path, string solutionRoot)
        {
            if (scope == "global")
            {
                var entries = ReadSharedEntries();
                if (entries.RemoveAll(p => SamePath(p, path)) > 0)
                {
                    WriteSharedEntries(entries);
                }

                var disabled = ContextStore.GetGlobalDisabled();
                if (disabled.RemoveAll(p => SamePath(p, path)) > 0)
                {
                    ContextStore.SetGlobalDisabled(disabled);
                }
            }
            else if (scope == "solution")
            {
                RequireSolution(solutionRoot);
                var files = ContextStore.GetEntries(solutionRoot);
                files.RemoveAll(f => SamePath(f.Path, path));
                ContextStore.SetEntries(solutionRoot, files);
            }
            else
            {
                throw new ArgumentException("Unknown scope: " + scope);
            }
        }

        private static bool IsEnabled(string scope, string path, string solutionRoot)
        {
            if (scope == "global")
            {
                if (ReadSharedEntries().Any(p => SamePath(p, path)))
                {
                    return true;
                }

                if (ContextStore.GetGlobalDisabled().Any(p => SamePath(p, path)))
                {
                    return false;
                }
            }
            else if (scope == "solution")
            {
                RequireSolution(solutionRoot);
                var entry = ContextStore.GetEntries(solutionRoot).FirstOrDefault(f => SamePath(f.Path, path));
                if (entry != null)
                {
                    return entry.Enabled;
                }
            }
            else
            {
                throw new ArgumentException("Unknown scope: " + scope);
            }

            throw new ArgumentException("The file is not in the list: " + path);
        }

        private static void SetEnabledCore(string scope, string path, bool enabled, string solutionRoot)
        {
            if (IsEnabled(scope, path, solutionRoot) == enabled)
            {
                return;
            }

            if (scope == "global")
            {
                // The shared file is written first: if that fails, the stored state still matches what the CLI reads.
                var entries = ReadSharedEntries();
                var disabled = ContextStore.GetGlobalDisabled();
                if (enabled)
                {
                    entries.Add(path);
                    disabled.RemoveAll(p => SamePath(p, path));
                }
                else
                {
                    entries.RemoveAll(p => SamePath(p, path));
                    disabled.Add(path);
                }

                WriteSharedEntries(entries);
                ContextStore.SetGlobalDisabled(disabled);
            }
            else
            {
                var files = ContextStore.GetEntries(solutionRoot);
                files.First(f => SamePath(f.Path, path)).Enabled = enabled;
                ContextStore.SetEntries(solutionRoot, files);
            }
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
                var files = ContextStore.GetEntries(solutionRoot).Where(e => e.Enabled).Select(e => e.Path).ToList();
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
