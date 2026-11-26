using System;
using System.Linq;
using System.Text;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Services;
using EnvDTE;
using EnvDTE80;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// Reads the debugger state while execution is paused (exception, call stack, locals) and notifies the
    /// Claude window when the debugger breaks because of an exception.
    /// </summary>
    internal sealed class DebuggerService
    {
        private const int MaxFrames = 25;
        private const int MaxLocals = 30;
        private const int MaxMembers = 8;
        private const int MaxValueLength = 300;
        private const int EvaluationTimeoutMs = 1500;

        private DebuggerEvents _events; // must be kept alive, or DTE stops raising the events
        private dbgEventReason _lastBreakReason;

        private DebuggerService()
        {
        }

        /// <summary>Raised on the UI thread when the debugger breaks on an exception.</summary>
        public event Action<JObject> ExceptionCaught;

        /// <summary>Raised on the UI thread when execution resumes or debugging stops after an exception.</summary>
        public event Action Resumed;

        public static DebuggerService Instance { get; } = new DebuggerService();

        /// <summary>The last exception, while the debugger is still stopped on it.</summary>
        public JObject LastException { get; private set; }

        private static DTE2 Dte
        {
            get
            {
                ThreadHelper.ThrowIfNotOnUIThread();
                return Package.GetGlobalService(typeof(SDTE)) as DTE2;
            }
        }

        public void Start()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_events != null || Dte == null)
            {
                return;
            }

            _events = Dte.Events.DebuggerEvents;
            _events.OnEnterBreakMode += OnEnterBreakMode;
            _events.OnEnterRunMode += OnLeaveBreakMode;
            _events.OnEnterDesignMode += OnLeaveBreakMode;
        }

        /// <summary>The current debugger state, or null when the debugger is not paused.</summary>
        public JObject CaptureState(bool includeLocals)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var debugger = Dte?.Debugger;
            if (debugger == null || debugger.CurrentMode != dbgDebugMode.dbgBreakMode)
            {
                return null;
            }

            var root = WorkspaceService.Instance.GetRoot();
            var state = new JObject { ["reason"] = DescribeReason(_lastBreakReason) };

            var exception = CaptureException(debugger);
            if (exception != null)
            {
                state["exception"] = exception;
            }

            var frames = CaptureFrames(debugger, root);
            state["frames"] = frames;
            var top = frames.FirstOrDefault(f => f["file"] != null);
            if (top != null)
            {
                state["location"] = new JObject { ["file"] = top["file"], ["fullPath"] = top["fullPath"], ["line"] = top["line"], ["function"] = top["function"] };
            }

            if (includeLocals)
            {
                state["locals"] = CaptureLocals(debugger);
            }

            return state;
        }

        /// <summary>Evaluates an expression in the current frame, like the Immediate window. It can run program code.</summary>
        public string Evaluate(string expression)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var debugger = Dte?.Debugger;
            if (debugger == null || debugger.CurrentMode != dbgDebugMode.dbgBreakMode)
            {
                return "The debugger is not paused. Set a breakpoint or wait for an exception.";
            }

            if (string.IsNullOrWhiteSpace(expression))
            {
                return "'expression' is required.";
            }

            var result = debugger.GetExpression(expression, true, 5000);
            if (result == null)
            {
                return "No result.";
            }

            if (!result.IsValidValue)
            {
                return $"Could not evaluate \"{expression}\": {result.Value}";
            }

            var text = new StringBuilder($"{expression} = {Truncate(result.Value, 2000)}  ({result.Type})\n");
            if (result.DataMembers != null)
            {
                var count = 0;
                foreach (Expression member in result.DataMembers)
                {
                    if (++count > 25)
                    {
                        text.Append("  …\n");
                        break;
                    }

                    text.Append("  ").Append(member.Name).Append(" = ").Append(Truncate(member.Value, 300)).Append("  (").Append(member.Type).Append(")\n");
                }
            }

            return text.ToString();
        }

        /// <summary>Readable text of a captured state, for Claude.</summary>
        public static string Format(JObject state)
        {
            if (state == null)
            {
                return "The debugger is not paused (no debugging session is stopped at a breakpoint or exception).";
            }

            var text = new StringBuilder().Append("Debugger paused (").Append(state["reason"]).Append(").\n");
            if (state["exception"] is JObject exception)
            {
                text.Append("\nException: ").Append(exception["type"]).Append('\n');
                AppendIfPresent(text, "Message: ", exception["message"]);
                if (exception["innerType"] != null)
                {
                    text.Append("Inner exception: ").Append(exception["innerType"]).Append(": ").Append(exception["innerMessage"]).Append('\n');
                }

                AppendIfPresent(text, "Stack trace:\n", exception["stackTrace"]);
            }

            if (state["location"] is JObject location)
            {
                text.Append("\nStopped at ").Append(location["file"]).Append(':').Append(location["line"]).Append(" (").Append(location["function"]).Append(")\n");
            }

            if (state["frames"] is JArray frames && frames.Count > 0)
            {
                text.Append("\nCall stack:\n");
                foreach (var frame in frames)
                {
                    text.Append("  ").Append(frame["function"]).Append(frame["file"] != null ? $"  @ {frame["file"]}:{frame["line"]}" : "  [external]").Append('\n');
                }
            }

            if (state["locals"] is JArray locals && locals.Count > 0)
            {
                text.Append("\nLocals:\n");
                foreach (var local in locals)
                {
                    text.Append("  ").Append(local["name"]).Append(" = ").Append(local["value"]).Append("  (").Append(local["type"]).Append(")\n");
                    if (local["members"] is JArray members)
                    {
                        foreach (var member in members)
                        {
                            text.Append("      .").Append(member["name"]).Append(" = ").Append(member["value"]).Append('\n');
                        }
                    }
                }
            }

            return text.ToString();
        }

        private static JObject CaptureException(Debugger debugger)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            // $exception is the managed debugger's pseudo-variable for the current exception.
            var exception = TryEvaluate(debugger, "$exception");
            if (exception == null || string.IsNullOrEmpty(exception.Type))
            {
                return null;
            }

            var result = new JObject
            {
                ["type"] = exception.Type,
                ["message"] = Unquote(TryEvaluate(debugger, "$exception.Message")?.Value),
                ["stackTrace"] = Truncate(Unquote(TryEvaluate(debugger, "$exception.StackTrace")?.Value), 4000),
            };

            var inner = TryEvaluate(debugger, "$exception.InnerException");
            if (inner != null && inner.Value != "null")
            {
                result["innerType"] = inner.Type;
                result["innerMessage"] = Unquote(TryEvaluate(debugger, "$exception.InnerException.Message")?.Value);
            }

            return result;
        }

        private static JArray CaptureFrames(Debugger debugger, string root)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var frames = new JArray();
            try
            {
                foreach (StackFrame frame in debugger.CurrentThread.StackFrames)
                {
                    if (frames.Count >= MaxFrames)
                    {
                        break;
                    }

                    var entry = new JObject { ["function"] = frame.FunctionName, ["module"] = frame.Module };
                    if (frame is EnvDTE90a.StackFrame2 withSource && !string.IsNullOrEmpty(withSource.FileName))
                    {
                        entry["file"] = PathUtilities.ToDisplay(PathUtilities.MakeRelative(withSource.FileName, root));
                        entry["fullPath"] = withSource.FileName;
                        entry["line"] = (int)withSource.LineNumber;
                    }

                    frames.Add(entry);
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // The debugger can refuse to walk some stacks (native frames, no current thread); keep what was read.
            }

            return frames;
        }

        private static JArray CaptureLocals(Debugger debugger)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var locals = new JArray();
            try
            {
                CaptureLocalsInto(debugger, locals);
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Locals are not available in every frame (optimized or native code); keep what was read.
            }

            return locals;
        }

        private static void CaptureLocalsInto(Debugger debugger, JArray locals)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            foreach (Expression local in debugger.CurrentStackFrame.Locals)
            {
                if (locals.Count >= MaxLocals)
                {
                    break;
                }

                if (local.Name == "$exception")
                {
                    continue;
                }

                var entry = new JObject { ["name"] = local.Name, ["type"] = local.Type, ["value"] = Truncate(local.Value, MaxValueLength) };

                // For objects, include the first members (one level deep).
                if (local.Value != null && local.Value.StartsWith("{", StringComparison.Ordinal) && local.DataMembers?.Count > 0)
                {
                    var members = new JArray();
                    foreach (Expression member in local.DataMembers)
                    {
                        if (members.Count >= MaxMembers)
                        {
                            break;
                        }

                        if (member.Name == "Raw View" || member.Name == "Static members" || member.Name == "Non-Public members")
                        {
                            continue;
                        }

                        members.Add(new JObject { ["name"] = member.Name, ["type"] = member.Type, ["value"] = Truncate(member.Value, 160) });
                    }

                    if (members.Count > 0)
                    {
                        entry["members"] = members;
                    }
                }

                locals.Add(entry);
            }
        }

        private static Expression TryEvaluate(Debugger debugger, string expression)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            try
            {
                var result = debugger.GetExpression(expression, false, EvaluationTimeoutMs);
                return result != null && result.IsValidValue ? result : null;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return null; // not a managed exception, or the evaluation timed out
            }
        }

        private static string Unquote(string value)
        {
            if (string.IsNullOrEmpty(value) || value == "null")
            {
                return null;
            }

            if (value.Length >= 2 && value[0] == '"' && value[value.Length - 1] == '"')
            {
                value = value.Substring(1, value.Length - 2);
            }

            return value.Replace("\\r\\n", "\n").Replace("\\n", "\n").Replace("\\\"", "\"").Replace("\\\\", "\\");
        }

        private static string Truncate(string value, int max) => value == null || value.Length <= max ? value : value.Substring(0, max) + "…";

        private static void AppendIfPresent(StringBuilder text, string label, JToken value)
        {
            if (value != null && value.Type != JTokenType.Null)
            {
                text.Append(label).Append(value).Append('\n');
            }
        }

        private static string DescribeReason(dbgEventReason reason)
        {
            switch (reason)
            {
                case dbgEventReason.dbgEventReasonExceptionThrown:
                    return "exception thrown";
                case dbgEventReason.dbgEventReasonExceptionNotHandled:
                    return "unhandled exception";
                case dbgEventReason.dbgEventReasonBreakpoint:
                    return "breakpoint";
                case dbgEventReason.dbgEventReasonStep:
                    return "stepping";
                case dbgEventReason.dbgEventReasonUserBreak:
                    return "break all";
                default:
                    return reason.ToString();
            }
        }

        private void OnEnterBreakMode(dbgEventReason reason, ref dbgExecutionAction executionAction)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            _lastBreakReason = reason;
            if (reason != dbgEventReason.dbgEventReasonExceptionThrown && reason != dbgEventReason.dbgEventReasonExceptionNotHandled)
            {
                return;
            }

            try
            {
                var state = CaptureState(includeLocals: true);
                if (state?["exception"] == null)
                {
                    return;
                }

                LastException = state;
                ExceptionCaught?.Invoke(state);
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Debugger event handler: never let an exception escape into Visual Studio.
                ActivityLog.LogWarning("ClaudeForVisualStudio", "Could not read the exception: " + ex.Message);
            }
        }

        private void OnLeaveBreakMode(dbgEventReason reason)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            ClearException();
        }

        private void ClearException()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (LastException == null)
            {
                return;
            }

            LastException = null;
            Resumed?.Invoke();
        }
    }
}
