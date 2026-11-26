// Parallel agents: live lanes (in the chat and in the Agents panel) and the agent detail drawer.
(function () {
  const { el, icon, clear, fmtDuration, fmtTokens, toolLabel, toolSummary, truncate } = CV.util;
  const A = (CV.agentsUI = {});

  const STATUS_LABEL = () => ({ running: CV.t.running, done: CV.t.done, failed: CV.t.failed, stopped: CV.t.stopped });

  function agentState(a) {
    if (a.waiting) return 'waiting';
    return a.status;
  }

  function hueStyle(h) {
    return { '--h': String(h) };
  }

  // Status glyph: spinning ring, check, cross, stop.
  A.statusGlyph = function (state) {
    const g = el('span.st-glyph.st-' + state, { 'aria-label': state });
    if (state === 'done') g.append(icon('check'));
    else if (state === 'failed') g.append(icon('x'));
    else if (state === 'stopped') g.append(icon('stop'));
    else if (state === 'waiting') g.append(el('span.st-wait', '!'));
    return g;
  };

  function activityText(a) {
    if (a.waiting) return CV.t.waiting;
    if (a.status === 'running') {
      if (a.background) return a.lastTool ? `${toolLabel(a.lastTool)} · ${CV.t.bgChip}` : a.summary || CV.t.bgWorking;
      if (a.lastTool) return `${toolLabel(a.lastTool)} ${a.lastToolSummary || ''}`.trim();
      return CV.t.thinking + '…';
    }
    if (a.status === 'failed') return a.error || truncate(CV.util.firstLine(a.result), 120) || CV.t.failed;
    return a.summary || truncate(CV.util.firstLine(a.result), 120) || STATUS_LABEL()[a.status];
  }

  // Timeline lane of an agent between t0 and t1 (ms). Each tick is a tool call.
  A.track = function (a, t0, t1, opts = {}) {
    const span = Math.max(1000, t1 - t0);
    const pos = (t) => Math.min(100, Math.max(0, ((t - t0) / span) * 100));
    const start = pos(a.startedAt);
    const end = pos(a.endedAt || t1);
    const state = agentState(a);
    const track = el('div.track' + (opts.compact ? '.compact' : ''));
    const bar = el('div.track-bar.bar-' + state, { style: { left: start + '%', width: Math.max(0.6, end - start) + '%' } });
    track.append(bar);
    for (const tk of a.ticks) {
      const p = pos(tk.at);
      track.append(el('span.tick.k-' + tk.kind + (tk.done ? '' : '.live') + (tk.error ? '.err' : ''), {
        style: { left: p + '%' },
        title: `${toolLabel(tk.name)}`,
      }));
    }
    if (state === 'running' || state === 'waiting') track.append(el('span.track-head.head-' + state, { style: { left: end + '%' } }));
    return track;
  };

  // Agent row, used both in the chat card and in the panel.
  A.laneRow = function (a, t0, t1, opts = {}) {
    const state = agentState(a);
    const elapsed = (a.endedAt || Date.now()) - a.startedAt;
    const depth = opts.depth || 0;
    const background = a.background && a.status === 'running';
    const row = el('button.lane.lane-' + state + (opts.compact ? '.compact' : '') + (background ? '.lane-bg' : ''), {
      style: Object.assign(hueStyle(a.hue), depth ? { '--depth': String(depth) } : {}),
      title: (background ? CV.t.bgChipTitle + '\n\n' : '') + (a.prompt ? truncate(a.prompt, 400) : a.description),
      onclick: () => A.openDrawer(a),
    });
    const label = el('div.lane-label',
      el('div.lane-title', A.statusGlyph(state), el('span.lane-name', a.description),
        a.subagentType && a.subagentType !== 'general-purpose' ? el('span.chip.chip-type', a.subagentType) : null),
      el('div.lane-activity', activityText(a))
    );
    const meta = el('div.lane-meta',
      el('span', { title: CV.t.toolCalls(a.toolUses) }, icon('tool'), String(a.toolUses || a.ticks.length)),
      a.tokens ? el('span', { title: CV.t.tokens }, fmtTokens(a.tokens)) : null,
      el('span.lane-time', fmtDuration(elapsed))
    );
    row.append(el('span.lane-rail'), label, A.track(a, t0, t1, opts), meta);
    return row;
  };

  // ---------- Chat card: N agents in parallel ----------
  A.swarmCard = function (item, session) {
    const card = el('div.swarm');
    const render = () => {
      clear(card);
      const agents = item.agents;
      const t0 = Math.min(...agents.map((a) => a.startedAt));
      const running = agents.some((a) => a.status === 'running');
      const t1 = running ? Date.now() : Math.max(...agents.map((a) => a.endedAt || a.startedAt));
      const nDone = agents.filter((a) => a.status !== 'running').length;
      const waiting = agents.filter((a) => a.waiting).length;
      const head = el('div.swarm-head',
        el('span.swarm-icon', icon('agents')),
        el('span.swarm-title', CV.t.agentsParallel(agents.length)),
        el('span.swarm-progress', running ? `${nDone}/${agents.length}` : fmtDuration(t1 - t0)),
        waiting ? el('span.chip.chip-wait', CV.t.agentsWaiting(waiting)) : null,
        el('span.spacer'),
        el('button.link-btn', { onclick: () => CV.app.showAgents(session) }, CV.t.openInAgents)
      );
      const prog = el('div.swarm-meter', ...agents.map((a) => el('span.seg.seg-' + agentState(a), { style: hueStyle(a.hue) })));
      card.append(head, prog, el('div.lanes', ...agents.map((a) => A.laneRow(a, t0, t1, { compact: true }))));
    };
    render();
    card._render = render;
    card._live = () => item.agents.some((a) => a.status === 'running');
    return card;
  };

  // ---------- Agents panel (all sessions) ----------
  A.View = class {
    constructor(app) {
      this.app = app;
      this.root = el('div.agents-view');
      this.dirty = true;
      this.focusSession = null;
      this._raf = null;
    }

    mount(parent) { parent.append(this.root); }

    invalidate() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = null; if (this.visible) this.render(); });
    }

    collect() {
      const groups = [];
      for (const s of this.app.sessions) {
        const agents = s.allAgents();
        groups.push({ session: s, agents });
      }
      return groups;
    }

    render() {
      const root = this.root;
      const scrollTop = this._scroll ? this._scroll.scrollTop : 0;
      clear(root);
      const groups = this.collect();
      const all = groups.flatMap((g) => g.agents);
      const sessionsActive = groups.filter((g) => g.session.status === 'busy' || g.session.status === 'waiting');
      const running = all.filter((a) => a.status === 'running' && !a.waiting).length;
      const waiting = all.filter((a) => a.waiting).length + groups.filter((g) => g.session.permissions.size && !g.agents.some((a) => a.waiting)).length;
      const done = all.filter((a) => a.status !== 'running').length;
      const calls = all.reduce((n, a) => n + a.ticks.length, 0) + groups.reduce((n, g) => n + g.session.mainTicks.length, 0);
      const tokens = all.reduce((n, a) => n + (a.tokens || 0), 0);

      if (!all.length && !sessionsActive.length) {
        root.append(this.empty());
        return;
      }

      const nRun = running + sessionsActive.filter((g) => !g.session.permissions.size).length;
      const summary = el('div.ag-summary',
        nRun ? el('span.ag-stat.ag-run', el('i'), CV.t.agentsRunning(nRun)) : null,
        waiting ? el('span.ag-stat.ag-wait', el('i'), CV.t.agentsWaiting(waiting)) : null,
        done ? el('span.ag-stat.ag-done', el('i'), CV.t.agentsDone(done)) : null,
        el('span.spacer'),
        el('span.ag-total', CV.t.toolCalls(calls), tokens ? `, ${fmtTokens(tokens)} ${CV.t.tokens}` : '')
      );

      // Time window shared by all lanes.
      const starts = [];
      const ends = [];
      let anyLive = false;
      for (const g of groups) {
        const s = g.session;
        const ticks = s.mainTicks;
        if (ticks.length) starts.push(ticks[0].at);
        for (const a of g.agents) {
          starts.push(a.startedAt);
          if (a.status === 'running') anyLive = true; else ends.push(a.endedAt || a.startedAt);
        }
        if (s.turnStart) anyLive = true;
        if (ticks.length) ends.push(ticks[ticks.length - 1].at);
      }
      const t0 = Math.min(...starts);
      const t1 = anyLive ? Date.now() : Math.max(t0 + 1000, ...ends);

      const scroll = el('div.ag-scroll');
      scroll.append(this.ruler(t0, t1));
      for (const g of groups) {
        if (!g.agents.length && !g.session.mainTicks.length) continue;
        scroll.append(this.group(g, t0, t1));
      }
      root.append(summary, scroll);
      this._scroll = scroll;
      scroll.scrollTop = scrollTop;
    }

    ruler(t0, t1) {
      const span = t1 - t0;
      const steps = [1e3, 2e3, 5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5];
      const step = steps.find((s) => span / s <= 6) || 72e5;
      const r = el('div.ruler', el('div.ruler-pad'));
      const marks = el('div.ruler-marks');
      for (let t = 0; t <= span; t += step) {
        marks.append(el('span.ruler-mark', { style: { left: (t / span) * 100 + '%' } }, t === 0 ? '0' : fmtDuration(t)));
      }
      r.append(marks, el('div.ruler-pad.end'));
      return r;
    }

    group(g, t0, t1) {
      const s = g.session;
      const box = el('section.ag-group' + (this.focusSession === s ? '.focused' : ''), { style: hueStyle(s.hue) });
      const st = s.status === 'busy' ? 'running' : s.status === 'waiting' ? 'waiting' : s.status === 'exited' || s.status === 'error' ? 'stopped' : 'done';
      // Lane for the session's main agent.
      const last = s.mainTicks.length ? s.mainTicks[s.mainTicks.length - 1] : null;
      const lastTool = last ? s.tools.get(last.id) : null;
      const main = {
        description: CV.t.mainThread,
        subagentType: null,
        status: st === 'running' || st === 'waiting' ? 'running' : 'done',
        waiting: s.status === 'waiting' && !g.agents.some((a) => a.waiting),
        startedAt: s.mainTicks.length ? s.mainTicks[0].at : s.startedAt,
        endedAt: s.turnStart ? null : s.mainTicks.length ? s.mainTicks[s.mainTicks.length - 1].at : s.startedAt,
        ticks: s.mainTicks,
        toolUses: s.mainTicks.length,
        tokens: s.contextTokens,
        hue: s.hue,
        lastTool: last ? last.name : null,
        lastToolSummary: lastTool ? toolSummary(lastTool.name, lastTool.input, s.cwd) : '',
        summary: s.status === 'exited' ? CV.t.exited : CV.t.idle,
      };
      const head = el('div.ag-group-head',
        el('button.ag-session-link', { onclick: () => this.app.selectSession(s, 'chat') }, el('span.dot'), s.title),
        s.worktree ? el('span.chip.chip-branch', icon('branch'), s.worktree.branch) : null,
        el('span.spacer'),
        s.status === 'busy' || s.status === 'waiting' ? el('button.icon-btn', { title: CV.t.stop, onclick: () => s.interrupt() }, icon('stop')) : null
      );
      const mainRow = A.laneRow(main, t0, t1, {});
      mainRow.classList.add('lane-main');
      mainRow.onclick = () => this.app.selectSession(s, 'chat');
      box.append(head, mainRow);
      // Subagents, indented when nested.
      const depthOf = (a) => { let d = 1, p = a.parent; while (p) { d++; p = p.parent; } return d; };
      for (const a of g.agents) box.append(A.laneRow(a, t0, t1, { depth: depthOf(a) }));
      return box;
    }

    empty() {
      const anim = el('div.ag-empty-art');
      for (let i = 0; i < 3; i++) {
        anim.append(el('div.ag-empty-lane', { style: hueStyle(CV.util.hueFor(i)) }, el('span'), el('span'), el('span')));
      }
      return el('div.ag-empty',
        anim,
        el('h2', CV.t.agentsEmptyTitle),
        el('p', CV.t.agentsEmptyBody),
        el('button.btn.btn-primary', { onclick: () => this.app.runPrompt(CV.t.agentsEmptyPrompt) }, CV.t.agentsEmptyCta)
      );
    }

    isLive() {
      return this.app.sessions.some((s) => s.turnStart || [...s.agents.values()].some((a) => a.status === 'running'));
    }
  };

  // ---------- Agent detail (side drawer) ----------
  let drawer = null;
  A.openDrawer = function (a) {
    if (!a.session) return;
    A.closeDrawer();
    const backdrop = el('div.drawer-backdrop', { onclick: (e) => { if (e.target === backdrop) A.closeDrawer(); } });
    const panel = el('aside.drawer', { style: hueStyle(a.hue), role: 'dialog', 'aria-label': a.description });
    backdrop.append(panel);
    document.body.append(backdrop);
    drawer = { a, backdrop, panel, body: null };
    A.renderDrawer();
    requestAnimationFrame(() => backdrop.classList.add('open'));
    panel.tabIndex = -1;
    panel.focus();
  };
  A.closeDrawer = function () {
    if (!drawer) return;
    const d = drawer;
    drawer = null;
    d.backdrop.classList.remove('open');
    setTimeout(() => d.backdrop.remove(), 180);
  };
  A.drawerAgent = () => (drawer ? drawer.a : null);

  A.renderDrawer = function () {
    if (!drawer) return;
    const { a, panel } = drawer;
    const prevScroll = drawer.body ? drawer.body.scrollTop : 0;
    const stick = drawer.body ? drawer.body.scrollHeight - drawer.body.scrollTop - drawer.body.clientHeight < 40 : false;
    clear(panel);
    const state = agentState(a);
    const elapsed = (a.endedAt || Date.now()) - a.startedAt;
    const head = el('header.drawer-head',
      el('div.drawer-title', A.statusGlyph(state), el('h2', a.description)),
      el('div.drawer-sub',
        a.subagentType ? el('span.chip.chip-type', a.subagentType) : null,
        el('span', a.waiting ? CV.t.waiting : STATUS_LABEL()[a.status] || ''),
        el('span', fmtDuration(elapsed)),
        el('span', CV.t.toolCalls(a.ticks.length)),
        a.tokens ? el('span', `${fmtTokens(a.tokens)} ${CV.t.tokens}`) : null
      ),
      el('button.icon-btn.drawer-close', { title: CV.t.close, onclick: A.closeDrawer }, icon('close'))
    );
    const t0 = a.startedAt, t1 = a.endedAt || Date.now();
    const body = el('div.drawer-body');
    body.append(el('div.drawer-track', A.track(a, t0, t1, {})));
    if (a.prompt) {
      body.append(el('details.drawer-section', el('summary', CV.t.prompt), CV.md.render(a.prompt, { cwd: a.session.cwd })));
    }
    const act = el('div.drawer-section.open', el('h3', CV.t.activity));
    if (!a.items.length) act.append(el('p.muted', CV.t.noActivity));
    const finalText = a.status !== 'running' ? (a.result || '').trim() : '';
    for (const it of a.items) {
      if (it.kind === 'text' && finalText && it.text.trim() === finalText) continue;
      if (it.kind === 'text') act.append(el('div.act-text', CV.md.render(it.text, { cwd: a.session.cwd })));
      else if (it.kind === 'tool') act.append(CV.render.toolCard(it, a.session, { compact: true }));
    }
    body.append(act);
    if (a.status !== 'running' && (a.result || a.summary)) {
      body.append(el('div.drawer-section.result', el('h3', CV.t.result), CV.md.render(a.result || a.summary, { cwd: a.session.cwd })));
    }
    panel.append(head, body);
    drawer.body = body;
    body.scrollTop = stick ? body.scrollHeight : prevScroll;
  };

  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawer) { A.closeDrawer(); e.stopPropagation(); } }, true);
})();
