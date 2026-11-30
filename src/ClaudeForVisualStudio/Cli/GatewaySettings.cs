using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Microsoft.Win32;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Cli
{
    /// <summary>
    /// Support for people who run Claude Code through an LLM gateway (a proxy set with ANTHROPIC_BASE_URL).
    /// The CLI can ask such a gateway for its models (GET /v1/models) and add them to the model list, but only when
    /// CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1. The CLI itself skips discovery without a custom base URL, so
    /// setting the variable is harmless when no proxy is configured.
    /// </summary>
    /// <remarks>
    /// The CLI reads a variable from the <c>env</c> block of its settings before the process environment, in this order:
    /// managed settings, .claude/settings.local.json, .claude/settings.json, the user's settings.json (checked against
    /// CLI 2.1.332). Server-managed settings (from the claude.ai console) cannot be read from here; with only those,
    /// the gateway is not detected and the page simply shows its models without the host name.
    /// </remarks>
    internal static class GatewaySettings
    {
        public const string DiscoveryVariable = "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY";

        private const string BaseUrlVariable = "ANTHROPIC_BASE_URL";
        private const string PolicyKey = @"SOFTWARE\Policies\ClaudeCode";

        private static readonly string[] ProviderVariables = { "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY" };

        /// <summary>
        /// Switches model discovery on for a CLI process unless the user already set the variable in the environment
        /// (an explicit 0 is respected). A value in a settings file needs no help: the CLI prefers it anyway.
        /// </summary>
        public static void ApplyTo(System.Collections.Specialized.StringDictionary environment, bool discoverModels)
        {
            if (discoverModels && string.IsNullOrEmpty(ReadVariable(DiscoveryVariable)))
            {
                environment[DiscoveryVariable] = "1";
            }
        }

        /// <summary>True when discovery will run for a session started in <paramref name="workingDirectory"/>.</summary>
        public static bool IsDiscoveryEnabled(bool discoverModels, string workingDirectory)
        {
            var value = Resolve(DiscoveryVariable, ReadEnvBlocks(workingDirectory));
            return string.IsNullOrEmpty(value) ? discoverModels : IsTrue(value);
        }

        /// <summary>
        /// The host name of the gateway Claude Code will use, or null for the Anthropic API and for providers such as
        /// Bedrock (discovery does not apply to them).
        /// </summary>
        public static string FindHost(string workingDirectory)
        {
            var blocks = ReadEnvBlocks(workingDirectory);
            if (ProviderVariables.Any(name => IsTrue(Resolve(name, blocks))))
            {
                return null;
            }

            var baseUrl = Resolve(BaseUrlVariable, blocks);
            if (string.IsNullOrWhiteSpace(baseUrl) || !Uri.TryCreate(baseUrl.Trim(), UriKind.Absolute, out var uri))
            {
                return null;
            }

            return string.Equals(uri.Host, "api.anthropic.com", StringComparison.OrdinalIgnoreCase) ? null : uri.Host;
        }

        /// <summary>The value the CLI will see: the first settings env block that sets it, then the environment.</summary>
        private static string Resolve(string name, IEnumerable<JObject> blocks)
        {
            foreach (var block in blocks)
            {
                var token = block[name];
                if (token != null && token.Type != JTokenType.Null)
                {
                    return token.ToString();
                }
            }

            return ReadVariable(name);
        }

        private static bool IsTrue(string value)
        {
            value = (value ?? string.Empty).Trim();
            return value.Length > 0 && value != "0" && !value.Equals("false", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>A variable from this process, or as the user or machine have it now (Visual Studio may have started earlier).</summary>
        private static string ReadVariable(string name)
        {
            foreach (var target in new[] { EnvironmentVariableTarget.Process, EnvironmentVariableTarget.User, EnvironmentVariableTarget.Machine })
            {
                var value = Environment.GetEnvironmentVariable(name, target);
                if (!string.IsNullOrEmpty(value))
                {
                    return value;
                }
            }

            return null;
        }

        /// <summary>The env blocks of the settings the CLI reads, highest precedence first.</summary>
        private static List<JObject> ReadEnvBlocks(string workingDirectory)
        {
            var documents = new List<JObject>
            {
                ParseOrNull(ReadPolicy(RegistryHive.LocalMachine)),
                ParseOrNull(ReadFile(Path.Combine(ProgramFiles(), "ClaudeCode", "managed-settings.json"))),
                ParseOrNull(ReadPolicy(RegistryHive.CurrentUser)),
            };

            if (!string.IsNullOrWhiteSpace(workingDirectory))
            {
                documents.Add(ParseOrNull(ReadFile(Path.Combine(workingDirectory, ".claude", "settings.local.json"))));
                documents.Add(ParseOrNull(ReadFile(Path.Combine(workingDirectory, ".claude", "settings.json"))));
            }

            documents.Add(ParseOrNull(ReadFile(Path.Combine(UserConfigFolder(), "settings.json"))));
            return documents.Select(d => d?["env"] as JObject).Where(e => e != null).ToList();
        }

        private static string UserConfigFolder()
        {
            var custom = ReadVariable("CLAUDE_CONFIG_DIR");
            return string.IsNullOrWhiteSpace(custom)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude")
                : Environment.ExpandEnvironmentVariables(custom.Trim());
        }

        private static string ProgramFiles()
        {
            // The managed file lives under the 64-bit Program Files even when this process is 32-bit.
            var native = Environment.GetEnvironmentVariable("ProgramW6432");
            return string.IsNullOrEmpty(native) ? Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) : native;
        }

        private static string ReadFile(string path)
        {
            try
            {
                return File.Exists(path) ? File.ReadAllText(path) : null;
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException || ex is ArgumentException || ex is NotSupportedException)
            {
                return null;
            }
        }

        private static string ReadPolicy(RegistryHive hive)
        {
            try
            {
                using (var root = RegistryKey.OpenBaseKey(hive, RegistryView.Registry64))
                using (var key = root.OpenSubKey(PolicyKey))
                {
                    return key?.GetValue("Settings") as string;
                }
            }
            catch (Exception ex) when (ex is System.Security.SecurityException || ex is UnauthorizedAccessException || ex is IOException || ex is PlatformNotSupportedException)
            {
                return null;
            }
        }

        private static JObject ParseOrNull(string json)
        {
            if (string.IsNullOrWhiteSpace(json))
            {
                return null;
            }

            try
            {
                return JObject.Parse(json);
            }
            catch (Newtonsoft.Json.JsonException)
            {
                return null; // a broken settings file just means nothing is detected from it
            }
        }
    }
}
