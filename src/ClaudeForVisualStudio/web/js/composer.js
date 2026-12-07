// Composer: @file mentions, /commands, editor context, images, permission mode and model.
(function () {
  const { el, icon, clear, fmtTokens, fmtCost, truncate, debounce, basename } = CV.util;

  const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

  // Context usage ring (0..1).
  function contextRing(f, size) {
    const r = 6, c = 2 * Math.PI * r;
    const span = el('span.ring', { 'aria-hidden': 'true' });
    const off = f == null ? c : c * (1 - Math.max(0.02, f));
    span.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}"><circle class="ring-bg" cx="8" cy="8" r="${r}"/><circle class="ring-fg" cx="8" cy="8" r="${r}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`;
    return span;
  }

  // Colors of the /context categories, taken from the tool palette.
  const CAT_COLORS = {
    system_prompt: 'var(--k-read)', system_tools: 'var(--k-run)', mcp_tools: 'var(--k-mcp)', mcp_instructions: 'var(--k-mcp)',
    custom_agents: 'var(--k-agent)', memory_files: 'var(--k-web)', skills: 'oklch(var(--agent-l) var(--agent-c) 55)',
    messages: 'var(--accent)', autocompact_buffer: 'var(--faint)', compact_buffer: 'var(--faint)', free_space: 'transparent',
  };
  function catColor(c) {
    if (c.id && CAT_COLORS[c.id]) return CAT_COLORS[c.id];
    if (c.kind === 'free') return 'transparent';
    if (c.kind === 'buffer') return 'var(--faint)';
    let h = 0;
    for (const ch of c.name || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
    return `oklch(var(--agent-l) var(--agent-c) ${h})`;
  }

  // Utilization may come as a fraction (0.42) or a percentage (42).
  const pct = (u) => (u <= 1 ? u * 100 : u);

  function fmtWhen(v) {
    const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
    if (isNaN(d)) return String(v);
    const sameDay = d.toDateString() === new Date().toDateString();
    const time = d.toLocaleTimeString(CV.lang, { hour: '2-digit', minute: '2-digit' });
    return sameDay ? CV.t.atTime(time) : CV.t.onDayAtTime(d.toLocaleDateString(CV.lang, { weekday: 'short', day: 'numeric' }), time);
  }

  // The CLI's own aliases (default, sonnet, opus[1m], ...). With an LLM gateway in use, any other model in its list came
  // from the gateway; without one, such rows are pinned IDs from settings (availableModels, modelPicker).
  const isProxyModel = (m) => !/^(default|sonnet|opus|haiku|fable|opusplan|best)(\[[^\]]*\])?$/i.test(m.value);

  class Composer {
    constructor(app) {
      this.app = app;
      this.images = [];
      this.includeContext = true;
      this.todosCollapsed = false;
      this.root = el('div.composer-wrap');
      this.dock = el('div.perm-dock');
      this.todoSlot = el('div.todo-slot');
      this.chips = el('div.chips');
      this.input = el('textarea.input', { rows: 1, placeholder: CV.t.placeholder, 'aria-label': CV.t.placeholder, spellcheck: 'false' });
      this.sendBtn = el('button.send', { title: CV.t.send + ' (Enter)', 'aria-label': CV.t.send });
      this.modeBtn = el('button.mode-btn');
      this.modelBtn = el('button.model-btn');
      this.meta = el('span.meta');
      this.ctxLine = el('div.ctxline', { hidden: true });
      this.popup = el('div.popup', { hidden: true, role: 'listbox' });

      const box = el('div.composer',
        this.chips,
        el('div.input-row', this.input, this.sendBtn),
        el('div.footer', this.modeBtn, this.modelBtn, el('span.spacer'), this.meta,
          this.verifyBtn = el('button.icon-btn.verify-btn', { title: CV.t.verifyMenu, onclick: () => this.openVerifyMenu() }, icon('check')),
          el('button.icon-btn', { title: CV.t.gitButton, onclick: () => CV.gitDialog(this.app) }, icon('branch'))),
        this.ctxLine
      );
      this.box = box;
      box.append(this.popup);
      this.coldBar = el('div.cold-bar', { role: 'alert', hidden: true });
      this.root.append(this.todoSlot, this.dock, this.coldBar, box);

      this.input.addEventListener('input', () => { this.autosize(); this.updatePopup(); this.updateSend(); });
      this.input.addEventListener('keydown', (e) => this.onKey(e));
      this.input.addEventListener('paste', (e) => this.onPaste(e));
      this.input.addEventListener('blur', () => setTimeout(() => this.hidePopup(), 150));
      this.sendBtn.addEventListener('click', () => (this.isBusy() && !this.input.value.trim() ? this.session && this.session.interrupt() : this.submit()));
      this.modeBtn.addEventListener('click', () => this.openModeMenu());
      this.modelBtn.addEventListener('click', () => this.openModelMenu());
      box.addEventListener('dragover', (e) => e.preventDefault());
      box.addEventListener('drop', (e) => this.onDrop(e));
    }

    get session() { return this.app.current; }
    isBusy() { const s = this.session; return s && (s.status === 'busy' || s.status === 'waiting'); }

    bind(session) {
      this.renderAll();
      this.input.focus();
    }

    renderAll() {
      this.renderChips();
      this.renderMode();
      this.renderModel();
      this.renderMeta();
      this.renderDock();
      this.renderTodos();
      this.updateSend();
      this.renderVerifyBtn();
    }

    // ---------- Permission requests ----------
    renderDock() {
      clear(this.dock);
      const s = this.session;
      if (!s) return;
      const reqs = [...s.permissions.values()].sort((a, b) => a.at - b.at);
      this.cards = reqs.map((r) => CV.render.permissionCard(r, s));
      if (this.app.debugState) this.dock.append(CV.devloop.exceptionBanner(this.app.debugState, this.app));
      this.dock.append(...this.cards);
      this.box.classList.toggle('dimmed', reqs.length > 0);
      if (reqs.length && !this.input.value.trim()) {
        const btn = this.cards[0].querySelector('.btn-primary');
        if (btn && document.activeElement !== this.input) btn.focus();
      }
    }

    renderTodos() {
      clear(this.todoSlot);
      const s = this.session;
      if (!s || !s.todos || !s.todos.length) return;
      if (s.todos.every((t) => t.status === 'completed') && !s.turnStart) return;
      this.todoSlot.append(CV.render.todosPanel(s.todos, this.todosCollapsed, () => { this.todosCollapsed = !this.todosCollapsed; this.renderTodos(); }));
    }

    // ---------- Editor context ----------
    renderChips() {
      clear(this.chips);
      const ctx = this.app.editorContext;
      if (ctx && ctx.path) {
        const sel = ctx.selection && ctx.selection.text && ctx.selection.text.trim() ? ctx.selection : null;
        const label = sel ? CV.t.contextSelection(basename(ctx.path), sel.startLine, sel.endLine) : CV.t.contextFile(basename(ctx.path));
        const chip = el('button.ctx-chip' + (this.includeContext ? '' : '.off'), {
          title: (ctx.rel || ctx.path) + '\n' + (this.includeContext ? CV.t.contextIncluded : CV.t.contextExcluded),
          onclick: () => { this.includeContext = !this.includeContext; this.renderChips(); },
        }, icon(this.includeContext ? 'eye' : 'eyeOff'), el('span', label), sel ? el('span.ctx-sel', CV.t.lines(sel.endLine - sel.startLine + 1)) : null);
        this.chips.append(chip);
      }
      this.images.forEach((img, i) => {
        this.chips.append(el('span.img-chip', el('img', { src: img.preview, alt: CV.t.attachImage }),
          el('button.icon-btn', { title: CV.t.removeAttachment, onclick: () => { this.images.splice(i, 1); this.renderChips(); } }, icon('x'))));
      });
      this.chips.hidden = !this.chips.childNodes.length;
    }

    contextPayload() {
      const ctx = this.app.editorContext;
      if (!this.includeContext || !ctx || !ctx.path) return {};
      const sel = ctx.selection && ctx.selection.text && ctx.selection.text.trim() ? ctx.selection : null;
      const rel = ctx.rel || ctx.path;
      if (sel) {
        const lang = CV.md.langFromPath(ctx.path);
        return {
          contextText: CV.t.promptSelection(sel.startLine, sel.endLine, ctx.path, lang, sel.text),
          contextLabel: CV.t.contextSelection(rel, sel.startLine, sel.endLine),
        };
      }
      return {
        contextText: CV.t.promptOpenFile(ctx.path),
        contextLabel: null,
      };
    }

    async attachErrors() {
      let errs = [];
      try { errs = await CV.host.request('getErrors', {}); } catch {}
      if (!errs || !errs.length) { this.app.toast(CV.t.noErrors); return; }
      const text = CV.t.promptErrorList + '\n' + errs.slice(0, 50).map(CV.t.promptErrorItem).join('\n');
      this.insert((this.input.value.trim() ? '\n' : '') + text);
    }

    // ---------- Mode and model ----------
    renderMode() {
      const s = this.session;
      const mode = (s && s.permissionMode) || 'default';
      const info = CV.t.modes[mode] || { label: mode, hint: '' };
      clear(this.modeBtn);
      this.modeBtn.className = 'mode-btn mode-' + mode;
      this.modeBtn.title = info.hint + '\n' + CV.t.modeShortcut;
      this.modeBtn.append(el('span.mode-dot'), info.label);
    }

    availableModes() {
      return MODES.filter((m) => m !== 'bypassPermissions' || this.app.settings.allowBypass);
    }

    cycleMode() {
      const s = this.session;
      if (!s) return;
      const list = this.availableModes();
      const next = list[(list.indexOf(s.permissionMode) + 1) % list.length];
      s.setMode(next);
    }

    openModeMenu() {
      const s = this.session;
      if (!s) return;
      this.showMenu(this.modeBtn, this.availableModes().map((m) => ({
        label: CV.t.modes[m].label, hint: CV.t.modes[m].hint, active: s.permissionMode === m, cls: 'mode-' + m,
        run: () => s.setMode(m),
      })));
    }

    renderModel() {
      const s = this.session;
      clear(this.modelBtn);
      if (!s) return;
      const models = (s.init && s.init.models) || [];
      const cur = models.find((m) => m.value === (s.model || 'default'));
      // A gateway model has no useful short description ("From gateway"), so it is shown by name.
      const fromDesc = cur && cur.description && !isProxyModel(cur) ? cur.description.split('·')[0].trim() : '';
      const label = fromDesc || (cur && isProxyModel(cur) ? cur.displayName : '') || (cur ? cur.displayName.replace(/\s*\(.*\)$/, '') : s.model || (s.resolvedModel ? s.resolvedModel.replace(/^claude-/, '') : CV.t.model));
      this.modelBtn.append(label);
      this.modelBtn.title = CV.t.model + (s.resolvedModel ? `: ${s.resolvedModel}` : '');
    }

    openModelMenu() {
      const s = this.session;
      const models = (s && s.init && s.init.models) || [];
      if (!models.length) return;
      const entry = (m) => ({
        label: m.displayName, hint: m.description, active: (s.model || 'default') === m.value,
        run: async () => {
          if (!await s.setModel(m.value)) return; // refused: keep the saved default as it was
          this.app.settings.model = m.value;
          this.app.saveSettings();
        },
      });
      const host = this.app.gateway && this.app.gateway.host;
      const own = host ? models.filter((m) => !isProxyModel(m)) : models;
      const proxy = host ? models.filter(isProxyModel) : [];
      this.showMenu(this.modelBtn, own.map(entry).concat(proxy.length
        ? [{ sep: true }, { heading: CV.t.modelsProxyHost(host) }, ...proxy.map(entry)]
        : []));
    }

    // ---------- Extra context files (Context panel) ----------
    renderContextChip() {
      const info = this.app.contextInfo;
      clear(this.ctxLine);
      const tokens = info && info.startTokens ? info.startTokens : 0;
      this.ctxLine.hidden = !tokens;
      if (!tokens) return;
      const approx = '~' + (tokens >= 1000 ? (tokens / 1000).toFixed(1).replace(/\.0$/, '').replace('.', CV.lang === 'pt-PT' ? ',' : '.') + 'k' : String(tokens));
      this.ctxLine.append(
        el('span.fhint', CV.t.cxMeterHint),
        el('button.cx-meter', { title: CV.t.cxButton, onclick: () => CV.contextDialog(this.app) }, icon('book'), CV.t.cxMeter(approx)));
    }

    // ---------- Context and usage ----------
    renderMeta() {
      const s = this.session;
      clear(this.meta);
      if (!s) return;
      const f = s.contextFraction();
      const lvl = f == null ? 'none' : f < 0.6 ? 'ok' : f < 0.85 ? 'warn' : 'high';
      const ctxBtn = el('button.meter.lvl-' + lvl, {
        title: f == null ? CV.t.contextTitle : `${CV.t.contextTitle}: ${CV.t.contextOf(fmtTokens(s.contextTokens), fmtTokens(s.contextMax || 200000))}`,
        onclick: () => this.toggleUsage(),
      }, contextRing(f, 16), el('span.meter-val', f == null ? '—' : Math.round(f * 100) + '%'));
      this.meta.append(ctxBtn);
      // Way into the Overview where the user already looks for usage: the plan limit and what waits for the user.
      this.ovMeter = el('button.meter.ov-meter', { title: CV.t.ovOpen, 'aria-label': CV.t.ovOpen, onclick: () => this.app.setView('overview') });
      this._ovSignature = '';
      this.meta.append(this.ovMeter);
      this.renderOverviewMeter();
      if (s.cost) this.meta.append(el('button.meter', { title: CV.t.costTitle, onclick: () => this.toggleUsage() }, el('span.meter-val', fmtCost(s.cost))));
      const rl = s.rateLimit;
      if (rl && (rl.status === 'allowed_warning' || rl.status === 'rejected')) {
        this.meta.append(el('button.meter.lvl-' + (rl.status === 'rejected' ? 'high' : 'warn'), { title: CV.t.limitsTitle, onclick: () => this.toggleUsage() },
          el('span.meter-val', rl.utilization != null ? `${Math.round(pct(rl.utilization))}% ${CV.t.limitsTitle.toLowerCase()}` : CV.t.limitsTitle)));
      }
      if (this._usagePop) this.renderUsage();
    }

    renderOverviewMeter() {
      const b = this.ovMeter;
      if (!b || !b.isConnected) return;
      const app = this.app;
      const plan = CV.overview.plan(app);
      const needs = CV.overview.needs(app).length;
      // With a plan, the 5-hour limit; otherwise the icon alone (the session cost is already beside it).
      const value = plan && plan.five ? Math.round(plan.five.pct) + '%' : '';
      const lvl = plan && plan.five ? (plan.five.pct >= 95 ? 'high' : plan.five.pct >= 80 ? 'warn' : 'ok') : 'none';
      const signature = JSON.stringify([value, lvl, needs]);
      if (signature === this._ovSignature) return;
      this._ovSignature = signature;
      clear(b);
      b.className = 'meter ov-meter lvl-' + lvl;
      b.append(...[icon('gauge'), value ? el('span.meter-val', value) : null,
        needs ? el('span.vt-badge.wait', { title: CV.t.ovNeedsCount(needs) }, String(needs)) : null].filter(Boolean));
    }

    renderVerifyBtn() {
      const mode = this.app.settings.autoVerify || 'build';
      this.verifyBtn.classList.toggle('on', mode !== 'off');
      this.verifyBtn.title = `${CV.t.verifyMenu}: ${mode === 'off' ? CV.t.verifyOff : mode === 'buildTest' ? CV.t.verifyTestMode : CV.t.verifyBuildMode}`;
    }

    openVerifyMenu() {
      const app = this.app;
      const mode = app.settings.autoVerify || 'build';
      const set = (m) => { app.settings.autoVerify = m; app.saveSettings(); this.renderVerifyBtn(); };
      const s = this.session;
      this.showMenu(this.verifyBtn, [
        { label: CV.t.verifyOff, hint: CV.t.verifyOffHint, active: mode === 'off', run: () => set('off') },
        { label: CV.t.verifyBuildMode, hint: CV.t.verifyBuildModeHint, active: mode === 'build', run: () => set('build') },
        { label: CV.t.verifyTestMode, hint: CV.t.verifyTestModeHint, active: mode === 'buildTest', run: () => set('buildTest') },
        { sep: true },
        { label: CV.t.verifyNowBuild, cls: 'action', run: () => s && CV.devloop.verify(s, { mode: 'build', manual: true }) },
        { label: CV.t.verifyNowTests, cls: 'action', run: () => s && CV.devloop.verify(s, { mode: 'test', manual: true }) },
        { label: CV.t.verifyAttachErrors, cls: 'action', run: () => this.attachErrors() },
      ]);
    }

    toggleUsage() {
      if (this._usagePop) return this.closeUsage();
      const pop = el('div.usage-pop', { role: 'dialog', 'aria-label': CV.t.usageTitle, tabindex: '-1' });
      this.box.append(pop);
      this._usagePop = pop;
      this.renderUsage();
      pop.focus();
      if (this.session) this.session.refreshUsage();
      this.loadToolUsage();
      setTimeout(() => {
        this._usageClose = (e) => { if (!pop.contains(e.target) && !e.target.closest('.meter')) this.closeUsage(); };
        document.addEventListener('mousedown', this._usageClose);
      });
      pop.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); this.closeUsage(); this.input.focus(); } });
    }

    // Counters of the Visual Studio tools (calls, errors, text returned), kept by the host across sessions.
    async loadToolUsage() {
      try { this._toolUsage = await CV.host.request('toolUsage', {}); } catch { this._toolUsage = null; }
      if (this._usagePop) this.renderUsage();
    }

    async resetToolUsage() {
      try { await CV.host.request('toolUsageReset', {}); } catch {}
      return this.loadToolUsage();
    }

    closeUsage() {
      if (this._usagePop) { this._usagePop.remove(); this._usagePop = null; }
      if (this._usageClose) { document.removeEventListener('mousedown', this._usageClose); this._usageClose = null; }
    }

    renderUsage() {
      const pop = this._usagePop;
      const s = this.session;
      if (!pop || !s) return;
      clear(pop);
      const f = s.contextFraction();
      const max = s.contextMax || 200000;

      // Context: stacked bar by category (system, tools, memory, messages…)
      const ctx = el('section.up-sec');
      ctx.append(el('div.up-head', el('h3', CV.t.contextTitle), el('span.up-big', f == null ? '—' : Math.round(f * 100) + '%')));
      ctx.append(el('div.up-sub', CV.t.contextOf(fmtTokens(s.contextTokens || 0), fmtTokens(max))));
      const cats = ((s.contextUsage && s.contextUsage.categories) || []).filter((c) => !c.isDeferred && c.kind !== 'deferred' && c.tokens > 0);
      const bar = el('div.stack');
      const legend = el('div.legend');
      if (cats.length) {
        const total = s.contextUsage.maxTokens || max;
        for (const c of cats) {
          const seg = el('span.stack-seg.cat-' + (c.kind || 'used'), { style: { width: (c.tokens / total) * 100 + '%', background: catColor(c) }, title: `${c.name}: ${fmtTokens(c.tokens)}` });
          bar.append(seg);
          if (c.kind !== 'free') legend.append(el('div.leg', el('i', { style: { background: catColor(c) } }), el('span.leg-name', c.name), el('span.leg-val', fmtTokens(c.tokens))));
        }
      } else if (f != null) {
        bar.append(el('span.stack-seg', { style: { width: f * 100 + '%', background: 'var(--accent)' } }));
      }
      ctx.append(bar, legend, el('p.up-hint', CV.t.contextHint));
      pop.append(ctx);

      // Cost and tokens per model
      const sess = s.usage && s.usage.session;
      const models = (sess && sess.model_usage) || s.modelUsage;
      const cost = el('section.up-sec');
      cost.append(el('div.up-head', el('h3', CV.t.costTitle), el('span.up-big', s.cost ? fmtCost(s.cost) : '—')));
      const facts = el('div.facts');
      if (sess && sess.total_api_duration_ms) facts.append(el('span', `${CV.t.apiTime} `, el('b', CV.util.fmtDuration(sess.total_api_duration_ms))));
      if (sess && (sess.total_lines_added || sess.total_lines_removed)) facts.append(el('span', `${CV.t.linesChanged} `, el('b.add', '+' + (sess.total_lines_added || 0)), ' ', el('b.del', '−' + (sess.total_lines_removed || 0))));
      if (facts.childNodes.length) cost.append(facts);
      if (models && Object.keys(models).length) {
        const tbl = el('table.models', el('thead', el('tr', el('th', CV.t.byModel), el('th', CV.t.tokIn), el('th', CV.t.tokOut), el('th', CV.t.tokCacheRead), el('th', CV.t.tokCacheWrite), el('th', ''))));
        const tb = el('tbody');
        for (const [name, u] of Object.entries(models)) {
          tb.append(el('tr', el('td.mono', name.replace(/^claude-/, '')), el('td', fmtTokens(u.inputTokens)), el('td', fmtTokens(u.outputTokens)),
            el('td', fmtTokens(u.cacheReadInputTokens)), el('td', fmtTokens(u.cacheCreationInputTokens)), el('td', fmtCost(u.costUSD))));
        }
        tbl.append(tb);
        cost.append(el('div.models-wrap', tbl));
      } else if (!s.cost) cost.append(el('p.up-hint', CV.t.usageNoData));
      pop.append(cost);

      // Plan limits (only with a claude.ai login; not available through the API or a proxy)
      const rl = s.usage && s.usage.rate_limits_available && s.usage.rate_limits;
      if (rl && (rl.five_hour || rl.seven_day)) {
        const lim = el('section.up-sec', el('div.up-head', el('h3', CV.t.limitsTitle)));
        for (const [key, label] of [['five_hour', CV.t.limit5h], ['seven_day', CV.t.limit7d]]) {
          const w = rl[key];
          if (!w || w.utilization == null) continue;
          const p = w.utilization_precise != null ? w.utilization_precise : w.utilization; // get_usage reports 0-100
          lim.append(el('div.limit',
            el('div.limit-top', el('span', label), el('span.limit-val', Math.round(p) + '%')),
            el('div.limit-bar.lvl-' + (p < 60 ? 'ok' : p < 85 ? 'warn' : 'high'), el('span', { style: { width: Math.min(100, p) + '%' } })),
            w.resets_at ? el('div.limit-reset', CV.t.resetsAt(fmtWhen(w.resets_at))) : null));
        }
        pop.append(lim);
      }
      // Visual Studio tools: every tool is listed, including the ones Claude never calls.
      const tu = this._toolUsage;
      if (tu && tu.tools && CV.ideTools) {
        const rows = CV.ideTools.tools
          .map((t, i) => ({ i, label: CV.t.toolLabels[CV.ideTools.prefix + t.name] || t.name, u: tu.tools[t.name] || {} }))
          .sort((a, b) => (b.u.calls || 0) - (a.u.calls || 0) || a.i - b.i);
        const since = new Date(tu.since);
        const sec = el('section.up-sec', el('div.up-head', el('h3', CV.t.toolUsageTitle(isNaN(since) ? '' : since.toLocaleDateString())),
          el('button.link-btn', { onclick: () => this.resetToolUsage() }, CV.t.toolUsageReset)));
        const tbl = el('table.models', el('thead', el('tr', el('th', CV.t.toolUsageTool), el('th', CV.t.toolUsageCalls), el('th', CV.t.toolUsageErrors), el('th', CV.t.toolUsageReturned))));
        const tb = el('tbody');
        for (const r of rows) {
          const calls = r.u.calls || 0;
          tb.append(el('tr', el('td', r.label), el('td', String(calls)), el('td', r.u.errors ? String(r.u.errors) : '—'),
            el('td', calls ? '≈ ' + fmtTokens(Math.round((r.u.resultChars || 0) / 4)) : '—')));
        }
        tbl.append(tb);
        sec.append(el('div.models-wrap', tbl), el('p.up-hint', CV.t.toolUsageHint));
        pop.append(sec);
      }
      if (s.saved.tokens || s.blockedReads) {
        const parts = [];
        if (s.saved.outline) parts.push(CV.t.savedOutline(s.saved.outline));
        if (s.saved.refactor) parts.push(CV.t.savedRefactor(s.saved.refactor));
        if (s.blockedReads) parts.push(CV.t.savedBlocked(s.blockedReads));
        pop.append(el('section.up-sec.up-saved',
          el('div.up-head', el('h3', CV.t.savedTitle), el('span.up-big', s.saved.tokens ? '≈ ' + fmtTokens(s.saved.tokens) : '—')),
          el('div.up-sub', parts.join(' · ')),
          el('p.up-hint', CV.t.savedHint)));
      }
      pop.append(el('button.up-overview', { onclick: () => { this.closeUsage(); this.app.setView('overview'); } },
        icon('gauge'), el('span', CV.t.ovOpenAll), el('kbd', 'Ctrl+Shift+O')));
    }

    updateSend() {
      const busy = this.isBusy();
      const hasText = !!this.input.value.trim() || this.images.length;
      clear(this.sendBtn);
      const stopMode = busy && !hasText;
      this.sendBtn.classList.toggle('stop', stopMode);
      this.sendBtn.append(icon(stopMode ? 'stop' : 'send'));
      this.sendBtn.title = stopMode ? CV.t.stop + ' (Esc)' : CV.t.send + ' (Enter)';
      this.sendBtn.disabled = !busy && !hasText;
      this.input.placeholder = busy ? CV.t.placeholderBusy : CV.t.placeholder;
    }

    // ---------- Sending ----------
    submit() {
      const text = this.input.value.trim();
      if (!text && !this.images.length) return;
      const s = this.session;
      if (!s || s.status === 'exited' || s.status === 'error') { this.app.toast(CV.t.sessionInactive); return; }
      if (this.coldCache(s, text)) return;
      this.send(s, text);
    }

    send(s, text) {
      this.hideColdBar();
      const ctx = this.contextPayload();
      s.autoFixRounds = 0; // a message from the user resets the automatic fix counter
      s.sendUser(text, Object.assign({ images: this.images.slice() }, ctx));
      this.input.value = '';
      this.images = [];
      this.autosize();
      this.renderChips();
      this.updateSend();
    }

    /**
     * The prompt cache expired and the context is large: the next message re-reads all of it at the full rate.
     * Asks first (compact, send anyway, or stop asking in this session). Returns true while asking.
     */
    coldCache(s, text) {
      const limit = this.app.settings.coldCacheTokens == null ? 50000 : this.app.settings.coldCacheTokens;
      const cold = limit > 0 && !s.coldCacheOk && s.status === 'idle' && !text.startsWith('/')
        && s.cache && s.cache.reported && s.cacheLeft() === 0 && (s.contextTokens || 0) >= limit;
      if (!cold) return false;
      const ago = Math.max(1, Math.round((Date.now() - (s.cache.at + s.cache.ttl)) / 60000));
      clear(this.coldBar);
      this.coldBar.append(
        el('div.cold-text', el('b', CV.t.coldTitle(ago)), ' ', el('span', CV.t.coldBody(fmtTokens(s.contextTokens)))),
        el('div.cold-actions',
          el('button.btn.btn-small.btn-primary', { onclick: () => { s.sendUser('/compact'); this.send(s, text); } }, CV.t.coldCompact),
          el('button.btn.btn-small', { onclick: () => this.send(s, text) }, CV.t.coldSend),
          el('button.btn.btn-small.btn-ghost', { onclick: () => { s.coldCacheOk = true; this.send(s, text); } }, CV.t.coldNever)));
      this.coldBar.hidden = false;
      const primary = this.coldBar.querySelector('.btn-primary');
      if (primary) primary.focus();
      return true;
    }

    hideColdBar() {
      this.coldBar.hidden = true;
      clear(this.coldBar);
    }

    insert(text) {
      const i = this.input;
      const start = i.selectionStart, end = i.selectionEnd;
      i.value = i.value.slice(0, start) + text + i.value.slice(end);
      i.selectionStart = i.selectionEnd = start + text.length;
      i.focus();
      this.autosize();
      this.updateSend();
    }

    autosize() {
      const i = this.input;
      i.style.height = 'auto';
      i.style.height = Math.min(i.scrollHeight, 240) + 'px';
    }

    onKey(e) {
      if (!this.popup.hidden) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.movePopup(e.key === 'ArrowDown' ? 1 : -1); return; }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); this.acceptPopup(); return; }
        if (e.key === 'Escape') { e.preventDefault(); this.hidePopup(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); return; }
      if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); this.cycleMode(); return; }
      if (e.key === 'Escape' && this.isBusy()) { e.preventDefault(); this.session.interrupt(); }
    }

    onPaste(e) {
      const items = [...((e.clipboardData && e.clipboardData.items) || [])].filter((x) => x.type.startsWith('image/'));
      if (!items.length) return;
      e.preventDefault();
      items.forEach((it) => this.addImageFile(it.getAsFile()));
    }

    onDrop(e) {
      e.preventDefault();
      const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
      files.filter((f) => f.type.startsWith('image/')).forEach((f) => this.addImageFile(f));
      const text = e.dataTransfer.getData('text/plain');
      if (text && !files.length) this.insert(text.split(/\r?\n/).filter(Boolean).map((p) => '@' + p).join(' ') + ' ');
    }

    addImageFile(file) {
      if (!file) return;
      const r = new FileReader();
      r.onload = () => {
        const url = r.result;
        const m = /^data:(image\/[\w+.-]+);base64,(.*)$/.exec(url);
        if (!m) return;
        this.images.push({ mediaType: m[1], data: m[2], preview: url });
        this.renderChips();
        this.updateSend();
      };
      r.readAsDataURL(file);
    }

    // ---------- @files and /commands ----------
    tokenAtCaret() {
      const v = this.input.value, pos = this.input.selectionStart;
      const before = v.slice(0, pos);
      const m = /(^|\s)([@/])([^\s]*)$/.exec(before);
      if (!m) return null;
      if (m[2] === '/' && before.slice(0, before.length - m[3].length - 1).trim() !== '') return null; // slash commands only at the start
      return { trigger: m[2], query: m[3], start: pos - m[3].length - 1, end: pos };
    }

    updatePopup = debounce(async () => {
      const tok = this.tokenAtCaret();
      if (!tok) return this.hidePopup();
      let entries = [];
      if (tok.trigger === '/') {
        const s = this.session;
        const cmds = (s && s.init && s.init.commands) || [];
        const q = tok.query.toLowerCase();
        entries = cmds.filter((c) => c.name.toLowerCase().includes(q) && !c.name.startsWith('__'))
          .sort((a, b) => (a.name.toLowerCase().startsWith(q) ? 0 : 1) - (b.name.toLowerCase().startsWith(q) ? 0 : 1))
          .slice(0, 12)
          .map((c) => ({ label: '/' + c.name, hint: truncate(c.description || '', 90), value: '/' + c.name + ' ', icon: 'spark' }));
        this.popupTitle = CV.t.commands;
      } else {
        let files = [];
        try { files = await CV.host.request('searchFiles', { query: tok.query, cwd: this.session && this.session.cwd }, 8000); } catch {}
        const again = this.tokenAtCaret();
        if (!again || again.query !== tok.query) return;
        entries = (files || []).slice(0, 12).map((f) => ({ label: basename(f.rel || f.path), hint: f.rel || f.path, value: '@' + (f.rel || f.path).replace(/\\/g, '/') + ' ', icon: 'file' }));
        this.popupTitle = CV.t.files;
        if (!entries.length) entries = [{ label: CV.t.noFiles, disabled: true }];
      }
      this.popupTok = tok;
      this.showPopup(entries);
    }, 90);

    showPopup(entries) {
      this.popupEntries = entries;
      this.popupIndex = entries.findIndex((e) => !e.disabled);
      clear(this.popup);
      this.popup.append(el('div.popup-title', this.popupTitle || ''));
      entries.forEach((e, i) => {
        const row = el('div.popup-row' + (e.disabled ? '.disabled' : ''), { role: 'option', onmousedown: (ev) => { ev.preventDefault(); if (!e.disabled) { this.popupIndex = i; this.acceptPopup(); } } },
          e.icon ? icon(e.icon) : null, el('span.popup-label', e.label), e.hint ? el('span.popup-hint', e.hint) : null);
        this.popup.append(row);
      });
      this.popup.hidden = false;
      this.highlightPopup();
    }

    highlightPopup() {
      [...this.popup.querySelectorAll('.popup-row')].forEach((r, i) => r.classList.toggle('active', i === this.popupIndex));
      const a = this.popup.querySelector('.popup-row.active');
      if (a) a.scrollIntoView({ block: 'nearest' });
    }

    movePopup(d) {
      const n = this.popupEntries.length;
      if (!n) return;
      let i = this.popupIndex;
      for (let k = 0; k < n; k++) { i = (i + d + n) % n; if (!this.popupEntries[i].disabled) break; }
      this.popupIndex = i;
      this.highlightPopup();
    }

    acceptPopup() {
      const e = this.popupEntries && this.popupEntries[this.popupIndex];
      const tok = this.popupTok;
      if (!e || e.disabled || !tok) return this.hidePopup();
      const v = this.input.value;
      this.input.value = v.slice(0, tok.start) + e.value + v.slice(tok.end);
      const pos = tok.start + e.value.length;
      this.input.selectionStart = this.input.selectionEnd = pos;
      this.hidePopup();
      this.input.focus();
      this.updateSend();
    }

    hidePopup() { this.popup.hidden = true; this.popupEntries = []; }

    // Generic menu anchored to a button.
    showMenu(anchor, entries) {
      this.closeMenu();
      const menu = el('div.menu', { role: 'menu' });
      entries.forEach((e) => {
        if (e.sep) { menu.append(el('div.menu-sep')); return; }
        if (e.heading) { menu.append(el('div.menu-head', e.heading)); return; }
        menu.append(el('button.menu-item' + (e.active ? '.active' : '') + (e.cls ? '.' + e.cls : ''), {
          role: 'menuitemradio', 'aria-checked': String(!!e.active), disabled: !!e.disabled, title: e.disabled && e.hint ? e.hint : null,
          onclick: () => { this.closeMenu(); e.run(); },
        }, el('span.mode-dot'), el('span.menu-text', el('span.menu-label', e.label), e.hint ? el('span.menu-hint', e.hint) : null), e.active ? icon('check') : null));
      });
      document.body.append(menu);
      const r = anchor.getBoundingClientRect();
      menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
      menu.style.bottom = window.innerHeight - r.top + 6 + 'px';
      this._menu = menu;
      const first = menu.querySelector('.menu-item.active') || menu.querySelector('.menu-item:not(:disabled)');
      if (first) first.focus();
      setTimeout(() => {
        this._menuClose = (ev) => { if (!menu.contains(ev.target)) this.closeMenu(); };
        document.addEventListener('mousedown', this._menuClose);
        menu.addEventListener('keydown', (ev) => {
          const items = [...menu.querySelectorAll('.menu-item:not(:disabled)')];
          const i = items.indexOf(document.activeElement);
          if (ev.key === 'Escape') { this.closeMenu(); anchor.focus(); }
          if (ev.key === 'ArrowDown') { ev.preventDefault(); items[(i + 1) % items.length].focus(); }
          if (ev.key === 'ArrowUp') { ev.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
        });
      });
    }

    closeMenu() {
      if (this._menu) { this._menu.remove(); this._menu = null; }
      if (this._menuClose) { document.removeEventListener('mousedown', this._menuClose); this._menuClose = null; }
    }
  }

  CV.Composer = Composer;
  CV.Composer.isProxyModel = isProxyModel;
})();
