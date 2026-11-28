using System;
using System.Collections.Concurrent;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Infrastructure;

namespace ClaudeForVisualStudio.Cli
{
    /// <summary>The version of the installed Claude Code CLI, used to decide which flags can be passed.</summary>
    internal static class CliVersion
    {
        private static readonly ConcurrentDictionary<string, Version> Cache = new ConcurrentDictionary<string, Version>(StringComparer.OrdinalIgnoreCase);

        /// <summary>The CLI's version, or null when it cannot be determined (then newer flags are simply not used).</summary>
        public static async Task<Version> GetAsync(CliInfo cli, string workingDirectory)
        {
            if (cli == null)
            {
                return null;
            }

            if (Cache.TryGetValue(cli.Path, out var cached))
            {
                return cached;
            }

            try
            {
                var result = await ProcessRunner.RunAsync(cli.Path, "--version", workingDirectory, null, 15_000);
                var match = Regex.Match(result.Output, @"(\d+)\.(\d+)\.(\d+)");
                if (result.Succeeded && match.Success)
                {
                    var version = new Version(int.Parse(match.Groups[1].Value), int.Parse(match.Groups[2].Value), int.Parse(match.Groups[3].Value));
                    Cache[cli.Path] = version;
                    return version;
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // An unknown version only means that newer flags are left out.
            }

            return null;
        }

        public static bool AtLeast(Version version, int major, int minor, int build) =>
            version != null && version >= new Version(major, minor, build);
    }
}
