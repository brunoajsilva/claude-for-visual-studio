using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Controls;
using ClaudeForVisualStudio.Infrastructure;
using Microsoft.VisualStudio.Language.Intellisense;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Adornments;
using Microsoft.VisualStudio.Text.Tagging;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.QuickActions
{
    /// <summary>
    /// Offers Claude in the light bulb in two situations, so it never shows on every line:
    /// on an error or warning squiggle ("Fix with Claude", "Explain with Claude"),
    /// and on a selection ("Explain", "Write tests", "Ask Claude about this…").
    /// Errors come from the editor's error tags, so this works for any language with squiggles, not only C#.
    /// </summary>
    internal sealed class ClaudeSuggestedActionsSource : ISuggestedActionsSource
    {
        private const string SetTitle = "Claude Code";
        private const int MaxDiagnostics = 5;
        private const int MaxMessageLength = 2000;
        private const int MaxCodeLength = 20000;
        private const int ContextLines = 3;

        private readonly ITextBuffer _buffer;
        private readonly ITextDocument _document;
        private readonly ITagAggregator<IErrorTag> _errors;

        public ClaudeSuggestedActionsSource(ITextBuffer buffer, ITextDocument document, ITagAggregator<IErrorTag> errors)
        {
            _buffer = buffer;
            _document = document;
            _errors = errors;
        }

        // The actions depend only on the requested range; the light bulb asks again whenever it moves.
        public event EventHandler<EventArgs> SuggestedActionsChanged
        {
            add { }
            remove { }
        }

        private static bool Enabled => ClaudeForVisualStudioPackage.Instance?.Options.ShowQuickActions ?? true;

        public async Task<bool> HasSuggestedActionsAsync(ISuggestedActionCategorySet requestedActionCategories, SnapshotSpan range, CancellationToken cancellationToken)
        {
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken); // tag aggregators are UI-thread objects
                return Enabled && range.Snapshot.TextBuffer == _buffer && (HasSelection(range) || GetDiagnostics(range).Count > 0);
            }
            catch (OperationCanceledException)
            {
                return false;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return false;
            }
        }

        public IEnumerable<SuggestedActionSet> GetSuggestedActions(ISuggestedActionCategorySet requestedActionCategories, SnapshotSpan range, CancellationToken cancellationToken)
        {
            var sets = new List<SuggestedActionSet>();
            try
            {
                ThreadHelper.ThrowIfNotOnUIThread(); // the light bulb asks on the UI thread; anything else is logged, never thrown
                if (!Enabled || range.Snapshot.TextBuffer != _buffer)
                {
                    return sets;
                }

                var diagnostics = GetDiagnostics(range);
                if (diagnostics.Count > 0 && requestedActionCategories.Contains(PredefinedSuggestedActionCategoryNames.CodeFix))
                {
                    var first = diagnostics.Min(d => (int)d["line"]);
                    var last = diagnostics.Max(d => (int)d["line"]);
                    var span = LineSpan(range.Snapshot, first - ContextLines, last + ContextLines);
                    var kind = diagnostics.Any(d => (string)d["severity"] == "error") ? "error" : "warning";
                    sets.Add(new SuggestedActionSet(
                        PredefinedSuggestedActionCategoryNames.CodeFix,
                        new ISuggestedAction[]
                        {
                            new ClaudeSuggestedAction($"Fix {kind} with Claude", Payload("fix", span, diagnostics)),
                            new ClaudeSuggestedAction($"Explain {kind} with Claude", Payload("explainError", span, diagnostics)),
                        },
                        SetTitle,
                        SuggestedActionSetPriority.Low));
                }

                if (HasSelection(range) && requestedActionCategories.Contains(PredefinedSuggestedActionCategoryNames.Refactoring))
                {
                    sets.Add(new SuggestedActionSet(
                        PredefinedSuggestedActionCategoryNames.Refactoring,
                        new ISuggestedAction[]
                        {
                            new ClaudeSuggestedAction("Explain with Claude", Payload("explain", range, null)),
                            new ClaudeSuggestedAction("Write tests with Claude", Payload("tests", range, null)),
                            new ClaudeSuggestedAction("Ask Claude about this…", Payload("ask", range, null)),
                        },
                        SetTitle,
                        SuggestedActionSetPriority.Low));
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                ActivityLog.LogWarning("ClaudeForVisualStudio", "Quick actions: " + ex.Message);
            }

            return sets;
        }

        public bool TryGetTelemetryId(out Guid telemetryId)
        {
            telemetryId = Guid.Empty;
            return false;
        }

        public void Dispose() => _errors.Dispose();

        private static bool HasSelection(SnapshotSpan range) => !range.IsEmpty && !string.IsNullOrWhiteSpace(range.GetText());

        private static SnapshotSpan LineSpan(ITextSnapshot snapshot, int firstLine, int lastLine)
        {
            var first = snapshot.GetLineFromLineNumber(Math.Max(0, firstLine - 1));
            var last = snapshot.GetLineFromLineNumber(Math.Min(snapshot.LineCount - 1, Math.Max(0, lastLine - 1)));
            return new SnapshotSpan(first.Start, last.End);
        }

        /// <summary>Errors and warnings under the range; on an empty range (the caret), those on the caret's line.</summary>
        private List<JObject> GetDiagnostics(SnapshotSpan range)
        {
            var span = range.IsEmpty ? range.Start.GetContainingLine().Extent : range;
            var result = new List<JObject>();
            foreach (var mapping in _errors.GetTags(span))
            {
                var severity = Severity(mapping.Tag.ErrorType);
                if (severity == null)
                {
                    continue; // suggestions and hints
                }

                var tagSpans = mapping.Span.GetSpans(_buffer);
                if (tagSpans.Count == 0)
                {
                    continue;
                }

                var message = Truncate(TooltipText(mapping.Tag.ToolTipContent).Trim(), MaxMessageLength);
                var line = tagSpans[0].Start.GetContainingLine().LineNumber + 1;
                if (message.Length == 0 || result.Any(d => (int)d["line"] == line && (string)d["message"] == message))
                {
                    continue;
                }

                result.Add(new JObject { ["severity"] = severity, ["line"] = line, ["message"] = message });
                if (result.Count == MaxDiagnostics)
                {
                    break;
                }
            }

            return result;
        }

        private static string Severity(string errorType)
        {
            if (errorType == PredefinedErrorTypeNames.Warning)
            {
                return "warning";
            }

            return errorType == PredefinedErrorTypeNames.SyntaxError
                || errorType == PredefinedErrorTypeNames.CompilerError
                || errorType == PredefinedErrorTypeNames.OtherError
                ? "error"
                : null;
        }

        private JObject Payload(string action, SnapshotSpan span, List<JObject> diagnostics)
        {
            var payload = new JObject
            {
                ["action"] = action,
                ["path"] = _document.FilePath,
                ["startLine"] = span.Start.GetContainingLine().LineNumber + 1,
                ["endLine"] = (span.IsEmpty ? span.End : span.End - 1).GetContainingLine().LineNumber + 1,
                ["code"] = Truncate(span.GetText(), MaxCodeLength),
            };
            if (diagnostics != null)
            {
                payload["diagnostics"] = new JArray(diagnostics);
            }

            return payload;
        }

        private static string Truncate(string text, int length) => text.Length <= length ? text : text.Substring(0, length);

        /// <summary>Plain text of an error tooltip: a string in older editors, classified text elements in newer ones.</summary>
        private static string TooltipText(object content)
        {
            switch (content)
            {
                case null:
                    return string.Empty;
                case string text:
                    return text;
                case ClassifiedTextRun run:
                    return run.Text;
                case ClassifiedTextElement element:
                    return string.Concat(element.Runs.Select(r => r.Text));
                case ContainerElement container:
                    var builder = new StringBuilder();
                    foreach (var child in container.Elements)
                    {
                        var part = TooltipText(child);
                        if (part.Length > 0)
                        {
                            builder.Append(builder.Length > 0 ? " " : string.Empty).Append(part);
                        }
                    }

                    return builder.ToString();
                case TextBlock textBlock:
                    return textBlock.Text;
                default:
                    return content is ImageElement ? string.Empty : content.ToString();
            }
        }
    }
}
