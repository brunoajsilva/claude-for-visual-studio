using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Threading;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Services;
using EnvDTE;
using EnvDTE80;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Editor
{
    /// <summary>Everything that touches the editor: active file and selection, opening files, diffs and the Error List.</summary>
    internal sealed class EditorService
    {
        private const int MaxSelectionLength = 200_000;
        private const int MaxErrorListItems = 100;

        private DispatcherTimer _pollTimer;
        private string _lastContextKey;

        private EditorService()
        {
        }

        /// <summary>Raised on the UI thread when the active file or selection changes (an empty object when no file is open).</summary>
        public event Action<JObject> ContextChanged;

        public static EditorService Instance { get; } = new EditorService();

        private static DTE2 Dte
        {
            get
            {
                ThreadHelper.ThrowIfNotOnUIThread();
                return Package.GetGlobalService(typeof(SDTE)) as DTE2;
            }
        }

        /// <summary>
        /// Starts watching the active file and selection. Polling every 400 ms is cheap and, unlike per-view
        /// events, works the same for every kind of document window.
        /// </summary>
        public void Start()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_pollTimer != null)
            {
                return;
            }

            _pollTimer = new DispatcherTimer(TimeSpan.FromMilliseconds(400), DispatcherPriority.Background, OnPollTimerTick, Dispatcher.CurrentDispatcher);
            _pollTimer.Start();
        }

        /// <summary>Sends the current context now, even if it did not change.</summary>
        public void PushContextNow()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            _lastContextKey = null;
            Poll();
        }

        /// <summary>The active document and selection, or null when no document is open.</summary>
        public JObject GetCurrentContext()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var document = Dte?.ActiveDocument;
            if (document == null || string.IsNullOrEmpty(document.FullName))
            {
                return null;
            }

            var root = WorkspaceService.Instance.GetRoot();
            var context = new JObject
            {
                ["path"] = document.FullName,
                ["rel"] = PathUtilities.MakeRelative(document.FullName, root),
                ["language"] = document.Language,
            };

            if (document.Selection is TextSelection selection && !selection.IsEmpty)
            {
                var top = selection.TopPoint.Line;
                var bottom = selection.BottomPoint.Line;
                if (bottom > top && selection.BottomPoint.AtStartOfLine)
                {
                    bottom--; // a selection that ends at the start of the next line does not include it
                }

                var text = selection.Text ?? string.Empty;
                if (text.Length > MaxSelectionLength)
                {
                    text = text.Substring(0, MaxSelectionLength);
                }

                context["selection"] = new JObject { ["startLine"] = top, ["endLine"] = bottom, ["text"] = text };
            }

            return context;
        }

        public void OpenFile(string path, int? line)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (!File.Exists(path))
            {
                return;
            }

            var dte = Dte;
            dte.ItemOperations.OpenFile(path, EnvDTE.Constants.vsViewKindTextView);
            if (line.HasValue && line.Value > 0 && dte.ActiveDocument?.Selection is TextSelection selection)
            {
                try
                {
                    selection.GotoLine(line.Value, false);
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    // The line is past the end of the file, or the document is not a text view.
                }
            }
        }

        /// <summary>Inserts text at the caret of the active document, as one undo step.</summary>
        public void InsertText(string text)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var dte = Dte;
            if (!(dte?.ActiveDocument?.Selection is TextSelection selection))
            {
                return;
            }

            dte.UndoContext.Open("Insert text from Claude");
            try
            {
                selection.Insert(text, (int)vsInsertFlags.vsInsertFlagsContainNewText);
            }
            finally
            {
                dte.UndoContext.Close();
            }

            dte.ActiveDocument.Activate();
        }

        /// <summary>Opens Visual Studio's diff window comparing the current content with Claude's version.</summary>
        public void OpenDiff(string path, string original, string modified, string title)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var directory = Path.Combine(Path.GetTempPath(), "ClaudeForVisualStudio", "diff", Guid.NewGuid().ToString("N").Substring(0, 8));
            Directory.CreateDirectory(directory);

            var name = Path.GetFileName(path);
            if (string.IsNullOrEmpty(name))
            {
                name = "file.txt";
            }

            var left = Path.Combine(directory, "current_" + name);
            var right = Path.Combine(directory, "claude_" + name);
            File.WriteAllText(left, original ?? string.Empty);
            File.WriteAllText(right, modified ?? string.Empty);

            if (!(Package.GetGlobalService(typeof(SVsDifferenceService)) is IVsDifferenceService differenceService))
            {
                return;
            }

            const uint options = (uint)(__VSDIFFSERVICEOPTIONS.VSDIFFOPT_LeftFileIsTemporary | __VSDIFFSERVICEOPTIONS.VSDIFFOPT_RightFileIsTemporary);
            differenceService.OpenComparisonWindow2(left, right, title ?? name, path, "Current", "Proposed by Claude", title ?? name, null, options);
        }

        /// <summary>Errors and warnings currently in the Error List.</summary>
        public JArray GetErrorList()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var result = new JArray();
            var items = Dte?.ToolWindows?.ErrorList?.ErrorItems;
            if (items == null)
            {
                return result;
            }

            var root = WorkspaceService.Instance.GetRoot();
            for (var i = 1; i <= items.Count && result.Count < MaxErrorListItems; i++)
            {
                ErrorItem item;
                try
                {
                    item = items.Item(i);
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    continue; // the Error List changed while it was being read
                }

                if (item.ErrorLevel == vsBuildErrorLevel.vsBuildErrorLevelLow)
                {
                    continue; // messages
                }

                result.Add(new JObject
                {
                    ["file"] = PathUtilities.MakeRelative(item.FileName, root),
                    ["line"] = item.Line,
                    ["description"] = item.Description,
                    ["project"] = item.Project,
                    ["severity"] = item.ErrorLevel == vsBuildErrorLevel.vsBuildErrorLevelHigh ? "error" : "warning",
                });
            }

            return result;
        }

        /// <summary>True when Visual Studio's main window is the active window (false if it cannot be told).</summary>
        public bool IsMainWindowForeground()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var handle = MainWindowHandle();
            return handle != IntPtr.Zero && NativeMethods.GetForegroundWindow() == handle;
        }

        /// <summary>Brings Visual Studio to the front, restoring it if minimised (best effort: Windows may refuse).</summary>
        public void ActivateMainWindow()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var handle = MainWindowHandle();
            if (handle == IntPtr.Zero)
            {
                return;
            }

            if (NativeMethods.IsIconic(handle))
            {
                NativeMethods.ShowWindow(handle, NativeMethods.SW_RESTORE);
            }

            NativeMethods.SetForegroundWindow(handle);
        }

        /// <summary>Flashes Visual Studio in the taskbar when Claude needs the user and VS is in the background.</summary>
        public void RequestAttention()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                var handle = MainWindowHandle();
                if (handle == IntPtr.Zero || NativeMethods.GetForegroundWindow() == handle)
                {
                    return;
                }

                var info = new NativeMethods.FLASHWINFO
                {
                    cbSize = (uint)Marshal.SizeOf(typeof(NativeMethods.FLASHWINFO)),
                    hwnd = handle,
                    dwFlags = NativeMethods.FLASHW_ALL | NativeMethods.FLASHW_TIMERNOFG,
                    uCount = 3,
                };
                NativeMethods.FlashWindowEx(ref info);
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Best effort: the main window is not available (shutting down).
            }
        }

        private IntPtr MainWindowHandle()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                // Window.HWnd is an int in older SDKs and an IntPtr in newer ones; the cast works for both.
                return (IntPtr)Dte.MainWindow.HWnd;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return IntPtr.Zero; // shutting down
            }
        }

        private void OnPollTimerTick(object sender, EventArgs e)
        {
            ThreadHelper.ThrowIfNotOnUIThread(); // DispatcherTimer ticks on the dispatcher that created it: the UI thread
            Poll();
        }

        private void Poll()
        {
            ThreadHelper.ThrowIfNotOnUIThread();

            // Runs from a timer on the UI thread: an exception escaping here would crash Visual Studio.
            try
            {
                var context = GetCurrentContext();
                var key = context?.ToString(Newtonsoft.Json.Formatting.None) ?? string.Empty;
                if (key == _lastContextKey)
                {
                    return;
                }

                _lastContextKey = key;
                ContextChanged?.Invoke(context ?? new JObject());
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Documents that are closing, or that are not text documents, can throw from DTE; try again on the next tick.
            }
        }
    }
}
