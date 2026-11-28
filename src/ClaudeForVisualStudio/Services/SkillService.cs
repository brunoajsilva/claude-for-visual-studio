using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>
    /// Installs, disables and removes Claude Code skills (folders with a SKILL.md). Claude Code finds skills by itself in
    /// <c>~/.claude/skills/&lt;name&gt;</c> (personal) and <c>&lt;solution&gt;/.claude/skills/&lt;name&gt;</c> (project), so
    /// managing them only means managing those folders. A disabled skill is moved out of sight, never deleted:
    /// personal ones to <c>~/.claude/skills-disabled</c>, project ones to a folder in %LOCALAPPDATA% so the repository stays clean.
    /// </summary>
    internal static class SkillService
    {
        private const long MaxExtractedBytes = 50L * 1024 * 1024;
        private const int MaxEntries = 2000;
        private static readonly Regex NamePattern = new Regex(@"^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$", RegexOptions.Compiled);
        private static readonly string[] ScriptExtensions =
        {
            ".ps1", ".psm1", ".sh", ".bash", ".py", ".js", ".mjs", ".ts", ".cmd", ".bat", ".exe", ".dll", ".vbs", ".rb", ".pl",
        };

        private static string UserProfile => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        private static string PersonalFolder => Path.Combine(UserProfile, ".claude", "skills");

        private static string PersonalDisabledFolder => Path.Combine(UserProfile, ".claude", "skills-disabled");

        private static bool HasSolution(string solutionRoot) =>
            !string.IsNullOrWhiteSpace(solutionRoot) && !string.Equals(solutionRoot.TrimEnd('\\', '/'), UserProfile.TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase);

        private static string ProjectFolder(string solutionRoot) => Path.Combine(solutionRoot, ".claude", "skills");

        private static string ProjectDisabledFolder(string solutionRoot)
        {
            using (var sha = SHA1.Create())
            {
                var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(ContextStore.KeyOf(solutionRoot)));
                var id = BitConverter.ToString(hash).Replace("-", string.Empty).Substring(0, 12).ToLowerInvariant();
                return Path.Combine(ContextStore.AppDataFolder, "skills-disabled", id);
            }
        }

        private static void Folders(string scope, string solutionRoot, out string active, out string disabled)
        {
            if (scope == "personal")
            {
                active = PersonalFolder;
                disabled = PersonalDisabledFolder;
            }
            else if (scope == "project")
            {
                if (!HasSolution(solutionRoot))
                {
                    throw new InvalidOperationException("Open a solution to manage project skills.");
                }

                active = ProjectFolder(solutionRoot);
                disabled = ProjectDisabledFolder(solutionRoot);
            }
            else
            {
                throw new ArgumentException("Unknown scope: " + scope);
            }
        }

        // ---------- Listing ----------

        public static JObject List(string solutionRoot)
        {
            var personal = new JArray();
            var project = new JArray();
            ReadSkills(personal, PersonalFolder, true, "personal");
            ReadSkills(personal, PersonalDisabledFolder, false, "personal");
            if (HasSolution(solutionRoot))
            {
                ReadSkills(project, ProjectFolder(solutionRoot), true, "project");
                ReadSkills(project, ProjectDisabledFolder(solutionRoot), false, "project");
            }

            return new JObject
            {
                ["personal"] = personal,
                ["project"] = project,
                ["plugins"] = ReadPluginSkills(),
                ["hasProject"] = HasSolution(solutionRoot),
            };
        }

        private static void ReadSkills(JArray target, string folder, bool enabled, string source, string plugin = null)
        {
            if (!Directory.Exists(folder))
            {
                return;
            }

            string[] directories;
            try
            {
                directories = Directory.GetDirectories(folder);
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                return;
            }

            foreach (var directory in directories.OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
            {
                if (Path.GetFileName(directory).IndexOf(".bak-", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    continue; // backup left by "replace", not a skill
                }

                var skillFile = Path.Combine(directory, "SKILL.md");
                if (!File.Exists(skillFile))
                {
                    continue;
                }

                ReadFrontmatter(skillFile, out _, out var description);
                var item = new JObject
                {
                    ["name"] = Path.GetFileName(directory),
                    ["description"] = Shorten(description),
                    ["path"] = skillFile,
                    ["enabled"] = enabled,
                    ["hasScripts"] = source != "plugin" && ContainsScripts(directory),
                    ["source"] = source,
                };
                if (plugin != null)
                {
                    item["plugin"] = plugin;
                }

                target.Add(item);
            }
        }

        /// <summary>Skills that come with installed plugins. Read-only: plugins are managed with the CLI's /plugin command.</summary>
        private static JArray ReadPluginSkills()
        {
            var result = new JArray();
            var file = Path.Combine(UserProfile, ".claude", "plugins", "installed_plugins.json");
            if (!File.Exists(file))
            {
                return result;
            }

            try
            {
                var root = JObject.Parse(File.ReadAllText(file));
                var plugins = root["plugins"] as JObject ?? root;
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var plugin in plugins.Properties())
                {
                    var installs = new List<JObject>();
                    if (plugin.Value is JArray array)
                    {
                        installs.AddRange(array.OfType<JObject>());
                    }
                    else if (plugin.Value is JObject single)
                    {
                        installs.Add(single);
                    }

                    var pluginName = plugin.Name.Split('@')[0];
                    foreach (var install in installs)
                    {
                        var installPath = (string)install["installPath"];
                        if (string.IsNullOrEmpty(installPath) || !seen.Add(pluginName))
                        {
                            continue;
                        }

                        ReadSkills(result, Path.Combine(installPath, "skills"), true, "plugin", pluginName);
                    }
                }
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is JsonException)
            {
                // The plugin list is informational; an unreadable file just shows no plugin skills.
            }

            return result;
        }

        private static string Shorten(string text)
        {
            if (string.IsNullOrWhiteSpace(text))
            {
                return string.Empty;
            }

            text = Regex.Replace(text.Trim(), @"\s+", " ");
            return text.Length <= 160 ? text : text.Substring(0, 157) + "...";
        }

        private static void ReadFrontmatter(string skillFile, out string name, out string description)
        {
            name = null;
            description = null;
            string text;
            try
            {
                text = File.ReadAllText(skillFile);
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                return;
            }

            var match = Regex.Match(text, @"\A﻿?---[ \t]*\r?\n(.*?)\r?\n---", RegexOptions.Singleline);
            if (!match.Success)
            {
                return;
            }

            var lines = match.Groups[1].Value.Split('\n');
            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i].TrimEnd('\r');
                var colon = line.IndexOf(':');
                if (colon <= 0 || char.IsWhiteSpace(line[0]))
                {
                    continue;
                }

                var key = line.Substring(0, colon).Trim().ToLowerInvariant();
                if (key != "name" && key != "description")
                {
                    continue;
                }

                var value = line.Substring(colon + 1).Trim();
                if (value.Length == 0 || value == ">" || value == "|" || value == ">-" || value == "|-")
                {
                    var parts = new List<string>();
                    while (i + 1 < lines.Length && (lines[i + 1].StartsWith(" ", StringComparison.Ordinal) || lines[i + 1].StartsWith("\t", StringComparison.Ordinal) || lines[i + 1].Trim().Length == 0))
                    {
                        i++;
                        parts.Add(lines[i].Trim());
                    }

                    value = string.Join(" ", parts.Where(p => p.Length > 0));
                }

                value = value.Trim('"', '\'');
                if (key == "name")
                {
                    name = value;
                }
                else
                {
                    description = value;
                }
            }
        }

        private static bool ContainsScripts(string directory)
        {
            try
            {
                return Directory.EnumerateFiles(directory, "*", SearchOption.AllDirectories)
                    .Any(f => ScriptExtensions.Contains(Path.GetExtension(f), StringComparer.OrdinalIgnoreCase));
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                return false;
            }
        }

        // ---------- Installing ----------

        /// <summary>Native dialog to choose a SKILL.md (its folder is installed), a .zip or a .skill archive. Runs on the UI thread.</summary>
        public static JObject PickSource()
        {
            using (var dialog = new System.Windows.Forms.OpenFileDialog
            {
                Title = "Choose a skill",
                CheckFileExists = true,
                Filter = "Skill (SKILL.md, *.zip, *.skill)|SKILL.md;*.zip;*.skill|All files (*.*)|*.*",
            })
            {
                if (dialog.ShowDialog() != System.Windows.Forms.DialogResult.OK)
                {
                    return new JObject { ["path"] = JValue.CreateNull() };
                }

                var chosen = dialog.FileName;
                if (string.Equals(Path.GetFileName(chosen), "SKILL.md", StringComparison.OrdinalIgnoreCase))
                {
                    return new JObject { ["path"] = Path.GetDirectoryName(chosen), ["kind"] = "folder" };
                }

                var extension = Path.GetExtension(chosen).ToLowerInvariant();
                return new JObject { ["path"] = chosen, ["kind"] = extension == ".skill" ? "skill" : "zip" };
            }
        }

        /// <summary>What installing <paramref name="path"/> would do, without changing anything.</summary>
        public static JObject Inspect(string path, string solutionRoot)
        {
            using (var source = Prepare(path))
            {
                return new JObject
                {
                    ["name"] = source.Name,
                    ["description"] = Shorten(source.Description),
                    ["origin"] = path,
                    ["files"] = new JArray(source.Files.Take(60)),
                    ["fileCount"] = source.Files.Count,
                    ["hasScripts"] = source.HasScripts,
                    ["hasProject"] = HasSolution(solutionRoot),
                    ["conflicts"] = new JObject
                    {
                        ["personal"] = Exists(PersonalFolder, PersonalDisabledFolder, source.Name),
                        ["project"] = HasSolution(solutionRoot) && Exists(ProjectFolder(solutionRoot), ProjectDisabledFolder(solutionRoot), source.Name),
                    },
                };
            }
        }

        public static JObject Install(string path, string scope, bool replace, string solutionRoot)
        {
            Folders(scope, solutionRoot, out var active, out var disabled);
            using (var source = Prepare(path))
            {
                var target = Path.Combine(active, source.Name);
                var disabledCopy = Path.Combine(disabled, source.Name);
                if (string.Equals(Path.GetFullPath(source.Folder).TrimEnd('\\'), Path.GetFullPath(target).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidOperationException("This skill is already installed there.");
                }

                if (Directory.Exists(target) || Directory.Exists(disabledCopy))
                {
                    if (!replace)
                    {
                        throw new InvalidOperationException("A skill named '" + source.Name + "' already exists.");
                    }

                    // The previous version is kept next to the disabled skills, so a replacement can be undone by hand.
                    MoveToBackup(target, disabled, source.Name);
                    MoveToBackup(disabledCopy, disabled, source.Name);
                }

                Directory.CreateDirectory(active);
                CopyDirectory(source.Folder, target);
            }

            return List(solutionRoot);
        }

        public static JObject SetEnabled(string scope, string name, bool enabled, string solutionRoot)
        {
            RequireName(name);
            Folders(scope, solutionRoot, out var active, out var disabled);
            var from = Path.Combine(enabled ? disabled : active, name);
            var to = Path.Combine(enabled ? active : disabled, name);
            if (!Directory.Exists(from))
            {
                throw new DirectoryNotFoundException("Skill not found: " + name);
            }

            if (Directory.Exists(to))
            {
                throw new InvalidOperationException("A skill named '" + name + "' already exists on the other side. Remove one of them first.");
            }

            Directory.CreateDirectory(Path.GetDirectoryName(to));
            MoveDirectory(from, to);
            return List(solutionRoot);
        }

        public static JObject Remove(string scope, string name, bool enabled, string solutionRoot)
        {
            RequireName(name);
            Folders(scope, solutionRoot, out var active, out var disabled);
            var folder = Path.Combine(enabled ? active : disabled, name);
            if (!Directory.Exists(folder))
            {
                throw new DirectoryNotFoundException("Skill not found: " + name);
            }

            DeleteDirectory(folder);
            return List(solutionRoot);
        }

        private static bool Exists(string active, string disabled, string name) =>
            Directory.Exists(Path.Combine(active, name)) || Directory.Exists(Path.Combine(disabled, name));

        private static void RequireName(string name)
        {
            if (string.IsNullOrEmpty(name) || !NamePattern.IsMatch(name))
            {
                throw new ArgumentException("Invalid skill name.");
            }
        }

        // ---------- Reading a skill from a folder or an archive ----------

        private sealed class SkillSource : IDisposable
        {
            public string Name { get; set; }

            public string Description { get; set; }

            public string Folder { get; set; }

            public List<string> Files { get; set; }

            public bool HasScripts { get; set; }

            public string TempFolder { get; set; }

            public void Dispose() => DeleteQuietly(TempFolder);
        }

        private static SkillSource Prepare(string path)
        {
            if (string.IsNullOrWhiteSpace(path))
            {
                throw new ArgumentException("No skill was chosen.");
            }

            string folder;
            string temp = null;
            if (Directory.Exists(path))
            {
                folder = path;
            }
            else if (File.Exists(path))
            {
                var extension = Path.GetExtension(path).ToLowerInvariant();
                if (string.Equals(Path.GetFileName(path), "SKILL.md", StringComparison.OrdinalIgnoreCase))
                {
                    folder = Path.GetDirectoryName(path);
                }
                else if (extension == ".zip" || extension == ".skill")
                {
                    temp = Extract(path);
                    folder = temp;
                }
                else
                {
                    throw new InvalidOperationException("Choose a folder with a SKILL.md, a SKILL.md file, or a .zip / .skill archive.");
                }
            }
            else
            {
                throw new FileNotFoundException("Not found: " + path);
            }

            try
            {
                folder = FindSkillRoot(folder);
                ReadFrontmatter(Path.Combine(folder, "SKILL.md"), out var name, out var description);
                if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(description))
                {
                    throw new InvalidOperationException("SKILL.md needs a name and a description in its frontmatter.");
                }

                if (!NamePattern.IsMatch(name))
                {
                    throw new InvalidOperationException("The skill name '" + name + "' can only use letters, digits, dots, dashes and underscores.");
                }

                var root = Path.GetFullPath(folder).TrimEnd('\\') + "\\";
                var files = Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories)
                    .Select(f => PathUtilities.ToDisplay(Path.GetFullPath(f).Substring(root.Length)))
                    .OrderBy(f => f, StringComparer.OrdinalIgnoreCase)
                    .ToList();

                return new SkillSource
                {
                    Name = name,
                    Description = description,
                    Folder = folder,
                    Files = files,
                    HasScripts = files.Any(f => ScriptExtensions.Contains(Path.GetExtension(f), StringComparer.OrdinalIgnoreCase)),
                    TempFolder = temp,
                };
            }
            catch (Exception)
            {
                DeleteQuietly(temp);
                throw;
            }
        }

        private static string FindSkillRoot(string folder)
        {
            if (File.Exists(Path.Combine(folder, "SKILL.md")))
            {
                return folder;
            }

            var subfolders = Directory.GetDirectories(folder)
                .Where(d => !string.Equals(Path.GetFileName(d), "__MACOSX", StringComparison.OrdinalIgnoreCase))
                .ToList();
            if (subfolders.Count == 1 && File.Exists(Path.Combine(subfolders[0], "SKILL.md")))
            {
                return subfolders[0];
            }

            throw new InvalidOperationException("No SKILL.md was found at the top level of the skill.");
        }

        /// <summary>Extracts an archive into a new temporary folder, refusing paths that escape it and oversized archives.</summary>
        private static string Extract(string archivePath)
        {
            var temp = Path.Combine(Path.GetTempPath(), "ClaudeForVisualStudio", "skill-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(temp);
            try
            {
                var root = Path.GetFullPath(temp).TrimEnd('\\') + "\\";
                using (var archive = ZipFile.OpenRead(archivePath))
                {
                    if (archive.Entries.Count > MaxEntries)
                    {
                        throw new InvalidOperationException("The archive has too many files.");
                    }

                    long total = 0;
                    foreach (var entry in archive.Entries)
                    {
                        if (string.IsNullOrEmpty(entry.Name))
                        {
                            continue; // a folder entry
                        }

                        total += entry.Length;
                        if (total > MaxExtractedBytes)
                        {
                            throw new InvalidOperationException("The skill is larger than 50 MB.");
                        }

                        var relative = entry.FullName.Replace('/', '\\');
                        if (relative.IndexOf(':') >= 0)
                        {
                            throw new InvalidOperationException("The archive contains an invalid path: " + entry.FullName);
                        }

                        var target = Path.GetFullPath(Path.Combine(temp, relative));
                        if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException("The archive contains a path outside the skill folder: " + entry.FullName);
                        }

                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        entry.ExtractToFile(target, true);
                    }
                }

                return temp;
            }
            catch (Exception)
            {
                DeleteQuietly(temp);
                throw;
            }
        }

        // ---------- File system helpers ----------

        private static void MoveToBackup(string folder, string disabledFolder, string name)
        {
            if (!Directory.Exists(folder))
            {
                return;
            }

            Directory.CreateDirectory(disabledFolder);
            var backup = Path.Combine(disabledFolder, name + ".bak-" + DateTime.Now.ToString("yyyy-MM-dd"));
            if (Directory.Exists(backup))
            {
                backup += "-" + DateTime.Now.ToString("HHmmss");
            }

            MoveDirectory(folder, backup);
        }

        /// <summary>Moves a folder; across drives (a project on D: and the data folder on C:) it copies and then deletes.</summary>
        private static void MoveDirectory(string from, string to)
        {
            var sameDrive = string.Equals(Path.GetPathRoot(Path.GetFullPath(from)), Path.GetPathRoot(Path.GetFullPath(to)), StringComparison.OrdinalIgnoreCase);
            if (sameDrive)
            {
                Directory.Move(from, to);
                return;
            }

            CopyDirectory(from, to);
            DeleteDirectory(from);
        }

        private static void CopyDirectory(string from, string to)
        {
            Directory.CreateDirectory(to);
            foreach (var file in Directory.GetFiles(from))
            {
                File.Copy(file, Path.Combine(to, Path.GetFileName(file)), true);
            }

            foreach (var directory in Directory.GetDirectories(from))
            {
                if (string.Equals(Path.GetFileName(directory), ".git", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                CopyDirectory(directory, Path.Combine(to, Path.GetFileName(directory)));
            }
        }

        private static void DeleteDirectory(string folder)
        {
            foreach (var file in Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories))
            {
                File.SetAttributes(file, FileAttributes.Normal); // read-only files (from git or archives) would block the delete
            }

            Directory.Delete(folder, true);
        }

        private static void DeleteQuietly(string folder)
        {
            if (string.IsNullOrEmpty(folder) || !Directory.Exists(folder))
            {
                return;
            }

            try
            {
                DeleteDirectory(folder);
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                // Temporary folders are cleaned by the operating system eventually.
            }
        }
    }
}
