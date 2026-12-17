'use strict';
// The real popup wired to the real background: save races, permissions, several servers, legacy migration.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function element(tag = 'div') {
 return {
  tag, value: '', textContent: '', hidden: false, open: false, checked: false, children: [], handlers: {},
  addEventListener(type, handler) { this.handlers[type] = handler; },
  setAttribute(name, value) { this[name] = value; },
  removeAttribute(name) { delete this[name]; },
  replaceChildren(...children) { this.children = children; },
  append(child) { this.children.push(child); },
  focus() { this.focused = true; },
  fire(type) { return this.handlers[type]?.({}); },
 };
}

function popupWorld(state, page = 'settings', safari = false) {
 const root=safari?'safari-web-extension://test/':'moz-extension://test/';
 const elements = new Map();
 let ready;
 const document = {
  addEventListener(type, handler) { if (type === 'DOMContentLoaded') ready = handler; },
  getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
  createElement: tag => element(tag),
 };
 const world = { state, granted: new Set(), pending: [], sent: [], tabs: [], cookie: { cookie_enabled: true, status: true, validated_str: '2026-12-02 12:00' } };
 const listeners = [];
 const changed = names => { const changes = Object.fromEntries(names.map(key => [key, { newValue: state[key] }])); for (const fn of listeners) fn(changes, 'local'); };
 const storage = { onChanged: { addListener(fn) { listeners.push(fn); } }, local: {
  get: async keys => Object.fromEntries([].concat(keys).map(key => [key, state[key]])),
  set: async value => { Object.assign(state, value); changed(Object.keys(value)); },
  remove: async keys => {
   const names = [].concat(keys);
   if (safari && names.some(key => !Object.hasOwn(state, key))) throw new Error('Failed to delete keys');
   for (const key of names) delete state[key];
   changed(names);
  },
 } };
 const originOf = request => [...(request.origins || []), ...(request.permissions || [])];
 const backgroundApi = {
  storage,
  permissions: {
   contains: async request => originOf(request).every(item => world.granted.has(item)),
   remove: async request => { for (const item of originOf(request)) world.granted.delete(item); return true; },
   onRemoved: { addListener() {} },
   onAdded: { addListener(fn) { world.onAdded = fn; } },
  },
  tabs: { onUpdated: { addListener(fn) { world.onUpdated = fn; } } },
  runtime: { id: 'test', getManifest:()=>({manifest_version:safari?3:2}), getURL: path => root+path, onMessage: { addListener() {} },
   onStartup: { addListener(fn) { world.onStartup = fn; } }, onInstalled: { addListener() {} } },
  cookies: { getAll: async () => [], onChanged: { addListener() {}, removeListener() {}, hasListener: () => false } },
 };
 const background = vm.createContext({ chrome: backgroundApi, browser: backgroundApi, URL, URLSearchParams, AbortController, crypto: globalThis.crypto, TextEncoder,
  console: { log() {} }, setTimeout, clearTimeout,
  fetch: async url => ({ ok: true, status: 200, json: async () => (
   url.endsWith('api/ping/') ? { response: 'pong' }
    : url.split('?')[0].endsWith('api/user/account/') ? { id: 1, name: 'alex', can_manage_app: !url.includes('test.example.com'), can_administer: !url.includes('test.example.com') }
     : world.cookie) }) });
 vm.runInContext(fs.readFileSync('extension/background.js', 'utf8'), background);
 require('./session-tabs.cjs')(background);
 const popupApi = {
  storage,
  permissions: {
   request: async request => new Promise(resolve => world.pending.push(granted => { if (granted) for (const item of originOf(request)) world.granted.add(item); resolve(granted); })),
   contains: async request => originOf(request).every(item => world.granted.has(item)),
  },
  // The active tab as activeTab exposes it after the toolbar click: one top-level document.
  scripting: { executeScript: async ({ target, func }) => {
   assert.deepEqual([...target.frameIds], [0]);
   return [{ result: vm.runInNewContext('(' + func + ')()', activeDocument()) }];
  } },
  runtime: {
   getManifest: () => safari ? require('../extension/manifest-chrome.json') : require('../extension/manifest-firefox.json'),
   getURL: path=>root+path,
   sendNativeMessage: async (id,payload)=>{world.localReport=payload;return {logged:true};},
   openOptionsPage: () => { world.settingsOpened = true; },
   sendMessage: message => { world.sent.push(message); return new Promise(resolve => background.handleMessage(message, { id: 'test', url: root+page+".html" }, resolve)); },
  },
  tabs: { query: async () => world.tabs.slice(-1), create: async request => { world.opened = request.url; },
   executeScript: async (tabId, { code, frameId }) => { assert.equal(frameId, 0); return [vm.runInNewContext(code, activeDocument())]; } },
 };
 function activeDocument() {
  if (world.pageMeta === undefined) throw new Error('Cannot access this page');
  const window = {}; window.top = window;
  return { window, mediathekaPageBridge: world.bridgeLoaded ? () => {} : undefined, document: { querySelector: selector => {
   assert.equal(selector, 'meta[name="mediatheka-extension"]');
   return world.pageMeta === null ? null : { getAttribute: name => ({ content: world.pageMeta, 'data-status': world.pageStatus ?? null })[name] ?? null };
  } } };
 }
 const popup = vm.createContext({ document, chrome: popupApi, browser: popupApi, URL });
 vm.runInContext(fs.readFileSync(`extension/${page}.js`, 'utf8'), popup);
 world.background = background;
 world.$ = id => document.getElementById(id);
 world.ready = () => ready();
 world.grant = async granted => { while (!world.pending.length) await settle(); world.pending.shift()(granted); };
 return world;
}

const settle = () => new Promise(resolve => setImmediate(resolve));
async function idle() { for (let i = 0; i < 30; i++) await settle(); }
const options = select => select.children.map(option => [option.value, option.textContent]);

// The real page.js in a signed-in server tab, wired to the real background through the sender
// the browser would report for its top frame.
function bridgePage(world, url, content, { tab = {}, frameId = 0, id = 'test', mount = true } = {}) {
 const page = { confirms: [], answer: true, active: true, sent: [] };
 let observer;
 const makeMeta = () => ({ attrs: { content }, handlers: {}, isConnected: true,
  getAttribute(name) { return this.attrs[name] ?? null; },
  setAttribute(name, value) { this.attrs[name] = String(value); },
  addEventListener(type, handler) { this.handlers[type] = handler; },
 });
 page.mount = () => { if (page.meta) page.meta.isConnected = false; page.meta = makeMeta(); observer?.(); return page.meta; };
 page.status = (meta = page.meta) => meta.attrs['data-status'];
 page.fire = type => page.meta.handlers['mediatheka:' + type]();
 const sender = { id, frameId, url, tab: { id: 7, url, incognito: false, cookieStoreId: 'firefox-default', ...tab } };
 const window = { confirm: message => { page.confirms.push(message); return page.answer; } };
 window.top = window;
 const api = { storage: { onChanged: world.background.browser.storage.onChanged },
  runtime: { sendMessage: message => { page.sent.push(message); return new Promise(resolve => world.background.handleMessage(message, sender, resolve)); } } };
 if (mount) page.mount();
 // One isolated world per page; a repeated injection runs the script in it again.
 const isolated = vm.createContext({ window, browser: api, location: new URL(url), URL,
  navigator: { userActivation: { get isActive() { return page.active; } } },
  document: { documentElement: {}, querySelector: () => (page.meta?.isConnected ? page.meta : null) },
  MutationObserver: class { constructor(fn) { observer = fn; } observe() {} } });
 page.inject = () => vm.runInContext(fs.readFileSync('extension/page.js', 'utf8'), isolated);
 page.inject();
 return page;
}

(async () => {
 // A failed cleanup must not keep the saved connection inaccessible until a worker restart.
 {
  const state = { access: { baseUrl: 'https://example.com/', apiKey: 'old' } };
  const out = popupWorld(state, 'popup', true);
  const local = out.background.browser.storage.local;
  const remove = local.remove;
  local.remove = async keys => {
   local.remove = remove;
   throw new Error('Storage busy');
  };
  await assert.rejects(out.background.loadServers(), /Storage busy/);
  const saved = await out.background.loadServers();
  assert.equal(saved.servers[saved.activeServer].baseUrl, 'https://example.com/');
  assert.equal(saved.servers[saved.activeServer].apiKey, undefined);
  assert.equal(state.access, undefined);
 }
 // A first start offers a new server and opens the connection details.
 let world = popupWorld({});
 await world.ready(); await idle();
 assert.deepEqual(options(world.$('server')), [['', 'New server']]);
 assert.equal(world.$('cookies').hidden, true);

 // Invalid addresses never ask for a permission.
 for (const invalid of ['https://*/', 'https://*.example.com/', 'https://[::1]:8443/']) {
  world.$('full-url').value = invalid;
  await world.$('save-login').fire('click');
  assert.equal(world.pending.length, 0);
 }

 // A second save while the first waits for its permission cannot replace it.
 world.$('full-url').value = 'https://approved.example.com:8443/prefix';
 const first = world.$('save-login').fire('click');
 world.$('full-url').value = 'https://different.example.com';
 await world.$('save-login').fire('click');
 await world.grant(true); await first; await idle();
 const [productionId] = Object.keys(world.state.servers);
 assert.equal(world.state.servers[productionId].baseUrl, 'https://approved.example.com:8443/prefix/');
 assert.equal(world.state.servers[productionId].apiKey, undefined);
 assert.equal(world.state.activeServer, productionId);
 assert.deepEqual(options(world.$('server')), [[productionId, 'approved.example.com:8443/prefix']]);
 assert.equal(world.$('cookies').hidden, false);
 assert.equal(world.$('session-actions').hidden, false);
 assert.equal(world.$('account-status').textContent, 'alex');
 assert.equal(world.$('account-role').textContent, 'Administrator');
 assert.equal(world.$('cookie-destination').textContent, 'approved.example.com:8443/prefix');

 // Sending cookies names the displayed server explicitly.
 const send = world.$('sendCookies').fire('click');
 await world.grant(true); await send; await idle();
 const cookie = world.sent.find(message => message.type === 'sendCookie');
 assert.equal(cookie.access.id, productionId);
 assert.equal(cookie.access.baseUrl, 'https://approved.example.com:8443/prefix/');
 assert.equal(cookie.access.apiKey, undefined);
 assert.equal(world.$('error-out').hidden, true);

 // A second server in session mode: shown as active, with only the session controls.
 world.$('add-server').fire('click'); await idle();
 assert.equal(world.$('server').value, '');
 assert.equal(world.$('full-url').value, '');
 world.$('full-url').value = 'http://test.example.com/';
 const second = world.$('save-login').fire('click');
 await world.grant(true); await second; await idle();
 const testId = Object.keys(world.state.servers).find(id => id !== productionId);
 assert.equal(world.state.activeServer, testId);
 assert.equal(world.state.servers[testId].mode,undefined);
 assert.equal(world.state.servers[testId].apiKey, undefined);
 assert.equal(options(world.$('server')).length, 2);
 assert.equal(world.$('cookies').hidden, true);
 assert.equal(world.$('session-actions').hidden, false);
 assert.equal(world.$('http-warning').hidden, false);

 // Picking the first server makes it active again; the test server keeps its details.
 world.$('server').value = productionId;
 await world.$('server').fire('change'); await idle();
 assert.equal(world.state.activeServer, productionId);
 assert.equal(world.$('full-url').value, 'https://approved.example.com:8443/prefix/');
 assert.equal(world.$('cookies').hidden, false);
 assert.equal(world.$('http-warning').hidden, true);

 // A label is optional plain text; changing only the label keeps sign-in and cookie sync.
 for (const item of ['cookies', 'https://*.youtube.com/*']) world.granted.add(item);
 const productionAccess = await world.background.getAccess(productionId);
 world.state.cookieSync = { [productionId]: await world.background.bindingOf({...productionAccess,accountId:1}) };
 const syncOn = async () => (await new Promise(resolve => world.background.handleMessage({ type: 'cookieSyncState', id: productionId }, { id: 'test', url: 'moz-extension://test/settings.html' }, resolve))).value.enabled;
 assert.equal(await syncOn(), true);
 const generation = world.state.servers[productionId].generation;
 assert.equal(world.$('server-label').value, '');
 world.$('server-label').value = '  <b>Home</b>  ';
 const labelSave = world.$('save-login').fire('click');
 await world.grant(true); await labelSave; await idle();
 assert.equal(world.$('error-out').hidden, true, world.$('error-out').textContent);
 assert.equal(world.state.servers[productionId].label, '<b>Home</b>');
 assert.equal(world.state.servers[productionId].generation, generation);
 assert.equal(world.state.servers[productionId].apiKey, undefined);
 assert.equal(await syncOn(), true);
 assert.deepEqual(options(world.$('server')), [[productionId, '<b>Home</b>'], [testId, 'test.example.com']]);
 assert.equal(world.$('cookie-destination').textContent, '<b>Home</b>');
 assert.equal(world.$('server-label').value, '<b>Home</b>');
 // A label change does not save a tab or a user identity.
 world.$('server').value = testId;
 await world.$('server').fire('change'); await idle();
 const testGeneration = world.state.servers[testId].generation;
 world.$('server-label').value = '<b>Home</b>';
 const testLabel = world.$('save-login').fire('click');
 await world.grant(true); await testLabel; await idle();
 assert.equal(world.state.servers[testId].tabId,undefined);
 assert.equal(world.state.servers[testId].accountId,undefined);
 assert.equal(world.state.servers[testId].generation, testGeneration);
 // Equal labels stay distinguishable by their address.
 assert.deepEqual(options(world.$('server')), [[productionId, '<b>Home</b> (approved.example.com:8443/prefix)'], [testId, '<b>Home</b> (test.example.com)']]);
 // Longer than 40 characters is refused; an empty label shows the address again.
 world.$('server-label').value = 'x'.repeat(41);
 const tooLong = world.$('save-login').fire('click');
 await world.grant(true); await tooLong; await idle();
 assert.equal(world.$('error-out').textContent, 'Use at most 40 characters for the label');
 assert.equal(world.state.servers[testId].label, '<b>Home</b>');
 world.$('server-label').value = '   ';
 const cleared = world.$('save-login').fire('click');
 await world.grant(true); await cleared; await idle();
 assert.equal(world.state.servers[testId].label, undefined);
 assert.equal(world.state.servers[testId].tabId,undefined);
 // New connection details start a new generation and keep the label.
 world.$('server').value = productionId;
 await world.$('server').fire('change'); await idle();
 world.$('full-url').value = 'https://approved.example.com:8443/updated/';
 const renewed = world.$('save-login').fire('click');
 await world.grant(true); await renewed; await idle();
 assert.notEqual(world.state.servers[productionId].generation, generation);
 assert.equal(world.state.servers[productionId].label, '<b>Home</b>');
 assert.equal(await syncOn(), false);
 // A label-only save racing an address change must not restore the older address.
 const settingsSender = { id: 'test', url: 'moz-extension://test/settings.html' };
 const askSettings = message => new Promise(resolve => world.background.handleMessage(message, settingsSender, resolve));
 const productionUrl = world.state.servers[productionId].baseUrl;
 const loadedGeneration = world.state.servers[productionId].generation;
 const raced = await Promise.all([
  askSettings({ type: 'saveServer', server: { id: productionId, label: 'Office', baseUrl: productionUrl, generation: loadedGeneration } }),
  askSettings({ type: 'saveServer', server: { id: productionId, label: 'Office', baseUrl: productionUrl+'third/', generation: loadedGeneration } }),
 ]);
 assert.ok(raced.every(reply => reply.success), JSON.stringify(raced));
 assert.equal(world.state.servers[productionId].baseUrl,productionUrl+'third/');
 assert.equal(world.state.servers[productionId].label, 'Office');
 // An edit of an existing server must name the generation it was made from.
 for (const generation of [undefined, loadedGeneration]) {
  const refused = await askSettings({ type: 'saveServer', server: { id: productionId, label: 'Old', baseUrl: productionUrl, ...(generation === undefined ? {} : { generation }) } });
  assert.equal(refused.value, 'This server was changed elsewhere. Reload the settings.');
 }
 assert.equal(world.state.servers[productionId].baseUrl,productionUrl+'third/');
 world.$('server-label').value = 'Desk';
 const staleSave = world.$('save-login').fire('click');
 await world.grant(true); await staleSave; await idle();
 assert.equal(world.$('error-out').hidden, false);
 assert.equal(world.$('error-out').textContent, 'This server was changed elsewhere. Reload the settings.');
 assert.equal(world.state.servers[productionId].baseUrl,productionUrl+'third/');
 assert.equal(world.state.servers[productionId].label, 'Office');
 assert.equal(world.$('full-url').value,productionUrl+'third/');
 assert.equal(world.$('server-label').value, 'Office');
 // Saving the current label keeps the current generation.
 const currentGeneration = world.state.servers[productionId].generation;
 world.$('server-label').value = 'Desk';
 const freshSave = world.$('save-login').fire('click');
 await world.grant(true); await freshSave; await idle();
 assert.equal(world.$('error-out').hidden, true, world.$('error-out').textContent);
 assert.equal(world.state.servers[productionId].label, 'Desk');
 assert.equal(world.state.servers[productionId].baseUrl,productionUrl+'third/');
 assert.equal(world.state.servers[productionId].generation, currentGeneration);
 // A label-only save racing a sign-out keeps the sign-out.
 world.state.servers[testId].generation=5;
 const testUrl = world.state.servers[testId].baseUrl;
 world.state.activeServer = testId;
 const [signOut, relabel] = await Promise.all([
  askSettings({ type:'logout',access:{...world.state.servers[testId],id:testId,accountId:1} }),
  askSettings({ type: 'saveServer', server: { id: testId, label: 'Test', baseUrl: testUrl, generation: 5 } }),
 ]);
 assert.ok(signOut.success && relabel.success, JSON.stringify([signOut, relabel]));
 assert.equal(world.state.servers[testId].accountId, undefined);
 assert.equal(world.state.servers[testId].generation,5);
 assert.equal(world.state.servers[testId].label, 'Test');
 world.state.activeServer = productionId;
 // New generations differ from the stored one even within one clock tick.
 world.background.Date = { now: () => 1000 };
 world.state.servers[productionId].generation = 1000;
 const sameTick = await askSettings({ type: 'saveServer', server: { id: productionId, label: 'Desk', baseUrl: productionUrl+'fourth/', generation: 1000 } });
 assert.equal(sameTick.success, true, JSON.stringify(sameTick));
 assert.equal(world.state.servers[productionId].generation, 1001);
 const nextTick = await askSettings({ type: 'saveServer', server: { id: productionId, label: 'Desk', baseUrl: productionUrl+'fifth/', generation: 1001 } });
 assert.equal(nextTick.success, true, JSON.stringify(nextTick));
 assert.equal(world.state.servers[productionId].generation, 1002);
 delete world.background.Date;
 // An edit of a server removed elsewhere is refused instead of recreating it.
 const removedElsewhere = structuredClone(world.state.servers[testId]);
 assert.equal((await askSettings({ type: 'removeServer', id: testId })).success, true);
 world.granted.add('http://test.example.com/*');
 const recreated = await askSettings({ type: 'saveServer', server: { id: testId, label: 'Test', baseUrl: removedElsewhere.baseUrl, generation: removedElsewhere.generation } });
 assert.equal(recreated.value, 'This server was changed elsewhere. Reload the settings.');
 assert.equal(Object.hasOwn(world.state.servers, testId), false);
 world.state.servers[testId] = removedElsewhere;

 // Removing the active server falls back to the other one and drops its host permission.
 await world.$('remove-server').fire('click'); await idle();
 assert.deepEqual(Object.keys(world.state.servers), [testId]);
 assert.equal(world.state.activeServer, testId);
 assert.equal(world.granted.has('https://approved.example.com/*'), false);
 assert.equal(world.granted.has('http://test.example.com/*'), true);

 // A connection saved by an earlier version appears as the first server, unchanged.
 for (const [scheme, port] of [['http', '80'], ['https', '443'], ['https', '8443']]) {
  world = popupWorld({ access: { url: `${scheme}://example.com`, port, apiKey: 'legacy' } });
  world.granted.add(`${scheme}://example.com/*`);
  await world.ready(); await idle();
  const destination = new URL(`${scheme}://example.com:${port}/`).href;
  assert.equal(world.state.access, undefined);
  assert.equal(world.state.activeServer, 'default');
  assert.equal(world.state.servers.default.baseUrl, destination);
  assert.equal(world.$('server-url').href, destination);
  assert.equal(world.$('full-url').value, destination);
  assert.equal(world.state.servers.default.apiKey,undefined);
  const transfer = world.$('sendCookies').fire('click');
  await world.grant(true); await transfer; await idle();
  assert.equal(world.sent.find(message => message.type === 'sendCookie').access.baseUrl, destination);
 }
 // The toolbar popup: status and quick actions for the saved servers.
 const saved = {
  prod: { baseUrl: 'https://approved.example.com/', mode: 'token', apiKey: 'approved', generation: 1 },
  test: { baseUrl: 'https://test.example.com/', mode: 'session', generation: 1 },
 };
 world = popupWorld({ servers: structuredClone(saved), activeServer: 'prod',popupApiKey:'draft',cookieSync:{prod:{token:'old'}},cookieSyncStatus:{prod:{ok:true}} }, 'popup');
 world.granted.add('https://approved.example.com/*');
 world.granted.add('https://test.example.com/*');
 await world.ready(); await idle();
 assert.deepEqual(options(world.$('server')), [['prod', 'approved.example.com'], ['test', 'test.example.com']]);
 assert.equal(world.$('connected').hidden, false);
 assert.equal(world.$('empty').hidden, true);
 assert.equal(world.$('account-status').textContent, 'alex');
 assert.equal(world.$('account-role').textContent, 'Administrator');
 assert.equal(world.$('cookies').hidden, false);
 assert.equal(world.$('session-actions').hidden, false);
 assert.equal(world.$('cookie-status').textContent, 'Verified 2026-12-02 12:00');
 assert.equal(world.state.popupApiKey,undefined);
 assert.equal(world.state.cookieSync,undefined);
 assert.equal(world.state.cookieSyncStatus,undefined);
 const denied=world.$('send-cookies').fire('click');
 await world.grant(false);await denied;await idle();
 assert.equal(world.sent.some(m=>m.type==='sendCookie'),false);
 // Sending cookies names the active server.
 const popupSend = world.$('send-cookies').fire('click');
 await world.grant(true); await popupSend; await idle();
 assert.equal(world.sent.find(message => message.type === 'sendCookie').access.id, 'prod');
 assert.equal(world.$('error-out').hidden, true);
 // Switching makes the other server active and shows only its sign-in controls.
 world.$('server').value = 'test';
 await world.$('server').fire('change'); await idle();
 assert.equal(world.state.activeServer, 'test');
 assert.equal(world.$('cookies').hidden, true);
 assert.equal(world.$('session-actions').hidden, false);
 assert.equal(world.state.servers.test.tabId,undefined);
 assert.equal(world.state.servers.prod.apiKey,undefined);
 assert.equal(world.$('account-status').textContent, 'alex');
 assert.equal(world.$('account-role').textContent, 'User');
 await world.$('open-login').fire('click'); await idle();
 assert.equal(world.opened, 'https://test.example.com/login/?logged_out=1');
 world.$('open-settings').fire('click');
 assert.equal(world.settingsOpened, true);
 // Without a server the popup only points to the settings.
 // The server records a time for failed cookie checks too: the status decides the label.
 for (const page of ['popup', 'settings']) {
  world = popupWorld({ servers: structuredClone(saved), activeServer: 'prod' }, page);
  world.cookie = { cookie_enabled: true, status: false, validated_str: '2026-12-02 13:00' };
  world.granted.add('https://approved.example.com/*');
  await world.ready(); await idle();
  assert.equal(world.$(page === 'popup' ? 'cookie-status' : 'sendCookiesStatus').textContent, 'Check failed 2026-12-02 13:00');
 }
 world = popupWorld({}, 'popup');
 await world.ready(); await idle();
 assert.equal(world.$('empty').hidden, false);
 assert.equal(world.$('connected').hidden, true);
 world.$('setup').fire('click');
 assert.equal(world.settingsOpened, true);
 // Neither sign-in path needs a tab selector or a stored credential.
 for(const page of ['settings','popup']){
  const html=fs.readFileSync('extension/'+page+'.html','utf8');
  assert.doesNotMatch(html,/auth-mode|api-key|Use this tab|connect-session/i);
  const out=popupWorld({servers:structuredClone(saved),activeServer:'prod'},page);
  out.granted.add('https://approved.example.com/*');
  out.background.fetch=async()=>({ok:false,status:403});
  await out.ready();await idle();
  assert.equal(out.$('open-login').hidden,false);
  assert.equal(out.$('logout-session').hidden,true);
  assert.equal(out.$('cookies').hidden,true);
 }
 // Safari can omit the website session from extension fetches.
 for(const page of ['settings','popup']){
  const base='https://approved.example.com:8443/media/';
  const out=popupWorld({servers:{prod:{baseUrl:base,generation:1}},activeServer:'prod'},page,true);
  out.granted.add('https://approved.example.com/*');
  out.background.fetch=async()=>({ok:false,status:401});
  const api=out.background.browser;
  let tabs=[], current=base+'videos/', reads=[];
  api.tabs.query=async filter=>{assert.equal(filter.url,'https://approved.example.com/*');return tabs;};
  api.scripting={executeScript:async ({target,func,args})=>{
   assert.equal(target.tabId,4);
   assert.equal(JSON.stringify(target.frameIds),'[0]');
   const window={};window.top=window;
   const injected=vm.runInNewContext('('+func.toString()+')',{window,location:new URL(current),URL,AbortController,setTimeout,clearTimeout,
    fetch:async (url,options)=>{
     assert.equal(options.credentials,'include');
     assert.equal(options.redirect,'error');
     assert.ok(!options.method||options.method==='GET');
     reads.push(url);
     const value=url.endsWith('api/user/account/')?{id:7,name:'alex',can_manage_app:true,can_administer:true}:out.cookie;
     return {ok:true,status:200,json:async()=>value};
    }});
   return [{result:await injected(...args)}];
  }};
  await out.ready();await idle();
  assert.equal(out.$('open-login').hidden,false);
  tabs=[{id:1,url:base,incognito:true},{id:2,incognito:false,url:'https://approved.example.com/media/'},{id:3,incognito:false,url:base+'../other/'},{id:4,url:current,incognito:false}];
  await out.$('status-icon').fire('click');await idle();
  assert.equal(out.$('account-status').textContent,'alex');
  assert.equal(out.$('open-login').hidden,true);
  assert.deepEqual(reads,[base+'api/user/account/',base+'api/appsettings/cookie/']);
  if(page==='settings'){
   assert.equal(out.localReport,undefined);
   out.background.fetch=async()=>({ok:false,status:403,json:async()=>({detail:'Authentication credentials were not provided.'})});
   await out.$('diagnose').fire('click');await idle();
   assert.equal(JSON.stringify(out.localReport),JSON.stringify({background:'missing-403',tab:'ok'}));
   const unwanted=await new Promise(resolve=>out.background.handleMessage({type:'diagnose',id:'prod'},{id:'test',url:'https://www.youtube.com/'},resolve));
   assert.equal(unwanted.success,false);
   tabs=[];
   await out.$('diagnose').fire('click');await idle();
   assert.equal(JSON.stringify(out.localReport),JSON.stringify({background:'missing-403',tab:'no-tab'}));
   tabs=[{id:4,url:current,incognito:false}];
   reads.pop();
  }
  current='https://other.example.com/media/';
  await out.$('status-icon').fire('click');await idle();
  assert.equal(out.$('logout-session').hidden,true);
  assert.equal(reads.length,2);
 }
 // The popup names servers by their labels, with the address where labels are equal.
 world = popupWorld({ servers: { prod: { ...saved.prod, label: 'Home' }, test: { ...saved.test, label: 'Home' }, lab: { ...saved.test, baseUrl: 'https://lab.example.com/', label: 'Lab' } }, activeServer: 'prod' }, 'popup');
 world.granted.add('https://approved.example.com/*');
 await world.ready(); await idle();
 assert.deepEqual(options(world.$('server')), [['prod', 'Home (approved.example.com)'], ['test', 'Home (test.example.com)'], ['lab', 'Lab']]);
 // Toolbar switches wait for an in-flight change to finish writing the new server.
 {
  const out = popupWorld({servers:{a:{baseUrl:'https://a.example.com/'},b:{baseUrl:'https://b.example.com/'}},activeServer:'a'},'popup');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const writing = out.background.serialized(async () => { await gate; out.state.activeServer = 'a'; });
  const picked = new Promise(resolve => out.background.handleMessage({ type:'setActive', id:'b' },{id:'test',url:'moz-extension://test/popup.html'},resolve));
  await idle();
  release(); await writing;
  assert.equal((await picked).success, true);
  assert.equal(out.state.activeServer, 'b');
 }
 // Only the two extension pages may manage servers.
 const stray = await new Promise(resolve => world.background.handleMessage({ type: 'servers' }, { id: 'test', url: 'moz-extension://test/index.html' }, resolve));
 assert.equal(stray.success, false);
 // The website bridge: status on the meta element, explicit confirmation before any switch.
 {
  const servers = { prod: { baseUrl: 'https://approved.example.com/', generation: 1 }, lab: { baseUrl: 'https://lab.example.com/media/', generation: 3 } };
  const out = popupWorld({ servers: structuredClone(servers), activeServer: 'prod' }, 'popup');
  for (const host of ['https://approved.example.com/*', 'https://lab.example.com/*', 'https://unrelated.example.com/*']) out.granted.add(host);
  // The active server with a verified session reports connected without a user gesture.
  const prod = bridgePage(out, 'https://approved.example.com/library/', '/');
  prod.active = false;
  await idle();
  assert.equal(prod.status(), 'connected');
  assert.deepEqual(prod.sent.map(message => Object.keys(message).sort()), [['path', 'type']]);
  // Late mount and remount: each new element gets its own check; a detached one stays as it was.
  const late = bridgePage(out, 'https://approved.example.com/', '/', { mount: false });
  await idle();
  assert.equal(late.sent.length, 0);
  const first = late.mount(); await idle();
  assert.equal(late.status(first), 'connected');
  out.state.activeServer = 'lab';
  const second = late.mount(); await idle();
  assert.equal(late.status(second), 'available');
  assert.equal(late.status(first), 'connected');
  out.state.activeServer = 'prod';
  // A saved but inactive server is available; connecting needs a click and a confirmation.
  const lab = bridgePage(out, 'https://lab.example.com/media/videos/', '/media/');
  await idle();
  assert.equal(lab.status(), 'available');
  lab.active = false;
  lab.fire('connect'); await idle();
  assert.equal(lab.status(), 'error');
  assert.equal(lab.confirms.length, 0);
  lab.active = true; lab.answer = false;
  lab.fire('connect'); await idle();
  assert.deepEqual(lab.confirms, ['Make https://lab.example.com/media/ the active Mediatheka server for YouTube?']);
  assert.equal(lab.status(), 'available');
  assert.equal(out.state.activeServer, 'prod');
  lab.answer = true;
  // A server without a valid session reports failure and leaves the working one active.
  const fetchOk = out.background.fetch;
  const signedOut = prefix => async (url, options) => url.startsWith(prefix) ? { ok: false, status: 403, json: async () => ({}) } : fetchOk(url, options);
  out.background.fetch = signedOut('https://lab.example.com/');
  await lab.fire('connect'); await idle();
  assert.equal(lab.status(), 'error');
  assert.equal(out.state.activeServer, 'prod');
  assert.equal(prod.status(), 'connected');
  out.background.fetch = fetchOk;
  const connecting = lab.fire('connect');
  assert.equal(lab.status(), 'connecting');
  await connecting; await idle();
  assert.equal(lab.status(), 'connected');
  assert.equal(out.state.activeServer, 'lab');
  assert.deepEqual(Object.keys(out.state.servers), ['prod', 'lab']);
  assert.equal(out.state.servers.lab.generation, 3);
  // The other server's tab learns of the switch without a check of its own.
  assert.equal(prod.status(), 'available');
  lab.fire('check'); await idle();
  assert.equal(lab.status(), 'connected');
  // A switch in the toolbar reaches every mounted bridge.
  const toolbar = await new Promise(resolve => out.background.handleMessage({ type: 'setActive', id: 'prod' }, { id: 'test', url: 'moz-extension://test/popup.html' }, resolve));
  assert.equal(toolbar.success, true);
  await idle();
  assert.equal(prod.status(), 'connected');
  assert.equal(lab.status(), 'available');
  // A repeated injection checks the mounted element again, without a second listener.
  out.state.activeServer = 'lab';
  const sentBefore = lab.sent.length;
  lab.inject(); await idle();
  assert.equal(lab.status(), 'connected');
  assert.equal(lab.sent.length, sentBefore + 1);
  prod.fire('check'); await idle();
  assert.equal(prod.status(), 'available');
  // Another base path on a saved, granted host becomes a new server after confirmation, but
  // only once its session is verified; a failed attempt saves nothing.
  const other = bridgePage(out, 'https://approved.example.com/other/library/', '/other/');
  await idle();
  assert.equal(other.status(), 'available');
  out.background.fetch = signedOut('https://approved.example.com/other/');
  await other.fire('connect'); await idle();
  assert.equal(other.status(), 'error');
  assert.deepEqual(Object.keys(out.state.servers), ['prod', 'lab']);
  assert.equal(out.state.activeServer, 'lab');
  // A toolbar selection made while a connection is still verifying wins over that connection.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  out.background.fetch = async (url, options) => {
   if (url.startsWith('https://approved.example.com/other/')) await gate;
   return fetchOk(url, options);
  };
  const pending = other.fire('connect'); await idle();
  const picked = await new Promise(resolve => out.background.handleMessage({ type: 'setActive', id: 'prod' }, { id: 'test', url: 'moz-extension://test/popup.html' }, resolve));
  assert.equal(picked.success, true);
  release(); await pending; await idle();
  assert.equal(out.state.activeServer, 'prod');
  assert.deepEqual(Object.keys(out.state.servers), ['prod', 'lab']);
  // The newer selection triggers a fresh check, superseding the failed connection.
  assert.equal(other.status(), 'available');
  out.background.fetch = fetchOk;
  await other.fire('connect'); await idle();
  assert.equal(other.status(), 'connected');
  const added = Object.keys(out.state.servers).find(key => !Object.hasOwn(servers, key));
  assert.equal(out.state.servers[added].baseUrl, 'https://approved.example.com/other/');
  assert.equal(out.state.activeServer, added);
  // Foreign frames, profiles, extensions, addresses and hosts get only an error.
  const before = JSON.stringify([out.state.servers, out.state.activeServer]);
  for (const [url, content, extra] of [
   ['https://lab.example.com/media/', '/media/', { frameId: 1 }],
   ['https://lab.example.com/media/', '/media/', { tab: { incognito: true } }],
   ['https://lab.example.com/media/', '/media/', { tab: { cookieStoreId: 'firefox-container-1' } }],
   ['https://lab.example.com/media/', '/media/', { id: 'other' }],
   ['https://lab.example.com/media/', 'https://evil.example.com/', {}],
   ['https://lab.example.com/media/', '/elsewhere/', {}],
   ['https://lab.example.com/media/', '/media/?next=1', {}],
   ['https://unrelated.example.com/', '/', {}],
   ['https://www.youtube.com/', '/', {}],
  ]) {
   const page = bridgePage(out, url, content, extra);
   await idle();
   assert.equal(page.status(), 'error', url + ' ' + content);
   page.answer = true;
   await page.fire('connect'); await idle();
   assert.equal(page.status(), 'error', url + ' ' + content);
  }
  // An address with a user name or password never reaches the confirmation dialog.
  for (const content of ['https://user:secret@lab.example.com/media/', 'https://user@lab.example.com/media/']) {
   const page = bridgePage(out, 'https://lab.example.com/media/', content);
   await idle();
   await page.fire('connect'); await idle();
   assert.equal(page.status(), 'error');
   assert.deepEqual(page.confirms, []);
  }
  // A lost host permission ends the bridge's access too.
  out.granted.delete('https://lab.example.com/*');
  const revoked = bridgePage(out, 'https://lab.example.com/media/', '/media/');
  await idle();
  assert.equal(revoked.status(), 'error');
  out.granted.add('https://lab.example.com/*');
  assert.equal(JSON.stringify([out.state.servers, out.state.activeServer]), before);
  // Content scripts cannot reach the popup's privileged messages.
  const contentSender = { id: 'test', frameId: 0, url: 'https://lab.example.com/media/', tab: { id: 7, incognito: false, cookieStoreId: 'firefox-default' } };
  for (const message of [{ type: 'connectServer', baseUrl: 'https://lab.example.com/media/' }, { type: 'retryBridge', tabId: 7 }, { type: 'servers' }, { type: 'verify', id: 'lab' }]) {
   const reply = await new Promise(resolve => out.background.handleMessage(message, contentSender, resolve));
   assert.equal(reply.success, false, message.type);
  }
  // Injection: only the top frame of default-profile tabs on saved, granted hosts.
  for (const safari of [false, true]) {
   const run = popupWorld({ servers: structuredClone(servers), activeServer: 'prod' }, 'popup', safari);
   run.granted.add('https://approved.example.com/*');
   run.granted.add('https://unrelated.example.com/*');
   run.granted.add('https://*.youtube.com/*');
   const injected = [];
   const api = run.background.browser;
   const openTabs = [
    { id: 1, url: 'https://approved.example.com/library/', incognito: false, cookieStoreId: 'firefox-default' },
    { id: 2, url: 'https://unrelated.example.com/', incognito: false, cookieStoreId: 'firefox-default' },
    { id: 3, url: 'https://approved.example.com/', incognito: true, cookieStoreId: 'firefox-private' },
    { id: 4, url: 'https://www.youtube.com/', incognito: false, cookieStoreId: 'firefox-default' },
    { id: 5, url: 'https://lab.example.com/media/', incognito: false, cookieStoreId: 'firefox-default' },
    { id: 6, incognito: false },
   ];
   if (!safari) openTabs.push({ id: 8, url: 'https://approved.example.com/', incognito: false, cookieStoreId: 'firefox-container-1' });
   api.tabs.query = async filter => { assert.equal(JSON.stringify(filter), '{}'); return openTabs; };
   api.tabs.executeScript = async (tabId, details) => { assert.ok(!safari); injected.push([tabId, details.file, details.frameId]); return []; };
   api.scripting = { executeScript: async ({ target, files }) => { assert.ok(safari); injected.push([target.tabId, files[0], target.frameIds[0]]); return []; } };
   await run.onStartup(); await idle();
   assert.deepEqual(injected, [[1, 'page.js', 0]]);
   await run.onUpdated(1, { status: 'loading' }, openTabs[0]);
   await run.onUpdated(5, { status: 'complete' }, openTabs[4]); await idle();
   assert.equal(injected.length, 1);
   // Granting a saved host reaches its open tabs without a reload.
   run.granted.add('https://lab.example.com/*');
   await run.onAdded(); await idle();
   assert.deepEqual(injected.slice(1), [[1, 'page.js', 0], [5, 'page.js', 0]]);
   await run.onUpdated(5, { status: 'complete' }, openTabs[4]); await idle();
   assert.deepEqual(injected.at(-1), [5, 'page.js', 0]);
  }
 }
 // The popup offers a signed-in tab the extension cannot use yet, by its exact base address.
 for (const safari of [false, true]) {
  const out = popupWorld({}, 'popup', safari);
  out.tabs = [{ id: 9, url: 'https://new.example.com/app/library/?view=grid', incognito: false, cookieStoreId: 'firefox-default' }];
  out.pageMeta = '/app/';
  out.$('page-connect').hidden = true;
  // Safari reads the candidate's account in its signed-in tab; without one, by fetch.
  const queried = [];
  if (safari) out.background.browser.tabs.query = async filter => { queried.push(filter.url); return []; };
  await out.ready(); await idle();
  assert.equal(out.$('page-connect').hidden, false);
  assert.equal(out.$('connect-page').hidden, false);
  assert.equal(out.$('retry-page').hidden, true);
  assert.equal(out.$('page-base').textContent, 'https://new.example.com/app/');
  const refused = out.$('connect-page').fire('click');
  await out.grant(false); await refused; await idle();
  assert.equal(out.$('error-out').textContent, 'Server access was not granted');
  assert.equal(out.state.servers, undefined);
  // A signed-out candidate is not saved.
  const fetchOk = out.background.fetch;
  out.background.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  const signedOut = out.$('connect-page').fire('click');
  await out.grant(true); await signedOut; await idle();
  assert.match(out.$('error-out').textContent, /Sign in/);
  assert.equal(out.state.servers, undefined);
  assert.equal(out.state.activeServer, undefined);
  // A failed attempt keeps the row and its action available for another try.
  assert.equal(out.$('page-connect').hidden, false);
  assert.equal(out.$('connect-page').hidden, false);
  // The timeout stays armed while the body arrives, so a stalled body ends the attempt.
  const timers = new Map();
  let nextTimer = 0;
  const { setTimeout: realSet, clearTimeout: realClear } = out.background;
  out.background.setTimeout = fn => { timers.set(++nextTimer, fn); return nextTimer; };
  out.background.clearTimeout = handle => { timers.delete(handle); };
  out.background.fetch = async (url, options) => ({ ok: true, status: 200, json: () => new Promise((resolve, reject) => {
   options.signal.addEventListener('abort', () => reject(new Error('aborted')));
  }) });
  const stalled = out.$('connect-page').fire('click');
  await out.grant(true); await idle();
  assert.equal(timers.size, 1);
  for (const fn of timers.values()) fn();
  await stalled; await idle();
  assert.match(out.$('error-out').textContent, /invalid data/);
  assert.equal(out.state.servers, undefined);
  assert.equal(out.$('page-connect').hidden, false);
  out.background.setTimeout = realSet;
  out.background.clearTimeout = realClear;
  out.background.fetch = fetchOk;
  const accepted = out.$('connect-page').fire('click');
  await out.grant(true); await accepted; await idle();
  const [id] = Object.keys(out.state.servers);
  assert.equal(out.state.servers[id].baseUrl, 'https://new.example.com/app/');
  assert.equal(out.state.activeServer, id);
  assert.equal(out.$('page-result').focused, true);
  assert.match(out.$('page-result').textContent, /active server/);
  assert.equal(out.$('page-connect').hidden, true);
  assert.equal(out.$('connected').hidden, false);
  assert.ok(out.granted.has('https://new.example.com/*'));
  if (safari) assert.deepEqual(queried.slice(0, 1), ['https://new.example.com/*']);
  // A saved, granted server whose bridge never answered offers a retry that starts it again.
  {
   const fresh = popupWorld({ servers: { s: { baseUrl: 'https://new.example.com/app/', generation: 1 } }, activeServer: 's' }, 'popup', safari);
   fresh.granted.add('https://new.example.com/*');
   fresh.tabs = [{ id: 9, url: 'https://new.example.com/app/library/', incognito: false, cookieStoreId: 'firefox-default' }];
   fresh.pageMeta = '/app/';
   fresh.pageStatus = 'connected'; // Stale DOM after the previous extension context disappeared.
   const api = fresh.background.browser;
   const injected = [];
   api.tabs.get = async id => fresh.tabs.find(tab => tab.id === id);
   api.tabs.executeScript = async (tabId, details) => { injected.push([tabId, details.file, details.frameId]); return []; };
   api.scripting = { executeScript: async ({ target, files }) => { injected.push([target.tabId, files[0], target.frameIds[0]]); return []; } };
   await fresh.ready(); await idle();
   assert.equal(fresh.$('page-connect').hidden, false);
   assert.equal(fresh.$('connect-page').hidden, true);
   assert.equal(fresh.$('retry-page').hidden, false);
   // A tab that cannot take the bridge says so and keeps the retry action available.
   const tabGet = api.tabs.get;
   api.tabs.get = async () => ({ id: 9, url: 'https://new.example.com/app/', incognito: true });
   await fresh.$('retry-page').fire('click'); await idle();
   assert.equal(fresh.$('error-out').textContent, 'Reload this tab and try again');
   assert.equal(fresh.$('page-connect').hidden, false);
   assert.equal(fresh.$('retry-page').hidden, false);
   assert.deepEqual(injected, []);
   api.tabs.get = tabGet;
   await fresh.$('retry-page').fire('click'); await idle();
   assert.deepEqual(injected, [[9, 'page.js', 0]]);
   assert.equal(fresh.$('page-result').focused, true);
   assert.match(fresh.$('page-result').textContent, /retried/i);
   assert.equal(fresh.$('page-connect').hidden, true);
   assert.equal(fresh.$('error-out').hidden, true);
   assert.equal(fresh.state.activeServer, 's');
  }
  // A running bridge, a private or container tab, a page without the element, an inaccessible
  // page, a foreign base address or one with credentials offer nothing.
  for (const [tab, meta, saved, status] of [
   [{ url: 'https://new.example.com/app/' }, '/app/', true, 'connected'],
   [{ url: 'https://new.example.com/app/' }, '/app/', true, 'available'],
   [{ url: 'https://other.example.com/', incognito: true }, '/', false],
   [{ url: 'https://other.example.com/' }, 'https://user:secret@other.example.com/', false],
   [{ url: 'https://other.example.com/' }, 'https://user@other.example.com/', false],
   [{ url: 'https://other.example.com/', cookieStoreId: 'firefox-container-1' }, '/', false],
   [{ url: 'https://other.example.com/' }, null, false],
   [{ url: 'https://other.example.com/' }, undefined, false],
   [{ url: 'https://other.example.com/' }, 'https://evil.example.com/', false],
   [{ url: 'https://other.example.com/app/' }, '/elsewhere/', false],
  ]) {
   const fresh = popupWorld(saved ? { servers: { s: { baseUrl: 'https://new.example.com/app/', generation: 1 } }, activeServer: 's' } : {}, 'popup', safari);
   fresh.granted.add('https://new.example.com/*');
   fresh.tabs = [{ id: 9, incognito: false, cookieStoreId: 'firefox-default', ...tab }];
   fresh.pageMeta = meta;
   fresh.pageStatus = status;
   fresh.bridgeLoaded = true;
   fresh.$('page-connect').hidden = true;
   await fresh.ready(); await idle();
   assert.equal(fresh.$('page-connect').hidden, true, JSON.stringify(tab) + ' ' + meta);
  }
 }
 console.log('popup, settings, permission, multi-server, legacy and website bridge checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
