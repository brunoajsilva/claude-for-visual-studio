using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using ClaudeForVisualStudio.Infrastructure;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>
    /// The context files chosen per solution, kept in %LOCALAPPDATA% next to the other preferences:
    /// <c>{ "solutions": { "c:\src\shop": [ "C:\notes\workflows.md", { "path": "C:\notes\old.md", "enabled": false } ] },
    /// "globalDisabled": [ "C:\notes\paused.md" ] }</c>.
    /// A plain string is an enabled file (the first format of this file); an object carries the switch.
    /// <c>globalDisabled</c> holds the "all projects" files that are switched off: the shared file read by the CLI
    /// lists only the enabled ones. The files themselves are never copied or changed; only their paths are stored.
    /// </summary>
    internal static class ContextStore
    {
        private static readonly object Gate = new object();

        public static string AppDataFolder => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ClaudeForVisualStudio");

        private static string FilePath => Path.Combine(AppDataFolder, "context.json");

        /// <summary>Key of a solution folder: lower case, no trailing separator.</summary>
        public static string KeyOf(string solutionRoot) =>
            (solutionRoot ?? string.Empty).Replace('/', '\\').TrimEnd('\\').ToLowerInvariant();

        public static List<ContextEntry> GetEntries(string solutionRoot)
        {
            lock (Gate)
            {
                var root = Load();
                var list = (root["solutions"] as JObject)?[KeyOf(solutionRoot)] as JArray;
                return list == null ? new List<ContextEntry>() : list.Select(ReadEntry).Where(e => e != null).ToList();
            }
        }

        public static void SetEntries(string solutionRoot, IEnumerable<ContextEntry> entries)
        {
            lock (Gate)
            {
                var root = Load();
                var solutions = root["solutions"] as JObject;
                if (solutions == null)
                {
                    root["solutions"] = solutions = new JObject();
                }

                var key = KeyOf(solutionRoot);
                var distinct = entries.GroupBy(e => e.Path, StringComparer.OrdinalIgnoreCase).Select(g => g.First()).ToList();
                if (distinct.Count == 0)
                {
                    solutions.Remove(key);
                }
                else
                {
                    solutions[key] = new JArray(distinct.Select(WriteEntry));
                }

                Save(root);
            }
        }

        public static List<string> GetGlobalDisabled()
        {
            lock (Gate)
            {
                var list = Load()["globalDisabled"] as JArray;
                return list == null
                    ? new List<string>()
                    : list.Select(t => (string)t).Where(p => !string.IsNullOrWhiteSpace(p)).ToList();
            }
        }

        public static void SetGlobalDisabled(IEnumerable<string> paths)
        {
            lock (Gate)
            {
                var root = Load();
                var distinct = paths.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                if (distinct.Count == 0)
                {
                    root.Remove("globalDisabled");
                }
                else
                {
                    root["globalDisabled"] = new JArray(distinct);
                }

                Save(root);
            }
        }

        private static ContextEntry ReadEntry(JToken token)
        {
            if (token.Type == JTokenType.String)
            {
                var path = (string)token;
                return string.IsNullOrWhiteSpace(path) ? null : new ContextEntry(path, true);
            }

            if (token is JObject obj)
            {
                var path = (string)obj["path"];
                if (string.IsNullOrWhiteSpace(path))
                {
                    return null;
                }

                var enabled = obj["enabled"];
                return new ContextEntry(path, enabled == null || enabled.Type == JTokenType.Null || (bool)enabled);
            }

            return null;
        }

        private static JToken WriteEntry(ContextEntry entry) =>
            entry.Enabled ? (JToken)new JValue(entry.Path) : new JObject { ["path"] = entry.Path, ["enabled"] = false };

        private static JObject Load()
        {
            try
            {
                return File.Exists(FilePath) ? JObject.Parse(File.ReadAllText(FilePath)) : new JObject();
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return new JObject();
            }
        }

        private static void Save(JObject root)
        {
            Directory.CreateDirectory(AppDataFolder);
            File.WriteAllText(FilePath, root.ToString());
        }
    }
}
