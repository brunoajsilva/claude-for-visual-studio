using System.ComponentModel.Composition;
using Microsoft.VisualStudio.Language.Intellisense;
using Microsoft.VisualStudio.Text;
using Microsoft.VisualStudio.Text.Editor;
using Microsoft.VisualStudio.Text.Tagging;
using Microsoft.VisualStudio.Utilities;

namespace ClaudeForVisualStudio.QuickActions
{
    /// <summary>Adds the Claude actions to the light bulb (Ctrl+.) of every file editor.</summary>
    [Export(typeof(ISuggestedActionsSourceProvider))]
    [Name("Claude Code suggested actions")]
    [ContentType("text")]
    internal sealed class ClaudeSuggestedActionsSourceProvider : ISuggestedActionsSourceProvider
    {
        [Import]
        internal IBufferTagAggregatorFactoryService TagAggregatorFactory { get; set; }

        [Import]
        internal ITextDocumentFactoryService TextDocumentFactory { get; set; }

        public ISuggestedActionsSource CreateSuggestedActionsSource(ITextView textView, ITextBuffer textBuffer)
        {
            // Only real files in code editors: not the Output window, the Immediate window, diff panes without a file, etc.
            if (textView == null || textBuffer == null || !textView.Roles.Contains(PredefinedTextViewRoles.Document))
            {
                return null;
            }

            if (!TextDocumentFactory.TryGetTextDocument(textBuffer, out var document) || string.IsNullOrEmpty(document.FilePath))
            {
                return null;
            }

            return new ClaudeSuggestedActionsSource(textBuffer, document, TagAggregatorFactory.CreateTagAggregator<IErrorTag>(textBuffer));
        }
    }
}
