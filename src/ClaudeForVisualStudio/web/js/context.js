// Context and skills panel: the instruction files Claude reads at the start of a session (CLAUDE.md files, rules in
// ~/.claude/rules and files added from this panel) grouped by scope, plus the skills. Files and skills are listed,
// switched and removed by the host (Services/ContextService.cs, Services/SkillService.cs); this module is only the dialog.
(function () {
  const { el, icon, clear } = CV.util;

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
  const KIND_ICON = { cli: 'lock', rule: 'plan', added: 'file' };

  // ---------- Generated-file shield ----------
  // Files Claude should never read (build output, generated code, bundles, packages). Each session starts with
  // --disallowedTools "Read(<pattern>)": the read is refused and Grep skips those files (checked on Claude Code 2.1).
  // Not a security boundary: Bash can still print them. Stored per solution in the extension's own settings.
  const SHIELD = [
    { id: 'build', patterns: ['**/bin/**', '**/obj/**'] },
    { id: 'generated', patterns: ['**/*.Designer.cs', '**/*.g.cs', '**/*.g.i.cs', '**/*.Designer.vb'] },
    { id: 'bundles', patterns: ['**/*.min.js', '**/*.min.css', '**/*.js.map', '**/wwwroot/lib/**'] },
    { id: 'packages', patterns: ['**/node_modules/**', './packages/**', '**/.vs/**'] },
    { id: 'lockfiles', patterns: ['**/packages.lock.json', '**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml'], off: true },
  ];
  const shieldKey = (app) => (app.workspace.root || '*').toLowerCase();

  CV.shield = {
    groups: SHIELD,
    state(app) {
      const all = app.settings.shield || {};
      const st = all[shieldKey(app)] || {};
      return { off: st.off || [], on: st.on || [], extra: st.extra || [] };
    },
    save(app, st) {
      app.settings.shield = Object.assign({}, app.settings.shield, { [shieldKey(app)]: st });
      app.saveSettings();
    },
    enabled(app, group) {
      const st = this.state(app);
      return group.off ? st.on.includes(group.id) : !st.off.includes(group.id);
    },
    setEnabled(app, group, on) {
      const st = this.state(app);
      st.off = st.off.filter((id) => id !== group.id);
      st.on = st.on.filter((id) => id !== group.id);
      if (on && group.off) st.on.push(group.id);
      if (!on && !group.off) st.off.push(group.id);
      this.save(app, st);
    },
    /** Read patterns for a new session. */
    patterns(app) {
      if (!app || !app.settings) return [];
      const out = [];
      for (const g of SHIELD) if (this.enabled(app, g)) out.push(...g.patterns);
      return out.concat(this.state(app).extra);
    },
  };

  CV.contextDialog = function (app, startTab) {
    if (document.querySelector('.cxdlg')) return;
    const t = CV.t;
    const state = { tab: ['skills', 'shield'].includes(startTab) ? startTab : 'context', ctx: null, skl: null, changes: 0, shieldChanges: 0, query: '', openPlugins: new Set() };

    const overlay = el('div.overlay', { onclick: (e) => { if (e.target === overlay) close(); } });
    const panel = el('div.cxdlg', { role: 'dialog', 'aria-label': t.cxTitle, tabindex: '-1' });
    const tabButtons = {};
    const tabBadges = {};
    const tabs = el('div.cx-tabs', { role: 'tablist' });
    for (const [id, label] of [['context', t.cxTabContext], ['skills', t.cxTabSkills], ['shield', t.shTab]]) {
      tabBadges[id] = el('span.cx-badge', { hidden: true });
      tabButtons[id] = el('button.cx-tab', { role: 'tab', onclick: () => setTab(id) }, label, tabBadges[id]);
      tabs.append(tabButtons[id]);
    }
    const errorBox = el('div.notice.notice-error.cx-error', { role: 'alert', hidden: true });
    const body = el('div.cx-body');
    const foot = el('footer.cx-foot');
    const toast = el('div.cx-toast', { role: 'status', hidden: true });
    panel.append(
      el('header.history-head', el('h2', t.cxTitle), el('button.icon-btn', { title: t.close, 'aria-label': t.close, onclick: () => close() }, icon('close'))),
      tabs, errorBox, body, foot, toast);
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
    // `counted: false` is for calls that undo an earlier change, so the footer does not count them twice.
    async function changeContext(type, payload, counted = true) {
      const r = await call(type, payload);
      if (!r.ok) return false;
      state.ctx = r.res;
      if (counted) state.changes++;
      app.setContextInfo(r.res.totals);
      render();
      return true;
    }
    async function changeSkills(type, payload) {
      const r = await call(type, payload);
      if (!r.ok) return false;
      state.skl = r.res;
      state.changes++;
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
    function revealFile(path) { CV.host.request('revealFile', { path }).catch(fail); }

    async function restart() {
      close();
      // Context files need a compact to take effect in a resumed conversation; the shield only needs new arguments.
      if (state.changes > 0) await app.restartCurrentSession();
      else if (app.current) await app.current.restart();
    }

    function renderShield() {
      const shield = CV.shield;
      const st = shield.state(app);
      const changed = () => { state.shieldChanges++; render(); };
      const s = app.current;
      body.append(el('section.cx-sum.sh-sum',
        el('p', t.shIntro),
        s ? el('p.cx-grp-s', t.shBlocked(s.blockedReads || 0)) : null));
      const rows = SHIELD.map((g) => {
        const on = shield.enabled(app, g);
        return el('div.cx-row' + (on ? '' : '.off'),
          el('span.cx-ic', icon('lock')),
          el('div.cx-main', el('div.cx-top', el('span.sh-name', t.shGroups[g.id])), el('div.cx-sub.mono', { title: g.patterns.join('\n') }, g.patterns.join(', '))),
          el('div.cx-actions', switchBtn(t.shGroups[g.id], on, () => { shield.setEnabled(app, g, !on); changed(); })));
      });
      const extra = st.extra.map((p, i) => el('div.cx-row',
        el('span.cx-ic', icon('lock')),
        el('div.cx-main', el('div.cx-top', el('span.cx-name', p))),
        el('div.cx-actions', iconBtn('x', t.shRemove, () => { st.extra.splice(i, 1); shield.save(app, st); changed(); }))));
      const input = el('input', { type: 'text', placeholder: t.shAddPlaceholder, 'aria-label': t.shAdd, spellcheck: 'false' });
      const add = () => {
        const v = input.value.trim().replace(/^Read\((.*)\)$/, '$1');
        if (!v || /[,()]/.test(v) || st.extra.includes(v)) { input.focus(); return; }
        st.extra.push(v);
        shield.save(app, st);
        changed();
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
      body.append(
        el('section.cx-grp', groupHead(t.shDefaults, t.shDefaultsHint), el('div.cx-list', ...rows)),
        el('section.cx-grp', groupHead(t.shExtra, t.shExtraHint, st.extra.length ? String(st.extra.length) : ''),
          st.extra.length ? el('div.cx-list', ...extra) : null,
          el('div.cx-toolbar', el('label.cx-search', icon('file'), input), el('button.btn.btn-small', { onclick: add }, icon('plus'), t.shAdd))));
    }

    function setTab(tab) {
      state.tab = tab;
      clearError();
      render();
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

    function emptyBox(text) {
      return el('div.cx-empty', el('p', text));
    }

    function switchBtn(name, enabled, onclick) {
      return el('button.cx-switch' + (enabled ? '.on' : ''), {
        role: 'switch', 'aria-checked': String(enabled), 'aria-label': t.cxToggle(name), title: t.cxToggle(name), onclick,
      }, el('i'));
    }

    function groupHead(title, sub, count) {
      return el('div.cx-grp-h', el('span.cx-grp-t', title), el('span.cx-grp-s', sub || ''), count ? el('span.cx-grp-n', count) : null);
    }

    function openOverlay(content, onEscape) {
      const ov = el('div.overlay.cx-layer', { onmousedown: (e) => { if (e.target === ov) onEscape(); } });
      ov.append(content);
      ov.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); onEscape(); } });
      document.body.append(ov);
      return ov;
    }

    function confirmDialog({ title, text, warn, note, confirm, danger }) {
      return new Promise((resolve) => {
        let ov;
        const done = (value) => { ov.remove(); resolve(value); };
        const cancel = el('button.btn', { onclick: () => done(false) }, t.cancel);
        const ok = el('button.btn' + (danger ? '.btn-danger' : '.btn-primary'), { onclick: () => done(true) }, confirm);
        ov = openOverlay(el('div.cxdlg.cx-small', { role: 'alertdialog', 'aria-label': title },
          el('header.history-head', el('h2', title)),
          el('div.cx-sub-body', el('p.cx-big', text), warn ? el('p.cx-hint', warn) : null, note ? el('p.cx-hint.mono', note) : null),
          el('footer.cx-foot', el('span.spacer'), cancel, ok)), () => done(false));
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

    async function locate(item) {
      const r = await call('contextPickFiles', { title: t.cxPickTitle }, 600000);
      if (!r.ok || !r.res || !r.res.paths || !r.res.paths.length) return;
      if (await changeContext('contextRemove', { scope: item.scope, path: item.path })) await changeContext('contextAdd', { scope: item.scope, paths: r.res.paths });
    }

    async function removeFile(item) {
      if (await changeContext('contextRemove', { scope: item.scope, path: item.path }) && item.exists) {
        showUndo(t.cxRemoved(item.name), async () => {
          if (!await changeContext('contextAdd', { scope: item.scope, paths: [item.path] }, false)) return;
          if (!item.enabled) await changeContext('contextSetEnabled', { scope: item.scope, path: item.path, enabled: false }, false);
          state.changes = Math.max(0, state.changes - 1);
          renderFoot();
        });
      }
    }

    async function deleteRule(item) {
      const ok = await confirmDialog({ title: t.cxDeleteTitle, text: t.cxDeleteText(item.name), warn: t.cxDeleteWarn, confirm: t.cxDeleteBtn, danger: true });
      if (ok) await changeContext('contextDeleteRule', { path: item.path });
    }

    function importsDialog(item) {
      let ov;
      const done = () => ov.remove();
      const close = el('button.btn.btn-primary', { onclick: done }, t.close);
      ov = openOverlay(el('div.cxdlg.cx-small', { role: 'dialog', 'aria-label': t.cxImportsTitle(item.name) },
        el('header.history-head', el('h2', t.cxImportsTitle(item.name))),
        el('div.cx-sub-body', el('div.cx-files', ...item.imports.map((i) =>
          el('div.cx-file' + (i.exists ? '' : '.cx-bad'), icon(i.exists ? 'file' : 'warn'), el('span.mono.cx-break', i.path))))),
        el('footer.cx-foot', el('span.spacer'), close)), done);
      close.focus();
    }

    function itemMenu(item) {
      const entries = [];
      if (item.exists) entries.push({ label: t.cxOpenEditor, cls: 'action', run: () => openFile(item.path) });
      if (item.exists) entries.push({ label: t.cxReveal, cls: 'action', run: () => revealFile(item.path) });
      if (item.imports && item.imports.length) entries.push({ label: t.cxShowImports(item.imports.length), cls: 'action', run: () => importsDialog(item) });
      if (item.kind === 'added') {
        const toGlobal = item.scope === 'solution';
        const canMove = toGlobal || (state.ctx && state.ctx.hasSolution);
        entries.push({ label: toGlobal ? t.cxMoveToGlobal : t.cxMoveToSolution, cls: 'action', disabled: !canMove, hint: canMove ? null : t.cxNeedSolution,
          run: () => changeContext('contextMove', { path: item.path, from: item.scope, to: toGlobal ? 'global' : 'solution' }) });
        entries.push({ sep: true }, { label: t.cxRemoveFromList, cls: 'action', run: () => removeFile(item) });
      } else if (item.kind === 'rule') {
        if (entries.length) entries.push({ sep: true });
        entries.push({ label: t.cxDelete, cls: 'action', run: () => deleteRule(item) });
      }
      return entries;
    }

    function itemSecondary(item) {
      if (!item.exists) return t.cxNotFoundIn(shortDir(item.dir));
      if (item.kind === 'cli') return t.cxRole[item.role] || shortDir(item.dir);
      if (item.kind === 'rule') {
        if (!item.enabled) return t.cxRuleOffSub;
        return item.appliesTo && item.appliesTo.length ? t.cxRuleWhen(item.appliesTo.join(', ')) : t.cxRuleAlways;
      }
      return shortDir(item.dir);
    }

    function itemRow(item) {
      const missingImports = (item.imports || []).filter((i) => !i.exists).length;
      const onDemand = item.kind === 'rule' && item.appliesTo && item.appliesTo.length;
      const problem = !item.exists || (item.enabled && (item.heavy || missingImports));
      const kindKey = item.kind === 'cli' ? 'cxKindCli' : item.kind === 'rule' ? 'cxKindRule' : 'cxKindAdded';
      const nameLine = el('div.cx-top',
        el('span.cx-kind.k-' + item.kind, t[kindKey]),
        el('span.cx-name', { title: item.path }, item.name),
        item.exists && item.enabled && item.heavy ? el('span.cx-pill', t.cxHeavyPill) : null);
      const importsInfo = item.imports && item.imports.length && item.exists
        ? el('span.cx-imp' + (missingImports ? '.bad' : ''), ' · ' + t.cxImportsText(item.imports.length, missingImports)) : null;
      const actions = el('div.cx-actions');
      const more = iconBtn('more', t.cxMore, (e) => openMenu(e.currentTarget, itemMenu(item)));
      if (!item.exists && item.kind === 'added') {
        actions.append(el('button.btn.btn-small', { onclick: () => locate(item) }, t.cxLocate), el('button.btn.btn-small', { onclick: () => removeFile(item) }, t.cxRemove));
      } else if (!item.exists || item.kind === 'cli') {
        actions.append(el('span.cx-sw-ph'), more); // CLI files have no switch; an unreadable CLI file or rule keeps its menu
      } else {
        // Rules are switched by moving them to rules-disabled; added files by the extension's own list.
        const toggle = item.kind === 'rule'
          ? () => changeContext('contextSetRuleEnabled', { path: item.path, enabled: !item.enabled })
          : () => changeContext('contextSetEnabled', { scope: item.scope, path: item.path, enabled: !item.enabled });
        actions.append(switchBtn(item.name, item.enabled, toggle), more);
      }
      return el('div.cx-row' + (item.exists ? '' : '.missing') + (item.enabled ? '' : '.off') + (problem ? '.cx-problem' : ''),
        el('span.cx-ic', icon(item.exists ? KIND_ICON[item.kind] || 'file' : 'warn')),
        el('div.cx-main', nameLine, el('div.cx-sub', itemSecondary(item), importsInfo)),
        item.exists ? el('span.cx-tok' + (onDemand ? '.ondemand' : ''), { title: onDemand ? t.cxRuleOnDemandTip : null }, approx(item.tokens)) : null,
        actions);
    }

    function summaryCard(d) {
      const tot = d.totals;
      const start = tot.startTokens;
      const gShare = start ? Math.round((tot.globalTokens / start) * 100) : 0;
      const bar = el('div.cx-bar', { 'aria-hidden': 'true' },
        el('i.g', { style: `width:${gShare}%` }), el('i.s', { style: `width:${start ? 100 - gShare : 0}%` }));
      const problems = [];
      if (tot.missingFiles) problems.push(t.cxProblemsMissing(tot.missingFiles));
      if (tot.missingImports) problems.push(t.cxProblemsImports(tot.missingImports));
      if (tot.heavyFiles) problems.push(t.cxProblemsHeavy(tot.heavyFiles));
      return el('section.cx-sum',
        el('div.cx-sum-top', el('span.cx-sum-n', approx(start)), el('span.cx-sum-u', t.cxTokensUnit), el('span.cx-sum-l', { title: t.cxSummaryTip }, t.cxSummary)),
        bar,
        el('div.cx-legend', el('span.g', t.cxLegendGlobal(approx(tot.globalTokens))), el('span.s', t.cxLegendSolution(approx(tot.solutionTokens)))),
        tot.onDemandTokens ? el('div.cx-ondemand', t.cxOnDemand(approx(tot.onDemandTokens))) : null,
        problems.length
          ? el('div.cx-problems', icon('warn'), el('span', problems.join(' · ')), el('button.cx-link', { onclick: showProblems }, t.cxShowProblems))
          : null);
    }

    function showProblems() {
      const row = body.querySelector('.cx-problem');
      if (!row) return;
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1600);
    }

    function renderContext() {
      const d = state.ctx;
      if (!d) { body.append(el('div.cx-loading', t.cxLoading)); return; }
      const addBtn = el('button.btn.btn-small.cx-add-btn', {
        onclick: (e) => openMenu(e.currentTarget, [
          { label: t.cxAddToSolution, cls: 'action', disabled: !d.hasSolution, hint: d.hasSolution ? null : t.cxNeedSolution, run: () => addFiles('solution') },
          { label: t.cxAddToGlobal, cls: 'action', run: () => addFiles('global') },
        ]),
      }, icon('plus'), t.cxAddFiles, icon('chevron'));
      const legend = el('span.cx-kinds', t.cxLabels, ' ',
        el('span.cx-kind.k-cli', t.cxKindCli), el('span.cx-kind.k-rule', t.cxKindRule), el('span.cx-kind.k-added', t.cxKindAdded));
      const groupBlock = (key, title, sub) => {
        const g = d.groups[key];
        const kids = [groupHead(title, sub, g.count ? `${g.count} · ${approx(g.tokens)}` : '')];
        if (key === 'solution' && !d.hasSolution) kids.push(emptyBox(t.cxNoSolution));
        else if (!g.items.length) kids.push(emptyBox(t.cxEmpty));
        else kids.push(el('div.cx-list', ...g.items.map(itemRow)));
        return el('section.cx-grp', ...kids);
      };
      body.append(
        summaryCard(d),
        el('div.cx-toolbar', addBtn, legend),
        groupBlock('global', t.cxGroupGlobal, t.cxGroupGlobalHint),
        groupBlock('solution', t.cxGroupSolution, ''));
    }

    // ---------- Skills tab ----------
    async function removeSkill(item, scope) {
      const ok = await confirmDialog({ title: t.skRemoveTitle, text: t.skRemoveText(item.name), warn: t.cxDeleteWarn, confirm: t.cxRemove, danger: true });
      if (ok) await changeSkills('skillsRemove', { scope, name: item.name, enabled: item.enabled });
    }

    function skillRow(item, scope) {
      const more = iconBtn('more', t.cxMore, (e) => openMenu(e.currentTarget, [
        { label: t.skOpen, cls: 'action', run: () => openFile(item.path) },
        { sep: true },
        { label: t.skRemove, cls: 'action', run: () => removeSkill(item, scope) },
      ]));
      const desc = (item.enabled ? '' : t.skOffPrefix + ' · ') + (item.description || '');
      return el('div.cx-row' + (item.enabled ? '' : '.off'),
        el('span.cx-ic', icon('spark')),
        el('div.cx-main',
          el('div.cx-top', el('span.cx-name', '/' + item.name), item.hasScripts ? el('span.cx-warnchip', { title: t.skScriptsTip }, t.skRunsScripts) : null),
          el('div.cx-sub', el('span.cx-desc', desc))),
        el('div.cx-actions', switchBtn(item.name, item.enabled, () => changeSkills('skillsSetEnabled', { scope, name: item.name, enabled: !item.enabled })), more));
    }

    function pluginBlocks(items, searching) {
      const groups = new Map();
      for (const i of items) {
        if (!groups.has(i.plugin)) groups.set(i.plugin, []);
        groups.get(i.plugin).push(i);
      }
      const out = [];
      for (const [plugin, list] of groups) {
        const open = searching || state.openPlugins.has(plugin);
        out.push(el('button.cx-plug', {
          'aria-expanded': String(open), disabled: searching, // while searching, plugins with matches stay open
          onclick: () => { if (state.openPlugins.has(plugin)) state.openPlugins.delete(plugin); else state.openPlugins.add(plugin); renderSkillList(); },
        }, el('span.cx-plug-caret' + (open ? '.open' : ''), icon('chevron')), icon('gear'),
        el('span.cx-plug-name', plugin, el('span.cx-hint', ' · ' + list.map((i) => i.name).join(', '))),
        searching ? null : el('span.cx-plug-act', open ? t.skHide : t.skShow)));
        if (open) {
          for (const i of list) {
            out.push(el('div.cx-row.ro.cx-plug-row',
              el('span.cx-ic', icon('lock')),
              el('div.cx-main', el('div.cx-top', el('span.cx-name', '/' + i.name)), el('div.cx-sub', el('span.cx-desc', i.description || ''))),
              el('div.cx-actions', el('button.cx-link', { onclick: () => openFile(i.path) }, t.cxOpen))));
          }
        }
      }
      return out;
    }

    // The search box and the list container live across renders so typing keeps the focus.
    const sk = {};
    function buildSkillsShell() {
      sk.search = el('input', { type: 'search', placeholder: t.skSearch, 'aria-label': t.skSearch, value: state.query,
        oninput: (e) => { state.query = e.target.value; renderSkillList(); } });
      sk.install = el('button.btn.btn-primary.btn-small.cx-install', {
        onclick: (e) => {
          const hasProject = !!(state.skl && state.skl.hasProject);
          openMenu(e.currentTarget, [
            { label: t.skInstallPersonal, hint: t.skPersonalHint, run: () => installFlow('personal') },
            { label: t.skInstallProject, hint: hasProject ? t.skProjectShortHint : t.skNoProject, disabled: !hasProject, run: () => installFlow('project') },
          ]);
        },
      }, icon('plus'), t.skInstall, icon('chevron'));
      sk.list = el('div.cx-sklist');
      sk.root = el('div.cx-skills',
        el('div.cx-toolbar', el('label.cx-search', icon('search'), sk.search), sk.install),
        el('p.cx-intro', t.skIntro), sk.list);
    }

    function renderSkillList() {
      clear(sk.list);
      const d = state.skl;
      if (!d) { sk.list.append(el('div.cx-loading', t.cxLoading)); return; }
      const q = state.query.trim().toLowerCase();
      const match = (i) => !q || i.name.toLowerCase().includes(q) || (i.description || '').toLowerCase().includes(q) || (i.plugin || '').toLowerCase().includes(q);
      const personal = d.personal.filter(match);
      const project = d.project.filter(match);
      const plugins = d.plugins.filter(match);
      const active = (list) => list.filter((i) => i.enabled).length;
      const kids = [];
      if (!q || personal.length) {
        kids.push(el('section.cx-grp',
          groupHead(t.skPersonalShort, t.skPersonalWhere, d.personal.length ? t.skActive(active(d.personal), d.personal.length) : ''),
          personal.length ? el('div.cx-list', ...personal.map((i) => skillRow(i, 'personal'))) : emptyBox(t.skEmpty)));
      }
      if (!d.hasProject) {
        if (!q) kids.push(el('section.cx-grp', groupHead(t.skProjectShort, ''), emptyBox(t.skNoProject)));
      } else if (!q || project.length) {
        kids.push(el('section.cx-grp',
          groupHead(t.skProjectShort, t.skProjectWhere, d.project.length ? t.skActive(active(d.project), d.project.length) : ''),
          project.length ? el('div.cx-list', ...project.map((i) => skillRow(i, 'project'))) : emptyBox(t.skEmpty)));
      }
      if (plugins.length) {
        kids.push(el('section.cx-grp', groupHead(t.skPlugins, t.skPluginsWhere, String(d.plugins.length)), el('div.cx-list', ...pluginBlocks(plugins, !!q))));
      }
      if (q && !personal.length && !project.length && !plugins.length) {
        sk.list.append(emptyBox(t.skNoMatch(state.query.trim())));
        return;
      }
      sk.list.append(...kids);
    }

    function renderSkills() {
      if (!sk.root) buildSkillsShell();
      sk.install.disabled = !state.skl;
      body.append(sk.root);
      renderSkillList();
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
        let ov;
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
        ov = openOverlay(el('div.cxdlg.cx-small', { role: 'dialog', 'aria-label': t.skConfirmTitle },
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
          el('footer.cx-foot', el('span.spacer'), cancel, install)), () => done(null));
        install.focus();
      });
    }

    // ---------- Footer and rendering ----------
    function renderFoot() {
      clear(foot);
      if (state.changes > 0) {
        foot.append(el('span.cx-pending', { role: 'status' }, icon('history'), t.cxPending(state.changes)),
          el('button.btn.btn-small.btn-primary', { onclick: () => restart() }, t.cxRestart));
      } else if (state.shieldChanges > 0) {
        foot.append(el('span.cx-pending', { role: 'status' }, icon('history'), t.shPending),
          el('button.btn.btn-small.btn-primary', { onclick: () => restart() }, t.cxRestart));
      } else if (state.tab === 'skills') {
        foot.append(el('span.cx-pending.quiet', t.skFootHint));
      }
      foot.append(el('span.spacer'), el('button.btn', { onclick: () => close() }, t.close));
    }

    function renderBadges() {
      const set = (id, n) => { tabBadges[id].hidden = !n; tabBadges[id].textContent = String(n || ''); };
      const c = state.ctx;
      set('context', c ? c.groups.global.count + c.groups.solution.count : 0);
      const s = state.skl;
      set('skills', s ? [...s.personal, ...s.project].filter((i) => i.enabled).length : 0);
    }

    function render() {
      for (const [id, button] of Object.entries(tabButtons)) {
        button.classList.toggle('active', id === state.tab);
        button.setAttribute('aria-selected', String(id === state.tab));
      }
      while (body.firstChild) body.removeChild(body.firstChild);
      if (state.tab === 'context') renderContext(); else if (state.tab === 'shield') renderShield(); else renderSkills();
      renderBadges();
      renderFoot();
    }

    render();
    loadContext();
    loadSkills();
  };
})();
