using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Services;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.FindSymbols;
using Microsoft.VisualStudio.ComponentModelHost;
using Microsoft.VisualStudio.LanguageServices;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Threading;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// Semantic code navigation backed by Visual Studio's own Roslyn workspace: the same precision as
    /// "Go To Definition" and "Find All References", instead of text search.
    /// </summary>
    internal static class RoslynNavigator
    {
        private const int MaxResults = 150;
        private const int MaxSymbolMatches = 40;
        private const int MaxDefinitionLines = 25;

        /// <summary>A symbol located by file + line + name (or by name alone).</summary>
        private sealed class ResolvedSymbol
        {
            public ResolvedSymbol(ISymbol symbol, Solution solution, string root)
            {
                Symbol = symbol;
                Solution = solution;
                Root = root;
            }

            public ISymbol Symbol { get; }

            public Solution Solution { get; }

            public string Root { get; }
        }

        public static async Task<string> FindSymbolAsync(string query, string kind, CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(query))
            {
                throw new ArgumentException("'query' is required.");
            }

            var (solution, root) = await GetSolutionAsync();
            var filter = kind == "type" ? SymbolFilter.Type : kind == "member" ? SymbolFilter.Member : SymbolFilter.TypeAndMember;
            var declarations = await SymbolFinder.FindSourceDeclarationsWithPatternAsync(solution, query, filter, cancellationToken);
            // Partial types and the like are declared more than once: keep one entry per name and location.
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var unique = new List<ISymbol>();
            foreach (var declaration in declarations)
            {
                if (declaration.Locations.Any(l => l.IsInSource) && seen.Add(declaration.ToDisplayString() + "|" + FirstLocation(declaration, root)))
                {
                    unique.Add(declaration);
                }
            }

            var matches = unique
                .OrderBy(s => string.Equals(s.Name, query, StringComparison.Ordinal) ? 0 : string.Equals(s.Name, query, StringComparison.OrdinalIgnoreCase) ? 1 : 2)
                .ThenBy(s => s.Name.Length)
                .Take(MaxSymbolMatches)
                .ToList();

            if (matches.Count == 0)
            {
                return $"No symbol matches \"{query}\".";
            }

            var text = new StringBuilder($"{matches.Count} symbol(s) matching \"{query}\" (file:start-end of each declaration; Read only that range):\n");
            foreach (var symbol in matches)
            {
                text.Append("- ").Append(KindName(symbol)).Append(' ')
                    .Append(symbol.ToDisplayString(SymbolDisplayFormat.CSharpShortErrorMessageFormat))
                    .Append("  @ ").Append(FirstRange(symbol, root)).Append('\n');
            }

            return text.ToString();
        }

        public static async Task<string> GoToDefinitionAsync(string file, int line, string name, int column, CancellationToken cancellationToken)
        {
            var resolved = await ResolveAsync(file, line, name, column, cancellationToken);
            var symbol = resolved.Symbol;
            var text = new StringBuilder().Append(KindName(symbol)).Append(' ').Append(symbol.ToDisplayString()).Append('\n');

            var sourceLocations = symbol.Locations.Where(l => l.IsInSource).ToList();
            if (sourceLocations.Count == 0)
            {
                text.Append("Defined outside the source code, in ").Append(symbol.ContainingAssembly?.Identity.ToString() ?? "metadata").Append('\n');
                var documentation = symbol.GetDocumentationCommentXml();
                if (!string.IsNullOrWhiteSpace(documentation))
                {
                    text.Append("Documentation:\n").Append(StripXml(documentation)).Append('\n');
                }

                return text.ToString();
            }

            foreach (var location in sourceLocations)
            {
                var span = location.GetLineSpan();
                var sourceText = await location.SourceTree.GetTextAsync(cancellationToken);
                var startLine = span.StartLinePosition.Line;

                // Show the whole declaration (capped) with two lines of context above it.
                var syntaxRoot = await location.SourceTree.GetRootAsync(cancellationToken);
                var declaration = syntaxRoot.FindNode(location.SourceSpan);
                var declarationEnd = sourceText.Lines.GetLineFromPosition((declaration?.Span ?? location.SourceSpan).End).LineNumber;
                var endLine = Math.Min(declarationEnd, startLine + MaxDefinitionLines - 1);

                text.Append(Display(span.Path, resolved.Root)).Append(':').Append(startLine + 1).Append('-').Append(declarationEnd + 1)
                    .Append(declarationEnd > endLine ? $" (declaration; first {endLine - startLine + 1} lines shown)" : " (declaration)").Append('\n');
                for (var i = Math.Max(0, startLine - 2); i <= endLine && i < sourceText.Lines.Count; i++)
                {
                    text.Append((i + 1).ToString().PadLeft(5)).Append("  ").Append(sourceText.Lines[i].ToString()).Append('\n');
                }
            }

            return text.ToString();
        }

        public static async Task<string> FindReferencesAsync(string file, int line, string name, int column, CancellationToken cancellationToken)
        {
            var resolved = await ResolveAsync(file, line, name, column, cancellationToken);
            var references = (await SymbolFinder.FindReferencesAsync(resolved.Symbol, resolved.Solution, cancellationToken)).ToList();
            var locations = references.SelectMany(r => r.Locations).Where(l => !l.IsImplicit).ToList();

            var text = new StringBuilder($"{locations.Count} reference(s) to {resolved.Symbol.ToDisplayString()}");
            var definitions = references
                .SelectMany(r => r.Definition.Locations)
                .Where(l => l.IsInSource)
                .Select(l => FormatLocation(l, resolved.Root))
                .Distinct()
                .ToList();
            if (definitions.Count > 0)
            {
                text.Append(" (defined at ").Append(string.Join(", ", definitions)).Append(')');
            }

            text.Append('\n');

            var written = 0;
            foreach (var group in locations.GroupBy(l => l.Document.FilePath).OrderBy(g => g.Key, StringComparer.OrdinalIgnoreCase))
            {
                var sourceText = await group.First().Document.GetTextAsync(cancellationToken);
                text.Append(Display(group.Key, resolved.Root)).Append('\n');
                foreach (var reference in group.OrderBy(l => l.Location.SourceSpan.Start))
                {
                    if (++written > MaxResults)
                    {
                        text.Append($"... ({locations.Count - MaxResults} more omitted)\n");
                        return text.ToString();
                    }

                    var lineText = sourceText.Lines.GetLineFromPosition(reference.Location.SourceSpan.Start);
                    text.Append("  ").Append(lineText.LineNumber + 1).Append(": ").Append(lineText.ToString().Trim()).Append('\n');
                }
            }

            return text.ToString();
        }

        public static async Task<string> FindCallersAsync(string file, int line, string name, int column, CancellationToken cancellationToken)
        {
            var resolved = await ResolveAsync(file, line, name, column, cancellationToken);
            var callers = (await SymbolFinder.FindCallersAsync(resolved.Symbol, resolved.Solution, cancellationToken)).ToList();
            if (callers.Count == 0)
            {
                return $"Nothing in the solution calls {resolved.Symbol.ToDisplayString()}.";
            }

            var text = new StringBuilder($"{callers.Count} caller(s) of {resolved.Symbol.ToDisplayString()}:\n");
            foreach (var caller in callers.Take(MaxResults))
            {
                var callSites = caller.Locations.Select(l => FormatLocation(l, resolved.Root)).Distinct().Take(5);
                text.Append("- ").Append(caller.CallingSymbol.ToDisplayString())
                    .Append("  @ ").Append(string.Join(", ", callSites))
                    .Append(caller.IsDirect ? string.Empty : "  (indirect, through an interface or override)")
                    .Append('\n');
            }

            return text.ToString();
        }

        public static async Task<string> FindImplementationsAsync(string file, int line, string name, int column, CancellationToken cancellationToken)
        {
            var resolved = await ResolveAsync(file, line, name, column, cancellationToken);
            var symbol = resolved.Symbol;
            var results = new List<ISymbol>();
            results.AddRange(await SymbolFinder.FindImplementationsAsync(symbol, resolved.Solution, null, cancellationToken));

            if (symbol is INamedTypeSymbol type && type.TypeKind == TypeKind.Class)
            {
                results.AddRange(await SymbolFinder.FindDerivedClassesAsync(type, resolved.Solution, null, cancellationToken));
            }

            if (symbol is IMethodSymbol || symbol is IPropertySymbol || symbol is IEventSymbol)
            {
                results.AddRange(await SymbolFinder.FindOverridesAsync(symbol, resolved.Solution, null, cancellationToken));
            }

            var inSource = results
                .Where(r => r.Locations.Any(l => l.IsInSource))
                .Distinct(SymbolEqualityComparer.Default)
                .Take(MaxResults)
                .ToList();
            if (inSource.Count == 0)
            {
                return $"No implementations, overrides or derived classes of {symbol.ToDisplayString()} in the solution.";
            }

            var text = new StringBuilder($"{inSource.Count} implementation(s) of {symbol.ToDisplayString()}:\n");
            foreach (var implementation in inSource)
            {
                text.Append("- ").Append(implementation.ToDisplayString()).Append("  @ ").Append(FirstLocation(implementation, resolved.Root)).Append('\n');
            }

            return text.ToString();
        }

        /// <summary>
        /// Compiler diagnostics for one C#/VB file, computed now without a build.
        /// Returns null when the file is not part of a loaded C#/VB project.
        /// </summary>
        public static async Task<string> GetDocumentDiagnosticsAsync(string file, bool includeWarnings, CancellationToken cancellationToken)
        {
            var (solution, root) = await GetSolutionAsync();
            var path = PathUtilities.Resolve(file, root);
            var documentId = solution.GetDocumentIdsWithFilePath(path).FirstOrDefault();
            if (documentId == null)
            {
                return null;
            }

            var model = await solution.GetDocument(documentId).GetSemanticModelAsync(cancellationToken);
            var diagnostics = model.GetDiagnostics(null, cancellationToken)
                .Where(d => d.Severity == DiagnosticSeverity.Error || (includeWarnings && d.Severity == DiagnosticSeverity.Warning))
                .OrderByDescending(d => d.Severity)
                .ThenBy(d => d.Location.SourceSpan.Start)
                .Take(MaxResults)
                .ToList();

            var displayPath = Display(path, root);
            if (diagnostics.Count == 0)
            {
                return $"{displayPath}: no compiler errors{(includeWarnings ? " or warnings" : string.Empty)} (live analysis, no build).";
            }

            var text = new StringBuilder($"{displayPath}: {diagnostics.Count} compiler diagnostic(s) (live analysis, no build):\n");
            foreach (var diagnostic in diagnostics)
            {
                var span = diagnostic.Location.GetLineSpan();
                text.Append("  ").Append(span.StartLinePosition.Line + 1).Append(':').Append(span.StartLinePosition.Character + 1)
                    .Append(' ').Append(diagnostic.Severity == DiagnosticSeverity.Error ? "error" : "warning")
                    .Append(' ').Append(diagnostic.Id).Append(": ").Append(diagnostic.GetMessage()).Append('\n');
            }

            return text.ToString();
        }

        internal static async Task<(Solution Solution, string Root)> GetSolutionAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var componentModel = (IComponentModel)Package.GetGlobalService(typeof(SComponentModel));
            var workspace = componentModel?.GetService<VisualStudioWorkspace>()
                ?? throw new InvalidOperationException("The Visual Studio language service is not available.");
            var root = WorkspaceService.Instance.GetRoot();
            var solution = workspace.CurrentSolution;

            await TaskScheduler.Default; // the analysis itself runs off the UI thread
            return (solution, root);
        }

        /// <summary>The symbol at file:line (found by name or column), for tools that start from a location.</summary>
        internal static async Task<ISymbol> ResolveSymbolAsync(string file, int line, string name, int column, CancellationToken cancellationToken) =>
            (await ResolveAsync(file, line, name, column, cancellationToken)).Symbol;

        /// <summary>The symbol together with the solution snapshot it came from, for tools that change that snapshot.</summary>
        internal static async Task<(ISymbol Symbol, Solution Solution, string Root)> ResolveWithSolutionAsync(string file, int line, string name, int column, CancellationToken cancellationToken)
        {
            var resolved = await ResolveAsync(file, line, name, column, cancellationToken);
            return (resolved.Symbol, resolved.Solution, resolved.Root);
        }

        /// <summary>
        /// Span of a whole declaration. Visual Basic points members at their first line (Sub/Function statement);
        /// the block around it holds the body, so the range covers it too.
        /// </summary>
        internal static Microsoft.CodeAnalysis.Text.TextSpan DeclarationSpan(SyntaxReference reference)
        {
            var node = reference.GetSyntax();
            var parent = node.Parent;
            return parent != null && parent.GetType().Name.EndsWith("BlockSyntax", StringComparison.Ordinal) && parent.ChildNodes().FirstOrDefault() == node
                ? parent.Span
                : reference.Span;
        }

        /// <summary>
        /// Finds the symbol named <paramref name="name"/> on (or near) <paramref name="line"/> of <paramref name="file"/>.
        /// Without a file, looks the name up across the solution and fails when it is ambiguous.
        /// </summary>
        private static async Task<ResolvedSymbol> ResolveAsync(string file, int line, string name, int column, CancellationToken cancellationToken)
        {
            var (solution, root) = await GetSolutionAsync();

            if (string.IsNullOrWhiteSpace(file))
            {
                return await ResolveByNameAsync(solution, root, name, cancellationToken);
            }

            var path = PathUtilities.Resolve(file, root);
            var documentId = solution.GetDocumentIdsWithFilePath(path).FirstOrDefault()
                ?? throw new InvalidOperationException($"{file} is not part of any C#/VB project loaded in the solution.");
            var document = solution.GetDocument(documentId);
            var sourceText = await document.GetTextAsync(cancellationToken);
            if (line < 1 || line > sourceText.Lines.Count)
            {
                throw new ArgumentException($"Line {line} does not exist in {file} ({sourceText.Lines.Count} lines).");
            }

            var position = FindPosition(sourceText, line, name, column)
                ?? throw new InvalidOperationException($"Could not find \"{name}\" near line {line} of {file}.");

            var syntaxRoot = await document.GetSyntaxRootAsync(cancellationToken);
            var model = await document.GetSemanticModelAsync(cancellationToken);
            var symbol = SymbolAt(model, syntaxRoot.FindToken(position), cancellationToken)
                ?? throw new InvalidOperationException($"There is no symbol at {file}:{line}{(name != null ? $" named \"{name}\"" : string.Empty)}.");

            if (symbol is IMethodSymbol method && method.ReducedFrom != null)
            {
                symbol = method.ReducedFrom; // extension method called as instance method
            }

            return new ResolvedSymbol(symbol.OriginalDefinition ?? symbol, solution, root);
        }

        private static async Task<ResolvedSymbol> ResolveByNameAsync(Solution solution, string root, string name, CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(name))
            {
                throw new ArgumentException("Pass 'file' and 'line', or at least 'name'.");
            }

            var declarations = (await SymbolFinder.FindSourceDeclarationsAsync(solution, name, false, SymbolFilter.TypeAndMember, cancellationToken)).ToList();
            if (declarations.Count == 0)
            {
                throw new InvalidOperationException($"No declaration named \"{name}\". Use find_symbol to search.");
            }

            if (declarations.Count > 1)
            {
                var options = string.Join("\n", declarations.Take(15).Select(d => $"- {d.ToDisplayString()} @ {FirstLocation(d, root)}"));
                throw new InvalidOperationException($"\"{name}\" is ambiguous ({declarations.Count} declarations). Call again with 'file' and 'line' of one of them:\n{options}");
            }

            return new ResolvedSymbol(declarations[0], solution, root);
        }

        /// <summary>Position of the identifier; searches up to three lines around <paramref name="line"/> in case it is slightly off.</summary>
        private static int? FindPosition(Microsoft.CodeAnalysis.Text.SourceText text, int line, string name, int column)
        {
            if (column > 0)
            {
                var target = text.Lines[line - 1];
                return Math.Min(target.End, target.Start + column - 1);
            }

            if (string.IsNullOrWhiteSpace(name))
            {
                var target = text.Lines[line - 1];
                return target.Start + target.ToString().TakeWhile(char.IsWhiteSpace).Count();
            }

            var pattern = new Regex(@"(?<![\w@])" + Regex.Escape(name) + @"(?!\w)");
            foreach (var delta in new[] { 0, -1, 1, -2, 2, -3, 3 })
            {
                var index = line - 1 + delta;
                if (index < 0 || index >= text.Lines.Count)
                {
                    continue;
                }

                var match = pattern.Match(text.Lines[index].ToString());
                if (match.Success)
                {
                    return text.Lines[index].Start + match.Index;
                }
            }

            return null;
        }

        private static ISymbol SymbolAt(SemanticModel model, SyntaxToken token, CancellationToken cancellationToken)
        {
            for (var node = token.Parent; node != null; node = node.Parent)
            {
                var declared = model.GetDeclaredSymbol(node, cancellationToken);
                if (declared != null)
                {
                    return declared;
                }

                var info = model.GetSymbolInfo(node, cancellationToken);
                var referenced = info.Symbol ?? info.CandidateSymbols.FirstOrDefault();
                if (referenced != null)
                {
                    return referenced;
                }

                if (node.Span.Length > 400)
                {
                    break; // do not climb up to the whole type
                }
            }

            return null;
        }

        internal static string FirstLocation(ISymbol symbol, string root)
        {
            var location = symbol.Locations.FirstOrDefault(l => l.IsInSource);
            return location == null ? "(metadata)" : FormatLocation(location, root);
        }

        /// <summary>"file:start-end" of the first declaration, so Claude can Read just that range.</summary>
        internal static string FirstRange(ISymbol symbol, string root)
        {
            var reference = symbol.DeclaringSyntaxReferences.FirstOrDefault();
            if (reference == null)
            {
                return FirstLocation(symbol, root);
            }

            var span = reference.SyntaxTree.GetLineSpan(DeclarationSpan(reference));
            return $"{Display(reference.SyntaxTree.FilePath, root)}:{span.StartLinePosition.Line + 1}-{span.EndLinePosition.Line + 1}";
        }

        private static string FormatLocation(Location location, string root)
        {
            var span = location.GetLineSpan();
            return $"{Display(span.Path, root)}:{span.StartLinePosition.Line + 1}";
        }

        private static string Display(string path, string root) => PathUtilities.ToDisplay(PathUtilities.MakeRelative(path, root));

        private static string KindName(ISymbol symbol)
        {
            switch (symbol)
            {
                case INamedTypeSymbol type:
                    return type.TypeKind.ToString().ToLowerInvariant();
                case IMethodSymbol method:
                    return method.MethodKind == MethodKind.Constructor ? "constructor" : "method";
                default:
                    return symbol.Kind.ToString().ToLowerInvariant();
            }
        }

        private static string StripXml(string xml) => Regex.Replace(Regex.Replace(xml, "<[^>]+>", " "), @"\s+", " ").Trim();
    }
}
