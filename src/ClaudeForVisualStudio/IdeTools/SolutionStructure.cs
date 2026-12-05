using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Xml.Linq;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Services;
using Microsoft.CodeAnalysis;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Threading;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// Describes the loaded solution the way Visual Studio sees it: projects (from Roslyn), the startup project and
    /// active configuration (from DTE), and NuGet packages with their resolved versions (from the restore output
    /// obj/project.assets.json). Claude would otherwise read many project and props files and still miss what
    /// MSBuild computes (target frameworks from Directory.Build.props, versions from central package management).
    /// </summary>
    internal static class SolutionStructure
    {
        private const int MaxProjects = 60;
        private const int MaxPackagesOverview = 40;
        private const int MaxPackagesSingle = 200;
        private const string SolutionFolderKind = "{66A26720-8FB5-11D2-AA7E-00C04F688DDE}";

        // Roslyn names the project of each target framework of a multi-targeted project "Name (net8.0)".
        private static readonly Regex FrameworkSuffix = new Regex(@"\((?<tfm>[^()]+)\)\s*$", RegexOptions.Compiled);

        private static readonly Dictionary<string, string> KindLabels = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}"] = "C#",
            ["{9A19103F-16F7-4668-BE54-9A1E7A4F7556}"] = "C#",
            ["{F184B08F-C81C-45F6-A57F-5ABD9991F28F}"] = "Visual Basic",
            ["{778DAE3C-4631-46EA-AA77-85C1314464D9}"] = "Visual Basic",
            ["{F2A71F9B-5D33-465A-A702-920D77279786}"] = "F#",
            ["{8BC9CEB8-8B4A-11D0-8D11-00A0C91BC942}"] = "C++",
            ["{E24C65DC-7377-472B-9ABA-BC803B73C61A}"] = "web site",
            ["{00D1A9C2-B5F0-4AF3-8072-F6C62B433612}"] = "SQL database",
            ["{9092AA53-FB77-4645-B42D-1CCCA6BD08BD}"] = "Node.js",
            ["{D954291E-2A0B-460D-934E-DC6B0785DB48}"] = "shared project",
        };

        public static async Task<string> DescribeAsync(string projectName, bool includePackages, CancellationToken cancellationToken)
        {
            var (solution, root) = await RoslynNavigator.GetSolutionAsync();
            var dte = await ReadVisualStudioStateAsync(cancellationToken);
            await TaskScheduler.Default; // reading the restore output is plain file I/O

            var entries = solution.Projects
                .Where(p => !string.IsNullOrEmpty(p.FilePath))
                .GroupBy(p => p.FilePath, StringComparer.OrdinalIgnoreCase)
                .Select(group => BuildEntry(solution, group.ToList()))
                .OrderBy(e => e.Name, StringComparer.OrdinalIgnoreCase)
                .ToList();

            var loaded = new HashSet<string>(entries.Select(e => e.FilePath), StringComparer.OrdinalIgnoreCase);
            var others = dte.Projects.Where(p => !string.IsNullOrEmpty(p.FullPath) && !loaded.Contains(p.FullPath)).ToList();

            if (entries.Count == 0 && others.Count == 0)
            {
                return "No solution with projects is open in Visual Studio.";
            }

            var startup = dte.StartupPaths
                .Select(path => entries.FirstOrDefault(e => string.Equals(e.FilePath, path, StringComparison.OrdinalIgnoreCase))?.Name
                    ?? Path.GetFileNameWithoutExtension(path))
                .ToList();

            var text = new StringBuilder("Solution ");
            text.Append(string.IsNullOrEmpty(dte.SolutionPath) ? "(unsaved)" : Path.GetFileNameWithoutExtension(dte.SolutionPath));
            if (!string.IsNullOrEmpty(dte.Configuration))
            {
                text.Append(" (").Append(dte.Configuration).Append(')');
            }

            text.Append(", startup project: ").Append(startup.Count == 0 ? "not set" : string.Join(", ", startup)).Append('\n');

            if (!string.IsNullOrWhiteSpace(projectName))
            {
                var wanted = entries.Where(e => Matches(e, projectName)).ToList();
                var wantedOthers = others.Where(o => string.Equals(o.Name, projectName, StringComparison.OrdinalIgnoreCase)).ToList();
                if (wanted.Count == 0 && wantedOthers.Count == 0)
                {
                    var names = entries.Select(e => e.Name).Concat(others.Select(o => o.Name)).ToList();
                    throw new ArgumentException($"No project named '{projectName}'. Projects: {string.Join(", ", names)}.");
                }

                text.Append('\n');
                foreach (var entry in wanted)
                {
                    Describe(text, entry, root, includePackages, MaxPackagesSingle);
                }

                foreach (var other in wantedOthers)
                {
                    DescribeOther(text, other, root);
                }

                return text.ToString();
            }

            text.Append(entries.Count).Append(entries.Count == 1 ? " project:\n" : " projects:\n");
            foreach (var entry in entries.Take(MaxProjects))
            {
                text.Append('\n');
                Describe(text, entry, root, includePackages, MaxPackagesOverview);
            }

            if (entries.Count > MaxProjects)
            {
                text.Append($"\n…and {entries.Count - MaxProjects} more; pass project to see one.\n");
            }

            if (others.Count > 0)
            {
                text.Append("\nNot loaded by the C#/VB language service (no code navigation for these):\n");
                foreach (var other in others)
                {
                    DescribeOther(text, other, root);
                }
            }

            return text.ToString();
        }

        private static bool Matches(ProjectEntry entry, string name) =>
            string.Equals(entry.Name, name, StringComparison.OrdinalIgnoreCase)
            || string.Equals(Path.GetFileName(entry.FilePath), name, StringComparison.OrdinalIgnoreCase);

        // ---------- Roslyn ----------

        /// <summary>One project file. A multi-targeted project is several Roslyn projects with the same file, merged here.</summary>
        private static ProjectEntry BuildEntry(Solution solution, List<Microsoft.CodeAnalysis.Project> group)
        {
            var first = group[0];
            var entry = new ProjectEntry
            {
                FilePath = first.FilePath,
                Name = Path.GetFileNameWithoutExtension(first.FilePath),
                Language = LanguageLabel(first.Language),
                OutputKind = OutputKindLabel(first.CompilationOptions?.OutputKind),
            };

            var fromNames = new List<string>();
            foreach (var project in group)
            {
                var suffix = FrameworkSuffix.Match(project.Name);
                if (group.Count > 1 && suffix.Success)
                {
                    fromNames.Add(suffix.Groups["tfm"].Value.Trim());
                }

                foreach (var reference in project.ProjectReferences)
                {
                    var target = solution.GetProject(reference.ProjectId);
                    if (target?.FilePath != null && !string.Equals(target.FilePath, entry.FilePath, StringComparison.OrdinalIgnoreCase))
                    {
                        entry.References.Add(Path.GetFileNameWithoutExtension(target.FilePath));
                    }
                }
            }

            // The restore output is the most complete source; names and the project file are fallbacks.
            entry.Assets = ReadAssets(entry.FilePath);
            entry.Frameworks = entry.Assets != null && entry.Assets.Frameworks.Count > 0 ? entry.Assets.Frameworks
                : fromNames.Count > 0 ? fromNames.Distinct(StringComparer.OrdinalIgnoreCase).ToList()
                : FrameworksFromProjectFile(entry.FilePath);
            if (entry.Assets == null)
            {
                entry.Assets = ReadPackagesConfig(entry.FilePath);
            }

            return entry;
        }

        private static string LanguageLabel(string language) =>
            language == LanguageNames.CSharp ? "C#" : language == LanguageNames.VisualBasic ? "VB" : language;

        private static string OutputKindLabel(OutputKind? kind)
        {
            switch (kind)
            {
                case OutputKind.ConsoleApplication:
                    return "Exe";
                case OutputKind.WindowsApplication:
                case OutputKind.WindowsRuntimeApplication:
                    return "WinExe";
                case OutputKind.DynamicallyLinkedLibrary:
                    return "Library";
                case OutputKind.NetModule:
                    return "Module";
                case OutputKind.WindowsRuntimeMetadata:
                    return "WinMD";
                default:
                    return null;
            }
        }

        // ---------- Visual Studio (DTE) ----------

        private static async Task<VisualStudioState> ReadVisualStudioStateAsync(CancellationToken cancellationToken)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            var state = new VisualStudioState();
            if (!(Package.GetGlobalService(typeof(EnvDTE.DTE)) is EnvDTE80.DTE2 dte) || dte.Solution == null)
            {
                return state;
            }

            try
            {
                state.SolutionPath = dte.Solution.FullName;
                var build = dte.Solution.SolutionBuild;
                if (build?.ActiveConfiguration is EnvDTE80.SolutionConfiguration2 active)
                {
                    state.Configuration = active.Name + "|" + active.PlatformName;
                }
                else if (build?.ActiveConfiguration != null)
                {
                    state.Configuration = build.ActiveConfiguration.Name;
                }

                // StartupProjects holds unique names, which are paths relative to the solution folder.
                var solutionFolder = string.IsNullOrEmpty(state.SolutionPath) ? null : Path.GetDirectoryName(state.SolutionPath);
                if (build?.StartupProjects is Array startup && solutionFolder != null)
                {
                    foreach (var item in startup)
                    {
                        if (item is string uniqueName && uniqueName.Length > 0)
                        {
                            state.StartupPaths.Add(Path.GetFullPath(Path.Combine(solutionFolder, uniqueName)));
                        }
                    }
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Optional details: the project list below is still useful.
            }

            try
            {
                foreach (EnvDTE.Project project in dte.Solution.Projects)
                {
                    CollectProjects(project, state.Projects, 0);
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // The solution changed while it was being read.
            }

            return state;
        }

        private static void CollectProjects(EnvDTE.Project project, List<DteProject> into, int depth)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (project == null || depth > 8)
            {
                return;
            }

            try
            {
                if (string.Equals(project.Kind, SolutionFolderKind, StringComparison.OrdinalIgnoreCase))
                {
                    foreach (EnvDTE.ProjectItem item in project.ProjectItems)
                    {
                        CollectProjects(item.SubProject, into, depth + 1);
                    }

                    return;
                }

                string fullPath = null;
                try
                {
                    fullPath = project.FullName;
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    // Unloaded projects have no full name.
                }

                into.Add(new DteProject
                {
                    Name = project.Name,
                    FullPath = fullPath,
                    Kind = KindLabels.TryGetValue(project.Kind ?? string.Empty, out var label) ? label : "other",
                });
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Skip a project that cannot be read.
            }
        }

        // ---------- NuGet and project file ----------

        private static AssetsInfo ReadAssets(string projectFile)
        {
            try
            {
                var path = Path.Combine(Path.GetDirectoryName(projectFile), "obj", "project.assets.json");
                if (!File.Exists(path))
                {
                    return null;
                }

                var root = JObject.Parse(File.ReadAllText(path));
                var info = new AssetsInfo();
                var targets = root["targets"] as JObject;
                var frameworks = (root["project"]?["frameworks"] as JObject)?.Properties().ToList() ?? new List<JProperty>();
                foreach (var framework in frameworks)
                {
                    info.Frameworks.Add(framework.Name);
                    var resolved = ResolvedVersions(targets, framework.Name, frameworks.Count);
                    foreach (var dependency in (framework.Value["dependencies"] as JObject)?.Properties() ?? Enumerable.Empty<JProperty>())
                    {
                        var target = (string)dependency.Value["target"];
                        var implicitReference = (bool?)dependency.Value["autoReferenced"] == true;
                        if (implicitReference || (target != null && !string.Equals(target, "Package", StringComparison.OrdinalIgnoreCase)))
                        {
                            continue;
                        }

                        if (!resolved.TryGetValue(dependency.Name, out var version))
                        {
                            version = CleanRange((string)dependency.Value["version"]);
                        }

                        info.Add(dependency.Name, version);
                    }
                }

                return info;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return null; // unreadable: reported as unknown
            }
        }

        /// <summary>
        /// Package name → resolved version for one target framework of the restore output. "project.frameworks" uses
        /// short names ("net48") while "targets" uses long ones for .NET Framework and .NET Standard
        /// (".NETFramework,Version=v4.8"), so the long name is tried too.
        /// </summary>
        private static Dictionary<string, string> ResolvedVersions(JObject targets, string framework, int frameworkCount)
        {
            var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var all = targets?.Properties().ToList() ?? new List<JProperty>();
            var longName = LongFrameworkName(framework);

            JProperty target = null;
            foreach (var candidate in new[] { framework, longName }.Where(c => c != null))
            {
                target = all.FirstOrDefault(p => string.Equals(p.Name, candidate, StringComparison.OrdinalIgnoreCase))
                    ?? all.FirstOrDefault(p => p.Name.StartsWith(candidate + "/", StringComparison.OrdinalIgnoreCase));
                if (target != null)
                {
                    break;
                }
            }

            // A project with one framework has one target (not counting runtime-specific ones), whatever it is called.
            if (target == null && frameworkCount == 1)
            {
                var plain = all.Where(p => !p.Name.Contains("/")).ToList();
                target = plain.Count == 1 ? plain[0] : null;
            }

            foreach (var library in (target?.Value as JObject)?.Properties() ?? Enumerable.Empty<JProperty>())
            {
                if (!string.Equals((string)library.Value["type"], "package", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var slash = library.Name.LastIndexOf('/');
                if (slash > 0)
                {
                    result[library.Name.Substring(0, slash)] = library.Name.Substring(slash + 1);
                }
            }

            return result;
        }

        /// <summary>"net48" → ".NETFramework,Version=v4.8", "netstandard2.0" → ".NETStandard,Version=v2.0"; null when unknown.</summary>
        private static string LongFrameworkName(string shortName)
        {
            var match = Regex.Match(shortName ?? string.Empty, @"^(?<id>netstandard|netcoreapp|net)(?<ver>\d[\d.]*)", RegexOptions.IgnoreCase);
            if (!match.Success)
            {
                return null;
            }

            var version = match.Groups["ver"].Value;
            switch (match.Groups["id"].Value.ToLowerInvariant())
            {
                case "netstandard":
                    return ".NETStandard,Version=v" + version;
                case "netcoreapp":
                    return ".NETCoreApp,Version=v" + version;
                default:
                    // net48 and net461 are .NET Framework (one digit per part); net5.0 and later keep a dot and are not.
                    return version.Contains(".")
                        ? ".NETCoreApp,Version=v" + version
                        : ".NETFramework,Version=v" + string.Join(".", version.ToCharArray());
            }
        }

        /// <summary>"[8.0.11, )" → "8.0.11".</summary>
        private static string CleanRange(string range)
        {
            if (string.IsNullOrWhiteSpace(range))
            {
                return null;
            }

            var match = Regex.Match(range, @"[\[\(]\s*([^,\s\)\]]+)");
            return match.Success ? match.Groups[1].Value : range.Trim();
        }

        private static AssetsInfo ReadPackagesConfig(string projectFile)
        {
            try
            {
                var path = Path.Combine(Path.GetDirectoryName(projectFile), "packages.config");
                if (!File.Exists(path))
                {
                    return null;
                }

                var info = new AssetsInfo();
                foreach (var package in XDocument.Load(path).Descendants().Where(e => e.Name.LocalName == "package"))
                {
                    var id = (string)package.Attribute("id");
                    if (!string.IsNullOrEmpty(id))
                    {
                        info.Add(id, (string)package.Attribute("version"));
                    }
                }

                return info;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return null;
            }
        }

        /// <summary>Target frameworks written in the project file itself (no props files, no MSBuild evaluation).</summary>
        private static List<string> FrameworksFromProjectFile(string projectFile)
        {
            var result = new List<string>();
            try
            {
                var document = XDocument.Load(projectFile);
                string Value(string name) => document.Descendants().FirstOrDefault(e => e.Name.LocalName == name)?.Value.Trim();

                var many = Value("TargetFrameworks") ?? Value("TargetFramework");
                if (!string.IsNullOrEmpty(many) && !many.Contains("$("))
                {
                    result.AddRange(many.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries).Select(t => t.Trim()));
                }
                else if (Value("TargetFrameworkVersion") is string legacy && legacy.Length > 0)
                {
                    result.Add("net" + legacy.TrimStart('v', 'V').Replace(".", string.Empty)); // v4.8 → net48
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Not an XML project file.
            }

            return result;
        }

        // ---------- Text ----------

        private static void Describe(StringBuilder text, ProjectEntry entry, string root, bool includePackages, int maxPackages)
        {
            var traits = new List<string>();
            if (!string.IsNullOrEmpty(entry.Language))
            {
                traits.Add(entry.Language);
            }

            if (!string.IsNullOrEmpty(entry.OutputKind))
            {
                traits.Add(entry.OutputKind);
            }

            traits.Add(entry.Frameworks.Count > 0 ? string.Join("; ", entry.Frameworks) : "target framework unknown");

            text.Append(entry.Name).Append("  (").Append(string.Join(", ", traits)).Append(")  ")
                .Append(PathUtilities.ToDisplay(PathUtilities.MakeRelative(entry.FilePath, root))).Append('\n');
            text.Append("  references: ").Append(entry.References.Count == 0 ? "none" : string.Join(", ", entry.References)).Append('\n');

            if (!includePackages)
            {
                return;
            }

            if (entry.Assets == null)
            {
                text.Append("  packages: unknown (the project is not restored, or its obj folder is elsewhere)\n");
                return;
            }

            var packages = entry.Assets.Packages;
            if (packages.Count == 0)
            {
                text.Append("  packages: none\n");
                return;
            }

            var listed = packages.Take(maxPackages).Select(p => p.Key + (p.Value.Count > 0 ? " " + string.Join("/", p.Value) : string.Empty));
            text.Append("  packages: ").Append(string.Join(", ", listed));
            text.Append(packages.Count > maxPackages ? $", …and {packages.Count - maxPackages} more\n" : "\n");
        }

        private static void DescribeOther(StringBuilder text, DteProject project, string root) =>
            text.Append(project.Name).Append("  (").Append(project.Kind).Append(")  ")
                .Append(PathUtilities.ToDisplay(PathUtilities.MakeRelative(project.FullPath, root))).Append('\n');

        private sealed class ProjectEntry
        {
            public string Name;
            public string FilePath;
            public string Language;
            public string OutputKind;
            public List<string> Frameworks = new List<string>();
            public SortedSet<string> References = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
            public AssetsInfo Assets;
        }

        /// <summary>Direct package dependencies by name; a package can have a different version per target framework.</summary>
        private sealed class AssetsInfo
        {
            public List<string> Frameworks = new List<string>();
            public SortedDictionary<string, List<string>> Packages = new SortedDictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);

            public void Add(string name, string version)
            {
                if (!Packages.TryGetValue(name, out var versions))
                {
                    versions = new List<string>();
                    Packages[name] = versions;
                }

                if (!string.IsNullOrEmpty(version) && !versions.Contains(version))
                {
                    versions.Add(version);
                }
            }
        }

        private sealed class VisualStudioState
        {
            public string SolutionPath;
            public string Configuration;
            public List<string> StartupPaths = new List<string>();
            public List<DteProject> Projects = new List<DteProject>();
        }

        private sealed class DteProject
        {
            public string Name;
            public string FullPath;
            public string Kind;
        }
    }
}
