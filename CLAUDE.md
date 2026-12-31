# CLAUDE.md

Guidance for Claude Code (and humans) working in this repository. Read `MEMORY.md` too: it records why things are the way they are.

## What this is

A Visual Studio 2022/2026 extension (VSIX) that hosts the Claude Code CLI in a tool window. Two halves talk over a WebView2 message bridge:

- **C# host** (`src/ClaudeForVisualStudio`, .NET Framework 4.8, classic VSIX csproj): starts the `claude` process, relays stdin/stdout, and exposes Visual Studio services (editor, diff viewer, Roslyn, build, tests, debugger, git) as bridge requests.
- **Web UI** (`src/ClaudeForVisualStudio/web`): plain HTML/CSS/JS, no bundler, no framework. It owns the Claude Code protocol (stream-json + control requests), the session state and all rendering.

```
ClaudeForVisualStudio.sln
src/ClaudeForVisualStudio/
  ClaudeForVisualStudioPackage.cs   AsyncPackage: registration, tool window, commands
  Bridge/HostBridge.cs              request/event dispatch between WebView2 and the host
  Cli/                              CLI discovery and the claude child process
  Commands/                         menu commands (.vsct ids live in PackageIds.cs)
  Editor/                           editor context, diff viewer, theme colours
  IdeTools/                         VS tools exposed to Claude over MCP (Roslyn, build, tests, debugger)
  Infrastructure/                   Win32 interop, job object, process runner
  Options/                          Tools > Options page
  Services/                         git, workspace, session history, settings, paths
  QuickActions/                     light bulb (Ctrl+.) entries: MEF ISuggestedActionsSource
  ToolWindow/                       ToolWindowPane + WebView2 control
  web/
    index.html                      entry page loaded from https://claude-vs.local/
    css/app.css                     single stylesheet, themed from --vs-* variables
    js/                             one module per concern, all attached to the global CV object
    js/i18n.js, js/i18n/*.js        localisation (en is the fallback)
    dev/dev.html, dev/mock-host.js  browser harness with a simulated host and CLI
    vendor/                         marked, DOMPurify, highlight.js (committed, minified)
tools/                              check-i18n.mjs, docs-screenshots.py
docs/                               README screenshots (generated)
.github/workflows/                  build on PRs, release on push to main
```

### Web UI modules (load order matters, see `index.html`)

`i18n.js` → `i18n/en.js` → `i18n/pt-PT.js` → `util.js` (DOM helpers, formatting) → `bridge.js` (host requests/events) → `diff.js` → `markdown.js` → `ide-tools.js` (in-process MCP server "visualstudio") → `session.js` (one CLI process: protocol, messages, agents, permissions) → `agents.js` (lanes, Agents panel, drawer) → `render.js` (chat transcript) → `composer.js` (input, mentions, slash commands, meters) → `devloop.js` (build/test verification) → `git.js` (commit and PR dialog) → `context.js` (context and skills panel) → `overview.js` (Overview view, cache warnings, keep warm) → `app.js` (tabs, wiring, startup).

## Conventions

- **English everywhere**: identifiers, comments, commit messages, docs. User-visible UI text goes through `CV.t` only.
- **Localisation**: every new string gets a key in `js/i18n/en.js` **and** `js/i18n/pt-PT.js` (European Portuguese: "ficheiro", "ecrã", "utilizador", tu-form). Run `node tools/check-i18n.mjs`. Strings shown by the C# side (menus, options, errors returned to the UI) are English.
- **C#**: follow `.editorconfig`. `async`/`await` with `JoinableTaskFactory`; switch to the main thread only for DTE/VS services (`ThreadHelper.ThrowIfNotOnUIThread` in those methods). No `.Result`/`.Wait()`. Private fields `_camelCase`. One type per file, namespace matches folder.
- **Never crash Visual Studio**: code that runs from timers, DTE/WebView events, background threads or cancellation callbacks catches every non-critical exception (`catch (Exception ex) when (!ex.IsCritical())`, from `Infrastructure/ExceptionExtensions.cs`). An exception escaping there takes the whole IDE down. Request handlers may throw: the bridge turns the exception into an error reply.
- **Bridge contract**: a new host capability is a handler registered in `HostBridge` plus a call through `CV.host.request(type, payload)`. Payloads are camelCase JSON. Use `sid` (not `id`) for session ids; `id` is the request id.
- **JavaScript**: no build step and no modules; each file is an IIFE that adds to `window.CV`. Keep it ES2020 that WebView2 runs as-is. DOM via `CV.util.el(...)`; never assign untrusted HTML without DOMPurify.
- **CSS**: colours derive from `--vs-*` variables injected by `ThemeService`; never hard-code theme colours. Responsive rules for the narrow tool window stay at the end of `app.css`.
- **No Visual Studio version lock-in**: target `[17.0,19.0)`; avoid APIs newer than 17.0 unless guarded.

## How to verify changes

- Web UI: open `web/dev/dev.html` (try `?lang=pt-PT`, `?theme=light`, `?exc=1`, `?plan=1`, `?gateway=1|empty`, `?overview=1`, `?nocache=1`, `?update=1`, `?qa=fix|explainError|explain|tests`, `?git=github|other|clean|pushfail`). `python tools/docs-screenshots.py` drives every scenario in both languages and fails on page errors.
- Syntax: `node --check` on every changed `.js` file (CI does this).
- C#: build in Visual Studio or `msbuild ClaudeForVisualStudio.sln /restore /p:Configuration=Release` on Windows. It cannot be built on macOS/Linux; CI builds it on `windows-latest`.
- Protocol changes: test against a real `claude` CLI. The message shapes are not documented in full; check what the CLI actually sends.

## Releases

Pushing to `main` runs `.github/workflows/build-and-release.yml`: syntax and i18n checks, VSIX build with version `Major.Minor.<run number>`, a GitHub release `v<version>` with `ClaudeForVisualStudio.vsix`, and the update feed on GitHub Pages (`Gallery.pkgdef` points installed copies at it). Bump `Major.Minor` in `source.extension.vsixmanifest` for notable releases.

## Do not

- Do not commit `bin/`, `obj/`, `.vs/`, `*.vsix` or `.claude/settings.local.json`.
- Do not edit files in `web/vendor/` by hand; replace them with a newer minified release.
- Do not add a JS framework or bundler without discussing it first: the zero-build UI is deliberate (see `MEMORY.md`).
