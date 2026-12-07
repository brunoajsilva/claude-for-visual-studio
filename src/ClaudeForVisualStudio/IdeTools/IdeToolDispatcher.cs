using System;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Editor;
using ClaudeForVisualStudio.Infrastructure;
using Microsoft.VisualStudio.Shell;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.IdeTools
{
    /// <summary>
    /// Runs the Visual Studio tools that Claude calls through the in-process "visualstudio" MCP server.
    /// The MCP protocol itself lives in web/js/ide-tools.js; this class only executes each tool.
    /// </summary>
    internal static class IdeToolDispatcher
    {
        public static async Task<IdeToolResult> CallAsync(string tool, JObject arguments, string workingDirectory, CancellationToken cancellationToken)
        {
            var timer = Stopwatch.StartNew();
            var result = await ExecuteAsync(tool, arguments, workingDirectory, cancellationToken);
            if (!(arguments?["preview"] is JToken preview && preview.Type == JTokenType.Boolean && (bool)preview))
            {
                ToolUsageStore.Record(tool, timer.ElapsedMilliseconds, result.IsError, result.Text?.Length ?? 0);
            }

            return result;
        }

        private static async Task<IdeToolResult> ExecuteAsync(string tool, JObject arguments, string workingDirectory, CancellationToken cancellationToken)
        {
            var args = new ToolArguments(arguments);
            try
            {
                switch (tool)
                {
                    case "get_solution_structure":
                        return IdeToolResult.Success(await SolutionStructure.DescribeAsync(args.String("project"), args.Bool("packages", true), cancellationToken));
                    case "get_type_info":
                        return IdeToolResult.Success(await TypeInfoFormatter.DescribeAsync(
                            args.String("name"), args.String("member"), args.String("project"), args.String("file"), args.Int("line"), args.String("name"), args.Bool("inherited", false), cancellationToken));
                    case "get_diagnostics":
                        return await GetDiagnosticsAsync(args.String("file"), args.String("severity") != "error", cancellationToken);
                    case "get_outline":
                        return IdeToolResult.Success(await CodeOutline.GetAsync(args.String("file"), args.String("type"), cancellationToken));
                    case "rename_symbol":
                        return IdeToolResult.Success(await Refactoring.RenameAsync(
                            args.String("file"), args.Int("line"), args.String("name"), args.Int("column"), args.String("newName"),
                            args.Bool("overloads", false), args.Bool("comments", false), args.Bool("preview", false), cancellationToken));
                    case "apply_code_fix":
                        return IdeToolResult.Success(await Refactoring.ApplyCodeFixAsync(
                            args.String("file"), args.Int("line"), args.String("diagnostic"), args.String("fix"), args.Bool("preview", false), cancellationToken));
                    case "find_symbol":
                        return IdeToolResult.Success(await RoslynNavigator.FindSymbolAsync(args.String("query"), args.String("kind"), cancellationToken));
                    case "go_to_definition":
                        return IdeToolResult.Success(await RoslynNavigator.GoToDefinitionAsync(args.String("file"), args.Int("line"), args.String("name"), args.Int("column"), cancellationToken));
                    case "find_references":
                        return IdeToolResult.Success(await RoslynNavigator.FindReferencesAsync(args.String("file"), args.Int("line"), args.String("name"), args.Int("column"), cancellationToken));
                    case "find_callers":
                        return IdeToolResult.Success(await RoslynNavigator.FindCallersAsync(args.String("file"), args.Int("line"), args.String("name"), args.Int("column"), cancellationToken));
                    case "find_implementations":
                        return IdeToolResult.Success(await RoslynNavigator.FindImplementationsAsync(args.String("file"), args.Int("line"), args.String("name"), args.Int("column"), cancellationToken));
                    case "build":
                        return await BuildService.BuildAsync(args.String("project"), cancellationToken);
                    case "run_tests":
                        return await BuildService.RunTestsAsync(args.String("project"), args.String("filter"), workingDirectory, cancellationToken);
                    case "get_debug_state":
                    {
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
                        var state = DebuggerService.Instance.CaptureState(includeLocals: true);
                        return IdeToolResult.Success(DebuggerService.Format(state), state);
                    }

                    case "debug_evaluate":
                        await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
                        return IdeToolResult.Success(DebuggerService.Instance.Evaluate(args.String("expression")));
                    default:
                        return IdeToolResult.Failure("Unknown tool: " + tool);
                }
            }
            catch (OperationCanceledException)
            {
                return IdeToolResult.Failure("Cancelled.");
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Tool failures are reported to Claude as tool errors, so it can adjust the call.
                return IdeToolResult.Failure(ex.Message);
            }
        }

        private static async Task<IdeToolResult> GetDiagnosticsAsync(string file, bool includeWarnings, CancellationToken cancellationToken)
        {
            if (!string.IsNullOrWhiteSpace(file))
            {
                var live = await RoslynNavigator.GetDocumentDiagnosticsAsync(file, includeWarnings, cancellationToken);
                if (live != null)
                {
                    return IdeToolResult.Success(live);
                }
            }

            // Not a C#/VB file (or no file given): fall back to the Error List.
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            var text = new StringBuilder();
            var count = 0;
            foreach (var item in EditorService.Instance.GetErrorList())
            {
                if (!includeWarnings && (string)item["severity"] != "error")
                {
                    continue;
                }

                var itemFile = ((string)item["file"] ?? string.Empty).Replace('\\', '/');
                if (!string.IsNullOrWhiteSpace(file) && !itemFile.EndsWith(file.Replace('\\', '/'), StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                text.Append($"- {item["severity"]} {item["file"]}({item["line"]}): {item["description"]} [{item["project"]}]\n");
                count++;
            }

            return IdeToolResult.Success(count == 0
                ? $"The Error List has no errors{(includeWarnings ? " or warnings" : string.Empty)} (it reflects the last build and IntelliSense)."
                : $"Error List ({count}):\n{text}");
        }

        /// <summary>Typed access to the JSON arguments of a tool call.</summary>
        private sealed class ToolArguments
        {
            private readonly JObject _arguments;

            public ToolArguments(JObject arguments)
            {
                _arguments = arguments ?? new JObject();
            }

            public string String(string name) => (string)_arguments[name];

            public bool Bool(string name, bool defaultValue)
            {
                var token = _arguments[name];
                if (token == null || token.Type == JTokenType.Null)
                {
                    return defaultValue;
                }

                return token.Type == JTokenType.Boolean ? (bool)token : bool.TryParse((string)token, out var value) ? value : defaultValue;
            }

            public int Int(string name)
            {
                var token = _arguments[name];
                if (token == null || token.Type == JTokenType.Null)
                {
                    return 0;
                }

                return token.Type == JTokenType.Integer ? (int)token : int.TryParse((string)token, out var value) ? value : 0;
            }
        }
    }
}
