using System;
using System.Globalization;
using System.IO;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using ClaudeForVisualStudio.Bridge;
using ClaudeForVisualStudio.Commands;
using ClaudeForVisualStudio.Editor;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Services;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.ToolWindow
{
    /// <summary>Content of the tool window: a WebView2 that loads the UI from the extension's web folder.</summary>
    /// <remarks>See <see cref="BrowserView"/> for the two kinds of WebView2 element and why.</remarks>
    public sealed class ClaudeToolWindowControl : UserControl, IDisposable
    {
        private const string VirtualHost = "claude-vs.local";

        private readonly Grid _grid;
        private readonly TextBlock _status;
        private readonly TaskCompletionSource<bool> _ready = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        private BrowserView _view;
        private HostBridge _bridge;
        private bool _initializationStarted;

        public ClaudeToolWindowControl()
        {
            _status = new TextBlock { Text = "Opening Claude…", Margin = new Thickness(16), TextWrapping = TextWrapping.Wrap };
            _status.SetResourceReference(TextBlock.ForegroundProperty, EnvironmentColors.ToolWindowTextBrushKey);
            _grid = new Grid();
            _grid.Children.Add(_status);
            Content = _grid;

            var preferComposition = ClaudeForVisualStudioPackage.Instance?.Options.UseCompositionRendering ?? true;
            SetView(BrowserView.Create(preferComposition));
            SetResourceReference(BackgroundProperty, EnvironmentColors.ToolWindowBackgroundBrushKey);
            Loaded += (s, e) => StartInitialization();
            IsVisibleChanged += (s, e) =>
            {
                if (IsVisible)
                {
                    AttentionChanged?.Invoke(false); // the user is looking at the window again
                }
            };
        }

        /// <summary>Raised on the UI thread when the "needs a look" marker of the window caption turns on or off.</summary>
        public event Action<bool> AttentionChanged;

        /// <summary>Completes when the page is loaded and connected to the bridge.</summary>
        public Task WhenReadyAsync() => _ready.Task;

        public bool IsWebViewFocused() => _view.HasKeyboardFocus();

        public void FocusWebView()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_view.CoreWebView2 == null)
            {
                return;
            }

            _view.Focus();
            _bridge?.SendCommand("focus");
        }

        public void SendCommand(string name, JToken argument = null)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            _bridge?.SendCommand(name, argument);
        }

        public void Dispose()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            _bridge?.Dispose();
            _view.Dispose();
            WindowsNotification.Dispose();
        }

        /// <summary>
        /// UI language for the page: Portuguese when Visual Studio runs in Portuguese, English otherwise.
        /// New languages only need a file in web/js/i18n.
        /// </summary>
        private static string UiLanguage() =>
            CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "pt" ? "pt-PT" : "en";

        private void StartInitialization()
        {
            if (_initializationStarted)
            {
                return;
            }

            _initializationStarted = true;
            BackgroundWork.Start(InitializeAsync, "WebView");
        }

        private async Task InitializeAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            try
            {
                // The Visual Studio install folder is read-only, so WebView2 gets its own user data folder.
                var userDataFolder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ClaudeForVisualStudio", "WebView2");
                Directory.CreateDirectory(userDataFolder);
                var environment = await CoreWebView2Environment.CreateAsync(null, userDataFolder, new CoreWebView2EnvironmentOptions());
                await EnsureViewAsync(environment);

                var core = _view.CoreWebView2;
                var webRoot = Path.Combine(Path.GetDirectoryName(typeof(ClaudeToolWindowControl).Assembly.Location), "web");
                core.SetVirtualHostNameToFolderMapping(VirtualHost, webRoot, CoreWebView2HostResourceAccessKind.DenyCors);
                ConfigureSettings(core);
                ConfigureNavigation(core);

                _bridge = new HostBridge(core, pageReady: () => _ready.TrySetResult(true), attention: OnAttention);
                core.NavigationCompleted += OnFirstNavigationCompleted;
                core.Navigate($"https://{VirtualHost}/index.html?lang={UiLanguage()}");
            }
            catch (WebView2RuntimeNotFoundException)
            {
                ShowStatus("This window needs the Microsoft Edge WebView2 Runtime. Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 and restart Visual Studio.");
                _ready.TrySetException(new InvalidOperationException("WebView2 Runtime is missing."));
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ShowStatus("Could not open the Claude window: " + ex.Message);
                ActivityLog.LogError("ClaudeForVisualStudio", ex.ToString());
                _ready.TrySetException(ex);
            }
        }

        /// <summary>
        /// Creates the CoreWebView2. The composition control needs Windows.Graphics.Capture; if it cannot start,
        /// the classic control takes its place, so the window still opens (with the airspace limitation).
        /// </summary>
        private async Task EnsureViewAsync(CoreWebView2Environment environment)
        {
            _view.DefaultBackgroundColor = ThemeService.GetCurrent().Background;
            if (!_view.IsComposited)
            {
                await _view.EnsureCoreWebView2Async(environment);
                return;
            }

            try
            {
                await _view.EnsureCoreWebView2Async(environment);
                return;
            }
            catch (WebView2RuntimeNotFoundException)
            {
                throw;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ActivityLog.LogWarning("ClaudeForVisualStudio", "WebView2CompositionControl failed to start, using WebView2: " + ex);
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            SetView(BrowserView.CreateClassic());
            _view.DefaultBackgroundColor = ThemeService.GetCurrent().Background;
            await _view.EnsureCoreWebView2Async(environment);
        }

        /// <summary>Puts a (hidden) browser element in the layout, replacing the previous one.</summary>
        private void SetView(BrowserView view)
        {
            if (_view != null)
            {
                _grid.Children.Remove(_view.Element);
                try
                {
                    _view.Dispose();
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    ActivityLog.LogWarning("ClaudeForVisualStudio", "Disposing the WebView2 element: " + ex.Message);
                }
            }

            _view = view;
            _view.Element.Visibility = Visibility.Hidden;
            _grid.Children.Add(_view.Element);
        }

        private void ConfigureSettings(CoreWebView2 core)
        {
            var developerTools = ClaudeForVisualStudioPackage.Instance?.Options.EnableDevTools ?? false;
            core.Settings.AreDevToolsEnabled = developerTools;
            core.Settings.AreDefaultContextMenusEnabled = developerTools;
            core.Settings.AreBrowserAcceleratorKeysEnabled = developerTools; // no F5 reload, Ctrl+P print, etc.
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = true;
        }

        private void ConfigureNavigation(CoreWebView2 core)
        {
            // Never navigate away from the UI: external links open in the default browser.
            core.NavigationStarting += (s, e) =>
            {
                if (!e.Uri.StartsWith($"https://{VirtualHost}/", StringComparison.OrdinalIgnoreCase))
                {
                    e.Cancel = true;
                    WorkspaceService.OpenExternal(e.Uri);
                }
            };
            core.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                WorkspaceService.OpenExternal(e.Uri);
            };
            core.ProcessFailed += (s, e) =>
            {
                ActivityLog.LogError("ClaudeForVisualStudio", "WebView2 process failed: " + e.ProcessFailedKind);
                if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                {
                    try
                    {
                        core.Reload();
                    }
                    catch (Exception ex) when (ex is InvalidOperationException || ex is System.Runtime.InteropServices.COMException)
                    {
                        ShowStatus("The Claude window stopped responding. Close it and open it again (View > Other Windows > Claude Code).");
                    }
                }
                else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
                {
                    ShowStatus("The Claude window stopped responding. Close it and open it again (View > Other Windows > Claude Code).");
                }
            };
        }

        /// <summary>
        /// Claude finished a long task or needs an answer. What reaches the user depends on where they are:
        /// Visual Studio in the background gets a flashing taskbar button and a Windows notification;
        /// the Claude window hidden behind another tab gets a marker in its caption and a status bar message.
        /// Nothing happens while the user is looking at the window.
        /// </summary>
        private void OnAttention(string title, string text)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                title = string.IsNullOrWhiteSpace(title) ? "Claude Code" : title;
                var inForeground = EditorService.Instance.IsMainWindowForeground();
                if (inForeground && IsVisible)
                {
                    return;
                }

                if (!IsVisible)
                {
                    AttentionChanged?.Invoke(true);
                }

                if (Package.GetGlobalService(typeof(SVsStatusbar)) is IVsStatusbar statusBar)
                {
                    statusBar.SetText(string.IsNullOrWhiteSpace(text) ? title : $"{title}: {text}");
                }

                if (!inForeground)
                {
                    EditorService.Instance.RequestAttention();
                    if (ClaudeForVisualStudioPackage.Instance?.Options.ShowWindowsNotifications ?? true)
                    {
                        WindowsNotification.Show(title, text, OnNotificationClicked);
                    }
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ActivityLog.LogWarning("ClaudeForVisualStudio", "Attention: " + ex.Message);
            }
        }

        private static void OnNotificationClicked()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            EditorService.Instance.ActivateMainWindow();
            ClaudeCommands.RunInClaude(control => { });
        }

        private void OnFirstNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            _view.CoreWebView2.NavigationCompleted -= OnFirstNavigationCompleted;
            _view.Element.Visibility = Visibility.Visible;
            _status.Visibility = Visibility.Collapsed;

            // The page becomes usable when it says hello; the bridge then completes _ready.
        }

        private void ShowStatus(string text)
        {
            _status.Text = text;
            _status.Visibility = Visibility.Visible;
            _view.Element.Visibility = Visibility.Hidden;
        }
    }
}
