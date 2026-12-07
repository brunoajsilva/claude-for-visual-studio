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

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// get_outline: the skeleton of a C#/VB file or type (members, signatures, line ranges) without bodies,
    /// so Claude reads only the lines it needs with its own Read tool (offset/limit). A partial Read is
    /// enough for Claude Code to Edit the file afterwards, which is why this returns ranges, not code.
    /// </summary>
    internal static class CodeOutline
    {
        private const int MaxMembers = 400;
        private const int MaxDocLength = 90;

        private static readonly SymbolDisplayFormat Signature = new SymbolDisplayFormat(
            typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameOnly,
            genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
            memberOptions: SymbolDisplayMemberOptions.IncludeParameters | SymbolDisplayMemberOptions.IncludeType | SymbolDisplayMemberOptions.IncludeAccessibility
                | SymbolDisplayMemberOptions.IncludeModifiers | SymbolDisplayMemberOptions.IncludeRef,
            parameterOptions: SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName | SymbolDisplayParameterOptions.IncludeParamsRefOut
                | SymbolDisplayParameterOptions.IncludeDefaultValue,
            propertyStyle: SymbolDisplayPropertyStyle.ShowReadWriteDescriptor,
            kindOptions: SymbolDisplayKindOptions.IncludeTypeKeyword | SymbolDisplayKindOptions.IncludeMemberKeyword,
            miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes | SymbolDisplayMiscellaneousOptions.EscapeKeywordIdentifiers);

        /// <summary>Outline of <paramref name="file"/>, or of the type named <paramref name="type"/> across its partial files.</summary>
        /// <param name="avoidedChars">Characters of source not returned (whole files minus the outline), for the savings figure.</param>
        public static async Task<(string Text, int AvoidedChars)> GetAsync(string file, string type, CancellationToken cancellationToken)
        {
            var (solution, root) = await RoslynNavigator.GetSolutionAsync();
            var text = new StringBuilder();
            var sourceChars = 0;

            if (!string.IsNullOrWhiteSpace(file))
            {
                var path = PathUtilities.Resolve(file, root);
                var documentId = solution.GetDocumentIdsWithFilePath(path).FirstOrDefault()
                    ?? throw new InvalidOperationException($"{file} is not part of any C#/VB project loaded in the solution. Use Read for other files.");
                var document = solution.GetDocument(documentId);
                var tree = await document.GetSyntaxTreeAsync(cancellationToken);
                var sourceText = await tree.GetTextAsync(cancellationToken);
                var model = await document.GetSemanticModelAsync(cancellationToken);
                var syntaxRoot = await tree.GetRootAsync(cancellationToken);
                sourceChars = sourceText.Length;

                // Only type declarations are asked for their symbol (C# "...DeclarationSyntax", VB "...BlockSyntax"),
                // and method bodies are not walked: asking every node would be slow on large files.
                var types = new List<INamedTypeSymbol>();
                var seen = new HashSet<ISymbol>(SymbolEqualityComparer.Default);
                foreach (var node in syntaxRoot.DescendantNodes(n => !IsBody(n)))
                {
                    if (IsTypeDeclaration(node) && model.GetDeclaredSymbol(node, cancellationToken) is INamedTypeSymbol declared && seen.Add(declared))
                    {
                        types.Add(declared);
                    }
                }

                text.Append(Display(path, root)).Append(" (").Append(sourceText.Lines.Count).Append(" lines)\n");
                if (types.Count == 0)
                {
                    text.Append("No type declarations. Read the file instead.\n");
                }

                var count = 0;
                foreach (var declared in types)
                {
                    count += AppendType(text, declared, tree, null, root, count);
                }
            }
            else if (!string.IsNullOrWhiteSpace(type))
            {
                var matches = (await SymbolFinder.FindSourceDeclarationsAsync(solution, type, false, SymbolFilter.Type, cancellationToken))
                    .OfType<INamedTypeSymbol>().ToList();
                if (matches.Count == 0)
                {
                    throw new InvalidOperationException($"No type named \"{type}\" in the solution. Use find_symbol to search.");
                }

                if (matches.Count > 1)
                {
                    var options = string.Join("\n", matches.Take(15).Select(m => $"- {m.ToDisplayString()} @ {RoslynNavigator.FirstLocation(m, root)}"));
                    throw new InvalidOperationException($"\"{type}\" is ambiguous ({matches.Count} types). Call again with 'file':\n{options}");
                }

                var target = matches[0];
                foreach (var tree in target.DeclaringSyntaxReferences.Select(r => r.SyntaxTree).Distinct())
                {
                    sourceChars += (await tree.GetTextAsync(cancellationToken)).Length;
                }

                AppendType(text, target, null, solution, root, 0);
            }
            else
            {
                throw new ArgumentException("Pass 'file' or 'type'.");
            }

            text.Append("Ranges are start-end lines (1-based). Read with offset = start and limit = end - start + 1.\n");
            var result = text.ToString();
            return (result, Math.Max(0, sourceChars - result.Length));
        }

        /// <summary>Appends one type and its members. With a tree, only what is declared in that file; without, every partial part.</summary>
        private static int AppendType(StringBuilder text, INamedTypeSymbol type, SyntaxTree tree, Solution solution, string root, int already)
        {
            var depth = 0;
            for (var outer = type.ContainingType; outer != null; outer = outer.ContainingType)
            {
                depth++;
            }

            var indent = new string(' ', depth * 2);
            var baseTypes = new List<string>();
            if (type.BaseType != null && type.BaseType.SpecialType != SpecialType.System_Object && type.TypeKind == TypeKind.Class)
            {
                baseTypes.Add(type.BaseType.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat));
            }

            baseTypes.AddRange(type.Interfaces.Select(i => i.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat)));
            text.Append(indent).Append(type.ToDisplayString(Signature));
            if (baseTypes.Count > 0)
            {
                text.Append(" : ").Append(string.Join(", ", baseTypes));
            }

            foreach (var reference in type.DeclaringSyntaxReferences.Where(r => tree == null || r.SyntaxTree == tree))
            {
                text.Append("   ").Append(Range(reference, tree == null ? root : null));
            }

            text.Append(Doc(type)).Append('\n');

            var count = 0;
            var members = type.GetMembers()
                .Where(m => !m.IsImplicitlyDeclared && !(m is INamedTypeSymbol) && !IsAccessor(m))
                .SelectMany(m => m.DeclaringSyntaxReferences.Where(r => tree == null || r.SyntaxTree == tree).Select(r => (Member: m, Reference: r)))
                .OrderBy(x => x.Reference.SyntaxTree.FilePath, StringComparer.OrdinalIgnoreCase)
                .ThenBy(x => x.Reference.Span.Start);

            foreach (var (member, reference) in members)
            {
                if (already + count >= MaxMembers)
                {
                    text.Append(indent).Append("  … more members not shown\n");
                    break;
                }

                text.Append(indent).Append("  ").Append(member.ToDisplayString(Signature))
                    .Append("   ").Append(Range(reference, tree == null ? root : null)).Append(Doc(member)).Append('\n');
                count++;
            }

            return count + 1;
        }

        private static readonly string[] TypeSyntaxNames =
        {
            "ClassDeclarationSyntax", "StructDeclarationSyntax", "InterfaceDeclarationSyntax", "EnumDeclarationSyntax", "RecordDeclarationSyntax",
            "DelegateDeclarationSyntax", "ClassBlockSyntax", "StructureBlockSyntax", "InterfaceBlockSyntax", "ModuleBlockSyntax", "EnumBlockSyntax",
            "DelegateStatementSyntax",
        };

        private static bool IsTypeDeclaration(SyntaxNode node) => Array.IndexOf(TypeSyntaxNames, node.GetType().Name) >= 0;

        /// <summary>Method, accessor and lambda bodies: never contain type declarations worth listing.</summary>
        private static bool IsBody(SyntaxNode node)
        {
            var name = node.GetType().Name;
            return name == "BlockSyntax" || name == "ArrowExpressionClauseSyntax" || name == "MethodBlockSyntax" || name == "AccessorBlockSyntax"
                || name == "ConstructorBlockSyntax" || name == "OperatorBlockSyntax";
        }

        private static bool IsAccessor(ISymbol symbol) =>
            symbol is IMethodSymbol method && (method.AssociatedSymbol != null
                || method.MethodKind == MethodKind.PropertyGet || method.MethodKind == MethodKind.PropertySet
                || method.MethodKind == MethodKind.EventAdd || method.MethodKind == MethodKind.EventRemove || method.MethodKind == MethodKind.EventRaise);

        /// <summary>"12-40", or "File.cs:12-40" when the outline spans several files.</summary>
        private static string Range(SyntaxReference reference, string rootForFile)
        {
            var span = reference.SyntaxTree.GetLineSpan(RoslynNavigator.DeclarationSpan(reference));
            var lines = $"{span.StartLinePosition.Line + 1}-{span.EndLinePosition.Line + 1}";
            return rootForFile == null ? lines : Display(reference.SyntaxTree.FilePath, rootForFile) + ":" + lines;
        }

        /// <summary>The first sentence of the summary, as "  // text", or nothing.</summary>
        private static string Doc(ISymbol symbol)
        {
            var xml = symbol.GetDocumentationCommentXml();
            if (string.IsNullOrWhiteSpace(xml))
            {
                return string.Empty;
            }

            var summary = Regex.Match(xml, "<summary>(.*?)</summary>", RegexOptions.Singleline);
            var plain = Regex.Replace(Regex.Replace(summary.Success ? summary.Groups[1].Value : xml, "<[^>]+>", " "), @"\s+", " ").Trim();
            if (plain.Length == 0)
            {
                return string.Empty;
            }

            var dot = plain.IndexOf(". ", StringComparison.Ordinal);
            if (dot > 0)
            {
                plain = plain.Substring(0, dot + 1);
            }

            return "  // " + (plain.Length > MaxDocLength ? plain.Substring(0, MaxDocLength - 1) + "…" : plain);
        }

        private static string Display(string path, string root) => PathUtilities.ToDisplay(PathUtilities.MakeRelative(path, root));
    }
}
