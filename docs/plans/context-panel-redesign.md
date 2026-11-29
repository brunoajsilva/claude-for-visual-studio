# Plan: redesign of the Context and Skills panel

Status: ready to implement. Written for a model or developer who has not seen the design discussion.
Read `CLAUDE.md` and `MEMORY.md` first; their conventions apply (English code, `CV.t` for UI text,
en + pt-PT keys, zero-build JS, `catch (Exception ex) when (!ex.IsCriticalFailure())`, one type per file).

Visual reference (current vs proposed, both tabs): https://claude.ai/artifact/JL3G9HtUGyAUPhYDxfvj9E
If you cannot open it, this document is complete on its own; the mockup is illustrative, this text is the spec.
Where the two disagree, this document wins (see "Deviations from the mockup").

## 1. Why

The Context tab has four sections of equal weight that mix two questions: *where does it apply*
("This solution", "Global") and *who manages it* ("Rules in ~/.claude/rules", "Loaded by the CLI").
"Global" and "Rules" are both global, and the managed global file even lives in the rules folder.
Other problems:

- The footer total ("extra context") leaves out the CLAUDE.md files the CLI loads, so it understates
  what a session really reads. The composer chip counts something else again.
- Every kind of row has a different control: ✕ to remove, switch + ⋯ for rules, an "Open" link for CLI
  files, a ↗ icon elsewhere. The green "Active" text repeats the switch.
- Section titles are file paths, there are two identical "Add files…" buttons, and the panel scrolls.
- Bug: a missing global file shows the chip "0 imports · 1 missing" (`fileRow` shows the import chip for
  a file that does not exist).

The Skills tab is mostly fine; it changes for consistency with the Context tab.

## 2. Target design

### 2.1 Dialog shell (both tabs)

- Title: "Context and skills" / "Contexto e skills" (today the title repeats the first tab name).
- Tabs show a count badge: Context = number of items in both groups; Skills = enabled personal + project skills.
- The "applies to the next session" banner at the top goes away. The footer becomes the status line:
  - no changes in this dialog: only **Close** on the right (Skills tab: a muted hint on the left,
    `skFootHint`);
  - after any change: an accent-tinted footer with "N change(s) · applies to the next session",
    **Restart session** (primary, same `restart()` as today) and **Close**.
  Count every successful mutating call (add, remove, toggle, move, install…) in `state.changes`.

### 2.2 Context tab

Top to bottom:

1. **Summary card**
   - "Read at the start of every session in this solution" and the big number `~15.6k tokens`
     (`totals.startTokens`).
   - A two-segment bar: All projects (`totals.globalTokens`, light accent) and This solution
     (`totals.solutionTokens`, accent), widths proportional; hide a 0-width segment.
   - Legend under the bar with both values.
   - If `totals.onDemandTokens > 0`, a muted line: "+ ~600 in rules that load only when they apply".
   - If there are problems (missing files, missing imports, heavy files), a warn line at the bottom of
     the card: "2 files not found · 1 heavy file", with a **Show** link that scrolls to the first problem
     row and briefly highlights it (add then remove a CSS class).
2. **Toolbar**: one primary button **Add files ▾**. Clicking it opens a menu (`openMenu`):
   "To this solution" and "To all projects (also in the terminal)". Each one runs today's `addFiles(scope)`.
   On the right, a small legend of the three labels: CLI · Rule · Added (coloured like the labels in rows).
3. **Group "All projects"**, subtitle "also in the terminal", right side `count · ~tokens` (enabled and
   existing items only).
4. **Group "This solution"**, subtitle = solution name (`app.workspace.name`), same right side.
   If there is no solution (`hasSolution: false`), show the group with an empty box saying so, and
   disable "To this solution" in the add menu.

Order inside each group: CLI items, then rules (global group only), then added files. Alphabetical inside
each kind. A missing item stays in its place (warn styling), it does not move to the end.

**One row layout for every item:**

```
[icon] name (mono)  [pill]                         ~tokens  [switch]  [⋯]
       Label · secondary text
```

- Icon: lock (grey) for CLI items, rule icon (purple) for rules, file icon (accent) for added files,
  warn icon for missing items.
- Label word, coloured: **CLI** (neutral grey), **Rule** (purple), **Added** (accent). Then ` · ` and:
  - CLI: role ("personal instructions · ~/.claude", "solution root", "personal, not in git",
    ".claude folder"), then imports if any: "1 import (1 missing)".
  - Rule: "always" or "only for *.cs" from `appliesTo` (join with ", ", truncate with ellipsis).
    Disabled: "off, not counted in the total".
  - Added: short folder (`shortDir`), then imports if any: "2 imports".
  - Missing: no label; "Not found in C:\Work\Shared".
- Pill "heavy" (warn colour) when `item.heavy`; tokens in warn colour too.
- Tokens: `~1.6k`, right-aligned, fixed width (52px). Disabled items: tokens greyed, not counted.
  Rules with `appliesTo`: tokens shown with a tooltip ("Loaded only when Claude reads a matching file;
  not counted in the total.").
- Switch: rules and added files. CLI items get an empty 28px placeholder so columns line up.
- Missing items: no tokens, no switch; two small buttons **Locate…** and **Remove** (today's behaviour).
- **⋯ menu** (the only place for secondary actions):
  - all existing items: "Open in editor" (`openFile`), "Show in folder" (`revealFile`, new);
  - items with imports: "See what is loaded (N imports)" opens a small sub-dialog listing every import
    path, missing ones flagged; each existing path opens on click;
  - added files: "Move to All projects" / "Move to This solution" (`contextMove`, new), then separator,
    "Remove from list" (danger colour, keeps today's undo toast);
  - rules: separator, "Delete…" (danger, today's confirm dialog).
- Remove the separate CLI rows of kind `import` (they become the imports list of their CLAUDE.md).

### 2.3 Skills tab

- **Toolbar**: a search field ("Search skills", filters personal, project and plugin skills by name and
  description, case-insensitive, client-side) and a primary **Install ▾** button with the menu
  "Personal (every project)" / "This project" (disabled without a solution). Each runs
  `installFlow(scope)`. The split install button in the footer goes away.
- A muted intro line under the toolbar: `skIntro`.
- Group headers like the Context tab: title, where it lives as subtitle, right side "2 of 3 active":
  - Personal: "in every project · ~/.claude/skills"
  - This project: "shared in git · .claude/skills"
  - From plugins: "read-only · managed with /plugin", right side the count.
- Rows: name shown as invocation, `/code-review` (mono); description on the second line (one line,
  ellipsis; full text in `title`). Disabled rows prefix the description with "Off · ".
- The `scripts` chip becomes "runs scripts" in warn colour, with the tooltip `skScriptsTip`.
- Plugins: one collapsed button per plugin (chevron, plugin icon, "design · frontend-design, ux-copy",
  "Show"/"Hide" on the right). Expanding shows today's read-only rows. Keep the expanded state in the
  dialog's `state` only. While a search is active, expand every plugin that has a match.
- No results: "No skill matches “x”." in an empty box.

### 2.4 Composer chip

`renderContextChip` shows `Context ~15.6k` (`totals.startTokens`) instead of "Context: 5 · ~3.8k tokens".
Hidden when `startTokens` is 0. Keep the hint and the click behaviour.

### 2.5 Narrow window (≤ 520px, rules at the end of `app.css`)

Toolbar and legend wrap; the label legend hides below 420px; secondary text ellipsises; tokens column and
switch never wrap.

## 3. Host contract (C#)

### 3.1 `contextList` reply (replaces today's shape; the only consumer is `context.js` + the composer chip)

```jsonc
{
  "hasSolution": true,
  "sharedFile": "C:\\Users\\me\\.claude\\rules\\claude-vs-shared.md",
  "groups": {
    "global":   { "items": [Item, ...], "count": 6, "tokens": 2250 },
    "solution": { "items": [Item, ...], "count": 6, "tokens": 13375 }
  },
  "totals": {
    "startTokens": 15625,     // enabled + existing items, excluding rules with appliesTo
    "globalTokens": 2250,
    "solutionTokens": 13375,
    "onDemandTokens": 600,    // enabled rules with appliesTo
    "missingFiles": 2,        // added items that do not exist
    "missingImports": 1,      // sum over all items
    "heavyFiles": 1
  }
}
```

`Item`:

```jsonc
{
  "path": "C:\\Work\\Shared\\team-rules.md",
  "name": "team-rules.md",           // rules: path relative to the rules folder, as today
  "dir": "C:\\Work\\Shared",
  "kind": "cli" | "rule" | "added",
  "role": "user" | "project" | "projectDir" | "local" | null,   // cli only
  "scope": "global" | "solution",
  "exists": true,
  "enabled": true,                   // cli: always true
  "tokens": 1600,                    // includes resolved imports; 0 when missing
  "heavy": false,                    // tokens > 5000
  "imports": [ { "path": "...", "exists": true } ],
  "appliesTo": ["**/*.cs"] | null    // rules only, from the `paths:` frontmatter
}
```

`count` = number of items in the group (all of them). Group `tokens` = enabled + existing, excluding
`appliesTo` rules. Group `count` shown in the header is `count`; tab badge = global.count + solution.count.

### 3.2 Changes in `Services/ContextService.cs`

- `List`: build the shape above. Reuse `Describe`; extend it to return the import list
  (`ImportResolver.Resolve` already gives `Imported` and `Missing`) and `heavy`.
- CLI items get `Describe` too (they have no tokens today). Drop the `import` kind rows.
  Add `role: "projectDir"` for `<root>\.claude\CLAUDE.md`.
- Rules: parse YAML frontmatter `paths:` (both `paths: ["a", "b"]` and the block list form
  `paths:\n  - a`). Put the patterns in `appliesTo`; no frontmatter or no `paths` → `null`.
  A tiny hand-written parser is enough; copy the frontmatter approach from `SkillService.ReadFrontmatter`.
- Added files can be switched off:
  - Solution files: `ContextStore` keeps, per solution, entries that are either a string (enabled,
    backward compatible) or `{ "path": "...", "enabled": false }`. Add `GetEntries(root)` returning
    `(path, enabled)` and `SetEntries(root, entries)`; keep `GetFiles` for callers that need only
    enabled paths, or replace it.
  - Global files: the managed shared file must contain only enabled entries (that is what the CLI reads).
    Keep disabled global paths in `context.json` under `"globalDisabled": [paths]`. Listing merges both.
  - `PrepareSessionAsync` skips disabled solution files.
- New `SetEnabled(scope, path, enabled, root)` for added files (rules keep `SetRuleEnabled`).
- New `Move(path, from, to, root)`: remove from one scope, add to the other, keep `enabled`.
  Global target rules (UNC refused, managed-file check) apply as in `Add`.
- `Remove` of a disabled global path removes it from `globalDisabled`.
- Totals as in 3.1.

### 3.3 `Bridge/HostBridge.cs`

New handlers (all `OffThread`, like the others), registered next to the existing `context*` ones:

- `contextSetEnabled` `{ scope, path, enabled }` → `ContextService.SetEnabled` → new list.
- `contextMove` `{ path, from, to }` → `ContextService.Move` → new list.
- `revealFile` `{ path }` → opens Explorer with the file selected
  (`Process.Start("explorer.exe", "/select,\"" + path + "\"")`). Not off-thread-sensitive; throw
  `FileNotFoundException` with an English message when the file is gone. Put the helper in
  `WorkspaceService` next to `OpenExternal`.

No new files are needed in the csproj unless you add a type; if you do, add its `<Compile Include>`
(classic csproj, CRLF line endings).

## 4. Web UI changes

- `web/js/context.js`: rewrite `renderContext`, `fileRow`, `ruleRow`, `cliRow` into one `itemRow(item)`
  plus `groupHeader`, `summaryCard`, `contextToolbar`; rewrite the skills toolbar, group headers, plugin
  collapse and search; replace `banner` with the footer status (`renderFoot`). Keep `call`, `changeContext`,
  `changeSkills`, `confirmDialog`, `showUndo`, `installDialog`, `openMenu` as they are.
  `changeContext` must now read `r.res.totals` with the new names when calling `app.setContextInfo`.
  Fix the "0 imports · 1 missing" bug by construction (missing items show no import text).
- `web/js/composer.js` `renderContextChip`: new text (2.4); `app.contextInfo` is the new `totals`.
- `web/css/app.css`: new classes with the `cx-` prefix (summary card, bar, legend, group header, label
  colours, pill, footer status, search field, plugin collapse). Colours only from the existing variables
  (`--accent`, `--accent-soft`, `--warn`, `--muted`, `--faint`, `--line-soft`, `--surface`, `--surface-2`);
  the rule purple may be `color-mix(in oklab, var(--accent) 45%, #b48cff)` or similar but must be defined
  once as `--cx-rule` at the top of the block. Remove CSS that no longer has users (`.cx-banner`,
  `.cx-heavy`, `.cx-state`, `.cx-split`, `.cx-caret`, `.cx-total`).
- `web/js/i18n/en.js` and `pt-PT.js`: see section 5. Remove keys that are no longer used and run
  `node tools/check-i18n.mjs`.

## 5. Strings

Exact wording, en / pt-PT (European Portuguese, tu-form). Plural helpers as functions.

| key | en | pt-PT |
|---|---|---|
| cxTitle | Context and skills | Contexto e skills |
| cxGroupGlobal | All projects | Todos os projetos |
| cxGroupGlobalHint | also in the terminal | também no terminal |
| cxGroupSolution | This solution | Esta solução |
| cxNoSolution | Open a solution to add files that apply only to it. | Abre uma solução para adicionares ficheiros só para ela. |
| cxKindCli / cxKindRule / cxKindAdded | CLI / Rule / Added | CLI / Regra / Adicionado |
| cxLabels | Labels: | Etiquetas: |
| cxRole.user | personal instructions · ~/.claude | instruções pessoais · ~/.claude |
| cxRole.project | solution root | raiz da solução |
| cxRole.projectDir | .claude folder | pasta .claude |
| cxRole.local | personal, not in git | pessoal, fora do git |
| cxRuleAlways | always | sempre |
| cxRuleWhen(globs) | only for ${globs} | só em ficheiros ${globs} |
| cxRuleOnDemandTip | Loaded only when Claude reads a matching file; not counted in the total. | Só é carregada quando o Claude lê um ficheiro correspondente; não conta para o total. |
| cxOffSub | off, not counted in the total | desligado, não conta para o total |
| cxRuleOffSub | off, not counted in the total | desligada, não conta para o total |
| cxImportsText(n, missing) | `${n} import(s)` + ` (${missing} missing)` | `${n} import(s)` + ` (${missing} em falta)` |
| cxNotFoundIn(dir) | Not found in ${dir} | Não encontrado em ${dir} |
| cxHeavyPill | heavy | pesado |
| cxSummary | Read at the start of every session in this solution | Lido no início de cada sessão desta solução |
| cxTokensUnit | tokens | tokens |
| cxLegendGlobal(t) / cxLegendSolution(t) | All projects ${t} / This solution ${t} | Todos os projetos ${t} / Esta solução ${t} |
| cxOnDemand(t) | + ${t} in rules that load only when they apply | + ${t} em regras que só carregam quando se aplicam |
| cxProblemsMissing(n) | 1 file not found / ${n} files not found | 1 ficheiro não encontrado / ${n} ficheiros não encontrados |
| cxProblemsImports(n) | 1 import missing / ${n} imports missing | 1 import em falta / ${n} imports em falta |
| cxProblemsHeavy(n) | 1 heavy file / ${n} heavy files | 1 ficheiro pesado / ${n} ficheiros pesados |
| cxShowProblems | Show | Ver |
| cxAddFiles | Add files | Adicionar ficheiros |
| cxAddToSolution | To this solution | A esta solução |
| cxAddToGlobal | To all projects (also in the terminal) | A todos os projetos (também no terminal) |
| cxOpenEditor | Open in editor | Abrir no editor |
| cxReveal | Show in folder | Mostrar na pasta |
| cxShowImports(n) | See what is loaded (${n} imports) | Ver o que é carregado (${n} imports) |
| cxImportsTitle(name) | Imports of ${name} | Imports de ${name} |
| cxMoveToGlobal / cxMoveToSolution | Move to All projects / Move to This solution | Mover para Todos os projetos / Mover para Esta solução |
| cxRemoveFromList | Remove from list | Remover da lista |
| cxPending(n) | 1 change · applies to the next session / ${n} changes · … | 1 alteração · aplica-se na próxima sessão / ${n} alterações · aplicam-se na próxima sessão |
| cxMeter(t) | Context ${t} | Contexto ${t} |
| skIntro | Claude uses a skill when a task calls for it; you can also call one by name, for example /code-review. | O Claude usa uma skill quando a tarefa pede; também a podes chamar pelo nome, por exemplo /code-review. |
| skSearch | Search skills | Procurar skills |
| skNoMatch(q) | No skill matches “${q}”. | Nenhuma skill corresponde a «${q}». |
| skInstall | Install | Instalar |
| skInstallPersonal | Personal (every project) | Pessoal (todos os projetos) |
| skInstallProject | This project | Este projeto |
| skActive(on, total) | ${on} of ${total} active | ${on} de ${total} ativa / ativas (plural by total) |
| skPersonalWhere | in every project · ~/.claude/skills | em todos os projetos · ~/.claude/skills |
| skProjectWhere | shared in git · .claude/skills | partilhadas no git · .claude/skills |
| skPluginsWhere | read-only · managed with /plugin | só leitura · geridas com /plugin |
| skRunsScripts | runs scripts | executa scripts |
| skScriptsTip | Includes scripts Claude may run. Commands still ask for your approval. | Inclui scripts que o Claude pode correr. Os comandos continuam a pedir a tua aprovação. |
| skOffPrefix | Off | Desligada |
| skShow / skHide | Show / Hide | Mostrar / Esconder |
| skFootHint | New or switched-off skills apply to the next session. | Skills novas ou desligadas aplicam-se na próxima sessão. |

Check before writing `skScriptsTip`: if commands run by skills can be pre-approved (e.g. `allowed-tools`
in SKILL.md frontmatter), say "usually ask" instead of "still ask". Verify in the Claude Code docs.

## 6. Dev harness, screenshots, docs

- `web/dev/context-mock.js`: produce the 3.1 shape. Data to use (matches the mockup):
  - global: CLI `~/.claude/CLAUDE.md` 3300 bytes; added `personal-style.md` 1800; rules `testing.md`
    2400 with `appliesTo: ["**/*.cs"]`, `csharp-style.md` 1500, `legacy-api.md` 5200 disabled; missing
    added `D:\Docs\gone.md` (only in `?ctx=problems`).
  - solution: CLI `CLAUDE.md` 5400 with 1 import (1 missing in `problems`), `CLAUDE.local.md` 600; added
    `team-rules.md` 6200 with 2 imports, `review.md` 3100; in `problems` also `architecture-notes.md`
    38000 (heavy) and missing `old-conventions.md`.
  - implement `contextSetEnabled`, `contextMove`, `revealFile` (log to console, reply true).
  - keep the scenarios `?ctx=1|empty|problems|skills`; `empty` → `hasSolution: true`, no added files,
    no rules; add `?ctx=nosolution`.
- `tools/docs-screenshots.py`: update the `context` block selectors (the install button is now
  `.cx-install` in the skills toolbar; give it that class). Keep it failing on page errors and on
  "undefined" in the page text. Regenerate `docs/context-panel.png`.
- `MEMORY.md`: update the Context panel paragraph (two groups by scope, kinds as labels, start vs
  on-demand tokens, switchable added files and where their state lives, `contextMove`, `revealFile`).
- README feature line: unchanged unless wording no longer fits.

## 7. Phases and acceptance checks

Do them in order; each phase ends green before the next starts. Do not commit unless asked.

**Phase 1: host contract + mock** (C#, `context-mock.js`)
- `contextList` returns 3.1; new handlers exist; `ContextStore` reads the old `context.json` format.
- Mock returns the same shape for every scenario.
- Accept: C# self-check (section 8) passes, including: old-format store loads; disabled solution file is
  not in `PrepareSessionAsync` output; disabling a global file removes its line from the shared file and
  enabling restores it; `Move` keeps `enabled`; `appliesTo` parsed for both YAML list forms; totals add up
  (`startTokens == globalTokens + solutionTokens`).

**Phase 2: Context tab UI** (`context.js`, `app.css`, i18n, `composer.js`)
- Accept in `dev/dev.html` (`?ctx=1`, `?ctx=problems`, `?ctx=empty`, `?ctx=nosolution`; `lang=en` and
  `pt-PT`; `theme=light` and dark; widths 560 and 340):
  - two groups, summary numbers match the mock data, bar proportions right;
  - add menu → item appears in the right group, footer shows "1 change", chip updates;
  - switch on an added file and on a rule changes greying and totals;
  - ⋯ → Move, Remove (+ undo), Show in folder, See what is loaded all work; rule Delete asks first;
  - Show (problems) scrolls to and highlights the first problem row;
  - no "0 imports" text on missing items; no console errors.

**Phase 3: Skills tab UI**
- Accept: search filters across groups and expands matching plugins; Install menu opens today's flow for
  both scopes (project disabled without a solution); "x of y active" correct after toggles; "runs scripts"
  tooltip present; plugin collapse works; empty search result text shown.

**Phase 4: verification and docs**
- `node --check` on every changed `.js`; `node tools/check-i18n.mjs`; `python tools/docs-screenshots.py`
  with no errors; look at the screenshots yourself; update `MEMORY.md`.
- Report what could not be verified (see section 9).

## 8. Checking the C# without Windows

The project only builds on Windows (CI: `windows-latest`). Without Windows, compile and exercise the
service files on .NET 8:

1. Install the SDK (`apt-get install -y dotnet-sdk-8.0`). NuGet may be blocked; Newtonsoft is available as
   `libnewtonsoft-json5.0-cil` (`/usr/lib/cli/Newtonsoft.Json-5.0/Newtonsoft.Json.dll`); reference it with
   `<Reference><HintPath>`.
2. A scratch `net8.0` console project (`EnableDefaultCompileItems=false`) that compiles
   `Services/ContextService.cs, ContextStore.cs, ImportResolver.cs, PathUtilities.cs, SkillService.cs`,
   `Cli/CliVersion.cs, Cli/CliLocator.cs`, `Infrastructure/ProcessRunner.cs, JobObject.cs,
   ExceptionExtensions.cs`, plus a stub `System.Windows.Forms.OpenFileDialog`/`DialogResult`.
   `HostBridge.cs` cannot be compiled this way: review its diff by hand.
3. The code assumes `\` as separator. To run behaviour tests on Linux, compile *copies* of the service
   files in which `'\\'` and `"\\"` literals are replaced by `'/'` and `"/"`. Set `HOME` and
   `LOCALAPPDATA` to a temp folder.
4. Write the checks listed in Phase 1 as a `Main` with PASS/FAIL lines. Also keep the existing ones
   (imports, cycles, managed-file refusal, zip-slip) passing.
5. Check you did not use APIs missing from .NET Framework 4.8 (`Path.GetRelativePath`, `Path.Join`,
   `string.Contains(char)`, `File.Move(a, b, overwrite)`, `Enum.Parse<T>`, ranges/indices).

## 9. Open points to report, not to solve

- Whether skills switched on or off reload mid-session (decides if `skFootHint` is right).
- Whether the CLI loads `~/.claude/rules/*.md` with `paths:` only on demand in `-p` mode as it does
  interactively (decides `onDemandTokens`).
- `~/.claude/plugins/installed_plugins.json` schema (still a best guess).

## 10. Deviations from the mockup

- The mockup counts the path-scoped rule `testing.md` in the "All projects" total. This spec does not:
  such rules go to `onDemandTokens`.
- The mockup shows missing items at the end of a group; here they keep their place.
- The mockup's tooltip example names `scripts/apply.ps1`; the real tooltip has no file name.
