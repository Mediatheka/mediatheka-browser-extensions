/*
Loaded into the toolbar popup popup.html: status and quick actions only; settings.html holds the rest.
*/

'use strict';

const browserType = typeof browser !== 'undefined' ? browser : chrome;
const $ = id => document.getElementById(id);

let state = { servers: {} };
let active;
let verified;

async function sendMessage(message) {
  const { success, value } = await browserType.runtime.sendMessage(message);
  if (!success) throw value;
  return value;
}

function setError(error) {
  $('error-out').hidden = false;
  $('error-out').textContent = error?.message ?? error;
}

function clearError() {
  $('error-out').hidden = true;
}

// Older saved connections store the server URL and port separately.
function baseUrl(access) {
  return new URL(access.baseUrl || `${access.url}:${access.port}/`).href;
}

function syncTime(time) {
  const date = new Date(time);
  const pad = value => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function activeAccess() {
  return (
    active && { ...state.servers[active], id: active, baseUrl: baseUrl(state.servers[active]) }
  );
}

function show(next) {
  $('page-result').hidden = true;
  state = next;
  const ids = Object.keys(state.servers || {});
  active = ids.includes(state.activeServer) ? state.activeServer : undefined;
  $('empty').hidden = Boolean(active);
  $('connected').hidden = !active;
  if (!active) return;
  const select = $('server');
  select.replaceChildren();
  for (const id of ids) {
    const option = document.createElement('option');
    option.value = id;
    // The background names each server: its label, or the address where there is none.
    option.textContent = state.names?.[id] || new URL(baseUrl(state.servers[id])).host;
    select.append(option);
  }
  select.value = active;
  const access = activeAccess();
  $('server-url').setAttribute('href', access.baseUrl);
  $('cookie-status').textContent = '';
  verify();
}

function setStatusIcon(connected) {
  const icon = $('status-icon');
  const state = connected === undefined ? 'unchecked' : connected ? 'connected' : 'disconnected';
  icon.setAttribute('data-state', state);
  icon.setAttribute(
    'aria-label',
    `Check connection. ${{ unchecked: 'Not checked', connected: 'Connected', disconnected: 'Not connected' }[state]}`,
  );
}

async function verify() {
  const access = activeAccess();
  verified = undefined;
  $('cookies').hidden = true;
  $('open-login').hidden = false;
  $('logout-session').hidden = true;
  clearError();
  $('account-status').textContent = 'Checking…';
  $('account-role').textContent = '';
  setStatusIcon(undefined);
  try {
    const account = await sendMessage({ type: 'verify', id: access.id });
    if (active !== access.id) return;
    verified = { ...access, accountId: account.id };
    $('open-login').hidden = true;
    $('logout-session').hidden = false;
    if (account.can_manage_app) {
      $('cookies').hidden = false;
      showCookies();
    }
    $('account-status').textContent = account?.name || 'Connected';
    $('account-status').title = account?.name || '';
    $('account-role').textContent = account?.name
      ? account.can_manage_app
        ? 'Administrator'
        : 'User'
      : '';
    setStatusIcon(true);
  } catch (error) {
    if (active !== access.id) return;
    $('account-status').textContent = 'Not connected';
    $('account-role').textContent = '';
    setStatusIcon(false);
    setError(error);
  }
}

// The server records a check time for failed checks too: the status says how it went.
function cookieText(cookie) {
  if (!cookie.cookie_enabled) return 'Off';
  if (cookie.validated_str && typeof cookie.status === 'boolean') {
    return `${cookie.status ? 'Verified' : 'Check failed'} ${cookie.validated_str}`;
  }
  return 'On';
}

// One line: when the server last verified the cookies, and whether they stay current on their own.
async function showCookies() {
  try {
    const [cookie, sync] = await Promise.all([
      sendMessage({ type: 'cookieState', id: active }),
      sendMessage({ type: 'cookieSyncState', id: active }),
    ]);
    const parts = [cookieText(cookie)];
    if (sync.enabled) {
      parts.push(
        sync.status?.ok
          ? `Sent automatically ${syncTime(sync.status.time)}`
          : 'Automatic cookie sync: On',
      );
    }
    if (sync.status && !sync.status.ok) parts.push(sync.status.message);
    $('cookie-status').textContent = parts.join(' · ');
  } catch (error) {
    setError(error);
  }
}

async function run(action) {
  clearError();
  try {
    await action();
  } catch (error) {
    setError(error);
  }
}

function openSettings() {
  browserType.runtime.openOptionsPage();
  globalThis.close?.();
}

$('open-settings').addEventListener('click', openSettings);
$('setup').addEventListener('click', openSettings);
$('status-icon').addEventListener('click', () => verify());
$('server').addEventListener('change', () =>
  run(async () => show(await sendMessage({ type: 'setActive', id: $('server').value }))),
);
$('open-login').addEventListener('click', () =>
  run(() =>
    browserType.tabs.create({ url: new URL('login/?logged_out=1', activeAccess().baseUrl).href }),
  ),
);
$('logout-session').addEventListener('click', () =>
  run(async () => {
    await sendMessage({ type: 'logout', access: verified });
    verified = undefined;
    $('cookies').hidden = true;
    $('open-login').hidden = false;
    $('logout-session').hidden = true;
    setStatusIcon(false);
    $('account-status').textContent = 'Signed out';
    $('account-role').textContent = '';
  }),
);
$('send-cookies').addEventListener('click', () =>
  run(async () => {
    const access = verified;
    if (!access) throw new Error('Check your account first');
    if (
      !(await browserType.permissions.request({
        permissions: ['cookies'],
        origins: ['https://*.youtube.com/*'],
      }))
    ) {
      throw new Error('YouTube cookie access was not granted');
    }
    const result = await sendMessage({ type: 'sendCookie', access });
    $('cookie-status').textContent = cookieText(result);
  }),
);

// Runs in the active tab, which the toolbar click opened to the extension (activeTab).
function readPageMeta() {
  if (window.top !== window) return null;
  const meta = document.querySelector('meta[name="mediatheka-extension"]');
  return meta
    ? {
        content: meta.getAttribute('content'),
        status:
          typeof globalThis.mediathekaPageBridge === 'function'
            ? meta.getAttribute('data-status')
            : null,
      }
    : null;
}

// A signed-in Mediatheka tab the extension cannot use yet: offer its exact base address. On a
// saved, granted server whose bridge never answered, offer to start the bridge again.
let pageBase, pageTab;
async function probePage() {
  const [tab] = await browserType.tabs.query({ active: true, currentWindow: true });
  if (
    !tab?.url ||
    tab.incognito ||
    (tab.cookieStoreId && tab.cookieStoreId !== 'firefox-default') ||
    !/^https?:/.test(tab.url)
  ) {
    return;
  }
  const page = new URL(tab.url);
  let meta;
  try {
    if (browserType.runtime.getManifest().manifest_version === 3) {
      const [injection] = await browserType.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: readPageMeta,
      });
      meta = injection?.result;
    } else {
      [meta] = await browserType.tabs.executeScript(tab.id, {
        code: `(${readPageMeta})()`,
        frameId: 0,
      });
    }
  } catch {
    return;
  }
  if (typeof meta?.content !== 'string') return;
  let base;
  try {
    base = new URL(meta.content, page);
  } catch {
    return;
  }
  base.pathname = base.pathname.replace(/\/?$/, '/');
  if (
    base.origin !== page.origin ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    /(^|\.)youtube\.com$/.test(base.hostname) ||
    !page.pathname.startsWith(base.pathname)
  ) {
    return;
  }
  const granted = await browserType.permissions.contains({
    origins: [`${base.protocol}//${base.hostname}/*`],
  });
  const saved = Object.values(state.servers || {}).some(item => baseUrl(item) === base.href);
  const retry = granted && saved;
  if (retry && ['available', 'connecting', 'connected'].includes(meta.status)) return;
  pageBase = base.href;
  pageTab = tab.id;
  $('page-base').textContent = pageBase;
  $('connect-page').title = `Allow access to ${pageBase} and make it active`;
  $('connect-page').hidden = retry;
  $('retry-page').hidden = !retry;
  $('page-connect').hidden = false;
}

function reportConnection(message) {
  const result = $('page-result');
  result.textContent = message;
  result.hidden = false;
  result.focus();
  $('page-connect').hidden = true;
}

$('retry-page').addEventListener('click', () =>
  run(async () => {
    await sendMessage({ type: 'retryBridge', tabId: pageTab });
    reportConnection('Retried site access. Check the connection in the Mediatheka menu.');
  }),
);

$('connect-page').addEventListener('click', () =>
  run(async () => {
    const base = new URL(pageBase);
    // The click on the named address is the confirmation; the browser asks for the host.
    if (
      !(await browserType.permissions.request({
        origins: [`${base.protocol}//${base.hostname}/*`],
      }))
    ) {
      throw new Error('Server access was not granted');
    }
    const result = await sendMessage({ type: 'connectServer', baseUrl: base.href });
    show(result);
    reportConnection('Connected. This is now the active server for YouTube.');
  }),
);

document.addEventListener('DOMContentLoaded', () =>
  run(async () => {
    show(await sendMessage({ type: 'servers' }));
    await probePage();
  }),
);
