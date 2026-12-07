using System;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using System.Xml.Linq;
using ClaudeForVisualStudio.Infrastructure;
using EnvDTE;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Services
{
    /// <summary>
    /// Tells the Claude window when a newer release is on the extension's own update feed (the one
    /// Gallery.pkgdef registers). Installing stays with Visual Studio: Manage Extensions downloads and
    /// schedules the update, and a restart installs it.
    /// </summary>
    internal static class UpdateService
    {
        /// <summary>Must match Gallery.pkgdef (CI checks both).</summary>
        public const string FeedUrl = "https://brunoajsilva.github.io/claude-for-visual-studio/feed.xml";

        private static readonly XNamespace Atom = "http://www.w3.org/2005/Atom";
        private static readonly XNamespace Vsx = "http://schemas.microsoft.com/developer/vsx-syndication-schema/2010";
        private static readonly TimeSpan CacheFor = TimeSpan.FromHours(6);
        private static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };

        private static readonly SemaphoreSlim Gate = new SemaphoreSlim(1, 1);
        private static JObject _last;
        private static DateTime _lastAt;

        /// <summary>
        /// The installed version and, when the feed lists a newer one, <c>latest</c> and its release page.
        /// Never throws: offline, a missing feed or an unreadable manifest simply report no update.
        /// </summary>
        public static async Task<JObject> CheckAsync(CancellationToken cancellationToken)
        {
            await Gate.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                if (_last != null && DateTime.UtcNow - _lastAt < CacheFor)
                {
                    return _last;
                }

                var installed = InstalledVersion();
                var result = new JObject { ["installed"] = installed?.ToString() };
                if (installed != null)
                {
                    try
                    {
                        using (var response = await Http.GetAsync(FeedUrl, cancellationToken).ConfigureAwait(false))
                        {
                            if (response.IsSuccessStatusCode)
                            {
                                var feed = XDocument.Parse(await response.Content.ReadAsStringAsync().ConfigureAwait(false));
                                var entry = feed.Root?.Elements(Atom + "entry").FirstOrDefault();
                                var latestText = (string)entry?.Element(Vsx + "Vsix")?.Element(Vsx + "Version");
                                if (Version.TryParse(latestText, out var latest) && latest > installed)
                                {
                                    result["latest"] = latest.ToString();
                                    result["releaseUrl"] = ReleasePage((string)entry.Element(Atom + "content")?.Attribute("src"));
                                }
                            }
                        }
                    }
                    catch (Exception ex) when (!ex.IsCriticalFailure() && !cancellationToken.IsCancellationRequested)
                    {
                        // Offline, a proxy, or a feed that is being published: try again later.
                        return result;
                    }
                }

                _last = result;
                _lastAt = DateTime.UtcNow;
                return result;
            }
            finally
            {
                Gate.Release();
            }
        }

        /// <summary>Opens Manage Extensions, where Visual Studio lists the update from the feed.</summary>
        public static void OpenManageExtensions()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var dte = Package.GetGlobalService(typeof(DTE)) as DTE;
            if (dte == null)
            {
                throw new InvalidOperationException("Visual Studio automation is not available.");
            }

            // The command was renamed over the years; the first one this Visual Studio knows wins.
            foreach (var name in new[] { "Extensions.ManageExtensions", "Tools.ExtensionsandUpdates" })
            {
                try
                {
                    dte.ExecuteCommand(name);
                    return;
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    // Unknown in this version: try the next name.
                }
            }

            throw new InvalidOperationException("Could not open Extensions > Manage Extensions. Open it from the Extensions menu.");
        }

        /// <summary>Restarts Visual Studio (it asks to save changes first), which installs scheduled updates.</summary>
        public static void Restart()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (!(Package.GetGlobalService(typeof(SVsShell)) is IVsShell4 shell))
            {
                throw new InvalidOperationException("Visual Studio cannot be restarted from here. Close and reopen it.");
            }

            ErrorHandler.ThrowOnFailure(shell.Restart((uint)__VSRESTARTTYPE.RESTART_Normal));
        }

        /// <summary>The version in the extension.vsixmanifest installed next to this assembly (CI stamps it).</summary>
        private static Version InstalledVersion()
        {
            try
            {
                var folder = Path.GetDirectoryName(typeof(UpdateService).Assembly.Location);
                var path = Path.Combine(folder ?? string.Empty, "extension.vsixmanifest");
                if (!File.Exists(path))
                {
                    return null;
                }

                var identity = XDocument.Load(path).Descendants().FirstOrDefault(e => e.Name.LocalName == "Identity");
                return Version.TryParse((string)identity?.Attribute("Version"), out var version) ? version : null;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return null;
            }
        }

        /// <summary>…/releases/download/v1.2.3/x.vsix → …/releases/tag/v1.2.3, so "What's new" shows the release notes.</summary>
        private static string ReleasePage(string vsixUrl)
        {
            const string marker = "/releases/download/";
            var at = vsixUrl?.IndexOf(marker, StringComparison.Ordinal) ?? -1;
            if (at < 0)
            {
                return null;
            }

            var tag = vsixUrl.Substring(at + marker.Length).Split('/')[0];
            return vsixUrl.Substring(0, at) + "/releases/tag/" + tag;
        }
    }
}
