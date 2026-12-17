'use strict';
// Firefox owns the tab and cookie jar. Execute the real content script and its
// runtime messages with a disposable first-party document in the Node checks.
const vm = require('node:vm');
const fs = require('node:fs');
const assert = require('node:assert/strict');
module.exports = context => {
 const tabs = new Map();
 let counter=100;
 const api=context.browser;
 api.tabs={
  create:async ({url,active})=>{
   assert.equal(active,false);
   const tab={id:++counter,url,status:'complete',cookieStoreId:'firefox-default'};
   tabs.set(tab.id,tab);
   return tab;
  },
  get:async id=>tabs.get(id),
  remove:async id=>tabs.delete(id),
  executeScript:async (id,{file,frameId})=>{
   assert.equal(file,'session.js');
   const tab=tabs.get(id);
   const sender={tab,frameId,url:tab.url,id:api.runtime.id};
   const window={AbortController};window.top=window;
   const page={window,location:new URL(tab.url),document:{cookie:'csrftoken=test'},URL,cloneInto:v=>v,
    setTimeout,clearTimeout,content:{fetch:(...args)=>context.fetch(...args)},
    browser:{runtime:{sendMessage:msg=>new Promise(resolve=>context.handleMessage(msg,sender,resolve))}}};
   return [await vm.runInNewContext(fs.readFileSync('extension/session.js','utf8'),page)];
  },
 };
 return tabs;
};
