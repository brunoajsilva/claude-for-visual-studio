// Bridge between the page (WebView2) and the C# host inside Visual Studio.
// Page -> host: { type, id?, ...payload }
// Host -> page: { type: 'response', id, ok, result?, error? } or events { type, ... }
(function () {
  const pending = new Map();
  const handlers = {};
  let seq = 0;

  // In development (dev/dev.html) the mock host defines window.__cvMockHost with the same interface.
  const transport =
    window.__cvMockHost ||
    (window.chrome && window.chrome.webview
      ? {
          post: (msg) => window.chrome.webview.postMessage(msg),
          listen: (fn) => window.chrome.webview.addEventListener('message', (e) => fn(e.data)),
        }
      : null);

  function dispatch(msg) {
    if (typeof msg === 'string') {
      try { msg = JSON.parse(msg); } catch { return; }
    }
    if (!msg || !msg.type) return;
    if (msg.type === 'response') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error || 'Host error'));
      return;
    }
    for (const f of handlers[msg.type] || []) {
      try { f(msg); } catch (e) { console.error('[bridge]', msg.type, e); }
    }
  }

  if (transport) transport.listen(dispatch);

  CV.host = {
    available: !!transport,
    send(type, payload) {
      if (!transport) return;
      transport.post(Object.assign({ type }, payload || {}));
    },
    request(type, payload, timeoutMs = 30000) {
      if (!transport) return Promise.reject(new Error(CV.t.hostUnavailable));
      const id = 'q' + ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`No response from the host for "${type}"`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        transport.post(Object.assign({}, payload || {}, { type, id }));
      });
    },
    on(type, fn) {
      (handlers[type] = handlers[type] || []).push(fn);
    },
  };
})();
