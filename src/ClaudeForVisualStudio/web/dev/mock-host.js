// Mock host for developing the UI in a regular browser (open web/dev/dev.html).
// Imitates the C# host and a "claude" process speaking stream-json, including parallel subagents.
// Query parameters: speed=<multiplier>, theme=dark|light, lang=en|pt-PT, gateway=1 (proxy that lists models) | empty (proxy that lists none), pinned=1 (a pinned model ID without a proxy), modelfail=1 (the CLI refuses every model switch), plan=1 (subscription limits), overview=1 (open the Overview), nocache=1 (a proxy that reports no cache use).
(function () {
  const params = new URLSearchParams(location.search);

  // ?qa=fix|explainError|explain|tests: a light bulb action invoked in the editor (see QuickActions/*.cs).
  function quickAction(action) {
    const rel = 'Contoso.Shop.Core\\Services\\OrderService.cs';
    const diagnostics = action === 'fix' || action === 'explainError'
      ? [{ severity: 'error', line: 14, message: "CS0103: The name 'discount' does not exist in the current context" }]
      : undefined;
    return {
      action, path: 'C:\\src\\Contoso.Shop\\' + rel, rel, startLine: 11, endLine: 17, diagnostics,
      code: 'public decimal CalculateTotal(Order order)\n{\n    var total = order.Lines.Sum(l => l.Price * l.Quantity);\n    return total - discount;\n}',
    };
  }
  const SPEED = parseFloat(params.get('speed') || '1');
  const THEME = params.get('theme') || 'dark';
  const listeners = [];
  const procs = new Map();
  const toPage = (msg) => setTimeout(() => listeners.forEach((f) => f(msg)), 0);
  const reply = (id, result) => toPage({ type: 'response', id, ok: true, result });
  const fail = (id, error) => toPage({ type: 'response', id, ok: false, error });

  const ROOT = 'C:\\src\\Contoso.Shop';
  const FILES = [
    'Contoso.Shop.Api\\Program.cs', 'Contoso.Shop.Api\\Controllers\\OrdersController.cs', 'Contoso.Shop.Api\\Controllers\\AuthController.cs',
    'Contoso.Shop.Core\\Services\\OrderService.cs', 'Contoso.Shop.Core\\Services\\PricingService.cs', 'Contoso.Shop.Core\\Models\\Order.cs',
    'Contoso.Shop.Data\\ShopDbContext.cs', 'Contoso.Shop.Tests\\OrderServiceTests.cs', 'Contoso.Shop.Api\\appsettings.json',
  ];
  const FILE_TEXT = {
    'Contoso.Shop.Core\\Services\\OrderService.cs':
`using Contoso.Shop.Core.Models;

namespace Contoso.Shop.Core.Services;

public class OrderService
{
    private readonly IOrderRepository _orders;

    public OrderService(IOrderRepository orders) => _orders = orders;

    public decimal CalculateTotal(Order order)
    {
        decimal total = 0;
        foreach (var line in order.Lines)
            total += line.Price * line.Quantity;
        return total;
    }
}
`,
  };

  window.__cvMockHost = {
    listen: (f) => listeners.push(f),
    post: (msg) => handle(msg),
  };

  const DARK = { '--vs-bg': '#1f1f1f', '--vs-fg': '#e6e6e6', '--vs-accent': '#3794ff' };
  const LIGHT = { '--vs-bg': '#f5f5f5', '--vs-fg': '#1e1e1e', '--vs-muted': '#6b6b6b', '--vs-border': '#d4d4d4', '--vs-accent': '#005fb8', '--vs-input-bg': '#ffffff', '--vs-input-border': '#c8c8c8', '--vs-hover': '#e8e8e8', '--vs-button-bg': '#e5e5e5', '--vs-button-fg': '#1e1e1e', '--vs-code-bg': '#ffffff' };

  const mock = { builds: 0, tests: 0 };
  const later = (ms, f) => setTimeout(f, ms / SPEED);
  let gitCommitted = null; // branch of the simulated commit
  let gitPushFailed = false;
  const exceptionState = {
    reason: 'unhandled exception',
    exception: { type: 'System.NullReferenceException', message: 'Object reference not set to an instance of an object.', stackTrace: '   at Contoso.Shop.Core.Services.PricingService.ApplyDiscount(Order order) in C:\\src\\Contoso.Shop\\Contoso.Shop.Core\\Services\\PricingService.cs:line 18\n   at Contoso.Shop.Api.Controllers.OrdersController.Checkout(Int32 id) in C:\\src\\Contoso.Shop\\Contoso.Shop.Api\\Controllers\\OrdersController.cs:line 42' },
    location: { file: 'Contoso.Shop.Core/Services/PricingService.cs', fullPath: ROOT + '\\Contoso.Shop.Core\\Services\\PricingService.cs', line: 18, function: 'Contoso.Shop.Core.Services.PricingService.ApplyDiscount(Contoso.Shop.Core.Models.Order order)' },
    frames: [
      { function: 'Contoso.Shop.Core.Services.PricingService.ApplyDiscount(Order order)', file: 'Contoso.Shop.Core/Services/PricingService.cs', line: 18 },
      { function: 'Contoso.Shop.Api.Controllers.OrdersController.Checkout(int id)', file: 'Contoso.Shop.Api/Controllers/OrdersController.cs', line: 42 },
      { function: '[External Code]' },
    ],
    locals: [
      { name: 'this', type: 'Contoso.Shop.Core.Services.PricingService', value: '{Contoso.Shop.Core.Services.PricingService}' },
      { name: 'order', type: 'Contoso.Shop.Core.Models.Order', value: '{Order #1042}', members: [{ name: 'Id', value: '1042' }, { name: 'Customer', value: 'null' }, { name: 'Lines', value: 'Count = 3' }] },
      { name: 'discount', type: 'decimal', value: '0' },
    ],
  };

  function ideTool(tool, args) {
    switch (tool) {
      case 'build': {
        const fail = ++mock.builds === 1 && params.get('buildfail') !== '0';
        return { isError: fail, text: fail ? "Solution build failed: 1 error(s).\n- Contoso.Shop.Core\\Services\\OrderService.cs(14): The name 'l' does not exist in the current context" : 'Solution build succeeded with no errors (2 warning(s), 9s).',
          data: fail ? { ok: false, errors: [{ file: 'Contoso.Shop.Core\\Services\\OrderService.cs', line: 14, description: "CS0103: The name 'l' does not exist in the current context", severity: 'error' }], warnings: 2, durationMs: 9000 } : { ok: true, errors: [], warnings: 2, durationMs: 9000 } };
      }
      case 'run_tests': {
        const fail = ++mock.tests === 1 && params.get('testfail') === '1';
        return { isError: fail, text: fail ? 'Some tests failed: 41 passed, 1 failed.' : 'All tests passed: 42 passed, 0 failed.',
          data: fail ? { ok: false, total: 42, passed: 41, failed: 1, failures: [{ name: 'OrderServiceTests.CalculateTotal_RoundsHalfUp', message: 'Assert.Equal() Failure\nExpected: 10.01\nActual:   10.00', stack: 'at OrderServiceTests.CalculateTotal_RoundsHalfUp() in OrderServiceTests.cs:line 31' }] } : { ok: true, total: 42, passed: 42, failed: 0, failures: [] } };
      }
      case 'find_references':
        return { isError: false, text: '4 reference(s) to Contoso.Shop.Core.Services.OrderService.CalculateTotal(Order) (defined in Contoso.Shop.Core/Services/OrderService.cs:11)\nContoso.Shop.Api/Controllers/OrdersController.cs\n  42: var total = _orders.CalculateTotal(order);\n  77: return Ok(_orders.CalculateTotal(order));\nContoso.Shop.Tests/OrderServiceTests.cs\n  18: var total = sut.CalculateTotal(order);\n  31: Assert.Equal(10.01m, sut.CalculateTotal(order));' };
      case 'get_type_info':
        return { isError: false, text: 'public sealed class Azure.Messaging.ServiceBus.ServiceBusProcessor\nAssembly: Azure.Messaging.ServiceBus 7.18.2.0 (used by Contoso.Shop.Infrastructure)\nBase: ServiceBusProcessor · Implements: IAsyncDisposable\nProvides an event based mechanism for receiving messages from a Service Bus queue or subscription.\n\nProperties (4)\n- string EntityPath { get; } — The path of the Service Bus entity that the processor is connected to.\n- bool IsProcessing { get; } — Whether the processor is currently running.\n- int PrefetchCount { get; } — The number of messages that will be eagerly requested from the entity.\n- ServiceBusReceiveMode ReceiveMode { get; } — The receive mode used by the processor.\n\nMethods (4)\n- Task StartProcessingAsync(CancellationToken cancellationToken = default) — Starts processing messages.\n- Task StopProcessingAsync(CancellationToken cancellationToken = default) — Stops processing messages.\n- virtual Task CloseAsync(CancellationToken cancellationToken = default) — Closes the processor.\n- [Obsolete: use ProcessMessageAsync] void Dispose()\n\nEvents (2)\n- event Func<ProcessMessageEventArgs, Task> ProcessMessageAsync — Fires when a message is received.\n- event Func<ProcessErrorEventArgs, Task> ProcessErrorAsync — Fires when an error occurs.\n' };
      case 'get_solution_structure':
        return { isError: false, text: 'Solution Contoso.Shop (Debug|Any CPU), startup project: Contoso.Shop.Api\n5 projects:\n\n' +
          'Contoso.Shop.Api  (C#, Exe, net8.0)  Contoso.Shop.Api/Contoso.Shop.Api.csproj\n  references: Contoso.Shop.Core, Contoso.Shop.Infrastructure\n  packages: Microsoft.AspNetCore.OpenApi 8.0.11, Swashbuckle.AspNetCore 6.9.0\n\n' +
          'Contoso.Shop.Core  (C#, Library, net8.0; netstandard2.0)  Contoso.Shop.Core/Contoso.Shop.Core.csproj\n  references: none\n  packages: none\n\n' +
          'Contoso.Shop.Infrastructure  (C#, Library, net8.0)  Contoso.Shop.Infrastructure/Contoso.Shop.Infrastructure.csproj\n  references: Contoso.Shop.Core\n  packages: Azure.Messaging.ServiceBus 7.18.2, Dapper 2.1.35\n\n' +
          'Contoso.Shop.Tests  (C#, Library, net8.0)  Contoso.Shop.Tests/Contoso.Shop.Tests.csproj\n  references: Contoso.Shop.Core\n  packages: xunit 2.9.2, Moq 4.20.72\n' };
      case 'get_outline':
        return { isError: false, avoidedChars: 24800, text: 'Contoso.Shop.Core/Services/OrderService.cs (640 lines)\n' +
          'public class OrderService : IOrderService   12-640\n' +
          '  public OrderService(IOrderRepository repository, IPricing pricing)   31-44\n' +
          '  public Task<Order> GetAsync(int id)   46-71  // Loads an order with its lines.\n' +
          '  public decimal CalcTotal(Order order)   212-248  // Total with line discounts.\n' +
          '  private void ApplyDiscounts(Order order, Customer customer)   250-311\n' +
          '  … 36 more members\n' +
          'Ranges are start-end lines (1-based). Read with offset = start and limit = end - start + 1.\n' };
      case 'rename_symbol': {
        const head = `Rename ${args.name} → ${args.newName}: 23 change(s) in 9 file(s)\n- Contoso.Shop.Tests/OrderServiceTests.cs  9\n- Contoso.Shop.Core/Services/OrderService.cs  5\n- Contoso.Shop.Api/Controllers/OrdersController.cs  4\n- … 6 more file(s)\n`;
        return args.preview ? { isError: false, text: head }
          : { isError: false, avoidedChars: 3900, text: head + 'Applied and saved by Visual Studio. No compiler errors in the changed files. Re-read a changed range before editing it.\n' };
      }
      case 'apply_code_fix':
        return args.fix ? { isError: false, avoidedChars: 120, text: `${args.fix} [CS0246]: 1 change(s) in 1 file(s)\n- ${args.file}  1\nApplied and saved by Visual Studio.\n` }
          : { isError: false, text: `Fixes Visual Studio offers on line ${args.line} (call again with 'fix' set to one title):\n- using System.Text;   [CS0246]\n- System.Text.StringBuilder   [CS0246]\n` };
      case 'get_debug_state':
        return { isError: false, text: 'Debugger paused (unhandled exception).\nException: System.NullReferenceException' };
      default:
        return { isError: false, text: 'ok' };
    }
  }

  function tool_delay(t) { return t === 'build' ? 2500 : t === 'run_tests' ? 3500 : 400; }

  function handle(m) {
    if (window.__ctxMock && window.__ctxMock.handles(m.type)) {
      try { const res = window.__ctxMock.run(m); return later(150, () => reply(m.id, res)); } catch (e) { return fail(m.id, String(e.message || e)); }
    }
    switch (m.type) {
      case 'ide':
        return later(tool_delay(m.tool), () => reply(m.id, ideTool(m.tool, m.args)));
      case 'toolUsage':
        return reply(m.id, { since: new Date(Date.now() - 14 * 864e5).toISOString(), tools: {
          find_symbol: { calls: 31, errors: 0, totalMs: 9200, resultChars: 41200 },
          find_references: { calls: 18, errors: 1, totalMs: 7100, resultChars: 52800 },
          build: { calls: 14, errors: 6, totalMs: 154000, resultChars: 9800 },
          get_diagnostics: { calls: 9, errors: 0, totalMs: 4300, resultChars: 6100 },
          go_to_definition: { calls: 7, errors: 0, totalMs: 2100, resultChars: 11900 },
          run_tests: { calls: 3, errors: 1, totalMs: 61000, resultChars: 4300 },
          get_debug_state: { calls: 1, errors: 0, totalMs: 300, resultChars: 2900 },
        } });
      case 'toolUsageReset':
        return reply(m.id, null);
      case 'debugState':
        return reply(m.id, exceptionState);
      case 'gitStatus': // ?git=github|other|clean|pushfail, ?branch=<current branch>
        return later(500, () => reply(m.id, {
          repo: ROOT, branch: gitCommitted || params.get('branch') || 'develop', remote: 'https://dev.azure.com/contoso/Shop/_git/Contoso.Shop',
          provider: { github: 'github', other: 'other' }[params.get('git')] || 'azure',
          defaultBranch: 'develop', remoteBranches: ['develop', 'main', 'release/2026.12', 'feature/pricing-cache'], hasUpstream: true, ahead: gitCommitted || params.get('git') === 'clean' ? 1 : 0,
          files: gitCommitted || params.get('git') === 'clean' ? [] : [
            { path: 'Contoso.Shop.Core/Services/OrderService.cs', status: 'modified', add: 2, del: 4 },
            { path: 'Contoso.Shop.Core/Services/PricingService.cs', status: 'modified', add: 11, del: 3 },
            { path: 'Contoso.Shop.Tests/PricingServiceTests.cs', status: 'new', add: 64, del: 0 },
          ],
        }));
      case 'gitSuggest':
        return later(1800, () => reply(m.id, {
          commit: 'Fix order total calculation with discounts and rounding\n\n- CalculateTotal applies each line discount\n- Rounds to 2 decimals with MidpointRounding.AwayFromZero\n- Tests for PricingService',
          title: 'Fix order total calculation with discounts and rounding',
          description: '## Summary\nThe order total ignored per-line discounts and was not rounded.\n\n- `CalculateTotal` applies `Discount` per line\n- Rounds to 2 decimals (`AwayFromZero`)\n- 6 new tests in `PricingServiceTests`\n\nVerified with the Visual Studio build and tests.',
        }));
      case 'gitCommit':
        return later(700, () => {
          gitCommitted = m.newBranch || params.get('branch') || 'develop';
          reply(m.id, { sha: 'a1b2c3d', branch: gitCommitted });
        });
      case 'gitPush':
        if (params.get('git') === 'pushfail' && !gitPushFailed) {
          gitPushFailed = true; // fails once, so going back and trying again can be tested
          return later(900, () => fail(m.id, 'remote: Permission to contoso/shop.git denied.\nfatal: unable to access the remote repository: The requested URL returned error: 403'));
        }
        return later(1200, () => reply(m.id, null));
      case 'gitCreatePr':
        return later(1200, () => reply(m.id, { id: 4821, url: 'https://dev.azure.com/contoso/Shop/_git/Contoso.Shop/pullrequest/4821', provider: 'azure' }));
      case 'gitRemoveWorktree':
        return later(400, () => reply(m.id, null));
      case 'hello':
        if (params.get('overview')) later(600, () => toPage({ type: 'command', name: 'showOverview' }));
        if (params.get('exc')) later(2500, () => toPage({ type: 'debugException', state: exceptionState }));
        if (params.get('qa')) later(1500, () => toPage({ type: 'command', name: 'quickAction', arg: quickAction(params.get('qa')) }));
        if (window.__ctxMock && window.__ctxMock.scenario) later(900, () => toPage({ type: 'command', name: 'context', arg: window.__ctxMock.scenario === 'skills' ? 'skills' : undefined }));
        return reply(m.id, {
          cliFound: params.get('nocli') ? false : true,
          workspaceRoot: ROOT,
          solutionName: 'Contoso.Shop',
          settings: { allowBypass: false, autoVerify: params.get('verify') || 'build' },
          gateway: params.get('gateway') ? { host: 'ai.cliente.pt', discovery: true } : null,
          theme: { dark: THEME !== 'light', vars: THEME === 'light' ? LIGHT : DARK },
          editorContext: { path: ROOT + '\\Contoso.Shop.Core\\Services\\OrderService.cs', rel: 'Contoso.Shop.Core\\Services\\OrderService.cs', selection: { startLine: 11, endLine: 17, text: FILE_TEXT['Contoso.Shop.Core\\Services\\OrderService.cs'].split('\n').slice(10, 17).join('\n') } },
        });
      case 'startProcess': {
        const p = new FakeCli(m.sid, m);
        procs.set(m.sid, p);
        return reply(m.id, { pid: 4242, contextWarning: window.__ctxMock ? window.__ctxMock.contextWarning : null });
      }
      case 'write': {
        const p = procs.get(m.sid);
        if (p) m.data.split('\n').filter(Boolean).forEach((l) => p.input(JSON.parse(l)));
        return;
      }
      case 'kill': {
        const p = procs.get(m.sid);
        if (p) p.kill();
        return;
      }
      case 'searchFiles': {
        const q = (m.query || '').toLowerCase();
        return reply(m.id, FILES.filter((f) => f.toLowerCase().includes(q)).map((f) => ({ path: ROOT + '\\' + f, rel: f })));
      }
      case 'readFile': {
        const rel = Object.keys(FILE_TEXT).find((k) => m.path.endsWith(k) || m.path.replace(/\//g, '\\').endsWith(k));
        return reply(m.id, rel ? { exists: true, text: FILE_TEXT[rel] } : { exists: false, text: '' });
      }
      case 'getErrors':
        return reply(m.id, [
          { file: 'Contoso.Shop.Api\\Controllers\\OrdersController.cs', line: 42, code: 'CS0103', description: "The name 'discount' does not exist in the current context", severity: 'error' },
          { file: 'Contoso.Shop.Core\\Services\\PricingService.cs', line: 18, code: 'CS8602', description: 'Dereference of a possibly null reference.', severity: 'warning' },
        ]);
      case 'listHistory':
        return reply(m.id, [
          { sessionId: 'a1', title: 'Add pagination to the orders endpoint', mtime: Date.now() - 3600e3 * 3, cwd: ROOT },
          { sessionId: 'a2', title: 'Migrate Newtonsoft.Json to System.Text.Json', mtime: Date.now() - 86400e3 * 2, cwd: ROOT },
        ]);
      case 'loadHistory':
        return reply(m.id, { lines: [
          JSON.stringify({ type: 'user', message: { role: 'user', content: 'Add pagination to the GET /orders endpoint' }, timestamp: new Date(Date.now() - 3600e3 * 3).toISOString() }),
          JSON.stringify({ type: 'assistant', message: { id: 'h1', role: 'assistant', content: [{ type: 'text', text: 'Done. The endpoint now accepts `page` and `pageSize` (max 100) and returns the total in the `X-Total-Count` header.' }] } }),
        ] });
      case 'createWorktree':
        return reply(m.id, { path: ROOT + '-wt\\claude-' + Math.random().toString(36).slice(2, 6), branch: 'claude/' + ['otimizar-queries', 'testes-pricing', 'refactor-auth'][Math.floor(Math.random() * 3)] });
      case 'updateCheck':
        // ?update=1 pretends the feed has a newer release.
        return reply(m.id, params.get('update')
          ? { installed: '1.1.20', latest: '1.2.21', releaseUrl: 'https://github.com/brunoajsilva/claude-for-visual-studio/releases/tag/v1.2.21' }
          : { installed: '1.1.20' });
      case 'updateOpen': case 'restartVisualStudio':
        console.log('[mock host]', m.type);
        return reply(m.id, null);
      case 'openFile': case 'openDiff': case 'openExternal': case 'insertText': case 'saveSettings': case 'copy': case 'attention': case 'statusBar':
        console.log('[mock host]', m.type, m);
        if (m.id) reply(m.id, true);
        return;
      default:
        if (m.id) fail(m.id, 'not implemented: ' + m.type);
    }
  }

  // ------------------------------------------------------------------
  // Simulated "claude" process
  // ------------------------------------------------------------------
  let msgSeq = 0;
  class FakeCli {
    constructor(id, opts) {
      this.id = id;
      this.sessionId = 'sess-' + Math.random().toString(36).slice(2, 10);
      this.timers = [];
      this.waiters = new Map();
      this.alive = true;
      this.mode = opts.args.includes('--permission-mode') ? opts.args[opts.args.indexOf('--permission-mode') + 1] : 'default';
      this.cost = 0;
      this.mcp = opts.args.includes('--mcp-config');
      this.mcpSeq = 0;
    }
    // MCP request to the page (as the real CLI does with "sdk" servers).
    mcpRequest(method, params) {
      const request_id = 'mcp-' + Math.random().toString(36).slice(2, 8);
      const id = this.mcpSeq++;
      this.out({ type: 'control_request', request_id, request: { subtype: 'mcp_message', server_name: 'visualstudio', message: { jsonrpc: '2.0', id, method, params } } });
      return new Promise((res) => this.waiters.set(request_id, (r) => res(r && r.mcp_response)));
    }
    out(obj) { if (this.alive) toPage({ type: 'stdout', sid: this.id, line: JSON.stringify(Object.assign({ session_id: this.sessionId }, obj)) }); }
    kill() { this.alive = false; this.timers.forEach(clearTimeout); }
    input(m) {
      if (m.type === 'control_request') {
        const r = m.request;
        if (r.subtype === 'initialize') {
          return this.out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
            models: [
              { value: 'default', displayName: 'Default (recommended)', description: 'Sonnet 5.5 · Efficient for routine tasks' },
              { value: 'opus', displayName: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks' },
              { value: 'haiku', displayName: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers' },
              ...(params.get('pinned') ? [{ value: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'Pinned in availableModels' }] : []),
              ...(params.get('gateway') === '1' ? [
                { value: 'claude-sonnet-4-6', displayName: 'Cliente Sonnet 4.6', description: 'Via proxy do cliente' },
                { value: 'empresa-claude-opus-4-8', displayName: 'Opus 4.8', description: 'From gateway (empresa-claude-opus-4-8)' },
              ] : []),
            ],
            commands: [
              { name: 'compact', description: 'Clear conversation history but keep a summary in context' },
              { name: 'init', description: 'Initialize a new CLAUDE.md file with codebase documentation' },
              { name: 'code-review', description: 'Review the current changes' },
              { name: 'agents', description: 'Manage agent configurations' },
              { name: 'context', description: 'Visualize current context usage' },
            ],
            current_permission_mode: this.mode,
          } } });
          if (this.mcp) {
            this.mcpRequest('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code' } })
              .then(() => this.mcpRequest('tools/list', {}))
              .then((r) => { this.mcpTools = (r && r.result && r.result.tools) || []; console.log('[mock cli] VS tools:', this.mcpTools.map((t) => t.name).join(', ')); });
          }
          return;
        }
        if (r.subtype === 'set_permission_mode') { this.mode = r.mode; return this.out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { mode: r.mode } } }); }
        if (r.subtype === 'get_context_usage') {
          const used = 21000 + Math.round(this.cost * 180000);
          const cats = [
            { id: 'system_prompt', name: 'System prompt', tokens: 3100, kind: 'used' },
            { id: 'system_tools', name: 'System tools', tokens: 11800, kind: 'used' },
            { id: 'mcp_tools', name: 'MCP tools', tokens: 2400, kind: 'used' },
            { id: 'memory_files', name: 'Memory files (CLAUDE.md)', tokens: 900, kind: 'used' },
            { id: 'custom_agents', name: 'Custom agents', tokens: 600, kind: 'used' },
            { id: 'messages', name: 'Messages', tokens: Math.max(0, used - 18800), kind: 'used' },
            { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33000, kind: 'buffer' },
          ];
          const total = cats.filter((c) => c.kind === 'used').reduce((n, c) => n + c.tokens, 0);
          cats.push({ id: 'free_space', name: 'Free space', tokens: 200000 - total - 33000, kind: 'free' });
          return this.out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { categories: cats, totalTokens: total, maxTokens: 200000, rawMaxTokens: 200000, autocompactSource: params.get('nocache') ? 'unknown-model' : 'model-default', percentage: total / 2000, model: 'claude-sonnet-5-5' } } });
        }
        if (r.subtype === 'get_usage') {
          return this.out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {
            session: { total_cost_usd: this.cost, total_api_duration_ms: Math.round(this.cost * 400000), total_duration_ms: 0, total_lines_added: Math.round(this.cost * 120), total_lines_removed: Math.round(this.cost * 40), model_usage: this.modelUsage() },
            subscription_type: params.get('plan') ? 'max' : null,
            rate_limits_available: !!params.get('plan'),
            rate_limits: params.get('plan') ? { five_hour: { utilization: 42, resets_at: new Date(Date.now() + 2.5 * 3600e3).toISOString() }, seven_day: { utilization: 71, resets_at: new Date(Date.now() + 3 * 86400e3).toISOString() } } : null,
          } } });
        }
        if (r.subtype === 'side_question') {
          this.cost += 0.002;
          return this.later(500, () => this.out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { response: 'ok', synthetic: false } } }));
        }
        if (r.subtype === 'set_model') {
          if (params.get('modelfail')) return this.later(300, () => this.out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'API error: 404 model not found · model not changed' } }));
          return this.out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
        }
        if (r.subtype === 'interrupt') {
          this.timers.forEach(clearTimeout);
          this.timers = [];
          this.out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
          return this.later(200, () => this.out({ type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 1000, total_cost_usd: this.cost }));
        }
        return;
      }
      if (m.type === 'control_response') {
        const w = this.waiters.get(m.response.request_id);
        if (w) { this.waiters.delete(m.response.request_id); w(m.response.response); }
        return;
      }
      if (m.type === 'user') {
        const text = (m.message.content.find((b) => b.type === 'text') || {}).text || '';
        const prompt = text.replace(/<ide_[\s\S]*?<\/ide_\w+>\s*/g, '');
        this.out({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', permissionMode: this.mode, tools: [] });
        // Scenario selection accepts English and Portuguese prompts, matching the UI languages.
        if (/renam|renome/i.test(prompt)) this.tokenSaverScenario();
        else if (/referenc|refer[eê]ncia/i.test(prompt)) this.referencesScenario();
        else if (/^(The build failed|The tests failed|A compilação falhou|Os testes falharam)/.test(prompt)) this.fixScenario();
        else if (/background|segundo plano/i.test(prompt)) this.backgroundScenario();
        else if (/agent|paralel|parallel/i.test(prompt)) this.parallelScenario();
        else if (/plano|plan/i.test(prompt)) this.planScenario();
        else this.editScenario(prompt);
      }
    }
    modelUsage() {
      if (!this.cost) return {};
      const k = this.cost / 0.25;
      if (params.get('nocache')) return { 'gw/claude-internal': { inputTokens: Math.round(90000 * k), outputTokens: Math.round(4200 * k), cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: this.cost, contextWindow: 200000, costBasis: 'unknown' } };
      return {
        'claude-sonnet-5-5': { inputTokens: Math.round(18000 * k), outputTokens: Math.round(4200 * k), cacheReadInputTokens: Math.round(160000 * k), cacheCreationInputTokens: Math.round(22000 * k), webSearchRequests: 1, costUSD: this.cost * 0.82, contextWindow: 200000, maxOutputTokens: 64000 },
        'claude-haiku-5-5': { inputTokens: Math.round(9000 * k), outputTokens: Math.round(1300 * k), cacheReadInputTokens: Math.round(40000 * k), cacheCreationInputTokens: Math.round(6000 * k), webSearchRequests: 0, costUSD: this.cost * 0.18, contextWindow: 200000, maxOutputTokens: 32000 },
      };
    }
    later(ms, f) { const t = setTimeout(() => { if (this.alive) f(); }, ms / SPEED); this.timers.push(t); return t; }
    ask(toolName, input, toolUseId) {
      const request_id = 'perm-' + Math.random().toString(36).slice(2, 8);
      this.out({ type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: toolUseId } });
      return new Promise((res) => this.waiters.set(request_id, res));
    }

    // Streams text word by word.
    streamText(msgId, index, text, startAt, done) {
      this.later(startAt, () => this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } }));
      const words = text.split(/(?<=\s)/);
      let t = startAt + 60;
      words.forEach((w) => { t += 18 + Math.random() * 30; this.later(t, () => this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: w } } })); });
      t += 40;
      this.later(t, () => {
        this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index } });
        this.out({ type: 'assistant', parent_tool_use_id: null, message: { id: msgId, role: 'assistant', content: [{ type: 'text', text }], usage: params.get('nocache') ? { input_tokens: 31000 } : { input_tokens: 400, cache_read_input_tokens: 38000 + Math.floor(Math.random() * 9000), cache_creation_input_tokens: 900, cache_creation: { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 0 } } } });
        if (done) done();
      });
      return t;
    }
    startMsg(at) {
      const id = 'msg_' + ++msgSeq;
      this.later(at, () => this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id } } }));
      return id;
    }
    thinking(msgId, index, text, at, dur) {
      this.later(at, () => this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } } }));
      this.later(at + dur, () => {
        this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: text } } });
        this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index } });
        this.out({ type: 'assistant', parent_tool_use_id: null, message: { id: msgId, role: 'assistant', content: [{ type: 'thinking', thinking: text }] } });
      });
      return at + dur;
    }
    toolUse(msgId, index, id, name, input, at, parent = null) {
      this.later(at, () => {
        if (!parent) this.out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } } });
        this.out({ type: 'assistant', parent_tool_use_id: parent, message: { id: msgId, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
      });
    }
    toolResult(id, content, at, parent = null, isError = false) {
      this.later(at, () => this.out({ type: 'user', parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } }));
    }
    finish(at, ms) {
      this.later(at, () => { this.cost += 0.04 + Math.random() * 0.2; if (params.get('plan')) this.out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: Math.round(Date.now() / 1000 + 9000) }, seven_day: { utilization: 0.21, resetsAt: Math.round(Date.now() / 1000 + 3 * 86400) } } } }); this.out({ type: 'result', subtype: 'success', is_error: false, duration_ms: ms, total_cost_usd: this.cost, result: 'ok', modelUsage: this.modelUsage() }); });
    }

    editScenario(prompt) {
      const m1 = this.startMsg(100);
      let t = this.thinking(m1, 0, 'The user wants me to look at the total calculation. I will read OrderService first and then propose a minimal change that handles discounts and rounding.', 150, 900);
      t = this.streamText(m1, 1, 'Let me start by reading `OrderService` to see how the total is calculated.', t + 50);
      const read = 'toolu_r' + msgSeq;
      this.toolUse(m1, 2, read, 'Read', { file_path: ROOT + '\\Contoso.Shop.Core\\Services\\OrderService.cs' }, t + 80);
      this.toolResult(read, FILE_TEXT['Contoso.Shop.Core\\Services\\OrderService.cs'], t + 500);
      const grep = 'toolu_g' + msgSeq;
      this.toolUse(m1, 3, grep, 'Grep', { pattern: 'CalculateTotal', path: ROOT }, t + 600);
      this.toolResult(grep, 'Contoso.Shop.Core\\Services\\OrderService.cs:11\nContoso.Shop.Api\\Controllers\\OrdersController.cs:42\nContoso.Shop.Tests\\OrderServiceTests.cs:18', t + 900);
      const m2 = this.startMsg(t + 1000);
      const t2 = this.streamText(m2, 0, 'The `foreach` loop works, but it ignores per-line discounts and does not round. I suggest using LINQ and rounding to 2 decimals:', t + 1050);
      const edit = 'toolu_e' + msgSeq;
      const input = {
        file_path: ROOT + '\\Contoso.Shop.Core\\Services\\OrderService.cs',
        old_string: '        decimal total = 0;\n        foreach (var line in order.Lines)\n            total += line.Price * line.Quantity;\n        return total;',
        new_string: '        var total = order.Lines.Sum(l => l.Price * l.Quantity * (1 - l.Discount));\n        return Math.Round(total, 2, MidpointRounding.AwayFromZero);',
      };
      this.toolUse(m2, 1, edit, 'Edit', input, t2 + 100);
      this.later(t2 + 300, async () => {
        const ok = this.mode === 'acceptEdits' || this.mode === 'bypassPermissions' ? { behavior: 'allow' } : await this.ask('Edit', input, edit);
        if (ok.behavior !== 'allow') {
          this.toolResult(edit, 'The user declined: ' + (ok.message || ''), 50, null, true);
          const m = this.startMsg(200);
          const tt = this.streamText(m, 0, 'Understood, I will leave the file as it is. Tell me how you would like to proceed.', 250);
          this.finish(tt + 100, 4000);
          return;
        }
        this.toolResult(edit, 'The file has been updated.', 300);
        const bash = 'toolu_b' + msgSeq;
        const binput = { command: 'dotnet test Contoso.Shop.Tests --filter OrderService', description: 'Run the OrderService tests' };
        this.toolUse('msg_x' + msgSeq, 0, bash, 'Bash', binput, 500);
        this.later(700, async () => {
          const ok2 = this.mode === 'bypassPermissions' ? { behavior: 'allow' } : await this.ask('Bash', binput, bash);
          if (ok2.behavior !== 'allow') { this.toolResult(bash, 'Declined', 50, null, true); this.finish(300, 6000); return; }
          this.toolResult(bash, '  Determining projects to restore...\n  All projects are up-to-date for restore.\n  Contoso.Shop.Tests -> C:\\src\\Contoso.Shop\\Contoso.Shop.Tests\\bin\\Debug\\net9.0\\Contoso.Shop.Tests.dll\n\nPassed!  - Failed:     0, Passed:     7, Skipped:     0, Total:     7, Duration: 312 ms', 1800);
          const m3 = this.startMsg(1900);
          const t3 = this.streamText(m3, 0, 'All 7 tests pass. Summary of the change:\n\n- `CalculateTotal` now applies each line discount (`Discount`, between 0 and 1).\n- The result is rounded to 2 decimals with `MidpointRounding.AwayFromZero`, as is usual in invoicing.\n\nIf you like, I can add a test for the `0.005` rounding case.', 1950);
          this.finish(t3 + 100, 14200);
        });
      });
    }

    // Outline first, a read the Never read list blocks, then a rename done by Visual Studio.
    tokenSaverScenario() {
      const m1 = this.startMsg(100);
      const t = this.streamText(m1, 0, 'I will look at the outline of OrderService first.', 150);
      const outline = 'toolu_ol' + msgSeq;
      const oin = { file: 'Contoso.Shop.Core/Services/OrderService.cs' };
      this.toolUse(m1, 1, outline, 'mcp__visualstudio__get_outline', oin, t + 80);
      this.later(t + 200, async () => {
        const r = await this.mcpRequest('tools/call', { name: 'get_outline', arguments: oin });
        this.toolResult(outline, r.result.content[0].text, 50);
        const read = 'toolu_rd' + msgSeq;
        this.toolUse('msg_rd' + msgSeq, 0, read, 'Read', { file_path: ROOT + '\\Contoso.Shop.Core\\obj\\Debug\\net8.0\\Contoso.Shop.Core.AssemblyInfo.cs' }, 400);
        this.toolResult(read, 'File is in a directory that is denied by your permission settings.', 600, null, true);
        const read2 = 'toolu_rd2' + msgSeq;
        this.toolUse('msg_rd2' + msgSeq, 0, read2, 'Read', { file_path: ROOT + '\\Contoso.Shop.Core\\Services\\OrderService.cs', offset: 212, limit: 37 }, 800);
        this.toolResult(read2, '212\tpublic decimal CalcTotal(Order order)\n213\t{\n214\t    return order.Lines.Sum(x => x.Price * x.Quantity * (1 - x.Discount));\n215\t}', 1000);
        const ren = 'toolu_rn' + msgSeq;
        const rin = { name: 'CalcTotal', file: 'Contoso.Shop.Core/Services/OrderService.cs', line: 212, newName: 'CalculateTotal' };
        this.toolUse('msg_rn' + msgSeq, 0, ren, 'mcp__visualstudio__rename_symbol', rin, 1200);
        this.later(1300, async () => {
          const ok = await this.ask('mcp__visualstudio__rename_symbol', rin, ren);
          if (ok.behavior !== 'allow') { this.toolResult(ren, 'Declined', 50, null, true); this.finish(300, 3000); return; }
          const r2 = await this.mcpRequest('tools/call', { name: 'rename_symbol', arguments: rin });
          this.toolResult(ren, r2.result.content[0].text, 50);
          const m2 = this.startMsg(400);
          const t2 = this.streamText(m2, 0, 'Renamed `CalcTotal` to `CalculateTotal` in 9 files; Visual Studio made the change and the code compiles.', 450);
          this.finish(t2 + 100, 5000);
        });
      });
    }

    referencesScenario() {
      const m1 = this.startMsg(100);
      const t = this.streamText(m1, 0, 'I will use the Visual Studio Roslyn workspace to find the exact references.', 150);
      const id = 'toolu_mcp' + msgSeq;
      const input = { name: 'CalculateTotal', file: 'Contoso.Shop.Core/Services/OrderService.cs', line: 11 };
      this.toolUse(m1, 1, id, 'mcp__visualstudio__find_references', input, t + 80);
      this.later(t + 200, async () => {
        const r = await this.mcpRequest('tools/call', { name: 'find_references', arguments: input });
        const text = r && r.result && r.result.content && r.result.content[0] ? r.result.content[0].text : 'erro';
        this.toolResult(id, text, 50);
        const m2 = this.startMsg(1500); // realistic pause before the model answers
        const t2 = this.streamText(m2, 0, '`CalculateTotal` is used in 4 places: twice in `OrdersController` and twice in the tests.', 1550);
        this.finish(t2 + 100, 4000);
      });
    }

    fixScenario() {
      const m1 = this.startMsg(100);
      const t = this.streamText(m1, 0, 'The error is a misspelled variable in the lambda. Fixing it now.', 150);
      const id = 'toolu_fix' + msgSeq;
      const input = { file_path: ROOT + '\\Contoso.Shop.Core\\Services\\OrderService.cs', old_string: 'l.Price * l.Quantity', new_string: 'x.Price * x.Quantity' };
      this.toolUse(m1, 1, id, 'Edit', input, t + 80);
      this.later(t + 200, async () => {
        const ok = this.mode === 'acceptEdits' || this.mode === 'bypassPermissions' ? { behavior: 'allow' } : await this.ask('Edit', input, id);
        this.toolResult(id, ok.behavior === 'allow' ? 'The file has been updated.' : 'Declined', 200, null, ok.behavior !== 'allow');
        const m2 = this.startMsg(400);
        const t2 = this.streamText(m2, 0, 'Corrigido.', 450);
        this.finish(t2 + 100, 3000);
      });
    }

    planScenario() {
      const m1 = this.startMsg(100);
      const t = this.streamText(m1, 0, 'I reviewed the structure and prepared a plan.', 150);
      const id = 'toolu_p' + msgSeq;
      const input = { plan: '## Plan: price cache\n\n1. Create `IPriceCache` in `Contoso.Shop.Core` with a 5-minute expiry.\n2. Inject the cache into `PricingService` and use it before hitting the database.\n3. Invalidate the entry when a product is updated (`ProductUpdated`).\n4. Add tests for hit, miss and invalidation.' };
      this.toolUse(m1, 1, id, 'ExitPlanMode', input, t + 100);
      this.later(t + 200, async () => {
        const r = await this.ask('ExitPlanMode', input, id);
        this.toolResult(id, r.behavior === 'allow' ? 'User approved the plan' : 'User rejected: ' + r.message, 50, null, r.behavior !== 'allow');
        const m2 = this.startMsg(200);
        const t2 = this.streamText(m2, 0, r.behavior === 'allow' ? 'Plan approved. Starting with step 1.' : 'OK, I will revise the plan.', 250);
        this.finish(t2 + 100, 5000);
      });
    }

    parallelScenario() {
      const m1 = this.startMsg(100);
      let t = this.thinking(m1, 0, 'These are three independent analyses: architecture, performance and tests. They run well in parallel, each in a subagent with its own context.', 150, 700);
      t = this.streamText(m1, 1, 'These are three independent analyses, so I will run them in parallel:', t + 50);
      const todos = 'toolu_td' + msgSeq;
      this.toolUse(m1, 2, todos, 'TodoWrite', { todos: [
        { content: 'Map the solution architecture', activeForm: 'Mapping the architecture', status: 'in_progress' },
        { content: 'Look for performance problems', activeForm: 'Looking for performance problems', status: 'in_progress' },
        { content: 'Assess test coverage', activeForm: 'Assessing test coverage', status: 'in_progress' },
        { content: 'Combine the findings into a summary', activeForm: 'Combining the findings', status: 'pending' },
      ] }, t + 60);
      this.toolResult(todos, 'Todos updated', t + 120);
      const agents = [
        { id: 'toolu_A1', d: 'Map architecture', type: 'Explore', p: 'Map the architecture of the Contoso.Shop solution: projects, dependencies between them, patterns in use (DI, repositories), entry points.', dur: 9000,
          steps: [['Glob', { pattern: '**/*.csproj' }, 'read'], ['Read', { file_path: ROOT + '\\Contoso.Shop.Api\\Program.cs' }], ['Grep', { pattern: 'services.Add', path: ROOT }], ['Read', { file_path: ROOT + '\\Contoso.Shop.Data\\ShopDbContext.cs' }], ['Grep', { pattern: 'interface I\\w+Repository' }], ['Read', { file_path: ROOT + '\\Contoso.Shop.Core\\Services\\OrderService.cs' }]],
          result: 'The solution has 4 layered projects: **Api** (ASP.NET Core, thin controllers) → **Core** (services and models, no infrastructure dependencies) → **Data** (EF Core, `ShopDbContext`). Repositories are injected by interface in `Program.cs`. `PricingService` is the only stateful service (static cache), which makes it hard to test.' },
        { id: 'toolu_A2', d: 'Find performance problems', type: 'general-purpose', p: 'Look for performance problems: N+1 queries in EF Core, synchronous I/O calls, allocations in hot loops.', dur: 12500, ask: 3,
          steps: [['Grep', { pattern: '\\.Include\\(', path: ROOT }], ['Read', { file_path: ROOT + '\\Contoso.Shop.Data\\ShopDbContext.cs' }], ['Grep', { pattern: '\\.Result\\b|\\.Wait\\(' }], ['Bash', { command: 'dotnet build -c Release /p:RunAnalyzers=true', description: 'Build with analyzers' }, 'run'], ['Read', { file_path: ROOT + '\\Contoso.Shop.Api\\Controllers\\OrdersController.cs' }], ['WebSearch', { query: 'EF Core AsSplitQuery N+1 best practice' }], ['Edit', { file_path: ROOT + '\\Contoso.Shop.Api\\Controllers\\OrdersController.cs', old_string: '.ToList()', new_string: '.ToListAsync()' }]],
          result: 'Found 2 relevant problems:\n\n1. `OrdersController.GetAll` is N+1: it loads orders and then their lines one by one. Fixed with `.Include(o => o.Lines).AsSplitQuery()`.\n2. `PricingService.GetPrice` uses `.Result` on an HTTP call, blocking thread-pool threads. It should become `async`.' },
        { id: 'toolu_A3', d: 'Assess test coverage', type: 'general-purpose', p: 'Run the tests with coverage and identify critical areas without tests.', dur: 7000,
          steps: [['Glob', { pattern: '**/*Tests.cs' }], ['Bash', { command: 'dotnet test --collect:"XPlat Code Coverage"', description: 'Run tests with coverage' }, 'run'], ['Read', { file_path: ROOT + '\\Contoso.Shop.Tests\\OrderServiceTests.cs' }], ['Grep', { pattern: 'class \\w+Service' }]],
          result: 'Overall coverage is 41%. `OrderService` is well covered (88%), but `PricingService` (12%) and `AuthController` (0%) have almost no tests. Priority: `PricingService`, because it holds the discount logic.' },
      ];
      const t0 = t + 250;
      agents.forEach((a, i) => this.toolUse(m1, 3 + i, a.id, 'Agent', { description: a.d, subagent_type: a.type, prompt: a.p }, t0 + i * 60));
      agents.forEach((a, i) => this.later(t0 + 120 + i * 60, () => this.out({ type: 'system', subtype: 'task_started', task_id: 'task_' + a.id, tool_use_id: a.id, description: a.d, subagent_type: a.type, prompt: a.p })));

      let pending = agents.length;
      agents.forEach((a) => {
        let tt = t0 + 400;
        const stepGap = a.dur / (a.steps.length + 1);
        let tokens = 0;
        const runStep = (k) => {
          if (k >= a.steps.length) {
            this.later(stepGap * 0.6, () => {
              this.out({ type: 'assistant', parent_tool_use_id: a.id, message: { id: 'sub_' + a.id + '_end', role: 'assistant', content: [{ type: 'text', text: a.result }] } });
              this.out({ type: 'system', subtype: 'task_notification', task_id: 'task_' + a.id, tool_use_id: a.id, status: 'completed', summary: CV.util.firstLine(a.result).replace(/\*\*/g, ''), output_file: '', usage: { total_tokens: tokens + 5200, tool_uses: a.steps.length, duration_ms: a.dur } });
              this.toolResult(a.id, [{ type: 'text', text: a.result }], 80);
              if (--pending === 0) this.later(5000, () => this.synthesis(agents)); // the model takes a while to combine the results
            });
            return;
          }
          const [name, input] = a.steps[k];
          const sid = a.id + '_s' + k;
          this.later(stepGap * (0.6 + Math.random() * 0.8), async () => {
            this.out({ type: 'assistant', parent_tool_use_id: a.id, message: { id: 'sub_' + sid, role: 'assistant', content: [{ type: 'tool_use', id: sid, name, input }] } });
            tokens += 1500 + Math.floor(Math.random() * 4000);
            this.out({ type: 'system', subtype: 'task_progress', task_id: 'task_' + a.id, tool_use_id: a.id, description: a.d, last_tool_name: name, usage: { total_tokens: tokens, tool_uses: k + 1, duration_ms: 0 } });
            if (a.ask === k && this.mode !== 'bypassPermissions') {
              const r = await this.ask(name, input, sid);
              if (r.behavior !== 'allow') {
                this.toolResult(sid, 'The user declined: ' + (r.message || ''), 50, a.id, true);
                this.later(100, () => runStep(k + 1));
                return;
              }
            }
            const res = name === 'Bash' ? 'Build succeeded.\n    0 Warning(s)\n    0 Error(s)\n\nTime Elapsed 00:00:14.21' : name === 'Glob' ? FILES.slice(0, 5).join('\n') : name === 'Grep' ? FILES.slice(1, 4).map((f, i) => `${f}:${12 + i * 7}`).join('\n') : name === 'Edit' ? 'The file has been updated.' : 'ok';
            this.toolResult(sid, res, 300 + Math.random() * 900, a.id);
            this.later(400, () => runStep(k + 1));
          });
        };
        this.later(tt, () => runStep(0));
      });
    }

    // Agents launched with run_in_background: the Agent tool returns at once, the turn ends,
    // the agents keep reporting progress, and Claude starts a new turn by itself when they finish.
    backgroundScenario() {
      const m1 = this.startMsg(100);
      let t = this.streamText(m1, 0, 'I will regenerate the two groups in the background, each in its own worktree:', 150);
      const agents = [
        { id: 'toolu_B1', d: 'Regenerate group A', dur: 9000, tools: ['Bash', 'Read', 'Bash', 'Edit', 'Bash'], result: 'Group A regenerated and built: 3 projects, 0 errors.' },
        { id: 'toolu_B2', d: 'Regenerate group B', dur: 13000, tools: ['Bash', 'Grep', 'Read', 'Bash', 'Bash', 'Edit', 'Bash'], result: 'Group B regenerated and built: 4 projects, 0 errors.' },
      ];
      agents.forEach((a, i) => {
        const input = { description: a.d, subagent_type: 'general-purpose', prompt: 'Regenerate and build ' + a.d.toLowerCase() + '.', run_in_background: true };
        this.toolUse(m1, 1 + i, a.id, 'Agent', input, t + 80 + i * 60);
        this.later(t + 140 + i * 60, () => this.out({ type: 'system', subtype: 'task_started', task_id: 'task_' + a.id, tool_use_id: a.id, description: a.d, subagent_type: 'general-purpose', is_backgrounded: true }));
        this.toolResult(a.id, [{ type: 'text', text: 'Async agent launched successfully. (This tool result is informational: the agent runs in the background and you will be notified when it finishes.)' }], t + 260 + i * 60);
      });
      const m2 = this.startMsg(t + 500);
      t = this.streamText(m2, 0, 'Both agents are running in the background. I will bring their results together when they report back.', t + 550);
      this.finish(t + 80, 4000);

      let pending = agents.length;
      agents.forEach((a) => {
        const gap = a.dur / (a.tools.length + 1);
        a.tools.forEach((name, k) => this.later(t + gap * (k + 1), () => this.out({ type: 'system', subtype: 'task_progress', task_id: 'task_' + a.id, tool_use_id: a.id, description: a.d, last_tool_name: name, usage: { total_tokens: 3000 * (k + 1), tool_uses: k + 1, duration_ms: gap * (k + 1) } })));
        this.later(t + a.dur, () => {
          this.out({ type: 'system', subtype: 'task_notification', task_id: 'task_' + a.id, tool_use_id: a.id, status: 'completed', summary: a.result, output_file: '', usage: { total_tokens: 3000 * a.tools.length + 2000, tool_uses: a.tools.length, duration_ms: a.dur } });
          if (--pending === 0) {
            this.later(1200, () => {
              this.out({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', permissionMode: this.mode, tools: [] });
              const m3 = this.startMsg(100);
              const t3 = this.streamText(m3, 0, 'Both groups were regenerated and build without errors. I will now run the full solution build to confirm nothing else broke.', 150);
              this.finish(t3 + 100, 3000);
            });
          }
        });
      });
    }

    synthesis(agents) {
      const todos = 'toolu_td2' + msgSeq;
      const m = this.startMsg(50);
      this.toolUse(m, 0, todos, 'TodoWrite', { todos: [
        { content: 'Map the solution architecture', activeForm: 'Mapping the architecture', status: 'completed' },
        { content: 'Look for performance problems', activeForm: 'Looking for performance problems', status: 'completed' },
        { content: 'Assess test coverage', activeForm: 'Assessing test coverage', status: 'completed' },
        { content: 'Combine the findings into a summary', activeForm: 'Combining the findings', status: 'completed' },
      ] }, 80);
      this.toolResult(todos, 'ok', 120);
      const t = this.streamText(m, 1, '## Summary\n\nAll three agents have finished. The common thread is **`PricingService`**: it holds static state (architecture), blocks threads with `.Result` (performance) and has only 12% coverage (tests).\n\n| Area | Status | Next step |\n|---|---|---|\n| Architecture | Clean layers | Remove the static cache from `PricingService` |\n| Performance | 1 N+1 fixed | Make `GetPrice` async |\n| Tests | 41% overall | Tests for `PricingService` and `AuthController` |\n\nShall I start with `PricingService`? I can do all three in one go, in a separate worktree.', 200);
      this.finish(t + 100, 24000);
    }
  }
})();
