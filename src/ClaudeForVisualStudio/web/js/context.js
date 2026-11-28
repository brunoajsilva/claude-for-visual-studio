// Context and skills panel: extra instruction files for this solution or for every project, the rules in
// ~/.claude/rules, and skills. Files and skills are listed, added and removed by the host (Services/ContextService.cs,
// Services/SkillService.cs); this module is only the dialog.
(function () {
  const { el, icon, clear } = CV.util;

  const HEAVY_TOKENS = 10000; // above this the panel warns that the extra context is costly

  const formatTokens = (n) => {
    const text = n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
    return text.replace('.', CV.lang === 'pt-PT' ? ',' : '.');
  };
  const approx = (n) => '~' + formatTokens(n);
  const shortDir = (dir) => {
    if (!dir) return '';
    const d = dir.replace(/[\\/]+$/, '') + '\\';
    return d.length > 38 ? '…' + d.slice(-37) : d;
  };
  const today = () => {
    const d = new Date();
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  };

  CV.contextDialog = function (app, startTab) {
    if (document.querySelector('.cxdlg')) return;
    const t = CV.t;
    const state = { tab: startTab === 'skills' ? 'skills' : 'context', ctx: null, skl: null };

    const overlay = el('div.overlay', { onclick: (e) => { if (e.target === overlay) close(); } });
    const panel = el('div.cxdlg', { role: 'dialog', 'aria-label': t.cxTitle, tabindex: '-1' });
    const tabButtons = {};
    const tabs = el('div.cx-tabs', { role: 'tablist' });
    for (const [id, label] of [['context', t.cxTabContext], ['skills', t.cxTabSkills]]) {
      tabButtons[id] = el('button.cx-tab', { role: 'tab', onclick: () => setTab(id) }, label);
      tabs.append(tabButtons[id]);
    }
    const restartBtn = el('button.btn.btn-small.btn-primary', { onclick: () => restart() }, t.cxRestart);
    const banner = el('div.cx-banner', { role: 'status', hidden: true }, icon('history'), el('span', t.cxNextSession), restartBtn);
    const errorBox = el('div.notice.notice-error.cx-error', { role: 'alert', hidden: true });
    const body = el('div.cx-body');
    const foot = el('footer.cx-foot');
    const toast = el('div.cx-toast', { role: 'status', hidden: true });
    panel.append(
      el('header.history-head', el('h2', t.cxTitle), el('button.icon-btn', { title: t.close, 'aria-label': t.close, onclick: () => close() }, icon('close'))),
      tabs, banner, errorBox, body, foot, toast);
    overlay.append(panel);
    document.body.append(overlay);
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    panel.focus();

    let toastTimer = null;
    function close() { clearTimeout(toastTimer); overlay.remove(); }

    // ---------- Host calls ----------
    function clearError() { errorBox.hidden = true; clear(errorBox); }
    function fail(e) {
      clear(errorBox);
      errorBox.append(icon('warn'), el('span', t.cxError((e && e.message) || String(e))));
      errorBox.hidden = false;
    }
    async function call(type, payload, timeoutMs = 120000) {
      clearError();
      try {
        return { ok: true, res: await CV.host.request(type, payload || {}, timeoutMs) };
      } catch (e) {
        fail(e);
        return { ok: false };
      }
    }
    function markChanged() { banner.hidden = false; }
    async function changeContext(type, payload) {
      const r = await call(type, payload);
      if (!r.ok) return false;
      state.ctx = r.res;
      app.setContextInfo(r.res.totals);
      markChanged();
      render();
      return true;
    }
    async function changeSkills(type, payload) {
      const r = await call(type, payload);
      if (!r.ok) return false;
      state.skl = r.res;
      markChanged();
      render();
      return true;
    }
    async function loadContext() {
      const r = await call('contextList');
      if (r.ok) { state.ctx = r.res; app.setContextInfo(r.res.totals); }
      render();
    }
    async function loadSkills() {
      const r = await call('skillsList');
      if (r.ok) state.skl = r.res;
      render();
    }
    function openFile(path) { CV.host.request('openFile', { path }).catch(fail); }

    async function restart() {
      restartBtn.disabled = true;
      close();
      await app.restartCurrentSession();
    }

    function setTab(tab) {
      state.tab = tab;
      clearError();
      if (tab === 'skills' && !state.skl) loadSkills(); else render();
    }

    // ---------- Small building blocks ----------
    const iconBtn = (name, title, onclick) => el('button.icon-btn', { title, 'aria-label': title, onclick }, icon(name));

    function openMenu(anchor, entries) {
      const c = app.composer;
      c.showMenu(anchor, entries);
      const m = c._menu;
      if (m && m.getBoundingClientRect().top < 8) { // not enough room above the anchor: open below it
        const r = anchor.getBoundingClientRect();
        m.style.bottom = '';
        m.style.top = r.bottom + 6 + 'px';
      }
    }

    function section(title, hint, ...children) {
      return el('section.cx-sec', el('h3', title), hint ? el('p.cx-hint', hint) : null, ...children);
    }

    function emptyBox(text, button) {
      return el('div.cx-empty', el('p', text), button || null);
    }

    function confirmDialog({ title, text, warn, note, confirm, danger }) {
      return new Promise((resolve) => {
        const ov = el('div.overlay.cx-sub', { onmousedown: (e) => { if (e.target === ov) done(false); } });
        const done = (value) => { ov.remove(); resolve(value); };
        const cancel = el('button.btn', { onclick: () => done(false) }, t.cancel);
        const ok = el('button.btn' + (danger ? '.btn-danger' : '.btn-primary'), { onclick: () => done(true) }, confirm);
        ov.append(el('div.cxdlg.cx-small', { role: 'alertdialog', 'aria-label': title },
          el('header.history-head', el('h2', title)),
          el('div.cx-sub-body', el('p.cx-big', text), warn ? el('p.cx-hint', warn) : null, note ? el('p.cx-hint.mono', note) : null),
          el('footer.cx-foot', el('span.spacer'), cancel, ok)));
        ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } });
        document.body.append(ov);
        cancel.focus();
      });
    }

    function showUndo(text, undo) {
      clearTimeout(toastTimer);
      clear(toast);
      toast.append(el('span', text), el('span.cx-dot', '·'), el('button.cx-link', { onclick: () => { toast.hidden = true; undo(); } }, t.cxUndo));
      toast.hidden = false;
      toastTimer = setTimeout(() => { toast.hidden = true; }, 7000);
    }

    // ---------- Context tab ----------
    async function addFiles(scope) {
      const r = await call('contextPickFiles', { title: t.cxPickTitle }, 600000);
      if (r.ok && r.res && r.res.paths && r.res.paths.length) await changeContext('contextAdd', { scope, paths: r.res.paths });
    }

    async function locate(item, scope) {
      const r = await call('contextPickFiles', { title: t.cxPickTitle }, 600000);
      if (!r.ok || !r.res || !r.res.paths || !r.res.paths.length) return;
      if (await changeContext('contextRemove', { scope, path: item.path })) await changeContext('contextAdd', { scope, paths: r.res.paths });
    }

    async function removeFile(item, scope) {
      if (await changeContext('contextRemove', { scope, path: item.path }) && item.exists) {
        showUndo(t.cxRemoved(item.name), () => changeContext('contextAdd', { scope, paths: [item.path] }));
      }
    }

    function fileRow(item, scope) {
      const actions = el('div.cx-actions');
      if (item.exists) {
        actions.append(iconBtn('external', t.cxOpen, () => openFile(item.path)));
      } else {
        actions.append(el('button.btn.btn-small', { onclick: () => locate(item, scope) }, t.cxLocate));
      }
      actions.append(item.exists
        ? iconBtn('close', t.cxRemove, () => removeFile(item, scope))
        : el('button.btn.btn-small', { onclick: () => removeFile(item, scope) }, t.cxRemove));
      const importChip = item.imports || item.missingImports
        ? el('span.chip' + (item.missingImports ? '.chip-wait' : ''), t.cxImports(item.imports, item.missingImports))
        : null;
      return el('div.cx-row' + (item.exists ? '' : '.missing') + (item.missingImports ? '.warn' : ''),
        el('span.cx-ic', icon(item.exists ? 'file' : 'warn')),
        el('div.cx-main',
          el('div.cx-top', el('span.cx-name', item.name), importChip),
          el('div.cx-sub', item.exists ? shortDir(item.dir) : `${t.cxMissing} · ${shortDir(item.dir)}`)),
        item.exists ? el('span.cx-tok', approx(item.tokens)) : null,
        actions);
    }

    function fileSection(title, hint, items, scope) {
      const add = el('button.btn.btn-small', { onclick: () => addFiles(scope) }, icon('plus'), t.cxAdd);
      return section(title, hint,
        items.length ? el('div.cx-list', ...items.map((i) => fileRow(i, scope))) : null,
        items.length ? el('div.cx-add', add) : emptyBox(t.cxEmpty, add));
    }

    async function deleteRule(item) {
      const ok = await confirmDialog({ title: t.cxDeleteTitle, text: t.cxDeleteText(item.name), warn: t.cxDeleteWarn, confirm: t.cxDeleteBtn, danger: true });
      if (ok) await changeContext('contextDeleteRule', { path: item.path });
    }

    function ruleRow(item) {
      const toggle = el('button.cx-switch' + (item.enabled ? '.on' : ''), {
        role: 'switch', 'aria-checked': String(item.enabled), 'aria-label': t.cxToggle(item.name), title: t.cxToggle(item.name),
        onclick: () => changeContext('contextSetRuleEnabled', { path: item.path, enabled: !item.enabled }),
      }, el('i'));
      const more = iconBtn('more', t.cxMore, (e) => openMenu(e.currentTarget, [
        { label: t.cxOpen, run: () => openFile(item.path) },
        { sep: true },
        { label: t.cxDelete, cls: 'action', run: () => deleteRule(item) },
      ]));
      return el('div.cx-row' + (item.enabled ? '' : '.off'),
        el('span.cx-ic', icon('file')),
        el('div.cx-main', el('div.cx-top', el('span.cx-name', item.name)), el('div.cx-sub', el('span.cx-state' + (item.enabled ? '.ok' : ''), item.enabled ? t.cxActive : t.cxOff))),
        el('div.cx-actions', toggle, more));
    }

    function cliRow(item) {
      const kind = item.kind === 'import' ? t.cxCliKind.import('CLAUDE.md') : t.cxCliKind[item.kind] || '';
      return el('div.cx-row.ro',
        el('span.cx-ic', icon('lock')),
        el('div.cx-main', el('div.cx-top', el('span.cx-name', item.kind === 'project' || item.kind === 'user' ? displayName(item) : item.name)), el('div.cx-sub', kind)),
        el('div.cx-actions', el('button.cx-link', { onclick: () => openFile(item.path) }, t.cxOpen)));
    }
    function displayName(item) {
      if (item.kind === 'user') return '~/.claude/' + item.name;
      if (item.kind === 'project') return item.name + ' (' + (CV.lang === 'pt-PT' ? 'projeto' : 'project') + ')';
      return item.name;
    }

    function renderContext() {
      const d = state.ctx;
      if (!d) { body.append(el('div.cx-loading', t.cxLoading)); return; }
      if (d.totals.tokens > HEAVY_TOKENS) {
        body.append(el('div.notice.notice-warn.cx-heavy', icon('warn'), el('span', t.cxHeavy(formatTokens(d.totals.tokens)))));
      }
      body.append(
        fileSection(t.cxSolution, t.cxSolutionHint, d.solution, 'solution'),
        fileSection(t.cxGlobal, t.cxGlobalHint, d.global, 'global'),
        section(t.cxRules, t.cxRulesHint, d.rules.length ? el('div.cx-list', ...d.rules.map(ruleRow)) : emptyBox(t.cxEmptyRules)),
        d.cli.length ? section(t.cxCli, t.cxCliHint, el('div.cx-list', ...d.cli.map(cliRow))) : null);
    }

    // ---------- Skills tab ----------
    async function removeSkill(item, scope) {
      const ok = await confirmDialog({ title: t.skRemoveTitle, text: t.skRemoveText(item.name), warn: t.cxDeleteWarn, confirm: t.cxRemove, danger: true });
      if (ok) await changeSkills('skillsRemove', { scope, name: item.name, enabled: item.enabled });
    }

    function skillRow(item, scope) {
      const toggle = el('button.cx-switch' + (item.enabled ? '.on' : ''), {
        role: 'switch', 'aria-checked': String(item.enabled), 'aria-label': t.cxToggle(item.name), title: t.cxToggle(item.name),
        onclick: () => changeSkills('skillsSetEnabled', { scope, name: item.name, enabled: !item.enabled }),
      }, el('i'));
      const more = iconBtn('more', t.cxMore, (e) => openMenu(e.currentTarget, [
        { label: t.skOpen, run: () => openFile(item.path) },
        { sep: true },
        { label: t.skRemove, cls: 'action', run: () => removeSkill(item, scope) },
      ]));
      return el('div.cx-row' + (item.enabled ? '' : '.off'),
        el('span.cx-ic', icon('spark')),
        el('div.cx-main',
          el('div.cx-top', el('span.cx-name', item.name), item.hasScripts ? el('span.chip', t.skScripts) : null),
          el('div.cx-sub', el('span.cx-desc', item.description || ''))),
        el('div.cx-actions', toggle, more));
    }

    function pluginRows(items) {
      const groups = new Map();
      for (const i of items) {
        if (!groups.has(i.plugin)) groups.set(i.plugin, []);
        groups.get(i.plugin).push(i);
      }
      const out = [];
      for (const [plugin, list] of groups) {
        out.push(el('div.cx-plug-head', icon('gear'), el('b', plugin), el('span.cx-hint', t.skPluginCount(list.length))));
        for (const i of list) {
          out.push(el('div.cx-row.ro',
            el('span.cx-ic', icon('lock')),
            el('div.cx-main', el('div.cx-top', el('span.cx-name', i.name)), el('div.cx-sub', el('span.cx-desc', i.description || ''))),
            el('div.cx-actions', el('button.cx-link', { onclick: () => openFile(i.path) }, t.cxOpen))));
        }
      }
      return out;
    }

    function renderSkills() {
      const d = state.skl;
      if (!d) { body.append(el('div.cx-loading', t.cxLoading)); return; }
      body.append(
        section(t.skPersonal, null, d.personal.length ? el('div.cx-list', ...d.personal.map((i) => skillRow(i, 'personal'))) : emptyBox(t.skEmpty)),
        d.hasProject
          ? section(t.skProject, t.skProjectHint, d.project.length ? el('div.cx-list', ...d.project.map((i) => skillRow(i, 'project'))) : emptyBox(t.skEmpty))
          : section(t.skProject, t.skNoProject),
        d.plugins.length ? section(t.skPlugins, t.skPluginsHint, el('div.cx-list', ...pluginRows(d.plugins))) : null);
    }

    // ---------- Installing a skill ----------
    async function installFlow(scope) {
      const picked = await call('skillsPickSource', {}, 600000);
      if (!picked.ok || !picked.res || !picked.res.path) return;
      const source = picked.res.path;
      let info;
      try {
        clearError();
        info = await CV.host.request('skillsInspect', { path: source }, 60000);
      } catch (e) {
        fail(new Error(t.skInspectFailed(e.message)));
        return;
      }
      const choice = await installDialog(info, scope);
      if (choice) await changeSkills('skillsInstall', { path: source, scope: choice.scope, replace: choice.replace });
    }

    function installDialog(info, preferred) {
      return new Promise((resolve) => {
        let scope = preferred === 'project' && info.hasProject ? 'project' : 'personal';
        const ov = el('div.overlay.cx-sub', { onmousedown: (e) => { if (e.target === ov) done(null); } });
        const done = (value) => { ov.remove(); resolve(value); };
        const radio = (value, label, hint, disabled) => {
          const input = el('input', { type: 'radio', name: 'cx-dest', value, checked: scope === value, disabled: !!disabled, onchange: () => { scope = value; } });
          return el('label.cx-radio', input, el('span', label), el('span.cx-hint.mono', hint));
        };
        const shown = info.files.slice(0, 6);
        const files = el('div.cx-files', ...shown.map((f) => el('div.cx-file', icon('file'), el('span.mono', f))));
        if (info.fileCount > shown.length) files.append(el('div.cx-file.cx-hint', t.skMoreFiles(info.fileCount - shown.length)));
        const cancel = el('button.btn', { onclick: () => done(null) }, t.cancel);
        const install = el('button.btn.btn-primary', {
          onclick: async () => {
            if (info.conflicts[scope]) {
              const ok = await confirmDialog({
                title: t.skConflictTitle, text: t.skConflictText(info.name),
                note: t.skBackupNote(`skills-disabled/${info.name}.bak-${today()}`), confirm: t.skReplace,
              });
              if (!ok) return;
              done({ scope, replace: true });
            } else {
              done({ scope, replace: false });
            }
          },
        }, t.skInstallBtn);
        ov.append(el('div.cxdlg.cx-small', { role: 'dialog', 'aria-label': t.skConfirmTitle },
          el('header.history-head', el('h2', t.skConfirmTitle)),
          el('div.cx-sub-body',
            el('dl.cx-kv',
              el('dt', t.skName), el('dd.mono', info.name),
              el('dt', t.skDescription), el('dd', info.description),
              el('dt', t.skOrigin), el('dd.mono.cx-break', info.origin),
              el('dt', t.skDestination),
              el('dd.cx-radios', radio('personal', t.skPersonalShort, t.skPersonalHint), radio('project', t.skProjectShort, t.skProjectShortHint, !info.hasProject)),
              el('dt', t.skFiles(info.fileCount)), el('dd', files)),
            info.hasScripts ? el('div.notice.notice-warn', icon('warn'), el('span', t.skScriptsWarning)) : null),
          el('footer.cx-foot', el('span.spacer'), cancel, install)));
        ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } });
        document.body.append(ov);
        install.focus();
      });
    }

    // ---------- Footer and rendering ----------
    function renderFoot() {
      clear(foot);
      if (state.tab === 'context') {
        const total = state.ctx ? state.ctx.totals.tokens : 0;
        foot.append(el('span.cx-total' + (total > HEAVY_TOKENS ? '.bad' : ''), t.cxTotal + ' ', el('b', t.cxTokens(approx(total)))));
      } else {
        const hasProject = !!(state.skl && state.skl.hasProject);
        const entries = [{ label: t.skPersonalShort, hint: t.skPersonalHint, run: () => installFlow('personal') }];
        if (hasProject) entries.push({ label: t.skProjectShort, hint: t.skProjectShortHint, run: () => installFlow('project') });
        foot.append(el('span.cx-split',
          el('button.btn.btn-primary', { onclick: () => installFlow('personal') }, icon('plus'), t.skInstall),
          el('button.btn.btn-primary.cx-caret', { title: t.skInstallTo, 'aria-label': t.skInstallTo, onclick: (e) => openMenu(e.currentTarget, entries) }, icon('chevron'))));
      }
      foot.append(el('span.spacer'), el('button.btn', { onclick: () => close() }, t.close));
    }

    function render() {
      for (const [id, button] of Object.entries(tabButtons)) {
        button.classList.toggle('active', id === state.tab);
        button.setAttribute('aria-selected', String(id === state.tab));
      }
      clear(body);
      if (state.tab === 'context') renderContext(); else renderSkills();
      renderFoot();
    }

    render();
    loadContext();
    if (state.tab === 'skills') loadSkills();
  };
})();
