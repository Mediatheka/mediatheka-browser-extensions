/*
Loaded into the settings page settings.html
*/

'use strict';

const browserType = typeof browser !== 'undefined' ? browser : chrome;
const $ = id => document.getElementById(id);
$('version').textContent = browserType.runtime.getManifest().version;

async function sendMessage(message) {
  let { success, value } = await browserType.runtime.sendMessage(message);
  if (!success) {
    throw value;
  }
  return value;
}

function setError(message) {
  $('error-out').hidden = false;
  $('error-out').textContent = message?.message ?? message;
}

function clearError() {
  $('error-out').hidden = true;
}

// Saved servers as the background reports them; the active one is shown.
let servers = {};
// Display names from the background: the label, or the address where there is none.
let names = {};
let activeServer;
let adding = false;
let displayedAccess;
let saving = false;
// Firefox may close the popup while it asks for a permission: keep what was typed.
let draft = {};

for (const [field, key] of [
  ['server-label', 'popupLabel'],
  ['full-url', 'popupFullUrl'],
]) {
  $(field).addEventListener('change', () => {
    if (adding) browserType.storage.local.set({ [key]: $(field).value });
  });
}

async function clearDraft() {
  draft = {};
  const keys = ['popupLabel', 'popupFullUrl'];
  const stored = await browserType.storage.local.get(keys);
  const present = keys.filter(key => stored[key] !== undefined);
  if (present.length) await browserType.storage.local.remove(present);
}

// Older saved connections store the server URL and port separately.
function savedUrl(access) {
  return access.baseUrl || `${access.url}:${access.port}/`;
}

function newServerId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function showState(state) {
  servers = state.servers || {};
  names = state.names || {};
  activeServer = state.activeServer;
  adding = adding || !activeServer;
  render();
}

function render() {
  const select = $('server');
  select.replaceChildren();
  for (const [id, access] of Object.entries(servers)) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = names[id] || new URL(savedUrl(access)).host;
    select.append(option);
  }
  if (adding) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'New server';
    select.append(option);
  }
  select.value = adding ? '' : activeServer;

  const access = adding ? undefined : servers[activeServer];
  displayedAccess = access && {
    ...access,
    id: activeServer,
    baseUrl: new URL(savedUrl(access)).href,
  };
  $('server-label').value = (access ? access.label : draft.popupLabel) || '';
  $('full-url').value = displayedAccess?.baseUrl || draft.popupFullUrl || '';
  $('sendCookiesStatus').textContent = $('cookieSyncStatus').textContent = '';
  $('remove-server').hidden = !access;
  $('diagnostics').hidden =
    !access || !browserType.runtime.getURL?.('').startsWith('safari-web-extension:');
  $('diagnosis').textContent = '';
  $('cookies').hidden = true;
  $('session-actions').hidden = !access;
  $('logout-session').hidden = true;
  $('open-login').hidden = false;
  $('request-results').replaceChildren();

  // Without a saved server the header is plain text, not a link to nowhere.
  if (displayedAccess) $('server-url').setAttribute('href', displayedAccess.baseUrl);
  else $('server-url').removeAttribute('href');
  $('cookie-destination').textContent = displayedAccess ? names[activeServer] : 'servers';
  $('http-warning').hidden = !displayedAccess?.baseUrl.startsWith('http:');
  $('account-status').textContent = access ? 'Checking…' : 'Not connected';
  $('account-role').textContent = '';
  setStatusIcon(undefined);
  if (!access) return;
  pingBackend();
}

$('server').addEventListener('change', async () => {
  clearError();
  const id = $('server').value;
  if (!id) return;
  adding = false;
  try {
    showState(await sendMessage({ type: 'setActive', id }));
  } catch (error) {
    setError(error);
  }
});

$('add-server').addEventListener('click', () => {
  clearError();
  adding = true;
  render();
  $('full-url').focus();
});

$('remove-server').addEventListener('click', async () => {
  clearError();
  if (!displayedAccess) return;
  try {
    showState(await sendMessage({ type: 'removeServer', id: displayedAccess.id }));
  } catch (error) {
    setError(error);
  }
});

// store access details
$('save-login').addEventListener('click', async function () {
  if (saving) return;
  saving = true;
  try {
    clearError();
    const parsed = new URL($('full-url').value);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.hostname.includes('*') ||
      parsed.hostname.includes(':') ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(
        'Enter an http(s) address with a host name or IPv4 address, without user name, query or fragment. IPv6 addresses are not supported.',
      );
    }
    parsed.pathname = parsed.pathname.replace(/\/?$/, '/');
    const id = adding || !displayedAccess ? newServerId() : displayedAccess.id;
    const granted = await browserType.permissions.request({
      origins: [`${parsed.protocol}//${parsed.hostname}/*`],
    });
    if (!granted) throw new Error('Server access was not granted');
    // Saving new details ends an automatic cookie sync given for the old ones.
    const state = await sendMessage({
      type: 'saveServer',
      server: {
        id,
        label: $('server-label').value.trim(),
        baseUrl: parsed.href,
        // An edit names what it was made from, so a change made elsewhere is not undone.
        ...(adding || !displayedAccess ? {} : { generation: displayedAccess.generation ?? null }),
      },
    });
    adding = false;
    await clearDraft();
    showState(state);
  } catch (error) {
    // Another settings page changed this server: show its current details, then the reason.
    if (/changed elsewhere/.test(error?.message ?? error)) {
      try {
        showState(await sendMessage({ type: 'servers' }));
      } catch {
        // The reason below still explains what happened.
      }
    }
    setError(error);
  } finally {
    saving = false;
  }
});

// verify connection status
$('status-icon').addEventListener('click', () => pingBackend());
$('sendCookies').addEventListener('click', () => sendCookie());
$('cookieSync').addEventListener('click', () => toggleCookieSync());
$('requests').addEventListener('toggle', () => {
  if ($('requests').open) runAction('requests');
});

async function requestCookiePermission() {
  if (
    !(await browserType.permissions.request({
      permissions: ['cookies'],
      origins: ['https://*.youtube.com/*'],
    }))
  ) {
    throw new Error('YouTube cookie access was not granted');
  }
}

async function sendCookie() {
  clearError();
  const access = displayedAccess && { ...displayedAccess };
  try {
    if (!Number.isInteger(access?.accountId) || saving) {
      throw new Error('Check the signed-in administrator first');
    }
    await requestCookiePermission();
    const message = await sendMessage({ type: 'sendCookie', access });
    $('sendCookiesStatus').textContent = cookieText(message);
  } catch (error) {
    setError(error);
  }
}

function syncTime(time) {
  const date = new Date(time);
  const pad = value => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function showCookieSync(state) {
  $('cookieSync').checked = state.enabled;
  let text = '';
  if (state.status) {
    text = state.status.ok
      ? `Sent ${syncTime(state.status.time)}`
      : `${syncTime(state.status.time)}: ${state.status.message}`;
  }
  $('cookieSyncStatus').textContent = text;
}

function setCookieSyncState() {
  const id = displayedAccess?.id;
  if (!id) return;
  sendMessage({ type: 'cookieSyncState', id }).then(state => {
    if (displayedAccess?.id === id) showCookieSync(state);
  }, setError);
}

async function toggleCookieSync() {
  clearError();
  const box = $('cookieSync');
  const access = displayedAccess && { ...displayedAccess };
  try {
    if (!access || saving) throw new Error('Save your connection first');
    if (!box.checked) {
      await sendMessage({ type: 'setCookieSync', enabled: false, id: access.id });
    } else {
      if (!Number.isInteger(access?.accountId) || saving) {
        throw new Error('Check the signed-in administrator first');
      }
      await requestCookiePermission();
      await sendMessage({ type: 'setCookieSync', enabled: true, access });
    }
  } catch (error) {
    setError(error);
  }
  setCookieSyncState();
}

async function pingBackend() {
  const access = displayedAccess;
  if (!access) return;
  const previous = access.accountId;
  delete access.accountId;
  $('cookies').hidden = true;
  $('logout-session').hidden = true;
  clearError();
  try {
    const account = await sendMessage({ type: 'verify', id: access.id });
    if (displayedAccess !== access) return;
    access.accountId = account.id;
    if (previous !== account.id) $('request-results').replaceChildren();
    $('cookies').hidden = !account.can_manage_app;
    $('open-login').hidden = true;
    $('logout-session').hidden = false;
    if (account.can_manage_app) {
      setCookieState();
      if (browserType.runtime.getManifest().manifest_version === 3) {
        $('automatic-sync').hidden = true;
      } else {
        setCookieSyncState();
      }
    }
    if (account?.name) {
      $('account-status').textContent = account.name;
      $('account-status').title = account.name;
      $('account-role').textContent = account.can_manage_app ? 'Administrator' : 'User';
    }
    setStatusIcon(true);
  } catch (error) {
    if (displayedAccess !== access) return;
    $('open-login').hidden = false;
    $('request-results').replaceChildren();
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

function setCookieState() {
  const access = displayedAccess;
  sendMessage({ type: 'cookieState', id: access.id }).then(message => {
    if (displayedAccess !== access) return;
    $('sendCookiesStatus').textContent = cookieText(message);
  }, setError);
}

// change status icon based on connection status
function setStatusIcon(connected) {
  const statusIcon = $('status-icon');
  const state = connected === undefined ? 'unchecked' : connected ? 'connected' : 'disconnected';
  statusIcon.setAttribute('data-state', state);
  statusIcon.setAttribute(
    'aria-label',
    `Check connection. ${{ unchecked: 'Not checked', connected: 'Connected', disconnected: 'Not connected' }[state]}`,
  );
}

// These actions require explicit popup gestures, never page messages.
async function runAction(action) {
  try {
    clearError();
    const access = displayedAccess;
    if (!access) throw new Error('Save your connection first.');
    if (action === 'login') {
      await browserType.tabs.create({ url: new URL('login/?logged_out=1', access.baseUrl).href });
    } else if (action === 'logout') {
      await sendMessage({ type: 'logout', access });
      delete access.accountId;
      $('cookies').hidden = true;
      $('open-login').hidden = false;
      $('logout-session').hidden = true;
      $('request-results').replaceChildren();
      $('account-status').textContent =
        'Signed out. To switch accounts, also sign out at your single sign-on provider.';
      $('account-role').textContent = '';
    } else {
      const result = await sendMessage({ type: 'requests', id: access.id });
      if (access !== displayedAccess) return;
      if (!Array.isArray(result?.data)) throw new Error('Invalid request list');
      const lines = result.data.map(
        item =>
          `${item.url}: ${String(item.status).charAt(0).toUpperCase()}${String(item.status).slice(1)}` +
          (item.reason ? ` — ${item.reason}` : ''),
      );
      $('request-results').replaceChildren(
        ...(lines.length ? lines : ['No channel requests']).map(line => {
          const entry = document.createElement('li');
          entry.textContent = line;
          return entry;
        }),
      );
    }
  } catch (error) {
    setError(error);
  }
}

for (const [id, action] of [
  ['open-login', 'login'],
  ['logout-session', 'logout'],
]) {
  $(id).addEventListener('click', () => runAction(action));
}

// fill in form
document.addEventListener('DOMContentLoaded', async () => {
  const options = await browserType.storage.local.get(['popupLabel', 'popupFullUrl']);
  draft = {
    popupLabel: options.popupLabel,
    popupFullUrl: options.popupFullUrl,
  };
  try {
    showState(await sendMessage({ type: 'servers' }));
  } catch (error) {
    setError(error);
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !saving && !adding) pingBackend();
});

$('diagnose').addEventListener('click', async () => {
  const access = displayedAccess;
  if (!access) return;
  const output = $('diagnosis');
  $('diagnose').disabled = true;
  output.textContent = 'Checking…';
  try {
    const report = await sendMessage({ type: 'diagnose', id: access.id });
    if (access !== displayedAccess) return;
    output.textContent = 'Background ' + report.background + ' · Server tab ' + report.tab;
    try {
      const result = await browserType.runtime.sendNativeMessage(
        'dev.mediatheka.local.Mediatheka',
        report,
      );
      if (!result?.logged) throw new Error();
    } catch {
      output.textContent += ' · Local log unavailable';
    }
  } catch {
    if (access === displayedAccess) {
      output.textContent = 'Check failed. Reopen settings and try again.';
    }
  } finally {
    $('diagnose').disabled = false;
  }
});
