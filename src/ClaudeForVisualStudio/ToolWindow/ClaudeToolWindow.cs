using System.Runtime.InteropServices;
using ClaudeForVisualStudio.Infrastructure;
using Microsoft.VisualStudio.Shell;

namespace ClaudeForVisualStudio.ToolWindow
{
    /// <summary>The "Claude Code" tool window.</summary>
    [Guid(PackageGuids.ToolWindowString)]
    public sealed class ClaudeToolWindow : ToolWindowPane
    {
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_CHAR = 0x0102;
        private const int VK_F1 = 0x70;
        private const int VK_F12 = 0x7B;
        private const string Title = "Claude Code";
        private const string TitleWithMarker = "Claude Code \u25CF"; // "●": something happened while the window was hidden

        public ClaudeToolWindow()
            : base(null)
        {
            Caption = Title;
            Control = new ClaudeToolWindowControl();
            Control.AttentionChanged += on =>
            {
                ThreadHelper.ThrowIfNotOnUIThread();
                Caption = on ? TitleWithMarker : Title;
            };
            Content = Control;
        }

        public ClaudeToolWindowControl Control { get; }

        /// <summary>
        /// Visual Studio treats key presses as shortcuts before they reach the WebView2 (Enter, arrows, Tab,
        /// Ctrl+C/V...). While the WebView has focus, the key is dispatched straight to it and reported as handled.
        /// F1-F12 and Alt combinations (WM_SYSKEYDOWN) still go to Visual Studio.
        /// </summary>
        protected override bool PreProcessMessage(ref System.Windows.Forms.Message m)
        {
            var isKeyMessage = m.Msg == WM_KEYDOWN || m.Msg == WM_KEYUP || m.Msg == WM_CHAR;
            if (!isKeyMessage || !Control.IsWebViewFocused())
            {
                return base.PreProcessMessage(ref m);
            }

            var virtualKey = (int)m.WParam.ToInt64();
            if (m.Msg != WM_CHAR && virtualKey >= VK_F1 && virtualKey <= VK_F12)
            {
                return base.PreProcessMessage(ref m);
            }

            var message = new NativeMethods.MSG
            {
                hwnd = m.HWnd,
                message = (uint)m.Msg,
                wParam = m.WParam,
                lParam = m.LParam,
            };
            NativeMethods.TranslateMessage(ref message);
            NativeMethods.DispatchMessage(ref message);
            return true;
        }

        protected override void Dispose(bool disposing)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (disposing)
            {
                Control.Dispose();
            }

            base.Dispose(disposing);
        }
    }
}
