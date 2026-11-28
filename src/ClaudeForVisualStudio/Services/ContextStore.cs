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
    /// <c>{ "solutions": { "c:\src\shop": [ "C:\notes\workflows.md" ] } }</c>.
    /// The files themselves are never copied or changed; only their paths are stored.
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

        public static List<string> GetFiles(string solutionRoot)
        {
            lock (Gate)
            {
                var root = Load();
                var list = (root["solutions"] as JObject)?[KeyOf(solutionRoot)] as JArray;
                return list == null ? new List<string>() : list.Select(t => (string)t).Where(p => !string.IsNullOrWhiteSpace(p)).ToList();
            }
        }

        public static void SetFiles(string solutionRoot, IEnumerable<string> paths)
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
                var distinct = paths.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                if (distinct.Count == 0)
                {
                    solutions.Remove(key);
                }
                else
                {
                    solutions[key] = new JArray(distinct);
                }

                Save(root);
            }
        }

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
