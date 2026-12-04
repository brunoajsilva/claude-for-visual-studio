using System;
using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;
using System.Windows.Threading;
using Microsoft.VisualStudio.Shell;

namespace ClaudeForVisualStudio.Infrastructure
{
    /// <summary>
    /// Windows notifications through a notification-area balloon, which Windows 10 and 11 show as a regular
    /// notification. A toast would need an AppUserModelID registered for devenv.exe, which an extension does
    /// not own. The icon is only visible while a notification is pending.
    /// </summary>
    internal static class WindowsNotification
    {
        private const int BalloonTimeoutMs = 10000;

        private static NotifyIcon _icon;
        private static DispatcherTimer _hideTimer;
        private static Action _onClick;

        /// <summary>Shows a notification; <paramref name="onClick"/> runs on the UI thread when the user clicks it.</summary>
        public static void Show(string title, string text, Action onClick)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                EnsureIcon();
                _onClick = onClick;
                _icon.Visible = true;
                _icon.ShowBalloonTip(BalloonTimeoutMs, title, string.IsNullOrWhiteSpace(text) ? title : text, ToolTipIcon.None);

                // Remove the icon some time after the balloon, even if Windows never reports it closed.
                _hideTimer.Stop();
                _hideTimer.Start();
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ActivityLog.LogWarning("ClaudeForVisualStudio", "Windows notification: " + ex.Message);
            }
        }

        public static void Dispose()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            _hideTimer?.Stop();
            if (_icon != null)
            {
                _icon.Visible = false;
                _icon.Dispose();
                _icon = null;
            }
        }

        private static void EnsureIcon()
        {
            if (_icon != null)
            {
                return;
            }

            _icon = new NotifyIcon { Icon = AppIcon(), Text = "Claude Code" };
            _icon.BalloonTipClicked += (s, e) => OnClicked();
            _icon.MouseClick += (s, e) => OnClicked();
            _icon.BalloonTipClosed += (s, e) => Hide();
            _hideTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(BalloonTimeoutMs * 3) };
            _hideTimer.Tick += (s, e) => Hide();
        }

        private static void OnClicked()
        {
            try
            {
                ThreadHelper.ThrowIfNotOnUIThread(); // Windows Forms events arrive on the thread that created the icon
                var action = _onClick;
                Hide();
                action?.Invoke();
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ActivityLog.LogWarning("ClaudeForVisualStudio", "Windows notification click: " + ex.Message);
            }
        }

        private static void Hide()
        {
            try
            {
                _hideTimer?.Stop();
                if (_icon != null)
                {
                    _icon.Visible = false;
                }

                _onClick = null;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Best effort: the icon is already gone.
            }
        }

        private static Icon AppIcon()
        {
            try
            {
                using (var process = Process.GetCurrentProcess())
                {
                    return Icon.ExtractAssociatedIcon(process.MainModule.FileName) ?? SystemIcons.Information;
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return SystemIcons.Information;
            }
        }
    }
}
