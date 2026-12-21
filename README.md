<img src="docs/logo.svg" width="96" alt="" align="left">

# Claude Code for Visual Studio

<br clear="left">

An unofficial Visual Studio 2022 / 2026 extension that brings [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) into the IDE, in the spirit of the official VS Code extension.

It runs the Claude Code CLI already installed on your machine and gives it a native-looking tool window: chat, diffs in the Visual Studio diff viewer, approvals for every action, and a dedicated view for several agents working in parallel. Claude can also use Visual Studio itself (Roslyn navigation, builds, tests, debugger state) through an in-process MCP server.

![Parallel agents in the chat](docs/agents-in-chat.png)

## Features

- **Chat tool window** that follows the Visual Studio theme (Dark, Light, Blue), with Markdown, syntax highlighting and streaming output.
- **Approvals**: every edit and command can be allowed once, allowed for the session or denied with a note. Permission modes: ask, accept edits, plan, and (opt-in) don't ask.
- **Diffs in Visual Studio**: proposed edits open in the native diff viewer; the editor reloads files as soon as Claude changes them.
- **Parallel agents**: each subagent gets its own colour and lane with a live timeline of tool calls, tokens and duration. The Agents panel shows them side by side and a drawer shows each agent's full transcript.
- **Overview** (`Ctrl+Shift+O`): every session in one view. See [Overview](#overview).
- **Fewer tokens**: Visual Studio answers what it already knows, so Claude reads and writes less. See [Spending fewer tokens](#spending-fewer-tokens).
- **Visual Studio tools for Claude**: Claude can ask Visual Studio itself: the compiler, the Roslyn code model, the build, the tests and the debugger. See [Visual Studio tools for Claude](#visual-studio-tools-for-claude).
- **Build and test loop**: after Claude edits code, the extension can build and run tests, and send failures back to Claude automatically (up to two attempts).
- **Quick Actions (`Ctrl+.`)**: on an error or warning squiggle, *Fix with Claude* and *Explain with Claude*; on a selection, *Explain*, *Write tests* and *Ask Claude about this*. Works in any language that shows squiggles.
- **Notifications**: when Claude finishes a long task, asks for approval or has a question while you are elsewhere, the taskbar button flashes, Windows shows a notification and a hidden Claude tab gets a dot (●). Click the notification to go back.
- **Debugger integration**: when the debugger stops on an exception, one click sends the exception, stack and locals to Claude.
- **Commit and pull request**: Claude drafts the commit message and PR description; you pick the target branch. Works with GitHub (`gh`) and Azure DevOps (`az repos`).
- **Context and skills panel**: share `CLAUDE.md` and workflow files across solutions, add or remove them from the UI, switch `~/.claude/rules` on and off, and install, disable or remove skills (folder, `SKILL.md` or `.zip`).
- **Context and usage meters** (with local statistics of the Visual Studio tools Claude uses), session history and resume, `@` file mentions, slash commands, isolated git worktree sessions.
- **UI languages**: English and Portuguese (Portugal), following the Visual Studio UI language.

| Agents panel | Build loop | Commit and pull request |
|---|---|---|
| ![Agents panel](docs/agents-panel.png) | ![Build loop](docs/build-loop.png) | ![Commit and PR](docs/commit-pr.png) |

## Overview

A view next to the conversation and the Agents panel that answers "what needs me, and what is about to cost me?":

- **Plan limits** (5 hours and 7 days, with where they end up at the current pace) with a Claude subscription; with an API key or a proxy, **cost** per day and month against a budget you set. Costs are the CLI's estimate and are marked `≈` through a proxy.
- **Needs you**: permission requests, questions, plans and failed builds from every session, answerable in place.
- **Sessions**: prompt cache countdown (5 minutes or 1 hour), context with the auto-compact point, cost, lines changed, and a warning when two sessions edit the same file.
- **Timeline** of sessions and agents, and what is **coming up** (scheduled wake-ups, cache expiry, limit resets).

Open it from the **Conversation | Agents | Overview** switcher at the top of the window (a dot appears when something needs you), from the plan meter (or gauge) beside the context meter in the message box, from the usage popover, or with `Ctrl+Shift+O`. The Visual Studio status bar shows a short summary while something runs or waits for you. **Keep warm** (off by default, per session) re-reads the prompt cache shortly before it expires without adding to the conversation, at most three times without a new message; each renewal is a billed cache read.

![Overview](docs/overview.png)

## Spending fewer tokens

- **Outline first.** `get_outline` and the line ranges returned by `find_symbol` and `go_to_definition` let Claude read 30 lines of a 600-line file instead of all of it.
- **Refactor in Visual Studio.** `rename_symbol` and `apply_code_fix` make the change with Roslyn; Claude does not write the edits. They ask first, showing what Visual Studio would change. Claude Code's `/rewind` does not undo them: use `Ctrl+Z` or git.
- **Never read.** Claude never reads build output (`bin`, `obj`), generated code (`*.Designer.cs`, `*.g.cs`), minified bundles or packages, and searches skip them. The list, with your own patterns, is in the Context panel (**Never read** tab), per solution. It saves tokens; it is not a security boundary.
- **Cold cache warning.** When a session's prompt cache has expired and its context is large (50k tokens by default, in **Tools > Options**), sending asks first and offers to compact: otherwise the whole context is read again at the full rate.
- The usage popover shows what Visual Studio saved in the session (estimated tokens, outlines, refactorings, blocked reads).

## Visual Studio tools for Claude

Claude Code on its own sees your code as text: it reads files, searches with grep and runs commands in a shell. Inside Visual Studio it can do better, because the IDE already knows the code: the compiler, the Roslyn code model of the whole solution, the build with your active configuration, the tests and the debugger. The extension gives Claude these as tools, so it can answer with the same precision as *Go To Definition* or *Find All References*, check that its edits compile before telling you it is done, and look at a paused program instead of guessing.

| Tool | What it does | Why it beats text search or the shell | Asks first |
|---|---|---|---|
| `get_diagnostics` | Errors and warnings. With a file, compiles that file right now; without one, returns the Error List. | Claude checks that an edit compiles in seconds, without a full build. | No |
| `get_solution_structure` | Projects with language, output type, target frameworks, project references and NuGet packages (with the resolved versions), plus the startup project and active configuration. | Claude reads the real build graph instead of guessing from `.csproj` files; it knows which framework and package versions an API must work with. | No |
| `get_type_info` | Describes a type as the solution references it: assembly and version, base type, interfaces, members with signatures and one-line docs. Works for NuGet and framework types; with `member`, the full docs of those members. | Claude checks an API against the version really in use instead of recalling it from memory, so fewer invented or outdated calls. | No |
| `find_symbol` | Finds types and members by name, including partial names and camel-case abbreviations (`OrdSvc`). | Only declarations: no hits in comments, strings or unrelated names. | No |
| `get_outline` | The skeleton of a C# or VB file or type: members with signatures, one-line docs and line ranges, without bodies. | Claude reads only the lines it needs instead of the whole file. | No |
| `go_to_definition` | Opens the declaration of a symbol, with its code. | Resolves overloads, extension methods and partial classes; for library types, names the assembly and shows the XML docs. | No |
| `find_references` | Every reference to a symbol across the solution, grouped by file. | Exact: a method called `Save` is not confused with every other `Save`. | No |
| `find_callers` | The members that call a method, property or constructor. | Follows calls made through interfaces and overrides, which text search misses. | No |
| `find_implementations` | Implementations of an interface, overrides of a virtual member, derived classes. | Shows what really runs behind an abstraction before Claude changes it. | No |
| `rename_symbol` | Renames a type, member, parameter or local across the solution with Visual Studio's refactoring, and saves the files. | One call instead of an edit per reference; Claude writes none of the changes. | Yes, with a preview of the files |
| `apply_code_fix` | Lists or applies a fix Visual Studio offers for a compiler error on a line (add a using, implement an interface…). | The IDE's own fix, applied and saved, instead of code Claude writes. | Yes, with a preview |
| `build` | Builds the solution or one project inside Visual Studio and returns the errors. | Same configuration, platform and tooling as your own build, not a shell `dotnet build` that may differ. | No |
| `run_tests` | Runs tests (all, one project or a filter) and returns counts plus the message and stack trace of each failure. | A short, structured result instead of pages of console output. | Yes |
| `get_debug_state` | When the debugger is paused: the exception, the call stack and the local variables. | Claude sees the real state of the program at the failure, not only the code. | No |
| `debug_evaluate` | Evaluates an expression in the paused frame, like the Watch window. | Confirms a hypothesis ("is `order.Lines` empty here?") instead of assuming. | Yes |

**Usage statistics.** The extension counts, locally, how often Claude uses each tool, how many calls failed and roughly how many tokens the results returned (characters divided by four). They are in the usage popover under the context meter, with a reset link. The numbers stay in `%LOCALAPPDATA%\ClaudeForVisualStudio\tool-usage.json` and are never sent anywhere.

**How it works.** The tools are an MCP server inside the extension, with no extra process or port: the CLI sends the calls to the Claude window, and Visual Studio runs them. Read-only tools (and `build`) run without a prompt; `run_tests` and `debug_evaluate` can run your code, so they ask first like any other action. Roslyn tools cover C# and Visual Basic; for other languages Claude uses its own file and search tools.

![Claude using find_references](docs/vs-tools.png)

The tools work together with the rest of the extension: after Claude edits code, the [build and test loop](#features) uses `build` and `run_tests` to verify the change, and *Explain Exception with Claude* hands the `get_debug_state` snapshot to Claude when the debugger stops.

## Requirements

- Windows with Visual Studio 2022 (17.x) or Visual Studio 2026 (18.x), x64 or Arm64.
- [Claude Code CLI](https://docs.claude.com/en/docs/claude-code/setup) installed and signed in (`claude` on `PATH`, or set the path in the options).
- WebView2 Runtime (included in current Windows versions).
- Optional: `gh` for GitHub pull requests, `az` with the `azure-devops` extension for Azure DevOps pull requests.

## Install

1. Download `ClaudeForVisualStudio.vsix` from the [latest release](../../releases/latest).
2. Close Visual Studio and run the `.vsix` file. The VSIX installer lists the Visual Studio instances it can install into.
3. Open Visual Studio and go to **View > Other Windows > Claude Code** (or **Tools > Claude Code**, or `Ctrl+Alt+K`).

### Updates

The extension registers its own update feed (published to GitHub Pages on every release), so after the first install Visual Studio offers new versions like any Marketplace extension: under **Extensions > Manage Extensions > Updates**, or automatically if automatic updates are on. The feed also appears as a gallery named *Claude Code for Visual Studio* in **Tools > Options > Environment > Extensions**.

The Claude window also checks the feed when it opens (and every few hours) and shows a banner when a newer version is out: **Update** opens Manage Extensions, where Visual Studio downloads and schedules it, and **Restart Visual Studio** installs it. **Skip this version** hides that version for good; **Tools > Options > Claude Code > Check for updates** turns the check off.

Settings live in **Tools > Options > Claude Code > General**: CLI path, extra CLI arguments, listing the models of an LLM gateway (proxy), the update check, initial permission mode, whether "Don't ask" mode is allowed, worktree folder, WebView developer tools, Windows notifications, Claude in Quick Actions and whether the page is drawn inside the Visual Studio layout (on by default, so auto-hidden panels and menus show over the Claude window instead of behind it).

## Commands

| Command | Where | Shortcut |
|---|---|---|
| Claude Code (open window) | View > Other Windows, Tools > Claude Code | `Ctrl+Alt+K` |
| Ask Claude (about the selection) | Editor context menu | `Ctrl+Shift+Alt+K` |
| Fix / Explain with Claude, Explain, Write tests | Editor light bulb | `Ctrl+.` |
| New Session / New Session in Isolated Worktree | Tools > Claude Code | |
| Agents Panel, Resume Previous Session… | Tools > Claude Code | |
| Fix Build Errors with Claude | Tools > Claude Code | |
| Explain Exception with Claude | Debug menu (while paused) | |
| Commit and Pull Request… | Tools > Claude Code | |

## Building from source

Open `ClaudeForVisualStudio.sln` in Visual Studio 2022 or later with the **Visual Studio extension development** workload, then press F5 to start the experimental instance. From the command line:

```powershell
msbuild ClaudeForVisualStudio.sln /restore /p:Configuration=Release
```

The installer is written to `src/ClaudeForVisualStudio/bin/Release/ClaudeForVisualStudio.vsix`.

### Working on the web UI without Visual Studio

The UI is plain HTML, CSS and JavaScript under `src/ClaudeForVisualStudio/web`. Open `web/dev/dev.html` in any browser: a mock host simulates Visual Studio and a scripted Claude session, including parallel agents, permission requests, the build loop, the debugger and the commit dialog. Query parameters: `lang=en|pt-PT`, `theme=dark|light`, `speed=2`, `exc=1`, `plan=1`, `overview=1`, `gateway=1`, `nocache=1`, `update=1`.

```bash
node tools/check-i18n.mjs          # both languages define the same keys
python tools/docs-screenshots.py   # regenerates docs/*.png and smoke-tests both languages (needs Playwright)
```

## Releases

Every push to `main` builds the VSIX on GitHub Actions, publishes a GitHub release with the installer attached and updates the gallery feed at `https://brunoajsilva.github.io/claude-for-visual-studio/feed.xml` (generated by `tools/make-gallery-feed.mjs`). GitHub Pages must use **GitHub Actions** as its source (Settings > Pages). The version is `Major.Minor` from `source.extension.vsixmanifest` plus the workflow run number. Pull requests build the VSIX and keep it as a workflow artifact.

## Disclaimer

This is a community project, not affiliated with or endorsed by Anthropic. It uses your own Claude Code installation and account.

## License

[MIT](LICENSE) — free and open source.
