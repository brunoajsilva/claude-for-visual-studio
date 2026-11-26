using System;
using System.Runtime.InteropServices;
using System.Threading;
using ClaudeForVisualStudio.Commands;
using ClaudeForVisualStudio.IdeTools;
using ClaudeForVisualStudio.Options;
using ClaudeForVisualStudio.ToolWindow;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Task = System.Threading.Tasks.Task;

namespace ClaudeForVisualStudio
{
    /// <summary>Entry point of the extension.</summary>
    [PackageRegistration(UseManagedResourcesOnly = true, AllowsBackgroundLoading = true)]
    [InstalledProductRegistration("Claude Code for Visual Studio", "Claude Code with parallel agents, inside Visual Studio.", "1.0")]
    [ProvideMenuResource("Menus.ctmenu", 1)]

    // Load in the background once a solution is open, so debugger exceptions are caught even before the window is opened.
    [ProvideAutoLoad(VSConstants.UICONTEXT.SolutionExistsAndFullyLoaded_string, PackageAutoLoadFlags.BackgroundLoad)]

    // Docked next to Solution Explorer by default, like the side panel in VS Code.
    [ProvideToolWindow(typeof(ClaudeToolWindow), Style = VsDockStyle.Tabbed, Window = "3ae79031-e1bc-11d0-8f78-00a0c9110057", Orientation = ToolWindowOrientation.Right)]
    [ProvideOptionPage(typeof(GeneralOptions), "Claude Code", "General", 0, 0, true)]
    [Guid(PackageGuids.PackageString)]
    public sealed class ClaudeForVisualStudioPackage : AsyncPackage
    {
        public static ClaudeForVisualStudioPackage Instance { get; private set; }

        public GeneralOptions Options => (GeneralOptions)GetDialogPage(typeof(GeneralOptions));

        /// <summary>Shows the Claude window (creating it if needed) and returns its content.</summary>
        public async System.Threading.Tasks.Task<ClaudeToolWindowControl> ShowClaudeAsync(bool focus = true)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(DisposalToken);
            var window = await ShowToolWindowAsync(typeof(ClaudeToolWindow), 0, create: true, cancellationToken: DisposalToken);
            if (!(window?.Frame is IVsWindowFrame frame))
            {
                throw new NotSupportedException("Could not create the Claude window.");
            }

            ErrorHandler.ThrowOnFailure(frame.Show());
            var control = ((ClaudeToolWindow)window).Control;
            if (focus)
            {
                control.FocusWebView();
            }

            return control;
        }

        protected override async Task InitializeAsync(CancellationToken cancellationToken, IProgress<ServiceProgressData> progress)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            Instance = this;
            await ClaudeCommands.InitializeAsync(this);

            DebuggerService.Instance.Start();
            DebuggerService.Instance.ExceptionCaught += state =>
            {
                ThreadHelper.ThrowIfNotOnUIThread(); // raised from a debugger event, on the UI thread
                ShowStatusBarHint();
            };
        }

        /// <summary>If the window is not open yet, a status bar hint tells the user the exception can be explained.</summary>
        private void ShowStatusBarHint()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (GetService(typeof(SVsStatusbar)) is IVsStatusbar statusBar)
            {
                statusBar.SetText("Claude: exception caught. Press Ctrl+Alt+K and choose \"Explain and fix\" to analyse it.");
            }
        }
    }
}
