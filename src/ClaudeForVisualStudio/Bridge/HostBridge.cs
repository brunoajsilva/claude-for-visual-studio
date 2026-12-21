using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using ClaudeForVisualStudio.Cli;
using ClaudeForVisualStudio.Editor;
using ClaudeForVisualStudio.IdeTools;
using ClaudeForVisualStudio.Infrastructure;
using ClaudeForVisualStudio.Options;
using ClaudeForVisualStudio.Services;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace ClaudeForVisualStudio.Bridge
{
    /// <summary>
    /// Message bridge between the web UI (web/js/bridge.js) and Visual Studio.
    /// <para>Requests from the page: <c>{ type, id?, ...payload }</c>. Replies: <c>{ type: "response", id, ok, result | error }</c>.</para>
    /// <para>Events pushed to the page: stdoutBatch, stderr, exit, editorContext, theme, workspace, command, debugException, debugResumed.</para>
    /// </summary>
    internal sealed class HostBridge : IDisposable
    {
        private readonly CoreWebView2 _webView;
        private readonly Dictionary<string, Func<JObject, Task<JToken>>> _handlers;
        private readonly Dictionary<string, ClaudeProcess> _processes = new Dictionary<string, ClaudeProcess>();
        private readonly ConcurrentQueue<KeyValuePair<string, string>> _pendingStdout = new ConcurrentQueue<KeyValuePair<string, string>>();
        private readonly Action _pageReady;
        private readonly Action<string, string> _attention;
        private readonly CancellationTokenSource _disposal = new CancellationTokenSource(); // cancels long requests (builds, tests) when the window closes
        private int _stdoutFlushScheduled;
        private string _statusBarText; // what SetStatusBarText last wrote, so only that is ever cleared
        private bool _disposed;

        /// <param name="webView">The WebView2 that hosts the page.</param>
        /// <param name="pageReady">Called on the UI thread when the page says hello (it can then receive commands).</param>
        /// <param name="attention">Called on the UI thread with a title and a text when Claude needs the user or finished a long task.</param>
        public HostBridge(CoreWebView2 webView, Action pageReady, Action<string, string> attention)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            _webView = webView;
            _pageReady = pageReady;
            _attention = attention;
            _handlers = CreateHandlers();
            _webView.WebMessageReceived += OnWebMessageReceived;

            EditorService.Instance.Start();
            EditorService.Instance.ContextChanged += OnEditorContextChanged;
            ThemeService.Start();
            ThemeService.Changed += OnThemeChanged;
            WorkspaceService.Instance.Start();
            WorkspaceService.Instance.Changed += OnWorkspaceChanged;
            DebuggerService.Instance.Start();
            DebuggerService.Instance.ExceptionCaught += OnDebugException;
            DebuggerService.Instance.Resumed += OnDebugResumed;
        }

        private static GeneralOptions Options => ClaudeForVisualStudioPackage.Instance?.Options ?? new GeneralOptions();

        /// <summary>Sends a command from a Visual Studio menu or shortcut to the page.</summary>
        public void SendCommand(string name, JToken argument = null)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var message = new JObject { ["type"] = "command", ["name"] = name };
            if (argument != null)
            {
                message["arg"] = argument;
            }

            Post(message);
        }

        public void Dispose()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            _disposal.Cancel();
            ToolUsageStore.Flush();
            _webView.WebMessageReceived -= OnWebMessageReceived;
            EditorService.Instance.ContextChanged -= OnEditorContextChanged;
            ThemeService.Changed -= OnThemeChanged;
            WorkspaceService.Instance.Changed -= OnWorkspaceChanged;
            DebuggerService.Instance.ExceptionCaught -= OnDebugException;
            DebuggerService.Instance.Resumed -= OnDebugResumed;

            foreach (var process in _processes.Values)
            {
                try
                {
                    process.Dispose();
                }
                catch (Exception ex) when (!ex.IsCriticalFailure())
                {
                    // Closing the window must not fail because one process could not be stopped cleanly.
                }
            }

            foreach (var sessionId in _processes.Keys)
            {
                ContextService.CleanupSession(sessionId);
            }

            _processes.Clear();
            _disposal.Dispose();
        }

        /// <summary>Working folder of a request. The dispatcher fills it in on the UI thread, so handlers can read it from any thread.</summary>
        private static string Cwd(JObject message) => (string)message["cwd"];

        /// <summary>The request's path as an absolute path; refuses other network servers, since the path may come from the conversation.</summary>
        private static string ResolveTrusted(JObject message)
        {
            var path = PathUtilities.Resolve((string)message["path"], Cwd(message));
            if (PathUtilities.IsForeignNetworkPath(path, Cwd(message)))
            {
                throw new InvalidOperationException("Not opened: the file is on another network server. Open it from Visual Studio if you trust it: " + path);
            }

            return path;
        }

        private Dictionary<string, Func<JObject, Task<JToken>>> CreateHandlers()
        {
            return new Dictionary<string, Func<JObject, Task<JToken>>>(StringComparer.Ordinal)
            {
                ["hello"] = HelloAsync,

                // Claude Code processes
                ["startProcess"] = StartProcessAsync,
                ["write"] = m => CompleteAsync(() => WithProcess(m, p => p.Write((string)m["data"]))),
                ["kill"] = KillProcessAsync,

                // Editor
                ["readFile"] = ReadFileAsync,
                ["openFile"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    EditorService.Instance.OpenFile(ResolveTrusted(m), (int?)m["line"]);
                    return null;
                },
                ["openDiff"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    EditorService.Instance.OpenDiff(PathUtilities.Resolve((string)m["path"], Cwd(m)), (string)m["original"], (string)m["modified"], (string)m["title"]);
                    return null;
                },
                ["insertText"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    EditorService.Instance.InsertText((string)m["text"] ?? string.Empty);
                    return null;
                },
                ["getErrors"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    return EditorService.Instance.GetErrorList();
                },
                ["attention"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    _attention((string)m["title"], (string)m["body"]);
                    return null;
                },
                ["statusBar"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    SetStatusBarText((string)m["text"]);
                    return null;
                },
                ["copy"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    System.Windows.Clipboard.SetText((string)m["text"] ?? string.Empty);
                    return null;
                },
                ["openExternal"] = m => CompleteAsync(() => WorkspaceService.OpenExternal((string)m["url"])),

                // Updates: the feed check runs off the UI thread; installing goes through Visual Studio.
                ["updateCheck"] = async m => Options.CheckForUpdates ? await UpdateService.CheckAsync(_disposal.Token) : new JObject(),
                ["updateOpen"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    UpdateService.OpenManageExtensions();
                    return null;
                },
                ["restartVisualStudio"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    UpdateService.Restart();
                    return null;
                },

                // Workspace
                ["searchFiles"] = SearchFilesAsync,
                ["listHistory"] = async m => await Task.Run(() => SessionHistoryService.List(Cwd(m))),
                ["loadHistory"] = async m => new JObject { ["lines"] = await Task.Run(() => SessionHistoryService.LoadTranscript(Cwd(m), (string)m["sessionId"])) },
                ["createWorktree"] = async m => await WorkspaceService.Instance.CreateWorktreeAsync(Cwd(m), Options.WorktreeRoot),
                ["saveSettings"] = m => CompleteAsync(() => SettingsStore.Save(m["settings"] as JObject ?? new JObject())),

                // Context files, rules and skills (Context panel)
                ["contextList"] = m => OffThread(() => ContextService.List(Cwd(m))),
                ["contextPickFiles"] = m => Task.FromResult<JToken>(ContextService.PickFiles((string)m["title"])),
                ["contextAdd"] = m => OffThread(() => ContextService.Add((string)m["scope"], ((JArray)m["paths"]).Select(p => (string)p).ToList(), Cwd(m))),
                ["contextRemove"] = m => OffThread(() => ContextService.Remove((string)m["scope"], (string)m["path"], Cwd(m))),
                ["contextSetRuleEnabled"] = m => OffThread(() => ContextService.SetRuleEnabled((string)m["path"], (bool)m["enabled"], Cwd(m))),
                ["contextDeleteRule"] = m => OffThread(() => ContextService.DeleteRule((string)m["path"], Cwd(m))),
                ["contextSetEnabled"] = m => OffThread(() => ContextService.SetEnabled((string)m["scope"], (string)m["path"], (bool)m["enabled"], Cwd(m))),
                ["contextMove"] = m => OffThread(() => ContextService.Move((string)m["path"], (string)m["from"], (string)m["to"], Cwd(m))),
                ["revealFile"] = m => CompleteAsync(() => WorkspaceService.RevealInExplorer((string)m["path"])),
                ["skillsList"] = m => OffThread(() => SkillService.List(Cwd(m))),
                ["skillsPickSource"] = m => Task.FromResult<JToken>(SkillService.PickSource()),
                ["skillsInspect"] = m => OffThread(() => SkillService.Inspect((string)m["path"], Cwd(m))),
                ["skillsInstall"] = m => OffThread(() => SkillService.Install((string)m["path"], (string)m["scope"], (bool?)m["replace"] ?? false, Cwd(m))),
                ["skillsSetEnabled"] = m => OffThread(() => SkillService.SetEnabled((string)m["scope"], (string)m["name"], (bool)m["enabled"], Cwd(m))),
                ["skillsRemove"] = m => OffThread(() => SkillService.Remove((string)m["scope"], (string)m["name"], (bool?)m["enabled"] ?? true, Cwd(m))),

                // Visual Studio tools (MCP server) and debugger
                ["toolUsage"] = m => OffThread(() => ToolUsageStore.Snapshot()),
                ["toolUsageReset"] = m => CompleteAsync(() => ToolUsageStore.Reset()),
                ["ide"] = async m => (await IdeToolDispatcher.CallAsync((string)m["tool"], m["args"] as JObject, Cwd(m), _disposal.Token)).ToJson(),
                ["debugState"] = async m =>
                {
                    await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                    return DebuggerService.Instance.CaptureState(includeLocals: true);
                },

                // Git
                ["gitStatus"] = async m => await GitService.GetStatusAsync(Cwd(m), (bool?)m["fetch"] ?? false),
                ["gitSuggest"] = async m => await GitService.SuggestMessagesAsync(Cwd(m), (string)m["context"], RequireCli()),
                ["gitCommit"] = async m => await GitService.CommitAsync(Cwd(m), (string)m["message"], (string)m["newBranch"]),
                ["gitPush"] = async m =>
                {
                    await GitService.PushAsync(Cwd(m));
                    return null;
                },
                ["gitCreatePr"] = async m => await GitService.CreatePullRequestAsync(Cwd(m), (string)m["target"], (string)m["title"], (string)m["description"], (bool?)m["draft"] ?? false, (string)m["workItems"]),
                ["gitRemoveWorktree"] = async m =>
                {
                    await GitService.RemoveWorktreeAsync((string)m["path"]);
                    return null;
                },
            };
        }

        /// <summary>
        /// The one-line summary of the sessions (Overview). An empty text clears it, but only while the
        /// status bar still shows it: Visual Studio's own messages are never erased. A frozen status bar
        /// belongs to someone else and is left alone.
        /// </summary>
        private void SetStatusBarText(string text)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (!(Package.GetGlobalService(typeof(SVsStatusbar)) is IVsStatusbar statusBar)
                || ErrorHandler.Failed(statusBar.IsFrozen(out var frozen)) || frozen != 0)
            {
                return;
            }

            if (!string.IsNullOrWhiteSpace(text))
            {
                statusBar.SetText(text);
                _statusBarText = text;
            }
            else if (_statusBarText != null)
            {
                if (ErrorHandler.Succeeded(statusBar.GetText(out var shown)) && shown == _statusBarText)
                {
                    statusBar.SetText(string.Empty);
                }

                _statusBarText = null;
            }
        }

        /// <summary>Runs file system work on a background thread; the reply is the JSON it returns.</summary>
        private static Task<JToken> OffThread(Func<JToken> work) => Task.Run(work);

        /// <summary>Runs a synchronous handler and returns an empty reply.</summary>
        private static Task<JToken> CompleteAsync(Action action)
        {
            action();
            return Task.FromResult<JToken>(null);
        }

        private static CliInfo RequireCli() =>
            CliLocator.Find(Options.ClaudePath)
            ?? throw new FileNotFoundException("Claude Code CLI not found. Install it with: npm install -g @anthropic-ai/claude-code");

        private async Task<JToken> HelloAsync(JObject message)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var options = Options;
            var cli = CliLocator.Find(options.ClaudePath);
            var stored = SettingsStore.Load();
            _pageReady?.Invoke();

            JToken StoredOr(string key, string fallback) => stored[key]?.Type == JTokenType.String ? stored[key] : fallback;

            return new JObject
            {
                ["cliFound"] = cli != null,
                ["cliPath"] = cli?.Path,
                ["workspaceRoot"] = WorkspaceService.Instance.GetRoot(),
                ["solutionName"] = WorkspaceService.Instance.GetSolutionName(),
                ["theme"] = ThemeService.GetCurrent().ToJson(),
                ["editorContext"] = EditorService.Instance.GetCurrentContext(),
                ["debugException"] = DebuggerService.Instance.LastException,
                ["gateway"] = GatewayInfo(options, WorkspaceService.Instance.GetRoot()),
                ["settings"] = new JObject
                {
                    ["model"] = stored["model"],
                    ["permissionMode"] = StoredOr("permissionMode", string.IsNullOrWhiteSpace(options.DefaultPermissionMode) ? "default" : options.DefaultPermissionMode.Trim()),
                    ["allowBypass"] = options.AllowBypassPermissions,
                    ["autoVerify"] = StoredOr("autoVerify", "build"),
                    ["budgetDaily"] = stored["budgetDaily"],
                    ["budgetMonthly"] = stored["budgetMonthly"],
                    ["spend"] = stored["spend"],
                    ["updateSkip"] = stored["updateSkip"],
                    ["shield"] = stored["shield"],
                    ["coldCacheTokens"] = options.ColdCacheWarningTokens,
                },
            };
        }

        /// <summary>The LLM gateway the CLI will use (host name only) and whether it will list its models; null without a gateway.</summary>
        private static JToken GatewayInfo(GeneralOptions options, string workingDirectory)
        {
            var host = GatewaySettings.FindHost(workingDirectory);
            return host == null
                ? (JToken)JValue.CreateNull() // a cast: older C# versions need both branches of ?: to share a type
                : new JObject { ["host"] = host, ["discovery"] = GatewaySettings.IsDiscoveryEnabled(options.DiscoverGatewayModels, workingDirectory) };
        }

        private async Task<JToken> StartProcessAsync(JObject message)
        {
            var sessionId = (string)message["sid"];
            var cli = RequireCli();
            var arguments = (message["args"] as JArray)?.Select(a => (string)a).ToList() ?? new List<string>();
            var extraArguments = Options.ExtraArguments;
            var discoverGatewayModels = Options.DiscoverGatewayModels;
            var workingDirectory = (string)message["cwd"];
            var solutionRoot = WorkspaceService.Instance.GetRoot(); // worktree sessions share the context of their solution

            if (_processes.TryGetValue(sessionId, out var previous))
            {
                previous.Dispose();
                _processes.Remove(sessionId);
            }

            var context = await ContextService.PrepareSessionAsync(sessionId, solutionRoot, cli, extraArguments);
            arguments.AddRange(context.Arguments);

            var process = await Task.Run(() => ClaudeProcess.Start(sessionId, cli, workingDirectory, arguments, extraArguments, discoverGatewayModels));
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();

            process.LineReceived += line => EnqueueStdout(sessionId, line);
            process.ErrorReceived += text => PostFromAnyThread(new JObject { ["type"] = "stderr", ["sid"] = sessionId, ["text"] = text });
            process.Exited += code => RunInBackground(() => OnProcessExitedAsync(sessionId, process, code), "ProcessExit");

            _processes[sessionId] = process;
            return new JObject { ["pid"] = process.ProcessId, ["cliPath"] = cli.Path, ["contextWarning"] = context.Warning };
        }

        private async Task OnProcessExitedAsync(string sessionId, ClaudeProcess process, int code)
        {
            await Task.Delay(150); // let the last stdout lines through before announcing the exit
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (_processes.TryGetValue(sessionId, out var current) && current == process)
            {
                _processes.Remove(sessionId);
                ContextService.CleanupSession(sessionId);
            }

            Post(new JObject { ["type"] = "exit", ["sid"] = sessionId, ["code"] = code });
        }

        private async Task<JToken> KillProcessAsync(JObject message)
        {
            var sessionId = (string)message["sid"];
            ContextService.CleanupSession(sessionId);
            if (_processes.TryGetValue(sessionId, out var process))
            {
                _processes.Remove(sessionId);
                await Task.Run(() => process.Dispose());
            }

            return null;
        }

        private static async Task<JToken> ReadFileAsync(JObject message)
        {
            const long MaxSize = 5 * 1024 * 1024;
            var path = ResolveTrusted(message);
            if (string.IsNullOrEmpty(path) || !File.Exists(path))
            {
                return new JObject { ["exists"] = false, ["text"] = string.Empty };
            }

            if (new FileInfo(path).Length > MaxSize)
            {
                throw new InvalidOperationException("The file is too large to show a diff.");
            }

            return new JObject { ["exists"] = true, ["text"] = await Task.Run(() => File.ReadAllText(path)) };
        }

        private static async Task<JToken> SearchFilesAsync(JObject message)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var root = (string)message["cwd"];
            if (string.IsNullOrEmpty(root) || !Directory.Exists(root))
            {
                root = WorkspaceService.Instance.GetRoot();
            }

            return await WorkspaceService.Instance.SearchFilesAsync(root, (string)message["query"]);
        }

        private void WithProcess(JObject message, Action<ClaudeProcess> action)
        {
            if (_processes.TryGetValue((string)message["sid"], out var process))
            {
                action(process);
            }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            JObject message;
            try
            {
                message = JObject.Parse(e.WebMessageAsJson);
            }
            catch (JsonException)
            {
                return;
            }

            var type = (string)message["type"];
            var id = (string)message["id"];
            RunInBackground(() => HandleRequestAsync(type, id, message), "Message");
        }

        private async Task HandleRequestAsync(string type, string id, JObject message)
        {
            JObject reply;
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                if (type == null || !_handlers.TryGetValue(type, out var handler))
                {
                    throw new NotSupportedException("Unknown request: " + type);
                }

                // Resolve the default working folder here, on the UI thread: handlers may read it from background threads.
                if (string.IsNullOrEmpty((string)message["cwd"]))
                {
                    message["cwd"] = WorkspaceService.Instance.GetRoot();
                }

                var result = await handler(message);
                reply = new JObject { ["type"] = "response", ["id"] = id, ["ok"] = true, ["result"] = result ?? JValue.CreateNull() };
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // Any failure becomes an error reply; the page shows it and keeps working.
                ActivityLog.LogWarning("ClaudeForVisualStudio", $"{type}: {ex}");
                reply = new JObject { ["type"] = "response", ["id"] = id, ["ok"] = false, ["error"] = ex.Message };
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (id != null)
            {
                Post(reply);
            }
        }

        /// <summary>
        /// CLI lines arrive on a background thread. They are queued and sent in batches from the UI thread,
        /// which keeps the page responsive while Claude streams tokens.
        /// </summary>
        private void EnqueueStdout(string sessionId, string line)
        {
            _pendingStdout.Enqueue(new KeyValuePair<string, string>(sessionId, line));
            if (Interlocked.Exchange(ref _stdoutFlushScheduled, 1) == 1)
            {
                return;
            }

            RunInBackground(FlushStdoutAsync, "Stdout");
        }

        private async Task FlushStdoutAsync()
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            Interlocked.Exchange(ref _stdoutFlushScheduled, 0);
            var batches = new Dictionary<string, JArray>();
            while (_pendingStdout.TryDequeue(out var item))
            {
                if (!batches.TryGetValue(item.Key, out var lines))
                {
                    batches[item.Key] = lines = new JArray();
                }

                lines.Add(item.Value);
            }

            foreach (var batch in batches)
            {
                Post(new JObject { ["type"] = "stdoutBatch", ["sid"] = batch.Key, ["lines"] = batch.Value });
            }
        }

        private void Post(JObject message)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (_disposed)
            {
                return;
            }

            try
            {
                _webView.PostWebMessageAsJson(message.ToString(Formatting.None));
            }
            catch (Exception ex) when (!ex.IsCriticalFailure())
            {
                // The WebView is closing.
            }
        }

        /// <summary>Posts a message from any thread (CLI pumps, theme events).</summary>
        private void PostFromAnyThread(JObject message) => RunInBackground(() => PostOnMainThreadAsync(message), "Post");

        /// <summary>
        /// Starts work that nobody awaits (event handlers, posts from background threads). Failures are
        /// reported to Visual Studio's telemetry and activity log instead of being lost or crashing the IDE.
        /// </summary>
        private static void RunInBackground(Func<Task> work, string name) => BackgroundWork.Start(work, name);

        private async Task PostOnMainThreadAsync(JObject message)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            Post(message);
        }

        private void OnEditorContextChanged(JObject context)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            var message = (JObject)context.DeepClone();
            message["type"] = "editorContext";
            Post(message);
        }

        private void OnThemeChanged(Theme theme)
        {
            var message = theme.ToJson();
            message["type"] = "theme";
            PostFromAnyThread(message);
        }

        private void OnWorkspaceChanged()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            Post(new JObject
            {
                ["type"] = "workspace",
                ["workspaceRoot"] = WorkspaceService.Instance.GetRoot(),
                ["solutionName"] = WorkspaceService.Instance.GetSolutionName(),
            });
        }

        private void OnDebugException(JObject state)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            Post(new JObject { ["type"] = "debugException", ["state"] = state });
        }

        private void OnDebugResumed()
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            Post(new JObject { ["type"] = "debugResumed" });
        }
    }
}
