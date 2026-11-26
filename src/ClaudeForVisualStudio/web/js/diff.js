// Line diff (Myers, O(ND)); enough to show proposed edits in the chat.
(function () {
  const D = (CV.diff = {});

  function myers(a, b) {
    const n = a.length, m = b.length, max = n + m;
    const v = new Array(2 * max + 2).fill(0);
    const trace = [];
    const off = max + 1;
    for (let d = 0; d <= max; d++) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
        else x = v[off + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && a[x] === b[y]) { x++; y++; }
        v[off + k] = x;
        if (x >= n && y >= m) return backtrack(trace, a, b, off, d);
      }
      if (d > 4000) break; // huge files: give up and show a full replacement
    }
    return [...a.map((t) => ({ t: '-', s: t })), ...b.map((t) => ({ t: '+', s: t }))];
  }

  function backtrack(trace, a, b, off, dEnd) {
    let x = a.length, y = b.length;
    const out = [];
    for (let d = dEnd; d > 0; d--) {
      const v = trace[d];
      const k = x - y;
      const prevK = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? k + 1 : k - 1;
      const prevX = v[off + prevK];
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) { out.push({ t: ' ', s: a[x - 1] }); x--; y--; }
      if (x === prevX) out.push({ t: '+', s: b[y - 1] });
      else out.push({ t: '-', s: a[x - 1] });
      x = prevX; y = prevY;
    }
    while (x > 0 && y > 0) { out.push({ t: ' ', s: a[x - 1] }); x--; y--; }
    return out.reverse();
  }

  // Returns numbered lines; hunks() groups them with context.
  D.lines = function (oldText, newText) {
    const a = (oldText || '').replace(/\r\n/g, '\n').split('\n');
    const b = (newText || '').replace(/\r\n/g, '\n').split('\n');
    if (oldText === '' || oldText == null) a.length = 0;
    const ops = myers(a, b);
    let ln = 1, rn = 1;
    return ops.map((o) => {
      const r = { t: o.t, s: o.s, l: null, r: null };
      if (o.t === ' ') { r.l = ln++; r.r = rn++; }
      else if (o.t === '-') r.l = ln++;
      else r.r = rn++;
      return r;
    });
  };

  D.hunks = function (lines, context = 3) {
    const keep = new Array(lines.length).fill(false);
    lines.forEach((l, i) => {
      if (l.t !== ' ') for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep[j] = true;
    });
    const hunks = [];
    let cur = null;
    lines.forEach((l, i) => {
      if (keep[i]) {
        if (!cur) { cur = []; hunks.push(cur); }
        cur.push(l);
      } else cur = null;
    });
    return hunks;
  };

  D.stats = function (lines) {
    let add = 0, del = 0;
    for (const l of lines) { if (l.t === '+') add++; else if (l.t === '-') del++; }
    return { add, del };
  };

  // Applies an Edit (old_string -> new_string) to a text, the way Claude Code does.
  D.applyEdit = function (text, input) {
    if (input.old_string === '' || input.old_string == null) return input.new_string || '';
    if (input.replace_all) return text.split(input.old_string).join(input.new_string);
    const i = text.indexOf(input.old_string);
    if (i < 0) return null;
    return text.slice(0, i) + input.new_string + text.slice(i + input.old_string.length);
  };
})();
