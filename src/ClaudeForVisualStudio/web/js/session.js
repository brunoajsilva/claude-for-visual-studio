// A session is one "claude" process in stream-json mode, driven with the Agent SDK control protocol.
// This file never touches the DOM: it keeps the state and emits events that the UI renders.
(function () {
  const { uid, Emitter, isAgentTool, toolKind, resultText, toolSummary } = CV.util;

  // True when the Agent tool only launched the agent (run_in_background) instead of waiting for it.
  function isBackgroundLaunch(t) {
    if (t.input && t.input.run_in_background === true) return true;
    const st = t.structured;
    if (st && typeof st === 'object' && (st.status === 'async_launched' || st.isAsync === true)) return true;
    return /^async agent launched/i.test((t.result || '').trim());
  }

  // Sent as a side question: it re-reads the conversation's prompt cache without adding to the conversation.
  const KEEP_WARM_QUESTION = 'Reply with the single word: ok';
  const HOUR_MS = 3600000;
  const FIVE_MIN_MS = 300000;
  const EDIT_TOOLS = /^(Edit|MultiEdit|Write|NotebookEdit)$/;

  let hueCounter = 0;
  CV.nextHue = () => CV.util.hueFor(hueCounter++);

  class Session extends Emitter {
    constructor(opts = {}) {
      super();
      this.id = uid();
      this.cwd = opts.cwd || '';
      this.title = opts.title || CV.t.newSession;
      this.worktree = opts.worktree || null; // { path, branch }
      this.model = opts.model || null;
      this.permissionMode = opts.permissionMode || 'default';
      this.resumeId = opts.resumeId || null;
      this.allowBypass = !!opts.allowBypass;
      this.ideTools = opts.ideTools !== false;
      this.cliPathOverride = opts.cliPath || null;

      this.cliSessionId = null;
      this.status = 'starting';
      this.items = [];
      this.tools = new Map();
      this.agents = new Map();
      this.permissions = new Map();
      this.todos = null;
      this.init = null;
      this.cost = 0;
      this.contextTokens = 0;
      this.contextMax = null;      // model context window (tokens)
      this.contextUsage = null;    // get_context_usage response (categories)
      this.usage = null;           // get_usage response (cost, lines, plan limits)
      this.modelUsage = null;      // per model, from the last "result"
      this.rateLimit = null;       // last rate_limit_event
      this.lastEventAt = Date.now();
      this.turnStart = null;
      this.startedAt = Date.now();
      this.hue = CV.nextHue();
      this.mainTicks = [];
      this.exitCode = null;

      // Telemetry for the Overview view.
      this.cache = null;           // { at, ttl, read, write, input, reported } of the last API call
      this.events = [];            // { at, type: 'compact' | 'ok' | 'fail' }
      this.waits = [];             // { from, to } while a permission, question or plan waits for the user
      this.files = new Map();      // lower-case relative path -> relative path of each edited file
      this.scheduled = [];         // wake-ups and cron jobs Claude asked for
      this.keepWarm = false;
      this.keepWarmError = false;
      this.renewals = 0;           // cache renewals since the last message
      this.saved = { tokens: 0, outline: 0, refactor: 0 }; // what the Visual Studio tools spared Claude (estimated tokens, calls)
      this.blockedReads = 0;       // reads refused by the generated-file shield
      this.coldCacheOk = false;    // the user chose not to be asked about a cold cache again in this session
      this._costSeen = null;
      this._hadTurn = false;

      this._control = new Map();
      this._blocks = new Map(); // msgId -> [items by content block index]
      this._cursor = new Map(); // msgId -> next block to finalize
      this._curMsg = null;
      this._replayTs = null;
      this._interrupting = false;
    }

    now() { return this._replayTs != null ? this._replayTs : Date.now(); }

    // ---------- Startup ----------
    buildArgs() {
      const a = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
        '--include-partial-messages', '--permission-prompt-tool', 'stdio'];
      if (this.model && this.model !== 'default') a.push('--model', this.model);
      if (this.allowBypass) a.push('--allow-dangerously-skip-permissions');
      const mode = this.permissionMode === 'bypassPermissions' && !this.allowBypass ? 'default' : this.permissionMode;
      if (mode && mode !== 'default') a.push('--permission-mode', mode);
      if (this.resumeId) a.push('--resume', this.resumeId);
      // Visual Studio tools (an MCP server that lives inside the extension).
      if (CV.ideTools && this.ideTools !== false) {
        a.push('--mcp-config', CV.ideTools.mcpConfig());
        a.push('--allowedTools', CV.ideTools.allowedTools().join(','));
      }
      // Generated-file shield (Context panel): Claude never reads build output, generated code or bundles.
      const shield = CV.shield ? CV.shield.patterns(CV.app) : [];
      if (shield.length) a.push('--disallowedTools', shield.map((p) => `Read(${p})`).join(','));
      return a;
    }

    async start() {
      this.setStatus('starting');
      try {
        const started = await CV.host.request('startProcess', { sid: this.id, cwd: this.cwd, args: this.buildArgs(), cliPath: this.cliPathOverride });
        if (started && started.contextWarning) this.addItem({ kind: 'system', level: 'warn', text: started.contextWarning });
      } catch (e) {
        this.setStatus('error');
        this.emit('fatal', e.message || String(e));
        return;
      }
      try {
        const res = await this.control('initialize', {}, 60000);
        this.init = res || {};
        if (this.init.current_permission_mode) this.permissionMode = this.init.current_permission_mode === 'manual' ? 'default' : this.init.current_permission_mode;
        this.emit('init', this.init);
        this.refreshUsage();
      } catch (e) {
        this.addItem({ kind: 'system', level: 'warn', text: CV.t.initializeFailed(e.message) });
      }
      if (this.status === 'starting') this.setStatus('idle');
    }

    async restart() {
      this.dispose(false);
      this._costSeen = null; // a new process counts its cost from the start
      this._hadTurn = false;
      this.cache = null;
      this.scheduled = [];
      this.resumeId = this.cliSessionId || this.resumeId;
      this._control.clear();
      this.permissions.clear();
      this.emit('permissions');
      await this.start();
    }

    dispose(remove = true) {
      CV.host.send('kill', { sid: this.id });
      for (const p of this._control.values()) p.reject(new Error('Session closed'));
      this._control.clear();
      if (remove) this.emit('disposed');
    }

    setStatus(s) {
      if (this.status === s) return;
      this.status = s;
      this.emit('status', s);
    }

    refreshStatus() {
      const wait = this.waits[this.waits.length - 1];
      if (wait && !wait.to && !this.permissions.size) wait.to = Date.now();
      if (this.status === 'exited' || this.status === 'error' || this.status === 'starting') return;
      if (this.permissions.size) this.setStatus('waiting');
      else if (this.turnStart) this.setStatus('busy');
      else this.setStatus('idle');
    }

    // ---------- Writing ----------
    write(obj) {
      CV.host.send('write', { sid: this.id, data: JSON.stringify(obj) + '\n' });
    }

    control(subtype, extra = {}, timeoutMs = 30000) {
      const request_id = 'cv_' + uid();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this._control.delete(request_id)) reject(new Error('timed out'));
        }, timeoutMs);
        this._control.set(request_id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        this.write({ type: 'control_request', request_id, request: Object.assign({ subtype }, extra) });
      });
    }

    sendUser(text, opts = {}) {
      const content = [];
      for (const img of opts.images || []) {
        content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
      }
      let full = text;
      if (opts.contextText) full = opts.contextText + '\n\n' + text;
      content.push({ type: 'text', text: full });
      this.write({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.cliSessionId || '' });
      if (!this.turnStart) this.turnEdits = 0; // a new turn: count edits from here
      this.addItem({ kind: 'user', text, auto: opts.auto || null, context: opts.contextLabel || null, images: (opts.images || []).map((i) => i.preview) });
      if (this.title === CV.t.newSession && text.trim()) {
        this.title = CV.util.truncate(text.trim().replace(/\s+/g, ' '), 42);
        this.emit('title', this.title);
      }
      if (!this.turnStart) this.turnStart = Date.now();
      this._hadTurn = true;
      this.renewals = 0;
      this.refreshStatus();
    }

    async interrupt() {
      if (!this.turnStart && !this.permissions.size) return;
      this._interrupting = true;
      for (const req of [...this.permissions.values()]) this.respond(req, { behavior: 'deny', message: CV.t.interrupted, interrupt: true });
      try { await this.control('interrupt', {}, 10000); } catch {}
    }

    async setMode(mode) {
      const prev = this.permissionMode;
      this.permissionMode = mode;
      this.emit('mode', mode);
      this._modePending = (this._modePending || 0) + 1;
      try {
        const r = await this.control('set_permission_mode', { mode });
        this._modePending--;
        if (this._modePending > 0) return; // a newer change is in flight; that one wins
        if (r && r.mode && r.mode !== mode) { this.permissionMode = r.mode === 'manual' ? 'default' : r.mode; this.emit('mode', this.permissionMode); }
      } catch (e) {
        this._modePending = Math.max(0, (this._modePending || 1) - 1);
        this.permissionMode = prev;
        this.emit('mode', prev);
        this.addItem({ kind: 'system', level: 'warn', text: CV.t.modeChangeFailed(e.message) });
      }
    }

    /** Switches the model; resolves false when the CLI refuses (it checks the model with the API first) and keeps the previous one. */
    async setModel(model) {
      const previous = this.model;
      this.model = model;
      this.emit('model', model);
      try {
        await this.control('set_model', { model });
        return true;
      } catch (e) {
        this.model = previous;
        this.emit('model', previous);
        this.addItem({ kind: 'system', level: 'warn', text: CV.t.modelChangeFailed(e.message) });
        return false;
      }
    }

    // ---------- Permissions ----------
    respond(req, decision) {
      if (!this.permissions.has(req.requestId)) return;
      this.permissions.delete(req.requestId);
      const response = Object.assign({ toolUseID: req.toolUseId }, decision);
      if (response.behavior === 'allow' && !response.updatedInput) response.updatedInput = req.input;
      if (response.behavior === 'deny' && !response.message) response.message = CV.t.userDenied;
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: req.requestId, response } });
      const t = this.tools.get(req.toolUseId);
      if (t) {
        t.permission = response.behavior === 'allow' ? 'allowed' : 'denied';
        this.emitTool(t);
      }
      if (req.agent) { req.agent.waiting = [...this.permissions.values()].some((p) => p.agent === req.agent); this.emit('agent', req.agent); }
      this.emit('permissions');
      this.refreshStatus();
    }

    allow(req, { always = false, updatedInput, setMode } = {}) {
      const d = { behavior: 'allow' };
      if (updatedInput) d.updatedInput = updatedInput;
      const ups = [];
      if (always) {
        if (req.suggestions && req.suggestions.length) {
          for (const s of req.suggestions) ups.push(Object.assign({}, s, { destination: 'session' }));
        } else ups.push({ type: 'addRules', rules: [{ toolName: req.toolName }], behavior: 'allow', destination: 'session' });
      }
      if (setMode) {
        ups.push({ type: 'setMode', mode: setMode, destination: 'session' });
        this.permissionMode = setMode;
        this.emit('mode', setMode);
      }
      if (ups.length) d.updatedPermissions = ups;
      this.respond(req, d);
    }

    deny(req, message) {
      this.respond(req, { behavior: 'deny', message: message || undefined });
    }

    // ---------- Reading ----------
    onLine(line) {
      if (!line || !line.trim()) return;
      let m;
      try { m = JSON.parse(line); } catch {
        // Non-JSON lines (CLI warnings) are shown as a discreet note.
        if (line.trim()) this.addItem({ kind: 'system', level: 'info', text: line.trim() });
        return;
      }
      if (m.type !== 'keep_alive' && m.type !== 'control_response') this.lastEventAt = Date.now();
      try { this.dispatch(m); } catch (e) { console.error('dispatch', e, m); }
    }

    dispatch(m) {
      switch (m.type) {
        case 'control_response': {
          const r = m.response || {};
          const p = this._control.get(r.request_id);
          if (!p) return;
          this._control.delete(r.request_id);
          r.subtype === 'success' ? p.resolve(r.response) : p.reject(new Error(r.error || 'error'));
          return;
        }
        case 'control_request': return this.onControlRequest(m);
        case 'control_cancel_request': {
          const req = this.permissions.get(m.request_id);
          if (req) { this.permissions.delete(m.request_id); this.emit('permissions'); this.refreshStatus(); }
          return;
        }
        case 'keep_alive': return;
        case 'system':
          if (m.subtype === 'init') this.beginTurnIfIdle();
          return this.onSystem(m);
        case 'stream_event':
          if (!m.parent_tool_use_id) this.beginTurnIfIdle();
          return this.onStream(m);
        case 'assistant':
          if (!m.parent_tool_use_id) this.beginTurnIfIdle();
          return this.onAssistant(m);
        case 'user': return this.onUser(m);
        case 'result': return this.onResult(m);
        case 'rate_limit_event':
          this.rateLimit = m.rate_limit_info || null;
          this.rateLimitAt = Date.now();
          this.emit('meta');
          return;
        case 'tool_progress': {
          const t = this.tools.get(m.tool_use_id);
          if (t) { t.elapsed = m.elapsed_time_seconds; this.emitTool(t); }
          return;
        }
        default: return;
      }
    }

    // Claude can start a turn without a user message: when background agents report back,
    // the CLI hands their results to the model, which carries on by itself.
    beginTurnIfIdle() {
      if (this.turnStart || this.status === 'starting' || this.status === 'exited') return;
      this.turnStart = Date.now();
      this.turnEdits = 0;
      this._hadTurn = true;
      this.scheduled = this.scheduled.filter((j) => j.kind !== 'wakeup' || j.at > Date.now());
      if (this._backgroundSeen) this.addItem({ kind: 'system', level: 'info', text: CV.t.bgResumed });
      this.refreshStatus();
    }

    // Top-level agents still running after the turn that launched them ended (run_in_background).
    backgroundAgents() {
      return [...this.agents.values()].filter((a) => a.background && a.status === 'running');
    }

    onControlRequest(m) {
      const r = m.request || {};
      if (r.subtype === 'mcp_message' && CV.ideTools && r.server_name === CV.ideTools.server) {
        CV.ideTools.handle(r.message, this).then((resp) => {
          this.write({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { mcp_response: resp } } });
        });
        return;
      }
      if (r.subtype !== 'can_use_tool') {
        // Requests this client does not serve (SDK hooks, other in-process MCP servers): answer so the CLI does not block.
        this.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `Request "${r.subtype}" is not supported by this client` } });
        return;
      }
      const t = this.tools.get(r.tool_use_id);
      const agent = (t && t.agent) || (r.agent_id ? [...this.agents.values()].find((a) => a.taskId === r.agent_id) : null) || null;
      const req = {
        requestId: m.request_id,
        toolName: r.tool_name,
        displayName: r.display_name,
        input: r.input || {},
        toolUseId: r.tool_use_id,
        suggestions: r.permission_suggestions || null,
        reason: r.decision_reason || r.description || null,
        blockedPath: r.blocked_path || null,
        agent,
        kind: r.tool_name === 'AskUserQuestion' ? 'question' : r.tool_name === 'ExitPlanMode' ? 'plan' : 'permission',
        at: Date.now(),
      };
      if (!this.permissions.size) this.waits.push({ from: req.at, to: null });
      this.permissions.set(req.requestId, req);
      if (t) { t.permission = 'asking'; this.emitTool(t); }
      if (agent) { agent.waiting = true; this.emit('agent', agent); }
      this.emit('permissions');
      this.emit('attention', req);
      this.refreshStatus();
    }

    onSystem(m) {
      switch (m.subtype) {
        case 'init':
          this.cliSessionId = m.session_id;
          if (m.model) { this.resolvedModel = m.model; this.emit('meta'); }
          if (m.permissionMode && !this._modePending) { this.permissionMode = m.permissionMode; this.emit('mode', m.permissionMode); }
          this.tools_available = m.tools;
          return;
        case 'status':
          if (m.permissionMode && !this._modePending && m.permissionMode !== this.permissionMode) { this.permissionMode = m.permissionMode; this.emit('mode', m.permissionMode); }
          if (m.status === 'compacting') this.addItem({ kind: 'system', level: 'info', text: CV.t.compacting });
          return;
        case 'compact_boundary':
          this.mark('compact');
          this.cache = null; // the compacted conversation is cached again by the next call
          this.addItem({ kind: 'system', level: 'info', text: CV.t.compacted });
          return;
        case 'api_retry':
          this.addItem({ kind: 'system', level: 'warn', text: CV.t.apiRetry(m.attempt) });
          return;
        case 'task_started': {
          const a = this.agents.get(m.tool_use_id);
          if (!a) return;
          a.taskId = m.task_id;
          if (m.description) a.description = m.description;
          if (m.subagent_type) a.subagentType = m.subagent_type;
          if (m.prompt) a.prompt = m.prompt;
          if (m.is_backgrounded) a.background = true;
          this.emit('agent', a);
          return;
        }
        case 'task_progress': {
          const a = this.agentByTask(m);
          if (!a) return;
          if (m.usage) { a.tokens = m.usage.total_tokens || a.tokens; a.toolUses = Math.max(a.toolUses, m.usage.tool_uses || 0); }
          if (m.last_tool_name) a.lastTool = m.last_tool_name;
          if (m.summary) a.summary = m.summary;
          this.emit('agent', a);
          return;
        }
        case 'task_updated': {
          const a = this.agentByTask(m);
          if (!a || !m.patch) return;
          if (m.patch.status === 'killed') this.finishAgent(a, 'stopped');
          else if (m.patch.status === 'failed') this.finishAgent(a, 'failed', m.patch.error);
          else if (m.patch.status === 'completed') this.finishAgent(a, 'done');
          if (m.patch.description) a.description = m.patch.description;
          this.emit('agent', a);
          return;
        }
        case 'task_notification': {
          const a = this.agentByTask(m);
          if (!a) return;
          if (m.usage) { a.tokens = m.usage.total_tokens || a.tokens; a.toolUses = Math.max(a.toolUses, m.usage.tool_uses || 0); }
          if (m.summary) a.summary = m.summary;
          if (!a.result && m.summary) a.result = m.summary;
          this.finishAgent(a, m.status === 'completed' ? 'done' : m.status === 'stopped' ? 'stopped' : 'failed');
          return;
        }
        default:
          return;
      }
    }

    agentByTask(m) {
      if (m.tool_use_id && this.agents.has(m.tool_use_id)) return this.agents.get(m.tool_use_id);
      for (const a of this.agents.values()) if (a.taskId && a.taskId === m.task_id) return a;
      return null;
    }

    // ---------- Streaming (main agent only) ----------
    onStream(m) {
      if (m.parent_tool_use_id) {
        const a = this.agents.get(m.parent_tool_use_id);
        if (a && a.status === 'running') { a.lastPulse = Date.now(); }
        return;
      }
      const ev = m.event || {};
      switch (ev.type) {
        case 'message_start':
          this._curMsg = ev.message && ev.message.id;
          return;
        case 'content_block_start': {
          const b = ev.content_block || {};
          const msgId = this._curMsg;
          let item = null;
          if (b.type === 'text') item = this.addItem({ kind: 'text', id: `${msgId}:${ev.index}`, msgId, text: b.text || '', streaming: true });
          else if (b.type === 'thinking' || b.type === 'redacted_thinking') item = this.addItem({ kind: 'thinking', id: `${msgId}:${ev.index}`, msgId, text: '', streaming: true, startedAt: Date.now() });
          else if (b.type === 'tool_use' || b.type === 'server_tool_use') item = this.ensureTool(b.id, b.name, null, msgId, null);
          if (item) this.blockList(msgId)[ev.index] = item;
          return;
        }
        case 'content_block_delta': {
          const item = (this._blocks.get(this._curMsg) || [])[ev.index];
          if (!item || !ev.delta) return;
          if (ev.delta.type === 'text_delta') { item.text += ev.delta.text; this.emit('delta', item); }
          else if (ev.delta.type === 'thinking_delta') { item.text += ev.delta.thinking; this.emit('delta', item); }
          return;
        }
        case 'content_block_stop': {
          const item = (this._blocks.get(this._curMsg) || [])[ev.index];
          if (item && item.kind !== 'tool') {
            item.streaming = false;
            if (item.kind === 'thinking') item.endedAt = Date.now();
            this.emit('update', item);
          }
          return;
        }
        default:
          return;
      }
    }

    blockList(msgId) {
      if (!this._blocks.has(msgId)) this._blocks.set(msgId, []);
      return this._blocks.get(msgId);
    }

    // ---------- Complete messages ----------
    onAssistant(m) {
      const msg = m.message || {};
      const content = Array.isArray(msg.content) ? msg.content : [];
      if (m.parent_tool_use_id) return this.onAgentAssistant(m.parent_tool_use_id, content);

      if (msg.usage) {
        const u = msg.usage;
        if (this._replayTs == null) this.trackCache(u);
        const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        if (ctx) { this.contextTokens = ctx; this.emit('meta'); }
      }
      const msgId = msg.id || uid();
      const list = this.blockList(msgId);
      for (const b of content) {
        const cur = this._cursor.get(msgId) || 0;
        // Find the matching streamed block (same type, from the cursor on).
        let idx = -1;
        for (let i = cur; i < Math.max(list.length, cur + 1); i++) {
          const it = list[i];
          if (!it) continue;
          if ((b.type === 'text' && it.kind === 'text') || ((b.type === 'thinking' || b.type === 'redacted_thinking') && it.kind === 'thinking') || (b.type === 'tool_use' && it.kind === 'tool' && it.id === b.id)) { idx = i; break; }
        }
        if (b.type === 'text') {
          if (idx >= 0) { const it = list[idx]; it.text = b.text; it.streaming = false; this.emit('update', it); }
          else if (b.text && b.text.trim()) list.push(this.addItem({ kind: 'text', id: `${msgId}:${list.length}`, msgId, text: b.text }));
        } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
          if (idx >= 0) { const it = list[idx]; if (b.thinking) it.text = b.thinking; it.streaming = false; it.endedAt = it.endedAt || this.now(); this.emit('update', it); }
          else if (b.thinking) list.push(this.addItem({ kind: 'thinking', id: `${msgId}:${list.length}`, msgId, text: b.thinking, startedAt: this.now(), endedAt: this.now() }));
        } else if (b.type === 'tool_use' || b.type === 'server_tool_use') {
          const t = this.ensureTool(b.id, b.name, b.input, msgId, null);
          if (idx < 0) list.push(t);
        }
        this._cursor.set(msgId, idx >= 0 ? idx + 1 : list.length);
      }
    }

    onAgentAssistant(parentId, content) {
      const owner = this.findAgent(parentId);
      if (!owner) return;
      for (const b of content) {
        if (b.type === 'text' && b.text && b.text.trim()) {
          owner.lastText = b.text;
          owner.items.push({ kind: 'text', text: b.text, at: this.now() });
        } else if (b.type === 'tool_use') {
          this.ensureTool(b.id, b.name, b.input, null, owner);
        }
      }
      owner.lastPulse = Date.now();
      this.emit('agent', owner);
    }

    // parent_tool_use_id is the Agent tool call that started the (possibly nested) subagent.
    findAgent(toolUseId) {
      return this.agents.get(toolUseId) || null;
    }

    ensureTool(id, name, input, msgId, agent) {
      let t = this.tools.get(id);
      const hasInput = input && Object.keys(input).length;
      if (!t) {
        t = { kind: 'tool', id, name, input: input || {}, status: 'running', startedAt: this.now(), msgId, agent, permission: null };
        this.tools.set(id, t);
        if (EDIT_TOOLS.test(name)) this.turnEdits = (this.turnEdits || 0) + 1;
        const tick = { at: this.now(), kind: toolKind(name), name, id, done: false };
        t.tick = tick;
        if (agent) {
          agent.ticks.push(tick);
          agent.toolUses = Math.max(agent.toolUses, agent.ticks.length);
          agent.lastTool = name;
          agent.lastToolSummary = toolSummary(name, t.input, this.cwd);
          agent.items.push(t);
          if (isAgentTool(name)) this.createAgent(t, agent);
          this.emit('agent', agent);
          return t;
        }
        this.mainTicks.push(tick);
        if (isAgentTool(name)) {
          this.createAgent(t, null);
        } else if (name === 'TodoWrite') {
          t.hidden = true;
          this.items.push(t);
          if (hasInput) this.setTodos(t.input.todos);
        } else {
          this.addItem(t);
        }
        this.emit('activity');
        return t;
      }
      if (hasInput) {
        t.input = input;
        if (t.agent) { t.agent.lastToolSummary = toolSummary(name, input, this.cwd); this.emit('agent', t.agent); }
        if (name === 'TodoWrite' && !t.agent) this.setTodos(input.todos);
        if (isAgentTool(name)) {
          const a = this.agents.get(id);
          if (a) {
            a.description = input.description || a.description;
            a.subagentType = input.subagent_type || a.subagentType;
            a.prompt = input.prompt || a.prompt;
            this.emit('agent', a);
          }
        }
        this.emitTool(t);
      }
      return t;
    }

    createAgent(tool, parentAgent) {
      const a = {
        id: tool.id,
        session: this,
        tool,
        parent: parentAgent,
        description: tool.input.description || CV.t.subagent,
        subagentType: tool.input.subagent_type || 'general-purpose',
        prompt: tool.input.prompt || '',
        status: 'running',
        startedAt: this.now(),
        endedAt: null,
        ticks: [],
        items: [],
        toolUses: 0,
        tokens: 0,
        lastTool: null,
        lastToolSummary: '',
        lastText: '',
        summary: '',
        result: '',
        waiting: false,
        hue: CV.nextHue(),
        lastPulse: Date.now(),
      };
      this.agents.set(a.id, a);
      tool.agentRef = a;
      if (!parentAgent) {
        // Agents launched in the same message share one card: they run in parallel.
        const last = this.items[this.items.length - 1];
        if (last && last.kind === 'swarm' && last.msgId === tool.msgId) {
          last.agents.push(a);
          this.emit('update', last);
        } else {
          this.addItem({ kind: 'swarm', id: 'swarm:' + tool.id, msgId: tool.msgId, agents: [a] });
        }
      }
      this.emit('agent', a);
      this.emit('agents');
      return a;
    }

    finishAgent(a, status, error) {
      if (a.status !== 'running') return;
      a.status = status;
      a.endedAt = a.endedAt || this.now();
      a.waiting = false;
      if (error) a.error = error;
      for (const tk of a.ticks) tk.done = true;
      this.emit('agent', a);
      this.emit('agents');
      if (a.background) this.emit('activity');
    }

    setTodos(todos) {
      if (!Array.isArray(todos)) return;
      this.todos = todos;
      this.emit('todos', todos);
    }

    onUser(m) {
      const content = m.message && m.message.content;
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (b.type !== 'tool_result') continue;
        const t = this.tools.get(b.tool_use_id);
        if (!t) continue;
        t.result = resultText(b.content);
        t.isError = !!b.is_error;
        t.status = b.is_error ? 'error' : 'done';
        t.endedAt = this.now();
        if (m.tool_use_result !== undefined) t.structured = m.tool_use_result;
        if (t.tick) t.tick.done = true;
        if (t.tick && b.is_error) t.tick.error = true;
        this.trackToolResult(t);
        if (t.agentRef && !b.is_error && isBackgroundLaunch(t)) {
          // The Agent tool returned right away: the agent keeps running and reports back later
          // through task_progress / task_notification. Keep its lane live.
          const a = t.agentRef;
          a.background = true;
          this._backgroundSeen = true;
          this.emit('agent', a);
          this.emit('agents');
          if (!a.parent) { const sw = this.items.find((i) => i.kind === 'swarm' && i.agents.includes(a)); if (sw) this.emit('update', sw); }
          this.emitTool(t);
          continue;
        }
        if (t.agentRef) {
          const a = t.agentRef;
          a.result = t.result;
          this.finishAgent(a, b.is_error ? (/interrupt/i.test(t.result) ? 'stopped' : 'failed') : 'done');
          if (a.status === 'done' && !a.summary) a.summary = CV.util.truncate(CV.util.firstLine(t.result), 140);
          this.emit('agent', a);
          if (!a.parent) { const sw = this.items.find((i) => i.kind === 'swarm' && i.agents.includes(a)); if (sw) this.emit('update', sw); }
        }
        if (t.agent) this.emit('agent', t.agent);
        this.emitTool(t);
      }
      this.emit('activity');
    }

    emitTool(t) {
      if (t.agent) this.emit('agent', t.agent);
      else if (!t.hidden && !t.agentRef) this.emit('update', t);
    }

    onResult(m) {
      const dur = m.duration_ms || (this.turnStart ? Date.now() - this.turnStart : 0);
      if (typeof m.total_cost_usd === 'number') this.setCost(m.total_cost_usd);
      if (m.modelUsage) {
        this.modelUsage = m.modelUsage;
        const windows = Object.values(m.modelUsage).map((u) => u.contextWindow).filter(Boolean);
        if (windows.length) this.contextMax = Math.max(...windows);
      }
      if (m.session_id) this.cliSessionId = m.session_id;
      // Tools left running (interrupted) stop spinning.
      for (const t of this.tools.values()) if (t.status === 'running' && !t.agent) { t.status = this._interrupting ? 'stopped' : 'done'; if (t.tick) t.tick.done = true; this.emitTool(t); }
      if (this._interrupting) for (const a of this.agents.values()) if (a.status === 'running') this.finishAgent(a, 'stopped');
      const interrupted = this._interrupting;
      this._interrupting = false;
      const isError = m.is_error || (m.subtype && m.subtype !== 'success');
      this.addItem({
        kind: 'result',
        id: 'res:' + uid(),
        durationMs: dur,
        cost: this.cost,
        interrupted,
        background: this.backgroundAgents().length,
        isError: isError && !interrupted,
        text: isError && !interrupted ? (m.result || (m.errors || []).join('\n') || m.subtype) : null,
      });
      this.turnStart = null;
      this.emit('meta');
      this.refreshStatus();
      this.emit('turnEnd', m, { durationMs: dur, interrupted, isError: isError && !interrupted });
      this.refreshUsage();
    }

    // Asks the CLI for context and usage details (like /context and /usage).
    // Older CLI versions do not know these requests: fail silently.
    async refreshUsage() {
      if (this.status === 'exited' || this.status === 'error') return;
      const [ctx, usage] = await Promise.all([
        this.control('get_context_usage', { detail: 'summary' }, 15000).catch(() => null),
        this.control('get_usage', { skip_behaviors: true }, 15000).catch(() => null),
      ]);
      if (ctx && ctx.maxTokens) {
        this.contextUsage = ctx;
        this.contextMax = ctx.maxTokens;
        if (ctx.totalTokens) this.contextTokens = ctx.totalTokens;
      }
      if (usage && usage.session) {
        this.usage = usage;
        this.usageAt = Date.now();
        if (typeof usage.session.total_cost_usd === 'number') this.setCost(usage.session.total_cost_usd);
      }
      if (ctx || usage) this.emit('meta');
    }

    // ---------- Telemetry (Overview) ----------
    mark(type) {
      this.events.push({ at: this.now(), type });
      this.emit('activity');
    }

    // The CLI reports the session total. Only what was spent from now on is announced, so a resumed
    // conversation does not count its earlier cost again.
    setCost(total) {
      if (this._costSeen == null) this._costSeen = this.resumeId && !this._hadTurn ? total : 0;
      // The turn result and get_usage can disagree slightly (get_usage includes side questions):
      // only an increase over the highest total seen is new spending, never the whole total again.
      const spent = Math.max(0, total - this._costSeen);
      this._costSeen = Math.max(this._costSeen, total);
      this.cost = total;
      if (spent > 0) this.emit('spend', spent);
    }

    // Every API call of the main thread reads or writes the prompt cache and restarts its lifetime.
    trackCache(u) {
      const read = u.cache_read_input_tokens || 0;
      const write = u.cache_creation_input_tokens || 0;
      const created = u.cache_creation || {};
      const prev = this.cache || {};
      const ttl = created.ephemeral_1h_input_tokens > 0 ? HOUR_MS
        : created.ephemeral_5m_input_tokens > 0 ? FIVE_MIN_MS
          : prev.ttl || FIVE_MIN_MS;
      // A proxy that does not do prompt caching reports neither: there is no lifetime to count down.
      this.cache = { at: Date.now(), ttl, read, write, input: u.input_tokens || 0, reported: read > 0 || write > 0 || !!prev.reported };
    }

    /** Milliseconds until the prompt cache expires (0 = cold), or null when unknown. */
    cacheLeft(now = Date.now()) {
      const c = this.cache;
      if (!c || !c.reported) return null;
      return Math.max(0, c.at + c.ttl - now);
    }

    /** Re-reads the prompt cache with a side question, which stays out of the conversation. */
    async renewCache() {
      if (this._renewing || this.status !== 'idle' || !this.cacheLeft()) return false;
      this._renewing = true;
      try {
        await this.control('side_question', { question: KEEP_WARM_QUESTION }, 60000);
        if (this.cache) this.cache.at = Date.now();
        this.renewals++;
        this.keepWarmError = false;
        this.refreshUsage();
        return true;
      } catch (e) {
        this.keepWarm = false; // older CLI versions do not know the request
        this.keepWarmError = true;
        return false;
      } finally {
        this._renewing = false;
        this.emit('meta');
      }
    }

    // Tokens at which the CLI compacts the conversation, or null while unknown.
    compactAt() {
      const u = this.contextUsage;
      const buffer = u && (u.categories || []).find((c) => c.kind === 'buffer');
      return buffer && u.maxTokens ? u.maxTokens - buffer.tokens : null;
    }

    allModelUsage() {
      return (this.usage && this.usage.session && this.usage.session.model_usage) || this.modelUsage || {};
    }

    trackToolResult(t) {
      if (this._replayTs != null) return;
      const input = t.input || {};
      if (/^mcp__visualstudio__(build|run_tests)$/.test(t.name)) return this.mark(t.isError ? 'fail' : 'ok');
      if (t.isError && /^(Read|Grep|Glob)$/.test(t.name) && /denied by your permission settings/i.test(t.result || '')) {
        t.blocked = true;
        this.blockedReads++;
        this.emit('meta');
      }
      if (t.isError) return;
      if (EDIT_TOOLS.test(t.name)) {
        const path = CV.util.relPath(input.file_path || input.notebook_path, this.cwd).replace(/\\/g, '/');
        if (path) this.files.set(path.toLowerCase(), path);
      } else if (t.name === 'ScheduleWakeup') {
        this.scheduled = this.scheduled.filter((j) => j.kind !== 'wakeup');
        if (!input.stop && input.delaySeconds) this.scheduled.push({ kind: 'wakeup', at: Date.now() + input.delaySeconds * 1000, text: input.reason || input.prompt || '' });
      } else if (t.name === 'CronCreate') {
        const id = /\b[0-9a-f]{8}\b/.exec(t.result || '');
        this.scheduled.push({ kind: 'cron', id: id ? id[0] : null, cron: input.cron || '', text: input.prompt || '' });
      } else if (t.name === 'CronDelete') {
        this.scheduled = this.scheduled.filter((j) => j.kind !== 'cron' || j.id !== input.id);
      }
    }

    /** A Visual Studio tool spared Claude reading or writing source (characters, about four per token). */
    addSaved(tool, chars) {
      this.saved.tokens += Math.round(chars / 4);
      if (/get_outline$/.test(tool)) this.saved.outline++;
      else this.saved.refactor++;
      this.emit('meta');
    }

    // Fraction of the context in use (0..1), or null while unknown.
    contextFraction() {
      const max = this.contextMax || 200000;
      if (!this.contextTokens) return null;
      return Math.min(1, this.contextTokens / max);
    }

    onExit(code) {
      this.exitCode = code;
      for (const p of this._control.values()) p.reject(new Error('process exited'));
      this._control.clear();
      this.permissions.clear();
      this.emit('permissions');
      for (const a of this.agents.values()) if (a.status === 'running') this.finishAgent(a, 'stopped');
      this.turnStart = null;
      this.setStatus('exited');
      this.addItem({ kind: 'system', level: code ? 'error' : 'info', text: CV.t.processExited(code), action: 'restart' });
    }

    onStderr(text) {
      this.stderr = ((this.stderr || '') + text).slice(-4000);
      if (/not logged in|please run \/login|invalid api key|authentication/i.test(text)) {
        this.addItem({ kind: 'system', level: 'error', text: CV.t.notLoggedIn, action: 'restart' });
      }
    }

    addItem(item) {
      if (!item.id) item.id = uid();
      item.at = item.at || this.now();
      this.items.push(item);
      this.emit('add', item);
      return item;
    }

    // ---------- History (Claude Code .jsonl transcripts) ----------
    replay(lines) {
      for (const line of lines) {
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (!e || e.isSidechain || e.isMeta) continue;
        this._replayTs = e.timestamp ? Date.parse(e.timestamp) : null;
        if (e.type === 'assistant' && e.message) this.onAssistant({ message: e.message, parent_tool_use_id: null });
        else if (e.type === 'user' && e.message) {
          const c = e.message.content;
          if (typeof c === 'string' || (Array.isArray(c) && c.some((b) => b.type === 'text'))) {
            const text = typeof c === 'string' ? c : c.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
            if (/^<(command-|local-command|system-reminder)/.test(text.trim())) continue;
            this.addItem({ kind: 'user', text, at: this._replayTs || undefined });
            if (this.title === CV.t.newSession) this.title = CV.util.truncate(text.trim().replace(/\s+/g, ' '), 42);
          } else this.onUser({ message: e.message, tool_use_result: e.toolUseResult });
        }
      }
      this._replayTs = null;
      for (const t of this.tools.values()) if (t.status === 'running') { t.status = 'done'; if (t.tick) t.tick.done = true; }
      for (const a of this.agents.values()) if (a.status === 'running') { a.status = 'done'; a.endedAt = a.endedAt || a.startedAt; }
      this.addItem({ kind: 'system', level: 'info', text: CV.t.sessionResumed });
      this.emit('title', this.title);
    }

    // Flat list of agents (including nested ones) by start time.
    allAgents() {
      return [...this.agents.values()].sort((a, b) => a.startedAt - b.startedAt);
    }
  }

  CV.Session = Session;
})();
