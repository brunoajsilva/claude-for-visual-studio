using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Services;
using EnvDTE;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CodeActions;
using Microsoft.CodeAnalysis.CodeFixes;
using Microsoft.CodeAnalysis.Rename;
using Microsoft.VisualStudio.ComponentModelHost;
using Microsoft.VisualStudio.LanguageServices;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Threading;
using Solution = Microsoft.CodeAnalysis.Solution;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// rename_symbol and apply_code_fix: Claude decides, Visual Studio (Roslyn) makes the change, so Claude
    /// writes no edits for it. Changes are applied to the workspace and every changed file is saved, because
    /// Claude Code reads the disk. With <c>preview</c>, nothing is applied: the approval card shows the summary.
    /// </summary>
    internal static class Refactoring
    {
        private const int MaxFilesListed = 25;

        public static async Task<(string Text, int AvoidedChars)> RenameAsync(
            string file, int line, string name, int column, string newName, bool overloads, bool comments, bool preview, CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(newName))
            {
                throw new ArgumentException("'newName' is required.");
            }

            // Resolve and rename in the same snapshot of the solution.
            var (symbol, solution, root) = await RoslynNavigator.ResolveWithSolutionAsync(file, line, name, column, cancellationToken);
            if (!symbol.Locations.Any(l => l.IsInSource))
            {
                throw new InvalidOperationException($"{symbol.ToDisplayString()} is defined outside the solution and cannot be renamed.");
            }

            var options = solution.Options
                .WithChangedOption(RenameOptions.RenameOverloads, overloads)
                .WithChangedOption(RenameOptions.RenameInComments, comments);
#pragma warning disable CS0618 // the OptionSet overload is the one Roslyn 4.0 (Visual Studio 17.0) has
            var changed = await Renamer.RenameSymbolAsync(solution, symbol, newName, options, cancellationToken);
#pragma warning restore CS0618

            var title = $"Rename {symbol.Name} → {newName}";
            return await FinishAsync(title, solution, changed, root, preview, cancellationToken);
        }

        public static async Task<(string Text, int AvoidedChars)> ApplyCodeFixAsync(
            string file, int line, string diagnosticId, string fix, bool preview, CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(file) || line < 1)
            {
                throw new ArgumentException("'file' and 'line' are required.");
            }

            var (solution, root) = await RoslynNavigator.GetSolutionAsync();
            var path = PathUtilities.Resolve(file, root);
            var documentId = solution.GetDocumentIdsWithFilePath(path).FirstOrDefault()
                ?? throw new InvalidOperationException($"{file} is not part of any C#/VB project loaded in the solution.");
            var document = solution.GetDocument(documentId);
            var model = await document.GetSemanticModelAsync(cancellationToken);
            var diagnostics = model.GetDiagnostics(null, cancellationToken)
                .Where(d => d.Location.IsInSource && d.Location.GetLineSpan().StartLinePosition.Line + 1 == line)
                .Where(d => string.IsNullOrWhiteSpace(diagnosticId) || string.Equals(d.Id, diagnosticId, StringComparison.OrdinalIgnoreCase))
                .ToList();
            if (diagnostics.Count == 0)
            {
                throw new InvalidOperationException($"No compiler diagnostic{(string.IsNullOrWhiteSpace(diagnosticId) ? string.Empty : " " + diagnosticId)} on line {line} of {file}. Check with get_diagnostics.");
            }

            var providers = await GetProvidersAsync(document.Project.Language);
            var actions = new List<(CodeAction Action, Diagnostic Diagnostic)>();
            foreach (var diagnostic in diagnostics)
            {
                foreach (var provider in providers.Where(p => SafeFixableIds(p).Contains(diagnostic.Id)))
                {
                    try
                    {
                        var found = new List<CodeAction>();
                        await provider.RegisterCodeFixesAsync(new CodeFixContext(document, diagnostic, (action, _) => found.Add(action), cancellationToken));
                        actions.AddRange(found.SelectMany(Flatten).Select(a => (a, diagnostic)));
                    }
                    catch (Exception ex) when (!ex.IsCriticalFailure() && !(ex is OperationCanceledException))
                    {
                        // One broken provider must not hide the others.
                    }
                }
            }

            if (actions.Count == 0)
            {
                return ($"Visual Studio offers no fix for {string.Join(", ", diagnostics.Select(d => d.Id).Distinct())} on line {line}. Edit the code yourself.", 0);
            }

            var chosen = string.IsNullOrWhiteSpace(fix) ? default
                : actions.FirstOrDefault(a => string.Equals(a.Action.Title, fix, StringComparison.OrdinalIgnoreCase));
            if (chosen.Action == null && !string.IsNullOrWhiteSpace(fix))
            {
                var partial = actions.Where(a => a.Action.Title.IndexOf(fix, StringComparison.OrdinalIgnoreCase) >= 0).ToList();
                if (partial.Count == 1)
                {
                    chosen = partial[0];
                }
            }

            if (chosen.Action == null)
            {
                var list = new StringBuilder($"Fixes Visual Studio offers on line {line} (call again with 'fix' set to one title):\n");
                foreach (var (action, diagnostic) in actions.Take(30))
                {
                    list.Append("- ").Append(action.Title).Append("   [").Append(diagnostic.Id).Append("]\n");
                }

                return (list.ToString(), 0);
            }

            var operations = await chosen.Action.GetOperationsAsync(cancellationToken);
            var apply = operations.OfType<ApplyChangesOperation>().FirstOrDefault()
                ?? throw new InvalidOperationException($"\"{chosen.Action.Title}\" does not change code that can be applied here.");
            return await FinishAsync($"{chosen.Action.Title} [{chosen.Diagnostic.Id}]", solution, apply.ChangedSolution, root, preview, cancellationToken);
        }

        /// <summary>Summarises the change and, unless previewing, applies it and saves the changed files.</summary>
        private static async Task<(string Text, int AvoidedChars)> FinishAsync(
            string title, Solution before, Solution after, string root, bool preview, CancellationToken cancellationToken)
        {
            var changes = new List<(string Path, int Count)>();
            var avoided = 0;
            foreach (var project in after.GetChanges(before).GetProjectChanges())
            {
                foreach (var id in project.GetChangedDocuments(true))
                {
                    var oldDocument = before.GetDocument(id);
                    var newDocument = after.GetDocument(id);
                    var edits = (await newDocument.GetTextChangesAsync(oldDocument, cancellationToken)).ToList();
                    var newText = await newDocument.GetTextAsync(cancellationToken);
                    // What Claude would have written as Edit calls: the old and the new line of each change.
                    foreach (var edit in edits)
                    {
                        var lineText = newText.Lines.GetLineFromPosition(Math.Min(edit.Span.Start, newText.Length)).ToString();
                        avoided += 2 * lineText.Length;
                    }

                    changes.Add((newDocument.FilePath ?? newDocument.Name, edits.Count));
                }

                foreach (var id in project.GetAddedDocuments())
                {
                    var added = after.GetDocument(id);
                    var text = await added.GetTextAsync(cancellationToken);
                    avoided += text.Length;
                    changes.Add((added.FilePath ?? added.Name, 1));
                }
            }

            if (changes.Count == 0)
            {
                return ($"{title}: nothing to change.", 0);
            }

            var summary = new StringBuilder();
            summary.Append(title).Append(": ").Append(changes.Sum(c => c.Count)).Append(" change(s) in ").Append(changes.Count).Append(" file(s)\n");
            foreach (var (path, count) in changes.OrderByDescending(c => c.Count).Take(MaxFilesListed))
            {
                summary.Append("- ").Append(Display(path, root)).Append("  ").Append(count).Append('\n');
            }

            if (changes.Count > MaxFilesListed)
            {
                summary.Append("- … ").Append(changes.Count - MaxFilesListed).Append(" more file(s)\n");
            }

            if (preview)
            {
                return (summary.ToString(), 0);
            }

            await ApplyAndSaveAsync(after, changes.Select(c => c.Path).ToList(), cancellationToken);

            // Compiler errors left in the changed files, so Claude knows whether to follow up.
            var (current, _) = await RoslynNavigator.GetSolutionAsync();
            var errors = 0;
            foreach (var path in changes.Select(c => c.Path))
            {
                var id = current.GetDocumentIdsWithFilePath(path).FirstOrDefault();
                if (id != null)
                {
                    var model = await current.GetDocument(id).GetSemanticModelAsync(cancellationToken);
                    errors += model.GetDiagnostics(null, cancellationToken).Count(d => d.Severity == DiagnosticSeverity.Error);
                }
            }

            summary.Append("Applied and saved by Visual Studio. ")
                .Append(errors == 0 ? "No compiler errors in the changed files." : $"{errors} compiler error(s) in the changed files: check with get_diagnostics.")
                .Append(" Re-read a changed range before editing it.\n");
            return (summary.ToString(), avoided);
        }

        /// <summary>Refuses files open with unsaved changes (they would mix into the result), applies, then saves every changed file.</summary>
        private static async Task ApplyAndSaveAsync(Solution changed, IReadOnlyCollection<string> paths, CancellationToken cancellationToken)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            var set = new HashSet<string>(paths, StringComparer.OrdinalIgnoreCase);
            var dte = Package.GetGlobalService(typeof(DTE)) as DTE;
            var open = new List<EnvDTE.Document>();
            if (dte != null)
            {
                foreach (EnvDTE.Document document in dte.Documents)
                {
                    if (set.Contains(document.FullName))
                    {
                        open.Add(document);
                    }
                }
            }

            var dirty = new List<string>();
            foreach (var document in open)
            {
                if (!document.Saved)
                {
                    dirty.Add(document.Name);
                }
            }

            if (dirty.Count > 0)
            {
                throw new InvalidOperationException($"Save {string.Join(", ", dirty)} in Visual Studio first: it has unsaved changes. Nothing was changed.");
            }

            var componentModel = (IComponentModel)Package.GetGlobalService(typeof(SComponentModel));
            var workspace = componentModel?.GetService<VisualStudioWorkspace>()
                ?? throw new InvalidOperationException("The Visual Studio language service is not available.");
            if (!workspace.TryApplyChanges(changed))
            {
                throw new InvalidOperationException("Visual Studio could not apply the change (the code changed meanwhile). Nothing was changed; try again.");
            }

            // Files closed in the editor are saved by the workspace; open ones keep the change in their editor until saved.
            foreach (var document in open)
            {
                if (!document.Saved)
                {
                    document.Save();
                }
            }
        }

        private static async Task<IReadOnlyList<CodeFixProvider>> GetProvidersAsync(string language)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var componentModel = (IComponentModel)Package.GetGlobalService(typeof(SComponentModel));
            var exports = componentModel?.DefaultExportProvider.GetExports<CodeFixProvider, IDictionary<string, object>>()
                ?? Enumerable.Empty<Lazy<CodeFixProvider, IDictionary<string, object>>>();
            await TaskScheduler.Default;

            var providers = new List<CodeFixProvider>();
            foreach (var export in exports)
            {
                if (export.Metadata.TryGetValue("Languages", out var languages)
                    && !(languages is string single ? single == language : languages is IEnumerable<string> many && many.Contains(language)))
                {
                    continue;
                }

                try
                {
                    providers.Add(export.Value);
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    // A provider that fails to load is skipped.
                }
            }

            return providers;
        }

        private static ImmutableArray<string> SafeFixableIds(CodeFixProvider provider)
        {
            try
            {
                return provider.FixableDiagnosticIds;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return ImmutableArray<string>.Empty;
            }
        }

        /// <summary>Fixes that group variants ("using X" / "X.Y") keep them in an internal list; take them out so each has its own title.</summary>
        private static IEnumerable<CodeAction> Flatten(CodeAction action)
        {
            ImmutableArray<CodeAction> nested = default;
            try
            {
                var property = action.GetType().GetProperty("NestedCodeActions", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic);
                if (property?.GetValue(action) is ImmutableArray<CodeAction> value)
                {
                    nested = value;
                }
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Without the list, the action is offered as it is.
            }

            return nested.IsDefaultOrEmpty ? new[] { action } : nested.SelectMany(Flatten);
        }

        private static string Display(string path, string root) => PathUtilities.ToDisplay(PathUtilities.MakeRelative(path, root));
    }
}
