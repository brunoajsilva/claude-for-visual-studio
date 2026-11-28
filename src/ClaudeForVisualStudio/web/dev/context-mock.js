// Mock of the Context and skills host requests (see Services/ContextService.cs and SkillService.cs).
// Scenarios: ?ctx=1 (populated), ?ctx=empty, ?ctx=problems (missing imports, heavy files), ?ctx=skills (opens the Skills tab).
(function () {
  const params = new URLSearchParams(location.search);
  const scenario = params.get('ctx');
  const tok = (bytes) => Math.ceil(bytes / 4);
  const HOME = 'C:\\Users\\bruno';
  const f = (path, bytes, extra) => Object.assign({
    path, name: path.split('\\').pop(), dir: path.slice(0, path.lastIndexOf('\\')), exists: true, bytes, tokens: tok(bytes), imports: 0, missingImports: 0,
  }, extra || {});

  const empty = scenario === 'empty';
  const problems = scenario === 'problems';
  const db = {
    solution: empty ? [] : [
      f('C:\\Work\\Shared\\team-rules.md', 6200, { imports: 2 }),
      f('C:\\Work\\Shared\\workflows\\review.md', 3100),
      ...(problems ? [f('C:\\Work\\Shared\\old-conventions.md', 0, { exists: false, tokens: 0 }), f('C:\\Work\\Shared\\architecture-notes.md', 38000)] : []),
    ],
    global: empty ? [] : [f('C:\\Work\\Shared\\personal-style.md', 1800), ...(problems ? [f('D:\\Docs\\gone.md', 0, { exists: false, tokens: 0, missingImports: 1 })] : [])],
    rules: empty ? [] : [
      f(HOME + '\\.claude\\rules\\testing.md', 2400, { enabled: true }),
      f(HOME + '\\.claude\\rules\\csharp-style.md', 1500, { enabled: true }),
      f(HOME + '\\.claude\\rules-disabled\\legacy-api.md', 5200, { enabled: false }),
    ],
    cli: [
      f(HOME + '\\.claude\\CLAUDE.md', 3300, { kind: 'user', imports: 1 }),
      f('C:\\src\\Contoso.Shop\\CLAUDE.md', 5400, { kind: 'project', imports: problems ? 3 : 1, missingImports: problems ? 1 : 0 }),
      f('C:\\src\\Contoso.Shop\\CLAUDE.local.md', 600, { kind: 'local' }),
    ],
    sharedFile: HOME + '\\.claude\\rules\\claude-vs-shared.md',
    skills: {
      personal: empty ? [] : [
        { name: 'code-review', description: 'Reviews a change for bugs, naming and test gaps before a commit.', path: HOME + '\\.claude\\skills\\code-review', enabled: true, hasScripts: false, source: 'personal' },
        { name: 'ef-migrations', description: 'Creates and verifies Entity Framework Core migrations safely.', path: HOME + '\\.claude\\skills\\ef-migrations', enabled: true, hasScripts: true, source: 'personal' },
        { name: 'release-notes', description: 'Drafts release notes from merged pull requests.', path: HOME + '\\.claude\\skills\\release-notes', enabled: false, hasScripts: false, source: 'personal' },
      ],
      project: empty ? [] : [
        { name: 'contoso-conventions', description: 'Naming, layering and DI conventions used in Contoso.Shop.', path: 'C:\\src\\Contoso.Shop\\.claude\\skills\\contoso-conventions', enabled: true, hasScripts: false, source: 'project' },
      ],
      plugins: empty ? [] : [
        { name: 'frontend-design', description: 'Guidance for distinctive UI work.', path: HOME + '\\.claude\\plugins\\cache\\design', enabled: true, hasScripts: false, source: 'plugin', plugin: 'design' },
        { name: 'ux-copy', description: 'Writes and reviews microcopy.', path: HOME + '\\.claude\\plugins\\cache\\design', enabled: true, hasScripts: false, source: 'plugin', plugin: 'design' },
      ],
      hasProject: true,
    },
  };
  let pickCount = 0;

  function ctxList() {
    const all = [...db.solution, ...db.global, ...db.rules.filter((r) => r.enabled), ...db.cli.filter((c) => c.exists !== false)].filter((x) => x.exists);
    const own = [...db.solution, ...db.global, ...db.rules.filter((r) => r.enabled)].filter((x) => x.exists);
    return {
      solution: db.solution, global: db.global, rules: db.rules, cli: db.cli, sharedFile: db.sharedFile,
      totals: { files: own.length, tokens: own.reduce((n, x) => n + x.tokens, 0), all: all.length },
    };
  }
  const skillsList = () => JSON.parse(JSON.stringify(db.skills));
  const find = (list, path) => list.findIndex((x) => x.path.toLowerCase() === String(path).toLowerCase());

  const handlers = {
    contextList: () => ctxList(),
    contextPickFiles: () => {
      const picks = [['C:\\Work\\Shared\\api-guidelines.md', 4100], ['C:\\Work\\Shared\\security-checklist.md', 2700]];
      const p = picks[pickCount++ % picks.length];
      return { paths: [p[0]] , bytes: p[1] };
    },
    contextAdd: (m) => {
      const target = m.scope === 'global' ? db.global : db.solution;
      (m.paths || []).forEach((p) => { if (find(target, p) < 0) target.push(f(p, p.includes('security') ? 2700 : 4100)); });
      return ctxList();
    },
    contextRemove: (m) => {
      const target = m.scope === 'global' ? db.global : db.solution;
      const i = find(target, m.path);
      if (i >= 0) target.splice(i, 1);
      return ctxList();
    },
    contextSetRuleEnabled: (m) => {
      const i = find(db.rules, m.path);
      if (i >= 0) {
        const r = db.rules[i];
        r.enabled = !!m.enabled;
        r.path = HOME + (r.enabled ? '\\.claude\\rules\\' : '\\.claude\\rules-disabled\\') + r.name;
        r.dir = r.path.slice(0, r.path.lastIndexOf('\\'));
      }
      return ctxList();
    },
    contextDeleteRule: (m) => { const i = find(db.rules, m.path); if (i >= 0) db.rules.splice(i, 1); return ctxList(); },
    skillsList: () => skillsList(),
    skillsPickSource: () => ({ path: 'C:\\Downloads\\sql-tuning.zip', kind: 'zip' }),
    skillsInspect: (m) => {
      const name = /sql-tuning/.test(m.path) ? 'sql-tuning' : 'skill';
      return {
        name, description: 'Finds slow queries and proposes indexes for SQL Server.', origin: m.path, kind: 'zip',
        files: ['SKILL.md', 'scripts/explain.ps1', 'references/indexes.md'], fileCount: 3, hasScripts: true, hasProject: true,
        conflicts: { personal: db.skills.personal.some((s) => s.name === name), project: db.skills.project.some((s) => s.name === name) },
      };
    },
    skillsInstall: (m) => {
      const list = m.scope === 'project' ? db.skills.project : db.skills.personal;
      const name = 'sql-tuning';
      const i = list.findIndex((s) => s.name === name);
      const base = m.scope === 'project' ? 'C:\\src\\Contoso.Shop\\.claude\\skills\\' : HOME + '\\.claude\\skills\\';
      const item = { name, description: 'Finds slow queries and proposes indexes for SQL Server.', path: base + name, enabled: true, hasScripts: true, source: m.scope };
      if (i >= 0) list[i] = item; else list.push(item);
      return skillsList();
    },
    skillsSetEnabled: (m) => {
      const list = m.scope === 'project' ? db.skills.project : db.skills.personal;
      const s = list.find((x) => x.name === m.name);
      if (s) s.enabled = !!m.enabled;
      return skillsList();
    },
    skillsRemove: (m) => {
      const list = m.scope === 'project' ? db.skills.project : db.skills.personal;
      const i = list.findIndex((x) => x.name === m.name);
      if (i >= 0) list.splice(i, 1);
      return skillsList();
    },
  };

  window.__ctxMock = {
    handles: (type) => Object.prototype.hasOwnProperty.call(handlers, type),
    run: (m) => handlers[m.type](m),
    contextWarning: problems ? 'Context file not found: C:\\Work\\Shared\\old-conventions.md (skipped).' : null,
    // Opens the panel once the app has booted (for the dev harness and screenshots).
    scenario: scenario === 'skills' ? 'skills' : (scenario ? 'context' : null),
  };
})();
