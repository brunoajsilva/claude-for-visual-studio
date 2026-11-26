// Commit and pull request: pick the target branch, let Claude write the message, push and open the PR.
(function () {
  const { el, icon, clear, truncate, basename } = CV.util;
  const PROTECTED = /^(main|master|develop|development|release\/.*|hotfix\/.*)$/i;

  CV.gitDialog = async function (app) {
    const s = app.current;
    const cwd = (s && s.cwd) || app.workspace.root;
    const overlay = el('div.overlay', { onclick: (e) => { if (e.target === overlay) close(); } });
    const panel = el('div.gitdlg', { role: 'dialog', 'aria-label': CV.t.gitTitle });
    const body = el('div.gitdlg-body', el('div.muted.pad', CV.t.gitLoading));
    panel.append(el('header.history-head', el('h2', CV.t.gitTitle), el('button.icon-btn', { title: CV.t.close, onclick: () => close() }, icon('close'))), body);
    overlay.append(panel);
    document.body.append(overlay);
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !busy) close(); });
    let busy = false;
    function close() { if (!busy) overlay.remove(); }

    let st;
    try {
      st = await CV.host.request('gitStatus', { cwd, fetch: true }, 60000);
    } catch (e) {
      clear(body);
      body.append(el('div.notice.notice-error', el('span', CV.t.gitNoRepo + ' ' + e.message)));
      return;
    }

    // ---------- Form ----------
    const hasChanges = st.files.length > 0;
    const branches = st.remoteBranches || [];
    const target = el('select.field', { 'aria-label': CV.t.gitTarget },
      ...branches.map((b) => el('option', { value: b, selected: b === st.defaultBranch }, b)));
    if (!branches.length) target.append(el('option', { value: '' }, CV.t.gitNoBranches));
    const commitMsg = el('textarea.field.mono', { rows: 4, placeholder: CV.t.gitCommitPlaceholder });
    const title = el('input.field', { type: 'text', placeholder: CV.t.gitPrTitle });
    const desc = el('textarea.field', { rows: 6, placeholder: CV.t.gitPrDesc });
    const workItems = el('input.field', { type: 'text', placeholder: '1234, 5678' });
    const draft = el('input', { type: 'checkbox' });
    const doPr = el('input', { type: 'checkbox', checked: true });
    const newBranch = el('input.field.mono', { type: 'text', placeholder: 'feature/…' });
    const newBranchRow = el('label.frow', el('span.flabel', CV.t.gitNewBranch), newBranch, el('span.fhint', CV.t.gitNewBranchHint(st.branch)));
    const progress = el('div.gitprog');
    const primary = el('button.btn.btn-primary');
    const genBtn = el('button.btn.btn-small', { onclick: () => generate() }, icon('spark'), CV.t.gitGenerate);

    const targetHint = el('span.fhint');
    const needsNewBranch = () => doPr.checked && (st.branch === target.value || PROTECTED.test(st.branch) || st.branch === 'HEAD');
    const refresh = () => {
      newBranchRow.hidden = !needsNewBranch();
      targetHint.textContent = CV.t.gitTargetHint(needsNewBranch() ? (newBranch.value.trim() || CV.t.gitNewBranchPlaceholder) : st.branch);
      prSection.classList.toggle('off', !doPr.checked);
      clear(primary);
      primary.append(doPr.checked ? (hasChanges ? CV.t.gitDoAll : CV.t.gitDoPrOnly) : CV.t.gitDoCommit);
      primary.disabled = busy || (!hasChanges && !doPr.checked) || (doPr.checked && !target.value) || (hasChanges && !commitMsg.value.trim()) || (doPr.checked && !title.value.trim()) || (needsNewBranch() && !newBranch.value.trim());
    };
    [target, commitMsg, title, newBranch, doPr].forEach((x) => x.addEventListener('input', refresh));
    target.addEventListener('change', refresh);
    doPr.addEventListener('change', refresh);
    title.addEventListener('input', () => {
      if (!newBranch._touched) newBranch.value = 'feature/' + slug(title.value);
      refresh();
    });
    newBranch.addEventListener('input', () => { newBranch._touched = true; refresh(); });

    const files = el('div.gitfiles', ...st.files.slice(0, 60).map((f) => el('button.gitfile', {
      onclick: () => CV.host.send('openFile', { path: f.path, cwd: st.repo }), title: f.path,
    }, el('span.gitfile-st.st-' + f.status, f.status === 'new' ? 'N' : f.status === 'deleted' ? 'D' : 'M'),
      el('span.gitfile-name', basename(f.path)), el('span.gitfile-dir', f.path.slice(0, -basename(f.path).length)),
      f.add ? el('span.add', '+' + f.add) : null, f.del ? el('span.del', '−' + f.del) : null)));
    if (st.files.length > 60) files.append(el('div.muted.small', `+${st.files.length - 60}`));

    const prSection = el('section.gsec',
      el('label.fcheck', doPr, el('span', CV.t.gitCreatePr)),
      el('label.frow', el('span.flabel', CV.t.gitTarget), target, targetHint),
      newBranchRow,
      el('label.frow', el('span.flabel', CV.t.gitPrTitle), title),
      el('label.frow', el('span.flabel', CV.t.gitPrDesc), desc),
      st.provider === 'azure' ? el('label.frow', el('span.flabel', CV.t.gitWorkItems), workItems) : null,
      el('label.fcheck', draft, el('span', CV.t.gitDraft))
    );

    clear(body);
    body.append(
      el('div.gitinfo',
        el('span', icon('branch'), el('b', st.branch)),
        el('span.muted', st.provider === 'azure' ? 'Azure DevOps' : st.provider === 'github' ? 'GitHub' : CV.t.gitOtherRemote),
        st.ahead ? el('span.muted', CV.t.gitAhead(st.ahead)) : null),
      el('section.gsec',
        el('div.gsec-head', el('h3', hasChanges ? CV.t.gitChanges(st.files.length) : CV.t.gitNoChanges), hasChanges ? genBtn : null),
        hasChanges ? files : null,
        hasChanges ? el('label.frow', el('span.flabel', CV.t.gitCommitMsg), commitMsg) : null),
      prSection,
      progress,
      el('div.gitdlg-actions', el('button.btn.btn-ghost', { onclick: () => close() }, CV.t.cancel), el('span.spacer'), primary)
    );
    if (st.provider === 'other') { doPr.checked = false; doPr.disabled = true; }
    refresh();

    // ---------- Message written by Claude ----------
    async function generate() {
      genBtn.disabled = true;
      const old = [commitMsg.placeholder, title.placeholder];
      commitMsg.placeholder = title.placeholder = CV.t.gitGenerating;
      panel.classList.add('generating');
      try {
        const ctx = s ? s.items.filter((i) => i.kind === 'user' && !i.auto).slice(-6).map((i) => '- ' + truncate(i.text, 300)).join('\n') : '';
        const r = await CV.host.request('gitSuggest', { cwd, context: ctx }, 240000);
        if (!commitMsg.value.trim()) commitMsg.value = r.commit || '';
        if (!title.value.trim()) { title.value = r.title || ''; title.dispatchEvent(new Event('input')); }
        if (!desc.value.trim()) desc.value = r.description || '';
      } catch (e) {
        app.toast(e.message);
      } finally {
        [commitMsg.placeholder, title.placeholder] = old;
        genBtn.disabled = false;
        panel.classList.remove('generating');
        refresh();
      }
    }
    if (hasChanges) generate();

    // ---------- Run ----------
    primary.addEventListener('click', async () => {
      busy = true;
      refresh();
      clear(progress);
      const step = (label) => {
        const row = el('div.gstep.running', el('span.spinner'), el('span', label));
        progress.append(row);
        row.scrollIntoView({ block: 'nearest' });
        return {
          ok: (extra) => { row.className = 'gstep ok'; row.replaceChildren(icon('check'), el('span', label), extra || ''); },
          fail: (msg) => { row.className = 'gstep fail'; row.replaceChildren(icon('x'), el('span', label), el('pre.plain', el('code', msg))); },
        };
      };
      let current;
      try {
        if (hasChanges) {
          current = step(needsNewBranch() ? CV.t.gitStepBranchCommit(newBranch.value.trim()) : CV.t.gitStepCommit);
          const c = await CV.host.request('gitCommit', { cwd, message: commitMsg.value, newBranch: needsNewBranch() ? newBranch.value.trim() : null }, 120000);
          current.ok(el('span.muted', ` ${c.sha}`));
          st.branch = c.branch;
        } else if (needsNewBranch()) {
          throw new Error(CV.t.gitNeedChangesForBranch);
        }
        if (doPr.checked) {
          current = step(CV.t.gitStepPush);
          await CV.host.request('gitPush', { cwd }, 320000);
          current.ok();
          current = step(CV.t.gitStepPr(target.value));
          const pr = await CV.host.request('gitCreatePr', { cwd, target: target.value, title: title.value, description: desc.value, draft: draft.checked, workItems: workItems.value }, 150000);
          current.ok();
          const done = el('div.gitdone', icon('check'), el('span', CV.t.gitPrCreated(pr.id)));
          if (pr.url) done.append(el('button.btn.btn-small.btn-primary', { onclick: () => CV.host.send('openExternal', { url: pr.url }) }, icon('external'), CV.t.gitOpenPr));
          progress.append(done);
          done.scrollIntoView({ block: 'nearest' });
          if (s && s.items) s.addItem({ kind: 'system', level: 'info', text: CV.t.gitPrNote(pr.id, target.value, pr.url || '') });
        }
        if (s && s.worktree) {
          progress.append(el('div.gitdone', el('span.muted', CV.t.gitWorktreeAsk),
            el('button.btn.btn-small', {
              onclick: async (e) => {
                e.currentTarget.disabled = true;
                try {
                  app.closeSessionSilently(s);
                  await CV.host.request('gitRemoveWorktree', { path: s.worktree.path }, 60000);
                  app.toast(CV.t.gitWorktreeRemoved);
                  if (!app.sessions.length) app.newSession(); else app.selectSession(app.sessions[app.sessions.length - 1], 'chat');
                  busy = false; close();
                } catch (err) { app.toast(err.message); }
              },
            }, CV.t.gitWorktreeRemove)));
        }
      } catch (e) {
        if (current) current.fail(e.message); else progress.append(el('div.notice.notice-error', el('span', e.message)));
      } finally {
        busy = false;
        primary.disabled = true; // prevents repeating the same commit/PR; reopen the dialog for another
      }
    });
  };

  function slug(s) {
    let x = (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (x.length > 48) x = x.slice(0, 48).replace(/-[^-]*$/, '') || x.slice(0, 48); // cut at the last whole word
    return x || CV.t.gitDefaultBranchSlug;
  }

})();
