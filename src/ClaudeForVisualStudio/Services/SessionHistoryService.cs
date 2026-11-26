using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using ClaudeForVisualStudio.Infrastructure;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>
    /// Previous Claude Code sessions, read from ~/.claude/projects/&lt;encoded folder&gt;/&lt;session&gt;.jsonl.
    /// The folder name is the working directory with every non-alphanumeric character replaced by "-".
    /// </summary>
    internal static class SessionHistoryService
    {
        private const int MaxSessions = 60;
        private const int MaxLinesForTitle = 400;
        private const int MaxTranscriptLines = 20_000;

        public static JArray List(string workingDirectory)
        {
            var sessions = new List<JObject>();
            foreach (var directory in ProjectDirectories(workingDirectory))
            {
                foreach (var file in Directory.EnumerateFiles(directory, "*.jsonl"))
                {
                    try
                    {
                        var info = new FileInfo(file);
                        if (info.Length < 200)
                        {
                            continue;
                        }

                        var title = TryReadTitle(file);
                        if (title == null)
                        {
                            continue;
                        }

                        sessions.Add(new JObject
                        {
                            ["sessionId"] = Path.GetFileNameWithoutExtension(file),
                            ["title"] = title,
                            ["mtime"] = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds(),
                            ["cwd"] = workingDirectory,
                        });
                    }
                    catch (Exception ex) when (!ex.IsCriticalFailure())
                    {
                        // One unreadable session file should not hide the others.
                    }
                }
            }

            return new JArray(sessions.OrderByDescending(s => (long)s["mtime"]).Take(MaxSessions));
        }

        public static JArray LoadTranscript(string workingDirectory, string sessionId)
        {
            var lines = new JArray();
            if (string.IsNullOrEmpty(sessionId) || sessionId.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
            {
                return lines;
            }

            var file = ProjectDirectories(workingDirectory)
                .Select(directory => Path.Combine(directory, sessionId + ".jsonl"))
                .FirstOrDefault(File.Exists);
            if (file == null)
            {
                return lines;
            }

            foreach (var line in ReadLinesShared(file))
            {
                if (line.Length > 0)
                {
                    lines.Add(line);
                }

                if (lines.Count > MaxTranscriptLines)
                {
                    break;
                }
            }

            return lines;
        }

        private static string ConfigDirectory()
        {
            var custom = Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR");
            return !string.IsNullOrEmpty(custom)
                ? custom
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude");
        }

        private static IEnumerable<string> ProjectDirectories(string workingDirectory)
        {
            var projects = Path.Combine(ConfigDirectory(), "projects");
            if (string.IsNullOrEmpty(workingDirectory) || !Directory.Exists(projects))
            {
                return Enumerable.Empty<string>();
            }

            var encoded = Regex.Replace(workingDirectory.TrimEnd('\\', '/'), "[^a-zA-Z0-9]", "-");
            return Directory.EnumerateDirectories(projects)
                .Where(d => string.Equals(Path.GetFileName(d), encoded, StringComparison.OrdinalIgnoreCase));
        }

        /// <summary>The session summary when there is one, otherwise the first prompt; null for empty sessions.</summary>
        private static string TryReadTitle(string file)
        {
            string summary = null;
            string firstPrompt = null;
            try
            {
                var count = 0;
                foreach (var line in ReadLinesShared(file))
                {
                    if (++count > MaxLinesForTitle || (summary != null && firstPrompt != null))
                    {
                        break;
                    }

                    if (line.Length == 0 || line[0] != '{')
                    {
                        continue;
                    }

                    JObject entry;
                    try
                    {
                        entry = JObject.Parse(line);
                    }
                    catch (JsonException)
                    {
                        continue;
                    }

                    var type = (string)entry["type"];
                    if (type == "summary" && summary == null)
                    {
                        summary = (string)entry["summary"];
                    }
                    else if (type == "user" && firstPrompt == null && entry["isMeta"]?.Value<bool>() != true && entry["isSidechain"]?.Value<bool>() != true)
                    {
                        var text = ExtractText(entry["message"]?["content"]);
                        if (!string.IsNullOrWhiteSpace(text) && !text.TrimStart().StartsWith("<", StringComparison.Ordinal))
                        {
                            firstPrompt = Regex.Replace(text, @"\s+", " ").Trim();
                        }
                    }
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return null; // locked, unreadable or in an unexpected format
            }

            return summary ?? firstPrompt;
        }

        private static string ExtractText(JToken content)
        {
            if (content == null)
            {
                return null;
            }

            if (content.Type == JTokenType.String)
            {
                return (string)content;
            }

            return (content as JArray)?.FirstOrDefault(block => (string)block["type"] == "text")?["text"]?.ToString();
        }

        /// <summary>Reads a file the CLI may still be writing to.</summary>
        private static IEnumerable<string> ReadLinesShared(string file)
        {
            using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(stream, Encoding.UTF8))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    yield return line;
                }
            }
        }
    }
}
