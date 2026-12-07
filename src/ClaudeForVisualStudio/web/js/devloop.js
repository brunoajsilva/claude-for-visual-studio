// Development loop: verification after edits (build and test) and debugger exceptions.
(function () {
  const { el, icon, clear, fmtDuration, truncate } = CV.util;
  const D = (CV.devloop = {});
  const MAX_AUTO_FIX = 2;

  // ---------- Verification (build / test) ----------
  D.attach = function (app, session) {
    session.autoFixRounds = 0;
    session.on('turnEnd', (m) => {
      const mode = app.settings.autoVerify || 'build';
      if (mode === 'off' || !session.turnEdits) return;
      const last = [...session.items].reverse().find((i) => i.kind === 'result');
      if (last && (last.interrupted || last.isError)) return;
      if (session.status === 'exited' || session.status === 'error') return;
      D.verify(session, { mode, manual: false });
    });
  };

  D.verify = async function (session, { mode, manual }) {
    if (session._verifying) return;
    session._verifying = true;
    const item = session.addItem({ kind: 'verify', phase: 'build', status: 'running', startedAt: Date.now(), manual, mode });
    const update = () => session.emit('update', item);
    try {
      if (mode !== 'test') {
        const b = await CV.host.request('ide', { tool: 'build', args: {}, cwd: session.cwd }, 45 * 60 * 1000);
        item.build = Object.assign({ text: b.text }, b.data || {});
        if (b.isError) return fail(session, item, b.text, manual);
        item.buildDone = Date.now();
      }
      if (mode === 'buildTest' || mode === 'test') {
        item.phase = 'tests';
        update();
        const t = await CV.host.request('ide', { tool: 'run_tests', args: {}, cwd: session.cwd }, 45 * 60 * 1000);
        item.tests = Object.assign({ text: t.text }, t.data || {});
        if (t.isError) return fail(session, item, t.text, manual);
      }
      item.status = 'ok';
      item.endedAt = Date.now();
      session.mark('ok');
      if (!manual) session.autoFixRounds = 0;
      update();
    } catch (e) {
      item.status = 'error';
      item.error = e.message;
      item.endedAt = Date.now();
      update();
    } finally {
      session._verifying = false;
    }
  };

  function fail(session, item, text, manual) {
    item.status = 'fail';
    item.endedAt = Date.now();
    item.failText = text;
    session.mark('fail');
    if (!manual && session.autoFixRounds < MAX_AUTO_FIX && session.status !== 'exited') {
      session.autoFixRounds++;
      item.autoSent = session.autoFixRounds;
      session.emit('update', item);
      session.sendUser(fixPrompt(item), { auto: CV.t.verifyAutoLabel });
    } else {
      item.canSend = true;
      if (!manual) item.gaveUp = true;
      session.emit('update', item);
    }
  }

  function fixPrompt(item) {
    return CV.t.promptFix(item.phase, item.failText);
  }
  D.fixPrompt = fixPrompt;

  D.verifyCard = function (item, session) {
    const card = el('div.verify');
    const fill = () => {
      clear(card);
      const tests = item.tests;
      const running = item.status === 'running';
      const phaseLabel = item.phase === 'tests' ? CV.t.verifyTests : CV.t.verifyBuild;
      let summary = '';
      if (running) summary = item.phase === 'tests' ? CV.t.verifyRunningTests : CV.t.verifyRunningBuild;
      else if (item.status === 'error') summary = item.error;
      else if (item.phase === 'tests' && tests) summary = CV.t.verifyTestsSummary(tests.passed || 0, tests.failed || 0, tests.skipped || 0);
      else if (item.build) summary = item.build.ok ? CV.t.verifyBuildOk(item.build.warnings || 0) : CV.t.verifyBuildFail((item.build.errors || []).length);
      if (item.status === 'ok' && item.mode === 'buildTest' && item.build && tests) summary = CV.t.verifyAllOk(tests.passed || 0);
      const dur = !running && item.endedAt ? fmtDuration(item.endedAt - item.startedAt) : fmtDuration(Date.now() - item.startedAt);

      const head = el('div.verify-head',
        el('span.verify-ic.vs-' + item.status, running ? el('span.spinner') : icon(item.status === 'ok' ? 'check' : item.status === 'fail' ? 'x' : 'bug')),
        el('span.verify-label', item.status === 'ok' && item.mode === 'buildTest' ? CV.t.verifyBoth : phaseLabel),
        el('span.verify-sum', summary),
        el('span.spacer'),
        el('span.tool-elapsed', dur)
      );
      card.className = 'verify vs-' + item.status;
      card.append(head);

      if (item.status === 'fail') {
        const body = el('div.verify-body');
        if (item.phase === 'build' && item.build) {
          const list = el('div.verify-list');
          (item.build.errors || []).slice(0, 12).forEach((e) => {
            list.append(el('button.verify-row', { onclick: () => CV.host.send('openFile', { path: e.file, line: e.line, cwd: session.cwd }) },
              el('span.mono.verify-loc', `${CV.util.basename(e.file)}(${e.line})`), el('span', e.description)));
          });
          if ((item.build.errors || []).length > 12) list.append(el('div.muted.small', `+${item.build.errors.length - 12}`));
          body.append(list);
        } else if (tests) {
          const list = el('div.verify-list');
          (tests.failures || []).slice(0, 10).forEach((f) => {
            list.append(el('details.verify-test', el('summary', el('span.mono', f.name)), el('pre.plain', el('code', [f.message, f.stack].filter(Boolean).join('\n')))));
          });
          if (!tests.total && tests.output) list.append(el('pre.plain', el('code', tests.output)));
          body.append(list);
        }
        if (item.autoSent) body.append(el('div.verify-note', icon('send'), CV.t.verifyAutoSent(item.autoSent, MAX_AUTO_FIX)));
        if (item.canSend) {
          body.append(el('div.verify-actions',
            item.gaveUp ? el('span.verify-note', CV.t.verifyGaveUp) : null,
            el('button.btn.btn-small.btn-primary', { onclick: () => { item.canSend = false; fill(); session.sendUser(fixPrompt(item), {}); } }, CV.t.verifySend)));
        }
        card.append(body);
      }
    };
    fill();
    card._render = fill;
    return card;
  };

  // ---------- Debugger ----------
  D.exceptionBanner = function (state, app) {
    const ex = state.exception;
    const loc = state.location;
    const card = el('div.exc');
    const title = ex ? ex.type : CV.t.debugPaused;
    card.append(
      el('div.exc-head',
        el('span.exc-ic', icon('bug')),
        el('div.exc-titles',
          el('div.exc-title', title),
          loc ? el('button.exc-loc', { onclick: () => CV.host.send('openFile', { path: loc.fullPath || loc.file, line: loc.line }) }, `${loc.function ? shortFn(loc.function) + '  ' : ''}${loc.file}:${loc.line}`) : null),
        el('button.icon-btn', { title: CV.t.debugDismiss, onclick: () => app.setDebugState(null) }, icon('close'))),
      ex && ex.message ? el('div.exc-msg', truncate(ex.message, 400)) : null,
      el('div.perm-actions',
        el('button.btn.btn-primary', { onclick: () => D.sendDebug(app, state, true) }, CV.t.debugFix),
        el('button.btn', { onclick: () => D.sendDebug(app, state, false) }, CV.t.debugExplain))
    );
    return card;
  };

  // "Contoso.Shop.Core.Services.PricingService.ApplyDiscount(Order order)" -> "PricingService.ApplyDiscount"
  function shortFn(f) { return f.replace(/\(.*$/, '').split('.').slice(-2).join('.'); }

  D.sendDebug = function (app, state, fix) {
    app.setDebugState(null);
    app.runPrompt(D.debugPrompt(state, fix));
  };

  D.debugPrompt = function (s, fix) {
    const p = CV.t.promptDebug;
    const lines = [];
    const ex = s.exception;
    lines.push(ex ? p.exception : p.paused(s.reason));
    lines.push('');
    if (ex) {
      lines.push(p.type(ex.type));
      if (ex.message) lines.push(p.message(ex.message));
      if (ex.innerType) lines.push(p.inner(ex.innerType, ex.innerMessage));
    }
    if (s.location) lines.push(p.location(s.location.file, s.location.line, s.location.function));
    const frames = (s.frames || []).filter((f) => f.file).slice(0, 12);
    if (frames.length) {
      lines.push('', p.stack);
      for (const f of frames) lines.push(`- ${f.function} @ ${f.file}:${f.line}`);
    }
    const locals = s.locals || [];
    if (locals.length) {
      lines.push('', p.locals);
      for (const l of locals) {
        lines.push(`- ${l.name} = ${l.value} (${l.type})`);
        for (const m of l.members || []) lines.push(`    .${m.name} = ${m.value}`);
      }
    }
    if (ex && ex.stackTrace) lines.push('', p.stackTrace, truncate(ex.stackTrace, 2500));
    lines.push('');
    lines.push(fix ? p.fix : p.explain);
    return lines.join('\n');
  };
})();
