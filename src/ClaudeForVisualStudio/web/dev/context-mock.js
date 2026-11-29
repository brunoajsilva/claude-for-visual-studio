// Mock of the Context and skills host requests (see Services/ContextService.cs and SkillService.cs).
// Scenarios: ?ctx=1 (populated), ?ctx=empty, ?ctx=problems (missing files and imports, heavy file), ?ctx=nosolution, ?ctx=skills (opens the Skills tab).
(function () {
  const params = new URLSearchParams(location.search);
  const scenario = params.get('ctx');
  const HOME = 'C:\\Users\\bruno';

  const empty = scenario === 'empty';
  const problems = scenario === 'problems';
  const noSolution = scenario === 'nosolution';
  const HEAVY = 5000;

  // One flat list like the host builds it; `tokens` stands in for the resolved size of a file with its imports.
  const item = (scope, kind, path, tokens, extra) => Object.assign({
    scope, kind, path, name: path.split('\\').pop(), dir: path.slice(0, path.lastIndexOf('\\')), role: null,
    exists: true, enabled: true, tokens, imports: [], appliesTo: null,
  }, extra || {});
  const imp = (path, exists) => ({ path, exists: exists !== false });
  const SHARED = 'C:\\Work\\Shared\\';
  let items = [];
  if (!empty) {
    items.push(item('global', 'cli', HOME + '\\.claude\\CLAUDE.md', 825, { role: 'user' }));
    items.push(item('global', 'rule', HOME + '\\.claude\\rules\\testing.md', 600, { name: 'testing.md', appliesTo: ['**/*.cs'] }));
    items.push(item('global', 'rule', HOME + '\\.claude\\rules\\csharp-style.md', 375, { name: 'csharp-style.md' }));
    items.push(item('global', 'rule', HOME + '\\.claude\\rules-disabled\\legacy-api.md', 1300, { name: 'legacy-api.md', enabled: false }));
    items.push(item('global', 'added', SHARED + 'personal-style.md', 450));
    if (problems) items.push(item('global', 'added', 'D:\\Docs\\gone.md', 0, { exists: false }));
    if (!noSolution) {
      items.push(item('solution', 'cli', 'C:\\src\\Contoso.Shop\\CLAUDE.md', 1350, { role: 'project', imports: problems ? [imp(SHARED + 'workflows\\build.md'), imp(SHARED + 'old.md', false)] : [imp(SHARED + 'workflows\\build.md')] }));
      items.push(item('solution', 'cli', 'C:\\src\\Contoso.Shop\\CLAUDE.local.md', 150, { role: 'local' }));
      items.push(item('solution', 'added', SHARED + 'team-rules.md', 1550, { imports: [imp(SHARED + 'workflows\\build.md'), imp(SHARED + 'workflows\\review.md')] }));
      items.push(item('solution', 'added', SHARED + 'workflows\\review.md', 775));
      if (problems) {
        items.push(item('solution', 'added', SHARED + 'architecture-notes.md', 9500));
        items.push(item('solution', 'added', SHARED + 'old-conventions.md', 0, { exists: false }));
      }
    }
  }
  let pickCount = 0;
  const KINDS = { cli: 0, rule: 1, added: 2 };

  function group(scope) {
    const list = items.filter((i) => i.scope === scope).map((i) => Object.assign({ heavy: i.tokens > HEAVY }, i))
      .sort((a, b) => KINDS[a.kind] - KINDS[b.kind] || (a.kind === 'cli' ? 0 : a.name.toLowerCase().localeCompare(b.name.toLowerCase())));
    return { items: list, count: list.length, tokens: list.filter(counts).reduce((n, i) => n + i.tokens, 0) };
  }
  const loaded = (i) => i.exists && i.enabled;
  const onDemand = (i) => !!(i.appliesTo && i.appliesTo.length);
  const counts = (i) => loaded(i) && !onDemand(i);

  function ctxList() {
    const g = group('global'), s = group('solution');
    const all = g.items.concat(s.items);
    return {
      hasSolution: !noSolution, sharedFile: HOME + '\\.claude\\rules\\claude-vs-shared.md',
      groups: { global: g, solution: s },
      totals: {
        startTokens: g.tokens + s.tokens, globalTokens: g.tokens, solutionTokens: s.tokens,
        onDemandTokens: all.filter((i) => loaded(i) && onDemand(i)).reduce((n, i) => n + i.tokens, 0),
        missingFiles: all.filter((i) => i.kind === 'added' && !i.exists).length,
        missingImports: all.filter(loaded).reduce((n, i) => n + i.imports.filter((x) => !x.exists).length, 0),
        heavyFiles: all.filter((i) => i.enabled && i.tokens > HEAVY).length,
      },
    };
  }
  const findItem = (scope, path) => items.findIndex((i) => i.scope === scope && i.kind === 'added' && i.path.toLowerCase() === String(path).toLowerCase());
  const bytesOf = (p) => (/security/.test(p) ? 690 : 1030);
  const addItem = (scope, path) => { if (findItem(scope, path) < 0) items.push(item(scope, 'added', path, bytesOf(path))); };

  const db = {
    skills: {
      personal: empty ? [] : [
        { name: 'code-review', description: 'Reviews a change for bugs, naming and test gaps before a commit.', path: HOME + '\\.claude\\skills\\code-review\\SKILL.md', enabled: true, hasScripts: false, source: 'personal' },
        { name: 'ef-migrations', description: 'Creates and verifies Entity Framework Core migrations safely.', path: HOME + '\\.claude\\skills\\ef-migrations\\SKILL.md', enabled: true, hasScripts: true, source: 'personal' },
        { name: 'release-notes', description: 'Drafts release notes from merged pull requests.', path: HOME + '\\.claude\\skills-disabled\\release-notes\\SKILL.md', enabled: false, hasScripts: false, source: 'personal' },
      ],
      project: empty || noSolution ? [] : [
        { name: 'contoso-conventions', description: 'Naming, layering and DI conventions used in Contoso.Shop.', path: 'C:\\src\\Contoso.Shop\\.claude\\skills\\contoso-conventions\\SKILL.md', enabled: true, hasScripts: false, source: 'project' },
      ],
      plugins: empty ? [] : [
        { name: 'frontend-design', description: 'Guidance for distinctive UI work.', path: HOME + '\\.claude\\plugins\\cache\\design\\skills\\frontend-design\\SKILL.md', enabled: true, hasScripts: false, source: 'plugin', plugin: 'design' },
        { name: 'ux-copy', description: 'Writes and reviews microcopy.', path: HOME + '\\.claude\\plugins\\cache\\design\\skills\\ux-copy\\SKILL.md', enabled: true, hasScripts: false, source: 'plugin', plugin: 'design' },
        { name: 'seo-audit', description: 'Runs a search engine optimisation audit.', path: HOME + '\\.claude\\plugins\\cache\\marketing\\skills\\seo-audit\\SKILL.md', enabled: true, hasScripts: false, source: 'plugin', plugin: 'marketing' },
      ],
      hasProject: !noSolution,
    },
  };
  const skillsList = () => JSON.parse(JSON.stringify(db.skills));
  const find = (list, path) => list.findIndex((x) => x.path.toLowerCase() === String(path).toLowerCase());

  const handlers = {
    contextList: () => ctxList(),
    contextPickFiles: () => {
      const picks = ['C:\\Work\\Shared\\api-guidelines.md', 'C:\\Work\\Shared\\security-checklist.md'];
      return { paths: [picks[pickCount++ % picks.length]] };
    },
    contextAdd: (m) => { (m.paths || []).forEach((p) => addItem(m.scope, p)); return ctxList(); },
    contextRemove: (m) => { const i = findItem(m.scope, m.path); if (i >= 0) items.splice(i, 1); return ctxList(); },
    contextSetEnabled: (m) => { const i = findItem(m.scope, m.path); if (i < 0) throw new Error('The file is not in the list: ' + m.path); items[i].enabled = !!m.enabled; return ctxList(); },
    contextMove: (m) => {
      const i = findItem(m.from, m.path);
      if (i < 0) throw new Error('The file is not in the list: ' + m.path);
      if (m.to === 'solution' && noSolution) throw new Error('Open a solution to use files that apply only to it.');
      items[i].scope = m.to;
      return ctxList();
    },
    revealFile: (m) => { console.log('[mock host] revealFile', m.path); return true; },
    contextSetRuleEnabled: (m) => {
      const i = items.findIndex((x) => x.kind === 'rule' && x.path.toLowerCase() === String(m.path).toLowerCase());
      if (i >= 0) {
        const r = items[i];
        r.enabled = !!m.enabled;
        r.path = HOME + (r.enabled ? '\\.claude\\rules\\' : '\\.claude\\rules-disabled\\') + r.name;
        r.dir = r.path.slice(0, r.path.lastIndexOf('\\'));
      }
      return ctxList();
    },
    contextDeleteRule: (m) => { const i = items.findIndex((x) => x.kind === 'rule' && x.path.toLowerCase() === String(m.path).toLowerCase()); if (i >= 0) items.splice(i, 1); return ctxList(); },
    skillsList: () => skillsList(),
    skillsPickSource: () => ({ path: 'C:\\Downloads\\sql-tuning.zip', kind: 'zip' }),
    skillsInspect: (m) => {
      const name = /sql-tuning/.test(m.path) ? 'sql-tuning' : 'skill';
      return {
        name, description: 'Finds slow queries and proposes indexes for SQL Server.', origin: m.path, kind: 'zip',
        files: ['SKILL.md', 'scripts/explain.ps1', 'references/indexes.md'], fileCount: 3, hasScripts: true, hasProject: !noSolution,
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
