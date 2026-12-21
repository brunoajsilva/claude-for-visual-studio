// Conversation rendering: messages, tool cards, permission requests and the task list.
(function () {
  const { el, icon, clear, fmtDuration, fmtCost, toolLabel, toolSummary, toolKind, toolIcon, relPath, basename, truncate } = CV.util;
  const R = (CV.render = {});

  // ---------- Tool cards ----------
  R.toolCard = function (t, session, opts = {}) {
    const card = el('div.tool.tk-' + toolKind(t.name) + (opts.compact ? '.compact' : ''));
    card.dataset.id = t.id;
    const fill = () => {
      clear(card);
      const status = t.status;
      card.classList.toggle('is-error', status === 'error' && !t.blocked);
      card.classList.toggle('is-running', status === 'running');
      const summary = toolSummary(t.name, t.input, session.cwd);
      const filePath = t.input && (t.input.file_path || t.input.notebook_path);
      const head = el('div.tool-head', { role: 'button', tabindex: '0' },
        el('span.tool-ic', icon(toolIcon(t.name))),
        el('span.tool-verb', toolLabel(t.name)),
        summary ? el('span.tool-target' + (filePath ? '.mono' : ''), { title: filePath || summary }, summary) : null,
        diffStatsBadge(t),
        el('span.spacer'),
        resultNote(t),
        t.permission === 'asking' ? el('span.tool-wait', icon('alert'), CV.t.waiting) : null,
        t.permission === 'denied' ? el('span.chip.chip-denied', CV.t.deny) : null,
        t.blocked ? el('span.chip.chip-blocked', { title: CV.t.shBlockedTip }, CV.t.shBlockedChip) : null,
        t.permission === 'asking' ? null : statusIndicator(t)
      );
      card.append(head);
      const body = toolBody(t, session, opts);
      if (body) {
        const expandedByDefault = card._expanded != null && t.permission !== 'asking' ? card._expanded : defaultExpanded(t, opts);
        card.classList.toggle('expanded', expandedByDefault);
        card.append(el('div.tool-body', body));
        const toggle = () => { card._expanded = !card.classList.contains('expanded'); card.classList.toggle('expanded', card._expanded); };
        head.addEventListener('click', (e) => { if (e.target.closest('button')) return; toggle(); });
        head.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        head.append(el('span.tool-chev', icon('chevron')));
      }
    };
    fill();
    card._render = fill;
    return card;
  };

  function defaultExpanded(t, opts) {
    if (opts.compact) return false;
    if (t.permission === 'asking') return false; // the permission request already shows the content
    if (t.blocked) return false; // the chip says it all
    if (t.status === 'error') return true;
    if (t.name === 'Edit' || t.name === 'MultiEdit' || t.name === 'Write') return true;
    if ((t.name === 'Bash' || t.name === 'PowerShell') && t.status === 'running') return true;
    return false;
  }

  // What a finished read or search found, so most cards need no opening.
  function resultNote(t) {
    if (t.result == null || t.isError || t.status !== 'done') return null;
    if (t.name === 'Read') return el('span.tool-found', CV.t.lines((t.result.match(/\n/g) || []).length + 1));
    if (t.name === 'Grep' || t.name === 'Glob') return el('span.tool-found', CV.t.matches(t.result.split('\n').filter(Boolean).length));
    return null;
  }

  function statusIndicator(t) {
    if (t.status === 'running') return el('span.tool-status.running', t.elapsed > 2 ? el('span.tool-elapsed', fmtDuration(t.elapsed * 1000)) : null, el('span.spinner'));
    const ms = t.endedAt && t.startedAt ? t.endedAt - t.startedAt : null;
    const dur = ms && ms > 1500 ? el('span.tool-elapsed', fmtDuration(ms)) : null;
    if (t.status === 'error') return el('span.tool-status.err', dur, icon('x'));
    if (t.status === 'stopped') return el('span.tool-status.stopped', icon('stop'));
    return el('span.tool-status.ok', dur, icon('check'));
  }

  function diffStatsBadge(t) {
    const d = editDiff(t);
    if (!d) return null;
    const s = CV.diff.stats(d);
    return el('span.diffstat', s.add ? el('span.add', '+' + s.add) : null, s.del ? el('span.del', '−' + s.del) : null);
  }

  // Diff computed from the tool input (without reading the disk).
  function editDiff(t) {
    if (t._diff !== undefined) return t._diff;
    const i = t.input || {};
    let d = null;
    if (t.name === 'Edit' && i.old_string != null) d = CV.diff.lines(i.old_string, i.new_string);
    else if (t.name === 'MultiEdit' && Array.isArray(i.edits)) d = i.edits.flatMap((e) => CV.diff.lines(e.old_string, e.new_string));
    else if (t.name === 'Write' && i.content != null) d = CV.diff.lines('', i.content);
    if (d && Object.keys(i).length) t._diff = d;
    return d;
  }

  R.diffView = function (lines, opts = {}) {
    const hunks = opts.full ? [lines] : CV.diff.hunks(lines, 3);
    const box = el('div.diff');
    const lang = opts.lang;
    hunks.forEach((h, hi) => {
      if (hi > 0) box.append(el('div.diff-gap', '⋯'));
      const maxShow = opts.max || 400;
      h.slice(0, maxShow).forEach((l) => {
        const code = el('code');
        const hl = lang && l.s.length < 400 ? CV.md.highlight(l.s, lang) : null;
        if (hl != null) code.innerHTML = hl || ' '; else code.textContent = l.s || ' ';
        box.append(el('div.dl.dl-' + (l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx'),
          el('span.dl-n', l.l != null ? String(l.l) : ''),
          el('span.dl-n', l.r != null ? String(l.r) : ''),
          el('span.dl-sign', l.t === ' ' ? '' : l.t === '-' ? '−' : '+'),
          code));
      });
      if (h.length > maxShow) box.append(el('div.diff-gap', CV.t.showMore(h.length - maxShow)));
    });
    return box;
  };

  function openDiffButton(t, session) {
    return el('button.btn.btn-small', { onclick: () => R.openNativeDiff(t, session) }, icon('diff'), CV.t.openDiff);
  }

  // Opens Visual Studio's diff: current content on disk vs. the result of the edit.
  R.openNativeDiff = async function (t, session) {
    const i = t.input || {};
    const path = i.file_path;
    let original = '';
    try {
      const r = await CV.host.request('readFile', { path, cwd: session.cwd });
      original = r && r.exists ? r.text : '';
    } catch {}
    let modified;
    if (t.name === 'Write') modified = i.content;
    else if (t.name === 'Edit') {
      // If the edit was already applied, rebuild the "before" by undoing it.
      modified = CV.diff.applyEdit(original, i);
      if (modified == null && i.new_string && original.includes(i.new_string)) {
        modified = original;
        original = CV.diff.applyEdit(original, { old_string: i.new_string, new_string: i.old_string, replace_all: i.replace_all }) || original;
      }
      if (modified == null) modified = original;
    } else if (t.name === 'MultiEdit') {
      modified = (i.edits || []).reduce((txt, e) => CV.diff.applyEdit(txt, e) ?? txt, original);
    }
    CV.host.send('openDiff', { path, cwd: session.cwd, original, modified, title: `${basename(path)} (Claude)` });
  };

  function outputBlock(text, opts = {}) {
    const lines = (text || '').replace(/\s+$/, '').split('\n');
    const limit = opts.limit || 16;
    const box = el('div.output' + (opts.error ? '.error' : ''));
    if (!text || !text.trim()) { box.append(el('span.muted', CV.t.noOutput)); return box; }
    const pre = el('pre.plain', el('code', lines.slice(0, limit).join('\n')));
    box.append(pre);
    if (lines.length > limit) {
      const more = el('button.link-btn', CV.t.showMore(lines.length - limit));
      let open = false;
      more.onclick = () => {
        open = !open;
        pre.firstChild.textContent = open ? lines.join('\n') : lines.slice(0, limit).join('\n');
        more.textContent = open ? CV.t.showLess : CV.t.showMore(lines.length - limit);
      };
      box.append(more);
    }
    return box;
  }

  function toolBody(t, session, opts) {
    const i = t.input || {};
    switch (t.name) {
      case 'Edit': case 'MultiEdit': case 'Write': {
        const d = editDiff(t);
        if (!d) return null;
        const box = el('div');
        if (t.name === 'Write') box.append(el('div.tool-note', CV.t.newFile + ', ' + CV.t.lines(d.length)));
        box.append(R.diffView(d, { lang: CV.md.langFromPath(i.file_path), max: opts.compact ? 40 : 300 }));
        if (!opts.compact) box.append(el('div.tool-actions', openDiffButton(t, session),
          el('button.btn.btn-small.btn-ghost', { onclick: () => CV.host.send('openFile', { path: i.file_path, cwd: session.cwd }) }, icon('file'), CV.t.openFile)));
        if (t.status === 'error' && t.result) box.append(outputBlock(t.result, { error: true }));
        return box;
      }
      case 'Bash': case 'PowerShell': {
        const box = el('div');
        box.append(el('div.cmd', el('span.cmd-prompt', '>'), CV.md.code(i.command || '', 'bash', 'cmd-code')));
        if (t.result != null) box.append(outputBlock(t.result, { error: t.isError }));
        return box;
      }
      case 'Read': {
        if (t.result == null) return null;
        const n = (t.result.match(/\n/g) || []).length + 1;
        const box = el('div');
        box.append(el('div.tool-note', CV.t.lines(n), ' ', el('button.link-btn', { onclick: () => CV.host.send('openFile', { path: i.file_path, line: i.offset, cwd: session.cwd }) }, CV.t.openFile)));
        if (t.isError) box.append(outputBlock(t.result, { error: true }));
        return box;
      }
      case 'Grep': case 'Glob': {
        if (t.result == null) return null;
        const lines = t.result.split('\n').filter(Boolean);
        const box = el('div');
        box.append(el('div.tool-note', CV.t.matches(lines.length)));
        const list = el('div.file-list');
        lines.slice(0, 30).forEach((l) => {
          const m = /^(.+?\.[\w]+)(?::(\d+))?/.exec(l.trim());
          if (m && !t.isError) list.append(el('button.file-item', { onclick: () => CV.host.send('openFile', { path: m[1], line: m[2] ? +m[2] : undefined, cwd: session.cwd }) }, truncate(relPath(l.trim(), session.cwd), 160)));
          else list.append(el('div.file-item.plain', truncate(l, 160)));
        });
        if (lines.length > 30) list.append(el('div.muted', `+${lines.length - 30}`));
        box.append(list);
        return box;
      }
      case 'Agent': case 'Task':
        return null;
      case 'ExitPlanMode':
        return i.plan ? CV.md.render(i.plan, { cwd: session.cwd }) : null;
      case 'AskUserQuestion': {
        if (t.result == null) return null;
        return el('div.tool-note', t.result);
      }
      default: {
        const box = el('div');
        if (CV.ideTools && CV.ideTools.isIdeTool(t.name)) {
          // Visual Studio tools: the summary already shows the request; only the answer matters here.
          if (t.result != null) box.append(outputBlock(t.result, { error: t.isError, limit: 14 }));
          return box.childNodes.length ? box : null;
        }
        if (Object.keys(i).length) box.append(CV.md.code(JSON.stringify(i, null, 2), 'json', 'input-json'));
        if (t.result != null) box.append(outputBlock(t.result, { error: t.isError, limit: 12 }));
        return box.childNodes.length ? box : null;
      }
    }
  }

  // Lines converging on a point: one per agent (in its color) while Claude combines their results.
  function mergeViz(hues) {
    const list = hues && hues.length ? hues : [null, null, null];
    const n = list.length;
    const H = 18, endX = 30, endY = H / 2;
    let paths = '';
    list.forEach((h, i) => {
      const y = n === 1 ? endY : 2 + (i * (H - 4)) / (n - 1);
      const style = h == null ? '' : ` style="--h:${h}"`;
      paths += `<path class="act-line${h == null ? ' plain' : ''}"${style} d="M2 ${y.toFixed(1)} C 14 ${y.toFixed(1)}, 18 ${endY}, ${endX} ${endY}"/>`;
    });
    const span = el('span.act-viz', { 'aria-hidden': 'true' });
    span.innerHTML = `<svg viewBox="0 0 38 ${H}" width="38" height="${H}" fill="none">${paths}<circle class="act-dot" cx="${endX + 3}" cy="${endY}" r="3"/></svg>`;
    span.querySelectorAll('.act-line').forEach((p, i) => p.style.animationDelay = `${-i * 0.18}s`);
    return span;
  }

  // ---------- Conversation view ----------
  R.ChatView = class {
    constructor(session, app) {
      this.s = session;
      this.app = app;
      this.root = el('div.chat', { role: 'log', 'aria-live': 'polite' });
      this.inner = el('div.chat-inner');
      this.activity = el('div.activity', { hidden: true });
      this.root.append(this.inner, this.activity);
      this.nodes = new Map();
      this.stick = true;
      this.root.addEventListener('scroll', () => {
        const r = this.root;
        this.stick = r.scrollHeight - r.scrollTop - r.clientHeight < 60;
      });
      this._pendingDelta = new Set();
      this._raf = null;
      this.renderAll();
      session.on('add', (it) => { this.add(it); this.scroll(); });
      session.on('update', (it) => { this.update(it); this.scroll(); });
      session.on('delta', (it) => this.delta(it));
      session.on('agent', () => { this.refreshSwarms(); this.queueActivity(); });
      for (const ev of ['add', 'update', 'delta', 'status', 'permissions', 'activity', 'turnEnd']) session.on(ev, () => this.queueActivity());
    }

    // ---------- Indicator between responses ----------
    // Shown when Claude is working but nothing on screen says so:
    // no text streaming, no tool or agent running, no request waiting for the user.
    queueActivity() {
      if (this._actRaf) return;
      this._actRaf = requestAnimationFrame(() => { this._actRaf = null; this.updateActivity(); });
    }

    activityState() {
      const s = this.s;
      if (s.permissions.size) return null;
      const background = s.backgroundAgents();
      if (!s.turnStart) {
        // The turn ended but agents launched in the background are still working: say so,
        // otherwise the conversation looks finished while work is going on.
        if (!background.length || s.status === 'exited' || s.status === 'error') return null;
        return {
          label: CV.t.actBackground(background.length),
          hues: background.slice(0, 6).map((a) => a.hue),
          since: Math.min(...background.map((a) => a.startedAt)),
          hint: CV.t.actBackgroundHint,
          background: true,
        };
      }
      if (s.status !== 'busy') return null;
      for (const t of s.tools.values()) if (!t.agent && !t.hidden && !t.agentRef && t.status === 'running') return null;
      for (const a of s.agents.values()) if (a.status === 'running' && !a.background) return null;
      const items = s.items.filter((i) => !i.hidden && i.kind !== 'system');
      if (items.some((i) => i.streaming)) return null;
      const last = items[items.length - 1];
      let label = CV.t.actWorking, hues = null, since = s.turnStart;
      if (last && last.kind === 'swarm') {
        label = CV.t.actMerging(last.agents.length);
        hues = last.agents.slice(0, 6).map((a) => a.hue);
        since = Math.max(since, ...last.agents.map((a) => a.endedAt || 0));
      } else if (last && last.kind === 'tool') {
        label = CV.t.actAfterTool(CV.util.toolLabel(last.name));
        since = Math.max(since, last.endedAt || last.at || 0);
      } else if (last && last.kind === 'user') {
        label = CV.t.actStarting;
        since = Math.max(since, last.at || 0);
      } else if (last) {
        since = Math.max(since, last.endedAt || last.at || 0);
      }
      return { label, hues, since };
    }

    updateActivity() {
      const st = this.activityState();
      const box = this.activity;
      if (!st) { box.hidden = true; this._actKey = null; return; }
      const key = st.label + '|' + (st.hues || []).join(',') + (st.background ? '|bg' : '');
      if (key !== this._actKey) {
        this._actKey = key;
        clear(box);
        const label = el('span.act-label.shimmer', st.label);
        if (st.background) label.addEventListener('click', () => CV.app.showAgents(this.s));
        box.append(mergeViz(st.hues), label, el('span.act-time'), el('span.act-hint'));
        box.classList.toggle('merging', !!st.hues && !st.background);
        box.classList.toggle('background', !!st.background);
      }
      const secs = Math.max(0, (Date.now() - st.since) / 1000);
      box.querySelector('.act-time').textContent = secs >= 2 ? fmtDuration(secs * 1000) : '';
      box.querySelector('.act-hint').textContent = st.hint || (secs >= 45 ? CV.t.actSlow : '');
      const wasHidden = box.hidden;
      box.hidden = false;
      if (wasHidden) this.scroll();
    }

    renderAll() {
      clear(this.inner);
      this.nodes.clear();
      if (!this.s.items.some((i) => i.kind === 'user')) this.inner.append(this.emptyState());
      for (const it of this.s.items) this.add(it);
    }

    emptyState() {
      const box = el('div.empty');
      box.append(
        el('div.empty-mark', CV.util.appMark(28)),
        el('h1.empty-title', CV.t.emptyTitle),
        el('p.empty-sub', CV.t.emptySub),
        el('div.suggestions', ...CV.t.suggestions.map((s, i) =>
          el('button.suggestion' + (i === CV.t.suggestions.length - 1 ? '.suggestion-agents' : ''), { onclick: () => this.app.runPrompt(s) },
            i === CV.t.suggestions.length - 1 ? icon('agents') : null, s)))
      );
      this._empty = box;
      return box;
    }

    add(it) {
      if (it.hidden) return;
      if (this._empty && it.kind === 'user') { this._empty.remove(); this._empty = null; }
      const node = this.build(it);
      if (!node) return;
      this.nodes.set(it.id, node);
      this.inner.append(node);
    }

    update(it) {
      const node = this.nodes.get(it.id);
      if (!node) return this.add(it);
      if (node._render) node._render();
      else {
        const fresh = this.build(it);
        if (fresh) { node.replaceWith(fresh); this.nodes.set(it.id, fresh); }
      }
    }

    // Streaming text: re-render at most once per frame.
    delta(it) {
      this._pendingDelta.add(it);
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = null;
        for (const x of this._pendingDelta) {
          const node = this.nodes.get(x.id);
          if (!node) { this.add(x); continue; }
          if (node._render) node._render();
        }
        this._pendingDelta.clear();
        this.scroll();
      });
    }

    refreshSwarms() {
      for (const it of this.s.items) {
        if (it.kind !== 'swarm') continue;
        const n = this.nodes.get(it.id);
        if (n && n._render) n._render();
      }
    }

    scroll() {
      if (this.stick) this.root.scrollTop = this.root.scrollHeight;
    }

    build(it) {
      switch (it.kind) {
        case 'user': {
          const box = el('div.msg-user' + (it.auto ? '.auto' : ''));
          if (it.auto) box.append(el('div.user-auto', icon('tool'), it.auto));
          if (it.context) box.append(el('div.user-context', icon('file'), it.context));
          if (it.images && it.images.length) box.append(el('div.user-images', ...it.images.map((src) => el('img', { src, alt: '' }))));
          box.append(el('div.user-text', it.text));
          return box;
        }
        case 'text': {
          const box = el('div.msg-assistant');
          const fill = () => {
            clear(box);
            box.append(CV.md.render(it.text, { cwd: this.s.cwd }));
            box.classList.toggle('streaming', !!it.streaming);
          };
          fill();
          box._render = fill;
          return box;
        }
        case 'thinking': {
          const d = el('details.thinking');
          const fill = () => {
            const open = d.open;
            clear(d);
            const ms = it.endedAt ? it.endedAt - it.startedAt : 0;
            const dur = ms >= 1000 ? fmtDuration(ms) : '';
            d.append(el('summary', icon('brain'), it.streaming ? el('span.shimmer', CV.t.thinking + '…') : el('span', CV.t.thought + (dur ? ` (${dur})` : ''))));
            if (it.text) d.append(el('div.thinking-body', CV.md.render(it.text)));
            d.open = open;
          };
          fill();
          d._render = fill;
          return d;
        }
        case 'tool':
          return R.toolCard(it, this.s);
        case 'verify':
          return CV.devloop.verifyCard(it, this.s);
        case 'swarm':
          return CV.agentsUI.swarmCard(it, this.s);
        case 'result': {
          if (it.isError) return el('div.notice.notice-error', icon('x'), el('span', it.text || CV.t.error));
          const parts = [it.interrupted ? CV.t.interrupted : CV.t.turnDone(fmtDuration(it.durationMs), it.cost ? fmtCost(it.cost) : '')];
          if (it.background && !it.interrupted) parts.push(' · ' + CV.t.turnDoneBackground(it.background));
          return el('div.turn-end' + (it.interrupted ? '.interrupted' : ''), el('span', parts.join('')));
        }
        case 'system': {
          const n = el('div.notice.notice-' + (it.level || 'info'), el('span', it.text));
          if (it.action === 'restart') n.append(el('button.btn.btn-small', { onclick: () => this.s.restart() }, CV.t.restart));
          return n;
        }
        default:
          return null;
      }
    }

    tick() {
      this.updateActivity();
      // Refresh live elements (timers, agent lanes).
      for (const it of this.s.items) {
        if (it.kind === 'swarm' && it.agents.some((a) => a.status === 'running')) { const n = this.nodes.get(it.id); if (n) n._render(); }
        if (it.kind === 'tool' && it.status === 'running') { const n = this.nodes.get(it.id); if (n && n._render) n._render(); }
        if (it.kind === 'verify' && it.status === 'running') { const n = this.nodes.get(it.id); if (n && n._render) n._render(); }
      }
    }
  };

  // ---------- Permission requests (above the composer) ----------
  R.permissionCard = function (req, session) {
    const card = el('div.perm' + (req.agent ? '.perm-agent' : ''), { style: req.agent ? { '--h': String(req.agent.hue) } : null });
    if (req.kind === 'question') return questionCard(req, session, card);
    if (req.kind === 'plan') return planCard(req, session, card);

    const i = req.input || {};
    const filePath = i.file_path || i.notebook_path;
    const isEdit = req.toolName === 'Edit' || req.toolName === 'MultiEdit' || req.toolName === 'Write';
    const title = (CV.t.permissionTitle[req.toolName] || CV.t.permissionTitle.default)(filePath ? basename(filePath) : req.displayName || toolLabel(req.toolName));
    const head = el('div.perm-head',
      el('span.perm-ic', icon('alert')),
      el('div.perm-titles',
        el('div.perm-title', title),
        filePath ? el('div.perm-path.mono', relPath(filePath, session.cwd)) : null,
        req.agent ? el('div.perm-from', el('span.dot'), req.agent.description) : null
      ),
      isEdit ? openDiffButton({ name: req.toolName, input: i }, session) : null
    );
    card.append(head);

    const body = el('div.perm-body');
    if (req.toolName === 'Bash' || req.toolName === 'PowerShell') {
      if (i.description) body.append(el('p.perm-desc', i.description));
      body.append(CV.md.code(i.command || '', 'bash', 'cmd-code'));
    } else if (isEdit) {
      const fake = { name: req.toolName, input: i };
      const d = editDiff(fake);
      if (d) body.append(R.diffView(d, { lang: CV.md.langFromPath(i.file_path), max: 60 }));
    } else if (req.toolName === 'WebFetch') {
      body.append(el('div.perm-path.mono', i.url || ''));
    } else if (CV.ideTools && CV.ideTools.previewable(req.toolName)) {
      // Rename and code fixes: Visual Studio computes what would change, without applying it.
      const s = toolSummary(req.toolName, i, session.cwd);
      if (s) body.append(el('div.perm-path', s));
      const preview = el('pre.perm-preview', CV.t.vsPreviewLoading);
      if (!req._preview) req._preview = CV.ideTools.preview(req.toolName, i, session).catch((e) => ({ text: e.message, isError: true }));
      req._preview.then((r) => { preview.textContent = (r && r.text) || ''; preview.classList.toggle('err', !!(r && r.isError)); });
      body.append(preview, el('p.perm-reason', CV.t.vsRefactorNote));
    } else {
      const s = toolSummary(req.toolName, i, session.cwd);
      if (s) body.append(el('div.perm-path', s));
      else body.append(CV.md.code(JSON.stringify(i, null, 2), 'json', 'input-json'));
    }
    if (req.reason && typeof req.reason === 'string') body.append(el('p.perm-reason', req.reason));
    card.append(body);

    const note = el('textarea.perm-note', { rows: 2, placeholder: CV.t.denyNotePlaceholder, hidden: true });
    const actions = el('div.perm-actions',
      el('button.btn.btn-primary', { onclick: () => session.allow(req), title: 'Enter' }, CV.t.allow),
      el('button.btn', { onclick: () => session.allow(req, { always: true }) }, CV.t.allowAlways),
      el('span.spacer'),
      el('button.btn.btn-ghost', {
        onclick: () => {
          if (note.hidden) { note.hidden = false; note.focus(); return; }
          session.deny(req, note.value.trim() || undefined);
        },
        title: 'Esc',
      }, CV.t.deny)
    );
    note.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); session.deny(req, note.value.trim() || undefined); } });
    card.append(note, actions);
    card._primary = () => session.allow(req);
    card._deny = () => session.deny(req);
    return card;
  };

  function planCard(req, session, card) {
    card.classList.add('perm-plan');
    const plan = req.input.plan || '';
    card.append(el('div.perm-head', el('span.perm-ic', icon('plan')), el('div.perm-titles', el('div.perm-title', CV.t.planReady))));
    if (plan) card.append(el('div.plan-body', CV.md.render(plan, { cwd: session.cwd })));
    const note = el('textarea.perm-note', { rows: 2, placeholder: CV.t.planKeepPlaceholder, hidden: true });
    card.append(note, el('div.perm-actions',
      el('button.btn.btn-primary', { onclick: () => session.allow(req, { setMode: 'acceptEdits' }) }, CV.t.planApproveAuto),
      el('button.btn', { onclick: () => session.allow(req, { setMode: 'default' }) }, CV.t.planApproveManual),
      el('span.spacer'),
      el('button.btn.btn-ghost', { onclick: () => { if (note.hidden) { note.hidden = false; note.focus(); return; } session.deny(req, note.value.trim() || CV.t.planKeepDefault); } }, CV.t.planKeep)
    ));
    card._primary = () => session.allow(req, { setMode: 'acceptEdits' });
    return card;
  }

  function questionCard(req, session, card) {
    card.classList.add('perm-question');
    const qs = req.input.questions || [];
    const answers = {};
    card.append(el('div.perm-head', el('span.perm-ic', icon('question')), el('div.perm-titles', el('div.perm-title', CV.t.questionTitle))));
    const submit = el('button.btn.btn-primary', { disabled: true }, CV.t.questionSubmit);
    const check = () => { submit.disabled = qs.some((q) => !answers[q.question]); };
    qs.forEach((q, qi) => {
      const box = el('fieldset.q');
      box.append(el('legend', q.header ? el('span.chip', q.header) : null, el('span', q.question)));
      const chosen = new Set();
      (q.options || []).forEach((o) => {
        const opt = el('button.q-opt', { 'aria-pressed': 'false' }, el('span.q-label', o.label), o.description ? el('span.q-desc', o.description) : null);
        opt.onclick = () => {
          if (q.multiSelect) { chosen.has(o.label) ? chosen.delete(o.label) : chosen.add(o.label); }
          else { chosen.clear(); chosen.add(o.label); }
          box.querySelectorAll('.q-opt').forEach((b) => b.setAttribute('aria-pressed', String(chosen.has(b.querySelector('.q-label').textContent))));
          other.value = '';
          answers[q.question] = [...chosen].join(', ');
          check();
        };
        box.append(opt);
      });
      const other = el('input.q-other', { type: 'text', placeholder: CV.t.questionOther });
      other.oninput = () => {
        chosen.clear();
        box.querySelectorAll('.q-opt').forEach((b) => b.setAttribute('aria-pressed', 'false'));
        answers[q.question] = other.value.trim();
        check();
      };
      box.append(other);
      card.append(box);
    });
    submit.onclick = () => session.allow(req, { updatedInput: Object.assign({}, req.input, { answers }) });
    card.append(el('div.perm-actions', submit, el('span.spacer'), el('button.btn.btn-ghost', { onclick: () => session.deny(req, CV.t.userSkippedQuestion) }, CV.t.deny)));
    return card;
  }

  // ---------- Task list (TodoWrite) ----------
  R.todosPanel = function (todos, collapsed, onToggle) {
    const done = todos.filter((t) => t.status === 'completed').length;
    const current = todos.find((t) => t.status === 'in_progress');
    const box = el('div.todos' + (collapsed ? '.collapsed' : ''));
    const head = el('button.todos-head', { onclick: onToggle, 'aria-expanded': String(!collapsed) },
      icon('list'),
      el('span.todos-title', current ? current.activeForm || current.content : CV.t.todos),
      el('span.spacer'),
      el('span.todos-count', CV.t.todoProgress(done, todos.length)),
      el('span.todos-bar', el('span', { style: { width: (todos.length ? (done / todos.length) * 100 : 0) + '%' } })),
      el('span.tool-chev', icon('chevron'))
    );
    box.append(head);
    if (!collapsed) {
      box.append(el('ol.todos-list', ...todos.map((t) => el('li.todo.todo-' + t.status,
        el('span.todo-box', t.status === 'completed' ? icon('check') : t.status === 'in_progress' ? el('span.spinner') : null),
        el('span', t.status === 'in_progress' ? t.activeForm || t.content : t.content)))));
    }
    return box;
  };
})();
