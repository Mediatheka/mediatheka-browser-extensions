'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const state = { access: { url: 'https://example.com', port: '443', apiKey: 'secret' }, continuousSync: { checked: true } };
let options, target;
const api = {
 storage: { local: { get: async keys => Object.fromEntries([].concat(keys).map(key => [key, state[key]])), set: async value => Object.assign(state, value), remove: async keys => { for (const key of [].concat(keys)) delete state[key]; } } },
 permissions: { contains: async () => true },
 runtime: { id: 'test', getURL: path => `moz-extension://test/${path}`, onStartup: { addListener() {} }, onMessage: { addListener() {} } },
};
const context = vm.createContext({ chrome: api, browser: api, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, console,
 fetch: async (url, init) => { target = url; options = init; return { ok: true, status: 200, json: async () => ({ response: 'pong' }) }; } });
vm.runInContext(fs.readFileSync('extension/background.js', 'utf8'), context);
(async () => {
 assert.equal(vm.runInContext("normalizeBaseURL('https://example.com:8443/prefix')", context), 'https://example.com:8443/prefix/');
 for (const url of ['https://*/', 'https://*.example.com/', 'https://[::1]/', 'file:///tmp/a', 'https://user:pass@example.com', 'https://example.com/?x=1', 'https://example.com/#x']) {
  assert.throws(() => vm.runInContext(`normalizeBaseURL(${JSON.stringify(url)})`, context));
 }
 await vm.runInContext("sendData('api/ping/',undefined,'GET')", context);
 assert.equal(state.access, undefined);
 assert.equal(state.activeServer, 'default');
 assert.equal(state.servers.default.baseUrl, 'https://example.com/');
 assert.equal(target, 'https://example.com/api/ping/');
 assert.equal(options.redirect, 'error');
 assert.equal(options.credentials, 'include');
 assert.equal(options.headers.Authorization, undefined);
 assert.equal(state.servers.default.apiKey,undefined);
 assert.equal(state.continuousSync.checked, false);
 context.fetch = async () => ({ ok: false, status: 403 });
 await assert.rejects(vm.runInContext("sendData('api/ping/',undefined,'GET')", context), /HTTP 403/);
 context.fetch = async () => ({ ok: true, status: 200, json: async () => { throw Error('secret body'); } });
 await assert.rejects(vm.runInContext("sendData('api/ping/',undefined,'GET')", context), /sign-in page or invalid data/);
 assert.equal(vm.runInContext("buildCookieLine({domain:'.youtube.com',path:'/',secure:true,httpOnly:false,name:'test',value:'synthetic'})", context), '.youtube.com\tTRUE\t/\tTRUE\t0\ttest\tsynthetic');
 const reply = await new Promise(resolve => context.handleMessage({type:'sendCookie'}, {id:'test', url:'https://www.youtube.com/'}, resolve));
 assert.equal(reply.success, false);
 context.fetch = async () => { throw Error('secret transport detail'); };
 await assert.rejects(vm.runInContext("sendData('api/ping/',undefined,'GET')", context), /redirects are not allowed/);
 api.permissions.contains = async () => false;
 await assert.rejects(vm.runInContext("sendData('api/ping/',undefined,'GET')", context), /grant server access/);
 await assert.rejects(vm.runInContext('sendCookies({ ...stateAccess })', Object.assign(context, { stateAccess: {...state.servers.default,accountId:2} })), /Grant YouTube cookie access/);
 api.permissions.contains = async () => true;
 context.fetch = async () => ({ ok: false, status: 404 });
 assert.throws(() => vm.runInContext("buildCookieLine({domain:'.youtube.com',path:'/',name:'bad\\tname',value:'x'})", context));
 const approved = { baseUrl: 'https://approved.example.com:8443/prefix/', generation:1 };
 state.servers.default = approved;
 const events = [];
 api.permissions.contains = async permission => {
  if (permission.origins[0] !== 'https://*.youtube.com/*') assert.equal(permission.origins[0], 'https://approved.example.com/*');
  return true;
 };
 api.cookies = { getAll: async query => { assert.equal(JSON.stringify(query), '{"domain":".youtube.com","storeId":"firefox-default"}'); events.push('cookies'); return []; } };
 const tabs=require('./session-tabs.cjs')(context);
 const accountReply=(id=5,admin=true)=>({ok:true,status:200,json:async()=>({id,name:'user',can_manage_app:admin,can_administer:admin})});
 // A supporting server never needs a first-party tab, even on a failed or uncertain write.
 {
 const legacyCreate = api.tabs.create;
 let opened = 0;
 api.tabs.create = async () => { opened++; throw Error('unexpected tab'); };
 const bound = {...approved,id:'default',accountId:5};
 const proof = 'b'.repeat(64);
 const jsonReply = data => ({ok:true,status:200,json:async()=>data});
 const followPath = 'api/channel/UCabcdefghijklmnopqrstuv/follow/';
 for(const [method,path] of [['POST',followPath],['DELETE',followPath],['POST','api/channel/'],['POST','api/channel/request/'],['POST','api/download/'],['POST','api/user/logout/'],['PUT','api/appsettings/cookie/']]) {
  for(const failure of ['none','offline','denied','unknown','invalid','uncertain','forbidden']){
   let writes = 0, grants = 0;
   context.fetch = async (url, init) => {
    assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'include');
    assert.equal(init.cache,'no-store');
    assert.equal(url.includes(proof),false);
    if(url.endsWith('api/user/account/?extension=firefox')){
     if(failure==='offline')throw Error('offline');
     return jsonReply({...await accountReply().json(),firefox_writes:failure==='unknown'?2:1});
    }
    if(url===approved.baseUrl+'api/user/firefox-proof/'){
     grants++;
     assert.equal(init.method,'POST');
     assert.equal(init.headers['X-YTA-Account'],'5');
     assert.equal(init.headers['X-YTA-Operation'],method+' /'+path);
     assert.equal(init.body,undefined);
     if(failure==='denied')return {ok:false,status:403};
     return jsonReply({proof:failure==='invalid'?'bad':proof});
    }
    writes++;
    assert.equal(url,approved.baseUrl+path);
    assert.equal(init.method,method);
    assert.equal(init.headers['X-YTA-Proof'],proof);
    if(failure==='uncertain')throw Error('lost response');
    if(failure==='forbidden')return {ok:false,status:403};
    return jsonReply({done:true});
   };
   const result=context.sendData(path,undefined,method,bound);
   if(failure==='none')assert.equal((await result).done,true);
   else await assert.rejects(result);
   assert.equal(grants,['offline','unknown'].includes(failure)?0:1);
   assert.equal(writes,['none','uncertain','forbidden'].includes(failure)?1:0);
   assert.equal(opened,0);
   assert.equal(JSON.stringify(state).includes(proof),false);
  }
 }
 api.tabs.create = legacyCreate;
 }
 context.fetch = async (url, init) => { if(url.split('?')[0].endsWith('api/user/account/')) return accountReply(); events.push(init.method); assert.equal(url, 'https://approved.example.com:8443/prefix/api/appsettings/cookie/'); return {ok:true,json:async()=>({})}; };
 await context.sendCookies({...approved,id:'default',accountId:5});
 assert.deepEqual(events, ['GET', 'cookies', 'PUT']);
 assert.equal(tabs.size,0);
 let cookieChecks = 0;
 api.permissions.contains = async p => !p.permissions?.includes('cookies') || ++cookieChecks < 3;
 events.length = 0;
 await assert.rejects(context.sendCookies({...approved,id:'default',accountId:5}));
 assert.equal(cookieChecks,3);
 assert.deepEqual(events,['GET','cookies']);
 assert.equal(tabs.size,0);
 events.length = 0;
 api.permissions.contains = async () => true;
 context.fetch = async () => { state.servers.default = {...approved, baseUrl:'https://different.example.com/'}; return {ok:true,json:async()=>({})}; };
 await assert.rejects(context.sendCookies({...approved,id:'default',accountId:5}), /Connection changed/);
 assert.deepEqual(events, []);
 assert.equal(tabs.size,0);
 state.servers.default = approved;
 context.fetch=async()=>accountReply();
 api.cookies.getAll = async () => { state.servers.default = {...approved, generation:2}; return []; };
 await assert.rejects(context.sendCookies({...approved,id:'default',accountId:5}), /Connection changed/);
 state.servers.default = approved;
 api.cookies.getAll = async () => [];
 let permissionChecks = 0;
 api.permissions.contains = async () => { if (++permissionChecks === 3) state.servers.default = {...approved,baseUrl:'https://different.example.com/'}; return true; };
 context.fetch = async (url, init) => { assert.equal(init.headers.Authorization,undefined);return accountReply(); };
 await assert.rejects(context.sendCookies({...approved,id:'default',accountId:5}), /Connection changed/);
 state.servers.default = approved;
 api.permissions.contains = async () => true;
 context.fetch = async () => ({ok:false,status:503});
 await assert.rejects(context.getChannel('@test'), /HTTP 503/);
 context.fetch = async url => url.split('?')[0].endsWith('api/user/account/') ? accountReply() : ({ok:false,status:404});
 assert.equal(await context.getChannel('@test'), false);
 const missing = await new Promise(resolve => context.handleMessage({type:'unsubscribe',url:'@test'}, {id:'test',url:'https://www.youtube.com/'},resolve));
 assert.equal(missing.success,false);
 context.fetch = async () => ({ok:true,json:async()=>({detail:'secret'})});
 await assert.rejects(context.verifyConnection(), /Invalid account response/);
 api.permissions.contains = async () => true;
 let abort;
 context.setTimeout = callback => { abort = callback; return 1; };
 context.fetch = async (_url, init) => { abort(); assert.equal(init.signal.aborted, true); throw Error('aborted'); };
 await assert.rejects(vm.runInContext("sendData('api/ping/',undefined,'GET')", context), /timed out/);
 // Existing harness also exercises the fixed same-origin session boundary.
 state.servers.default = {baseUrl:'https://example.com/',generation:1};
 const fence = sender => new Promise(resolve => context.handleMessage({type:'sessionFence',accountId:2,generation:1},sender,resolve));
 for(const frameId of [0,1]) assert.equal((await fence({id:'test',frameId,tab:{id:7,cookieStoreId:'firefox-default'},url:'https://example.com/'})).success,false);
 let writes = 0;
 const page = {location:{origin:'https://example.com',pathname:'/'},document:{cookie:'csrftoken=synthetic'},URL,AbortController,setTimeout,clearTimeout,cloneInto:value=>value,
  browser:{runtime:{sendMessage:async msg=>({success:msg.type==="sessionFence"})}},
  content:{fetch:async (_url,init)=>{if(init.method!=='GET') writes++; return {ok:true,status:200,json:async()=>({id:2,name:'user',can_administer:false,can_manage_app:false})};}}};
 page.window = {AbortController};page.window.top=page.window;
 vm.createContext(page);vm.runInContext(fs.readFileSync('extension/session.js','utf8'),page);
 assert.equal((await page.archivarSession('https://example.com/','api/user/account/',undefined,'GET')).id,2);
 await assert.rejects(page.archivarSession('https://example.com/','api/appsettings/cookie/',{cookie:'never'},'PUT',2,1), /Administrator/);
 await assert.rejects(page.archivarSession('https://example.com/','api/channel/request/',{url:'@example'},'POST',3,1), /Account changed/);
 // Single videos: only POST api/download/ (administrators), GET api/video/<id>/ and GET api/download/<id>/ are allowed.
 await assert.rejects(page.archivarSession('https://example.com/','api/download/',{},'POST',2,1), /Administrator/);
 assert.equal((await page.archivarSession('https://example.com/','api/video/abcdefghijk/',undefined,'GET',2,1)).id,2);
 // The queue entry of one video may be read, nothing more of the queue.
 assert.equal((await page.archivarSession('https://example.com/','api/download/abcdefghijk/',undefined,'GET',2,1)).id,2);
 for (const [path, method] of [['api/download/','GET'],['api/download/','DELETE'],['api/download/?autostart=true','POST'],['api/download/abcdefghijk/','POST'],['api/video/abcdefghijk/','POST'],['api/video/abcdefghijk/','DELETE'],['api/video/abc/','GET'],['api/video/abcdefghijk/comments/','GET'],['api/download/abc/','GET'],['api/download/abcdefghijk/','DELETE'],['api/download/abcdefghijk/x/','GET'],['api/download/aggs/','GET'],['api/download/?filter=pending','GET']]) {
  await assert.rejects(page.archivarSession('https://example.com/',path,{},method,2,1), /not allowed/, path + ' ' + method);
 }
 await assert.rejects(page.archivarSession('https://example.com/','api/channel/',{data:[]},'POST',2,1), /Administrator/);
 const pageFetch = page.content.fetch;
 page.content.fetch = async () => { throw new TypeError('NetworkError when attempting to fetch resource.'); };
 await assert.rejects(page.archivarSession('https://example.com/','api/channel/request/',{url:'@example'},'POST',2,1), /^Error: Could not connect to server/);
 page.content.fetch = pageFetch;
 page.browser.runtime.sendMessage = async()=>({success:false});
 await assert.rejects(page.archivarSession('https://example.com/','api/channel/request/',{url:'@example'},'POST',2,1), /Account changed/);
 assert.equal(writes,0);
 // Content mutations retain intent and reject stale displayed identities.
 context.fetch=async()=>accountReply(2,false);
 const approvedBinding = {id:'default',generation:1,mode:'session',baseUrl:'https://example.com/',accountId:2};
 assert.equal((await context.boundAccess(approvedBinding,false)).accountId,2);
 context.fetch=async()=>accountReply(3);
 await assert.rejects(context.boundAccess(approvedBinding,false), /changed/);
 state.servers.default = {...state.servers.default,generation:2};
 await assert.rejects(context.boundAccess(approvedBinding,false), /changed/);
 state.servers.default = {...state.servers.default,generation:1};
 await assert.rejects(context.boundAccess(approvedBinding,false), /changed|Invalid/);
 // Earlier video messages stay unknown to YouTube pages; download needs a current binding.
 const staleDownload = await new Promise(resolve => context.handleMessage({type:'download',url:'abcdefghijk',binding:approvedBinding},{id:'test',url:'https://www.youtube.com/'},resolve));
 assert.equal(staleDownload.success,false);
 assert.match(staleDownload.value,/changed|Invalid/);
 for (const type of ['videoExists','capabilities']) {
  const refused = await new Promise(resolve => context.handleMessage({type,url:'abcdefghijk',videoId:'abcdefghijk',binding:approvedBinding},{id:'test',url:'https://www.youtube.com/'},resolve));
  assert.equal(refused.success,false);
  assert.equal(refused.value,'Request not allowed');
 }
 // A named server: the background resolves the id, reads that server and acts there only.
 state.servers = {a:{baseUrl:'https://a.example.com/',generation:1},b:{baseUrl:'https://b.example.com/',generation:2},c:{baseUrl:'https://c.example.com/',generation:3}};
 state.activeServer = 'a';
 const calls = [];
 context.fetch = async (url, init) => { calls.push([url, init.method, init.headers.Authorization]); return {ok:true,status:200,json:async()=>url.split('?')[0].endsWith('api/user/account/')?{id:5,name:'u',can_manage_app:false,can_administer:false}:{channel_id:'UCabcdefghijklmnopqrstuv',channel_followed:false}}; };
 const youtube = {id:'test',url:'https://www.youtube.com/'};
 const ask = message => new Promise(resolve => context.handleMessage(message, youtube, resolve));
 for (const [url,allowed] of [['https://m.youtube.com/watch?v=abcdefghijk',true],['https://m.youtube.com.example.com/',false],['http://m.youtube.com/',false]]) {
  const result=await new Promise(resolve=>context.handleMessage({type:'serverNames'},{id:'test',url},resolve));
  assert.equal(result.success,allowed,url);
 }
 const names = await ask({type:'serverNames'});
 assert.deepEqual(Array.from(names.value,n=>n.id),['a','b','c']);
 assert.ok(names.value.every(n=>n.accountId===5));
 calls.length=0;
 const other = await ask({type:'getChannel',channelHandle:'@example',server:'b'});
 assert.equal(other.value.binding.id,'b');
 assert.ok(calls.every(([url,,auth]) => url.startsWith('https://b.example.com/') && auth === undefined));
 calls.length = 0;
 assert.equal((await ask({type:'follow',url:'@example',binding:other.value.binding,server:'b'})).success,true);
 assert.deepEqual(calls.at(-1),['https://b.example.com/api/channel/UCabcdefghijklmnopqrstuv/follow/','POST',undefined]);
 assert.ok(calls.every(([url]) => url.startsWith('https://b.example.com/')));
 assert.equal(state.activeServer,'a');
 calls.length = 0;
 // A binding only works for the server it was given for; unknown ids never reach a server.
 assert.match((await ask({type:'follow',url:'@example',binding:other.value.binding})).value,/changed/);
 assert.match((await ask({type:'follow',url:'@example',binding:other.value.binding,server:'a'})).value,/changed/);
 for (const server of ['zzz','__proto__','toString',{}]) {
  assert.match((await ask({type:'getChannel',channelHandle:'@example',server})).value,/Unknown server/);
  assert.match((await ask({type:'follow',url:'@example',binding:other.value.binding,server})).value,/Unknown server/);
 }
 assert.equal(calls.length,0);
 assert.equal((await ask({type:'getChannel',channelHandle:'@example'})).value.binding.id,'a');
 assert.equal((await new Promise(resolve=>context.handleMessage({type:'serverNames'},{...youtube,tab:{cookieStoreId:'firefox-container-1'}},resolve))).success,false);
 // Addresses that differ only by scheme, or not at all, still get distinct names.
 const savedServers = state.servers;
 state.servers = {p:{baseUrl:'http://example.com/'},q:{baseUrl:'https://example.com/'},r:{baseUrl:'https://example.com/'},s:{baseUrl:'https://example.com/tube/'},t:{baseUrl:'https://other.example.com/'}};
 assert.equal(JSON.stringify((await ask({type:'serverNames'})).value.map(item => item.name)), JSON.stringify(['http://example.com','https://example.com (1)','https://example.com (2)','example.com/tube','other.example.com']));
 state.servers = savedServers;

 // Single videos: the named server says whether it holds the video; only administrators add one.
 let videoAdmin = true, held = false, heldAnswer;
 const videoCalls = [];
 context.fetch = async (url, init) => { videoCalls.push([url, init.method, init.headers.Authorization, init.body]); if (url.split('?')[0].endsWith('api/user/account/')) return {ok:true,status:200,json:async()=>({id:5,name:'u',can_manage_app:videoAdmin,can_administer:videoAdmin})}; if (url.includes('/api/video/')) return held ? (heldAnswer || {ok:true,status:200,json:async()=>({youtube_id:'abcdefghijk',title:'synthetic'})}) : {ok:false,status:404}; return {ok:true,status:200,json:async()=>({})}; };
 const missingVideo = await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'});
 assert.equal(missingVideo.value.link,null);
 assert.equal(missingVideo.value.can_manage_app,true);
 assert.equal(missingVideo.value.binding.id,'b');
 held = true;
 assert.equal((await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'})).value.link,'https://b.example.com/video/abcdefghijk/');
 // Only the requested video's document counts as held: empty, unrelated or other answers fail.
 for (const answer of [{ok:true,status:204},{ok:true,status:200,json:async()=>({})},{ok:true,status:200,json:async()=>({youtube_id:'zyxwvutsrqp'})},{ok:true,status:200,json:async()=>({data:[{youtube_id:'abcdefghijk'}]})},{ok:true,status:200,json:async()=>null}]) {
  heldAnswer = answer;
  const looked = await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'});
  assert.equal(looked.success,false);
  assert.equal(looked.value,'Invalid video response');
 }
 heldAnswer = undefined;
 assert.ok(videoCalls.every(([url,,auth]) => url.startsWith('https://b.example.com/') && auth === undefined));
 for (const videoId of ['abc','abcdefghij/',42]) assert.match((await ask({type:'getVideo',videoId,server:'b'})).value,/Invalid video ID/);
 assert.match((await ask({type:'getVideo',videoId:'abcdefghijk',server:'zzz'})).value,/Unknown server/);
 videoCalls.length = 0;
 assert.equal((await ask({type:'download',url:'abcdefghijk',binding:missingVideo.value.binding,server:'b'})).success,true);
 assert.deepEqual(videoCalls.at(-1),['https://b.example.com/api/download/','POST',undefined,JSON.stringify({data:[{youtube_id:'abcdefghijk',status:'pending'}]})]);
 assert.equal(state.activeServer,'a');
 videoCalls.length = 0;
 assert.match((await ask({type:'download',url:'abcdefghijk',binding:missingVideo.value.binding})).value,/changed/);
 assert.match((await ask({type:'download',url:'not a video',binding:missingVideo.value.binding,server:'b'})).value,/Invalid video ID/);
 videoAdmin = false;
 assert.match((await ask({type:'download',url:'abcdefghijk',binding:missingVideo.value.binding,server:'b'})).value,/Administrator required/);
 assert.ok(videoCalls.every(([,method]) => method === 'GET'));
 const playlistId='PLV90vMozRcH0';
 const getList={type:'getPlaylist',url:playlistId,server:'b'};
 assert.equal((await ask(getList)).value.can_manage_app,false);
 videoAdmin=true;
 const videoFetch=context.fetch;
 let subscribed=false;
 context.fetch=async (url,init)=>{
  if(url.endsWith('/api/playlist/'+playlistId+'/') && init.method==='GET'){
   return subscribed ? {ok:true,status:200,json:async()=>({playlist_id:playlistId,playlist_subscribed:true})} : {ok:false,status:404};
  }
  const response=await videoFetch(url,init);
  if(url.endsWith('/api/playlist/')) return {...response,json:async()=>({status:'PENDING',task_id:'task'})};
  return response;
 };
 const listState=(await ask(getList)).value;
 assert.equal(listState.playlist_subscribed,false);
 const addList={...getList,type:'subscribePlaylist',binding:listState.binding};
 assert.match((await ask({...addList,server:'a'})).value,/changed/);
 assert.match((await ask({...addList,url:'../channel'})).value,/Invalid playlist/);
 assert.equal((await ask(addList)).value.status,'PENDING');
 assert.deepEqual(videoCalls.at(-1),['https://b.example.com/api/playlist/','POST',undefined,JSON.stringify({data:[{playlist_id:playlistId,playlist_subscribed:true}]})]);
 subscribed=true;
 assert.equal((await ask(getList)).value.playlist_subscribed,true);
 assert.equal((await ask({...addList,type:'unsubscribePlaylist'})).success,true);
 assert.deepEqual(videoCalls.at(-1),['https://b.example.com/api/playlist/'+playlistId+'/','POST',undefined,JSON.stringify({playlist_subscribed:false})]);
 videoAdmin=false;
 assert.match((await ask(addList)).value,/Administrator required/);
 // "Add audiobook" leads an administrator of a server with audiobooks on to its add dialog.
 let audiobooksOn = true;
 const bookCalls = [];
 videoAdmin = true;
 context.fetch = async (url, init) => { bookCalls.push([url, init.method]); if (url.split('?')[0].endsWith('api/user/account/')) return {ok:true,status:200,json:async()=>({id:5,name:'u',can_manage_app:videoAdmin,can_administer:videoAdmin})}; if (url.endsWith('api/health/features/')) return {ok:true,status:200,json:async()=>({features:{audiobooks:{enabled:audiobooksOn}}})}; return {ok:true,status:200,json:async()=>({})}; };
 const playlistLink = 'https://www.youtube.com/playlist?list=PLR7yrLMHm11Xv2F';
 const book = await ask({type:'getAudiobook',url:playlistLink,server:'b'});
 assert.equal(book.value.enabled,true);
 assert.equal(book.value.link,'https://b.example.com/audiobooks/?add=' + encodeURIComponent(playlistLink));
 assert.equal(book.value.binding.id,'b');
 audiobooksOn = false;
 assert.equal((await ask({type:'getAudiobook',url:playlistLink,server:'b'})).value.link,null);
 // Users are never told about audiobooks: the feature is not even asked.
 videoAdmin = false;
 bookCalls.length = 0;
 const userBook = await ask({type:'getAudiobook',url:'https://www.youtube.com/watch?v=abcdefghijk',server:'b'});
 assert.equal(userBook.value.can_manage_app,false);
 assert.equal(userBook.value.enabled,false);
 assert.ok(!bookCalls.some(([url]) => url.includes('/api/health/features/')));
 for (const url of ['https://www.youtube.com/watch?v=abc','https://evil.example.com/playlist?list=PL1','https://www.youtube.com/playlist?list=a/b',42]) assert.match((await ask({type:'getAudiobook',url,server:'b'})).value,/Invalid audiobook link/);
 assert.ok(bookCalls.every(([,method]) => method === 'GET'));
 videoAdmin = true;
 // Labels name servers; equal names add the address, then the scheme, then a number.
 const labelled = state.servers;
 state.servers = {p:{baseUrl:'https://a.example.com/',label:'Home'},q:{baseUrl:'https://b.example.com/',label:'Home'},r:{baseUrl:'https://c.example.com/',label:'<b>Work</b>'},s:{baseUrl:'http://d.example.com/',label:'Lab'},t:{baseUrl:'https://d.example.com/',label:'Lab'},u:{baseUrl:'https://e.example.com/',label:'Same'},v:{baseUrl:'https://e.example.com/',label:'Same'},w:{baseUrl:'https://f.example.com/'},x:{baseUrl:'https://g.example.com/',label:'f.example.com'}};
 assert.equal(JSON.stringify((await ask({type:'serverNames'})).value.map(item => item.name)), JSON.stringify(['Home (a.example.com)','Home (b.example.com)','<b>Work</b>','Lab (http://d.example.com)','Lab (https://d.example.com)','Same (https://e.example.com) (1)','Same (https://e.example.com) (2)','https://f.example.com','f.example.com (g.example.com)']));
 // A label that equals a generated name still leaves every name unique.
 state.servers = {x:{baseUrl:'https://h.example.com/',label:'Home (https://a.example.com) (1)'},y:{baseUrl:'https://a.example.com/',label:'Home'},z:{baseUrl:'https://a.example.com/',label:'Home'}};
 const reserved = (await ask({type:'serverNames'})).value.map(item => item.name);
 assert.equal(JSON.stringify(reserved), JSON.stringify(['Home (https://a.example.com) (1)','Home (https://a.example.com) (1) (2)','Home (https://a.example.com) (2)']));
 assert.equal(new Set(reserved).size, 3);
 state.servers = labelled;

 // Administrators see a video waiting in the server's queue; users never read the queue.
 let queueAnswer = {ok:true,status:200,json:async()=>({youtube_id:'abcdefghijk',status:'pending'})};
 const queueCalls = [];
 videoAdmin = true;
 context.fetch = async (url, init) => { queueCalls.push([url, init.method]); if (url.split('?')[0].endsWith('api/user/account/')) return {ok:true,status:200,json:async()=>({id:5,name:'u',can_manage_app:videoAdmin,can_administer:videoAdmin})}; if (url.includes('/api/video/')) return {ok:false,status:404}; if (url.endsWith('/api/download/abcdefghijk/')) return queueAnswer; return {ok:false,status:500}; };
 assert.equal((await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'})).value.queued,true);
 assert.deepEqual(queueCalls.at(-1),['https://b.example.com/api/download/abcdefghijk/','GET']);
 for (const item of [{youtube_id:'abcdefghijk',status:'ignore'},{youtube_id:'zyxwvutsrqp',status:'pending'},null]) {
  queueAnswer = {ok:true,status:200,json:async()=>item};
  assert.equal((await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'})).value.queued,false);
 }
 queueAnswer = {ok:false,status:404};
 assert.equal((await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'})).value.queued,false);
 queueAnswer = {ok:false,status:500};
 assert.equal((await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'})).success,false);
 videoAdmin = false;
 queueCalls.length = 0;
 assert.equal((await ask({type:'getVideo',videoId:'abcdefghijk',server:'b'})).value.queued,false);
 assert.ok(!queueCalls.some(([url]) => url.includes('/api/download/')));
 // Request pending comes from the account's open requests on the server, matched by handle.
 let requestList = {ok:true,status:200,json:async()=>({data:[{url:'https://www.youtube.com/@Example',status:'pending'}]})};
 let requestAdmin = false;
 const requestCalls = [];
 context.fetch = async (url, init) => { requestCalls.push([url, init.method]); if (url.split('?')[0].endsWith('api/user/account/')) return {ok:true,status:200,json:async()=>({id:5,name:'u',can_manage_app:requestAdmin,can_administer:requestAdmin})}; if (url.endsWith('api/channel/request/')) return requestList; return {ok:false,status:404}; };
 const missingChannel = async handle => (await ask({type:'getChannel',channelHandle:handle,server:'b'})).value;
 assert.equal((await missingChannel('@example')).request_pending,true);
 assert.ok(requestCalls.some(([url, method]) => url === 'https://b.example.com/api/channel/request/' && method === 'GET'));
 for (const handle of ['@exampl','@other','@xample']) assert.equal((await missingChannel(handle)).request_pending,false,handle);
 for (const list of [{data:[{url:'https://www.youtube.com/@example',status:'approved'}]},{data:[{url:'https://www.youtube.com/@notexample',status:'pending'}]},{},null]) {
  requestList = {ok:true,status:200,json:async()=>list};
  assert.equal((await missingChannel('@example')).request_pending,false);
 }
 // A failing request list fails the lookup, so the button says Sign in or Unavailable instead of offering a second request.
 for (const status of [401,404,500]) {
  requestList = {ok:false,status};
  const failed = await ask({type:'getChannel',channelHandle:'@example',server:'b'});
  assert.equal(failed.success,false);
  assert.match(failed.value,new RegExp(`HTTP ${status}`));
 }
 requestAdmin = true;
 requestCalls.length = 0;
 assert.equal((await missingChannel('@example')).request_pending,false);
 assert.ok(!requestCalls.some(([url]) => url.endsWith('api/channel/request/')));
 // Remembered button states: one default per server and kind, entries only for other labels.
 delete state.shownStates;
 const rememberState = (server, kind, target, label, hidden = false, servers) => ask({type:'rememberState',server,kind,target,value:{label,hidden,servers}});
 const shownState = (kind, target) => ask({type:'shownState',kind,target});
 // A previous extension version may have cached the old video action.
 await rememberState('a','video','abcdefghijk','Download 1/2',false,3);
 assert.equal((await shownState('video','abcdefghijk')).value.label,'Archive 1/2');
 await rememberState('a','video','abcdefghijk','Archive');
 assert.equal(state.shownStates.items.length,0);
 assert.equal((await shownState('video','zyxwvutsrqp')).value.label,'Archive');
 // Answers that arrive together all land in the stored record.
 await Promise.all([rememberState('a','follow','@one','Unfollow'),rememberState('a','video','abcdefghijk','Open in Mediatheka'),rememberState('b','subscribe','@one','Unsubscribe')]);
 assert.equal(state.shownStates.items.length,3);
 assert.equal(JSON.stringify((await shownState('follow','@one')).value),JSON.stringify({label:'Unfollow',hidden:false,several:true}));
 // Only the active server's states are shown.
 assert.equal((await shownState('subscribe','@one')).value,null);
 for (const [label, hidden, servers] of [['Request channel',false],['Follow 0/3',false,3],['Follow',true]]) {
  assert.equal((await rememberState('a','follow','@two',label,hidden,servers)).success,true);
  assert.equal(state.shownStates.items.length,3);
  assert.equal(JSON.stringify((await shownState('follow','@three')).value),JSON.stringify({label,hidden,...(servers ? {servers} : {}),several:true}));
 }
 assert.equal((await shownState('follow','@one')).value.label,'Unfollow');
 // Back to the default, the entry goes.
 await rememberState('a','follow','@one','Request channel');
 assert.equal(state.shownStates.items.length,2);
 assert.equal((await shownState('follow','@one')).value.label,'Request channel');
 for (const [server, kind, target, label] of [['zzz','follow','@one','Unfollow'],['__proto__','follow','@one','Unfollow'],['a','channel','@one','Unfollow'],['a','follow',42,'Unfollow'],['a','follow','@'.repeat(101),'Unfollow'],['a','follow','@one','x'.repeat(41)],['a','follow','@one',undefined]]) {
  assert.equal((await rememberState(server,kind,target,label)).success,false,String(server)+kind+label);
 }
 // A count is kept with the number of servers it was made for (three here) and refused otherwise.
 const rememberCount = (label, servers) => ask({type:'rememberState',server:'a',kind:'follow',target:'@counted',value:{label,hidden:false,servers}});
 for (const servers of [undefined,2,4,'3']) assert.equal((await rememberCount('Follow 1/2',servers)).success,false,String(servers));
 assert.equal((await ask({type:'rememberState',server:'a',kind:'follow',target:'@counted',value:{label:'Unfollow',hidden:false,servers:3}})).success,false);
 assert.equal((await rememberCount('Follow 1/2',3)).success,true);
 assert.equal((await shownState('follow','@counted')).value.label,'Follow 1/2');
 // Another number of servers makes the count void.
 state.servers = {...state.servers,d:{baseUrl:'https://d.example.com/',generation:1}};
 assert.equal((await shownState('follow','@counted')).value,null);
 delete state.servers.d;
 assert.equal((await shownState('follow','@counted')).value.label,'Follow 1/2');
 // At most 500 entries; the oldest leaves first.
 for (let index = 0; index < 501; index++) await rememberState('b','video',String(index).padStart(11,'0'),'Added to queue');
 assert.equal(state.shownStates.items.length,500);
 assert.ok(!state.shownStates.items.some(([key]) => key.includes('abcdefghijk')));
 assert.ok(state.shownStates.items.some(([key]) => key.includes('00000000500')));
 // Removing a server takes its remembered states along, and every count with them.
 await rememberState('a','follow','@kept','Unfollow');
 await rememberCount('Follow 1/2',3);
 await ask({type:'rememberState',server:'a',kind:'subscribe',target:'@counted',value:{label:'Subscribe 0/3',hidden:false,servers:3}});
 assert.equal(state.shownStates.defaults['a subscribe'].servers,3);
 api.permissions.remove = async () => true;
 const removedB = await new Promise(resolve => context.handleMessage({type:'removeServer',id:'b'},{id:'test',url:'moz-extension://test/settings.html'},resolve));
 assert.equal(removedB.success,true);
 assert.ok(state.shownStates.items.every(([key]) => JSON.parse(key)[0] !== 'b'));
 assert.ok(Object.keys(state.shownStates.defaults).every(key => !key.startsWith('b ')));
 assert.ok(Object.keys(state.shownStates.defaults).includes('a follow'));
 assert.ok(!Object.keys(state.shownStates.defaults).includes('a subscribe'));
 assert.equal(JSON.stringify(state.shownStates.items.map(([key]) => key)),JSON.stringify([JSON.stringify(['a','follow','@kept'])]));
 // A click on Sign in opens the extension's settings.
 let settingsOpened = 0;
 api.runtime.openOptionsPage = async () => { settingsOpened++; };
 assert.equal((await ask({type:'openSettings'})).success,true);
 assert.equal(settingsOpened,1);
 state.servers = labelled;
 state.activeServer = 'a';
 // Saving a server also drops every count.
 await rememberCount('Follow 1/2',3);
 const savedA = await new Promise(resolve => context.handleMessage({type:'saveServer',server:{id:'a',baseUrl:'https://a.example.com/',generation:state.servers.a.generation,label:'A'}},{id:'test',url:'moz-extension://test/settings.html'},resolve));
 assert.equal(savedA.success,true,savedA.value);
 assert.ok(state.shownStates.items.every(([,item]) => item.servers === undefined));
 assert.ok(state.shownStates.items.some(([key]) => key.includes('@kept')));
 // A state that arrives while its server is being removed is refused, not written afterwards.
 state.servers = labelled;
 const removingC = new Promise(resolve => context.handleMessage({type:'removeServer',id:'c'},{id:'test',url:'moz-extension://test/settings.html'},resolve));
 const lateC = rememberState('c','follow','@late','Unfollow');
 assert.equal((await removingC).success,true);
 assert.equal((await lateC).success,false);
 assert.ok(state.shownStates.items.every(([key]) => JSON.parse(key)[0] !== 'c'));
 state.servers = labelled;
 state.activeServer = 'a';

 // The content script, run against a small fake DOM with deferred background answers.
 const source = fs.readFileSync('extension/script.js','utf8');
 const flush = () => new Promise(resolve => setImmediate(resolve));
 const menuDom = {activeElement:null,querySelectorAll:()=>[],location:{href:'https://www.youtube.com/@example'},documentElement:{clientWidth:400,clientHeight:300,dark:false,hasAttribute(name){return name==='dark'&&this.dark;}}};
 const node = () => { const item = {dataset:{},style:{},children:[],handlers:{},parentElement:null,isConnected:true,text:'',get textContent(){return this.text;},set textContent(value){this.text=value;this.children=[];},offsetWidth:260,offsetHeight:120,scrollWidth:0,clientWidth:0,
  append(...items){for(const item of items){if(item.isFragment){this.append(...item.children);item.children=[];continue;}item.parentElement=this;this.children.push(item);}},appendChild(item){this.append(item);},
  replaceChildren(...items){this.children=[];this.append(...items);},
  remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(item=>item!==this);this.parentElement=null;},
  setAttribute(key,value){this[key]=String(value);if(key==='data-id')this.dataset.id=value;},getAttribute(key){return this[key];},
  replaceWith(item){const parent=this.parentElement;parent.children[parent.children.indexOf(this)]=item;item.parentElement=parent;this.parentElement=null;this.isConnected=false;},
  removeAttribute(key){delete this[key];},hasAttribute(key){return Object.hasOwn(this,key);},
  contains(other){while(other){if(other===this)return true;other=other.parentElement;}return false;},
  attachShadow(options){const root=node();root.mode=options.mode;root.activeElement=null;root.isShadowRoot=true;this.shadowMode=options.mode;shadows.set(this,root);return root;},
  addEventListener(key,handler){(this.handlers[key]||=[]).push(handler);},
  removeEventListener(key,handler){this.handlers[key]=(this.handlers[key]||[]).filter(item=>item!==handler);},
  fire(key,event={}){for(const handler of this.handlers[key]||[])handler({preventDefault(){},stopPropagation(){},...event});},
  focus(){let top=this;while(top.parentElement)top=top.parentElement;if(top.isShadowRoot)top.activeElement=this;else menuDom.activeElement=this;this.fire('focus');},
  querySelector(selector){const part=/^\[data-part="(\w+)"\]$/.exec(selector)?.[1];const walk=element=>{for(const child of element.children){if(child.dataset.part===part)return child;const found=walk(child);if(found)return found;}return null;};return part?walk(this):null;},
  getBoundingClientRect:()=>({top:64,bottom:100,left:20})};
  item.classList = {add(name){item.className=name;}};
  return item; };
 // Only the test peeks into closed shadow roots; page scripts get no reference to them.
 const shadows = new WeakMap();
 Object.assign(menuDom,node(),{createElement:tag=>Object.assign(node(),{tagName:tag.toUpperCase()}),createElementNS:node,createDocumentFragment:()=>Object.assign(node(),{isFragment:true}),body:node()});
 // Button states shown and remembered go to their own lists; everything else waits for the test.
 const menuMessages = [], shownAsks = [], remembered = [];
 let storageChanged;
 const menuApi = {runtime:{sendMessage:message=>new Promise(resolve=>{if(message.type==='rememberState'){remembered.push(message);resolve({success:true,value:null});}else if(message.type==='shownState')shownAsks.push({message,resolve});else menuMessages.push({message,resolve});})},storage:{onChanged:{addListener(listener){storageChanged=listener;}}}};
 const menuWindow = Object.assign(node(),{setInterval(){},location:menuDom.location,scrollX:0,scrollY:0});
 const frames = [];
 const runFrames = () => { for (const frame of frames.splice(0)) frame(); };
 const observers = [];
 const menuUi = vm.createContext({chrome:menuApi,browser:menuApi,document:menuDom,window:menuWindow,URL,URLSearchParams,console,setTimeout,clearTimeout,requestAnimationFrame:callback=>frames.push(callback),MutationObserver:class{constructor(callback){observers.push(callback);}observe(){}}});
 vm.runInContext(source,menuUi);
 const take = (type, server) => { const index = menuMessages.findIndex(item => item.message.type === type && item.message.server === server); assert.ok(index >= 0, type + ' ' + server); return menuMessages.splice(index,1)[0]; };
 const answer = (type, reply) => { for (const item of menuMessages.filter(entry => entry.message.type === type)) { menuMessages.splice(menuMessages.indexOf(item),1); item.resolve(typeof reply === 'function' ? reply(item.message) : reply); } };
 const ok = value => ({success:true,value});
 // Unanswered lookups would stay shared; answer them as failed before going on.
 const drop = async () => { for (const item of menuMessages.splice(0)) item.resolve({success:false,value:'Server returned HTTP 500: Server failure'}); await flush(); };
 const types = () => menuMessages.map(item => item.message.type);
 const said = element => element['aria-label'];
 const icons = vm.runInContext('icons',menuUi);
 const iconOf = button => button.children[0].children[0].d;
 const trusted = {isTrusted:true};
 const bindingA = {id:'a',generation:1,mode:'token',baseUrl:'https://a.example.com/',accountId:5};
 const bindingB = {...bindingA,id:'b',generation:2,baseUrl:'https://b.example.com/'};
 const bindingC = {...bindingA,id:'c',generation:3,baseUrl:'https://c.example.com/'};
 const user = (extra = {}) => ({can_manage_app:false,can_administer:false,channel_followed:false,binding:bindingA,...extra});
 const admin = (extra = {}) => ({can_manage_app:true,can_administer:true,channel_followed:false,channel_subscribed:false,binding:bindingA,...extra});
 take('serverNames').resolve(ok([{id:'a',name:'a.example.com',active:true}]));await flush();

 // Two channel buttons, Follow and Subscribe, each in its own 40px pill.
 const header = node(), container = node(), handleLink = Object.assign(node(),{tagName:'A'});
 handleLink.setAttribute('href','/@example'); header.append(handleLink, container);
 container.appendChild(menuUi.buildChannelButton(container));
 assert.equal(container.children.length,2);
 const [followDiv, subscribeDiv] = container.children;
 const [follow] = followDiv.children, [subscribe] = subscribeDiv.children;
 assert.deepEqual([follow.tagName,follow['data-type'],subscribe['data-type']],['BUTTON','follow','subscribe']);
 assert.equal(follow.dataset.id,'@example');
 assert.equal(followDiv.className,'archive-channel-button');
 assert.equal(followDiv.style.height,'40px');
 assert.equal(follow.style.padding,'0 16px');
 // Nothing shows before the server answers; Follow and Subscribe share one lookup.
 assert.deepEqual([followDiv.style.display,subscribeDiv.style.display],['none','none']);
 assert.deepEqual(types(),['getChannel']);
 assert.equal(menuMessages[0].message.channelHandle,'@example');
 assert.deepEqual(shownAsks.splice(0).map(item => [item.message.kind,item.message.target]),[['follow','@example'],['subscribe','@example']]);
 take('getChannel').resolve(ok(user()));await flush();
 // A user follows; Subscribe is the administrators' and stays out.
 assert.deepEqual([followDiv.style.display,subscribeDiv.style.display],['flex','none']);
 assert.equal(said(follow),'Follow');
 assert.equal(follow['aria-busy'],undefined);
 assert.equal(follow.style.opacity,'');
 // An icon per meaning and the text; the full label is the accessible name; no chevron with one server.
 assert.equal(follow.children.length,2);
 assert.equal(iconOf(follow),icons.follow);
 assert.equal(follow.children[0]['aria-hidden'],'true');
 assert.equal(follow.children[1].textContent,'Follow');
 assert.equal(follow['aria-haspopup'],undefined);
 assert.deepEqual(remembered.splice(0).map(item => [item.server,item.kind,item.target,item.value.label,item.value.hidden]),[['a','follow','@example','Follow',false],['a','subscribe','@example','Unavailable',true]]);
 // Hover and press shade the pill only while a click does something.
 follow.fire('mouseenter');assert.equal(followDiv.style.backgroundColor,'#154fa3');assert.equal(follow.style.cursor,'pointer');
 follow.fire('mousedown');assert.equal(followDiv.style.backgroundColor,'#114187');
 follow.fire('mouseleave');assert.equal(followDiv.style.backgroundColor,'#195dc0');
 // A click acts; while it waits the label stays, the pill dims and a second click sends nothing.
 follow.fire('click',{isTrusted:false});
 assert.equal(menuMessages.length,0);
 follow.fire('click',trusted);
 assert.equal(JSON.stringify(menuMessages[0].message),JSON.stringify({type:'follow',url:'@example',binding:bindingA}));
 assert.deepEqual([said(follow),follow['aria-busy'],follow.style.opacity],['Follow','true','0.6']);
 follow.fire('click',trusted);
 assert.equal(menuMessages.length,1);
 // A lookup started before the action finishes does not serve the checks after it.
 menuUi.checkPill(subscribe);
 const beforeFollow = take('getChannel');
 take('follow').resolve(ok({}));await flush();
 // Afterwards both channel buttons ask again, with one shared lookup.
 assert.deepEqual(types(),['getChannel']);
 take('getChannel').resolve(ok(user({channel_followed:true})));await flush();
 beforeFollow.resolve(ok(user()));await flush();
 assert.deepEqual([said(follow),follow['aria-busy'],follow.style.opacity],['Unfollow',undefined,'']);
 assert.equal(iconOf(follow),icons.following);
 // Administrators subscribe; Follow stays out while the server lacks the channel.
 menuUi.checkPill(follow);menuUi.checkPill(subscribe);
 assert.deepEqual(types(),['getChannel']);
 take('getChannel').resolve(ok(admin({channel_missing:true})));await flush();
 assert.deepEqual([followDiv.style.display,subscribeDiv.style.display],['none','flex']);
 assert.equal(said(subscribe),'Subscribe');
 assert.equal(iconOf(subscribe),icons.subscribe);
 subscribe.fire('click',trusted);
 const subscribing = take('adminSubscribe');
 assert.equal(subscribing.message.url,'@example');
 subscribing.resolve(ok({}));await flush();
 assert.deepEqual(types(),['getChannel']);
 take('getChannel').resolve(ok(admin({channel_subscribed:true,channel_followed:true})));await flush();
 assert.deepEqual([followDiv.style.display,said(follow),said(subscribe)],['flex','Unfollow','Unsubscribe']);
 assert.equal(iconOf(subscribe),icons.subscribed);
 // A user asks for a channel the server lacks; the request stays pending and offers nothing more.
 menuUi.checkPill(follow);menuUi.checkPill(subscribe);
 take('getChannel').resolve(ok(user({channel_missing:true})));await flush();
 assert.deepEqual([said(follow),subscribeDiv.style.display],['Request channel','none']);
 remembered.length = 0;
 follow.fire('click',trusted);
 take('request').resolve(ok({result:'created'}));await flush();
 assert.equal(said(follow),'Request pending');
 assert.equal(iconOf(follow),icons.waiting);
 assert.deepEqual(remembered.map(item => item.value.label),['Request pending']);
 answer('getChannel',ok(user({channel_missing:true})));await flush();
 assert.equal(said(follow),'Request pending');
 follow.fire('mouseenter');
 assert.equal(followDiv.style.backgroundColor,'#195dc0');
 assert.equal(follow.style.cursor,'default');
 follow.fire('click',trusted);
 assert.equal(menuMessages.length,0);
 // Every later answer comes from the server: a rejected request offers the request again.
 menuUi.checkPill(follow);
 take('getChannel').resolve(ok(user({channel_missing:true})));await flush();
 assert.equal(said(follow),'Request channel');
 menuUi.checkPill(follow);
 take('getChannel').resolve(ok(user({channel_missing:true,request_pending:true})));await flush();
 assert.equal(said(follow),'Request pending');
 // The server's own record says so on the next visit.
 assert.equal(menuUi.followState({can_manage_app:false,channel_missing:true,request_pending:true}).label,'Request pending');
 assert.equal(menuUi.followState({can_manage_app:true,channel_missing:true,request_pending:true}).hidden,true);
 // Errors: Sign in opens the extension's settings, Unavailable asks again.
 menuUi.checkPill(follow);
 take('getChannel').resolve({success:false,value:'Server returned HTTP 403: Session expired or action forbidden; sign in again'});await flush();
 assert.deepEqual([said(follow),followDiv.style.display,iconOf(follow)],['Sign in','none',icons.signin]);
 follow.fire('mouseenter');assert.equal(followDiv.style.backgroundColor,'#154fa3');
 follow.fire('click',trusted);
 assert.deepEqual(types(),['openSettings']);
 take('openSettings').resolve(ok(null));
 menuUi.checkPill(follow);
 take('getChannel').resolve({success:false,value:'Could not connect to server (redirects are not allowed)'});await flush();
 assert.deepEqual([said(follow),iconOf(follow)],['Unavailable',icons.trouble]);
 follow.fire('click',trusted);
 assert.deepEqual(types(),['getChannel']);
 take('getChannel').resolve(ok(user({channel_followed:true})));await flush();
 assert.equal(said(follow),'Unfollow');
 for (const [message, reason] of [['Account changed; sign in and choose Use this tab again','Sign in'],['Session unavailable; reopen Mediatheka and sign in','Sign in'],['Server returned HTTP 401: Session expired; sign in again','Sign in'],['Administrator required','Unavailable'],['Reopen the saved Mediatheka tab','Unavailable'],['Server returned HTTP 500: Server failure','Unavailable']]) {
  assert.equal(menuUi.unavailableReason(message),reason,message);
 }
 // A failed action says Unavailable or Sign in, and the next click resolves it.
 follow.fire('click',trusted);
 take('unfollow').resolve({success:false,value:'Server returned HTTP 500: Server failure'});await flush();
 assert.deepEqual([said(follow),follow['aria-busy'],follow.style.outline,menuMessages.length],['Unavailable',undefined,undefined,0]);
 follow.fire('click',trusted);
 assert.deepEqual(types(),['getChannel']);
 take('getChannel').resolve(ok(user({channel_followed:true})));await flush();
 assert.equal(said(follow),'Unfollow');
 follow.fire('click',trusted);
 take('unfollow').resolve({success:false,value:'Account changed; refresh the buttons'});await flush();
 take('serverNames').resolve(ok([]));await flush();
 assert.deepEqual([followDiv.style.display,subscribeDiv.style.display],['none','none']);
 menuUi.refreshServers([{id:'a',active:true,name:'a.example.com'}]);await flush();
 answer('getChannel',ok(user({channel_followed:true})));await flush();
 // A remembered state shows at once and undimmed, and cannot act until the server answers.
 const header3 = node(), container3 = node(), link3 = Object.assign(node(),{tagName:'A'});
 link3.setAttribute('href','/@remembered'); header3.append(link3, container3);
 container3.appendChild(menuUi.buildChannelButton(container3));
 const [rememberedFollowDiv, rememberedSubscribeDiv] = container3.children;
 const rememberedFollow = rememberedFollowDiv.children[0];
 shownAsks[0].resolve(ok({scope:menuUi.accountScope(),label:'Unfollow',hidden:false,several:false}));
 shownAsks[1].resolve(ok({scope:menuUi.accountScope(),label:'Unavailable',hidden:true,several:false}));
 shownAsks.length = 0;await flush();
 assert.deepEqual([rememberedFollowDiv.style.display,rememberedSubscribeDiv.style.display,said(rememberedFollow),rememberedFollow['aria-busy']],['flex','none','Unfollow',undefined]);
 rememberedFollow.fire('click',trusted);
 assert.deepEqual(types(),['getChannel']);
 take('getChannel').resolve(ok(user()));await flush();
 assert.equal(said(rememberedFollow),'Follow');
 // The Archive button: only for a video the server lacks and to administrators.
 menuDom.location.href = 'https://www.youtube.com/watch?v=abcdefghijk';
 const videoRow = node(), videoDiv = menuUi.buildVideoButton('abcdefghijk'); videoRow.append(videoDiv);
 const [video] = videoDiv.children;
 assert.deepEqual([videoDiv.className,videoDiv.style.display,video['data-type'],video.dataset.id],['archive-video-button','none','video','abcdefghijk']);
 take('getVideo').resolve(ok({can_manage_app:false,link:null,queued:false,binding:bindingA}));await flush();
 assert.equal(videoDiv.style.display,'none');
 // A remembered state that arrives after the answer no longer applies.
 shownAsks.splice(0)[0].resolve(ok({scope:menuUi.accountScope(),label:'Archive',hidden:false,several:false}));await flush();
 assert.equal(videoDiv.style.display,'none');
 menuUi.checkPill(video);
 take('getVideo').resolve(ok({can_manage_app:true,link:null,queued:false,binding:bindingA}));await flush();
 assert.deepEqual([videoDiv.style.display,said(video),iconOf(video)],['flex','Archive',icons.archive]);
 video.fire('click',trusted);
 const download = take('download');
 assert.equal(JSON.stringify(download.message),JSON.stringify({type:'download',url:'abcdefghijk',binding:bindingA}));
 assert.deepEqual([said(video),video['aria-busy']],['Archive','true']);
 remembered.length = 0;
 download.resolve(ok({}));await flush();
 assert.deepEqual([said(video),video['aria-busy'],iconOf(video)],['Added to queue',undefined,icons.waiting]);
 assert.deepEqual(remembered.map(item => item.value.label),['Added to queue']);
 video.fire('click',trusted);
 assert.equal(menuMessages.length,0);
 // The server's queue says the same on a later visit.
 assert.equal(menuUi.videoState({can_manage_app:true,link:null,queued:true}).label,'Added to queue');
 assert.equal(menuUi.videoState({can_manage_app:false,link:null,queued:false}).hidden,true);
 // A held video opens on the server, for users too.
 menuUi.checkPill(video);
 take('getVideo').resolve(ok({can_manage_app:false,link:'https://a.example.com/video/abcdefghijk/',queued:false,binding:bindingA}));await flush();
 assert.deepEqual([said(video),iconOf(video)],['Open in Mediatheka',icons.open]);
 const opened = [];
 menuWindow.open = (...args) => opened.push(args);
 video.fire('click',trusted);
 assert.deepEqual(opened,[['https://a.example.com/video/abcdefghijk/','_blank','noopener']]);
 assert.equal(menuMessages.length,0);
 // Once YouTube shows another video the button refuses to act.
 menuDom.location.href = 'https://www.youtube.com/watch?v=zyxwvutsrqp';
 video.fire('click',trusted);
 assert.equal(opened.length,1);
 menuDom.location.href = 'https://www.youtube.com/watch?v=abcdefghijk';
 // Collapsed rows keep the icons and drop the text; the accessible name stays whole.
 runFrames();
 container.scrollWidth = 500; container.clientWidth = 300;
 menuUi.fitSoon();runFrames();
 assert.deepEqual([follow.children[1].style.display,subscribe.children[1].style.display,said(follow)],['none','none','Unfollow']);
 container.scrollWidth = 300;
 menuWindow.fire('resize');runFrames();
 assert.equal(follow.children[1].style.display,'');
 rememberedFollow.isConnected = false; rememberedSubscribeDiv.children[0].isConnected = false;

 // While the server list is read again, buttons wait for it; a lookup from before serves no new check.
 menuUi.checkPill(follow);
 const beforeRefresh = take('getChannel');
 storageChanged({activeServer:{}},'local');
 const header4 = node(), container4 = node(), link4 = Object.assign(node(),{tagName:'A'});
 link4.setAttribute('href','/@waiting'); header4.append(link4, container4);
 container4.appendChild(menuUi.buildChannelButton(container4));
 assert.deepEqual(types(),['serverNames']);
 // A remembered state still shows at once.
 shownAsks[0].resolve(ok({scope:menuUi.accountScope(),label:'Unfollow',hidden:false,several:false}));
 shownAsks.length = 0;await flush();
 assert.equal(container4.children[0].style.display,'none');
 take('serverNames').resolve(ok([{id:'a',name:'a.example.com',active:true}]));await flush();
 assert.deepEqual(menuMessages.map(item => [item.message.type,item.message.channelHandle]).sort(),[['getChannel','@example'],['getChannel','@waiting'],['getVideo',undefined]]);
 // The old answer arriving now neither shows nor ends the sharing of the new lookup.
 beforeRefresh.resolve(ok(user()));await flush();
 menuUi.checkPill(follow);
 assert.equal(menuMessages.length,3);
 answer('getChannel',ok(user({channel_followed:true})));
 answer('getVideo',ok({can_manage_app:true,link:null,queued:false,binding:bindingA}));await flush();
 assert.deepEqual([said(follow),said(container4.children[0].children[0])],['Unfollow','Unfollow']);
 for (const div of container4.children) div.children[0].isConnected = false;
 // Several servers: a late answer for the earlier lookup does not count.
 menuUi.checkPill(follow);
 const lateSingle = take('getChannel');
 storageChanged({unrelated:{}},'local');
 assert.equal(menuMessages.length,0);
 storageChanged({servers:{}},'local');
 assert.deepEqual(types(),['serverNames']);
 take('serverNames').resolve(ok([{id:'a',name:'a.example.com',active:true},{id:'b',name:'b.example.com',active:false},{id:'c',name:'c.example.com',active:false}]));await flush();
 // One lookup per server and button, shared by Follow and Subscribe.
 assert.deepEqual(menuMessages.map(item => [item.message.type,item.message.server]),[['getChannel','a'],['getChannel','b'],['getChannel','c'],['getVideo','a'],['getVideo','b'],['getVideo','c']]);
 take('getChannel','a').resolve(ok(admin({channel_subscribed:true})));
 take('getChannel','b').resolve(ok(user({channel_followed:true,binding:bindingB})));
 take('getChannel','c').resolve({success:false,value:'Could not connect to server'});
 take('getVideo','a').resolve(ok({can_manage_app:true,link:'https://a.example.com/video/abcdefghijk/',queued:false,binding:bindingA}));
 take('getVideo','b').resolve(ok({can_manage_app:false,link:null,queued:false,binding:bindingB}));
 take('getVideo','c').resolve(ok({can_manage_app:true,link:null,queued:false,binding:bindingC}));
 remembered.length = 0;
 await flush();
 lateSingle.resolve(ok(user()));await flush();
 // Each button counts the servers where this is already so among those that offer it.
 assert.deepEqual([said(follow),said(subscribe),said(video)],['Follow 1/2','Subscribe 1/1','Archive 1/2']);
 assert.deepEqual(follow.children.map(child => child.textContent),['','Follow','1/2','']);
 assert.equal(follow.children[3].children[0].d,'m6 9 6 6 6-6');
 assert.deepEqual([follow['aria-haspopup'],follow['aria-expanded']],['menu','false']);
 assert.equal(follow.title,'Followed on 1 of 2 servers. Opens the list of servers.');
 assert.deepEqual(remembered.map(item => [item.server,item.kind,item.value.label,item.value.servers]),[['a','follow','Follow 1/2',3],['a','subscribe','Subscribe 1/1',3],['a','video','Archive 1/2',3]]);
 // A remembered count made for another number of servers is not shown.
 const header5 = node(), container5 = node(), link5 = Object.assign(node(),{tagName:'A'});
 link5.setAttribute('href','/@counted'); header5.append(link5, container5);
 container5.appendChild(menuUi.buildChannelButton(container5));
 shownAsks[0].resolve(ok({scope:menuUi.accountScope(),label:'Follow 2/4',hidden:false,several:true,servers:4}));
 shownAsks[1].resolve(ok({scope:menuUi.accountScope(),label:'Subscribe 1/3',hidden:false,several:true,servers:3}));
 shownAsks.length = 0;await flush();
 assert.deepEqual(container5.children.map(div => div.style.display),['none','flex']);
 assert.equal(said(container5.children[1].children[0]),'Subscribe 1/3');
 answer('getChannel',message => ok(user({binding:{...bindingA,id:message.server}})));await flush();
 for (const div of container5.children) div.children[0].isConnected = false;
 remembered.length = 0;
 // A button no server offers stays out; when no server answers it says why.
 menuUi.checkPill(subscribe);
 answer('getChannel',message => ok(user({binding:{...bindingA,id:message.server}})));await flush();
 assert.equal(subscribeDiv.style.display,'none');
 menuUi.checkPill(subscribe);
 answer('getChannel',{success:false,value:'Server returned HTTP 403: Session expired or action forbidden; sign in again'});await flush();
 assert.equal(subscribeDiv.style.display,'none');
 menuUi.checkPill(subscribe);
 answer('getChannel',message => ok(admin({binding:{...bindingA,id:message.server}})));await flush();
 assert.equal(said(subscribe),'Subscribe 0/3');
 // Unfollowing in the archive while YouTube is hidden must update the visible count.
 menuDom.visibilityState = 'hidden';
 menuDom.fire('visibilitychange',trusted);
 assert.deepEqual(types(),[]);
 menuDom.visibilityState = 'visible';
 menuDom.fire('visibilitychange',trusted);await flush();
 take('serverNames').resolve(ok([{id:'a',active:true,name:'a.example.com'},{id:'b',active:false,name:'b.example.com'},{id:'c',active:false,name:'c.example.com'}]));await flush();
 answer('getVideo',message=>ok({can_manage_app:true,link:null,queued:false,binding:{...bindingA,id:message.server}}));
 assert.deepEqual(types(),['getChannel','getChannel','getChannel']);
 take('getChannel','a').resolve(ok(admin()));
 take('getChannel','b').resolve({success:false,value:'Could not connect to server'});
 take('getChannel','c').resolve({success:false,value:'Could not connect to server'});
 await flush();
 assert.equal(said(follow),'Follow 0/1');
 // The button opens the server menu in a closed shadow root.
 let pillRect = {top:64,bottom:100,left:20};
 followDiv.getBoundingClientRect = () => pillRect;
 follow.fire('click',{isTrusted:false});
 assert.equal(menuDom.body.children.length,0);
 follow.fire('click',trusted);
 const [host] = menuDom.body.children;
 assert.equal(host.shadowMode,'closed');
 assert.equal(host.children.length,0);
 const root = shadows.get(host);
 const [menu] = root.children;
 assert.deepEqual([menu.role,follow['aria-expanded'],menu.style.backgroundColor,host.style.left,host.style.top],['menu','true','#fff','20px','104px']);
 const entries = menu.children;
 assert.equal(entries.length,3);
 assert.ok(entries.every(entry => entry.tagName === 'BUTTON' && entry.role === 'menuitem'));
 assert.equal(root.activeElement,entries[0]);
 assert.deepEqual(menuMessages.map(item => [item.message.type,item.message.server,item.message.channelHandle]),[['getChannel','a','@example'],['getChannel','b','@example'],['getChannel','c','@example']]);
 // A waiting entry keeps its place, dimmed.
 assert.equal(entries[0].children[1]['aria-busy'],'true');
 take('getChannel','a').resolve(ok(admin()));
 take('getChannel','b').resolve(ok(user({channel_followed:true,binding:bindingB})));
 take('getChannel','c').resolve({success:false,value:'Sign in and choose Use this tab first.'});
 await flush();
 assert.deepEqual(entries.map(entry => [entry['aria-label'],entry['aria-disabled']]),[['a.example.com: Follow','false'],['b.example.com: Unfollow','false'],['c.example.com: Sign in','false']]);
 assert.equal(entries[0].children[1]['aria-busy'],undefined);
 assert.equal(said(follow),'Follow 1/2');
 for (const element of [follow, host]) assert.ok(!Object.values(element).some(value => typeof value === 'string' && /example\.com/.test(value)));
 // Rows mark on hover, not after a click; the reset colour is transparent, not the browser's grey.
 entries[1].fire('mouseenter');assert.equal(entries[1].style.backgroundColor,'#195dc01f');
 entries[1].fire('mouseleave');assert.equal(entries[1].style.backgroundColor,'transparent');
 // Arrow keys move between entries and mark them.
 menu.fire('keydown',{key:'ArrowDown'});
 assert.equal(root.activeElement,entries[1]);
 assert.equal(entries[1].style.backgroundColor,'#195dc01f');
 menu.fire('keydown',{key:'ArrowUp'});menu.fire('keydown',{key:'ArrowUp'});
 assert.equal(root.activeElement,entries[2]);
 // An entry acts on its own server; the pills then recheck every server, sharing lookups.
 entries[1].fire('click',{isTrusted:false});
 assert.equal(menuMessages.length,0);
 entries[1].fire('click',trusted);
 assert.equal(entries[1].style.backgroundColor,'transparent');
 const chosen = take('unfollow','b');
 assert.equal(JSON.stringify(chosen.message),JSON.stringify({type:'unfollow',url:'@example',binding:bindingB,server:'b'}));
 assert.deepEqual([entries[1]['aria-label'],entries[1].children[1]['aria-busy'],entries[1].children[1].style.opacity],['b.example.com: Unfollow','true','0.6']);
 entries[1].fire('click',trusted);
 assert.equal(menuMessages.length,0);
 menuUi.checkPill(subscribe);
 const beforeUnfollow = menuMessages.splice(0);
 chosen.resolve(ok({}));await flush();
 assert.deepEqual(menuMessages.map(item => [item.message.type,item.message.server]),[['getChannel','b'],['getChannel','a'],['getChannel','c']]);
 take('getChannel','a').resolve(ok(admin()));
 take('getChannel','b').resolve(ok(user({binding:bindingB})));
 take('getChannel','c').resolve({success:false,value:'Could not connect to server'});
 await flush();
 for (const item of beforeUnfollow) item.resolve(ok(user({channel_followed:true,binding:bindingB})));
 await flush();
 assert.equal(entries[1]['aria-label'],'b.example.com: Follow');
 assert.deepEqual([said(follow),said(subscribe)],['Follow 0/2','Subscribe 0/1']);
 // A failed action becomes Unavailable or Sign in, and the next click resolves it.
 entries[0].fire('click',trusted);
 take('follow','a').resolve({success:false,value:'Server returned HTTP 500: Server failure'});await flush();
 answer('getChannel',message => ok(admin({binding:{...bindingA,id:message.server}})));await flush();
 assert.deepEqual([entries[0]['aria-label'],entries[0]['aria-disabled']],['a.example.com: Unavailable','false']);
 entries[0].fire('click',trusted);
 assert.deepEqual(menuMessages.map(item => [item.message.type,item.message.server]),[['getChannel','a']]);
 take('getChannel','a').resolve(ok(admin()));await flush();
 entries[0].fire('click',trusted);
 take('follow','a').resolve({success:false,value:'Account changed; sign in and choose Use this tab again'});await flush();
 answer('getChannel',message => ok(admin({binding:{...bindingA,id:message.server}})));await flush();
 assert.equal(entries[0]['aria-label'],'a.example.com: Sign in');
 // Sign in closes the menu and opens the extension's settings.
 entries[2].fire('click',trusted);
 assert.deepEqual(types(),['openSettings']);
 take('openSettings').resolve(ok(null));
 assert.equal(menuDom.body.children.length,0);
 assert.equal(follow['aria-expanded'],'false');
 // Escape closes and returns focus; a click outside closes too.
 follow.fire('click',trusted);
 await drop();
 shadows.get(menuDom.body.children[0]).children[0].fire('keydown',{key:'Escape'});
 assert.equal(menuDom.body.children.length,0);
 assert.equal(menuDom.activeElement,follow);
 follow.fire('click',trusted);
 await drop();
 const host2 = menuDom.body.children[0];
 menuDom.fire('mousedown',{composedPath:()=>[host2,menuDom.body,menuDom]});
 assert.equal(menuDom.body.children.length,1);
 menuDom.fire('mousedown',{composedPath:()=>[node(),menuDom.body,menuDom]});
 assert.equal(menuDom.body.children.length,0);
 assert.equal((menuDom.handlers.mousedown||[]).length,0);
 // Resizing the window closes the menu and removes its listener.
 const resizeHandlers = (menuWindow.handlers.resize||[]).length;
 follow.fire('click',trusted);
 await drop();
 menuWindow.fire('resize',{target:menuWindow});
 assert.equal(menuDom.body.children.length,0);
 assert.equal((menuWindow.handlers.resize||[]).length,resizeHandlers);
 // A queued subscription first answers with the old state. Only the chosen server needs another read.
 subscribeDiv.getBoundingClientRect = () => pillRect;
 subscribe.fire('click',trusted);
 const subscriptionMenu=shadows.get(menuDom.body.children[0]).children[0];
 const row=subscriptionMenu.children[1];
 const channelReply=m=>ok(admin({binding:{a:bindingA,b:bindingB,c:bindingC}[m.server]}));
 answer('getChannel',channelReply);await flush();
 row.fire('click',trusted);
 const subscribeJob=take('adminSubscribe','b');
 const retries=[];
 menuUi.setTimeout=(fn,ms)=>retries.push({fn,ms});
 subscribeJob.resolve(ok({}));await flush();
 answer('getChannel',channelReply);await flush();
 assert.equal(retries.length,1);
 row.fire('click',trusted);
 assert.deepEqual(types(),[]);
 retries.shift().fn();await flush();
 assert.deepEqual(types(),['getChannel']);
 take('getChannel','b').resolve(ok(admin({binding:bindingB,channel_subscribed:true})));await flush();
 // Auto-follow can land in the next transaction.
 assert.equal(retries.length,1);
 retries.shift().fn();await flush();
 assert.deepEqual(types(),['getChannel']);
 take('getChannel','b').resolve(ok(admin({binding:bindingB,channel_subscribed:true,channel_followed:true})));
 await flush();
 assert.equal(row['aria-label'],'b.example.com: Unsubscribe');
 assert.deepEqual([said(follow),said(subscribe)],['Follow 1/3','Subscribe 1/3']);
 assert.deepEqual(retries,[]);
 menuUi.setTimeout=setTimeout;
 subscriptionMenu.fire('keydown',{key:'Escape'});
 // A request from the menu stays pending for this page and its verified connection.
 follow.fire('click',trusted);
 const pendingEntries = shadows.get(menuDom.body.children[0]).children[0].children;
 take('getChannel','a').resolve(ok(admin({channel_missing:true})));
 take('getChannel','b').resolve(ok(user({channel_missing:true,binding:bindingB})));
 take('getChannel','c').resolve(ok(admin({channel_missing:true,binding:bindingC})));
 await flush();
 assert.deepEqual(pendingEntries.map(entry => [entry['aria-label'],entry['aria-disabled']]),[['a.example.com: Unavailable','true'],['b.example.com: Request channel','false'],['c.example.com: Unavailable','true']]);
 pendingEntries[0].fire('click',trusted);
 assert.equal(menuMessages.length,0);
 pendingEntries[1].fire('click',trusted);
 take('request','b').resolve(ok({result:'created'}));await flush();
 assert.deepEqual([pendingEntries[1]['aria-label'],pendingEntries[1]['aria-disabled']],['b.example.com: Request pending','true']);
 answer('getChannel',message => message.server === 'b' ? ok(user({channel_missing:true,binding:bindingB})) : ok(admin({channel_missing:true,binding:{...bindingA,id:message.server}})));await flush();
 assert.equal(said(follow),'Follow 0/1');
 // The page keeps no memory of requests; the server's answer decides.
 assert.equal(menuUi.pendingState('follow',bindingB,'@example',{action:'request',label:'Request channel'}).label,'Request channel');
 // Dark theme menu colours follow YouTube; muted where an entry offers nothing.
 shadows.get(menuDom.body.children[0]).children[0].fire('keydown',{key:'Escape'});
 pillRect = {top:250,bottom:286,left:300};
 menuDom.documentElement.dark = true;
 follow.fire('click',trusted);
 const darkHost = menuDom.body.children[0];
 const darkMenu = shadows.get(darkHost).children[0];
 assert.deepEqual([darkHost.style.left,darkHost.style.top,darkMenu.style.maxHeight,darkMenu.style.backgroundColor,darkMenu.style.color],['132px','126px',undefined,'#282828','#f1f1f1']);
 take('getChannel','a').resolve(ok(admin({channel_missing:true})));
 take('getChannel','b').resolve(ok(user({binding:bindingB})));
 take('getChannel','c').resolve({success:false,value:'Could not connect to server'});
 await flush();
 assert.deepEqual(darkMenu.children.map(entry => entry.children[1].style.color),['#bbbbbb','#8ab4f8','#8ab4f8']);
 assert.equal(darkMenu.children[2]['aria-label'],'c.example.com: Unavailable');
 darkMenu.children[2].fire('click',trusted);
 assert.deepEqual(menuMessages.map(item => [item.message.type,item.message.server]),[['getChannel','c']]);
 await drop();
 darkMenu.fire('keydown',{key:'Escape'});
 menuDom.documentElement.dark = false;
 // Without room above or below, the menu takes the larger side and scrolls.
 menuDom.documentElement.clientHeight = 250;
 pillRect = {top:100,bottom:136,left:20};
 follow.fire('click',trusted);
 const tightHost = menuDom.body.children[0];
 const tightMenu = shadows.get(tightHost).children[0];
 assert.deepEqual([tightMenu.style.maxHeight,tightMenu.style.overflowY,tightHost.style.top],['102px','auto','140px']);
 tightMenu.fire('keydown',{key:'Escape'});
 menuDom.documentElement.clientHeight = 300;
 // A very narrow window bounds the menu's width before it is measured.
 menuDom.documentElement.clientWidth = 200;
 pillRect = {top:64,bottom:100,left:20};
 follow.fire('click',trusted);
 const narrowHost = menuDom.body.children[0];
 const narrowMenu = shadows.get(narrowHost).children[0];
 assert.deepEqual([narrowMenu.style.minWidth,narrowMenu.style.maxWidth,narrowHost.style.left],['184px','184px','8px']);
 narrowMenu.fire('keydown',{key:'Escape'});
 menuDom.documentElement.clientWidth = 400;
 await drop();
 // The video menu: open where held, download elsewhere; a user has nothing to do where it is missing.
 video.fire('click',trusted);
 const videoHost = menuDom.body.children[0];
 const videoEntries = shadows.get(videoHost).children[0].children;
 take('getVideo','a').resolve(ok({can_manage_app:true,link:'https://a.example.com/video/abcdefghijk/',queued:false,binding:bindingA}));
 take('getVideo','b').resolve(ok({can_manage_app:true,link:null,queued:false,binding:bindingB}));
 take('getVideo','c').resolve(ok({can_manage_app:false,link:null,queued:false,binding:bindingC}));
 await flush();
 assert.deepEqual(videoEntries.map(entry => [entry['aria-label'],entry['aria-disabled']]),[['a.example.com: Open in Mediatheka','false'],['b.example.com: Archive','false'],['c.example.com: Unavailable','true']]);
 videoEntries[1].fire('click',trusted);
 const queued = take('download','b');
 assert.equal(JSON.stringify(queued.message),JSON.stringify({type:'download',url:'abcdefghijk',binding:bindingB,server:'b'}));
 queued.resolve(ok({}));await flush();
 assert.deepEqual([videoEntries[1]['aria-label'],videoEntries[1]['aria-disabled']],['b.example.com: Added to queue','true']);
 // A download stays Added to queue for this page and its verified connection only.
 const downloadState = {action:'download',label:'Archive'};
 assert.equal(menuUi.pendingState('video',bindingB,'abcdefghijk',downloadState).label,'Added to queue');
 assert.equal(menuUi.pendingState('video',bindingB,'zyxwvutsrqp',downloadState).label,'Archive');
 for (const change of [{generation:3},{accountId:6},{baseUrl:'https://other.example.com/'},{mode:'session'},{id:'a'}]) {
  assert.equal(menuUi.pendingState('video',{...bindingB,...change},'abcdefghijk',downloadState).label,'Archive');
 }
 answer('getVideo',message => ok({can_manage_app:message.server !== 'c',link:message.server === 'a' ? 'https://a.example.com/video/abcdefghijk/' : null,queued:false,binding:{a:bindingA,b:bindingB,c:bindingC}[message.server]}));await flush();
 // The page's own download counts on b until the server's queue says so.
 assert.equal(said(video),'Archive 2/2');
 videoEntries[0].fire('click',trusted);
 assert.deepEqual(opened.at(-1),['https://a.example.com/video/abcdefghijk/','_blank','noopener']);
 assert.equal(menuDom.body.children.length,0);
 // Once YouTube shows another video, entries and the button refuse to act.
 video.fire('click',trusted);
 const staleEntries = shadows.get(menuDom.body.children[0]).children[0].children;
 answer('getVideo',message => ok({can_manage_app:true,link:'https://a.example.com/video/abcdefghijk/',queued:false,binding:{...bindingA,id:message.server}}));await flush();
 menuDom.location.href = 'https://www.youtube.com/watch?v=zyxwvutsrqp';
 staleEntries[0].fire('click',trusted);
 assert.equal(opened.length,2);
 assert.equal(menuDom.body.children.length,0);
 video.fire('click',trusted);
 assert.equal(menuDom.body.children.length,0);
 assert.equal(menuMessages.length,0);
 // When YouTube changes the handle in place, both channel buttons are replaced and the menu closes.
 const header2 = node(), container2 = node(), link = Object.assign(node(),{tagName:'A'});
 link.setAttribute('href','/@one'); header2.append(link, container2);
 container2.appendChild(menuUi.buildChannelButton(container2));
 const pill2 = container2.children[0].children[0], oldSubscribe = container2.children[1].children[0];
 assert.deepEqual(menuMessages.map(item => [item.message.type,item.message.server,item.message.channelHandle]),[['getChannel','a','@one'],['getChannel','b','@one'],['getChannel','c','@one']]);
 answer('getChannel',message => ok(user({binding:{...bindingA,id:message.server}})));await flush();
 pill2.fire('click',trusted);
 assert.equal(menuDom.body.children.length,1);
 await drop();
 link.setAttribute('href','/@two');
 observers.at(-1)([]);
 await new Promise(resolve => setTimeout(resolve,150));
 assert.equal(menuDom.body.children.length,0);
 assert.deepEqual(container2.children.map(div => div.children[0].dataset.id),['@two','@two']);
 assert.notEqual(container2.children[0].children[0],pill2);
 pill2.isConnected = false; oldSubscribe.isConnected = false;
 answer('getChannel',message => ok(user({binding:{...bindingA,id:message.server}})));await flush();
 // An entry whose pill is gone refuses to act and closes the menu.
 const pill3 = container2.children[0].children[0];
 pill3.fire('click',trusted);
 const orphan = shadows.get(menuDom.body.children[0]).children[0].children;
 answer('getChannel',message => ok(user({binding:{...bindingA,id:message.server}})));await flush();
 pill3.isConnected = false;
 orphan[0].fire('click',trusted);
 assert.equal(menuMessages.length,0);
 assert.equal(menuDom.body.children.length,0);
 // The page-wide observer also closes a menu whose pill was removed.
 follow.fire('click',trusted);
 await drop();
 follow.isConnected = false;
 observers[0]([]);
 assert.equal(menuDom.body.children.length,0);
 // Back to one saved server: no counts, no chevron, no menu.
 subscribe.isConnected = false; video.isConnected = false;
 const lone = container2.children[1].children[0];
 storageChanged({servers:{}},'local');
 take('serverNames').resolve(ok([{id:'a',name:'a.example.com',active:true}]));await flush();
 assert.deepEqual(types(),['getChannel']);
 take('getChannel').resolve(ok(admin()));await flush();
 assert.deepEqual([said(lone),lone.children.length,lone['aria-haspopup']],['Subscribe',2,undefined]);
 // The Archive button appears only where the page shows a video.
 for (const [href, id] of [['https://www.youtube.com/@example',undefined],['https://www.youtube.com/watch?v=abcdefghijk&t=3','abcdefghijk'],['https://www.youtube.com/shorts/abcdefghijk','abcdefghijk'],['https://www.youtube.com/watch?v=bad',undefined],['https://www.youtube.com/playlist?list=x',undefined]]) {
  menuDom.location.href = href;
  assert.equal(menuUi.currentVideoId(),id,href);
 }
 // "Add audiobook" hands over the page's video, or a playlist page's playlist.
 for (const [href, target] of [['https://www.youtube.com/@example',undefined],['https://www.youtube.com/watch?v=abcdefghijk&list=PLx','https://www.youtube.com/watch?v=abcdefghijk'],['https://www.youtube.com/playlist?list=PLR7yrLMHm11Xv2F','https://www.youtube.com/playlist?list=PLR7yrLMHm11Xv2F'],['https://www.youtube.com/playlist?list=bad/id',undefined],['https://www.youtube.com/watch?list=PLx',undefined]]) {
  menuDom.location.href = href;
  assert.equal(menuUi.currentAudiobookTarget(),target,href);
 }
 // The button is the administrator's, and only where the server has audiobooks on.
 assert.equal(menuUi.audiobookState({can_manage_app:false,enabled:false,link:null}).hidden,true);
 assert.equal(menuUi.audiobookState({can_manage_app:true,enabled:false,link:null}).hidden,true);
 const adding = menuUi.audiobookState({can_manage_app:true,enabled:true,link:'https://a.example.com/audiobooks/?add=x'});
 assert.equal(adding.action,'open');
 assert.equal(adding.label,'Add audiobook');
 assert.throws(() => menuUi.audiobookState({can_manage_app:true}), /Invalid audiobook state/);
 // An in-page navigation whose first change only removes nodes still brings all buttons back.
 lone.isConnected = false;
 await drop();
 const pageHeader = node(), owner = node(), ownerLink = Object.assign(node(),{tagName:'A'});
 ownerLink.setAttribute('href','/@owner');
 pageHeader.append(ownerLink, owner);
 menuDom.querySelectorAll = selector => (selector.includes('archive-') ? owner.children.slice() : [owner]);
 const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
 menuDom.location.href = 'https://www.youtube.com/watch?v=abcdefghijk';
 observers[0]([{type:'childList',addedNodes:[{}],removedNodes:[]}]);
 await wait(750);
 assert.deepEqual(owner.children.map(div => div.children[0].dataset.id),['@owner','@owner','abcdefghijk','https://www.youtube.com/watch?v=abcdefghijk']);
 assert.deepEqual(types(),['getChannel','getVideo','getAudiobook']);
 const [followBox,subscribeBox,videoBox,bookBox]=owner.children;
 for(const pending of shownAsks.splice(0)) pending.resolve(ok({scope:menuUi.accountScope(),label:'Add audiobook',hidden:false}));
 await flush();
 assert.equal(bookBox.style.display,'none');
 answer('getChannel',ok(admin()));
 answer('getVideo',ok({can_manage_app:true,link:null,queued:false,binding:bindingA}));
 answer('getAudiobook',ok({can_manage_app:true,enabled:false,link:null,binding:bindingA}));
 await flush();
 const states=()=>owner.children.map(box=>box.style.display);
 assert.deepEqual(states(),['flex','flex','flex','none']);
 menuUi.refreshServers([{id:'a',active:true},{id:'b',active:false}]);await flush();
 answer('getAudiobook',msg=>ok({can_manage_app:true,enabled:msg.server==='b',link:msg.server==='b'?'https://b.example.com/audiobooks/':null,binding:bindingB}));
 await flush();
 assert.equal(bookBox.style.display,'flex');
 menuUi.refreshServers([]);await flush();
 assert.deepEqual(states(),['none','none','none','none']);
 await drop();
 assert.deepEqual(states(),['none','none','none','none']);
 menuUi.refreshServers([{id:'a',active:true}]);await flush();
 await drop();
 menuDom.location.href = 'https://www.youtube.com/watch?v=zyxwvutsrqp';
 observers[0]([{type:'childList',addedNodes:[],removedNodes:[{}]}]);
 assert.equal(owner.children.length,0);
 await wait(750);
 assert.deepEqual(owner.children.map(div => div.children[0].dataset.id),['@owner','@owner','zyxwvutsrqp','https://www.youtube.com/watch?v=zyxwvutsrqp']);
 // Leaving for a page without a video brings back only the channel buttons.
 menuDom.location.href = 'https://www.youtube.com/@owner';
 observers[0]([{type:'childList',addedNodes:[],removedNodes:[{}]}]);
 await wait(750);
 assert.deepEqual(owner.children.map(div => div.children[0].dataset.id),['@owner','@owner']);
 menuDom.querySelectorAll = () => [];
 await drop();
 { const playlistHeader=node(), actions=node();
 playlistHeader.append(actions);
 actions.after=item=>playlistHeader.append(item);
 menuDom.location.href='https://www.youtube.com/playlist?list='+playlistId;
 menuDom.location.pathname='/playlist';
 menuDom.querySelectorAll=selector=>selector.startsWith('yt-page-header-view-model')?[actions]:[];
 observers[0]([{type:'childList',addedNodes:[actions]}]);
 await wait(750);
 const row=playlistHeader.children[1];
 assert.equal(row.className,'archive-playlist-actions');
 assert.deepEqual(row.children.map(box=>box.children[0].dataset.id),[playlistId,menuDom.location.href]);
 assert.deepEqual(types(),['getPlaylist','getAudiobook']);
 answer('getPlaylist',ok({can_manage_app:true,playlist_subscribed:false,binding:bindingA}));
 answer('getAudiobook',ok({can_manage_app:true,enabled:false,binding:bindingA}));
 await flush();
 const subscribeList=row.children[0].children[0];
 assert.equal(subscribeList['aria-label'],'Subscribe');
 assert.equal(row.children[1].style.display,'none');
 // A queued playlist is checked immediately, then only reads are repeated.
 menuUi.setTimeout=(fn,ms)=>retries.push({fn,ms});
 subscribeList.fire('click',trusted);
 take('subscribePlaylist').resolve(ok({status:'PENDING'}));await flush();
 assert.equal(said(subscribeList),'Subscription queued');
 assert.deepEqual(types(),['getPlaylist']);
 const playlistReply=(binding,subscribed)=>ok({can_manage_app:true,playlist_subscribed:subscribed,binding});
 take('getPlaylist').resolve(playlistReply(bindingA,false));await flush();
 assert.deepEqual(retries.map(r=>r.ms),[400]);
 subscribeList.fire('click',trusted);
 assert.deepEqual(types(),[]);
 retries.shift().fn();await flush();
 take('getPlaylist').resolve(playlistReply(bindingA,true));await flush();
 assert.equal(said(subscribeList),'Unsubscribe');
 assert.deepEqual(retries,[]);
 menuUi.setTimeout=setTimeout;
 // The open menu and its count share one retry on the chosen server.
 menuUi.refreshServers([{id:'a',active:true,name:'a.example.com'},{id:'b',active:false,name:'b.example.com'}]);
 await flush();
 const initialPlaylist=m=>playlistReply(m.server==='a'?bindingA:bindingB,false);
 answer('getPlaylist',initialPlaylist);await flush();
 await drop();
 subscribeList.fire('click',trusted);
 const playlistMenu=shadows.get(menuDom.body.children[0]).children[0];
 const entry=playlistMenu.children[1];
 answer('getPlaylist',initialPlaylist);await flush();
 entry.fire('click',trusted);
 menuUi.setTimeout=(fn,ms)=>retries.push({fn,ms});
 take('subscribePlaylist','b').resolve(ok({status:'PENDING'}));await flush();
 assert.equal(said(entry),'b.example.com: Subscription queued');
 answer('getPlaylist',initialPlaylist);await flush();
 assert.deepEqual(retries.map(r=>r.ms),[400]);
 retries.shift().fn();await flush();
 assert.deepEqual(types(),['getPlaylist']);
 take('getPlaylist','b').resolve(playlistReply(bindingB,true));await flush();
 assert.equal(said(entry),'b.example.com: Unsubscribe');
 assert.equal(said(subscribeList),'Subscribe 1/2');
 assert.deepEqual(retries,[]);
 menuUi.setTimeout=setTimeout;
 playlistMenu.fire('keydown',{key:'Escape'});
 menuDom.location.href+='x';
 subscribeList.fire('click',{isTrusted:true});
 assert.deepEqual(types(),[]);
 }
 // Mobile playlists and videos send canonical targets to the same server actions.
 for (const [path,ids] of [
  ['/watch?v=abcdefghijk',['abcdefghijk','https://www.youtube.com/watch?v=abcdefghijk']],
  ['/shorts/abcdefghijk',['abcdefghijk','https://www.youtube.com/watch?v=abcdefghijk']],
  ['/playlist?list='+playlistId,[playlistId,'https://www.youtube.com/playlist?list='+playlistId]],
  ['/@example',['@example','@example']],
 ]) {
  menuDom.location.href='https://m.youtube.com'+path;
  const parent=node(), anchor=node();
  parent.append(anchor);
  anchor.after=row=>parent.append(row);
  menuDom.querySelectorAll=()=>[anchor];
  menuDom.querySelector=()=>null;
  menuUi.ensureMobileButtons();
  menuUi.ensureMobileButtons();
  assert.equal(parent.children.length,2);
  assert.deepEqual(parent.children[1].children.map(box=>box.children[0].dataset.id),ids);
  await drop();
 }
 const mv3={...api,runtime:{...api.runtime,getManifest:()=>({manifest_version:3})}};
 const chromeOnly=vm.createContext({...context,browser:undefined,chrome:mv3});
 vm.runInContext(fs.readFileSync('extension/background.js','utf8'),chromeOnly);
 assert.equal(chromeOnly.defaultTab({incognito:false}),true);
 assert.equal(chromeOnly.defaultTab({incognito:true}),false);
 const safariOnly=vm.createContext({...context,browser:mv3,chrome:undefined});
 vm.runInContext(fs.readFileSync('extension/background.js','utf8'),safariOnly);
 assert.equal(safariOnly.defaultTab({incognito:false}),true);
 console.log('extension boundary checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
