// Commit and pull request: pick the target branch, let Claude write the message, push and open the PR.
(function () {
  const { el, icon, clear, truncate, basename } = CV.util;
  const PROTECTED = /^(main|master|develop|development|release\/.*|hotfix\/.*)$/i;
  const OPEN_FILES_MAX = 5; // longer lists start folded

  /**
   * Opens the dialog. `draft` holds the values of an attempt that failed, so nothing has to be typed again.
   * The form has one choice at the top (pull request or commit only) and shows only what that choice needs.
   */
  CV.gitDialog = async function (app, draft = {}) {
    const s = app.current;
    const cwd = (s && s.cwd) || app.workspace.root;
    let busy = false;
    let generating = false;

    const overlay = el('div.overlay', { onclick: (e) => { if (e.target === overlay) close(); } });
    const panel = el('div.gitdlg', { role: 'dialog', 'aria-modal': 'true', 'aria-label': CV.t.gitTitle, tabindex: '-1' });
    const closeBtn = el('button.icon-btn', { title: CV.t.close, onclick: () => close() }, icon('close'));
    const body = el('div.gitdlg-body', el('div.gitwait', el('span.spinner'), CV.t.gitLoading));
    const footer = el('footer.gitdlg-actions', { hidden: true });
    panel.append(el('header.history-head', el('h2', CV.t.gitTitle), closeBtn), body, footer);
    overlay.append(panel);
    document.body.append(overlay);
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    panel.focus();
    function close() { if (!busy) overlay.remove(); }
    function setFooter(...children) { clear(footer); CV.util.append(footer, children); footer.hidden = false; }
    const closeButton = () => el('button.btn.btn-ghost', { onclick: () => close() }, CV.t.close);

    let st;
    try {
      st = await CV.host.request('gitStatus', { cwd, fetch: true }, 60000);
    } catch (e) {
      clear(body);
      body.append(el('div.notice.notice-error', el('span', CV.t.gitNoRepo + ' ' + e.message)));
      setFooter(el('span.spacer'), closeButton());
      return;
    }

    const hasChanges = st.files.length > 0;
    const canPr = st.provider !== 'other';
    if (!hasChanges && !canPr) {
      clear(body);
      body.append(el('div.gitwait', icon('check'), CV.t.gitNoChanges));
      setFooter(el('span.spacer'), closeButton());
      return;
    }

    // ---------- Fields ----------
    let mode = !canPr ? 'commit' : !hasChanges ? 'pr' : draft.mode || 'pr';
    const isPr = () => mode === 'pr';
    const branches = st.remoteBranches || [];
    const wantedTarget = branches.includes(draft.target) ? draft.target : st.defaultBranch;
    const target = el('select.field', { 'aria-label': CV.t.gitTarget },
      ...branches.map((b) => el('option', { value: b, selected: b === wantedTarget }, b)));
    if (!branches.length) target.append(el('option', { value: '' }, CV.t.gitNoBranches));
    const commitMsg = el('textarea.field.mono', { rows: 5, placeholder: CV.t.gitCommitPlaceholder });
    const title = el('input.field', { type: 'text' });
    const desc = el('textarea.field', { rows: 7 });
    const workItems = el('input.field', { type: 'text', placeholder: '1234, 5678' });
    const asDraft = el('input', { type: 'checkbox', checked: !!draft.asDraft });
    const newBranch = el('input.field.mono', { type: 'text', placeholder: 'feature/…', 'aria-label': CV.t.gitNewBranch, spellcheck: 'false' });
    commitMsg.value = draft.message || '';
    title.value = draft.title || '';
    desc.value = draft.description || '';
    workItems.value = draft.workItems || '';
    newBranch.value = draft.newBranch || '';
    let branchTouched = !!draft.newBranch;

    // A pull request needs its own branch: not the target, nor one that is shared.
    const needsNewBranch = () => isPr() && (st.branch === target.value || PROTECTED.test(st.branch) || st.branch === 'HEAD');

    // ---------- Pull request or commit only ----------
    const modeOption = (value, label, enabled) => el('label.gitmode-opt',
      el('input', { type: 'radio', name: 'gitmode', value, checked: mode === value, disabled: !enabled, onchange: () => { mode = value; refresh(); } }),
      el('span', label));
    const modes = el('div.gitmode', { role: 'radiogroup', 'aria-label': CV.t.gitModeLabel },
      modeOption('pr', hasChanges ? CV.t.gitModePr : CV.t.gitModePrOnly, canPr),
      modeOption('commit', CV.t.gitModeCommit, hasChanges));

    // ---------- Where it goes ----------
    const currentBranch = el('span.gitflow-branch', { title: st.branch }, icon('branch'), el('span', st.branch));
    const flow = el('div.gitflow',
      el('div.gitflow-end', el('span.flabel', CV.t.gitFrom), currentBranch, newBranch),
      el('span.gitflow-arrow', { 'aria-hidden': 'true' }, icon('chevron')),
      el('div.gitflow-end', el('span.flabel', CV.t.gitInto), target));
    const flowHint = el('div.fhint');

    // ---------- Commit ----------
    const total = (key) => st.files.reduce((n, f) => n + (f[key] || 0), 0);
    const counts = (add, del) => [add ? el('span.add', '+' + add) : null, del ? el('span.del', '−' + del) : null];
    const files = el('details.gitfiles', { open: st.files.length <= OPEN_FILES_MAX },
      el('summary', icon('chevron'), el('span', CV.t.gitChanges(st.files.length)), el('span.spacer'), ...counts(total('add'), total('del'))),
      el('div.gitfiles-list',
        ...st.files.slice(0, 60).map((f) => el('button.gitfile', {
          onclick: () => CV.host.send('openFile', { path: f.path, cwd: st.repo }), title: f.path,
        }, el('span.gitfile-st.st-' + f.status, f.status === 'new' ? 'N' : f.status === 'deleted' ? 'D' : f.status === 'renamed' ? 'R' : 'M'),
          el('span.gitfile-name', basename(f.path)), el('span.gitfile-dir', f.path.slice(0, -basename(f.path).length)),
          ...counts(f.add, f.del))),
        st.files.length > 60 ? el('div.muted.small', `+${st.files.length - 60}`) : null));
    const genBtn = el('button.btn.btn-small', { onclick: () => generate(true) });
    const commitSection = el('section.gsec',
      el('div.gsec-head', el('h3', CV.t.gitSectionCommit), genBtn),
      files,
      el('label.frow', el('span.flabel', CV.t.gitCommitMsg), commitMsg));

    // ---------- Pull request ----------
    const prSection = el('section.gsec',
      el('div.gsec-head', el('h3', CV.t.gitSectionPr), el('span.chip', st.provider === 'azure' ? 'Azure DevOps' : 'GitHub')),
      el('label.frow', el('span.flabel', CV.t.gitPrTitle), title),
      el('label.frow', el('span.flabel', CV.t.gitPrDesc), desc),
      st.provider === 'azure' ? el('label.frow', el('span.flabel', CV.t.gitWorkItems), workItems) : null,
      el('label.fcheck', asDraft, el('span', CV.t.gitDraft)));

    // ---------- Footer ----------
    const status = el('span.gitdlg-status', { role: 'status' });
    const primary = el('button.btn.btn-primary', { onclick: () => run() });

    // What still stops the button, in the order of the form; null when it can run.
    const missing = () => {
      if (isPr() && !target.value) return CV.t.gitNeedTarget;
      if (needsNewBranch() && !hasChanges) return CV.t.gitNeedChangesForBranch;
      if (hasChanges && !commitMsg.value.trim()) return generating ? CV.t.gitGenerating : CV.t.gitNeedMessage;
      if (isPr() && !title.value.trim()) return generating ? CV.t.gitGenerating : CV.t.gitNeedTitle;
      if (needsNewBranch() && !newBranch.value.trim()) return CV.t.gitNeedBranch;
      return null;
    };

    function refresh() {
      if (busy) return;
      const creates = needsNewBranch() && hasChanges;
      flow.hidden = !isPr();
      currentBranch.hidden = creates;
      newBranch.hidden = !creates;
      flowHint.textContent = creates ? CV.t.gitNewBranchHint(st.branch)
        : !isPr() ? CV.t.gitCommitHint(st.branch) + (canPr ? '' : ' ' + CV.t.gitPrUnsupported)
          : st.ahead ? CV.t.gitAhead(st.ahead) : '';
      flowHint.hidden = !flowHint.textContent;
      prSection.hidden = !isPr();
      clear(genBtn);
      genBtn.append(generating ? el('span.spinner') : icon('spark'), generating ? CV.t.gitGenerating : commitMsg.value.trim() ? CV.t.gitRegenerate : CV.t.gitGenerate);
      genBtn.disabled = generating;
      const reason = missing();
      status.textContent = reason || '';
      primary.textContent = !isPr() ? CV.t.gitDoCommit : hasChanges ? CV.t.gitDoAll : CV.t.gitDoPrOnly;
      primary.disabled = !!reason;
    }
    const titleChanged = () => {
      if (!branchTouched) newBranch.value = title.value.trim() ? 'feature/' + slug(title.value) : '';
      refresh();
    };
    [target, commitMsg].forEach((x) => x.addEventListener('input', refresh));
    title.addEventListener('input', titleChanged);
    newBranch.addEventListener('input', () => { branchTouched = !!newBranch.value.trim(); refresh(); });

    clear(body);
    CV.util.append(body, [modes, el('div.gitwhere', flow, flowHint), hasChanges ? commitSection : null, prSection]);
    setFooter(status, el('button.btn.btn-ghost', { onclick: () => close() }, CV.t.cancel), primary);
    titleChanged();
    if (hasChanges && !draft.message) generate(false);

    // ---------- Messages written by Claude ----------
    // On opening only the empty fields are filled; the button replaces what is there.
    async function generate(replace) {
      generating = true;
      const fields = [commitMsg, title, desc];
      if (replace) fields.forEach((f) => { f.readOnly = true; });
      panel.classList.add('generating');
      refresh();
      try {
        const ctx = s ? s.items.filter((i) => i.kind === 'user' && !i.auto).slice(-6).map((i) => '- ' + truncate(i.text, 300)).join('\n') : '';
        const r = await CV.host.request('gitSuggest', { cwd, context: ctx }, 240000);
        const fill = (field, text) => { if (text && (replace || !field.value.trim())) field.value = text; };
        fill(commitMsg, r.commit);
        fill(title, r.title);
        fill(desc, r.description);
      } catch (e) {
        app.toast(e.message);
      } finally {
        generating = false;
        fields.forEach((f) => { f.readOnly = false; });
        panel.classList.remove('generating');
        titleChanged();
      }
    }

    // ---------- Run ----------
    // The form gives way to the list of steps, all visible from the start.
    async function run() {
      if (busy || missing()) return;
      const pr = isPr();
      const values = {
        mode, target: target.value, message: commitMsg.value, title: title.value.trim(), description: desc.value,
        workItems: workItems.value, asDraft: asDraft.checked, newBranch: needsNewBranch() ? newBranch.value.trim() : '',
      };
      busy = true;
      closeBtn.disabled = true;
      footer.hidden = true;

      const list = el('div.gitprog', { role: 'status' });
      const step = (label) => {
        const row = el('div.gstep', el('span.gstep-dot'), el('span', label));
        list.append(row);
        const show = (state, mark, ...extra) => { row.className = 'gstep ' + state; row.replaceChildren(mark, el('span', label), ...extra); };
        return {
          start: () => show('running', el('span.spinner')),
          ok: (extra) => { show('ok', icon('check')); if (extra) row.lastChild.append(' ', el('span.muted', extra)); },
          fail: (msg) => show('fail', icon('x'), el('pre.plain', el('code', msg))),
        };
      };
      const steps = {
        commit: hasChanges ? step(values.newBranch ? CV.t.gitStepBranchCommit(values.newBranch) : CV.t.gitStepCommit) : null,
        push: pr ? step(CV.t.gitStepPush) : null,
        pr: pr ? step(CV.t.gitStepPr(values.target)) : null,
      };
      clear(body);
      body.append(list);
      panel.focus();

      let current;
      const begin = (x) => { current = x; x.start(); };
      try {
        let created = null;
        if (steps.commit) {
          begin(steps.commit);
          const c = await CV.host.request('gitCommit', { cwd, message: values.message, newBranch: values.newBranch || null }, 120000);
          steps.commit.ok(c.sha);
        }
        if (pr) {
          begin(steps.push);
          await CV.host.request('gitPush', { cwd }, 320000);
          steps.push.ok();
          begin(steps.pr);
          created = await CV.host.request('gitCreatePr', { cwd, target: values.target, title: values.title, description: values.description, draft: values.asDraft, workItems: values.workItems }, 150000);
          steps.pr.ok();
          if (s && s.items) s.addItem({ kind: 'system', level: 'info', text: CV.t.gitPrNote(created.id, values.target, created.url || '') });
        }
        body.append(el('div.gitdone', icon('check'), el('span', created ? CV.t.gitPrCreated(created.id) : CV.t.gitCommitDone)));
        if (s && s.worktree) body.append(worktreeCleanup());
        setFooter(el('span.spacer'), closeButton(),
          created && created.url ? el('button.btn.btn-primary', { onclick: () => CV.host.send('openExternal', { url: created.url }) }, icon('external'), CV.t.gitOpenPr) : null);
      } catch (e) {
        current.fail(e.message);
        // Reads the repository again: the steps that worked are not repeated.
        setFooter(el('span.spacer'), closeButton(),
          el('button.btn.btn-primary', { onclick: () => { close(); CV.gitDialog(app, values); } }, CV.t.gitBack));
      } finally {
        busy = false;
        closeBtn.disabled = false;
      }
    }

    function worktreeCleanup() {
      return el('div.gitworktree', el('span.muted', CV.t.gitWorktreeAsk),
        el('button.btn.btn-small', {
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try {
              app.closeSessionSilently(s);
              await CV.host.request('gitRemoveWorktree', { path: s.worktree.path }, 60000);
              app.toast(CV.t.gitWorktreeRemoved);
              if (!app.sessions.length) app.newSession(); else app.selectSession(app.sessions[app.sessions.length - 1], 'chat');
              close();
            } catch (err) { app.toast(err.message); }
          },
        }, CV.t.gitWorktreeRemove));
    }
  };

  function slug(s) {
    let x = (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (x.length > 48) x = x.slice(0, 48).replace(/-[^-]*$/, '') || x.slice(0, 48); // cut at the last whole word
    return x || CV.t.gitDefaultBranchSlug;
  }

})();
