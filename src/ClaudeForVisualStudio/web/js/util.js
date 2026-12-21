// Shared helpers: DOM creation, icons, formatting and tool metadata.
(function () {
  const U = (CV.util = {});

  // Element factory: el('div.a.b', {attrs}, children...)
  U.el = function (sel, attrs, ...children) {
    const m = sel.match(/^([a-z0-9-]+)?((?:\.[\w-]+)*)$/i);
    const node = document.createElement((m && m[1]) || 'div');
    if (m && m[2]) node.className = m[2].slice(1).split('.').join(' ');
    if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
      children.unshift(attrs);
      attrs = null;
    }
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'style' && typeof v === 'object') {
          for (const [sk, sv] of Object.entries(v)) {
            if (sk.startsWith('--')) node.style.setProperty(sk, sv);
            else node.style[sk] = sv;
          }
        }
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k in node && typeof v !== 'string') node[k] = v;
        else node.setAttribute(k, v === true ? '' : v);
      }
    }
    U.append(node, children);
    return node;
  };

  U.append = function (node, children) {
    for (const c of children.flat(Infinity)) {
      if (c == null || c === false) continue;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  };

  U.clear = (node) => {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  };

  // Icons: simple 16px strokes that inherit currentColor.
  const ICONS = {
    plus: '<path d="M8 3v10M3 8h10"/>',
    history: '<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9"/><path d="M2.5 2.5v2.6h2.6"/><path d="M8 5v3.2l2 1.3"/>',
    agents: '<circle cx="4" cy="4" r="1.6"/><circle cx="4" cy="12" r="1.6"/><path d="M7 4h7M7 12h5M7 8h6"/><circle cx="4" cy="8" r="1.6"/>',
    chat: '<path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z"/>',
    close: '<path d="M4 4l8 8M12 4l-8 8"/>',
    send: '<path d="M8 13V3M4 7l4-4 4 4"/>',
    stop: '<rect x="4.5" y="4.5" width="7" height="7" rx="1"/>',
    file: '<path d="M4 2h5l3 3v9H4z"/><path d="M9 2v3h3"/>',
    terminal: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 7l2 1.5L5 10M8.5 10.5H11"/>',
    search: '<circle cx="7" cy="7" r="4"/><path d="M10 10l3.5 3.5"/>',
    pencil: '<path d="M10.5 3l2.5 2.5L6 12.5H3.5V10z"/>',
    globe: '<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c2 2 2 9 0 11M8 2.5c-2 2-2 9 0 11"/>',
    check: '<path d="M3.5 8.5l3 3 6-7"/>',
    x: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
    chevron: '<path d="M6 4l4 4-4 4"/>',
    eye: '<path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.8"/>',
    eyeOff: '<path d="M2 2l12 12M6.5 4C7 3.8 7.5 3.5 8 3.5c4 0 6.5 4.5 6.5 4.5s-.7 1.3-2 2.5M4 5.5C2.4 6.7 1.5 8 1.5 8S4 12.5 8 12.5c1 0 2-.3 2.8-.7"/>',
    diff: '<path d="M5 2v8M2 5h6M8 11h6"/><path d="M11 6v8"/>',
    list: '<path d="M6 4h8M6 8h8M6 12h8"/><circle cx="3" cy="4" r=".8"/><circle cx="3" cy="8" r=".8"/><circle cx="3" cy="12" r=".8"/>',
    bug: '<rect x="5" y="5" width="6" height="8" rx="3"/><path d="M8 5V3M5.5 3.5L6.5 5M10.5 3.5L9.5 5M2.5 8H5M11 8h2.5M3 12l2-1M13 12l-2-1"/>',
    branch: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6M11.5 7c0 3-7 2-7 4"/>',
    copy: '<rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M3 10.5V3.5A1 1 0 0 1 4 2.5h6.5"/>',
    insert: '<path d="M8 2v8M5 7l3 3 3-3M3 13.5h10"/>',
    brain: '<path d="M6 3a2 2 0 0 0-2 2 2 2 0 0 0-1 3.5A2 2 0 0 0 5 12a2 2 0 0 0 3 .5V3.5A2 2 0 0 0 6 3zM10 3a2 2 0 0 1 2 2 2 2 0 0 1 1 3.5 2 2 0 0 1-2 3.5 2 2 0 0 1-3 .5"/>',
    spark: '<path d="M8 1.5l1.2 4.1 4.3-1.3-3 3.2 3 3.2-4.3-1.3L8 13.5l-1.2-4.1-4.3 1.3 3-3.2-3-3.2 4.3 1.3z"/>',
    tool: '<path d="M10 2.5a3 3 0 0 0-2.6 4.4L2.8 11.5l1.7 1.7 4.6-4.6A3 3 0 0 0 13.5 6l-1.9 1.4-1.7-.4-.4-1.7L11 3.4a3 3 0 0 0-1-.9z"/>',
    plan: '<path d="M3 2.5h10v11H3z"/><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3"/>',
    question: '<circle cx="8" cy="8" r="6"/><path d="M6.3 6.2A1.8 1.8 0 0 1 9.8 6.6c0 1.3-1.8 1.5-1.8 2.8"/><circle cx="8" cy="11.3" r=".5"/>',
    image: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="6" cy="6.5" r="1.2"/><path d="M2.5 12l3.5-3.5 2.5 2.5 2-2 3 3"/>',
    gear: '<circle cx="8" cy="8" r="2"/><path d="M8 1.8v1.8M8 12.4v1.8M1.8 8h1.8M12.4 8h1.8M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M3.6 12.4l1.3-1.3M11.1 4.9l1.3-1.3"/>',
    external: '<path d="M9 2.5h4.5V7M13.5 2.5L7.5 8.5M11.5 9.5v3.5h-9v-9H6"/>',
    book: '<path d="M3 2.5h7a2 2 0 0 1 2 2v9H5a2 2 0 0 1-2-2z"/><path d="M3 11.5a2 2 0 0 1 2-2h7"/>',
    lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
    more: '<circle cx="3.5" cy="8" r=".9"/><circle cx="8" cy="8" r=".9"/><circle cx="12.5" cy="8" r=".9"/>',
    alert: '<circle cx="8" cy="8" r="6"/><path d="M8 5v3.6M8 11h.01"/>',
    gauge: '<path d="M2.5 12a6 6 0 1 1 11 0"/><path d="M8 10l3-3.5"/><circle cx="8" cy="10.5" r="1"/>',
    warn: '<path d="M8 2.5l6 10.5H2z"/><path d="M8 6.8v2.9M8 11.4v.1"/>',
  };
  U.icon = function (name, cls) {
    const span = document.createElement('span');
    span.className = 'ic' + (cls ? ' ' + cls : '');
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ICONS.tool}</svg>`;
    return span;
  };

  // The extension's own mark: three parallel lanes converging on a point (agents joining up).
  U.appMark = function (size = 18, cls = '') {
    const span = document.createElement('span');
    span.className = 'app-mark ' + cls;
    span.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
      <path d="M2 3.5h5.5c2 0 3 1.6 4.5 4.5"/><path d="M2 8h10"/><path d="M2 12.5h5.5c2 0 3-1.6 4.5-4.5"/>
      <circle cx="13.2" cy="8" r="1.6" fill="currentColor" stroke="none"/></svg>`;
    return span;
  };

  U.uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

  U.fmtDuration = function (ms) {
    if (ms == null || isNaN(ms)) return '';
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  };

  U.fmtTokens = function (n) {
    if (!n) return '0';
    if (n < 1000) return String(n);
    if (n < 1e6) return (n / 1000).toFixed(n < 10000 ? 1 : 0).replace('.0', '') + 'k';
    return (n / 1e6).toFixed(1) + 'M';
  };

  U.fmtCost = (usd) => (usd == null ? '' : usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2));

  U.fmtAgo = function (ts) {
    const d = (Date.now() - ts) / 1000;
    if (d < 60) return CV.t.justNow;
    if (d < 3600) return CV.t.minutesAgo(Math.floor(d / 60));
    if (d < 86400) return CV.t.hoursAgo(Math.floor(d / 3600));
    const days = Math.floor(d / 86400);
    return days === 1 ? CV.t.yesterday : CV.t.daysAgo(days);
  };

  U.basename = (p) => (p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';

  U.relPath = function (p, root) {
    if (!p) return '';
    if (!root) return p;
    const norm = (s) => s.replace(/\\/g, '/').replace(/\/+$/, '');
    const a = norm(p), r = norm(root);
    if (a.toLowerCase().startsWith(r.toLowerCase() + '/')) return a.slice(r.length + 1);
    return p;
  };

  U.truncate = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

  U.firstLine = (s) => (s || '').split('\n').find((l) => l.trim()) || '';

  // Text of a tool_result block (a string or a list of blocks).
  U.resultText = function (content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content))
      return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[imagem]' : '')).join('\n');
    return JSON.stringify(content, null, 2);
  };

  // Visual category of each tool (colors and icons, including the agent lanes).
  U.toolKind = function (name) {
    if (!name) return 'other';
    if (/^(Read|Glob|Grep|LS|NotebookRead)$/.test(name)) return 'read';
    if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) return 'edit';
    if (/^(Bash|BashOutput|KillShell|KillBash|PowerShell)$/.test(name)) return 'run';
    if (/^(WebFetch|WebSearch)$/.test(name)) return 'web';
    if (/^(Agent|Task)$/.test(name)) return 'agent';
    if (/^mcp__visualstudio__/.test(name)) return /build|run_tests/.test(name) ? 'run' : /debug/.test(name) ? 'web' : /rename_symbol|apply_code_fix/.test(name) ? 'edit' : 'read';
    if (/^mcp__/.test(name)) return 'mcp';
    return 'other';
  };
  U.toolIcon = function (name) {
    if (name === 'ExitPlanMode') return 'plan';
    if (name === 'AskUserQuestion') return 'question';
    if (name === 'TodoWrite') return 'list';
    if (/^mcp__visualstudio__/.test(name)) {
      const n = name.slice(19);
      return { get_diagnostics: 'bug', build: 'tool', run_tests: 'check', get_debug_state: 'bug', debug_evaluate: 'bug', get_solution_structure: 'list',
        get_outline: 'list', rename_symbol: 'pencil', apply_code_fix: 'pencil' }[n] || 'search';
    }
    return { read: 'file', edit: 'pencil', run: 'terminal', web: 'globe', agent: 'agents', mcp: 'tool', other: 'tool' }[U.toolKind(name)];
  };
  U.isAgentTool = (name) => name === 'Agent' || name === 'Task';

  // One-line summary of a tool call.
  U.toolSummary = function (name, input, root) {
    input = input || {};
    const rel = (p) => U.relPath(p, root);
    const isRoot = (p) => root && p.replace(/[\\/]+$/, '').toLowerCase() === root.replace(/[\\/]+$/, '').toLowerCase();
    const where = (p) => (!p || isRoot(p) ? '' : CV.t.inPath(rel(p)));
    switch (name) {
      case 'Read': {
        let s = rel(input.file_path);
        if (input.offset || input.limit) s += `:${input.offset || 1}${input.limit ? '-' + ((input.offset || 1) + input.limit - 1) : ''}`;
        return s;
      }
      case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit':
        return rel(input.file_path || input.notebook_path);
      case 'Bash': case 'PowerShell':
        return input.description || U.firstLine(input.command);
      case 'Grep':
        return `"${input.pattern}"${where(input.path)}${input.glob ? ' (' + input.glob + ')' : ''}`;
      case 'Glob':
        return input.pattern + where(input.path);
      case 'WebFetch': return input.url;
      case 'WebSearch': return input.query;
      case 'Agent': case 'Task': return input.description || U.truncate(input.prompt, 60);
      case 'TodoWrite': case 'ExitPlanMode': return '';
      case 'mcp__visualstudio__find_symbol': return input.query || '';
      case 'mcp__visualstudio__go_to_definition': case 'mcp__visualstudio__find_references':
      case 'mcp__visualstudio__find_callers': case 'mcp__visualstudio__find_implementations':
      {
        const location = input.file ? rel(input.file) + (input.line ? ':' + input.line : '') : '';
        if (!input.name) return location;
        return location ? input.name + CV.t.inPath(location) : input.name;
      }
      case 'mcp__visualstudio__get_type_info':
      {
        if (input.name) return input.member ? input.name + '.' + input.member : input.name;
        return input.file ? rel(input.file) + (input.line ? ':' + input.line : '') : '';
      }
      case 'mcp__visualstudio__get_diagnostics': return input.file ? rel(input.file) : CV.t.errorList;
      case 'mcp__visualstudio__get_outline': return input.file ? rel(input.file) : input.type || '';
      case 'mcp__visualstudio__rename_symbol': return `${input.name || ''} → ${input.newName || ''}`.trim();
      case 'mcp__visualstudio__apply_code_fix': {
        const location = input.file ? rel(input.file) + (input.line ? ':' + input.line : '') : '';
        return input.fix ? input.fix + (location ? CV.t.inPath(location) : '') : location;
      }
      case 'mcp__visualstudio__build': case 'mcp__visualstudio__get_solution_structure': return input.project || CV.t.solution;
      case 'mcp__visualstudio__run_tests': return input.filter || input.project || CV.t.allTests;
      case 'mcp__visualstudio__debug_evaluate': return input.expression || '';
      case 'mcp__visualstudio__get_debug_state': return '';
      case 'AskUserQuestion': return (input.questions && input.questions[0] && input.questions[0].question) || '';
      default: {
        const v = Object.values(input).find((x) => typeof x === 'string');
        return v ? U.truncate(U.firstLine(v), 80) : '';
      }
    }
  };

  U.toolLabel = function (name) {
    const label = CV.t.toolLabels[name];
    if (label) return label;
    const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
    if (mcp) return mcp[2];
    return name;
  };

  // One hue per agent, chosen to be distinguishable side by side and readable in both themes.
  const HUES = [205, 145, 285, 75, 335, 175, 250, 45, 310, 120];
  U.hueFor = (i) => HUES[i % HUES.length];

  // Minimal event emitter.
  U.Emitter = class {
    constructor() { this._h = {}; }
    on(t, f) { (this._h[t] = this._h[t] || []).push(f); return () => this.off(t, f); }
    off(t, f) { this._h[t] = (this._h[t] || []).filter((x) => x !== f); }
    emit(t, ...a) { for (const f of (this._h[t] || []).slice()) { try { f(...a); } catch (e) { console.error(e); } } }
  };

  const luminance = (hex) => {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
    if (!m) return null;
    const [r, g, b] = m.slice(1).map((x) => { const c = parseInt(x, 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };

  /** Text colour for a background (#rrggbb): the preferred one when its contrast is at least 4.5:1, else black or white. Null when unknown. */
  U.readableOn = function (background, preferred) {
    const bg = luminance(background);
    if (bg == null) return null;
    const contrast = (l) => (Math.max(bg, l) + 0.05) / (Math.min(bg, l) + 0.05);
    const own = luminance(preferred);
    if (own != null && contrast(own) >= 4.5) return preferred;
    return contrast(0) >= contrast(1) ? '#000000' : '#ffffff';
  };

  U.debounce = function (fn, ms) {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  };

  U.prefersReducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
})();
