using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Xml.Linq;
using ClaudeForVisualStudio.Infrastructure;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.FindSymbols;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// Describes a type as the solution references it: assembly and version, base type, interfaces and members with
    /// signatures and one-line docs. Works for types from NuGet packages and the framework, not only for source
    /// code, so Claude can check an API against the version really in use instead of relying on memory.
    /// </summary>
    internal static class TypeInfoFormatter
    {
        private const int MaxMembers = 120;
        private const int MaxCandidates = 15;
        private const int MaxInterfaces = 10;
        private const int SummaryLength = 120;
        private const int TypeSummaryLength = 300;
        private const int DetailedDocLength = 900;

        private static readonly SymbolDisplayFormat TypeFormat = SymbolDisplayFormat.CSharpErrorMessageFormat
            .WithMiscellaneousOptions(
                SymbolDisplayMiscellaneousOptions.UseSpecialTypes
                | SymbolDisplayMiscellaneousOptions.EscapeKeywordIdentifiers
                | SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier);

        // Accessibility is added by hand (public is the norm and would only add noise).
        private static readonly SymbolDisplayFormat MemberFormat = new SymbolDisplayFormat(
            globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
            typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameOnly,
            genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
            memberOptions: SymbolDisplayMemberOptions.IncludeModifiers
                | SymbolDisplayMemberOptions.IncludeType
                | SymbolDisplayMemberOptions.IncludeParameters
                | SymbolDisplayMemberOptions.IncludeConstantValue
                | SymbolDisplayMemberOptions.IncludeRef,
            parameterOptions: SymbolDisplayParameterOptions.IncludeExtensionThis
                | SymbolDisplayParameterOptions.IncludeParamsRefOut
                | SymbolDisplayParameterOptions.IncludeType
                | SymbolDisplayParameterOptions.IncludeName
                | SymbolDisplayParameterOptions.IncludeDefaultValue,
            propertyStyle: SymbolDisplayPropertyStyle.ShowReadWriteDescriptor,
            miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes
                | SymbolDisplayMiscellaneousOptions.EscapeKeywordIdentifiers
                | SymbolDisplayMiscellaneousOptions.IncludeNullableReferenceTypeModifier);

        public static async Task<string> DescribeAsync(
            string name, string member, string projectName, string file, int line, string symbolName, bool inherited, CancellationToken cancellationToken)
        {
            var (solution, root) = await RoslynNavigator.GetSolutionAsync();

            Found found;
            if (!string.IsNullOrWhiteSpace(file))
            {
                var symbol = await RoslynNavigator.ResolveSymbolAsync(file, line, symbolName, 0, cancellationToken);
                var type = TypeOf(symbol)
                    ?? throw new InvalidOperationException($"The symbol at {file}:{line} ({symbol.ToDisplayString()}) has no type to describe.");
                found = new Found(type, null);
            }
            else
            {
                if (string.IsNullOrWhiteSpace(name))
                {
                    throw new ArgumentException("Pass 'name', or 'file' and 'line'.");
                }

                found = await FindTypeAsync(solution, name.Trim(), projectName, cancellationToken);
            }

            // A type asked for by member always includes inherited members: the member may live in a base type.
            var filter = string.IsNullOrWhiteSpace(member) ? null : member.Trim();
            return Format(found.Type.OriginalDefinition, found.UsedBy, root, filter, inherited || filter != null, cancellationToken);
        }

        // ---------- Finding the type ----------

        private static async Task<Found> FindTypeAsync(Solution solution, string name, string projectName, CancellationToken cancellationToken)
        {
            var query = ParseName(name);
            var projects = solution.Projects
                .Where(p => !string.IsNullOrEmpty(p.FilePath))
                .GroupBy(p => p.FilePath, StringComparer.OrdinalIgnoreCase)
                .Select(g => g.First())
                .ToList();

            if (!string.IsNullOrWhiteSpace(projectName))
            {
                var chosen = projects.Where(p => IsProject(p, projectName)).ToList();
                if (chosen.Count == 0)
                {
                    var names = projects.Select(p => System.IO.Path.GetFileNameWithoutExtension(p.FilePath));
                    throw new ArgumentException($"No project named '{projectName}'. Projects: {string.Join(", ", names)}.");
                }

                projects = chosen;
            }

            foreach (var project in projects)
            {
                cancellationToken.ThrowIfCancellationRequested();

                // Searches the project's own code and every assembly it references.
                var declarations = await SymbolFinder.FindDeclarationsAsync(project, query.Short, false, SymbolFilter.Type, cancellationToken);
                var matches = declarations
                    .OfType<INamedTypeSymbol>()
                    .Where(t => Accepts(t, query))
                    .Distinct<INamedTypeSymbol>(SymbolEqualityComparer.Default)
                    .ToList();
                if (matches.Count == 0)
                {
                    continue;
                }

                var picked = Choose(matches, query)
                    ?? throw new InvalidOperationException(Ambiguous(name, matches));
                var inSource = picked.Locations.Any(l => l.IsInSource);
                return new Found(picked, inSource ? null : System.IO.Path.GetFileNameWithoutExtension(project.FilePath));
            }

            throw new InvalidOperationException(
                $"No type named \"{name}\" in the solution or the assemblies it references. " +
                "Use find_symbol to search the solution's own code, or check that the package is referenced (get_solution_structure).");
        }

        private static bool IsProject(Project project, string name) =>
            string.Equals(System.IO.Path.GetFileNameWithoutExtension(project.FilePath), name, StringComparison.OrdinalIgnoreCase)
            || string.Equals(project.Name, name, StringComparison.OrdinalIgnoreCase);

        private static bool Accepts(INamedTypeSymbol type, TypeQuery query)
        {
            if (!type.CanBeReferencedByName)
            {
                return false;
            }

            if (query.Arity.HasValue && type.Arity != query.Arity.Value)
            {
                return false;
            }

            // "Namespace.Type" or only "Outer.Inner": the name must end with what was asked for.
            if (query.Qualified != null)
            {
                var full = QualifiedName(type);
                if (!string.Equals(full, query.Qualified, StringComparison.Ordinal) && !full.EndsWith("." + query.Qualified, StringComparison.Ordinal))
                {
                    return false;
                }
            }

            // Internal types of other assemblies are not usable, and would only make short names ambiguous.
            return type.Locations.Any(l => l.IsInSource)
                || type.DeclaredAccessibility == Accessibility.Public
                || type.DeclaredAccessibility == Accessibility.Protected
                || type.DeclaredAccessibility == Accessibility.ProtectedOrInternal;
        }

        /// <summary>The single best match, or null when the name is ambiguous.</summary>
        private static INamedTypeSymbol Choose(List<INamedTypeSymbol> matches, TypeQuery query)
        {
            if (matches.Count > 1 && matches.Any(t => t.ContainingType == null))
            {
                matches = matches.Where(t => t.ContainingType == null).ToList();
            }

            if (matches.Count > 1 && !query.Arity.HasValue && matches.Any(t => t.Arity == 0))
            {
                matches = matches.Where(t => t.Arity == 0).ToList(); // "Task" means Task, not Task<T>
            }

            return matches.Count == 1 ? matches[0] : null;
        }

        private static string Ambiguous(string name, List<INamedTypeSymbol> matches)
        {
            var text = new StringBuilder($"\"{name}\" matches {matches.Count} types. Call again with the full name (namespace included), for example \"{QualifiedName(matches[0])}\":\n");
            foreach (var type in matches.Take(MaxCandidates))
            {
                text.Append("- ").Append(KindWord(type.TypeKind)).Append(' ').Append(type.ToDisplayString(TypeFormat))
                    .Append("  (").Append(type.ContainingAssembly?.Identity.Name).Append(")\n");
            }

            return text.ToString();
        }

        /// <summary>"List&lt;T&gt;", "List`1" and "System.Collections.Generic.List" → short name, optional namespace, optional arity.</summary>
        private static TypeQuery ParseName(string name)
        {
            int? arity = null;
            var text = name;

            var angle = text.IndexOf('<');
            if (angle >= 0)
            {
                arity = CountTypeArguments(text.Substring(angle));
                text = text.Substring(0, angle);
            }

            var ticks = Regex.Matches(text, @"`(\d+)");
            if (ticks.Count > 0)
            {
                arity = int.Parse(ticks[ticks.Count - 1].Groups[1].Value);
                text = Regex.Replace(text, @"`\d+", string.Empty);
            }

            text = text.Replace('+', '.').Trim(); // metadata names write nested types as Outer+Inner
            var dot = text.LastIndexOf('.');
            return new TypeQuery
            {
                Short = dot >= 0 ? text.Substring(dot + 1) : text,
                Qualified = dot >= 0 ? text : null,
                Arity = arity,
            };
        }

        private static int CountTypeArguments(string angleBrackets)
        {
            var depth = 0;
            var count = 1;
            foreach (var c in angleBrackets)
            {
                if (c == '<')
                {
                    depth++;
                }
                else if (c == '>')
                {
                    depth--;
                }
                else if (c == ',' && depth == 1)
                {
                    count++;
                }
            }

            return count;
        }

        /// <summary>"Namespace.Outer.Inner" without type parameters.</summary>
        private static string QualifiedName(INamedTypeSymbol type)
        {
            var parts = new Stack<string>();
            for (ISymbol symbol = type; symbol != null && !(symbol is INamespaceSymbol ns && ns.IsGlobalNamespace); symbol = symbol.ContainingSymbol)
            {
                if (!string.IsNullOrEmpty(symbol.Name))
                {
                    parts.Push(symbol.Name);
                }
            }

            return string.Join(".", parts);
        }

        /// <summary>The type to describe for a symbol found at a location: the symbol itself when it is a type, else its type.</summary>
        private static INamedTypeSymbol TypeOf(ISymbol symbol)
        {
            ITypeSymbol type;
            switch (symbol)
            {
                case INamedTypeSymbol named:
                    return named;
                case ILocalSymbol local:
                    type = local.Type;
                    break;
                case IParameterSymbol parameter:
                    type = parameter.Type;
                    break;
                case IPropertySymbol property:
                    type = property.Type;
                    break;
                case IFieldSymbol field:
                    type = field.Type;
                    break;
                case IEventSymbol evt:
                    type = evt.Type;
                    break;
                case IMethodSymbol method:
                    type = method.ContainingType; // a method name or a constructor: the API's owner
                    break;
                default:
                    return null;
            }

            return (type is IArrayTypeSymbol array ? array.ElementType : type) as INamedTypeSymbol;
        }

        // ---------- Writing the description ----------

        private static string Format(INamedTypeSymbol type, string usedBy, string root, string memberFilter, bool inherited, CancellationToken cancellationToken)
        {
            var text = new StringBuilder();
            text.Append(Modifiers(type)).Append(type.ToDisplayString(TypeFormat)).Append('\n');

            var source = type.Locations.FirstOrDefault(l => l.IsInSource);
            if (source != null)
            {
                text.Append("Source: ").Append(RoslynNavigator.FirstLocation(type, root)).Append('\n');
            }
            else if (type.ContainingAssembly != null)
            {
                var identity = type.ContainingAssembly.Identity;
                text.Append("Assembly: ").Append(identity.Name).Append(' ').Append(identity.Version);
                text.Append(usedBy != null ? $" (used by {usedBy})\n" : "\n");
            }

            var relations = new List<string>();
            if (type.TypeKind == TypeKind.Class && type.BaseType != null)
            {
                relations.Add("Base: " + type.BaseType.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat));
            }

            if (type.Interfaces.Length > 0)
            {
                var names = type.Interfaces.Take(MaxInterfaces).Select(i => i.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat)).ToList();
                relations.Add((type.TypeKind == TypeKind.Interface ? "Extends: " : "Implements: ") + string.Join(", ", names)
                    + (type.Interfaces.Length > MaxInterfaces ? ", …" : string.Empty));
            }

            if (relations.Count > 0)
            {
                text.Append(string.Join(" · ", relations)).Append('\n');
            }

            var summary = Summary(type, TypeSummaryLength, cancellationToken);
            if (summary.Length > 0 && memberFilter == null)
            {
                text.Append(summary).Append('\n');
            }

            if (type.TypeKind == TypeKind.Delegate && type.DelegateInvokeMethod != null)
            {
                text.Append("\nInvoke: ").Append(type.DelegateInvokeMethod.ToDisplayString(MemberFormat)).Append('\n');
                return text.ToString();
            }

            var fromSource = source != null;
            var members = CollectMembers(type, inherited, fromSource).ToList();
            if (memberFilter != null)
            {
                members = members.Where(m => m.Key.Name.IndexOf(memberFilter, StringComparison.OrdinalIgnoreCase) >= 0).ToList();
                if (members.Count == 0)
                {
                    text.Append($"\nNo member of {type.Name} has a name containing \"{memberFilter}\".\n");
                    return text.ToString();
                }
            }

            var groups = new List<KeyValuePair<string, List<KeyValuePair<ISymbol, string>>>>();
            if (type.TypeKind == TypeKind.Enum)
            {
                groups.Add(Group("Values", members.Where(m => m.Key is IFieldSymbol f && f.HasConstantValue)));
            }
            else
            {
                groups.Add(Group("Constructors", Ordered(members.Where(m => m.Key is IMethodSymbol ms && ms.MethodKind == MethodKind.Constructor))));
                groups.Add(Group("Fields", Ordered(members.Where(m => m.Key is IFieldSymbol))));
                groups.Add(Group("Properties", Ordered(members.Where(m => m.Key is IPropertySymbol))));
                groups.Add(Group("Methods", Ordered(members.Where(m => m.Key is IMethodSymbol ms && ms.MethodKind != MethodKind.Constructor))));
                groups.Add(Group("Events", Ordered(members.Where(m => m.Key is IEventSymbol))));
                groups.Add(Group("Nested types", Ordered(members.Where(m => m.Key is INamedTypeSymbol))));
            }

            var detailed = memberFilter != null;
            var budget = MaxMembers;
            var hidden = 0;
            foreach (var group in groups.Where(g => g.Value.Count > 0))
            {
                text.Append('\n').Append(group.Key).Append(" (").Append(group.Value.Count).Append(")\n");
                foreach (var member in group.Value)
                {
                    if (budget == 0)
                    {
                        hidden++;
                        continue;
                    }

                    budget--;
                    AppendMember(text, member.Key, member.Value, detailed, cancellationToken);
                }
            }

            if (hidden > 0)
            {
                text.Append($"\n…{hidden} more member(s) not shown; pass member to filter.\n");
            }

            return text.ToString();
        }

        private static void AppendMember(StringBuilder text, ISymbol symbol, string from, bool detailed, CancellationToken cancellationToken)
        {
            text.Append("- ").Append(Markers(symbol));
            if (symbol is IFieldSymbol field && field.ContainingType.TypeKind == TypeKind.Enum && field.HasConstantValue)
            {
                text.Append(field.Name).Append(" = ").Append(field.ConstantValue);
            }
            else if (symbol is INamedTypeSymbol nested)
            {
                text.Append(KindWord(nested.TypeKind)).Append(' ').Append(nested.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat));
            }
            else
            {
                text.Append(symbol.ToDisplayString(MemberFormat));
            }

            if (from != null)
            {
                text.Append(" (from ").Append(from).Append(')');
            }

            if (detailed)
            {
                AppendDocumentation(text, symbol, cancellationToken);
            }
            else
            {
                var summary = Summary(symbol, SummaryLength, cancellationToken);
                if (summary.Length > 0)
                {
                    text.Append(" — ").Append(summary);
                }
            }

            text.Append('\n');
        }

        private static string Markers(ISymbol symbol)
        {
            var text = new StringBuilder();
            var obsolete = symbol.GetAttributes().FirstOrDefault(a => a.AttributeClass?.Name == "ObsoleteAttribute");
            if (obsolete != null)
            {
                var message = obsolete.ConstructorArguments.Length > 0 ? obsolete.ConstructorArguments[0].Value as string : null;
                text.Append(string.IsNullOrWhiteSpace(message) ? "[Obsolete] " : "[Obsolete: " + Cut(Flatten(message), 60) + "] ");
            }

            switch (symbol.DeclaredAccessibility)
            {
                case Accessibility.Protected:
                    text.Append("protected ");
                    break;
                case Accessibility.ProtectedOrInternal:
                    text.Append("protected internal ");
                    break;
                case Accessibility.Internal:
                    text.Append("internal ");
                    break;
                case Accessibility.ProtectedAndInternal:
                    text.Append("private protected ");
                    break;
            }

            return text.ToString();
        }

        private static string Modifiers(INamedTypeSymbol type)
        {
            var words = new List<string>();
            var access = AccessWord(type.DeclaredAccessibility);
            if (access.Length > 0)
            {
                words.Add(access);
            }

            if (type.TypeKind == TypeKind.Class)
            {
                if (type.IsStatic)
                {
                    words.Add("static");
                }
                else
                {
                    if (type.IsAbstract)
                    {
                        words.Add("abstract");
                    }

                    if (type.IsSealed)
                    {
                        words.Add("sealed");
                    }
                }
            }

            words.Add(KindWord(type.TypeKind));
            return string.Join(" ", words) + " ";
        }

        private static string AccessWord(Accessibility accessibility)
        {
            switch (accessibility)
            {
                case Accessibility.Public:
                    return "public";
                case Accessibility.Internal:
                    return "internal";
                case Accessibility.Protected:
                    return "protected";
                case Accessibility.ProtectedOrInternal:
                    return "protected internal";
                case Accessibility.ProtectedAndInternal:
                    return "private protected";
                case Accessibility.Private:
                    return "private";
                default:
                    return string.Empty;
            }
        }

        private static string KindWord(TypeKind kind) => kind.ToString().ToLowerInvariant();

        // ---------- Members ----------

        /// <summary>Visible members; with <paramref name="inherited"/>, also those of base types (marked with the type they come from).</summary>
        private static IEnumerable<KeyValuePair<ISymbol, string>> CollectMembers(INamedTypeSymbol type, bool inherited, bool fromSource)
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var member in type.GetMembers())
            {
                if (IsListed(member, fromSource) && seen.Add(SignatureKey(member)))
                {
                    yield return new KeyValuePair<ISymbol, string>(member, null);
                }
            }

            if (!inherited)
            {
                yield break;
            }

            var owners = new List<INamedTypeSymbol>();
            for (var baseType = type.BaseType; baseType != null && baseType.SpecialType != SpecialType.System_Object; baseType = baseType.BaseType)
            {
                owners.Add(baseType);
            }

            if (type.TypeKind == TypeKind.Interface)
            {
                owners.AddRange(type.AllInterfaces);
            }

            foreach (var owner in owners)
            {
                foreach (var member in owner.GetMembers())
                {
                    var method = member as IMethodSymbol;
                    if ((method != null && method.MethodKind == MethodKind.Constructor) || member is INamedTypeSymbol)
                    {
                        continue; // not inherited
                    }

                    // An override hides the base declaration: same signature, already listed.
                    if (IsListed(member, fromSource) && seen.Add(SignatureKey(member)))
                    {
                        yield return new KeyValuePair<ISymbol, string>(member, owner.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat));
                    }
                }
            }
        }

        private static bool IsListed(ISymbol member, bool fromSource)
        {
            if (member.IsImplicitlyDeclared)
            {
                return false;
            }

            if (member is IMethodSymbol method)
            {
                switch (method.MethodKind)
                {
                    case MethodKind.PropertyGet:
                    case MethodKind.PropertySet:
                    case MethodKind.EventAdd:
                    case MethodKind.EventRemove:
                    case MethodKind.EventRaise:
                    case MethodKind.Destructor:
                    case MethodKind.StaticConstructor:
                    case MethodKind.ExplicitInterfaceImplementation:
                        return false;
                }

                if (method.Name == "Finalize" && method.Parameters.Length == 0)
                {
                    return false;
                }
            }

            switch (member.DeclaredAccessibility)
            {
                case Accessibility.Public:
                case Accessibility.Protected:
                case Accessibility.ProtectedOrInternal:
                    return true;
                case Accessibility.Internal:
                case Accessibility.ProtectedAndInternal:
                    return fromSource; // usable only inside the solution's own code
                default:
                    return false;
            }
        }

        private static string SignatureKey(ISymbol member)
        {
            IEnumerable<IParameterSymbol> parameters = Enumerable.Empty<IParameterSymbol>();
            if (member is IMethodSymbol method)
            {
                parameters = method.Parameters;
            }
            else if (member is IPropertySymbol property)
            {
                parameters = property.Parameters;
            }

            return member.Kind + ":" + member.Name + "(" + string.Join(",", parameters.Select(p => p.Type.ToDisplayString())) + ")";
        }

        private static int ParameterCount(ISymbol member) =>
            member is IMethodSymbol method ? method.Parameters.Length : member is IPropertySymbol property ? property.Parameters.Length : 0;

        private static IEnumerable<KeyValuePair<ISymbol, string>> Ordered(IEnumerable<KeyValuePair<ISymbol, string>> members) =>
            members.OrderBy(m => m.Value != null) // own members first
                .ThenBy(m => m.Key.Name, StringComparer.Ordinal)
                .ThenBy(m => ParameterCount(m.Key));

        private static KeyValuePair<string, List<KeyValuePair<ISymbol, string>>> Group(string title, IEnumerable<KeyValuePair<ISymbol, string>> members) =>
            new KeyValuePair<string, List<KeyValuePair<ISymbol, string>>>(title, members.ToList());

        // ---------- XML documentation ----------

        private static XElement ReadDocumentation(ISymbol symbol, CancellationToken cancellationToken)
        {
            try
            {
                var xml = symbol.GetDocumentationCommentXml(null, false, cancellationToken);
                if (string.IsNullOrWhiteSpace(xml))
                {
                    return null;
                }

                var root = XElement.Parse(xml);
                return root.Name.LocalName == "member" ? root : root.Descendants().FirstOrDefault(e => e.Name.LocalName == "member") ?? root;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                return null; // no documentation file for this assembly, or malformed XML
            }
        }

        private static string Summary(ISymbol symbol, int length, CancellationToken cancellationToken)
        {
            var summary = ReadDocumentation(symbol, cancellationToken)?.Elements().FirstOrDefault(e => e.Name.LocalName == "summary");
            return summary == null ? string.Empty : Cut(Flatten(PlainText(summary)), length);
        }

        private static void AppendDocumentation(StringBuilder text, ISymbol symbol, CancellationToken cancellationToken)
        {
            var documentation = ReadDocumentation(symbol, cancellationToken);
            if (documentation == null)
            {
                return;
            }

            var lines = new List<string>();
            string Part(string tag) => Flatten(PlainText(documentation.Elements().FirstOrDefault(e => e.Name.LocalName == tag)));

            var summary = Part("summary");
            if (summary.Length > 0)
            {
                lines.Add(summary);
            }

            foreach (var parameter in documentation.Elements().Where(e => e.Name.LocalName == "param"))
            {
                lines.Add($"{(string)parameter.Attribute("name")}: {Flatten(PlainText(parameter))}");
            }

            var returns = Part("returns");
            if (returns.Length > 0)
            {
                lines.Add("returns: " + returns);
            }

            foreach (var exception in documentation.Elements().Where(e => e.Name.LocalName == "exception"))
            {
                lines.Add($"throws {ShortCref((string)exception.Attribute("cref") ?? string.Empty)}: {Flatten(PlainText(exception))}");
            }

            var budget = DetailedDocLength;
            foreach (var line in lines)
            {
                if (budget <= 0)
                {
                    text.Append("\n    …");
                    break;
                }

                var shown = Cut(line, budget);
                text.Append("\n    ").Append(shown);
                budget -= shown.Length;
            }
        }

        /// <summary>The text of a doc element, with &lt;see cref&gt; and &lt;paramref&gt; reduced to the name they point at.</summary>
        private static string PlainText(XNode node)
        {
            switch (node)
            {
                case null:
                    return string.Empty;
                case XText value:
                    return value.Value;
                case XElement element:
                    switch (element.Name.LocalName)
                    {
                        case "see":
                        case "seealso":
                            var cref = (string)element.Attribute("cref");
                            return cref != null ? ShortCref(cref) : (string)element.Attribute("langword") ?? (string)element.Attribute("href") ?? element.Value;
                        case "paramref":
                        case "typeparamref":
                            return (string)element.Attribute("name") ?? string.Empty;
                        default:
                            return string.Concat(element.Nodes().Select(PlainText));
                    }

                default:
                    return string.Empty;
            }
        }

        /// <summary>"M:Namespace.Type.Method(System.String)" → "Method".</summary>
        private static string ShortCref(string cref)
        {
            var name = cref.Length > 1 && cref[1] == ':' ? cref.Substring(2) : cref;
            var paren = name.IndexOf('(');
            if (paren >= 0)
            {
                name = name.Substring(0, paren);
            }

            name = Regex.Replace(name, @"`+\d+", string.Empty);
            var dot = name.LastIndexOf('.');
            return dot >= 0 ? name.Substring(dot + 1) : name;
        }

        private static string Flatten(string text) => Regex.Replace(text ?? string.Empty, @"\s+", " ").Trim();

        private static string Cut(string text, int length) =>
            text.Length <= length ? text : text.Substring(0, Math.Max(0, length - 1)).TrimEnd() + "…";

        private sealed class Found
        {
            public Found(INamedTypeSymbol type, string usedBy)
            {
                Type = type;
                UsedBy = usedBy;
            }

            public INamedTypeSymbol Type { get; }

            public string UsedBy { get; }
        }

        private sealed class TypeQuery
        {
            public string Short;
            public string Qualified;
            public int? Arity;
        }
    }
}
