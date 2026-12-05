# MEMORY.md

Project memory: decisions, the reasons behind them, verified facts and open items. Update it when a decision changes. `CLAUDE.md` says how to work here; this file says why.

## Decisions

**Quick Actions read squiggles, not Roslyn.**
`QuickActions/` offers Claude in the light bulb only on an error/warning tag or a selection, so the bulb does not appear on every line. Errors come from `IErrorTag` (any language with squiggles); the tooltip is flattened to text (`ClassifiedTextElement`/`ContainerElement`). The C# side sends a `quickAction` payload (path, lines, code, diagnostics) and `app.runQuickAction` writes the prompt, so it is localised like every message sent on the user's behalf. The editor context is left out of that message because the payload already has the code. "Ask Claude about this" reuses `askAboutSelection`. `ClaudeCommands.RunInClaude` loads the package first, because a light bulb can be used before the package autoloads.

**Notifications depend on where the user is.**
The page sends `attention` with a localised title and the session title: on permission/question/plan requests, on a debugger exception, and at the end of a turn that took at least 20 s (`NOTIFY_AFTER_MS`) and was not interrupted. `ClaudeToolWindowControl.OnAttention` does nothing while VS is in front and the window visible; a hidden window gets "Claude Code ●" in its caption and a status bar message; VS in the background also flashes the taskbar and shows a Windows notification. The notification is a `NotifyIcon` balloon (Windows 10/11 show it as a normal notification) because a real toast needs an AppUserModelID that devenv.exe does not give extensions.

**The page is drawn with WebView2CompositionControl when Visual Studio has it.**
The classic `WebView2` is an HwndHost, so it always paints over WPF content: an auto-hidden Solution Explorer, menus and tooltips slid under the Claude window ("airspace"). `WebView2CompositionControl` renders into the WPF visual tree and fixes that, at the cost of capture-based rendering (somewhat lower frame rate). It exists only from SDK 1.0.2646, and Visual Studio binding-redirects `Microsoft.Web.WebView2.Wpf` to the copy it ships, so the package reference stays old and `ToolWindow/BrowserView.cs` looks the type up at runtime in the loaded assembly. Older Visual Studio builds, a failed start (it needs Windows.Graphics.Capture) or the "Draw the page inside the Visual Studio layout" option turned off fall back to the classic control.

**Run the user's Claude Code CLI, do not reimplement the agent.**
The extension starts `claude` with `--input-format stream-json --output-format stream-json --verbose` and speaks the same control protocol as the Agent SDK. Sign-in, models, tools, MCP servers, hooks, `CLAUDE.md` and settings all keep working exactly as in the terminal, and new CLI features arrive without extension releases.

**Protocol logic lives in JavaScript, not C#.**
The host is a thin relay (process, files, VS services). `session.js` parses stream-json and drives control requests. This keeps the C# side small, and lets the whole UI and protocol be developed and tested in a browser with `dev/mock-host.js`, which matters because the C# side only builds on Windows.

**Zero-build web UI.**
Plain scripts on a global `CV` object, no bundler or framework. WebView2 is evergreen Chromium, so modern JS and CSS (`color-mix`, `:has`) work as-is. Nothing to install, nothing to break in CI, and the VSIX ships the files directly.

**Visual Studio tools via an in-process SDK MCP server.**
`--mcp-config {"mcpServers":{"visualstudio":{"type":"sdk","name":"visualstudio"}}}` makes the CLI route MCP JSON-RPC through `control_request` / `mcp_message`; `ide-tools.js` answers and calls the host. No extra process, port or stdio server. Tools marked `readOnly` (navigation, diagnostics, `build`, `get_debug_state`) are pre-approved with `--allowedTools`; `run_tests` and `debug_evaluate` still ask.

**Build/test loop is bounded.**
After edits the UI can build and run tests and send failures back to Claude automatically, at most two rounds (`MAX_AUTO_FIX` in `devloop.js`), then it waits for the user. Prevents runaway loops and cost.

**Pull requests always ask for the target branch.**
The dialog suggests the repository default (falls back to develop, main, master) but the user chooses. When the current branch is the target, or a shared branch, the commit goes to a new `feature/<slug>` branch so the PR has something to merge. GitHub uses `gh`, Azure DevOps uses `az repos pr create`.

**Language follows Visual Studio.**
The host passes `?lang=` from `CultureInfo.CurrentUICulture` (Portuguese → `pt-PT`, everything else → `en`). English is the fallback for missing keys. Code, comments and docs are English.

**Versioning.**
`Major.Minor` in `source.extension.vsixmanifest`, patch = GitHub Actions run number. Every push to `main` is a release.

**Updates through a self-hosted gallery feed.**
`Gallery.pkgdef` registers `https://brunoajsilva.github.io/claude-for-visual-studio/feed.xml` under `ExtensionManager\Repositories` when the extension is installed. The release workflow regenerates that Atom feed (`tools/make-gallery-feed.mjs`) and deploys it to GitHub Pages, pointing at the release's `.vsix`. Visual Studio then treats new releases as updates, with no Marketplace account. The workflow fails if the URL in `Gallery.pkgdef` does not match the repository's Pages URL (forks must change it). Copies installed before this change do not have the feed and need one manual install of a newer release.

**Distribution.**
GitHub Releases first. The Visual Studio Marketplace is possible later (MIT licence, publisher account needed); the extension must stay clearly labelled unofficial and must not use Anthropic branding.

**Context and skills panel (`js/context.js`, `Services/ContextService.cs`, `SkillService.cs`).**
The Context tab shows two groups in the order the CLI loads them: *All projects* (`~/.claude/CLAUDE.md`, rules in `~/.claude/rules`, files added globally) and *This solution* (CLAUDE.md, `.claude/CLAUDE.md`, CLAUDE.local.md, files added to the solution). The kind (CLI / Rule / Added) is a label on the row, not a section. Totals: `startTokens` is what every session reads at start (enabled items only); rules with a `paths:` frontmatter are *on demand* (`appliesTo`) and are summed separately in `onDemandTokens`, so they do not count towards the start total. Heavy threshold is 5000 tokens per file; heavy, missing and missing-import problems are counted for enabled items (missing added files always count). Added files and rules have a switch; CLI files do not. *This solution*: list kept locally in `%LOCALAPPDATA%\ClaudeForVisualStudio\context.json` (never in the repo; entries are plain strings when on, `{path, enabled:false}` when off), resolved by `ImportResolver` (live `@` imports, max 4 hops, cycle-safe) and passed to the CLI with `--append-system-prompt-file` (plus `--append-subagent-system-prompt-file` on CLI >= 2.1.261); only enabled entries go into that file. Not `@` imports in the repo's CLAUDE.md, because `-p` has no dialog to approve external imports. *Global*: one managed file `~/.claude/rules/claude-vs-shared.md` of `@path` lines (live, no approval needed, shared with the terminal CLI) that lists only enabled files; disabled global files live in `context.json` under `globalDisabled`. The extension refuses to overwrite the managed file if it lacks the managed header. Moving a file between scopes (`contextMove`) keeps its switch. Rules in `~/.claude/rules` are switched off by moving them to `~/.claude/rules-disabled`; deleting asks for confirmation. `revealFile` opens Explorer with the file selected. Plugins are listed read-only, not managed. Skills: personal `~/.claude/skills`, project `.claude/skills`; disabled personal skills move to `~/.claude/skills-disabled` and disabled project skills to `%LOCALAPPDATA%\ClaudeForVisualStudio\skills-disabled\<hash>` (the repo stays clean); `.bak-<date>` folders are hidden from the list; replacing keeps a `.bak-<date>` copy; zip extraction guards against zip-slip and caps at 50 MB. The footer of the dialog shows how many changes wait for the next session, with the restart button; the chip under the composer shows `Context ~N` (start tokens).
**Models and LLM gateways.** The model list is never hard-coded in the extension: it is the `models` array the CLI returns for `initialize`, shown as is. The CLI adds a gateway's own models (from `GET /v1/models`, only IDs containing `claude` or `anthropic`) only with `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`, and only when `ANTHROPIC_BASE_URL` points away from api.anthropic.com and no `CLAUDE_CODE_USE_*` provider is set. The option *Discover models from the proxy* (on by default) sets that variable for every CLI process (`Cli/GatewaySettings.cs`); an existing value of the variable in the environment always wins, so 0 turns it off. `hello` returns `gateway: {host, discovery}`, null without a gateway. The CLI resolves a variable from the settings `env` blocks before the process environment (checked against CLI 2.1.332): managed (HKLM policy, `C:\Program Files\ClaudeCode\managed-settings.json`, HKCU policy), `.claude/settings.local.json`, `.claude/settings.json`, user `settings.json` (honours `CLAUDE_CONFIG_DIR`), then the environment; `GatewaySettings` follows that order. Server-managed settings from the claude.ai console cannot be read, so a gateway configured only there is not detected (its models still appear, just without the proxy heading). Only when a gateway is detected does the page split the list by value: the CLI aliases (`default`, `sonnet`, `opus[1m]`, ...) first, anything else under "From the proxy"; without a gateway, non-alias rows are IDs pinned in settings (`availableModels`) and stay in one list. `set_model` makes the CLI test the model with a real `POST /v1/messages` before switching; when that fails it answers with an error and keeps the old model, so the page restores the previous model and saves the new default only after success. When a gateway is in use, discovery is on and no such model arrives, a warning is added once to the first session. Tested against CLI 2.1.332 with a fake gateway; the default 3 s discovery timeout can be raised with `CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS`.
The system prompt is fixed on a conversation's first request, so changes apply to new sessions. "Restart session" uses `--resume` and then sends `/compact`. Worktree sessions share the solution's context (the host uses the solution root, not the session cwd).
Entry points: top bar button, chip under the composer, Tools menu command "Manage Context and Skills…" (`PackageIds.ManageContext`). Dev harness scenarios: `?ctx=1|empty|problems|nosolution|skills`.

**IDE tools: solution structure, type info and usage stats.**
`get_solution_structure` (`IdeTools/SolutionStructure.cs`) takes projects from the Roslyn workspace (grouped by `FilePath`, so a multi-target project is one entry) and the startup project and active configuration from DTE. NuGet packages come from `obj/project.assets.json`, not from a NuGet API dependency: it holds both the direct dependencies and the resolved versions, and works offline. Its `frameworks` use short names (`net8.0`) while `targets` use long ones (`.NETCoreApp,Version=v8.0`, `.NETFramework,Version=v4.8`), so `LongFrameworkName` converts before looking up versions; `autoReferenced` packages (SDK implicit) are skipped. Without that file (not restored, or `packages.config`) it falls back to `packages.config` and says versions are as declared. `get_type_info` (`IdeTools/TypeInfoFormatter.cs`) finds types with `SymbolFinder.FindDeclarationsAsync(project, name, ignoreCase, SymbolFilter.Type)`, which searches source and referenced assemblies (metadata); only public/protected types of other assemblies are accepted, otherwise short names get ambiguous. Ambiguous names list candidates and ask for the full name instead of guessing. Docs come from `GetDocumentationCommentXml`, which needs the package's XML file next to the DLL; without it only signatures are shown. Both tools are read-only and cost no confirmation. Tool usage (`IdeTools/ToolUsageStore.cs`) is recorded by `IdeToolDispatcher.CallAsync` for every call (calls, errors, time, result characters), saved with a 5 s debounce to `%LOCALAPPDATA%\ClaudeForVisualStudio\tool-usage.json` and flushed on dispose; a corrupt file starts a fresh count. Tokens are an estimate (characters / 4). Nothing leaves the machine.

## Verified facts

- Protocol and MCP wiring tested against Claude Code CLI 2.1.332 (Linux build, no credentials): `initialize`, `set_permission_mode`, `set_model`, `get_context_usage`, `get_usage`, `interrupt`, and the `visualstudio` SDK MCP server reporting `connected` with all 10 tools.
- Subagent traffic carries `parent_tool_use_id`; `system` messages `task_started` / `task_progress` / `task_notification` give per-agent status, tokens and duration.
- `result.modelUsage[model].contextWindow` gives the real context size; do not hard-code 200k.
- Status echoes from the CLI can arrive after a local mode change; `session.js` ignores them while a `set_permission_mode` is pending (`_modePending`).
- `Dte.MainWindow.HWnd` must be cast with `(IntPtr)`.
- The namespace `Workspace` collides with Roslyn's `Workspace` type; services live in `ClaudeForVisualStudio.Services`.

## Known limitations

- The C# project has not yet been compiled by CI on this repository layout; the first workflow run is the check.
- The diff viewer shows Claude's proposed edit; edits made with "always allow" are applied without a diff prompt.
- Roslyn tools cover C# and VB only; other languages fall back to Claude's own grep/read tools.
- `debug_evaluate` runs in the paused frame and can have side effects; it always asks for approval.
- Worktree sessions need git 2.5+ and are removed only when the user asks.

## Open items

- Tool usage, `get_solution_structure` and `get_type_info`, not yet verified on Windows (the web side and canned outputs were tested in `dev.html`; the C# was only syntax-checked, never compiled): that CI builds; the usage table counts calls and survives restarting VS; `get_solution_structure` on a solution with an SDK-style project, a multi-target project, a `packages.config` project and an unrestored one (no `project.assets.json`); that the active configuration and startup project match the toolbar; `get_type_info` on `ServiceBusProcessor`-like NuGet types (version equals the one in `project.assets.json`), on a framework type (`List<T>`, `Task`), on a source type and by `file`+`line`; that XML docs appear when the package ships its `.xml`; ambiguous short names (`Timer`) list candidates.

- Quick Actions and notifications, not yet verified on Windows (the web side was tested in `dev.html?qa=…`): that the MEF component loads (`MefComponent` asset) and the light bulb shows the Claude set on Roslyn squiggles and on a selection; the tooltip text extracted from Roslyn diagnostics; that the balloon shows as a notification on Windows 11, clicking it brings VS and the Claude window forward, and the tray icon disappears afterwards; that the caption dot clears when the tab is selected.

- Composition rendering, not yet verified on Windows: that the Visual Studio builds we support ship a WebView2 SDK with `WebView2CompositionControl` (check the Activity Log for the fallback warning); that typing, Enter, Tab, arrows and Ctrl+C/V reach the page (`ClaudeToolWindow.PreProcessMessage` now relies on `IsKeyboardFocusWithin` for this control); scrolling smoothness; and that an auto-hidden Solution Explorer now slides over the window.

- Context and skills panel, not yet verified against a real CLI on Windows: that `/compact` sent as a stream-json user message works after a resume; the `~/.claude/plugins/installed_plugins.json` schema used to list plugin skills; whether skills reload mid-session; that the temp context file reaches the model (check with `/context`). The C# was written without compiling; CI on `windows-latest` is the first check.

- Relax the "new branch for PR" rule: mandatory only when source equals target; optional checkbox when on a shared branch with local changes.
- Marketplace listing (icon, preview image and description already in the manifest).
- More UI languages: add `js/i18n/<lang>.js`, a script tag in `index.html` and `dev/dev.html`, and the mapping in `ClaudeToolWindowControl.UiLanguage()`.
