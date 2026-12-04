using System;
using System.ComponentModel.Design;
using ClaudeForVisualStudio.Editor;
using ClaudeForVisualStudio.IdeTools;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.ToolWindow;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Task = System.Threading.Tasks.Task;

namespace ClaudeForVisualStudio.Commands
{
    /// <summary>Commands in the View, Tools and Debug menus and in the code editor context menu.</summary>
    internal static class ClaudeCommands
    {
        private static ClaudeForVisualStudioPackage _package;

        public static async Task InitializeAsync(ClaudeForVisualStudioPackage package)
        {
            _package = package;
            if (!(await package.GetServiceAsync(typeof(IMenuCommandService)) is OleMenuCommandService commandService))
            {
                return;
            }

            Register(commandService, PackageIds.OpenClaude, control => { });
            Register(commandService, PackageIds.NewSession, SendToPage("newSession"));
            Register(commandService, PackageIds.NewWorktreeSession, SendToPage("newWorktreeSession"));
            Register(commandService, PackageIds.ShowAgents, SendToPage("showAgents"));
            Register(commandService, PackageIds.ShowHistory, SendToPage("history"));
            Register(commandService, PackageIds.FixBuildErrors, SendToPage("fixErrors"));
            Register(commandService, PackageIds.CommitAndPullRequest, SendToPage("git"));
            Register(commandService, PackageIds.ManageContext, SendToPage("context"));
            Register(commandService, PackageIds.AskAboutSelection, control =>
            {
                ThreadHelper.ThrowIfNotOnUIThread();
                EditorService.Instance.PushContextNow();
                control.SendCommand("askAboutSelection");
            });
            Register(
                commandService,
                PackageIds.ExplainException,
                control =>
                {
                    ThreadHelper.ThrowIfNotOnUIThread();

                    // Also works when stopped at a breakpoint: then the current state is sent.
                    var state = DebuggerService.Instance.LastException ?? DebuggerService.Instance.CaptureState(includeLocals: true);
                    control.SendCommand("explainException", state);
                },
                onlyWhileDebuggerPaused: true);
        }

        /// <summary>Action that forwards a menu command to the page.</summary>
        private static Action<ClaudeToolWindowControl> SendToPage(string command) => control =>
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            control.SendCommand(command);
        };

        /// <summary>Registers a command that opens the Claude window and then runs <paramref name="action"/>.</summary>
        private static void Register(OleMenuCommandService commandService, int id, Action<ClaudeToolWindowControl> action, bool onlyWhileDebuggerPaused = false)
        {
            var command = new OleMenuCommand((s, e) => RunInClaude(action), new CommandID(PackageGuids.CommandSet, id));
            if (onlyWhileDebuggerPaused)
            {
                command.BeforeQueryStatus += (s, e) =>
                {
                    ThreadHelper.ThrowIfNotOnUIThread();
                    var dte = Package.GetGlobalService(typeof(EnvDTE.DTE)) as EnvDTE.DTE;
                    command.Visible = command.Enabled = dte?.Debugger?.CurrentMode == EnvDTE.dbgDebugMode.dbgBreakMode;
                };
            }

            commandService.AddCommand(command);
        }

        /// <summary>
        /// Opens the Claude window, waits for the page and runs <paramref name="action"/> on the UI thread.
        /// Also used by the editor's Quick Actions, which can run before the package has loaded.
        /// </summary>
        internal static void RunInClaude(Action<ClaudeToolWindowControl> action)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var package = _package ?? LoadPackage();
            if (package == null)
            {
                ActivityLog.LogError("ClaudeForVisualStudio", "The package could not be loaded.");
                return;
            }

            package.JoinableTaskFactory.RunAsync(async () =>
            {
                try
                {
                    var control = await package.ShowClaudeAsync();
                    await control.WhenReadyAsync();
                    await package.JoinableTaskFactory.SwitchToMainThreadAsync();
                    action(control);
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    await package.JoinableTaskFactory.SwitchToMainThreadAsync();
                    ActivityLog.LogError("ClaudeForVisualStudio", ex.ToString());
                }
            }).FileAndForget("ClaudeForVisualStudio/Command");
        }

        private static ClaudeForVisualStudioPackage LoadPackage()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (Package.GetGlobalService(typeof(SVsShell)) is IVsShell shell)
            {
                var guid = PackageGuids.Package;
                shell.LoadPackage(ref guid, out _);
            }

            return ClaudeForVisualStudioPackage.Instance;
        }
    }
}
