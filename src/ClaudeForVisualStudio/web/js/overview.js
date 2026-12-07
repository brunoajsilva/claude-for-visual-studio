// Overview: what is going on across every session (limits or cost, what needs the user, sessions,
// timeline, what is coming up), plus the one-line Pulse strip above the chat and the VS status bar text.
(function () {
  const { el, icon, clear, fmtDuration, fmtTokens, fmtCost, toolSummary, toolLabel, truncate, debounce } = CV.util;
  const O = (CV.overview = {});

  const HOUR = 3600000;
  const FIVE_HOURS = 5 * HOUR;
  const SEVEN_DAYS = 7 * 24 * HOUR;
  const MAX_RENEWALS = 3;               // keep warm gives up after this many renewals without a message
  const HEADS_UP_MIN_TOKENS = 30000;    // smaller conversations are cheap to cache again
  const SPEND_DAYS = 62;                // days of spend kept for the budgets
  const WINDOWS = [15 * 60000, 30 * 60000, 0]; // timeline: last 15 min, 30 min, everything
  const EDIT_TOOLS = /^(Edit|MultiEdit|Write|NotebookEdit)$/;

  O.MAX_RENEWALS = MAX_RENEWALS;

  // How long before expiry the cache is renewed (keep warm) and the user is warned.
  const renewMargin = (ttl) => (ttl >= HOUR ? 240000 : 45000);

  const pad = (n) => String(n).padStart(2, '0');
  const clock = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const when = (ms) => (ms - Date.now() < 20 * HOUR ? clock(ms) : `${new Date(ms).toLocaleDateString(CV.lang, { weekday: 'short' })} ${clock(ms)}`);
  const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const level = (p) => (p < 60 ? 'ok' : p < 85 ? 'warn' : 'high');

  function countdown(ms) {
    if (ms >= 5 * 60000) return CV.t.ovMinutes(Math.round(ms / 60000));
    const s = Math.ceil(ms / 1000);
    return `${Math.floor(s / 60)}:${pad(s % 60)}`;
  }

  // ---------- Billing: plan limits or money ----------
  // Latest plan windows reported by any session: get_usage (0-100) or rate_limit_event (0-1).
  O.plan = function (app) {
    let best = null;
    for (const s of app.sessions) {
      const u = s.usage;
      if (u && u.rate_limits_available && u.rate_limits && (!best || s.usageAt > best.at)) {
        const read = (w) => (w && w.utilization != null
          ? { pct: w.utilization_precise != null ? w.utilization_precise : w.utilization, resetsAt: Date.parse(w.resets_at) || null }
          : null);
        best = { at: s.usageAt, five: read(u.rate_limits.five_hour), seven: read(u.rate_limits.seven_day) };
      }
      const e = s.rateLimit && s.rateLimit.unifiedWindows;
      if (e && (!best || s.rateLimitAt > best.at)) {
        const read = (w) => (w && w.utilization != null ? { pct: w.utilization * 100, resetsAt: w.resetsAt * 1000 } : null);
        best = { at: s.rateLimitAt, five: read(e.five_hour), seven: read(e.seven_day) };
      }
    }
    return best && (best.five || best.seven) ? best : null;
  };

  O.billing = function (app) {
    if (O.plan(app)) return 'subscription';
    if (app.gateway) return 'proxy';
    return app.sessions.some((s) => s.usage) ? 'api' : null;
  };

  // Where the window ends up if the average pace since it opened continues. Null until enough of it passed.
  O.projection = function (pct, resetsAt, length, minElapsed) {
    if (!resetsAt) return null;
    const elapsed = length - (resetsAt - Date.now());
    if (elapsed < minElapsed || elapsed > length) return null;
    return (pct / elapsed) * length;
  };

  const saveSoon = debounce((app) => app.saveSettings(), 3000);

  O.addSpend = function (app, usd) {
    const spend = Object.assign({}, app.settings.spend);
    spend[dayKey()] = (spend[dayKey()] || 0) + usd;
    const oldest = dayKey(new Date(Date.now() - SPEND_DAYS * 24 * HOUR));
    for (const k of Object.keys(spend)) if (k < oldest) delete spend[k];
    app.settings.spend = spend;
    saveSoon(app);
  };

  O.spent = function (app) {
    const spend = app.settings.spend || {};
    const month = dayKey().slice(0, 7);
    return {
      today: spend[dayKey()] || 0,
      month: Object.entries(spend).reduce((n, [k, v]) => (k.startsWith(month) ? n + v : n), 0),
    };
  };

  const costUnknown = (s) => Object.values(s.allModelUsage()).some((u) => u.costBasis === 'unknown');
  const money = (app, s) => (s.cost ? (app.gateway || costUnknown(s) ? '≈ ' : '') + fmtCost(s.cost) : '—');

  // ---------- What needs the user ----------
  O.needs = function (app) {
    const out = [];
    for (const s of app.sessions) {
      for (const req of s.permissions.values()) out.push({ kind: req.kind, session: s, req, at: req.at });
      const verify = findLast(s.items, (i) => i.kind === 'verify' || i.kind === 'user');
      if (verify && verify.kind === 'verify' && verify.status === 'fail' && verify.canSend) out.push({ kind: 'build', session: s, item: verify, at: verify.endedAt });
      if (s.status === 'exited' || s.status === 'error') out.push({ kind: 'exited', session: s, at: s.lastEventAt });
    }
    return out.sort((a, b) => a.at - b.at);
  };

  /** 'wait' when something needs the user, 'warn' for a limit at 80% or a cache about to expire, else null. */
  O.alert = function (app) {
    if (O.needs(app).length) return 'wait';
    const plan = O.plan(app);
    if (plan && [plan.five, plan.seven].some((w) => w && w.pct >= 80)) return 'warn';
    if (app.sessions.some((s) => s.headsUp && s.status === 'idle' && s.cacheLeft() && s._warnedFor === s.cache.at)) return 'warn';
    return null;
  };

  // Last transcript item that matches, without copying the transcript (this runs every second).
  function findLast(items, test) {
    for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return items[i];
    return null;
  }

  const isWorking = (s) => s.status === 'busy' || (s.status === 'idle' && s.backgroundAgents().length > 0);

  // Files edited by more than one open session (worktrees compare by their path inside the repository).
  O.collisions = function (app) {
    const owners = new Map();
    for (const s of app.sessions) for (const [key, path] of s.files) {
      if (!owners.has(key)) owners.set(key, { path, sessions: [] });
      owners.get(key).sessions.push(s);
    }
    const out = new Map();
    for (const { path, sessions } of owners.values()) {
      if (sessions.length < 2) continue;
      for (const s of sessions) {
        if (!out.has(s)) out.set(s, []);
        out.get(s).push({ path, other: sessions.find((x) => x !== s) });
      }
    }
    return out;
  };

  function activity(s) {
    if (s.permissions.size) {
      const req = s.permissions.values().next().value;
      return `${CV.t.waiting}: ${toolLabel(req.toolName)} ${toolSummary(req.toolName, req.input, s.cwd)}`;
    }
    if (s.status === 'exited' || s.status === 'error') return CV.t.exited;
    const running = [...s.agents.values()].filter((a) => a.status === 'running').length;
    if (running) return CV.t.agentsRunning(running);
    const last = s.mainTicks.length ? s.tools.get(s.mainTicks[s.mainTicks.length - 1].id) : null;
    if (last && (s.status === 'busy' || last.status === 'running')) return `${toolLabel(last.name)} ${toolSummary(last.name, last.input, s.cwd)}`;
    if (s.status === 'busy') return CV.t.thinking + '…';
    const text = findLast(s.items, (i) => i.kind === 'text');
    return text ? CV.util.firstLine(text.text).replace(/^[#>\-\s]+|[`*]/g, '') : CV.t.idle;
  }

  function statusLabel(s) {
    if (s.status === 'waiting') return CV.t.waiting;
    if (isWorking(s)) return CV.t.running;
    if (s.status === 'exited' || s.status === 'error') return CV.t.exited;
    return CV.t.idle;
  }

  const urgency = (s) => (s.status === 'waiting' ? 0 : isWorking(s) ? 1 : s.status === 'exited' || s.status === 'error' ? 4 : s.cacheLeft() ? 2 : 3);

  // ---------- Heartbeat: keep warm, expiry heads-up and the status bar ----------
  O.heartbeat = function (app) {
    const now = Date.now();
    for (const s of app.sessions) {
      const left = s.cacheLeft(now);
      if (!left || s.status !== 'idle') continue;
      if (left > renewMargin(s.cache.ttl)) continue;
      if (s.keepWarm) {
        if (s.renewals < MAX_RENEWALS) s.renewCache();
      } else if (s.cache.ttl >= HOUR && s.contextTokens >= HEADS_UP_MIN_TOKENS && s._warnedFor !== s.cache.at) {
        s._warnedFor = s.cache.at;
        s.headsUp = true;
        app.notify(CV.t.ovCacheExpiring(countdown(left)), s.title);
      }
    }

    const needs = O.needs(app).length;
    const working = app.sessions.filter(isWorking).length;
    const text = needs || working ? CV.t.ovStatusBar(working, needs) : '';
    if (text !== (app._statusText || '')) {
      CV.host.send('statusBar', { text });
      app._statusText = text;
    }
  };

  // ---------- Pulse strip (above the chat) ----------
  O.Strip = class {
    constructor(app) {
      this.app = app;
      this.root = el('div.pulse-strip', { hidden: true });
      this._signature = '';
    }

    update() {
      const app = this.app;
      const s = app.current;
      const needs = O.needs(app).length;
      const working = app.sessions.filter(isWorking).length;
      const left = s ? s.cacheLeft() : null;
      const context = s ? s.contextFraction() : null;
      const plan = O.plan(app);
      const today = O.spent(app).today;
      const warnings = app.sessions.filter((x) => x.headsUp && x.status === 'idle' && x.cacheLeft() && x._warnedFor === x.cache.at);

      const parts = [];
      if (working) parts.push(['', CV.t.ovWorking(working)]);
      if (left != null) parts.push([left && left < renewMargin(s.cache.ttl) ? 'warn' : '', left ? CV.t.ovCacheLeft(countdown(left)) : CV.t.ovCacheCold]);
      if (context != null) parts.push([level(context * 100) === 'ok' ? '' : 'warn', CV.t.ovContextShort(Math.round(context * 100))]);
      if (plan && plan.five) parts.push([level(plan.five.pct) === 'ok' ? '' : 'warn', CV.t.ovFiveShort(Math.round(plan.five.pct))]);
      else if (today) parts.push(['', CV.t.ovTodayShort((app.gateway ? '≈ ' : '') + fmtCost(today))]);

      // Rebuild only when something visible changed, so buttons keep their focus.
      const signature = JSON.stringify([needs, parts, warnings.map((x) => [x.id, countdown(x.cacheLeft())])]);
      if (signature === this._signature) return;
      this._signature = signature;
      clear(this.root);
      this.root.hidden = app.view !== 'chat' || (!parts.length && !needs && !warnings.length);
      if (parts.length || needs) {
        this.root.append(el('button.pulse-line', { onclick: () => app.setView('overview'), title: CV.t.ovOpen },
          needs ? el('span.pulse-need', CV.t.ovNeedsCount(needs)) : null,
          ...parts.map(([cls, text]) => el('span' + (cls ? '.' + cls : ''), text)),
          el('span.pulse-open', CV.t.overview, icon('chevron'))));
      }
      for (const x of warnings) {
        const done = () => { x.headsUp = false; this.refresh(); };
        this.root.append(el('div.pulse-warning', { role: 'status' },
          el('span', el('b', x.title), ': ', CV.t.ovCacheWarning(countdown(x.cacheLeft()), fmtTokens(x.contextTokens))),
          el('span.pulse-actions',
            el('button.btn.btn-small.btn-primary', { onclick: () => { done(); x.renewCache(); } }, CV.t.ovRenewNow),
            el('button.btn.btn-small', { onclick: () => { x.keepWarm = true; done(); x.renewCache(); } }, CV.t.ovKeepWarm),
            el('button.btn.btn-small', { onclick: done }, CV.t.ovDismiss))));
      }
    }

    refresh() {
      this._signature = '';
      this.update();
    }
  };

  // ---------- The Overview view ----------
  O.View = class {
    constructor(app) {
      this.app = app;
      this.root = el('div.overview', { hidden: true });
      this.window = WINDOWS[1];
      this.editingBudget = false;
      this.visible = false;
      this._raf = null;
      this._renderedAt = 0;
    }

    mount(parent) { parent.append(this.root); }

    invalidate() {
      if (!this.visible || this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = null; if (this.visible) this.render(); });
    }

    // Once a second: countdowns move in place; the timeline is redrawn every few seconds while something runs.
    tick() {
      if (!this.visible) return;
      const live = this.app.sessions.some((s) => s.turnStart || s.permissions.size);
      if (live && Date.now() - this._renderedAt > 4000) return this.render();
      for (const node of this.root.querySelectorAll('[data-cache]')) {
        const s = this.app.byId(node.dataset.cache);
        if (s) this.fillCache(node, s);
      }
    }

    render() {
      if (this.editingBudget && this.root.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
      this._renderedAt = Date.now();
      const focused = this.root.contains(document.activeElement) ? document.activeElement.dataset.key : null;
      const top = this.root.scrollTop;
      clear(this.root);
      this.root.append(el('div.ov-body', this.pulse(), this.needsSection(), this.sessionsSection(), this.timelineSection(), this.comingSection()));
      this.root.scrollTop = top;
      if (focused) {
        const again = [...this.root.querySelectorAll('[data-key]')].find((n) => n.dataset.key === focused);
        if (again) again.focus();
      }
    }

    head(title, note, ...actions) {
      return el('div.ov-head', el('h2', title), note ? el('span.ov-note', note) : null, el('span.spacer'), ...actions);
    }

    tile(label, value, fraction, note, opts = {}) {
      const bar = fraction == null ? null : el('div.ov-bar.lvl-' + (opts.level || level(fraction)),
        opts.projected != null ? el('i.proj', { style: { width: Math.min(100, opts.projected) + '%' } }) : null,
        el('i', { style: { width: Math.min(100, fraction) + '%' } }));
      return el('div.ov-tile' + (opts.wide ? '.wide' : ''),
        el('div.ov-k', label),
        el('div.ov-v' + (opts.quiet ? '.quiet' : ''), value),
        bar,
        note ? el('div.ov-s' + (opts.warn ? '.warn' : ''), note) : null);
    }

    planTile(label, w, length, minElapsed) {
      const projected = O.projection(w.pct, w.resetsAt, length, minElapsed);
      const notes = [];
      if (projected != null) notes.push(projected >= 100 ? CV.t.ovHitsLimit : CV.t.ovProjected(Math.round(projected)));
      if (w.resetsAt) notes.push(CV.t.resetsAt(when(w.resetsAt)));
      return this.tile(label, Math.round(w.pct) + '%', w.pct, notes.join(' · '), { projected, warn: projected != null && projected >= 85 });
    }

    pulse() {
      const app = this.app;
      const mode = O.billing(app);
      const box = el('section.ov-pulse');
      const spent = O.spent(app);
      const approx = mode === 'proxy' ? '≈ ' : '';

      const totals = { read: 0, all: 0, lines: [0, 0], files: new Set() };
      for (const s of app.sessions) {
        for (const u of Object.values(s.allModelUsage())) {
          totals.read += u.cacheReadInputTokens || 0;
          totals.all += (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0) + (u.inputTokens || 0);
        }
        const session = s.usage && s.usage.session;
        if (session) { totals.lines[0] += session.total_lines_added || 0; totals.lines[1] += session.total_lines_removed || 0; }
        for (const key of s.files.keys()) totals.files.add(key);
      }
      const edits = totals.files.size ? `+${totals.lines[0]} −${totals.lines[1]} · ${CV.t.ovFiles(totals.files.size)}` : '';
      const cacheTile = () => {
        if (totals.read) {
          const hits = Math.round((totals.read / totals.all) * 100);
          return this.tile(CV.t.ovPromptCache, CV.t.ovHits(hits), hits, CV.t.ovCacheRead(fmtTokens(totals.read)), { level: 'ok' });
        }
        return totals.all ? this.tile(CV.t.ovPromptCache, CV.t.ovNotReported, null, CV.t.ovNoCacheFields, { quiet: true }) : null;
      };

      if (mode === 'subscription') {
        const plan = O.plan(app);
        if (plan.five) box.append(this.planTile(CV.t.ovPlanFive, plan.five, FIVE_HOURS, 15 * 60000));
        if (plan.seven) box.append(this.planTile(CV.t.ovPlanSeven, plan.seven, SEVEN_DAYS, 12 * HOUR));
        box.append(this.tile(CV.t.ovToday, fmtCost(spent.today), null, [CV.t.ovNotBilled, edits].filter(Boolean).join(' · ')));
      } else {
        const daily = Number(app.settings.budgetDaily) || 0;
        const monthly = Number(app.settings.budgetMonthly) || 0;
        const dayPct = daily ? (spent.today / daily) * 100 : null;
        box.append(this.tile(mode === 'proxy' ? CV.t.ovTodayEstimated : CV.t.ovToday, approx + fmtCost(spent.today), dayPct,
          [daily ? CV.t.ovOfBudget(fmtCost(daily)) : '', edits].filter(Boolean).join(' · ')));
        const now = new Date();
        const days = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const projected = spent.month && now.getDate() >= 3 ? (spent.month / now.getDate()) * days : null;
        box.append(this.tile(CV.t.ovMonth, approx + fmtCost(spent.month), monthly ? (spent.month / monthly) * 100 : null,
          [monthly ? CV.t.ovOfBudget(fmtCost(monthly)) : '', projected != null ? CV.t.ovMonthEnd(fmtCost(projected)) : ''].filter(Boolean).join(' · '),
          { projected: monthly && projected != null ? (projected / monthly) * 100 : null, warn: !!monthly && projected > monthly }));
        if (mode === 'proxy') box.append(this.tile(CV.t.ovQuota, CV.t.ovNotReported, null, CV.t.ovViaProxy(app.gateway.host), { quiet: true }));
      }
      const cache = cacheTile();
      if (cache) box.append(cache);

      const footer = el('div.ov-billing');
      if (mode === 'api' || mode === 'proxy') {
        if (app.sessions.some(costUnknown)) footer.append(el('span.ov-note', CV.t.ovUnknownPrice));
        if (this.editingBudget) footer.append(this.budgetForm());
        else footer.append(el('button.link-btn', { 'data-key': 'budget', onclick: () => { this.editingBudget = true; this.render(); } }, CV.t.ovEditBudget));
      }
      return el('div', box, footer);
    }

    budgetForm() {
      const app = this.app;
      const field = (key, label) => {
        const input = el('input', { type: 'number', min: '0', step: '1', id: 'ov-' + key, 'data-key': key });
        input.value = app.settings[key] || '';
        return [el('label', { for: 'ov-' + key }, label), input];
      };
      const [dayLabel, day] = field('budgetDaily', CV.t.ovBudgetDaily);
      const [monthLabel, month] = field('budgetMonthly', CV.t.ovBudgetMonthly);
      const save = (e) => {
        e.preventDefault();
        app.settings.budgetDaily = Number(day.value) > 0 ? Number(day.value) : null;
        app.settings.budgetMonthly = Number(month.value) > 0 ? Number(month.value) : null;
        app.saveSettings();
        this.editingBudget = false;
        document.activeElement.blur();
        this.render();
      };
      return el('form.ov-budget', { onsubmit: save }, dayLabel, day, monthLabel, month,
        el('button.btn.btn-small.btn-primary', { type: 'submit' }, CV.t.ovSave));
    }

    // ---------- Needs you ----------
    needsSection() {
      const needs = O.needs(this.app);
      const box = el('section', this.head(CV.t.ovNeedsYou, needs.length ? String(needs.length) : ''));
      if (!needs.length) box.append(el('div.ov-empty', CV.t.ovNothingWaits));
      for (const n of needs) box.append(this.needRow(n));
      return box;
    }

    needRow(n) {
      const { session: s, req } = n;
      const open = () => this.app.selectSession(s, 'chat');
      const button = (label, run, primary, key) => el('button.btn.btn-small' + (primary ? '.btn-primary' : ''),
        { 'data-key': `${s.id}:${key}:${req ? req.requestId : n.kind}`, onclick: () => { run(); this.invalidate(); } }, label);
      let what, detail = '', actions;
      if (n.kind === 'permission') {
        what = toolLabel(req.toolName);
        // The command itself, not Claude's description of it: this is what gets approved.
        detail = req.input.command || req.input.expression || toolSummary(req.toolName, req.input, s.cwd);
        const review = EDIT_TOOLS.test(req.toolName);
        actions = [
          review ? button(CV.t.ovReview, open, true, 'review') : null,
          button(CV.t.allow, () => s.allow(req), !review, 'allow'),
          button(CV.t.allowAlways, () => s.allow(req, { always: true }), false, 'always'),
          button(CV.t.deny, () => s.deny(req), false, 'deny'),
          review ? null : button(CV.t.ovOpenSession, open, false, 'open'),
        ];
      } else if (n.kind === 'question' || n.kind === 'plan') {
        what = n.kind === 'plan' ? CV.t.ovPlanReady : CV.t.ovQuestion;
        detail = n.kind === 'question' ? toolSummary(req.toolName, req.input, s.cwd) : CV.util.firstLine(req.input.plan || '');
        actions = [button(n.kind === 'plan' ? CV.t.ovReview : CV.t.ovAnswer, open, true, 'review')];
      } else if (n.kind === 'build') {
        what = n.item.phase === 'tests' ? CV.t.ovTestsFailed : CV.t.ovBuildFailed;
        detail = CV.util.firstLine(n.item.failText);
        actions = [
          button(CV.t.verifySend, () => { n.item.canSend = false; s.emit('update', n.item); s.sendUser(CV.devloop.fixPrompt(n.item), {}); }, true, 'send'),
          button(CV.t.ovOpenSession, open, false, 'open'),
        ];
      } else {
        what = CV.t.processExited(s.exitCode == null ? '?' : s.exitCode);
        actions = [button(CV.t.restart, () => s.restart(), true, 'restart'), button(CV.t.ovOpenSession, open, false, 'open')];
      }
      return el('div.ov-need' + (n.kind === 'build' || n.kind === 'exited' ? '.bad' : ''), { style: { '--h': String(s.hue) } },
        el('span.dot'),
        el('div.ov-what',
          el('div', el('b', s.title), ' · ', what, el('span.ov-note', ' · ' + CV.util.fmtAgo(n.at))),
          detail ? el('pre.ov-detail', detail) : null),
        el('div.ov-actions', ...actions));
    }

    // ---------- Sessions ----------
    sessionsSection() {
      const app = this.app;
      const collisions = O.collisions(app);
      const sessions = [...app.sessions].sort((a, b) => urgency(a) - urgency(b));
      return el('section',
        this.head(CV.t.ovSessions, String(sessions.length),
          el('button.btn.btn-small', { 'data-key': 'new', onclick: () => app.newSession() }, CV.t.newSession),
          el('button.btn.btn-small', { 'data-key': 'newwt', onclick: () => app.newWorktreeSession() }, CV.t.ovWorktree)),
        el('div.ov-cards', ...sessions.map((s) => this.card(s, collisions.get(s)))));
    }

    fillCache(node, s) {
      const left = s.cacheLeft();
      const c = s.cache;
      clear(node);
      const fraction = left == null ? 0 : left / c.ttl;
      const state = left == null ? 'unknown' : !left ? 'cold' : left < renewMargin(c.ttl) ? 'high' : fraction < 0.3 ? 'warn' : 'ok';
      const title = left == null ? CV.t.ovCacheUnknown : left ? CV.t.ovLeft(countdown(left)) : CV.t.ovCacheColdTitle;
      let note = '';
      if (left == null) note = c ? CV.t.ovNoCacheFields : CV.t.ovNoCallYet;
      else if (!left) note = CV.t.ovRewrite(fmtTokens(s.contextTokens));
      else note = [c.ttl >= HOUR ? CV.t.ovTtlHour : CV.t.ovTtlFive, CV.t.ovHitsShort(Math.round((c.read / Math.max(1, c.read + c.write + c.input)) * 100))].join(' · ');
      node.append(
        el('span.ov-ring.ring-' + state, { style: { '--p': String(Math.round(fraction * 100)) } }),
        el('div', el('div.ov-cache-title', title), el('div.ov-s', note)));
    }

    card(s, collisions) {
      const app = this.app;
      const fraction = s.contextFraction();
      const compact = s.compactAt();
      const max = s.contextMax || 200000;
      const assumed = !!(s.contextUsage && s.contextUsage.autocompactSource === 'unknown-model');
      const usage = s.usage && s.usage.session;
      const cache = el('div.ov-cache', { 'data-cache': s.id });
      this.fillCache(cache, s);
      const warmNote = s.keepWarmError ? CV.t.ovKeepWarmFailed
        : s.keepWarm ? CV.t.ovRenewed(s.renewals, MAX_RENEWALS) : '';

      return el('article.ov-card', { style: { '--h': String(s.hue) } },
        el('div.ov-card-top',
          el('button.ov-title', { 'data-key': s.id + ':title', onclick: () => app.selectSession(s, 'chat'), title: s.title }, el('span.dot'), el('span', s.title)),
          el('span.ov-state' + (s.status === 'waiting' ? '.warn' : ''), statusLabel(s) + (s.turnStart ? ' · ' + fmtDuration(Date.now() - s.turnStart) : ''))),
        el('div.ov-s', [(s.resolvedModel || s.model || '').replace(/^claude-/, ''), s.worktree ? '⎇ ' + s.worktree.branch : ''].filter(Boolean).join(' · ')),
        el('div.ov-now', { title: activity(s) }, truncate(activity(s), 120)),
        cache,
        el('div',
          el('div.ov-mini', el('span', CV.t.contextTitle, ' ', el('b', fraction == null ? '—' : (assumed ? '≈ ' : '') + Math.round(fraction * 100) + '%')),
            el('span', fraction == null ? '' : CV.t.contextOf(fmtTokens(s.contextTokens), fmtTokens(max)) + (assumed ? ' ' + CV.t.ovAssumed : ''))),
          el('div.ov-bar.lvl-' + level((fraction || 0) * 100),
            el('i', { style: { width: (fraction || 0) * 100 + '%' } }),
            compact ? el('b', { style: { left: (compact / max) * 100 + '%' }, title: CV.t.ovCompactsAt(fmtTokens(compact)) }) : null)),
        collisions ? el('div.ov-flag', icon('warn'), el('span', CV.t.ovCollision(collisions[0].path, collisions[0].other.title, collisions.length - 1))) : null,
        el('div.ov-foot',
          el('span', money(app, s)),
          usage ? el('span', el('b.add', '+' + (usage.total_lines_added || 0)), ' ', el('b.del', '−' + (usage.total_lines_removed || 0))) : null,
          s.files.size ? el('span', CV.t.ovFiles(s.files.size)) : null,
          el('span.spacer'),
          s.cacheLeft() == null ? null : el('label.ov-warm', { title: CV.t.ovKeepWarmHint(MAX_RENEWALS) },
            el('input', {
              type: 'checkbox', 'data-key': s.id + ':warm', checked: s.keepWarm,
              onchange: (e) => { s.keepWarm = e.target.checked; s.renewals = 0; s.keepWarmError = false; this.invalidate(); },
            }),
            CV.t.ovKeepWarm)),
        warmNote ? el('div.ov-s', warmNote) : null);
    }

    // ---------- Timeline ----------
    timelineSection() {
      const app = this.app;
      const now = Date.now();
      const live = app.sessions.some((s) => s.turnStart || s.permissions.size || s.backgroundAgents().length);
      const stamps = [];
      for (const s of app.sessions) {
        if (s.mainTicks.length) stamps.push(s.mainTicks[0].at, s.mainTicks[s.mainTicks.length - 1].at);
        for (const a of s.agents.values()) stamps.push(a.startedAt, a.endedAt || a.startedAt);
      }
      const labels = [CV.t.ovLast15, CV.t.ovLast30, CV.t.ovAll];
      const picker = el('div.ov-seg', ...WINDOWS.map((w, i) => el('button' + (this.window === w ? '.on' : ''),
        { 'data-key': 'window' + i, 'aria-pressed': String(this.window === w), onclick: () => { this.window = w; this.render(); } }, labels[i])));
      const agents = app.sessions.reduce((n, s) => n + s.agents.size, 0);
      const running = app.sessions.reduce((n, s) => n + [...s.agents.values()].filter((a) => a.status === 'running').length, 0);
      const box = el('section', this.head(CV.t.ovTimeline, agents ? [CV.t.agentsRunning(running), CV.t.agentsDone(agents - running)].join(' · ') : '', picker));
      if (!stamps.length) { box.append(el('div.ov-empty', CV.t.ovNoActivity)); return box; }

      const t1 = live ? now : Math.max(...stamps);
      // The window is a maximum: a few seconds of work still fill the width.
      const first = Math.min(...stamps);
      const t0 = Math.min(t1 - 60000, this.window ? Math.max(first, t1 - this.window) : first);
      const span = t1 - t0;
      const pos = (t) => Math.min(100, Math.max(0, ((t - t0) / span) * 100));
      const inside = (from, to) => to >= t0 && from <= t1;

      const row = (opts) => {
        const track = el('div.track');
        if (inside(opts.from, opts.to)) track.append(el('div.track-bar.bar-' + opts.state, { style: { left: pos(opts.from) + '%', width: Math.max(0.6, pos(opts.to) - pos(opts.from)) + '%' } }));
        for (const w of opts.waits || []) {
          const to = w.to || t1;
          if (inside(w.from, to)) track.append(el('span.ov-wait', { style: { left: pos(w.from) + '%', width: Math.max(0.6, pos(to) - pos(w.from)) + '%' }, title: CV.t.waiting }));
        }
        for (const tk of opts.ticks) {
          if (tk.at < t0) continue;
          track.append(el('span.tick.k-' + tk.kind + (tk.done ? '' : '.live') + (tk.error ? '.err' : ''), { style: { left: pos(tk.at) + '%' }, title: toolLabel(tk.name) }));
        }
        for (const e of opts.events || []) {
          if (e.at < t0) continue;
          track.append(el('span.ov-mark.mark-' + e.type, { style: { left: pos(e.at) + '%' }, title: `${CV.t.ovEvent[e.type]} · ${clock(e.at)}` }));
        }
        return el('button.ov-row' + (opts.depth ? '.sub' : ''), { style: { '--h': String(opts.hue), '--depth': String(opts.depth) }, 'data-key': opts.key, onclick: opts.open },
          el('span.ov-label', CV.agentsUI.statusGlyph(opts.state), el('span.ov-name', { title: opts.name }, opts.name),
            el('span.ov-time', fmtDuration(opts.to - opts.from))),
          track);
      };

      const list = el('div.ov-timeline', el('div.ov-ruler', el('span'), el('div',
        ...[0, 0.25, 0.5, 0.75].map((f) => el('span', { style: { left: f * 100 + '%' } },
          clock(t0 + span * f) + (span < 5 * 60000 ? ':' + pad(new Date(t0 + span * f).getSeconds()) : ''))),
        el('span.end', live ? CV.t.ovNow : clock(t1)))));
      for (const s of app.sessions) {
        const mine = s.allAgents().filter((a) => inside(a.startedAt, a.endedAt || t1));
        const ticks = s.mainTicks;
        const from = ticks.length ? ticks[0].at : s.startedAt;
        const last = ticks.length ? s.tools.get(ticks[ticks.length - 1].id) : null;
        const to = s.turnStart || s.permissions.size ? t1 : last ? last.endedAt || last.startedAt : from;
        if (!mine.length && (!ticks.length || !inside(from, to))) continue;
        list.append(row({
          key: s.id + ':row', name: s.title, hue: s.hue, depth: 0, from, to, ticks, waits: s.waits, events: s.events,
          state: s.status === 'waiting' ? 'waiting' : s.status === 'busy' ? 'running' : s.status === 'exited' ? 'stopped' : 'done',
          open: () => app.selectSession(s, 'chat'),
        }));
        for (const a of mine) {
          let depth = 1;
          for (let p = a.parent; p; p = p.parent) depth++;
          list.append(row({
            key: a.id, name: `${a.subagentType} · ${a.description}`, hue: a.hue, depth, from: a.startedAt, to: a.endedAt || t1, ticks: a.ticks,
            state: a.waiting ? 'waiting' : a.status,
            open: () => { app.showAgents(s); CV.agentsUI.openDrawer(a); },
          }));
        }
      }
      box.append(list);
      return box;
    }

    // ---------- Coming up ----------
    comingSection() {
      const app = this.app;
      const now = Date.now();
      const items = [];
      for (const s of app.sessions) {
        for (const job of s.scheduled) {
          if (job.kind === 'wakeup' && job.at < now) continue;
          items.push({ at: job.kind === 'wakeup' ? job.at : null, time: job.kind === 'cron' ? job.cron : null, session: s, text: job.text, note: CV.t.ovScheduled });
        }
        const left = s.cacheLeft(now);
        if (left && s.status === 'idle') items.push({ at: now + left, session: s, text: CV.t.ovCacheExpires, renew: true });
      }
      const plan = O.plan(app);
      if (plan && plan.five && plan.five.resetsAt > now) items.push({ at: plan.five.resetsAt, text: CV.t.ovResetFive });
      if (plan && plan.seven && plan.seven.resetsAt > now) items.push({ at: plan.seven.resetsAt, text: CV.t.ovResetSeven });
      if (!items.length) return null;
      items.sort((a, b) => (a.at || Infinity) - (b.at || Infinity));
      return el('section', this.head(CV.t.ovComingUp),
        ...items.map((it) => el('div.ov-next', { style: it.session ? { '--h': String(it.session.hue) } : {} },
          el('span.ov-when', it.at ? when(it.at) : it.time),
          el('span.ov-next-text', it.session ? [el('span.dot'), el('b', it.session.title), ' · '] : null, truncate(it.text, 140),
            it.note ? el('span.ov-note', ' · ' + it.note) : null),
          it.renew ? el('button.btn.btn-small', { 'data-key': it.session.id + ':renew', onclick: () => it.session.renewCache().then(() => this.invalidate()) }, CV.t.ovRenewNow) : null)));
    }
  };
})();
