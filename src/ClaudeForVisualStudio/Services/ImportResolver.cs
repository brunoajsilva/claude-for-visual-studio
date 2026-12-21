using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>Result of expanding a memory file and the files it imports with <c>@path</c>.</summary>
    internal sealed class ResolvedContext
    {
        /// <summary>The file's own text followed by every imported file, each under a comment header.</summary>
        public string Text { get; set; } = string.Empty;

        /// <summary>Imported files that were found (the root file is not counted).</summary>
        public List<string> Imported { get; } = new List<string>();

        /// <summary>Imports that look like a path but do not exist.</summary>
        public List<string> Missing { get; } = new List<string>();
    }

    /// <summary>
    /// Expands <c>@path</c> imports the way Claude Code does for CLAUDE.md: relative paths resolve against the importing
    /// file, <c>~</c> is the user folder, a space in a path is written <c>\ </c>, code spans and fenced code blocks are not
    /// scanned, and imports nest at most four hops deep.
    /// </summary>
    internal static class ImportResolver
    {
        public const int MaxDepth = 4;

        private static readonly Regex ImportPattern = new Regex(@"(?<![\w.`@/\\])@((?:\\ |[^\s`""'()<>\[\]])+)", RegexOptions.Compiled);
        private static readonly Regex CodeSpan = new Regex(@"`[^`\r\n]*`", RegexOptions.Compiled);

        public static ResolvedContext Resolve(string path)
        {
            var result = new ResolvedContext();
            var text = new StringBuilder();
            var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Expand(path, 0, visited, text, result, isRoot: true);
            result.Text = text.ToString();
            return result;
        }

        /// <summary>The import targets written in <paramref name="text"/>, unescaped and not yet resolved.</summary>
        public static List<string> FindImports(string text)
        {
            var found = new List<string>();
            var inFence = false;
            foreach (var rawLine in (text ?? string.Empty).Split('\n'))
            {
                var line = rawLine.TrimEnd('\r');
                var trimmed = line.TrimStart();
                if (trimmed.StartsWith("```", StringComparison.Ordinal) || trimmed.StartsWith("~~~", StringComparison.Ordinal))
                {
                    inFence = !inFence;
                    continue;
                }

                if (inFence)
                {
                    continue;
                }

                var scannable = CodeSpan.Replace(line, " ");
                foreach (Match match in ImportPattern.Matches(scannable))
                {
                    var target = match.Groups[1].Value.Replace("\\ ", " ").TrimEnd('.', ',', ';', ':', '!', '?');
                    if (target.Length > 0)
                    {
                        found.Add(target);
                    }
                }
            }

            return found;
        }

        /// <summary>Absolute path of an import target, or null when it cannot be a path or is on a network server the importing file has no right to reach.</summary>
        public static string ResolveTarget(string target, string importingFile)
        {
            try
            {
                var expanded = target.Replace('/', '\\');
                if (expanded == "~" || expanded.StartsWith("~\\", StringComparison.Ordinal))
                {
                    expanded = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), expanded.Length > 2 ? expanded.Substring(2) : string.Empty);
                }

                if (!Path.IsPathRooted(expanded))
                {
                    expanded = Path.Combine(Path.GetDirectoryName(importingFile) ?? string.Empty, expanded);
                }

                var full = Path.GetFullPath(expanded);
                return PathUtilities.IsForeignNetworkPath(full, importingFile) && !IsUserMemoryFile(importingFile) ? null : full;
            }
            catch (Exception ex) when (ex is ArgumentException || ex is NotSupportedException || ex is PathTooLongException)
            {
                return null;
            }
        }

        /// <summary>Files in ~/.claude are the user's own, so they may import from any server; a CLAUDE.md in a repository may not.</summary>
        private static bool IsUserMemoryFile(string path)
        {
            var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude") + "\\";
            return path.StartsWith(folder, StringComparison.OrdinalIgnoreCase);
        }

        private static void Expand(string path, int depth, HashSet<string> visited, StringBuilder output, ResolvedContext result, bool isRoot)
        {
            string full;
            try
            {
                full = Path.GetFullPath(path);
            }
            catch (Exception ex) when (ex is ArgumentException || ex is NotSupportedException || ex is PathTooLongException)
            {
                result.Missing.Add(path);
                return;
            }

            if (!visited.Add(full))
            {
                return; // already included (also stops import cycles)
            }

            string text;
            try
            {
                text = File.ReadAllText(full);
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                if (isRoot)
                {
                    throw;
                }

                result.Missing.Add(path);
                return;
            }

            if (!isRoot)
            {
                result.Imported.Add(full);
                output.Append("\n\n");
            }

            output.Append("<!-- context: ").Append(PathUtilities.ToDisplay(full)).Append(" -->\n");
            output.Append(text.TrimEnd()).Append('\n');

            if (depth >= MaxDepth)
            {
                return;
            }

            foreach (var target in FindImports(text))
            {
                var resolved = ResolveTarget(target, full);
                if (resolved == null)
                {
                    if (LooksLikePath(target))
                    {
                        result.Missing.Add(target);
                    }

                    continue;
                }

                if (File.Exists(resolved))
                {
                    Expand(resolved, depth + 1, visited, output, result, isRoot: false);
                }
                else if (!Directory.Exists(resolved) && LooksLikePath(target))
                {
                    result.Missing.Add(resolved);
                }
            }
        }

        /// <summary>Text such as @mention or a Python decorator is not an import; a path with a separator or a file extension is.</summary>
        private static bool LooksLikePath(string target) =>
            target.IndexOf('/') >= 0 || target.IndexOf('\\') >= 0 || target.StartsWith("~", StringComparison.Ordinal)
            || Regex.IsMatch(target, @"\.(md|markdown|txt)$", RegexOptions.IgnoreCase);
    }
}
