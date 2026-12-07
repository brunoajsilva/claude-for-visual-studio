using System;
using System.IO;
using ClaudeForVisualStudio.Infrastructure;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>
    /// Preferences chosen in the Claude window itself (model, permission mode, verification mode, budgets, the skipped update),
    /// and the cost per day shown against those budgets, stored in %LOCALAPPDATA%. Everything else comes from Tools > Options.
    /// </summary>
    internal static class SettingsStore
    {
        private static readonly string[] PersistedKeys = { "model", "permissionMode", "autoVerify", "budgetDaily", "budgetMonthly", "spend", "updateSkip", "shield" };

        private static string FilePath => Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ClaudeForVisualStudio", "settings.json");

        public static JObject Load()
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

        public static void Save(JObject settings)
        {
            var persisted = new JObject();
            foreach (var key in PersistedKeys)
            {
                persisted[key] = settings[key];
            }

            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(FilePath));
                File.WriteAllText(FilePath, persisted.ToString());
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Preferences are a convenience; failing to save them is not worth interrupting the user.
            }
        }
    }
}
