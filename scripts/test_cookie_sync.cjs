'use strict';
// Automatic cookie sync: opt-in, bound to one approved connection, fail closed.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const approved={baseUrl:'https://approved.example.com/',generation:1};
const binding={...approved,accountId:1};
const login = { domain: '.youtube.com', path: '/', secure: true, httpOnly: true, storeId: 'firefox-default' };
const signedIn = [
 { ...login, name: '__Secure-3PSID', value: 'synthetic-session' },
 { ...login, name: '__Secure-3PSIDTS', value: 'synthetic-rotation' },
];

function harness(state) {
 const timers = [];
 const listeners = new Set();
 const requests = [];
 const world = { state, timers, listeners, requests, cookies: signedIn, granted: true, respond: () => ({ ok: true, status: 200, json: async () => ({}) }) };
 const api = {
  storage: { local: {
   get: async keys => Object.fromEntries([].concat(keys).map(key => [key, state[key]])),
   set: async value => { Object.assign(state, value); },
   remove: async keys => { for(const key of [].concat(keys))delete state[key]; },
  } },
  permissions: { contains: async () => world.granted, onRemoved: { addListener: listener => { world.permissionRemoved = listener; } } },
  runtime: { id: 'test', getURL: path => `moz-extension://test/${path}`, onMessage: { addListener() {} } },
  cookies: {
   getAll: async () => world.cookies,
   onChanged: {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    hasListener: listener => listeners.has(listener),
   },
  },
 };
 const context = vm.createContext({ chrome: api, browser: api, URL, AbortController, crypto: globalThis.crypto, TextEncoder, console: { log() {} },
  setTimeout: (callback, delay) => { const timer = { callback, delay }; timers.push(timer); return timer; },
  clearTimeout: timer => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); },
  fetch: async (url, init) => { if(url.endsWith('api/user/firefox-proof/')){
    assert.equal(init.headers['X-YTA-Operation'],'PUT /api/appsettings/cookie/');
    assert.equal(init.body,undefined);
    return {ok:true,status:200,json:async()=>({proof:'a'.repeat(64)})};
   }
   if(init.method==='PUT')assert.equal(init.headers['X-YTA-Proof'],'a'.repeat(64));
   if(url.split('?')[0].endsWith('api/user/account/'))return {ok:true,status:200,json:async()=>({firefox_writes:1,id:world.account??1,name:'Admin',can_manage_app:!world.ordinary,can_administer:!world.ordinary})}; requests.push({ url, method: init.method, body: init.body && JSON.parse(init.body) }); return world.respond(init); } });
 vm.runInContext(fs.readFileSync('extension/background.js', 'utf8'), context);
 api.tabs = {create: async () => { throw Error('unexpected tab during sync'); }};
 world.context = context;
 // Wait for migration and sync consent checks.
 world.ready = vm.runInContext('syncStarted', context);
 world.popup = message => new Promise(resolve => context.handleMessage(message, { id: 'test', url: 'moz-extension://test/popup.html' }, resolve));
 // Run the pending sync timer; request timeouts are separate, shorter-lived timers.
 world.fire = async () => { const timer = timers.find(item => item.delay >= 30000); timers.splice(timers.indexOf(timer), 1); await timer.callback(); };
 world.pending = () => timers.filter(item => item.delay >= 30000);
 return world;
}
const rotation = (overrides = {}) => ({ removed: false, cookie: { ...login, name: '__Secure-3PSIDTS', value: 'next', ...overrides } });
const puts = world => world.requests.filter(request => request.method === 'PUT');

(async () => {
 // Off by default, and the retired setting never turns it on.
 let world = harness({ servers:{default:approved},activeServer:"default", continuousSync: { checked: true } });
 await world.ready;
 assert.equal(world.listeners.size, 0);
 assert.equal(world.pending().length, 0);
 assert.equal(JSON.stringify((await world.popup({ type: 'cookieSyncState' })).value), JSON.stringify({ enabled: false, status: null }));

 // Neither another account nor an ordinary user may send using old admin consent.
 for(const change of [{account:2},{ordinary:true}]) {
  const other=harness({servers:{default:approved},activeServer:'default',cookieSync:{default:binding}});
  await other.ready;
  Object.assign(other,change);
  let reads=0;
  other.context.browser.cookies.getAll=async()=>{reads++;return signedIn;};
  await other.fire();
  assert.equal(reads,0);
  assert.equal(puts(other).length,0);
  assert.equal(other.state.cookieSync,undefined);
 }
 // Only the popup may change or read the setting.
 const page = await new Promise(resolve => world.context.handleMessage({ type: 'setCookieSync', enabled: true, access: {...approved,accountId:1,id:"default"} }, { id: 'test', url: 'https://www.youtube.com/' }, resolve));
 assert.equal(page.success, false);
 assert.equal(world.state.cookieSync, undefined);

 // Opting in sends once as an ordinary validated import and binds the connection.
 let reply = await world.popup({ type: 'setCookieSync', enabled: true, access: {...approved,accountId:1,id:"default"} });
 assert.equal(reply.success, true);
 assert.deepEqual(world.requests.map(request => request.method), ['GET', 'PUT']);
 assert.equal(puts(world)[0].body.sync, undefined);
 assert.equal(JSON.stringify(world.state.cookieSync.default), JSON.stringify(binding));
 // Only the confirmed administrator can reuse this consent.
 assert.equal(JSON.stringify(world.state.cookieSync.default).includes('"approved"'), false);
 assert.equal(world.listeners.size, 1);
 const [listener] = world.listeners;

 // Irrelevant changes do not schedule anything.
 for (const change of [
  rotation({ name: 'SIDCC' }), rotation({ name: 'PREF' }), rotation({ domain: '.google.com' }),
  rotation({ storeId: 'firefox-container-1' }), rotation({ partitionKey: { topLevelSite: 'https://example.com' } }),
  { ...rotation(), removed: true },
 ]) listener(change);
 assert.equal(world.pending().length, 0);

 // A burst of rotations becomes one send, rate-limited after the previous one.
 listener(rotation()); listener(rotation({ name: 'SID' })); listener(rotation({ name: 'LOGIN_INFO' }));
 assert.equal(world.pending().length, 1);
 assert.ok(world.pending()[0].delay > 4 * 60 * 1000);
 await world.fire();
 assert.equal(puts(world).length, 2);
 assert.equal(puts(world)[1].body.sync, true);
 assert.match(puts(world)[1].body.cookie, /__Secure-3PSID\tsynthetic-session/);
 assert.equal(world.requests.at(-2).method, 'GET');
 assert.equal(world.state.cookieSyncStatus.default.ok, true);
 assert.equal(JSON.stringify(world.state.cookieSyncStatus.default).includes('synthetic'), false);

 // A signed-out browser never sends.
 world.cookies = [{ ...login, name: 'PREF', value: 'x' }];
 listener(rotation()); await world.fire();
 assert.equal(puts(world).length, 2);
 assert.equal(world.state.cookieSyncStatus.default.ok, false);
 assert.match(world.state.cookieSyncStatus.default.message, /Sign in to YouTube/);
 assert.ok(world.state.cookieSync);
 assert.equal(world.pending().length, 0);
 world.cookies = signedIn;

 // A transport failure retries by itself; a server rejection waits for the next change.
 world.respond = () => { throw new Error('offline'); };
 listener(rotation()); await world.fire();
 assert.equal(world.state.cookieSyncStatus.default.ok, false);
 assert.equal(world.pending().length, 1);
 world.respond = init => (init.method === 'PUT' ? { ok: false, status: 400 } : { ok: true, status: 200, json: async () => ({}) });
 await world.fire();
 assert.match(world.state.cookieSyncStatus.default.message, /HTTP 400/);
 assert.ok(world.state.cookieSync);
 assert.equal(world.pending().length, 0);

 // Lost authorization stops it until the user opts in again.
 world.respond = () => ({ ok: false, status: 403 });
 listener(rotation()); await world.fire();
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.listeners.size, 0);
 assert.match(world.state.cookieSyncStatus.default.message, /^stopped: /);

 // A server whose cookie was revoked ends it instead of re-sending forever.
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 await world.ready;
 world.respond = init => (init.method === 'PUT' ? { ok: false, status: 409 } : { ok: true, status: 200, json: async () => ({}) });
 await world.fire();
 assert.equal(world.state.cookieSync, undefined);
 assert.match(world.state.cookieSyncStatus.default.message, /^stopped: .*HTTP 409/);

 // An unexpected failure ends it too: only known transient failures keep the opt-in.
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 await world.ready;
 world.cookies = [...signedIn, { ...login, name: 'bad\tname', value: 'x' }];
 await world.fire();
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(puts(world).length, 0);

 // Opting out while a send is in flight still prevents the transfer.
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 await world.ready;
 world.context.browser.cookies.getAll = async () => { await world.popup({ type: 'setCookieSync', enabled: false }); return signedIn; };
 await world.fire();
 assert.equal(puts(world).length, 0);
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.state.cookieSyncStatus, undefined);

 // Removing a permission ends the opt-in at once, without waiting for a send.
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 await world.ready;
 world.granted = false;
 await world.permissionRemoved();
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.listeners.size, 0);
 assert.equal(world.pending().length, 0);
 assert.match(world.state.cookieSyncStatus.default.message, /permission was removed/);
 // Granting it again later does not bring the sync back.
 world.granted = true;
 assert.equal((await world.popup({ type: 'cookieSyncState' })).value.enabled, false);

 // A permission that is missing at browser start ends it as well.
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 world.granted = false;
 await world.ready;
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.listeners.size, 0);

 // A changed connection stops it before any cookie is read or sent.
 for (const changed of [{ baseUrl: 'https://other.example.com/' }, { generation: 2 }]) {
  world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
  await world.ready;
  assert.equal(world.listeners.size, 1);
  let read = 0;
  world.context.browser.cookies.getAll = async () => { read++; return signedIn; };
  world.state.servers.default = { ...approved, ...changed };
  await world.fire();
  assert.equal(world.state.cookieSync, undefined);
  assert.equal(world.listeners.size, 0);
  assert.equal(read, 0);
  assert.equal(world.requests.length, 0);
 }

 // A revoked cookie permission stops it too.
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 await world.ready;
 world.context.browser.permissions.contains = async request => !request.permissions;
 await world.fire();
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.requests.length, 0);

 // After a browser start an enabled sync sends once on its own.
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 await world.ready;
 assert.equal(world.pending().length, 1);
 await world.fire();
 assert.equal(puts(world).length, 1);
 assert.equal(puts(world)[0].body.sync, true);

 // The popup sees a stale consent as off, and turning it off clears everything.
 world.state.servers.default = { ...approved, generation: 5 };
 assert.equal((await world.popup({ type: 'cookieSyncState' })).value.enabled, false);
 assert.equal(world.state.cookieSync, undefined);
 world = harness({ servers:{default:approved},activeServer:'default',cookieSync:{default:binding} });
 await world.ready;
 await world.popup({ type: 'setCookieSync', enabled: false });
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.listeners.size, 0);
 assert.equal(world.pending().length, 0);

 // Opting in fails cleanly when the first import is refused.
 world = harness({ servers:{default:approved},activeServer:"default" });
 await world.ready;
 world.respond = init => (init.method === 'PUT' ? { ok: false, status: 400 } : { ok: true, status: 200, json: async () => ({}) });
 reply = await world.popup({ type: 'setCookieSync', enabled: true, access: {...approved,accountId:1,id:"default"} });
 assert.equal(reply.success, false);
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.listeners.size, 0);
 // Several servers: each opts in on its own and a rotation reaches every opted-in server.
 const second = { baseUrl: 'https://test.example.com/', generation: 1 };
 const cookieUrls = world => puts(world).map(request => request.url).sort();
 world = harness({ servers: { default: approved, test: second }, activeServer: 'default' });
 await world.ready;
 assert.equal((await world.popup({ type: 'setCookieSync', enabled: true, access: { ...approved, accountId:1,id: 'default' } })).success, true);
 assert.equal((await world.popup({ type: 'setCookieSync', enabled: true, access: { ...second, accountId:1,id: 'test' } })).success, true);
 assert.deepEqual(Object.keys(world.state.cookieSync).sort(), ['default', 'test']);
 assert.equal(JSON.stringify(world.state.cookieSync).includes('"second"'), false);
 assert.equal(world.listeners.size, 1);
 const [shared] = world.listeners;
 world.requests.length = 0;
 shared(rotation()); await world.fire();
 assert.deepEqual(cookieUrls(world), ['https://approved.example.com/api/appsettings/cookie/', 'https://test.example.com/api/appsettings/cookie/']);
 assert.equal(world.state.cookieSyncStatus.default.ok, true);
 assert.equal(world.state.cookieSyncStatus.test.ok, true);
 // Switching the active server leaves both opt-ins alone.
 assert.equal((await world.popup({ type: 'setActive', id: 'test' })).success, true);
 assert.equal((await world.popup({ type: 'cookieSyncState', id: 'default' })).value.enabled, true);
 // Turning one off leaves the other running.
 await world.popup({ type: 'setCookieSync', enabled: false, id: 'test' });
 assert.deepEqual(Object.keys(world.state.cookieSync), ['default']);
 assert.equal(world.state.cookieSyncStatus.test, undefined);
 assert.equal(world.listeners.size, 1);
 world.requests.length = 0;
 shared(rotation()); await world.fire();
 assert.deepEqual(cookieUrls(world), ['https://approved.example.com/api/appsettings/cookie/']);
 // One server losing authorization ends only its own opt-in.
 await world.popup({ type: 'setCookieSync', enabled: true, access: { ...second, accountId:1,id: 'test' } });
 world.respond = () => (world.requests.at(-1).url.startsWith('https://approved.') ? { ok: false, status: 403 } : { ok: true, status: 200, json: async () => ({}) });
 world.requests.length = 0;
 shared(rotation()); await world.fire();
 assert.deepEqual(Object.keys(world.state.cookieSync), ['test']);
 assert.match(world.state.cookieSyncStatus.default.message, /^stopped: /);
 assert.equal(world.state.cookieSyncStatus.test.ok, true);
 assert.deepEqual(cookieUrls(world), ['https://test.example.com/api/appsettings/cookie/']);
 // A changed connection on one server stops only that server's opt-in.
 world.respond = () => ({ ok: true, status: 200, json: async () => ({}) });
 await world.popup({ type: 'setCookieSync', enabled: true, access: { ...approved, accountId:1,id: 'default' } });
 world.state.servers = { ...world.state.servers, test: { ...second, generation: 2 } };
 world.requests.length = 0;
 shared(rotation()); await world.fire();
 assert.deepEqual(Object.keys(world.state.cookieSync), ['default']);
 assert.deepEqual(cookieUrls(world), ['https://approved.example.com/api/appsettings/cookie/']);
 // Removing a server ends its opt-in, picks another active server and drops an unshared host permission.
 world.state.servers = { ...world.state.servers, test: second };
 await world.popup({ type: 'setCookieSync', enabled: true, access: { ...second, accountId:1,id: 'test' } });
 const dropped = [];
 world.context.browser.permissions.remove = async request => { dropped.push(...request.origins); return true; };
 assert.equal((await world.popup({ type: 'removeServer', id: 'test' })).success, true);
 assert.deepEqual(Object.keys(world.state.cookieSync), ['default']);
 assert.deepEqual(Object.keys(world.state.servers), ['default']);
 assert.equal(world.state.activeServer, 'default');
 assert.deepEqual(dropped, ['https://test.example.com/*']);
 assert.equal(world.listeners.size, 1);
 // Removing the last opted-in server stops listening; a host another server still uses keeps its permission.
 world.state.servers = { ...world.state.servers, other: { ...approved, baseUrl: 'https://approved.example.com/other/' } };
 assert.equal((await world.popup({ type: 'removeServer', id: 'default' })).success, true);
 assert.equal(world.state.cookieSync, undefined);
 assert.equal(world.listeners.size, 0);
 assert.deepEqual(dropped, ['https://test.example.com/*']);
 assert.equal(world.state.activeServer, 'other');
 // Only the popup may manage servers.
 const fromPage = await new Promise(resolve => world.context.handleMessage({ type: 'removeServer', id: 'other' }, { id: 'test', url: 'https://www.youtube.com/' }, resolve));
 assert.equal(fromPage.success, false);
 assert.deepEqual(Object.keys(world.state.servers), ['other']);
 console.log('cookie sync checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
