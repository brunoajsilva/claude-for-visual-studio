# MEMORY.md

Project memory: decisions, the reasons behind them, verified facts and open items. Update it when a decision changes. `CLAUDE.md` says how to work here; this file says why.

## Decisions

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

- Relax the "new branch for PR" rule: mandatory only when source equals target; optional checkbox when on a shared branch with local changes.
- Marketplace listing (icon, preview image and description already in the manifest).
- More UI languages: add `js/i18n/<lang>.js`, a script tag in `index.html` and `dev/dev.html`, and the mapping in `ClaudeToolWindowControl.UiLanguage()`.
