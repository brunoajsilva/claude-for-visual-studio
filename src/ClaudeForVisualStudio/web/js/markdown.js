// Safe markdown (marked + DOMPurify) with syntax highlighting and actions on code blocks.
(function () {
  const M = (CV.md = {});
  const { el, icon } = CV.util;

  if (window.marked) {
    marked.setOptions({ gfm: true, breaks: false });
  }

  const LANG_ALIASES = { cs: 'csharp', 'c#': 'csharp', ps1: 'powershell', ps: 'powershell', sh: 'bash', shell: 'bash', xaml: 'xml', csproj: 'xml', razor: 'xml', ts: 'typescript', js: 'javascript', py: 'python', yml: 'yaml', 'c++': 'cpp', h: 'cpp', hpp: 'cpp' };

  M.highlight = function (code, lang) {
    if (!window.hljs) return null;
    lang = (lang || '').toLowerCase();
    lang = LANG_ALIASES[lang] || lang;
    try {
      if (lang && hljs.getLanguage(lang)) return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      if (code.length < 20000) return hljs.highlightAuto(code).value;
    } catch {}
    return null;
  };

  M.render = function (text, opts = {}) {
    const box = el('div.md');
    if (!text) return box;
    let html;
    try {
      html = window.marked ? marked.parse(text) : text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
    } catch {
      html = text;
    }
    box.innerHTML = window.DOMPurify ? DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }) : html;
    enhance(box, opts);
    return box;
  };

  function enhance(box, opts) {
    // Code blocks: highlighting, copy and insert into the editor.
    box.querySelectorAll('pre > code').forEach((code) => {
      const pre = code.parentElement;
      const lang = ((code.className.match(/language-([\w#+-]+)/) || [])[1] || '').toLowerCase();
      const raw = code.textContent;
      const hl = M.highlight(raw, lang);
      if (hl != null) { code.innerHTML = hl; code.classList.add('hljs'); }
      const wrap = el('div.codeblock');
      pre.replaceWith(wrap);
      const bar = el('div.codeblock-bar',
        el('span.codeblock-lang', lang || CV.t.textFallbackLanguage),
        el('span.spacer'),
        el('button.icon-btn', { title: CV.t.insert, onclick: () => CV.host.send('insertText', { text: raw }) }, icon('insert')),
        copyButton(raw)
      );
      wrap.append(bar, pre);
    });
    // Links: web links open in the browser; file paths open in Visual Studio.
    box.querySelectorAll('a[href]').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        const href = a.getAttribute('href');
        if (/^https?:/i.test(href)) CV.host.send('openExternal', { url: href });
        else CV.host.request('openFile', { path: href.replace(/^file:\/\/\/?/, ''), cwd: opts.cwd }).catch((err) => CV.app.toast(err.message));
      });
    });
    // Inline code that looks like a path (e.g. src/Program.cs:42) becomes clickable.
    box.querySelectorAll('code:not(pre code)').forEach((c) => {
      const m = /^([\w./\\-]+\.[a-z0-9]{1,8})(?::(\d+))?$/i.exec(c.textContent.trim());
      if (!m || !/[\\/]/.test(m[1]) && !/\.(cs|cpp|h|hpp|xaml|csproj|sln|json|ts|js|py|md|xml|config|razor|sql)$/i.test(m[1])) return;
      c.classList.add('path-link');
      c.title = CV.t.openFile;
      c.addEventListener('click', () => CV.host.send('openFile', { path: m[1], line: m[2] ? +m[2] : undefined, cwd: opts.cwd }));
    });
  }

  function copyButton(text) {
    const b = el('button.icon-btn', { title: CV.t.copy }, icon('copy'));
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); } catch { CV.host.send('copy', { text }); }
      b.classList.add('done');
      b.replaceChildren(icon('check'));
      setTimeout(() => { b.classList.remove('done'); b.replaceChildren(icon('copy')); }, 1400);
    });
    return b;
  }
  M.copyButton = copyButton;

  // Plain code block (no markdown), optionally highlighted.
  M.code = function (text, lang, cls = '') {
    const code = el('code');
    const hl = lang ? M.highlight(text, lang) : null;
    if (hl != null) { code.innerHTML = hl; code.classList.add('hljs'); } else code.textContent = text;
    return el('pre.plain' + (cls ? '.' + cls : ''), code);
  };

  M.langFromPath = function (p) {
    const ext = ((p || '').match(/\.([a-z0-9]+)$/i) || [])[1];
    if (!ext) return '';
    const e = ext.toLowerCase();
    return { cs: 'csharp', cpp: 'cpp', cc: 'cpp', h: 'cpp', hpp: 'cpp', xaml: 'xml', xml: 'xml', csproj: 'xml', props: 'xml', targets: 'xml', config: 'xml', json: 'json', js: 'javascript', ts: 'typescript', py: 'python', ps1: 'powershell', sql: 'sql', yml: 'yaml', yaml: 'yaml', css: 'css', html: 'xml', md: 'markdown', sh: 'bash' }[e] || e;
  };
})();
