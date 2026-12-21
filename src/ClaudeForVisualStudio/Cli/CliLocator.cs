using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using ClaudeForVisualStudio.Infrastructure;

namespace ClaudeForVisualStudio.Cli
{
    /// <summary>Location of the Claude Code CLI on this machine.</summary>
    internal sealed class CliInfo
    {
        public CliInfo(string path)
        {
            Path = path;
        }

        public string Path { get; }

        /// <summary>True for claude.cmd (npm install), which has to run through cmd.exe.</summary>
        public bool IsBatchShim =>
            Path.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) || Path.EndsWith(".bat", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Finds the Claude Code CLI on Windows.</summary>
    internal static class CliLocator
    {
        /// <summary>Returns the CLI to use, or null when it is not installed.</summary>
        /// <param name="overridePath">Path configured in Tools > Options; when set, no search is made.</param>
        public static CliInfo Find(string overridePath)
        {
            if (!string.IsNullOrWhiteSpace(overridePath))
            {
                var path = Environment.ExpandEnvironmentVariables(overridePath.Trim().Trim('"'));
                return File.Exists(path) ? Resolve(path) : null;
            }

            var found = Candidates().FirstOrDefault(SafeExists);
            return found == null ? null : Resolve(found);
        }

        private static CliInfo Resolve(string path)
        {
            var info = new CliInfo(path);
            if (!info.IsBatchShim)
            {
                return info;
            }

            // Recent npm installs also ship the native binary; using it avoids going through cmd.exe.
            var native = NativeBinaryNextToNpmShim(path);
            return native != null ? new CliInfo(native) : info;
        }

        private static IEnumerable<string> Candidates()
        {
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            // Native installer.
            yield return Path.Combine(home, ".local", "bin", "claude.exe");
            yield return Path.Combine(localAppData, "Programs", "claude", "claude.exe");

            // PATH, including entries added after Visual Studio started.
            var directories = ProcessRunner.CurrentPath(Environment.GetEnvironmentVariable("PATH"))
                .Split(';')
                .Select(d => d.Trim().Trim('"'))
                .Where(d => d.Length > 0)
                .Distinct(StringComparer.OrdinalIgnoreCase);

            foreach (var directory in directories)
            {
                string[] files;
                try
                {
                    var expanded = Environment.ExpandEnvironmentVariables(directory);
                    if (!ProcessRunner.IsFullyQualified(expanded))
                    {
                        continue; // relative to the current folder, which can be the solution's
                    }

                    files = new[] { Path.Combine(expanded, "claude.exe"), Path.Combine(expanded, "claude.cmd") };
                }
                catch (ArgumentException)
                {
                    continue; // malformed PATH entry (invalid characters)
                }

                foreach (var file in files)
                {
                    yield return file;
                }
            }

            // Global npm folder.
            yield return Path.Combine(appData, "npm", "claude.cmd");
        }

        private static string NativeBinaryNextToNpmShim(string shim)
        {
            var npmDirectory = Path.GetDirectoryName(shim);
            if (npmDirectory == null)
            {
                return null;
            }

            var scope = Path.Combine(npmDirectory, "node_modules", "@anthropic-ai");
            var architecture = string.Equals(Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE"), "ARM64", StringComparison.OrdinalIgnoreCase) ? "arm64" : "x64";
            var candidates = new[]
            {
                Path.Combine(scope, "claude-code-win32-" + architecture, "claude.exe"),
                Path.Combine(scope, "claude-code", "node_modules", "@anthropic-ai", "claude-code-win32-" + architecture, "claude.exe"),
                Path.Combine(scope, "claude-code", "bin", "claude.exe"),
            };
            return candidates.FirstOrDefault(SafeExists);
        }

        private static bool SafeExists(string path)
        {
            try
            {
                return File.Exists(path);
            }
            catch (ArgumentException)
            {
                return false;
            }
        }
    }
}
