// The "visualstudio" MCP server: Visual Studio tools Claude can use.
// The CLI speaks MCP (JSON-RPC) with this page through "mcp_message" control requests;
// each tool call is executed by the C# host (IdeTools/IdeToolDispatcher.cs).
(function () {
  const SERVER = 'visualstudio';

  const symbolArgs = {
    file: { type: 'string', description: 'Path of the file (absolute or relative to the solution folder).' },
    line: { type: 'integer', description: '1-based line number where the symbol appears.' },
    name: { type: 'string', description: 'The identifier as written on that line (e.g. "CalculateTotal"). If file/line are omitted, the symbol is looked up by this name across the solution.' },
    column: { type: 'integer', description: 'Optional 1-based column, instead of name.' },
  };

  const TOOLS = [
    {
      name: 'get_solution_structure',
      description: 'The loaded solution as Visual Studio sees it: projects with language, output kind, target frameworks, project references and NuGet packages with the resolved versions, plus the startup project and the active configuration. Use it before adding code that depends on a framework or package version, or to learn how projects depend on each other, instead of reading .csproj and .props files.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Optional project name: details for that project only.' },
          packages: { type: 'boolean', description: 'Include NuGet packages (default true).' },
        },
      },
      readOnly: true,
    },
    {
      name: 'get_diagnostics',
      description: 'Compiler errors and warnings from Visual Studio. With "file", runs the C#/VB compiler on that file right now (no build needed) — use it after editing a file to check it compiles. Without "file", returns the Error List (last build + IntelliSense).',
      inputSchema: { type: 'object', properties: { file: { type: 'string', description: 'Optional file to analyse.' }, severity: { type: 'string', enum: ['error', 'all'], description: 'Default "all" (errors and warnings).' } } },
      readOnly: true,
    },
    {
      name: 'find_symbol',
      description: 'Search the loaded solution for types and members by name (supports partial names and camel-case abbreviations such as "OrdSvc"). Returns kind, full signature and file:start-end of the declaration. Prefer this over grep to locate C#/VB declarations.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, kind: { type: 'string', enum: ['type', 'member', 'any'] } }, required: ['query'] },
      readOnly: true,
    },
    {
      name: 'get_outline',
      description: 'Skeleton of a C#/VB file or type: members with signatures, one-line docs and line ranges, without bodies. Call it before reading a large C#/VB file, then Read only the ranges you need (offset = start, limit = end - start + 1).',
      inputSchema: { type: 'object', properties: {
        file: { type: 'string', description: 'File to outline.' },
        type: { type: 'string', description: 'Or a type name: its members across all partial files.' },
      } },
      readOnly: true,
    },
    {
      name: 'go_to_definition',
      description: 'Semantic "Go To Definition" using Visual Studio\'s compiler (Roslyn). Resolves overloads, extension methods, partial classes and symbols from referenced assemblies exactly. Returns the declaration with surrounding lines.',
      inputSchema: { type: 'object', properties: symbolArgs },
      readOnly: true,
    },
    {
      name: 'get_type_info',
      description: 'Shows a type as this solution really references it: assembly and version, base type, interfaces and members with signatures and one-line docs. Works for NuGet and framework types, not only your own code, so check an API here before using it instead of relying on memory. Pass a type name, or file and line to describe the type of the symbol there. Pass member to filter members and get their full docs (inherited ones included).',
      inputSchema: { type: 'object', properties: {
        name: { type: 'string', description: 'Type name: short ("ServiceBusProcessor", "List<T>") or with namespace ("System.Collections.Generic.List"). With file and line, the identifier on that line.' },
        member: { type: 'string', description: 'Only members whose name contains this text, with full documentation (summary, parameters, returns, exceptions).' },
        project: { type: 'string', description: 'Look in this project and its references only.' },
        file: symbolArgs.file,
        line: symbolArgs.line,
        inherited: { type: 'boolean', description: 'Also list members inherited from base types. Default false.' },
      } },
      readOnly: true,
    },
    {
      name: 'find_references',
      description: 'Semantic "Find All References" across the whole solution. Exact results (no false positives from text search), grouped by file with the line of code.',
      inputSchema: { type: 'object', properties: symbolArgs },
      readOnly: true,
    },
    {
      name: 'find_callers',
      description: 'Who calls this method/property/constructor: the calling members and call sites, including calls through interfaces and overrides.',
      inputSchema: { type: 'object', properties: symbolArgs },
      readOnly: true,
    },
    {
      name: 'find_implementations',
      description: 'Implementations of an interface or abstract member, overrides of a virtual member, and classes derived from a class.',
      inputSchema: { type: 'object', properties: symbolArgs },
      readOnly: true,
    },
    {
      name: 'rename_symbol',
      description: 'Rename a type, member, parameter or local across the whole solution with Visual Studio\'s refactoring (Roslyn), instead of editing each reference. Visual Studio applies and saves the change; the reply lists the files changed.',
      inputSchema: { type: 'object', properties: Object.assign({}, symbolArgs, {
        newName: { type: 'string', description: 'The new identifier.' },
        overloads: { type: 'boolean', description: 'Also rename overloads. Default false.' },
        comments: { type: 'boolean', description: 'Also rename in comments. Default false.' },
      }), required: ['newName'] },
      readOnly: false,
    },
    {
      name: 'apply_code_fix',
      description: 'Apply a fix Visual Studio offers for a compiler error or warning on a line (add a using, implement an interface, generate a constructor or method…). Without "fix", lists the fixes available; call again with one title to apply it. Visual Studio applies and saves the change.',
      inputSchema: { type: 'object', properties: {
        file: symbolArgs.file,
        line: symbolArgs.line,
        diagnostic: { type: 'string', description: 'Optional diagnostic id, e.g. "CS0246".' },
        fix: { type: 'string', description: 'Title of the fix to apply, as listed.' },
      }, required: ['file', 'line'] },
      readOnly: false,
    },
    {
      name: 'build',
      description: 'Build the solution (or one project) inside Visual Studio, with the user\'s active configuration, and return the errors. Prefer this over running msbuild or dotnet build from the shell.',
      inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Optional project name; omit to build the whole solution.' } } },
      readOnly: true,
    },
    {
      name: 'run_tests',
      description: 'Run tests with dotnet test and return a structured summary: counts plus the message and stack trace of each failing test. Use "filter" to run a subset (dotnet test --filter syntax, e.g. "FullyQualifiedName~OrderServiceTests").',
      inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Optional test project path; default is the whole solution.' }, filter: { type: 'string' } } },
      readOnly: false,
    },
    {
      name: 'get_debug_state',
      description: 'If the Visual Studio debugger is paused (breakpoint or exception), returns the exception (type, message, stack trace, inner exception), the call stack with file:line, and the local variables and arguments of the current frame.',
      inputSchema: { type: 'object', properties: {} },
      readOnly: true,
    },
    {
      name: 'debug_evaluate',
      description: 'Evaluate a C# expression in the current debugger frame (like the Immediate/Watch window), e.g. "order.Lines.Count" or "customer?.Address". It can run code of the program, so prefer simple property reads.',
      inputSchema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] },
      readOnly: false,
    },
  ];

  CV.ideTools = {
    server: SERVER,
    prefix: `mcp__${SERVER}__`,
    tools: TOOLS,

    mcpConfig() {
      return JSON.stringify({ mcpServers: { [SERVER]: { type: 'sdk', name: SERVER } } });
    },

    // Read-only tools (and build) run without approval; tests and expression evaluation ask first.
    allowedTools() {
      return TOOLS.filter((t) => t.readOnly).map((t) => this.prefix + t.name);
    },

    // Tools whose approval card shows what Visual Studio would change, computed without applying it.
    previewable(name) { return /__(rename_symbol|apply_code_fix)$/.test(name || '') && this.isIdeTool(name); },

    async preview(name, input, session) {
      const r = await CV.host.request('ide', { tool: this.shortName(name), args: Object.assign({}, input, { preview: true }), cwd: session.cwd }, 120000);
      return r || { text: '', isError: true };
    },

    isIdeTool(name) { return typeof name === 'string' && name.startsWith(this.prefix); },
    shortName(name) { return this.isIdeTool(name) ? name.slice(this.prefix.length) : name; },

    async call(name, args, session) {
      return CV.host.request('ide', { tool: name, args: args || {}, cwd: session.cwd }, 45 * 60 * 1000);
    },

    // Answers one JSON-RPC message from the CLI.
    async handle(msg, session) {
      const isRequest = msg && msg.id !== undefined && msg.id !== null;
      if (!isRequest) return { jsonrpc: '2.0', result: {}, id: 0 }; // notifications (e.g. notifications/initialized)
      const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
      switch (msg.method) {
        case 'initialize':
          return ok({
            protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: SERVER, version: '1.0.0' },
            instructions: 'Tools backed by the running Visual Studio instance. For C#/VB code, prefer find_symbol, go_to_definition, find_references and find_callers over grep: they are exact. Before reading a large C#/VB file, call get_outline and Read only the line ranges you need. To rename a symbol, use rename_symbol; for an error Visual Studio can fix (missing using, unimplemented interface), try apply_code_fix: both change every file at once without you writing the edits. After editing C# files, check them with get_diagnostics (file) or build. When the user is debugging, get_debug_state shows the exception, call stack and locals. Call get_solution_structure once before relying on project, framework or package details. Before using an API from a NuGet package or the framework, check it with get_type_info: it shows the version the solution references.',
          });
        case 'tools/list':
          return ok({ tools: TOOLS.map(({ name, description, inputSchema, readOnly }) => ({ name, description, inputSchema, annotations: { readOnlyHint: !!readOnly } })) });
        case 'tools/call': {
          const p = msg.params || {};
          try {
            const r = await this.call(p.name, p.arguments, session);
            if (r && r.avoidedChars && !r.isError && session.addSaved) session.addSaved(p.name, r.avoidedChars);
            return ok({ content: [{ type: 'text', text: (r && r.text) || '' }], isError: !!(r && r.isError) });
          } catch (e) {
            return ok({ content: [{ type: 'text', text: 'Visual Studio error: ' + e.message }], isError: true });
          }
        }
        case 'ping':
          return ok({});
        default:
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found: ' + msg.method } };
      }
    },
  };
})();
