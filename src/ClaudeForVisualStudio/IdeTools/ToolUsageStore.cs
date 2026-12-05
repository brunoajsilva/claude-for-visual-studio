using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using ClaudeForVisualStudio.Infrastructure;
using Microsoft.VisualStudio.Shell;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// Local counters for the Visual Studio tools Claude calls: how often, how many failed, how long they took
    /// and how much text they returned. They tell the owner which tools earn their place, since every tool's
    /// definition is sent with every request whether it is used or not. Nothing leaves the machine.
    /// </summary>
    /// <remarks>
    /// Stored in %LOCALAPPDATA%\ClaudeForVisualStudio\tool-usage.json. Writes are debounced and happen on a
    /// thread-pool thread. A missing or corrupt file simply starts a new count.
    /// </remarks>
    internal static class ToolUsageStore
    {
        private const int SaveDelayMs = 5000;

        private static readonly object Gate = new object();
        private static readonly object WriteGate = new object();
        private static readonly Dictionary<string, Entry> Tools = new Dictionary<string, Entry>(StringComparer.Ordinal);

        private static DateTime _since = DateTime.UtcNow;
        private static bool _loaded;
        private static bool _dirty;
        private static Timer _timer;

        private static string FilePath => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ClaudeForVisualStudio", "tool-usage.json");

        /// <summary>Counts one call. Never throws: statistics must not affect a tool's result.</summary>
        public static void Record(string tool, long durationMs, bool isError, int resultChars)
        {
            if (string.IsNullOrEmpty(tool))
            {
                return;
            }

            try
            {
                lock (Gate)
                {
                    EnsureLoaded();
                    if (!Tools.TryGetValue(tool, out var entry))
                    {
                        entry = new Entry();
                        Tools[tool] = entry;
                    }

                    entry.Calls++;
                    if (isError)
                    {
                        entry.Errors++;
                    }

                    entry.TotalMs += Math.Max(0, durationMs);
                    entry.ResultChars += Math.Max(0, resultChars);
                    entry.LastUsed = DateTime.UtcNow;
                    MarkDirty();
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ActivityLog.LogWarning("ClaudeForVisualStudio", "Tool usage: " + ex.Message);
            }
        }

        /// <summary>The counters as sent to the page.</summary>
        public static JObject Snapshot()
        {
            lock (Gate)
            {
                EnsureLoaded();
                return ToJson();
            }
        }

        /// <summary>Starts a new count from now.</summary>
        public static void Reset()
        {
            lock (Gate)
            {
                EnsureLoaded();
                Tools.Clear();
                _since = DateTime.UtcNow;
                MarkDirty();
            }
        }

        /// <summary>Writes pending changes now (the window is closing).</summary>
        public static void Flush()
        {
            JObject snapshot;
            lock (Gate)
            {
                if (!_dirty)
                {
                    return;
                }

                _dirty = false;
                _timer?.Dispose();
                _timer = null;
                snapshot = ToJson();
            }

            try
            {
                lock (WriteGate)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(FilePath));
                    File.WriteAllText(FilePath, snapshot.ToString());
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ActivityLog.LogWarning("ClaudeForVisualStudio", "Could not save tool usage: " + ex.Message);
            }
        }

        // Callers hold Gate.
        private static void MarkDirty()
        {
            _dirty = true;
            if (_timer == null)
            {
                _timer = new Timer(_ => Flush(), null, SaveDelayMs, Timeout.Infinite);
            }
        }

        // Callers hold Gate.
        private static void EnsureLoaded()
        {
            if (_loaded)
            {
                return;
            }

            _loaded = true;
            try
            {
                if (!File.Exists(FilePath))
                {
                    return;
                }

                var root = JObject.Parse(File.ReadAllText(FilePath));
                if (DateTime.TryParse((string)root["since"], CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var since))
                {
                    _since = since.ToUniversalTime();
                }

                foreach (var property in (root["tools"] as JObject)?.Properties() ?? Enumerable.Empty<JProperty>())
                {
                    Tools[property.Name] = new Entry
                    {
                        Calls = (long?)property.Value["calls"] ?? 0,
                        Errors = (long?)property.Value["errors"] ?? 0,
                        TotalMs = (long?)property.Value["totalMs"] ?? 0,
                        ResultChars = (long?)property.Value["resultChars"] ?? 0,
                        LastUsed = DateTime.TryParse((string)property.Value["lastUsed"], CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var last)
                            ? last.ToUniversalTime()
                            : (DateTime?)null,
                    };
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Unreadable file: start a new count.
                Tools.Clear();
                _since = DateTime.UtcNow;
            }
        }

        // Callers hold Gate.
        private static JObject ToJson()
        {
            var tools = new JObject();
            foreach (var pair in Tools.OrderBy(p => p.Key, StringComparer.Ordinal))
            {
                tools[pair.Key] = new JObject
                {
                    ["calls"] = pair.Value.Calls,
                    ["errors"] = pair.Value.Errors,
                    ["totalMs"] = pair.Value.TotalMs,
                    ["resultChars"] = pair.Value.ResultChars,
                    ["lastUsed"] = pair.Value.LastUsed?.ToString("o", CultureInfo.InvariantCulture),
                };
            }

            return new JObject { ["since"] = _since.ToString("o", CultureInfo.InvariantCulture), ["tools"] = tools };
        }

        private sealed class Entry
        {
            public long Calls;
            public long Errors;
            public long TotalMs;
            public long ResultChars;
            public DateTime? LastUsed;
        }
    }
}
