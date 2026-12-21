// Application shell: session tabs, views (conversation / agents / overview), history and host events.
(function () {
  const { el, icon, clear, truncate, fmtAgo } = CV.util;

  // A finished turn is announced outside the window only when it took at least this long.
  const NOTIFY_AFTER_MS = 20000;

  class App {
    constructor() {
      this.sessions = [];
      this.current = null;
      this.views = new Map();
      this.view = 'chat';
      this.settings = { model: null, permissionMode: 'default', allowBypass: false, cliPath: null, autoVerify: 'build' };
      this.workspace = { root: '', name: '' };
      this.editorContext = null;
      this.contextInfo = null; // { files, tokens } of the extra context files (Context panel)

      this.root = document.getElementById('app');
      this.tabs = el('div.tabs', { role: 'tablist' });
      // Fixed view switcher: the three buttons never change meaning; the current view stays highlighted.
      this.viewSwitch = el('div.view-switch', { role: 'group', 'aria-label': CV.t.viewsLabel });
      this.contextBtn = el('button.icon-btn', { title: CV.t.cxButton, 'aria-label': CV.t.cxButton, onclick: () => CV.contextDialog(this) }, icon('book'));
      // Sessions on the first row; the views get a row of their own in a narrow window, so their names always fit.
      this.header = el('header.topbar',
        el('div.topbar-main',
          el('span.brand', CV.util.appMark(16)),
          this.tabs,
          el('button.icon-btn', { title: CV.t.newSession, 'aria-label': CV.t.newSession, onclick: (e) => this.openNewMenu(e.currentTarget) }, icon('plus')),
          el('span.spacer'),
          this.contextBtn,
          el('button.icon-btn', { title: CV.t.history, 'aria-label': CV.t.history, onclick: () => this.openHistory() }, icon('history'))),
        this.viewSwitch
      );
      this.updateBar = el('div.update-bar', { hidden: true, role: 'status' });
      this.attention = el('div.attention', { hidden: true });
      this.main = el('main.views');
      this.chatHost = el('div.chat-host');
      this.agentsView = new CV.agentsUI.View(this);
      this.main.append(this.chatHost);
      this.agentsView.mount(this.main);
      this.overview = new CV.overview.View(this);
      this.overview.mount(this.main);
      this.strip = new CV.overview.Strip(this);
      this.composer = new CV.Composer(this);
      this.toastEl = el('div.toast', { role: 'status', hidden: true });
      this.root.append(this.header, this.updateBar, this.attention, this.strip.root, this.main, this.composer.root, this.toastEl);

      this.wireHost();
      this.setView('chat');
      setInterval(() => this.tick(), 1000);
      document.addEventListener('keydown', (e) => this.onGlobalKey(e));
    }

    // ---------- Startup ----------
    async boot() {
      let init = {};
      try {
        init = (await CV.host.request('hello', {}, 15000)) || {};
      } catch (e) {
        this.fatal(CV.t.hostUnreachable(e.message));
        return;
      }
      if (init.theme) this.applyTheme(init.theme);
      Object.assign(this.settings, init.settings || {});
      this.workspace = { root: init.workspaceRoot || '', name: init.solutionName || '' };
      this.editorContext = init.editorContext || null;
      this.gateway = init.gateway || null; // { host, discovery } when Claude Code runs through an LLM gateway
      if (init.debugException) this.debugState = init.debugException;
      this.checkUpdate();
      setInterval(() => this.checkUpdate(), 6 * 3600 * 1000);
      if (!init.cliFound) { this.showCliMissing(init); return; }
      this.newSession();
      this.refreshContextInfo();
    }

    // ---------- Extension update ----------
    /** Asks the host whether the update feed has a newer version; shows the banner unless that version was skipped. */
    async checkUpdate() {
      let r;
      try { r = await CV.host.request('updateCheck', {}, 30000); } catch (e) { return; }
      if (!r || !r.latest || r.latest === this.settings.updateSkip || this.update || this._updateHidden) return;
      this.update = { version: r.latest, releaseUrl: r.releaseUrl, state: 'available' };
      this.renderUpdate();
    }

    renderUpdate() {
      const bar = this.updateBar, u = this.update;
      bar.hidden = !u;
      if (!u) return;
      const { el, icon } = CV.util;
      const btn = (cls, label, onclick) => el('button.btn.btn-small' + cls, { onclick }, label);
      const close = el('button.icon-btn', { title: CV.t.updClose, 'aria-label': CV.t.updClose, onclick: () => { this._updateHidden = true; this.update = null; this.renderUpdate(); } }, icon('close'));
      const actions = u.state === 'available'
        ? [btn('.btn-primary', CV.t.updUpdate, () => this.openUpdate()),
          u.releaseUrl ? btn('.btn-ghost', CV.t.updWhatsNew, () => CV.host.send('openExternal', { url: u.releaseUrl })) : null,
          btn('.btn-ghost', CV.t.updSkip, () => { this.settings.updateSkip = u.version; this.saveSettings(); this.update = null; this.renderUpdate(); })]
        : [btn('.btn-primary', CV.t.updRestart, () => this.restartForUpdate())];
      bar.replaceChildren(
        el('span.update-dot'),
        el('span.update-text', {}, u.state === 'available' ? CV.t.updAvailable(u.version) : CV.t.updOpened(u.version)),
        ...actions.filter(Boolean),
        close
      );
    }

    async openUpdate() {
      try {
        await CV.host.request('updateOpen', {});
        this.update.state = 'opened';
        this.renderUpdate();
      } catch (e) {
        this.toast(CV.t.updOpenFailed(e.message));
      }
    }

    async restartForUpdate() {
      const busy = this.sessions.some((s) => s.status === 'busy' || s.status === 'waiting');
      if (!confirm(busy ? CV.t.updRestartBusy : CV.t.updRestartConfirm)) return;
      try {
        await CV.host.request('restartVisualStudio', {});
      } catch (e) {
        this.toast(CV.t.updRestartFailed(e.message));
      }
    }

    // ---------- Extra context (Context panel) ----------
    async refreshContextInfo() {
      try {
        const list = await CV.host.request('contextList', {});
        this.setContextInfo(list.totals);
      } catch (e) {
        // The button's tooltip simply stays without the size.
      }
    }

    setContextInfo(totals) {
      this.contextInfo = totals || null;
      const tokens = (totals && totals.startTokens) || 0;
      this.contextBtn.title = CV.t.cxButton + (tokens ? '\n' + CV.t.cxStartTokens(CV.util.fmtTokens(tokens)) : '');
    }

    /** Restarts the current session so it picks up changed context files, resuming the conversation. */
    async restartCurrentSession() {
      const s = this.current;
      if (!s) return;
      const hadConversation = !!s.cliSessionId;
      await s.restart();
      // A resumed conversation keeps the instructions it started with until it is compacted.
      if (hadConversation && s.status === 'idle') s.sendUser('/compact', { auto: CV.t.cxRestartLabel });
    }

    wireHost() {
      const h = CV.host;
      h.on('stdout', (m) => { const s = this.byId(m.sid); if (s) s.onLine(m.line); });
      h.on('stdoutBatch', (m) => { const s = this.byId(m.sid); if (s) for (const l of m.lines) s.onLine(l); });
      h.on('stderr', (m) => { const s = this.byId(m.sid); if (s) s.onStderr(m.text); });
      h.on('exit', (m) => { const s = this.byId(m.sid); if (s) s.onExit(m.code); });
      h.on('editorContext', (m) => { this.editorContext = m.path ? m : null; this.composer.renderChips(); });
      h.on('theme', (m) => this.applyTheme(m));
      h.on('workspace', (m) => { this.workspace = { root: m.workspaceRoot || '', name: m.solutionName || '' }; });
      h.on('command', (m) => this.onCommand(m));
      h.on('debugException', (m) => this.setDebugState(m.state));
      h.on('debugResumed', () => this.setDebugState(null));
    }

    onCommand(m) {
      switch (m.name) {
        case 'newSession': return this.newSession();
        case 'newWorktreeSession': return this.newWorktreeSession();
        case 'focus': this.setView('chat'); return this.composer.input.focus();
        case 'showAgents': return this.setView('agents');
        case 'showOverview': return this.setView('overview');
        case 'history': return this.openHistory();
        case 'askAboutSelection':
          this.setView('chat');
          this.composer.includeContext = true;
          this.composer.renderChips();
          if (m.arg) this.composer.insert(String(m.arg));
          return this.composer.input.focus();
        case 'fixErrors':
          this.setView('chat');
          return this.composer.attachErrors().then(() => this.composer.input.focus());
        case 'interrupt':
          return this.current && this.current.interrupt();
        case 'git':
          return CV.gitDialog(this);
        case 'context':
          return CV.contextDialog(this, m.arg);
        case 'quickAction':
          return this.runQuickAction(m.arg);
        case 'explainException':
          this.setView('chat');
          if (!m.arg) return this.toast(CV.t.debugNotPaused);
          return CV.devloop.sendDebug(this, m.arg, false);
      }
    }

    applyTheme(t) {
      const r = document.documentElement;
      if (t.vars) for (const [k, v] of Object.entries(t.vars)) if (v) r.style.setProperty(k, v);
      r.dataset.theme = t.dark === false ? 'light' : 'dark';
      // Some themes pair the accent with a text colour that is hard to read on it: keep it only when it has enough contrast.
      const css = getComputedStyle(r);
      const accent = css.getPropertyValue('--vs-accent').trim();
      const text = CV.util.readableOn(accent, css.getPropertyValue('--vs-accent-fg').trim());
      if (text) r.style.setProperty('--vs-accent-fg', text);
    }

    byId(id) { return this.sessions.find((s) => s.id === id); }

    // ---------- Sessions ----------
    newSession(opts = {}) {
      const s = new CV.Session(Object.assign({
        cwd: this.workspace.root,
        model: this.settings.model,
        permissionMode: this.settings.permissionMode || 'default',
        allowBypass: this.settings.allowBypass,
        cliPath: this.settings.cliPath,
      }, opts));
      this.sessions.push(s);
      const view = new CV.render.ChatView(s, this);
      this.views.set(s.id, view);
      this.chatHost.append(view.root);
      this.wireSession(s);
      this.selectSession(s, 'chat');
      s.start();
      return s;
    }

    async newWorktreeSession() {
      let wt;
      try {
        wt = await CV.host.request('createWorktree', { cwd: this.workspace.root }, 60000);
      } catch (e) {
        this.toast(CV.t.worktreeFailed(e.message));
        return;
      }
      const s = this.newSession({ cwd: wt.path, worktree: wt, title: wt.branch });
      return s;
    }

    // Exception caught by the debugger: show the banner above the composer.
    setDebugState(state) {
      this.debugState = state || null;
      this.composer.renderDock();
      if (state) { this.setView('chat'); this.notify(CV.t.notifyDebug, state.exception ? state.exception.type : ''); }
    }

    wireSession(s) {
      CV.devloop.attach(this, s);
      const isCur = () => this.current === s;
      const agentsDirty = () => { this.agentsView.invalidate(); this.renderAgentsBtn(); this.overviewDirty(); };
      s.on('status', () => { this.renderTabs(); this.renderAttention(); agentsDirty(); if (isCur()) this.composer.updateSend(); });
      s.on('title', () => { this.renderTabs(); this.overviewDirty(); });
      s.on('mode', () => isCur() && this.composer.renderMode());
      s.on('model', () => isCur() && this.composer.renderModel());
      s.on('init', () => { this.checkGatewayModels(s); if (isCur()) { this.composer.renderModel(); this.composer.renderMode(); } });
      s.on('meta', () => { if (isCur()) { this.composer.renderMeta(); this.composer.renderModel(); } this.overviewDirty(); });
      s.on('spend', (usd) => CV.overview.addSpend(this, usd));
      s.on('permissions', () => { if (isCur()) this.composer.renderDock(); this.renderAttention(); agentsDirty(); });
      s.on('todos', () => isCur() && this.composer.renderTodos());
      s.on('turnEnd', (m, end) => { if (isCur()) this.composer.renderTodos(); this.notifyTurnEnd(s, end); });
      s.on('agent', (a) => { agentsDirty(); if (CV.agentsUI.drawerAgent() === a) CV.agentsUI.renderDrawer(); });
      s.on('agents', () => { agentsDirty(); this.renderTabs(); });
      s.on('activity', agentsDirty);
      // The banner at the top already shows who is waiting; this reaches the user outside the window.
      s.on('attention', (req) => this.notify(CV.t.notifyInput[req && req.kind] || CV.t.notifyInput.permission, s.title));
      s.on('fatal', (msg) => {
        if (/not found|cannot find|no such file/i.test(msg)) this.showCliMissing({ error: msg });
        else s.addItem({ kind: 'system', level: 'error', text: msg, action: 'restart' });
      });
    }

    /** Tells the user once when a gateway is in use and model discovery is on but the gateway listed no models of its own. */
    checkGatewayModels(s) {
      const g = this.gateway;
      const models = (s.init && s.init.models) || [];
      if (!g || !g.discovery || this._gatewayWarned || !models.length || models.some(CV.Composer.isProxyModel)) return;
      this._gatewayWarned = true;
      s.addItem({ kind: 'system', level: 'warn', text: CV.t.gatewayNoModels(g.host) });
    }

    /** Asks the host to get the user's attention (taskbar, Windows notification, window caption). */
    notify(title, body) {
      CV.host.send('attention', { title, body: body || '' });
    }

    /** Long turns only: a quick answer is still on screen, and a stopped one was stopped by the user. */
    notifyTurnEnd(s, end) {
      if (!end || end.interrupted || end.durationMs < NOTIFY_AFTER_MS) return;
      this.notify(end.isError ? CV.t.notifyFailed : CV.t.notifyDone, s.title);
    }

    selectSession(s, view) {
      if (this.current !== s) this.composer.hideColdBar(); // the warning belongs to the session it was about
      this.current = s;
      for (const [id, v] of this.views) v.root.hidden = id !== s.id;
      this.renderTabs();
      this.composer.bind(s);
      if (view) this.setView(view);
      const v = this.views.get(s.id);
      if (v) requestAnimationFrame(() => v.scroll());
      this.strip.refresh();
    }

    closeSession(s) {
      const busy = s.status === 'busy' || s.status === 'waiting';
      if (busy && !confirm(CV.t.closeBusySession(s.title))) return;
      s.dispose();
      const i = this.sessions.indexOf(s);
      this.sessions.splice(i, 1);
      const v = this.views.get(s.id);
      if (v) v.root.remove();
      this.views.delete(s.id);
      if (!this.sessions.length) this.newSession();
      else if (this.current === s) this.selectSession(this.sessions[Math.max(0, i - 1)]);
      else this.renderTabs();
      this.agentsView.invalidate();
      this.renderAgentsBtn();
      this.overviewDirty();
    }

    overviewDirty() {
      this.overview.invalidate();
      this.strip.update();
    }

    // Sends a prompt on the user's behalf. A draft in the composer (text and images) is kept for later.
    runPrompt(text, opts = {}) {
      if (!this.current) this.newSession();
      this.setView('chat');
      const c = this.composer;
      const draft = { text: c.input.value, images: c.images, includeContext: c.includeContext };
      c.images = [];
      if (opts.noContext) c.includeContext = false;
      c.input.value = text;
      c.submit();
      c.includeContext = draft.includeContext;
      if (!c.input.value) c.input.value = draft.text; // sent: bring the draft back
      c.images = draft.images.concat(c.images);
      c.autosize();
      c.renderChips();
      c.updateSend();
    }

    // Light bulb (Ctrl+.) actions from the editor. The payload already carries the code, so the
    // editor context is left out of the message.
    runQuickAction(a) {
      if (!a || !a.path) return;
      const p = CV.t.promptQuick;
      const path = a.rel || a.path;
      const code = p.code(path, a.startLine, a.endLine, CV.md.langFromPath(a.path), a.code || '');
      const diagnostics = (a.diagnostics || []).map(p.diagnostic);
      let parts;
      switch (a.action) {
        case 'fix': parts = [p.fix(path), ...diagnostics, '', code, '', p.fixEnd]; break;
        case 'explainError': parts = [p.explainError(path), ...diagnostics, '', code]; break;
        case 'explain': parts = [p.explain, '', code]; break;
        case 'tests': parts = [p.tests, '', code]; break;
        default: return;
      }
      this.runPrompt(parts.join('\n'), { noContext: true });
    }

    showAgents(s) {
      this.agentsView.focusSession = s || null;
      this.setView('agents');
    }

    // ---------- Views ----------
    setView(v) {
      this.view = v;
      this.chatHost.hidden = v !== 'chat';
      this.agentsView.root.hidden = v !== 'agents';
      this.agentsView.visible = v === 'agents';
      this.overview.root.hidden = v !== 'overview';
      this.overview.visible = v === 'overview';
      this.composer.root.hidden = v !== 'chat';
      this.root.dataset.view = v;
      if (v === 'agents') this.agentsView.render();
      if (v === 'overview') this.overview.render();
      this.strip.refresh();
      this.renderViewSwitch();
      this.renderAttention();
    }

    toggleView() { this.setView(this.view === 'agents' ? 'chat' : 'agents'); }

    /** Chat | Agents | Overview. Agents shows how many are running or waiting; Overview a dot when something needs a look. */
    renderViewSwitch() {
      let running = 0, waiting = 0;
      for (const s of this.sessions) {
        for (const a of s.agents.values()) { if (a.waiting) waiting++; else if (a.status === 'running') running++; }
        if (s.status === 'busy') running++;
        if (s.status === 'waiting' && ![...s.agents.values()].some((a) => a.waiting)) waiting++;
      }
      const alert = CV.overview.alert(this);
      const signature = JSON.stringify([this.view, running, waiting, alert]);
      if (signature === this._switchSignature) return;
      this._switchSignature = signature;
      const views = [
        ['chat', CV.t.conversation, CV.t.conversation, null],
        ['agents', CV.t.agents, CV.t.agentsTitle,
          running || waiting ? el('span.vt-badge' + (waiting ? '.wait' : ''), String(running + waiting)) : null],
        ['overview', CV.t.overview, CV.t.ovOpen,
          alert ? el('span.vt-dot.' + alert, { 'aria-label': CV.t.ovAttention }) : null],
      ];
      clear(this.viewSwitch);
      for (const [view, label, title, extra] of views) {
        const on = this.view === view;
        this.viewSwitch.append(el('button.view-toggle' + (on ? '.active' : ''), {
          title, 'aria-pressed': String(on), 'aria-label': label, onclick: () => this.setView(view),
        }, el('span.vt-label', label), extra));
      }
    }

    // Kept for callers that react to agent and session changes.
    renderAgentsBtn() { this.renderViewSwitch(); }

    renderTabs() {
      clear(this.tabs);
      for (const s of this.sessions) {
        const tab = el('div.tab' + (s === this.current ? '.active' : ''), { role: 'tab', 'aria-selected': String(s === this.current), style: { '--h': String(s.hue) }, title: s.title + (s.worktree ? `\n${CV.t.worktreeBadge}: ${s.worktree.branch}` : '') },
          s.status === 'waiting'
            ? el('span.tab-alert', { role: 'img', 'aria-label': CV.t.waiting }, icon('alert'))
            : el('span.tab-status.ts-' + (s.status === 'idle' && s.backgroundAgents().length ? 'background' : s.status)),
          el('span.tab-title', s.title),
          s.worktree ? icon('branch', 'tab-branch') : null,
          this.sessions.length > 1 || s.items.length ? el('button.tab-close', { title: CV.t.closeSession, onclick: (e) => { e.stopPropagation(); this.closeSession(s); } }, icon('close')) : null
        );
        tab.addEventListener('click', () => this.selectSession(s, 'chat'));
        this.tabs.append(tab);
      }
      const act = this.tabs.querySelector('.tab.active');
      if (act) act.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    // Banner at the top when another session needs an answer.
    renderAttention() {
      clear(this.attention);
      // The Overview lists them under "Needs you".
      const waiting = this.view === 'overview' ? [] : this.sessions.filter((s) => s.status === 'waiting' && (s !== this.current || this.view !== 'chat'));
      this.attention.hidden = !waiting.length;
      for (const s of waiting) {
        this.attention.append(el('button.attention-item', { style: { '--h': String(s.hue) }, onclick: () => this.selectSession(s, 'chat') },
          el('span.dot'), el('span', `${s.title}: ${CV.t.waiting.toLowerCase()}`), icon('chevron')));
      }
    }

    openNewMenu(anchor) {
      this.composer.showMenu(anchor, [
        { label: CV.t.newSession, hint: CV.t.newSessionHint, run: () => this.newSession() },
        { label: CV.t.newWorktreeSession, hint: CV.t.newWorktreeHint, run: () => this.newWorktreeSession() },
      ]);
      const m = this.composer._menu;
      if (m) {
        const r = anchor.getBoundingClientRect();
        m.style.bottom = '';
        m.style.top = r.bottom + 6 + 'px';
        m.style.left = Math.max(8, Math.min(r.left, window.innerWidth - m.offsetWidth - 8)) + 'px';
      }
    }

    // ---------- History ----------
    async openHistory() {
      const overlay = el('div.overlay', { onclick: (e) => { if (e.target === overlay) overlay.remove(); } });
      const panel = el('div.history', { role: 'dialog', 'aria-label': CV.t.historyTitle });
      const list = el('div.history-list', el('div.muted.pad', '…'));
      panel.append(el('header.history-head', el('h2', CV.t.historyTitle), el('button.icon-btn', { title: CV.t.close, onclick: () => overlay.remove() }, icon('close'))), list);
      overlay.append(panel);
      document.body.append(overlay);
      overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') overlay.remove(); });
      let items = [];
      try { items = (await CV.host.request('listHistory', { cwd: this.workspace.root })) || []; } catch {}
      clear(list);
      if (!items.length) { list.append(el('p.muted.pad', CV.t.historyEmpty)); return; }
      for (const h of items) {
        list.append(el('button.history-item', {
          onclick: async () => { overlay.remove(); this.resume(h); },
        }, el('span.history-title', truncate(h.title || h.sessionId, 90)), el('span.history-when', fmtAgo(h.mtime))));
      }
      const first = list.querySelector('button');
      if (first) first.focus();
    }

    async resume(h) {
      const open = this.sessions.find((s) => s.cliSessionId === h.sessionId);
      if (open) return this.selectSession(open, 'chat');
      // Reuse the current session if it is still empty.
      const cur = this.current;
      if (cur && !cur.items.length && cur.status !== 'busy') this.closeSessionSilently(cur);
      const s = new CV.Session({ cwd: h.cwd || this.workspace.root, resumeId: h.sessionId, title: h.title, model: this.settings.model, permissionMode: this.settings.permissionMode, allowBypass: this.settings.allowBypass, cliPath: this.settings.cliPath });
      try {
        const r = await CV.host.request('loadHistory', { sessionId: h.sessionId, cwd: h.cwd || this.workspace.root }, 20000);
        if (r && r.lines) s.replay(r.lines);
      } catch {}
      s.cliSessionId = h.sessionId;
      this.sessions.push(s);
      const view = new CV.render.ChatView(s, this);
      this.views.set(s.id, view);
      this.chatHost.append(view.root);
      this.wireSession(s);
      this.selectSession(s, 'chat');
      s.start();
    }

    closeSessionSilently(s) {
      s.dispose();
      this.sessions.splice(this.sessions.indexOf(s), 1);
      const v = this.views.get(s.id);
      if (v) v.root.remove();
      this.views.delete(s.id);
    }

    // ---------- Misc ----------
    showCliMissing(info) {
      clear(this.chatHost);
      this.composer.root.hidden = true;
      this.chatHost.hidden = false;
      const cmd = 'npm install -g @anthropic-ai/claude-code';
      const box = el('div.cli-missing',
        el('div.empty-mark', CV.util.appMark(28)),
        el('h1', CV.t.cliMissingTitle),
        el('p', CV.t.cliMissingBody),
        el('div.codeblock', el('div.codeblock-bar', el('span.codeblock-lang', 'PowerShell'), el('span.spacer'), CV.md.copyButton(cmd)), CV.md.code(cmd, 'powershell')),
        el('p.muted', CV.t.cliMissingAfter),
        info && info.error ? el('p.muted.small', info.error) : null,
        el('button.btn.btn-primary', { onclick: () => location.reload() }, CV.t.retry)
      );
      this.chatHost.append(box);
    }

    fatal(msg) {
      clear(this.chatHost);
      this.chatHost.append(el('div.notice.notice-error', msg));
    }

    toast(msg) {
      const t = this.toastEl;
      t.textContent = msg;
      t.hidden = false;
      t.classList.add('show');
      clearTimeout(this._toastT);
      this._toastT = setTimeout(() => { t.classList.remove('show'); setTimeout(() => (t.hidden = true), 200); }, 3200);
    }

    saveSettings() {
      CV.host.send('saveSettings', { settings: this.settings });
    }

    onGlobalKey(e) {
      if (e.ctrlKey && e.key.toLowerCase() === 'n' && e.shiftKey) { e.preventDefault(); this.newSession(); }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'a') { e.preventDefault(); this.toggleView(); }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); this.setView(this.view === 'overview' ? 'chat' : 'overview'); }
      if (e.ctrlKey && e.key === 'Tab' && this.sessions.length > 1) {
        e.preventDefault();
        const i = this.sessions.indexOf(this.current);
        this.selectSession(this.sessions[(i + (e.shiftKey ? -1 : 1) + this.sessions.length) % this.sessions.length]);
      }
    }

    tick() {
      CV.overview.heartbeat(this);
      this.renderViewSwitch();
      this.composer.renderOverviewMeter();
      this.strip.update();
      this.overview.tick();
      const live = this.sessions.some((s) => s.turnStart || [...s.agents.values()].some((a) => a.status === 'running'));
      if (!live) return;
      const v = this.current && this.views.get(this.current.id);
      if (v && this.view === 'chat') v.tick();
      if (this.view === 'agents') this.agentsView.render();
      const da = CV.agentsUI.drawerAgent();
      if (da && da.status === 'running') CV.agentsUI.renderDrawer();
    }
  }

  CV.App = App;
  window.addEventListener('DOMContentLoaded', () => {
    CV.app = new App();
    CV.app.boot();
  });
})();
