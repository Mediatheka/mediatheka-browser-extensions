/*
Injected into the top frame of signed-in Mediatheka server tabs on hosts the browser lets the
extension access. The page and this isolated script share only the meta element: the page
dispatches events on it and reads data-status; no account or server data reaches the page.
*/

'use strict';

(() => {
  if (window.top !== window) return;
  // A repeated injection (popup retry, permission grant, reload) checks the mounted element again.
  if (typeof globalThis.mediathekaPageBridge === 'function') {
    globalThis.mediathekaPageBridge();
    return;
  }
  const api = typeof browser !== 'undefined' ? browser : chrome;
  const attached = new WeakSet();
  const runs = new WeakMap();

  // The address the confirmation names; the background derives and checks it again. A user name
  // or password never reaches the dialog.
  function serverBase(meta) {
    try {
      const url = new URL(meta.getAttribute('content') || '', location.href);
      if (url.origin !== location.origin || url.username || url.password) return null;
      if (url.search || url.hash) return null;
      url.pathname = url.pathname.replace(/\/?$/, '/');
      return location.pathname.startsWith(url.pathname) ? url.href : null;
    } catch {
      return null;
    }
  }

  // Only the latest check or connect for an element sets its status.
  function begin(meta) {
    const run = (runs.get(meta) || 0) + 1;
    runs.set(meta, run);
    return status => {
      if (runs.get(meta) === run && meta.isConnected) meta.setAttribute('data-status', status);
    };
  }

  async function ask(type, meta) {
    try {
      const reply = await api.runtime.sendMessage({ type, path: meta.getAttribute('content') });
      return reply?.success && typeof reply.value === 'string' ? reply.value : 'error';
    } catch {
      return 'error';
    }
  }

  async function check(meta) {
    const set = begin(meta);
    set(await ask('pageCheck', meta));
  }

  async function connect(meta) {
    const set = begin(meta);
    // A page cannot start a connection on its own; the person clicked and confirms the address.
    if (navigator.userActivation && !navigator.userActivation.isActive) return set('error');
    const base = serverBase(meta);
    if (!base) return set('error');
    if (!window.confirm(`Make ${base} the active Mediatheka server for YouTube?`)) {
      return check(meta);
    }
    set('connecting');
    set(await ask('pageConnect', meta));
  }

  function find() {
    return document.querySelector('meta[name="mediatheka-extension"]');
  }

  function scan() {
    const meta = find();
    if (!meta || attached.has(meta)) return;
    attached.add(meta);
    meta.addEventListener('mediatheka:check', () => check(meta));
    meta.addEventListener('mediatheka:connect', () => connect(meta));
    check(meta);
  }

  function refresh() {
    const meta = find();
    if (meta && attached.has(meta)) check(meta);
    else scan();
  }
  globalThis.mediathekaPageBridge = refresh;

  // The app mounts the element only while signed in, and may mount it again later.
  new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
  // Another tab, the toolbar or the settings may switch or edit servers meanwhile.
  api.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && ('activeServer' in changes || 'servers' in changes)) refresh();
  });
  scan();
})();
