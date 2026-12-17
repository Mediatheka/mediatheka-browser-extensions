/*
extension background script listening for events
*/

'use strict';

const browserType = typeof browser !== 'undefined' ? browser : chrome;

const mv3 = browserType.runtime.getManifest?.().manifest_version === 3;

const isSafari = mv3 && browserType.runtime.getURL('').startsWith('safari-web-extension:');

function defaultTab(tab) {
  return !tab.incognito && (mv3 || tab.cookieStoreId === 'firefox-default');
}

function normalizeBaseURL(value) {
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.hostname.includes('*') ||
    url.hostname.includes(':') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Enter an http(s) address with a host name or IPv4 address, without user name, query or fragment. IPv6 addresses are not supported.',
    );
  }
  url.pathname = url.pathname.replace(/\/?$/, '/');
  return url.href;
}

// Saved servers by id. The active one serves the YouTube page and the popup;
// cookie sync runs for every server that opted in.
const LEGACY_ID = 'default';

// Upgrade once before any callers read the old connection or resume automatic sends.
let migration;
function ensureMigrated() {
  // A transient storage failure must not block every request for the worker's lifetime.
  if (migration) return migration;
  migration = migrate().catch(error => {
    migration = undefined;
    throw error;
  });
  return migration;
}

async function migrate() {
  const local = browserType.storage.local;
  const stored = await local.get([
    'popupApiKey',
    'autostart',
    'fastAdd',
    'servers',
    'access',
    'activeServer',
    'cookieSync',
  ]);
  const { servers, access, activeServer, cookieSync } = stored;
  const list = servers || (access ? { [LEGACY_ID]: access } : {});
  const clean = Object.create(null);
  let changed = Boolean(access);
  for (const [id, saved] of Object.entries(list)) {
    const { apiKey, mode, tabId, accountId, ...rest } = saved;
    const legacy =
      mode !== undefined || apiKey !== undefined || tabId !== undefined || accountId !== undefined;
    changed = changed || legacy;
    clean[id] = legacy ? { ...rest, generation: nextGeneration(saved.generation) } : rest;
    if (!saved.baseUrl && saved.url) {
      clean[id].baseUrl = new URL(saved.url + ':' + saved.port + '/').href;
      changed = true;
    }
  }
  if (changed) {
    const keys = ['shownStates', 'cookieSyncStatus', 'cookieSync'];
    const cached = await local.get(keys);
    const stale = keys.filter(key => cached[key] !== undefined);
    if (stale.length) await local.remove(stale);
    await local.set({ servers: clean, activeServer: activeServer ?? Object.keys(clean)[0] });
  }
  if (
    cookieSync &&
    !changed &&
    Object.values(cookieSync).some(v => !Number.isInteger(v?.accountId))
  ) {
    await local.remove('cookieSync');
  }
  const retired = ['access', 'popupApiKey', 'autostart', 'fastAdd'].filter(
    key => stored[key] !== undefined,
  );
  if (retired.length) await local.remove(retired);
}

async function loadServers() {
  await ensureMigrated();
  const { servers, activeServer } = await browserType.storage.local.get([
    'servers',
    'activeServer',
  ]);
  return { servers: servers || {}, activeServer };
}

async function getAccess(id) {
  const { servers, activeServer } = await loadServers();
  const key = id ?? activeServer;
  const access = Object.hasOwn(servers, key) && servers[key];
  if (!access) throw new Error('Save your connection details first');
  const baseUrl = normalizeBaseURL(access.baseUrl || `${access.url}:${access.port}/`);

  return { ...access, id: key, baseUrl };
}

// Changes to saved servers run one at a time, so each one reads the record it changes.
let serverChanges = Promise.resolve();

function serialized(change) {
  const run = serverChanges.then(change, change);
  serverChanges = run.catch(() => {});
  return run;
}

// A new generation always differs from the stored one, even within one clock tick.
function nextGeneration(previous) {
  return Math.max(Date.now(), (Number(previous) || 0) + 1);
}

async function saveServer(access) {
  const { servers, activeServer } = await loadServers();
  const { id, ...stored } = access;
  await browserType.storage.local.set({
    servers: { ...servers, [id]: stored },
    activeServer: activeServer ?? id,
  });
}

// What the popup, the settings page and the menus on YouTube call each server: its label or
// its address. Equal names get the address, then the scheme, then a number, so none repeat.
function serverNames(servers) {
  const ids = Object.keys(servers);
  const parts = ids.map(id => {
    const server = servers[id];
    const url = new URL(server.baseUrl || `${server.url}:${server.port}/`);
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
    const short = url.host + path;
    const full = `${url.protocol}//${short}`;
    const label = typeof server.label === 'string' ? server.label : '';
    return label ? [label, `${label} (${short})`, `${label} (${full})`] : [short, full, full];
  });
  let names = parts.map(choices => choices[0]);
  for (const level of [1, 2]) {
    const repeated = names.map(name => names.filter(other => other === name).length > 1);
    names = names.map((name, index) => (repeated[index] ? parts[index][level] : name));
  }
  const repeated = names.map(name => names.filter(other => other === name).length > 1);
  const seen = {};
  names = names.map((name, index) => {
    if (!repeated[index]) return name;
    seen[name] = (seen[name] || 0) + 1;
    return `${name} (${seen[name]})`;
  });
  // A chosen label can equal a generated name: every name is reserved, and later ones that
  // repeat an earlier one get a further number until none repeat.
  const used = new Set();
  return Object.fromEntries(
    ids.map((id, index) => {
      let name = names[index];
      for (let count = 2; used.has(name); count++) name = `${names[index]} (${count})`;
      used.add(name);
      return [id, name];
    }),
  );
}

// The popup and the settings page receive the display names with the saved servers.
async function serverState() {
  const state = await loadServers();
  return { ...state, names: serverNames(state.servers) };
}

// A label is plain text the person chooses; empty means the address is shown.
function serverLabel(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error('Invalid label');
  const label = value.trim();
  if (label.length > 40) throw new Error('Use at most 40 characters for the label');
  return label;
}

function sameHost(a, b) {
  const left = new URL(a),
    right = new URL(b);
  return left.protocol === right.protocol && left.hostname === right.hostname;
}

function accountInfo(account) {
  if (
    !Number.isInteger(account?.id) ||
    typeof account.name !== 'string' ||
    typeof account.can_manage_app !== 'boolean' ||
    typeof account.can_administer !== 'boolean'
  ) {
    throw new Error('Invalid account response');
  }
  return {
    id: account.id,
    name: account.name,
    can_manage_app: account.can_manage_app,
    can_administer: account.can_administer,
  };
}

async function currentAccount(access) {
  const account = accountInfo(await sendData('api/user/account/', undefined, 'GET', access));
  if (access.accountId !== undefined && account.id !== access.accountId) {
    throw new Error('Account changed; refresh the buttons');
  }
  return account;
}

// Only a validated account on a legacy server can select the first-party tab.
async function backgroundWrite(access, path, payload, method, url) {
  if (!Number.isInteger(access.accountId)) throw new Error('Sign in again');
  const raw = await sendData(
    mv3 ? 'api/user/account/' : 'api/user/account/?extension=firefox',
    undefined,
    'GET',
    access,
  );
  const account = accountInfo(raw);
  if (account.id !== access.accountId) throw new Error('Account changed; refresh the buttons');
  if (
    (['api/channel/', 'api/download/', 'api/appsettings/cookie/'].includes(path) ||
      path.startsWith('api/playlist/')) &&
    !account.can_manage_app
  ) {
    throw new Error('Administrator required');
  }
  // Playlist writes use the first-party CSRF flow. The Firefox proof protocol excludes them.
  if (mv3 || path.startsWith('api/playlist/')) return sessionWrite(access, path, payload, method);
  if (!Object.hasOwn(raw, 'firefox_writes')) return sessionWrite(access, path, payload, method);
  if (raw.firefox_writes !== 1) throw new Error('Unsupported Firefox write protocol');
  const grant = await requestJson(
    new URL('api/user/firefox-proof/', access.baseUrl),
    'POST',
    undefined,
    access,
    {
      'X-YTA-Account': String(account.id),
      'X-YTA-Operation': method + ' /' + path,
    },
  );
  if (typeof grant?.proof !== 'string' || !/^[a-f0-9]{64}$/.test(grant.proof)) {
    throw new Error('Invalid Firefox proof');
  }
  await checkTransfer(access, path, payload);
  await assertConnection(access);
  return requestJson(url, method, payload, access, { 'X-YTA-Proof': grant.proof });
}

async function checkTransfer(access, path, payload) {
  if (path === 'api/appsettings/cookie/') await requireCookiePermission();
  if (payload?.sync && !(await syncBinding(access))) {
    throw new Error('Automatic cookie sync is off');
  }
}

const writes = new Map();
async function sessionWrite(access, path, payload, method) {
  if (!Number.isInteger(access.accountId)) throw new Error('Sign in again');
  const url = new URL('favicon/favicon-16x16.png', access.baseUrl).href;
  const { id } = await browserType.tabs.create({ url, active: false });
  try {
    const deadline = Date.now() + 15000;
    while (true) {
      const tab = await browserType.tabs.get(id);
      if (!defaultTab(tab)) {
        throw new Error('Use the default Firefox container');
      }
      if (tab.status === 'complete' && tab.url === url) break;
      if (Date.now() >= deadline) throw new Error('Server request timed out');
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    await assertConnection(access);
    writes.set(id, { access, path, payload, method, url });
    const [injection] = mv3
      ? await browserType.scripting.executeScript({
          target: { tabId: id, frameIds: [0] },
          files: ['session.js'],
        })
      : await browserType.tabs.executeScript(id, { file: 'session.js', frameId: 0 });
    const result = mv3 ? injection?.result : injection;
    if (!result?.ok) throw new Error(result?.error || 'Session unavailable');
    return result.value;
  } finally {
    writes.delete(id);
    const tab = await browserType.tabs.get(id).catch(() => null);
    if (tab?.url === url) await browserType.tabs.remove(id).catch(() => {});
  }
}

// Safari can omit the website session from background requests. This isolated
// function runs in the signed-in tab and receives only a validated GET target.
async function readInServerTab(baseUrl, target) {
  const base = new URL(baseUrl);
  const url = new URL(target);
  if (
    window.top !== window ||
    location.origin !== base.origin ||
    !location.pathname.startsWith(base.pathname) ||
    url.origin !== base.origin ||
    !url.pathname.startsWith(base.pathname + 'api/')
  ) {
    return null;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url.href, {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const data =
      response.status === 403
        ? {
            missing:
              (await response.json().catch(() => null))?.detail ===
              'Authentication credentials were not provided.',
          }
        : response.ok && response.status !== 204
          ? await response.json()
          : null;
    return { status: response.status, data };
  } finally {
    clearTimeout(timeout);
  }
}

async function safariRead(url, access) {
  return tabRead(url, access.baseUrl, () => assertConnection(access));
}

// The fence runs after the tab lookup and before the read; saved connections recheck themselves.
async function tabRead(url, baseUrl, fence) {
  const base = new URL(baseUrl);
  const tabs = await browserType.tabs.query({ url: base.protocol + '//' + base.hostname + '/*' });
  const tab = tabs.find(item => {
    if (item.incognito !== false || item.discarded || !item.url) return false;
    const page = new URL(item.url);
    return page.origin === base.origin && page.pathname.startsWith(base.pathname);
  });
  if (!tab) return null;
  await fence();
  const [injection] = await browserType.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    func: readInServerTab,
    args: [baseUrl, url.href],
  });
  const result = injection?.result;
  if (!Number.isInteger(result?.status)) throw new Error('Server tab unavailable');
  return {
    status: result.status,
    ok: result.status >= 200 && result.status < 300,
    json: () => result.data,
  };
}

// Only a manual check in the extension UI can produce this fixed vocabulary.
// Never forward an exception, request, response or tab identifier to the log.
async function diagnoseSignIn(id) {
  const access = await getAccess(id);
  const base = new URL(access.baseUrl);
  const url = new URL('api/user/account/', base);
  if (
    !(await browserType.permissions.contains({
      origins: [base.protocol + '//' + base.hostname + '/*'],
    }))
  ) {
    return { background: 'no-permission', tab: 'no-permission' };
  }
  async function check(tab) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      await assertConnection(access);
      const response = tab
        ? await safariRead(url, access)
        : await fetch(url.href, {
            credentials: 'include',
            cache: 'no-store',
            redirect: 'error',
            signal: controller.signal,
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          });
      if (!response) return 'no-tab';
      if (response.status === 403) {
        const body = await Promise.resolve(response.json()).catch(() => null);
        return (
          tab
            ? body?.missing === true
            : body?.detail === 'Authentication credentials were not provided.'
        )
          ? 'missing-403'
          : 'denied-403';
      }
      if (!response.ok) return response.status === 401 ? 'denied-401' : 'http-error';
      try {
        accountInfo(await response.json());
        return 'ok';
      } catch {
        return 'invalid-account';
      }
    } catch {
      return 'unavailable';
    } finally {
      clearTimeout(timer);
    }
  }
  const [background, tab] = await Promise.all([check(false), check(true)]);
  await assertConnection(access);
  return { background, tab };
}

async function sendData(path, payload, method, access = undefined) {
  access = access || (await getAccess());
  const base = new URL(access.baseUrl);
  if (
    !(await browserType.permissions.contains({ origins: [`${base.protocol}//${base.hostname}/*`] }))
  ) {
    throw new Error('Save connection details to grant server access');
  }
  // Recheck after the permission await; cookie operations pass one immutable snapshot.
  await assertConnection(access);
  const url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
    throw new Error('Invalid API path');
  }
  if (method !== 'GET') return backgroundWrite(access, path, payload, method, url);
  return requestJson(url, method, payload, access);
}

async function requestJson(url, method, payload, access, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    let response;
    if (isSafari && method === 'GET') {
      try {
        response = await safariRead(url, access);
      } catch {
        throw new Error(
          'Cannot read the Mediatheka tab. Allow access in Safari, reload the server tab and check again.',
        );
      }
    }
    try {
      if (!response) {
        response = await fetch(url.href, {
          method,
          redirect: 'error',
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal,
          headers: {
            ...headers,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        });
      }
    } catch {
      throw new Error(
        controller.signal.aborted
          ? 'Server request timed out'
          : 'Could not connect to server (redirects are not allowed)',
      );
    }
    await assertConnection(access);
    if (!response.ok) {
      const detail =
        {
          400: 'Invalid input',
          401: 'Invalid or expired access',
          403: 'Action forbidden',
          404: 'Not found',
          409: 'Not accepted in the current server state',
          429: 'Too many pending requests; retry later',
        }[response.status] || 'Server failure';
      throw new Error(`Server returned HTTP ${response.status}: ${detail}`);
    }
    if (response.status === 204) return null;
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('The server answered with a sign-in page or invalid data.');
    }
    await assertConnection(access);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// Retire previously enabled automatic transfers without touching other settings.
browserType.storage.local.set({ continuousSync: { checked: false } });

// check if cookie is valid
async function getCookieState(id) {
  return sendData('api/appsettings/cookie/', undefined, 'GET', await getAccess(id));
}

// Expired or switched sessions cannot carry a previous administrator’s opt-in.
async function verifyConnection(id) {
  const access = await getAccess(id);
  let account;
  try {
    account = await currentAccount(access);
  } catch (error) {
    if (!/HTTP 40[13]/.test(error.message)) throw error;
  }
  const consent = (await syncBindings())[access.id];
  if (consent && (!account?.can_manage_app || consent.accountId !== account.id)) {
    await stopCookieSync(access.id, 'stopped: sign-in changed');
  }
  if (!account && isSafari) {
    throw new Error(
      'Sign in to Mediatheka, keep the server tab open and allow the extension on that website.',
    );
  }
  if (!account) throw new Error('Sign in to Mediatheka.');
  return account;
}

// Whether this account still has an open request for the channel; the server is the record, so
// the answer survives reloads and ends when an administrator decides.
async function requestPending(handle, access) {
  // A failure surfaces as Sign in or Unavailable rather than offering the request again.
  const list = await sendData('api/channel/request/', undefined, 'GET', access);
  const wanted = String(handle).toLowerCase();
  return (list?.data || []).some(
    item =>
      item?.status === 'pending' &&
      typeof item.url === 'string' &&
      item.url.toLowerCase().replace(/\/+$/, '').endsWith(`/${wanted}`),
  );
}

async function mutateChannel(url, intent, access) {
  if (intent === 'request') return sendData('api/channel/request/', { url }, 'POST', access);
  const channel = await getChannel(url, access.id);
  await assertConnection(access);
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(channel?.channel_id)) throw new Error('Channel not found');
  if (intent === 'follow' || intent === 'unfollow') {
    return sendData(
      `api/channel/${channel.channel_id}/follow/`,
      undefined,
      intent === 'follow' ? 'POST' : 'DELETE',
      access,
    );
  }
  return sendData(
    'api/channel/',
    { data: [{ channel_id: channel.channel_id, channel_subscribed: intent === 'adminSubscribe' }] },
    'POST',
    access,
  );
}

function binding(access, account) {
  return {
    id: access.id,
    generation: access.generation ?? null,
    mode: 'session',
    baseUrl: access.baseUrl,
    accountId: account.id,
  };
}

// A named server must be one of the saved servers; without a name the active one acts.
async function namedAccess(id) {
  if (id === undefined) return getAccess();
  const { servers } = await loadServers();
  if (typeof id !== 'string' || !Object.hasOwn(servers, id)) throw new Error('Unknown server');
  return getAccess(id);
}

async function boundAccess(expected, admin, id) {
  const access = await namedAccess(id);
  if (
    !expected ||
    expected.id !== access.id ||
    expected.generation !== (access.generation ?? null) ||
    expected.mode !== 'session' ||
    expected.baseUrl !== access.baseUrl
  ) {
    throw new Error('Account or connection changed; refresh the buttons');
  }
  const account = await currentAccount(access);
  if (JSON.stringify(expected) !== JSON.stringify(binding(access, account))) {
    throw new Error('Account or connection changed; refresh the buttons');
  }
  if (admin && !account.can_manage_app) throw new Error('Administrator required');
  await assertConnection(access);
  return { ...access, accountId: account.id };
}

async function getChannel(channelHandle, id) {
  if (typeof channelHandle !== 'string' || !channelHandle.trim()) {
    throw new Error('Invalid channel query');
  }
  const access = await namedAccess(id);
  const before = await currentAccount(access);
  const path = `api/channel/search/?q=${encodeURIComponent(channelHandle)}`;
  try {
    const channel = await sendData(path, undefined, 'GET', access);
    const account = await currentAccount({ ...access, accountId: before.id });
    return {
      ...channel,
      can_manage_app: account.can_manage_app,
      binding: binding(access, account),
    };
  } catch (error) {
    if (error.message.startsWith('Server returned HTTP 404')) return false;
    throw error;
  }
}

// One video on one server: whether the server holds it already, and what the account may do.
async function getVideo(videoId, id) {
  if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new Error('Invalid video ID');
  }
  const access = await namedAccess(id);
  const account = await currentAccount(access);
  let link = null;
  try {
    const video = await sendData(`api/video/${videoId}/`, undefined, 'GET', access);
    // The server answers with the video's document; anything else is not this video.
    if (video?.youtube_id !== videoId) throw new Error('Invalid video response');
    link = new URL(`video/${videoId}/`, access.baseUrl).href;
  } catch (error) {
    if (!error.message.startsWith('Server returned HTTP 404')) throw error;
  }
  // The queue is the administrator's to read; a video waiting there needs no second request.
  let queued = false;
  if (!link && account.can_manage_app) {
    try {
      const item = await sendData(`api/download/${videoId}/`, undefined, 'GET', access);
      queued = item?.youtube_id === videoId && item.status === 'pending';
    } catch (error) {
      if (!error.message.startsWith('Server returned HTTP 404')) throw error;
    }
  }
  await assertConnection(access);
  return {
    can_manage_app: account.can_manage_app,
    link,
    queued,
    binding: binding(access, account),
  };
}

function playlistId(value) {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(value) ||
    !([13, 18, 26, 34].includes(value.length) || value === 'LL' || value === 'WL')
  ) {
    throw new Error('Invalid playlist ID');
  }
  return value;
}

async function getPlaylist(id, server) {
  const access = await namedAccess(server);
  const account = await currentAccount(access);
  let subscribed = false;
  if (account.can_manage_app) {
    try {
      const data = await sendData('api/playlist/' + id + '/', undefined, 'GET', access);
      if (data?.playlist_id !== id || typeof data.playlist_subscribed !== 'boolean') {
        throw new Error('Invalid playlist response');
      }
      subscribed = data.playlist_subscribed;
    } catch (error) {
      if (!error.message.startsWith('Server returned HTTP 404')) throw error;
    }
  }
  await assertConnection(access);
  return {
    can_manage_app: account.can_manage_app,
    playlist_subscribed: subscribed,
    binding: binding(access, account),
  };
}

// Where "Add audiobook" leads on a server: its add dialog with the video or playlist looked up.
// Only an administrator adds books, and only while the server has audiobooks turned on.
async function getAudiobook(url, id) {
  if (
    typeof url !== 'string' ||
    !/^https:\/\/www\.youtube\.com\/(watch\?v=[A-Za-z0-9_-]{11}|playlist\?list=[A-Za-z0-9_-]{2,64})$/.test(
      url,
    )
  ) {
    throw new Error('Invalid audiobook link');
  }
  const access = await namedAccess(id);
  const account = await currentAccount(access);
  let enabled = false;
  if (account.can_manage_app) {
    const health = await sendData('api/health/features/', undefined, 'GET', access);
    enabled = health?.features?.audiobooks?.enabled === true;
  }
  await assertConnection(access);
  return {
    can_manage_app: account.can_manage_app,
    enabled,
    link: enabled
      ? new URL(`audiobooks/?add=${encodeURIComponent(url)}`, access.baseUrl).href
      : null,
    binding: binding(access, account),
  };
}

// Adds one video to the download queue; the server applies its own defaults.
async function download(videoId, access) {
  if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new Error('Invalid video ID');
  }
  return sendData(
    'api/download/',
    { data: [{ youtube_id: videoId, status: 'pending' }] },
    'POST',
    access,
  );
}

async function cookieStr(cookieLines, access, sync = false) {
  const path = 'api/appsettings/cookie/';
  let payload = {
    cookie: cookieLines.join('\n'),
    ...(sync ? { sync: true } : {}),
  };
  let response = await sendData(path, payload, 'PUT', access);

  return response;
}

function buildCookieLine(cookie) {
  if (
    !['.youtube.com', 'youtube.com', 'www.youtube.com'].includes(cookie.domain) ||
    !cookie.path?.startsWith('/') ||
    (cookie.expirationDate !== undefined &&
      (!Number.isFinite(cookie.expirationDate) || cookie.expirationDate < 0))
  ) {
    throw new Error('Invalid cookie data');
  }
  if (
    [cookie.domain, cookie.path, cookie.name, cookie.value].some(
      value =>
        typeof value !== 'string' ||
        /[\t\r\n]/.test(value) ||
        value.includes(String.fromCharCode(0)),
    )
  ) {
    throw new Error('Invalid cookie data');
  }
  // 2nd argument controls subdomains, and must match leading dot in domain
  let includeSubdomains = cookie.domain.startsWith('.') ? 'TRUE' : 'FALSE';

  return [
    (cookie.httpOnly ? '#HttpOnly_' : '') + cookie.domain,
    includeSubdomains,
    cookie.path,
    cookie.secure ? 'TRUE' : 'FALSE',
    Math.trunc(cookie.expirationDate) || 0,
    cookie.name,
    cookie.value,
  ].join('\t');
}

async function getCookieLines() {
  const acceptableDomains = ['.youtube.com', 'youtube.com', 'www.youtube.com'];
  let cookieLines = [
    '# Netscape HTTP Cookie File',
    '# https://curl.haxx.se/rfc/cookie_spec.html',
    '# This is a generated file! Do not edit.\n',
  ];
  const cookies = await browserType.cookies.getAll({
    domain: '.youtube.com',
    ...(!mv3 ? { storeId: 'firefox-default' } : {}),
  });
  for (const cookie of cookies) {
    if (
      acceptableDomains.includes(cookie.domain) &&
      (mv3 || !cookie.storeId || cookie.storeId === 'firefox-default') &&
      !cookie.partitionKey
    ) {
      cookieLines.push(buildCookieLine(cookie));
    }
  }
  return cookieLines;
}

async function assertConnection(expected) {
  if (!expected) {
    throw new Error('Connection changed; open the settings and save the server again.');
  }
  const current = await getAccess(expected.id);
  if (
    current.id !== (expected.id ?? current.id) ||
    current.baseUrl !== expected.baseUrl ||
    current.generation !== expected.generation
  ) {
    throw new Error('Connection changed; open the settings and save the server again.');
  }
}

async function requireCookiePermission() {
  if (
    !(await browserType.permissions.contains({
      permissions: ['cookies'],
      origins: ['https://*.youtube.com/*'],
    }))
  ) {
    throw new Error('Grant YouTube cookie access first');
  }
}

async function sendCookies(expected, sync = false) {
  await assertConnection(expected);
  if (!Number.isInteger(expected.accountId)) {
    throw new Error('Check the signed-in administrator first');
  }
  const access = Object.freeze({ ...expected, baseUrl: normalizeBaseURL(expected.baseUrl) });
  await requireCookiePermission();
  const account = await currentAccount(access);
  if (!account.can_manage_app) throw new Error('Administrator required');
  // Confirm the saved destination and admin authorization before reading cookies.
  await sendData('api/appsettings/cookie/', undefined, 'GET', access);
  await assertConnection(access);
  let cookieLines = await getCookieLines();
  await assertConnection(access);
  // A signed-out browser must never replace the server's working session.
  if (sync && !cookieLines.some(line => SESSION_COOKIE.test(line.split('\t')[5] || ''))) {
    throw new Error('Sign in to YouTube in this browser first');
  }
  // Opting out while a send is in flight must still prevent the transfer.
  if (sync && !(await syncBinding(access))) throw new Error('Automatic cookie sync is off');
  let response = cookieStr(cookieLines, access, sync);

  return response;
}

// Automatic cookie sync: an explicit opt-in bound to one approved connection.
// YouTube rotates the login session while the browser uses it; only the browser sees that.
const SYNC_DEBOUNCE_MS = 30 * 1000;
const SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;
const SESSION_COOKIE = /^(SID|__Secure-[13]PSID)$/;
// The short-lived SIDCC cookies change on most requests and are not a rotation.
const LOGIN_COOKIE = /^(SID|HSID|SSID|APISID|SAPISID|LOGIN_INFO|__Secure-[13]P(SID|APISID|SIDTS))$/;
const SYNC_DOMAINS = ['.youtube.com', 'youtube.com', 'www.youtube.com'];
let syncTimer;
let lastSyncAttempt = 0;

function bindingOf(access) {
  return {
    baseUrl: access.baseUrl,
    generation: access.generation ?? null,
    accountId: access.accountId,
  };
}

// Opt-ins by server id; each is valid only for the connection it was given for.
async function syncBindings() {
  await ensureMigrated();
  const { cookieSync } = await browserType.storage.local.get('cookieSync');
  return { ...(cookieSync || {}) };
}

async function syncBinding(access) {
  const saved = (await syncBindings())[access.id];
  return Boolean(saved) && JSON.stringify(saved) === JSON.stringify(bindingOf(access));
}

async function syncPermitted(access) {
  const base = new URL(access.baseUrl);
  return (
    Boolean(browserType.cookies?.onChanged) &&
    (await browserType.permissions.contains({
      permissions: ['cookies'],
      origins: ['https://*.youtube.com/*', `${base.protocol}//${base.hostname}/*`],
    }))
  );
}

async function setSyncStatus(id, ok, message) {
  const { cookieSyncStatus } = await browserType.storage.local.get('cookieSyncStatus');
  return browserType.storage.local.set({
    cookieSyncStatus: { ...(cookieSyncStatus || {}), [id]: { ok, message, time: Date.now() } },
  });
}

async function clearSyncStatus(id) {
  const { cookieSyncStatus } = await browserType.storage.local.get('cookieSyncStatus');
  if (!cookieSyncStatus || !Object.hasOwn(cookieSyncStatus, id)) return;
  const rest = { ...cookieSyncStatus };
  delete rest[id];
  if (Object.keys(rest).length) await browserType.storage.local.set({ cookieSyncStatus: rest });
  else await browserType.storage.local.remove('cookieSyncStatus');
}

function onCookieChanged(change) {
  const cookie = change?.cookie;
  if (
    change.removed ||
    !cookie ||
    !SYNC_DOMAINS.includes(cookie.domain) ||
    (cookie.storeId && cookie.storeId !== 'firefox-default') ||
    cookie.partitionKey ||
    !LOGIN_COOKIE.test(cookie.name)
  ) {
    return;
  }
  scheduleCookieSync(SYNC_DEBOUNCE_MS);
}

function scheduleCookieSync(delay) {
  if (syncTimer) return;
  const wait = Math.max(delay, lastSyncAttempt + SYNC_MIN_INTERVAL_MS - Date.now());
  syncTimer = setTimeout(() => {
    syncTimer = undefined;
    return runCookieSync();
  }, wait);
}

async function stopCookieSync(id, message) {
  const bindings = await syncBindings();
  const had = Boolean(bindings[id]);
  delete bindings[id];
  if (Object.keys(bindings).length) {
    await browserType.storage.local.set({ cookieSync: bindings });
  } else {
    clearTimeout(syncTimer);
    syncTimer = undefined;
    browserType.cookies?.onChanged?.removeListener(onCookieChanged);
    if (had) await browserType.storage.local.remove('cookieSync');
  }
  // Say why only when this ended an opt-in; turning it off by hand is silent.
  if (message && had) await setSyncStatus(id, false, message);
}

// Returns the server's connection while its opt-in still covers it, and ends the opt-in otherwise.
async function syncAccess(id) {
  const approved = (await syncBindings())[id];
  if (!approved) return undefined;
  let access;
  try {
    access = { ...(await getAccess(id)), accountId: approved.accountId };
  } catch {
    access = undefined;
  }
  if (!access || !Number.isInteger(access.accountId) || !(await syncBinding(access))) {
    await stopCookieSync(id, 'stopped: connection changed');
    return undefined;
  }
  if (!(await syncPermitted(access))) {
    await stopCookieSync(id, 'stopped: cookie or server permission was removed');
    return undefined;
  }
  return access;
}

async function syncAccessAll() {
  const ids = Object.keys(await syncBindings());
  const valid = [];
  for (const id of ids) {
    const access = await syncAccess(id);
    if (access) valid.push(access);
  }
  return valid;
}

// Failures that leave the opt-in in place; anything else ends it.
const SYNC_RETRY = /Could not connect|timed out|Server failure/;
const SYNC_KEEP = /HTTP 400|HTTP 429|Sign in to YouTube/;

async function runCookieSync() {
  // Count the attempt before any await so a rotation meanwhile respects the rate limit.
  lastSyncAttempt = Date.now();
  let retry = false;
  for (const access of await syncAccessAll()) {
    try {
      await sendCookies(access, true);
      await setSyncStatus(access.id, true, 'sent');
    } catch (error) {
      const message = String(error?.message ?? 'Automatic cookie sync failed');
      if (SYNC_RETRY.test(message)) {
        await setSyncStatus(access.id, false, message);
        retry = true;
      } else if (SYNC_KEEP.test(message)) {
        // The next cookie change tries again.
        await setSyncStatus(access.id, false, message);
      } else {
        // Consent covers one destination and one authorization; fail closed.
        await stopCookieSync(access.id, `stopped: ${message}`);
      }
    }
  }
  if (retry) scheduleCookieSync(SYNC_MIN_INTERVAL_MS);
}

async function startCookieSync() {
  if (mv3) return false;
  if (!(await syncAccessAll()).length) return false;
  if (!browserType.cookies.onChanged.hasListener(onCookieChanged)) {
    browserType.cookies.onChanged.addListener(onCookieChanged);
  }
  return true;
}

async function enableCookieSync(expected) {
  if (mv3) throw new Error('Automatic sync requires a persistent background page');
  // The first transfer is an ordinary explicit import, with full validation.
  const response = await sendCookies(expected);
  await assertConnection(expected);
  const access = { ...(await getAccess(expected.id)), accountId: expected.accountId };
  await browserType.storage.local.set({
    cookieSync: { ...(await syncBindings()), [access.id]: bindingOf(access) },
  });
  lastSyncAttempt = Date.now();
  if (!(await syncAccess(access.id)) || !(await startCookieSync())) {
    await stopCookieSync(access.id);
    throw new Error('Automatic cookie sync could not start; grant YouTube cookie access first');
  }
  await setSyncStatus(access.id, true, 'sent');
  return response;
}

async function cookieSyncState(id) {
  const enabled = Boolean(await syncAccess(id));
  const { cookieSyncStatus } = await browserType.storage.local.get('cookieSyncStatus');
  return { enabled, status: cookieSyncStatus?.[id] || null };
}

// Removing a permission ends the affected opt-ins at once, not at the next send.
browserType.permissions?.onRemoved?.addListener(() => syncAccessAll());

// After a browser start the listener is gone and the cookies may have rotated since.
const syncStarted = startCookieSync().then(
  enabled => enabled && scheduleCookieSync(SYNC_DEBOUNCE_MS),
);

// What each button last showed, so it can appear at once on the next visit and be checked
// against the server afterwards. Stored with the extension's other data.
// Per server and kind there is one default (what a channel or video the server does not have
// shows), and entries only for those that differ. So the stored list names what the server
// holds for this account, not every page the person looked at.
const DEFAULT_LABELS = ['Subscribe', 'Request channel', 'Archive'];
// One load for every caller, so answers arriving together all land in the same record.
let shownLoad;

function loadShown() {
  if (!shownLoad) {
    shownLoad = browserType.storage.local.get('shownStates').then(({ shownStates }) => ({
      defaults: shownStates?.defaults || {},
      items: new Map(shownStates?.items || []),
    }));
  }
  return shownLoad;
}

function saveShown(shown) {
  return browserType.storage.local.set({
    shownStates: { defaults: shown.defaults, items: Array.from(shown.items) },
  });
}

function shownKey(server, { kind, target }) {
  if (
    !['follow', 'subscribe', 'video', 'audiobook'].includes(kind) ||
    typeof target !== 'string' ||
    target.length > 100
  ) {
    throw new Error('Invalid button');
  }
  return JSON.stringify([server, kind, target]);
}

async function shownState(request) {
  const { servers, activeServer } = await loadServers();
  const { defaults, items } = await loadShown();
  const state =
    items.get(shownKey(activeServer, request)) ?? defaults[`${activeServer} ${request.kind}`];
  const count = Object.keys(servers).length;
  // A count made for another number of servers is out of date.
  if (!state || (state.servers !== undefined && state.servers !== count)) return null;
  // Older versions cached the video action, sometimes with a server count.
  const label =
    request.kind === 'video' ? state.label.replace(/^Download(?= |$)/, 'Archive') : state.label;
  return { ...state, label, several: count > 1 };
}

async function rememberShown(request) {
  const { label, hidden, servers: counted } = request.value || {};
  const { servers } = await loadServers();
  if (!Object.hasOwn(servers, request.server) || typeof label !== 'string' || label.length > 40) {
    throw new Error('Invalid button state');
  }
  // A count ("Follow 1/3") is kept only with the number of servers it was made for.
  const count = / \d+\/\d+$/.test(label) ? Object.keys(servers).length : undefined;
  if (counted !== count) throw new Error('Invalid button state');
  const key = shownKey(request.server, request);
  const { defaults, items } = await loadShown();
  const state = {
    label,
    hidden: Boolean(hidden),
    ...(count ? { servers: count } : {}),
    ...(request.scope ? { scope: request.scope } : {}),
  };
  const before = JSON.stringify([defaults, Array.from(items)]);
  // With several servers the usual state is "on none of them", e.g. "Follow 0/3".
  if (state.hidden || DEFAULT_LABELS.includes(label) || / 0\/\d+$/.test(label)) {
    defaults[`${request.server} ${request.kind}`] = state;
    items.delete(key);
  } else {
    // Re-inserting moves the entry to the end; the oldest one leaves first.
    items.delete(key);
    items.set(key, state);
    if (items.size > 500) items.delete(items.keys().next().value);
  }
  if (JSON.stringify([defaults, Array.from(items)]) !== before) {
    await saveShown({ defaults, items });
  }
}

// A removed server takes its remembered button states with it. Counts across servers end with
// any save or removal, since the set of servers they were made for may have changed.
async function forgetShown(server) {
  const { defaults, items } = await loadShown();
  for (const [key, state] of Object.entries(defaults)) {
    const counted = state.servers !== undefined;
    if (counted || (server && key.startsWith(`${server} `))) delete defaults[key];
  }
  for (const [key, state] of items) {
    if (state.servers !== undefined || JSON.parse(key)[0] === server) items.delete(key);
  }
  await saveShown({ defaults, items });
}

async function activeId() {
  const { activeServer } = await loadServers();
  return activeServer;
}

// The website bridge (page.js). It runs only in the top frame of default-profile tabs on hosts
// of saved servers that the browser lets the extension access, never on YouTube.
function savedBase(server) {
  try {
    return normalizeBaseURL(server.baseUrl || `${server.url}:${server.port}/`);
  } catch {
    return null;
  }
}

async function bridgeHost(href) {
  const page = new URL(href);
  if (!['http:', 'https:'].includes(page.protocol) || /(^|\.)youtube\.com$/.test(page.hostname)) {
    return false;
  }
  const { servers } = await loadServers();
  const known = Object.values(servers).some(server => {
    const base = savedBase(server);
    return Boolean(base) && sameHost(base, href);
  });
  if (!known) return false;
  return browserType.permissions.contains({ origins: [`${page.protocol}//${page.hostname}/*`] });
}

async function injectBridge(tab) {
  try {
    if (!Number.isInteger(tab?.id) || !tab.url || tab.discarded || !defaultTab(tab)) return false;
    if (!(await bridgeHost(tab.url))) return false;
    if (mv3) {
      await browserType.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        files: ['page.js'],
      });
    } else {
      await browserType.tabs.executeScript(tab.id, { file: 'page.js', frameId: 0 });
    }
    return true;
  } catch {
    // A closed, navigating or restricted tab keeps the manual flow.
    return false;
  }
}

async function injectAll() {
  try {
    for (const tab of await browserType.tabs.query({})) await injectBridge(tab);
  } catch {
    // Without tab access the popup still offers the connection.
  }
}

// The base comes from the sender's own top-level URL; the page only names its path.
async function pageBase(request, sender) {
  if (
    sender.id !== browserType.runtime.id ||
    sender.frameId !== 0 ||
    !sender.tab ||
    !defaultTab(sender.tab) ||
    typeof sender.url !== 'string' ||
    typeof request.path !== 'string' ||
    request.path.length > 1000
  ) {
    throw new Error('Request not allowed');
  }
  const page = new URL(sender.url);
  const base = new URL(normalizeBaseURL(new URL(request.path, page).href));
  if (
    base.origin !== page.origin ||
    !page.pathname.startsWith(base.pathname) ||
    !(await bridgeHost(page.href))
  ) {
    throw new Error('Request not allowed');
  }
  return base.href;
}

// The page learns only whether this server is the active one with a verified session.
async function pageStatus(base) {
  const { servers, activeServer } = await loadServers();
  if (!Object.hasOwn(servers, activeServer) || savedBase(servers[activeServer]) !== base) {
    return 'available';
  }
  try {
    await verifyConnection(activeServer);
    return 'connected';
  } catch {
    return 'available';
  }
}

// An unsaved candidate gets one read of its account endpoint with the browser's own session
// (or, in Safari, its signed-in tab) before anything is stored. No proof, no write.
async function probeAccount(base) {
  const page = new URL(base);
  if (
    !(await browserType.permissions.contains({ origins: [`${page.protocol}//${page.hostname}/*`] }))
  ) {
    throw new Error('Server access was not granted');
  }
  const url = new URL('api/user/account/', base);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  // The timer stays armed through body consumption so a stalled body cannot hang the connection.
  let data;
  try {
    let response;
    try {
      if (isSafari) response = await tabRead(url, base, async () => {});
      if (!response) {
        response = await fetch(url.href, {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
      }
    } catch {
      throw new Error('Could not connect to server');
    }
    if (!response.ok) throw new Error('Sign in to Mediatheka.');
    try {
      data = await response.json();
    } catch {
      throw new Error('The server answered with a sign-in page or invalid data.');
    }
  } finally {
    clearTimeout(timer);
  }
  return accountInfo(data);
}

// Callers obtain explicit confirmation of this exact base first. A saved server with the same
// address becomes active unchanged; otherwise a new one is saved. Either is verified before the
// switch, so a failed connection leaves the previous server active.
async function connectServer(base) {
  const find = servers => Object.keys(servers).find(key => savedBase(servers[key]) === base);
  const before = await loadServers();
  const known = find(before.servers);
  const checked = known && (await getAccess(known));
  if (known) await verifyConnection(known);
  else await probeAccount(base);
  return serialized(async () => {
    const { servers, activeServer } = await loadServers();
    let id = find(servers);
    // A selection made while verification ran wins over this older request.
    if (
      activeServer !== before.activeServer ||
      (known && (id !== known || servers[id].generation !== checked.generation))
    ) {
      throw new Error('Connection changed; try again.');
    }
    if (!id) {
      id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      await saveServer({ id, baseUrl: base, generation: nextGeneration() });
      await forgetShown();
    }
    await browserType.storage.local.set({ activeServer: id });
    return id;
  });
}

function handlePage(request, sender, sendResponse) {
  (async () => {
    const base = await pageBase(request, sender);
    if (request.type === 'pageCheck') return pageStatus(base);
    await connectServer(base);
    return 'connected';
  })().then(
    value => sendResponse({ success: true, value }),
    () => sendResponse({ success: false }),
  );
  return true;
}

browserType.tabs?.onUpdated?.addListener?.((tabId, change, tab) => {
  if (change.status === 'complete') injectBridge(tab);
});
browserType.runtime.onStartup?.addListener?.(injectAll);
browserType.runtime.onInstalled?.addListener?.(injectAll);
browserType.permissions?.onAdded?.addListener?.(injectAll);

/*
process and return message if needed
the following messages are supported:
type Message =
  | { type: 'verify' }
  | { type: 'cookieState' }
  | { type: 'sendCookie' }
  | { type: 'cookieSyncState' }
  | { type: 'setCookieSync', enabled: boolean, access?: object, id?: string }
  | { type: 'servers' | 'saveServer' | 'setActive' | 'removeServer' | 'connectServer' | 'retryBridge' } (popup only)
  | { type: 'pageCheck' | 'pageConnect', path: string } (page.js in a server tab; answers a status)
  | { type: 'request' | 'follow' | 'unfollow' | 'adminSubscribe' | 'adminUnsubscribe', url: string, binding: object, server?: string }
  | { type: 'getChannel', channelHandle: string, server?: string }
  | { type: 'serverNames' } (signed-in servers and their account scope)
  | { type: 'getVideo', videoId: string, server?: string }
  | { type: 'download', url: string (video ID), binding: object, server?: string }
  Channel actions and getChannel take an optional saved server id; without it the active server acts.
*/
function handleMessage(request, sender, sendResponse) {
  if (!request || typeof request.type !== 'string') {
    sendResponse({ success: false, value: 'Invalid request' });
    return false;
  }
  if (request.type === 'sessionFence' || request.type === 'sessionWrite') {
    (async () => {
      const job = writes.get(sender.tab?.id);
      if (
        !job ||
        sender.id !== browserType.runtime.id ||
        sender.frameId !== 0 ||
        sender.url !== job.url ||
        !defaultTab(sender.tab)
      ) {
        throw new Error('Session changed');
      }
      const { access, path, payload, method } = job;
      await assertConnection(access);
      await checkTransfer(access, path, payload);
      if (request.type === 'sessionWrite' && !job.started) {
        job.started = true;
        return [access.baseUrl, path, payload, method, access.accountId, access.generation];
      }
      if (
        request.type !== 'sessionFence' ||
        !job.started ||
        request.accountId !== access.accountId ||
        request.generation !== access.generation
      ) {
        throw new Error('Session changed');
      }
      writes.delete(sender.tab.id);
      return true;
    })().then(
      value => sendResponse({ success: true, value }),
      () => sendResponse({ success: false }),
    );
    return true;
  }
  if (request.type === 'pageCheck' || request.type === 'pageConnect') {
    return handlePage(request, sender, sendResponse);
  }
  if (
    sender.tab &&
    (sender.tab.incognito ||
      (!mv3 && sender.tab.cookieStoreId && sender.tab.cookieStoreId !== 'firefox-default'))
  ) {
    sendResponse({ success: false, value: 'Use the default Firefox container' });
    return false;
  }
  const popup =
    sender.id === browserType.runtime.id &&
    ['popup.html', 'settings.html'].some(page => sender.url === browserType.runtime.getURL(page));
  const content =
    sender.id === browserType.runtime.id &&
    (sender.frameId === undefined || sender.frameId === 0) &&
    /^https:\/\/(?:www|m)\.youtube\.com\//.test(sender.url || '');
  const contentTypes = [
    'request',
    'follow',
    'unfollow',
    'adminSubscribe',
    'adminUnsubscribe',
    'getChannel',
    'serverNames',
    'getVideo',
    'download',
    'getPlaylist',
    'subscribePlaylist',
    'unsubscribePlaylist',
    'getAudiobook',
    'shownState',
    'rememberState',
    'openSettings',
  ];
  if (!popup && !(content && contentTypes.includes(request.type))) {
    sendResponse({ success: false, value: 'Request not allowed' });
    return false;
  }

  // this function must return the value `true` in chrome to signal the response will be async;
  // it cannot return a promise
  // so in order to use async/await, we need a wrapper
  (async () => {
    switch (request.type) {
      case 'openSettings': {
        await browserType.runtime.openOptionsPage();
        return null;
      }
      case 'shownState': {
        return shownState(request);
      }
      case 'rememberState': {
        // In line with server changes, so a removed server gets no state back afterwards.
        await serialized(() => rememberShown(request));
        return null;
      }
      case 'servers': {
        return serverState();
      }
      case 'saveServer': {
        const { id, baseUrl } = request.server || {};
        const label = serverLabel(request.server?.label);
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) {
          throw new Error('Invalid server');
        }
        if ('apiKey' in request.server || 'mode' in request.server) {
          throw new Error('Browser sessions only');
        }
        const normalized = normalizeBaseURL(baseUrl);
        const base = new URL(normalized);
        if (
          !(await browserType.permissions.contains({
            origins: [`${base.protocol}//${base.hostname}/*`],
          }))
        ) {
          throw new Error('Server access was not granted');
        }
        await serialized(async () => {
          const exists = Object.hasOwn((await loadServers()).servers, id);
          // An edit names the generation it was made from; a newer one means another settings
          // page changed the server meanwhile, and saving the older form would undo that.
          const loaded = exists
            ? ((await loadServers()).servers[id].generation ?? null)
            : undefined;
          // An edit of a server removed elsewhere must not recreate it.
          if (
            (exists && request.server.generation !== loaded) ||
            (!exists && request.server.generation !== undefined)
          ) {
            throw new Error('This server was changed elsewhere. Reload the settings.');
          }
          const saved = exists ? await getAccess(id).catch(() => null) : null;
          const sameDetails = saved && saved.baseUrl === normalized;
          if (sameDetails) {
            // Only the label changed: it goes onto the current record; sign-in, session binding
            // and cookie sync stay.
            const record = { ...(await loadServers()).servers[id] };
            delete record.label;
            await saveServer({ ...record, ...(label ? { label } : {}), id });
          } else {
            // A new generation ends session bindings and cookie sync given for the old details.
            await saveServer({
              id,
              baseUrl: normalized,
              ...(label ? { label } : {}),
              generation: nextGeneration(loaded),
            });
          }
          await browserType.storage.local.set({ activeServer: id });
          await forgetShown();
        });
        await syncAccess(id);
        injectAll();
        return serverState();
      }
      case 'connectServer': {
        // The popup asked for this host on the person's click on the named address.
        const base = normalizeBaseURL(request.baseUrl);
        const url = new URL(base);
        if (
          /(^|\.)youtube\.com$/.test(url.hostname) ||
          !(await browserType.permissions.contains({
            origins: [`${url.protocol}//${url.hostname}/*`],
          }))
        ) {
          throw new Error('Server access was not granted');
        }
        await connectServer(base);
        injectAll();
        return serverState();
      }
      case 'retryBridge': {
        // The popup's tab on a saved, granted server; the bridge then checks its status again.
        if (!Number.isInteger(request.tabId)) throw new Error('Invalid tab');
        const tab = await browserType.tabs.get(request.tabId);
        if (!(await injectBridge(tab))) throw new Error('Reload this tab and try again');
        return true;
      }
      case 'setActive': {
        await serialized(async () => {
          const { servers } = await loadServers();
          if (!servers[request.id]) throw new Error('Unknown server');
          await browserType.storage.local.set({ activeServer: request.id });
        });
        return serverState();
      }
      case 'removeServer': {
        const { removed, rest } = await serialized(async () => {
          const { servers, activeServer } = await loadServers();
          const removed = servers[request.id];
          if (!removed) throw new Error('Unknown server');
          await stopCookieSync(request.id);
          await clearSyncStatus(request.id);
          await forgetShown(request.id);
          const rest = { ...servers };
          delete rest[request.id];
          const next = activeServer === request.id ? Object.keys(rest)[0] : activeServer;
          await browserType.storage.local.set({ servers: rest });
          if (next) await browserType.storage.local.set({ activeServer: next });
          else await browserType.storage.local.remove('activeServer');
          return { removed, rest };
        });
        // Drop the host permission once no remaining server uses that host.
        const removedUrl = normalizeBaseURL(removed.baseUrl || `${removed.url}:${removed.port}/`);
        const shared = Object.values(rest).some(server => {
          try {
            return sameHost(server.baseUrl || `${server.url}:${server.port}/`, removedUrl);
          } catch {
            return false;
          }
        });
        if (!shared) {
          const base = new URL(removedUrl);
          await browserType.permissions
            .remove({ origins: [`${base.protocol}//${base.hostname}/*`] })
            .catch(() => false);
        }
        return serverState();
      }
      case 'requests': {
        return sendData('api/channel/request/', undefined, 'GET', await getAccess(request.id));
      }
      case 'logout': {
        await assertConnection(request.access);
        await sendData('api/user/logout/', undefined, 'POST', request.access);
        await stopCookieSync(request.access.id);
        return true;
      }
      case 'serverNames': {
        const { servers, activeServer } = await loadServers();
        const names = serverNames(servers);
        const list = await Promise.all(
          Object.keys(servers).map(async id => {
            try {
              const account = await verifyConnection(id);
              return {
                id,
                name: names[id],
                active: id === activeServer,
                accountId: account.id,
                admin: account.can_manage_app,
              };
            } catch {
              return null;
            }
          }),
        );
        return list.filter(Boolean);
      }
      case 'diagnose': {
        if (!isSafari || !popup) throw new Error('Request not allowed');
        return diagnoseSignIn(request.id);
      }
      case 'verify': {
        return await verifyConnection(request.id);
      }
      case 'cookieState': {
        return await getCookieState(request.id);
      }
      case 'sendCookie': {
        return await sendCookies(request.access);
      }
      case 'cookieSyncState': {
        return await cookieSyncState(request.id ?? (await activeId()));
      }
      case 'setCookieSync': {
        if (request.enabled) return await enableCookieSync(request.access);
        const id = request.id ?? request.access?.id ?? (await activeId());
        await stopCookieSync(id);
        await clearSyncStatus(id);
        return true;
      }
      case 'request':
      case 'follow':
      case 'unfollow':
      case 'adminSubscribe':
      case 'adminUnsubscribe': {
        const access = await boundAccess(
          request.binding,
          request.type.startsWith('admin'),
          request.server,
        );
        if (request.type === 'adminSubscribe') {
          return sendData(
            'api/channel/',
            { data: [{ channel_id: request.url, channel_subscribed: true }] },
            'POST',
            access,
          );
        }
        return mutateChannel(request.url, request.type, access);
      }
      case 'getVideo': {
        return getVideo(request.videoId, request.server);
      }
      case 'getPlaylist':
        return getPlaylist(playlistId(request.url), request.server);
      case 'subscribePlaylist':
      case 'unsubscribePlaylist': {
        const id = playlistId(request.url);
        const access = await boundAccess(request.binding, true, request.server);
        if (request.type === 'unsubscribePlaylist') {
          return sendData(
            'api/playlist/' + id + '/',
            { playlist_subscribed: false },
            'POST',
            access,
          );
        }
        const result = await sendData(
          'api/playlist/',
          { data: [{ playlist_id: id, playlist_subscribed: true }] },
          'POST',
          access,
        );
        if (result?.status !== 'PENDING' || !result.task_id) {
          throw new Error('Invalid playlist task');
        }
        return result;
      }
      case 'getAudiobook': {
        return getAudiobook(request.url, request.server);
      }
      case 'download': {
        return download(request.url, await boundAccess(request.binding, true, request.server));
      }
      case 'getChannel': {
        const channel = await getChannel(request.channelHandle, request.server);
        if (channel) return channel;
        const access = await namedAccess(request.server);
        const account = await currentAccount(access);
        return {
          channel_missing: true,
          request_pending:
            !account.can_manage_app && (await requestPending(request.channelHandle, access)),
          ...account,
          binding: binding(access, account),
        };
      }
      default: {
        let err = new Error('Unknown message type');

        throw err;
      }
    }
  })()
    .then(value => sendResponse({ success: true, value }))
    .catch(e => {
      let message = e?.message ?? e;
      if (message === 'Failed to fetch') {
        // chrome's error message for failed `fetch` is not very user-friendly
        message = 'Could not connect to server';
      }
      sendResponse({ success: false, value: message });
    });
  return true;
}

browserType.runtime.onMessage.addListener(handleMessage);
