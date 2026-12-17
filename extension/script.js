/*
content script running on youtube.com
*/

'use strict';

// The server's primary colour; the buttons sit on YouTube's page, outside the extension's stylesheet.
const primaryColor = '#195dc0';
const hoverColor = '#154fa3';
const pressColor = '#114187';

// A small chevron after the label shows that the button opens the server menu.
function chevron() {
  const namespace = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(namespace, 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('width', '16');
  icon.setAttribute('height', '16');
  icon.setAttribute('aria-hidden', 'true');
  icon.style.flex = 'none';
  icon.style.marginRight = '-4px';
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', 'm6 9 6 6 6-6');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2.5');
  icon.append(path);
  return icon;
}

const browserType = typeof browser !== 'undefined' ? browser : chrome;
const operations = new WeakMap();
// The signed-in servers. If only a secondary server is signed in, keep its name in the menu.
let serverList;
let serverListLoad = 0;
// While the list is being read, checks wait for it, so a button asks the right servers once.
let serverListLoading = false;
const pills = new Set();
// Which kind of button each pill is: 'follow', 'subscribe' or 'video'.
const pillKinds = new WeakMap();
// Requests and downloads sent from this page, by verified binding and target, until it unloads.
const pendingRequests = new Set();
// The latest lookup per button or menu entry; older answers are discarded.
const lookups = new WeakMap();
// Buttons that have had an answer from the server; a remembered state no longer applies to them.
const answered = new WeakSet();

// A count names how many servers it was made for; it no longer holds once that number changes.
function accountScope() {
  return JSON.stringify(serverList?.map(server => [server.id, server.accountId, server.admin]));
}

function remember(kind, target, binding, label, hidden, servers) {
  if (!binding?.id || kind === 'playlist') return;
  sendMessage({
    type: 'rememberState',
    scope: accountScope(),
    kind,
    target,
    server: binding.id,
    value: { label, hidden, several: usesMenu(), ...(servers ? { servers } : {}) },
  }).catch(() => {});
}

function nextLookup(element) {
  const lookup = (lookups.get(element) || 0) + 1;
  lookups.set(element, lookup);
  return () => lookups.get(element) === lookup;
}
let openMenu;
// Whether the open menu was last moved through with the keyboard.
let menuByKeyboard = false;

// white list selectors, need to update from time to time
const channelContainerSelector = [
  'yt-flexible-actions-view-model.ytPageHeaderViewModelFlexibleActions',
  '.yt-page-header-view-model__page-header-flexible-actions',
  '#owner',
].join(', ');

function getChannelContainers() {
  const elements = document.querySelectorAll(channelContainerSelector);
  const channelContainerNodes = [];

  elements.forEach(element => {
    if (isElementVisible(element) && window.location.pathname !== '/playlist') {
      channelContainerNodes.push(element);
    }
  });

  return channelContainerNodes;
}

function isElementVisible(element) {
  return element.offsetWidth > 0 || element.offsetHeight > 0 || element.getClientRects().length > 0;
}

function appendPlaylistButtons(row, playlist) {
  const id = new URL(playlist).searchParams.get('list');
  if ([13, 18, 26, 34].includes(id.length) || id === 'LL' || id === 'WL') {
    const subscribe = buildChannelButtonDiv('archive-playlist-button');
    subscribe.appendChild(buildPill('playlist', id, 'Checking playlist subscription'));
    row.append(subscribe);
  }
  row.append(buildAudiobookButton(playlist));
}

// The mobile layout has no desktop owner row. Keep actions out of YouTube's scrolling toolbar.
function ensureMobileButtons() {
  const url = new URL(window.location.href);
  const video = currentVideoId();
  const target = currentAudiobookTarget();
  const handle = url.pathname.match(/^\/(@[^/]+)/)?.[1];
  if (!target && !handle) return;
  const selector = video
    ? 'ytm-slim-video-action-bar-renderer, ytm-slim-video-metadata-renderer'
    : handle
      ? 'ytm-c4-tabbed-header-renderer, yt-page-header-view-model'
      : 'ytm-playlist-header-renderer, yt-page-header-view-model';
  const anchor = [...document.querySelectorAll(selector)].find(isElementVisible);
  const parent = anchor?.parentElement || document.body;
  if (parent.archiveMobileRow?.isConnected) return;
  const previous = document.querySelector('.archive-mobile-actions');
  if (previous) cleanButtons();
  const row = document.createElement('div');
  row.className = 'archive-mobile-actions';
  Object.assign(row.style, {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    justifyContent: 'center',
  });
  if (video) {
    row.append(buildVideoButton(video), buildAudiobookButton(target));
  } else if (handle) {
    for (const kind of ['follow', 'subscribe']) {
      const box = buildChannelButtonDiv();
      box.appendChild(buildPill(kind, handle, `${handle} in Mediatheka`));
      row.append(box);
    }
  } else {
    appendPlaylistButtons(row, target);
  }
  for (const box of row.children) {
    Object.assign(box.style, { margin: '4px 0', height: '44px', flex: '0 0 auto' });
    Object.assign(box.children[0].style, { padding: '0 8px', gap: '4px', height: '44px' });
  }
  if (anchor) anchor.after(row);
  else {
    // Shorts and some header variants have no inline action slot.
    Object.assign(row.style, {
      position: 'fixed',
      bottom: 'calc(56px + env(safe-area-inset-bottom))',
      left: '8px',
      right: '8px',
      zIndex: '1000',
      pointerEvents: 'none',
    });
    for (const box of row.children) box.style.pointerEvents = 'auto';
    parent.append(row);
  }
  parent.archiveMobileRow = row;
}

function ensureArchiveButtons() {
  if (window.location.hostname === 'm.youtube.com') return ensureMobileButtons();
  let channelContainerNodes = getChannelContainers();

  for (let channelContainer of channelContainerNodes) {
    channelContainer = adjustOwner(channelContainer);
    if (channelContainer.hasArchiveButtons) continue;
    let channelButton = buildChannelButton(channelContainer);
    channelContainer.appendChild(channelButton);
    const videoId = currentVideoId();
    if (videoId) channelContainer.appendChild(buildVideoButton(videoId));
    if (videoId) channelContainer.appendChild(buildAudiobookButton(currentAudiobookTarget()));
    channelContainer.hasArchiveButtons = true;
  }
  // The playlist header is a column. Give our pills their own row so they stay content-sized.
  const playlist = currentAudiobookTarget();
  if (window.location.pathname === '/playlist' && playlist) {
    const actions = [
      ...document.querySelectorAll('yt-page-header-view-model yt-flexible-actions-view-model'),
    ].find(isElementVisible);
    const header = actions?.parentElement;
    if (header && !header.archivePlaylistRow?.isConnected) {
      const row = document.createElement('div');
      row.className = 'archive-playlist-actions';
      Object.assign(row.style, {
        display: 'flex',
        columnGap: '8px',
        flexWrap: 'wrap',
        alignItems: 'center',
      });
      appendPlaylistButtons(row, playlist);
      for (const box of row.children) {
        Object.assign(box.style, { marginLeft: '0', marginTop: '8px', flex: '0 0 auto' });
        box.children[0].style.padding = '0 8px';
        box.children[0].style.gap = '4px';
      }
      actions.after(row);
      header.archivePlaylistRow = row;
    }
  }
}
ensureArchiveButtons = throttled(ensureArchiveButtons, 700);

// What "Add audiobook" hands over: the video of a watch page or Short, or a playlist page's playlist.
function currentAudiobookTarget() {
  const videoId = currentVideoId();
  if (videoId) return `https://www.youtube.com/watch?v=${videoId}`;
  const url = new URL(window.location.href);
  const list = url.pathname === '/playlist' ? url.searchParams.get('list') : null;
  return /^[A-Za-z0-9_-]{2,64}$/.test(list || '')
    ? `https://www.youtube.com/playlist?list=${list}`
    : undefined;
}

// The video of the current page, on a watch page or a Short; none elsewhere.
function currentVideoId() {
  const url = new URL(window.location.href);
  const id =
    url.pathname === '/watch'
      ? url.searchParams.get('v')
      : url.pathname.match(/^\/shorts\/([^/]+)/)?.[1];
  return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : undefined;
}

function adjustOwner(channelContainer) {
  return channelContainer.querySelector('#buttons') || channelContainer;
}

// Two buttons per channel: Follow is the account's own, Subscribe is the server's and for
// administrators. Each sits in its own pill.
function buildChannelButton(channelContainer) {
  let channelHandle = getChannelHandle(channelContainer);
  channelContainer.archiveChannelHandle = channelHandle;

  const build = handle =>
    ['follow', 'subscribe'].map(kind => {
      const buttonDiv = buildChannelButtonDiv();
      buttonDiv.appendChild(buildPill(kind, handle, `${handle} in Mediatheka`));
      return buttonDiv;
    });
  const buttons = document.createDocumentFragment();
  channelContainer.archiveChannelButtons = build(channelHandle);
  buttons.append(...channelContainer.archiveChannelButtons);

  if (!channelContainer.archiveChannelObserver) {
    function updateButtonsIfNecessary() {
      let newHandle = getChannelHandle(channelContainer);
      if (channelContainer.archiveChannelHandle === newHandle) return;
      channelContainer.archiveChannelHandle = newHandle;
      // An open menu belongs to the old handle and its bindings.
      if (channelContainer.archiveChannelButtons.some(div => div.contains(openMenu?.pill))) {
        closeServerMenu(false);
      }
      const next = build(newHandle);
      channelContainer.archiveChannelButtons.forEach((div, index) => div.replaceWith(next[index]));
      channelContainer.archiveChannelButtons = next;
    }
    channelContainer.archiveChannelObserver = new MutationObserver(
      throttled(updateButtonsIfNecessary, 100),
    );
    channelContainer.archiveChannelObserver.observe(channelContainer, {
      attributes: true,
      childList: true,
      subtree: true,
    });
  }

  return buttons;
}

function getChannelHandle(channelContainer) {
  function findHandleString(container) {
    let result = null;

    function recursiveTraversal(element) {
      for (let child of element.children) {
        if (child.tagName === 'A' && child.hasAttribute('href')) {
          const href = child.getAttribute('href');
          const match = href.match(/\/@[^/]+/); // Match the path starting with "@"
          if (match) {
            // handle is in channel link
            result = match[0].substring(1);
            return;
          }
        }

        if (child.children.length === 0 && child.textContent.trim().startsWith('@')) {
          // handle is in channel description text
          result = child.textContent.trim();
          return;
        }

        recursiveTraversal(child);
        if (result) return;
      }
    }

    recursiveTraversal(container);
    return result;
  }

  let channelHandle = findHandleString(channelContainer.parentElement);

  return channelHandle;
}

function buildChannelButtonDiv(className = 'archive-channel-button') {
  let buttonDiv = document.createElement('div');
  buttonDiv.classList.add(className);
  // Shown once the server has answered, so the button appears in its final form.
  Object.assign(buttonDiv.style, {
    display: 'none',
    alignItems: 'center',
    backgroundColor: primaryColor,
    color: '#fff',
    font: "500 14px/40px 'Roboto', 'Arial', sans-serif",
    height: '40px',
    marginLeft: '8px',
    borderRadius: '20px',
    overflow: 'hidden',
    // The row may squeeze a button; that is the sign to fall back to its icon.
    minWidth: '0',
  });
  return buttonDiv;
}

// The Archive button: a second pill beside the channel button, for the page's video.
function buildVideoButton(videoId) {
  const buttonDiv = buildChannelButtonDiv('archive-video-button');
  buttonDiv.appendChild(buildPill('video', videoId, 'Checking this video in Mediatheka'));
  return buttonDiv;
}

function buildAudiobookButton(target) {
  const buttonDiv = buildChannelButtonDiv('archive-audiobook-button');
  buttonDiv.appendChild(buildPill('audiobook', target, 'Checking audiobooks in Mediatheka'));
  return buttonDiv;
}

function buildPill(kind, target, title) {
  const pill = document.createElement('button');
  pill.title = title;
  pillKinds.set(pill, kind);
  operations.set(pill, { url: target });
  pill.setAttribute('data-id', target);
  pill.setAttribute('data-type', kind);

  pill.addEventListener('click', e => {
    e.preventDefault();
    if (!e.isTrusted) return;
    e.stopPropagation();
    const servers = serverList;
    // Without a current list the button cannot know which server would act.
    if (!servers?.length) {
      refreshServers();
      return;
    }
    if (stale(pill)) {
      closeServerMenu(false);
      return;
    }
    if (usesMenu()) {
      if (openMenu?.pill === pill) closeServerMenu(true);
      else openServerMenu(pill, servers);
      return;
    }
    const { action, binding, link } = operations.get(pill) || {};
    if (solve(action, () => checkPill(pill))) return;
    if (!action || !binding) return;
    if (!servers[0].active || binding.id !== servers[0].id) checkPill(pill);
    else if (action === 'open') openLink(link);
    else sendPillAction(pill);
  });
  // Without a reset the browser draws its default grey button inside the pill.
  Object.assign(pill.style, {
    appearance: 'none',
    background: 'none',
    border: '0',
    margin: '0',
    padding: '0 16px',
    height: '100%',
    color: 'inherit',
    font: 'inherit',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
  });
  // Hover and press darken the pill, but only while a click would do something.
  const shade = colour => {
    const acts = usesMenu() || Boolean(operations.get(pill)?.action);
    pill.style.cursor = acts ? 'pointer' : 'default';
    if (pill.parentElement) pill.parentElement.style.backgroundColor = acts ? colour : primaryColor;
  };
  pill.addEventListener('mouseenter', () => shade(hoverColor));
  pill.addEventListener('mouseleave', () => shade(primaryColor));
  pill.addEventListener('mousedown', () => shade(pressColor));
  pill.addEventListener('mouseup', () => shade(hoverColor));
  pills.add(pill);
  markPill(pill);
  checkPill(pill);
  // Until the server answers, show what this button showed last time; it cannot act yet.
  if (kind === 'playlist') return pill;
  sendMessage({ type: 'shownState', kind, target }).then(
    shown => {
      if (
        !serverList?.length ||
        kind === 'audiobook' ||
        !shown ||
        answered.has(pill) ||
        !pill.parentElement
      ) {
        return;
      }
      if (shown.scope !== accountScope()) return;
      if (shown.servers !== undefined && serverList && shown.servers !== serverList.length) return;
      showLabel(pill, shown.label, usesMenu());
      pill.parentElement.style.display = shown.hidden ? 'none' : 'flex';
      fitSoon();
    },
    () => {},
  );

  return pill;
}

// An Archive button for an earlier video must not act once YouTube shows another one.
function stale(pill) {
  const kind = pillKinds.get(pill);
  if (window.location.hostname === 'm.youtube.com' && ['follow', 'subscribe'].includes(kind)) {
    return operations.get(pill)?.url !== new URL(window.location.href).pathname.split('/')[1];
  }
  if (kind === 'playlist') {
    return (
      currentAudiobookTarget() !==
      'https://www.youtube.com/playlist?list=' + operations.get(pill)?.url
    );
  }
  if (kind === 'audiobook') return operations.get(pill)?.url !== currentAudiobookTarget();
  return kind === 'video' && operations.get(pill)?.url !== currentVideoId();
}

function openLink(link) {
  if (/^https?:\/\//.test(link || '')) window.open(link, '_blank', 'noopener');
}

function usesMenu() {
  return serverList?.length > 1 || (serverList?.length === 1 && !serverList[0].active);
}

function markPill(pill) {
  if (usesMenu()) {
    pill.setAttribute('aria-haspopup', 'menu');
    pill.setAttribute('aria-expanded', String(openMenu?.pill === pill));
  } else {
    pill.removeAttribute('aria-haspopup');
    pill.removeAttribute('aria-expanded');
  }
  if (labels.has(pill)) showLabel(pill, labels.get(pill));
}

// Reads the saved servers again and rechecks every button against them.
function refreshServers(known) {
  const load = ++serverListLoad;
  serverList = undefined;
  serverListLoading = true;
  // Answers asked for under the old list must not serve the new one.
  inFlight.clear();
  closeServerMenu(false);
  const done = () => {
    if (load !== serverListLoad) return;
    serverListLoading = false;
    for (const pill of pills) {
      if (!pill.isConnected) {
        pills.delete(pill);
        continue;
      }
      markPill(pill);
      checkPill(pill);
    }
  };
  (known ? Promise.resolve(known) : sendMessage({ type: 'serverNames' }))
    .then(list => {
      if (load === serverListLoad) serverList = Array.isArray(list) ? list : [];
    })
    .then(done, done);
}

// A download this page sent stays pending, since the server's queue fills asynchronously.
// Channel requests need no such memory: the server reports its open requests.
// The key holds the verified binding, so edited connection details or another account start afresh.
function pendingKey(kind, binding, url) {
  return JSON.stringify([
    kind,
    binding?.id,
    binding?.generation,
    binding?.mode,
    binding?.baseUrl,
    binding?.accountId,
    url,
  ]);
}

function pendingState(kind, binding, url, state) {
  const spec = kinds[kind];
  return spec.pendingAction &&
    state.action === spec.pendingAction &&
    pendingRequests.has(pendingKey(kind, binding, url))
    ? spec.pending
    : state;
}

// One server's action for a channel; the button and the server menu share it.
// Nothing to offer on this server: the button is left out, and a menu entry says so.
const NOTHING = { hidden: true, label: 'Unavailable' };

// The account's own relation to the channel. A channel the server lacks can be requested by
// users; administrators subscribe instead.
function followState(message) {
  if (typeof message?.can_manage_app !== 'boolean') {
    throw new Error('Invalid channel capabilities');
  }
  if (message.channel_missing) {
    if (message.can_manage_app) return NOTHING;
    if (message.request_pending) return { ...kinds.follow.pending };
    return {
      action: 'request',
      label: 'Request channel',
      title: 'Asks an administrator to add this channel.',
    };
  }
  return message.channel_followed
    ? {
        action: 'unfollow',
        label: 'Unfollow',
        title:
          "Removes the channel from your account's library. Downloads and media stay unchanged.",
      }
    : {
        action: 'follow',
        label: 'Follow',
        title: 'Follows the channel for your account only. Downloads and retention stay unchanged.',
      };
}

// Whether the server downloads the channel; only administrators decide that.
function subscribeState(message) {
  if (typeof message?.can_manage_app !== 'boolean') {
    throw new Error('Invalid channel capabilities');
  }
  if (!message.can_manage_app) return NOTHING;
  return message.channel_subscribed
    ? {
        action: 'adminUnsubscribe',
        label: 'Unsubscribe',
        title: 'Unsubscribes the server from this channel.',
      }
    : {
        action: 'adminSubscribe',
        label: 'Subscribe',
        title: 'Subscribes the server to this channel with its default retention.',
      };
}

// One server's action for a video: open it where the server holds it, or download it.
function videoState(message) {
  if (typeof message?.can_manage_app !== 'boolean') {
    throw new Error('Invalid video state');
  }
  if (!message.link && message.queued) return { ...kinds.video.pending };
  if (message.link) {
    return {
      action: 'open',
      link: message.link,
      label: 'Open in Mediatheka',
      title: 'The server already holds this video.',
    };
  }
  return message.can_manage_app
    ? {
        action: 'download',
        label: 'Archive',
        title: 'Queues this video for archiving on your Mediatheka server.',
      }
    : NOTHING;
}

// Adding a book is the administrator's, on servers with audiobooks turned on; the details are
// checked in Mediatheka's add dialog, so the button only opens it.
function audiobookState(message) {
  if (typeof message?.can_manage_app !== 'boolean' || typeof message.enabled !== 'boolean') {
    throw new Error('Invalid audiobook state');
  }
  if (!message.can_manage_app || !message.enabled || !message.link) return NOTHING;
  return {
    action: 'open',
    link: message.link,
    label: 'Add audiobook',
    title: 'Review this audiobook in Mediatheka before adding it.',
  };
}

// What each kind of button reads and does; everything else is shared.
const kinds = {
  playlist: {
    lookup: (url, server) => ({ type: 'getPlaylist', url, server }),
    state: message => {
      if (!message.can_manage_app) return NOTHING;
      if (message.playlist_subscribed) {
        return {
          action: 'unsubscribePlaylist',
          label: 'Unsubscribe',
          title: 'Stop archiving new videos from this playlist.',
        };
      }
      return {
        action: 'subscribePlaylist',
        label: 'Subscribe',
        title: 'Archive this playlist and future additions on your Mediatheka server.',
      };
    },
    name: 'Subscribe',
    done: 'Subscribed',
    on: state => state.action === 'unsubscribePlaylist',
    isPending: result => result?.status === 'PENDING',
    pending: {
      label: 'Subscription queued',
      title: 'Waiting for the server to subscribe to this playlist.',
    },
  },
  audiobook: {
    lookup: (target, server) => ({ type: 'getAudiobook', url: target, server }),
    state: audiobookState,
    name: 'Add audiobook',
    done: 'Add audiobook',
    on: () => false,
    isPending: () => false,
  },
  follow: {
    lookup: (target, server) => ({ type: 'getChannel', channelHandle: target, server }),
    state: followState,
    name: 'Follow',
    done: 'Followed',
    on: state => state.action === 'unfollow',
    isPending: result => result?.result === 'created' || result?.result === 'merged',
    pending: { label: 'Request pending', title: 'Waiting for an administrator.' },
  },
  subscribe: {
    lookup: (target, server) => ({ type: 'getChannel', channelHandle: target, server }),
    state: subscribeState,
    name: 'Subscribe',
    done: 'Subscribed',
    on: state => state.action === 'adminUnsubscribe',
    isPending: () => false,
  },
  video: {
    lookup: (target, server) => ({ type: 'getVideo', videoId: target, server }),
    state: videoState,
    name: 'Archive',
    done: 'Held or queued',
    on: state => state.action === 'open' || state.label === 'Added to queue',
    pendingAction: 'download',
    isPending: () => true,
    pending: {
      label: 'Added to queue',
      title: 'This video is queued for archiving on your Mediatheka server.',
    },
  },
};

// Reads the active server's state for the pill; a newer lookup makes older answers void.
function checkPill(pill) {
  const kind = pillKinds.get(pill);
  const current = nextLookup(pill);
  const url = operations.get(pill)?.url;
  // Until the answer arrives, and after a failure, the pill has nothing to act on or open.
  operations.set(pill, { url });
  // The first check shows the remembered state undimmed; later checks dim the current one.
  busy(pill, answered.has(pill));
  // The list's arrival checks every button.
  if (serverListLoading) return;
  if (!serverList?.length) {
    if (pill.parentElement) pill.parentElement.style.display = 'none';
    busy(pill, false);
    return;
  }
  if (usesMenu()) {
    checkAcross(pill, kind, url, current);
    return;
  }
  lookup(kinds[kind].lookup(url)).then(
    message => {
      if (!current()) return;
      busy(pill, false);
      const state = pendingState(kind, message.binding, url, kinds[kind].state(message));
      // A button that has nothing to offer on the active server is left out.
      const hidden = Boolean(state.hidden);
      pill.parentElement.style.display = hidden ? 'none' : 'flex';
      fitSoon();
      answered.add(pill);
      remember(kind, url, message.binding, state.label, hidden);
      operations.set(pill, {
        url,
        action: state.action,
        link: state.link,
        binding: message.binding,
      });
      showLabel(pill, state.label);
      pill.title = state.title;
    },
    error => {
      if (!current()) return;
      busy(pill, false);
      answered.add(pill);
      pill.parentElement.style.display =
        kind === 'audiobook' || unavailableReason(error) === 'Sign in' ? 'none' : 'flex';
      fitSoon();
      const state = trouble(error);
      operations.set(pill, { url, action: state.action });
      showLabel(pill, state.label);
      pill.title = state.title;
    },
  );
}

// With several servers the button names what it is about and on how many of the servers that
// offer it this is already so: "Follow 1/3". The menu holds each server's own action.
function checkAcross(pill, kind, url, current) {
  const spec = kinds[kind];
  const servers = serverList;
  let failure;
  Promise.all(
    servers.map(server =>
      lookup(spec.lookup(url, server.id)).then(
        message => pendingState(kind, message.binding, url, spec.state(message)),
        error => {
          failure = failure ?? error;
        },
      ),
    ),
  ).then(states => {
    if (!current()) return;
    busy(pill, false);
    answered.add(pill);
    const offered = states.filter(state => state && !state.hidden);
    const reached = states.some(Boolean);
    const container = pill.parentElement;
    if (!reached) {
      // No server answered: the button says why, and a click still opens the menu.
      const state = trouble(failure);
      container.style.display = kind === 'audiobook' || state.action === 'signin' ? 'none' : 'flex';
      fitSoon();
      showLabel(pill, state.label);
      pill.title = state.title;
      return;
    }
    const hidden = offered.length === 0;
    const on = offered.filter(spec.on).length;
    // Adding a book has no done state to count: the button only names the action.
    const counted = kind !== 'audiobook';
    const label = counted ? `${spec.name} ${on}/${offered.length}` : spec.name;
    container.style.display = hidden ? 'none' : 'flex';
    fitSoon();
    showLabel(pill, label);
    pill.title = counted
      ? `${spec.done} on ${on} of ${offered.length} servers. Opens the list of servers.`
      : 'Opens the list of servers.';
    const active = { id: servers.find(server => server.active)?.id };
    remember(kind, url, active, label, hidden, servers.length);
  });
}

// One icon per meaning, so a button still says what it is when its text has no room.
const icons = {
  follow:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M19 8v6M22 11h-6',
  following:
    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M16 11l2 2 4-4',
  subscribe: 'M3 4h18v4H3zM5 8v12h14V8M12 11v6M9 14h6',
  subscribed: 'M3 4h18v4H3zM5 8v12h14V8M9 14l2 2 4-4',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  audiobook:
    'M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3',
  open: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  waiting: 'M12 7v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18',
  signin: 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3',
  trouble:
    'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
};
const iconOf = {
  Follow: 'follow',
  'Request channel': 'follow',
  Unfollow: 'following',
  'Subscription queued': 'subscribe',
  Subscribe: 'subscribe',
  Unsubscribe: 'subscribed',
  Archive: 'archive',
  'Add audiobook': 'audiobook',
  'Open in Mediatheka': 'open',
  'Request pending': 'waiting',
  'Added to queue': 'waiting',
  'Sign in': 'signin',
  Unavailable: 'trouble',
};

function svg(pathData, size) {
  const namespace = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(namespace, 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('width', size);
  icon.setAttribute('height', size);
  icon.setAttribute('aria-hidden', 'true');
  icon.style.flex = 'none';
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', pathData);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  icon.append(path);
  return icon;
}

// What each button currently says; its text can be hidden while the icon stays.
const labels = new WeakMap();

// A button is an icon, its text, with several servers a count ("1/3") and the chevron.
// The text is the part that gives way when the row has no room.
function showLabel(button, label, several = usesMenu()) {
  labels.set(button, label);
  const [, name, count] = label.match(/^(.*?)(?: (\d+\/\d+))?$/);
  const text = document.createElement('span');
  text.textContent = name;
  text.dataset.part = 'text';
  const parts = [
    svg(icons[iconOf[name]] || icons[pillKinds.get(button)] || icons.trouble, '20'),
    text,
  ];
  if (count) {
    const number = document.createElement('span');
    number.textContent = count;
    parts.push(number);
  }
  if (several) parts.push(chevron());
  button.replaceChildren(...parts);
  // The full label stays the accessible name whatever is visible.
  button.setAttribute('aria-label', label);
  fitSoon();
}

// Buttons of one row collapse to their icons together when the row overflows or squeezes them.
let fitQueued = false;

function fitSoon() {
  if (fitQueued || typeof requestAnimationFrame !== 'function') return;
  fitQueued = true;
  requestAnimationFrame(() => {
    fitQueued = false;
    const rows = new Set();
    for (const pill of pills) if (pill.isConnected) rows.add(pill.parentElement.parentElement);
    for (const row of rows) {
      if (!row) continue;
      const ours = Array.from(row.children).filter(child =>
        /^archive-(channel|video|audiobook)-button$/.test(child.className),
      );
      const collapse = on => {
        for (const box of ours) {
          const text = box.querySelector('[data-part="text"]');
          if (text) text.style.display = on ? 'none' : '';
        }
      };
      collapse(false);
      const tight =
        row.scrollWidth > row.clientWidth + 1 ||
        ours.some(box => box.scrollWidth > box.clientWidth + 1);
      collapse(tight);
    }
  });
}

// What a button or entry shows when its server cannot be used, and what a click then does:
// signing in is done on the extension's settings page, anything else is tried again.
function trouble(error) {
  return unavailableReason(error) === 'Sign in'
    ? {
        label: 'Sign in',
        action: 'signin',
        title: "Opens the extension's settings, where you sign in to this server.",
      }
    : {
        label: 'Unavailable',
        action: 'retry',
        title: 'The server did not answer. Click to try again.',
      };
}

function solve(action, retry) {
  if (action === 'signin') sendMessage({ type: 'openSettings' }).catch(() => {});
  else if (action === 'retry') retry();
  else return false;
  return true;
}

// One look for every wait: the label stays and dims until the server answers.
function busy(element, on) {
  element.style.opacity = on ? '0.6' : '';
  if (on) element.setAttribute('aria-busy', 'true');
  else element.removeAttribute('aria-busy');
}

function sendPillAction(button) {
  const kind = pillKinds.get(button);
  const { url, action, binding } = operations.get(button);
  // Until the server answers, a second click must not repeat the action.
  operations.set(button, { url });
  busy(button, true);
  const current = nextLookup(button);
  sendMessage({ type: action, url, binding }).then(
    message => {
      // Lookups started before the action may still read the old state.
      inFlight.clear();
      const pending = kinds[kind].isPending(message);
      if (pending && kind !== 'playlist') pendingRequests.add(pendingKey(kind, binding, url));
      recheckSiblings(button);
      if (!current()) return;
      if (pending) {
        busy(button, false);
        remember(kind, url, binding, kinds[kind].pending.label, false);
        showLabel(button, kinds[kind].pending.label);
        button.title = kinds[kind].pending.title;
        if (kind === 'playlist') checkPill(button);
      } else checkPill(button);
    },
    error => {
      if (!current()) return;
      // Sign in or Unavailable, as for a failed lookup; the next click resolves it.
      busy(button, false);
      const failed = trouble(error);
      if (failed.action === 'signin') {
        button.parentElement.style.display = 'none';
        refreshServers();
        return;
      }
      operations.set(button, { url, action: failed.action });
      showLabel(button, failed.label);
      button.title = failed.title;
    },
  );
}

// Follow and Subscribe ask the same question about a channel; one request answers both.
const inFlight = new Map();
const subscriptions = new Map();

// Share the menu and button reads while the worker applies a subscription.
// Only retry the status lookup, never the subscription itself.
async function readSubscription(message, current) {
  const playlist = message.type === 'getPlaylist';
  const keyOf = result =>
    playlist
      ? pendingKey('playlist', result.binding, message.url)
      : pendingKey('subscribe', result.binding, message.channelHandle);
  let result = await sendMessage(message);
  const key = keyOf(result);
  const deadline = subscriptions.get(key);
  if (!deadline) return result;
  try {
    for (const delay of [400, 800, 1600, 3200, 6000, 10000, 15000, 20000]) {
      if (!current() || !result.can_manage_app || Date.now() + delay > deadline) break;
      const subscribed = playlist ? result.playlist_subscribed : result.channel_subscribed;
      if (subscribed && (playlist || result.channel_followed)) break;
      await new Promise(resolve => setTimeout(resolve, delay));
      if (!current() || subscriptions.get(key) !== deadline || Date.now() >= deadline) break;
      result = await sendMessage(message);
      if (key !== keyOf(result)) break;
      // The channel follow is a separate commit. Allow one extra read when it lags.
      if (!playlist && subscribed && result.channel_subscribed) break;
    }
    return result;
  } finally {
    if (current() && subscriptions.get(key) === deadline) subscriptions.delete(key);
  }
}

function lookup(message) {
  const key = JSON.stringify(message);
  if (!inFlight.has(key)) {
    const result =
      (message.type === 'getChannel' || message.type === 'getPlaylist') && subscriptions.size
        ? readSubscription(message, () => inFlight.get(key) === answer)
        : sendMessage(message);
    const answer = result.finally(() => {
      if (inFlight.get(key) === answer) inFlight.delete(key);
    });
    inFlight.set(key, answer);
  }
  return inFlight.get(key);
}

// After an action the other buttons for the same channel or video may show something else.
function recheckSiblings(button) {
  const url = operations.get(button)?.url;
  for (const other of pills) {
    if (other !== button && other.isConnected && operations.get(other)?.url === url) {
      checkPill(other);
    }
  }
}

async function sendMessage(message) {
  let { success, value } = await browserType.runtime.sendMessage(message);
  if (!success) {
    throw value;
  }
  if (message.type === 'subscribePlaylist') {
    subscriptions.set(pendingKey('playlist', message.binding, message.url), Date.now() + 60000);
  }
  if (message.type === 'adminSubscribe') {
    subscriptions.set(pendingKey('subscribe', message.binding, message.url), Date.now() + 60000);
  }
  return value;
}

// Why a server cannot act, in a few words for the menu.
function unavailableReason(error) {
  const message = String(error?.message ?? error);
  if (/sign.in|expired|HTTP 40[13]|Account changed|Invalid account/i.test(message)) {
    return 'Sign in';
  }
  return 'Unavailable';
}

// The page's own stylesheet does not reach here, and YouTube's classes change without notice.
// YouTube marks its dark theme on the root element; each colour pair keeps at least 4.5:1.
function menuTheme() {
  return document.documentElement.hasAttribute('dark')
    ? {
        background: '#282828',
        text: '#f1f1f1',
        action: '#8ab4f8',
        muted: '#bbbbbb',
        line: '#ffffff1a',
        focus: '#ffffff1f',
      }
    : {
        background: '#fff',
        text: '#0f0f0f',
        action: primaryColor,
        muted: '#606060',
        line: '#0000001a',
        focus: '#195dc01f',
      };
}

// Below the pill, or above it when there is no room; shifted left to stay inside the window.
// When neither side has room, the larger one gets the menu and it scrolls.
function placeMenu(host, menu, anchor) {
  const rect = anchor.getBoundingClientRect();
  const view = document.documentElement;
  // A narrow window bounds the width before the menu is measured.
  const room = Math.max(0, view.clientWidth - 16);
  menu.style.minWidth = `${Math.min(240, room)}px`;
  menu.style.maxWidth = `${Math.min(360, room)}px`;
  const below = view.clientHeight - rect.bottom - 12;
  const above = rect.top - 12;
  let height = menu.offsetHeight;
  if (height > below && height > above) {
    height = Math.max(below, above);
    menu.style.maxHeight = `${height}px`;
    menu.style.overflowY = 'auto';
  }
  const top = height > below ? rect.top - 4 - height : rect.bottom + 4;
  const left = Math.max(8, Math.min(rect.left, view.clientWidth - menu.offsetWidth - 8));
  host.style.left = `${left + window.scrollX}px`;
  host.style.top = `${top + window.scrollY}px`;
}

// The menu lives in a closed shadow root: page scripts can find its host element, but not
// the server addresses and states inside it.
function openServerMenu(pill, servers) {
  closeServerMenu(false);
  const url = operations.get(pill)?.url;
  const theme = menuTheme();
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'closed' });
  Object.assign(host.style, { position: 'absolute', top: '0', left: '0', zIndex: 3000 });
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Choose a server');
  Object.assign(menu.style, {
    boxSizing: 'border-box',
    padding: '8px 0',
    backgroundColor: theme.background,
    color: theme.text,
    border: `1px solid ${theme.line}`,
    borderRadius: '12px',
    boxShadow: '0 4px 32px #00000040',
    font: "400 14px/20px 'Roboto', 'Arial', sans-serif",
  });
  const kind = pillKinds.get(pill);
  menuByKeyboard = false;
  menu.addEventListener('mousemove', () => (menuByKeyboard = false));
  // Share the menu's lookups so the count agrees with the actions inside.
  checkPill(pill);
  for (const server of servers) menu.append(buildServerEntry(pill, kind, server, url, theme));
  menu.addEventListener('keydown', e => {
    // YouTube's keyboard shortcuts must not act while the menu has focus.
    e.stopPropagation();
    const items = Array.from(menu.children);
    const index = items.indexOf(root.activeElement);
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[
      e.key
    ];
    if (next !== undefined) {
      e.preventDefault();
      menuByKeyboard = true;
      items[(next + items.length) % items.length].focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault();
      closeServerMenu(true);
    }
  });
  const outside = e => {
    const path = e.composedPath();
    if (!path.includes(host) && !path.includes(pill)) closeServerMenu(false);
  };
  const resize = () => closeServerMenu(false);
  document.addEventListener('mousedown', outside, true);
  window.addEventListener('resize', resize);
  openMenu = { host, pill, outside, resize };
  root.append(menu);
  document.body.append(host);
  placeMenu(host, menu, pill.parentElement);
  pill.setAttribute('aria-expanded', 'true');
  menu.children[0]?.focus();
}

function closeServerMenu(focusPill) {
  if (!openMenu) return;
  const { host, pill, outside, resize } = openMenu;
  openMenu = undefined;
  document.removeEventListener('mousedown', outside, true);
  window.removeEventListener('resize', resize);
  host.remove();
  if (pill.hasAttribute('aria-expanded')) pill.setAttribute('aria-expanded', 'false');
  if (focusPill) pill.focus();
}

function buildServerEntry(pill, kind, server, url, theme) {
  const spec = kinds[kind];
  const entry = document.createElement('button');
  entry.setAttribute('role', 'menuitem');
  entry.tabIndex = -1;
  const name = document.createElement('span');
  const state = document.createElement('span');
  name.textContent = server.name;
  entry.append(name, state);
  Object.assign(entry.style, {
    appearance: 'none',
    display: 'flex',
    justifyContent: 'space-between',
    gap: '16px',
    width: '100%',
    margin: '0',
    padding: '8px 16px',
    border: '0',
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  });
  Object.assign(name.style, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
  Object.assign(state.style, { fontWeight: '500', whiteSpace: 'nowrap' });
  // Marked while the pointer is over it or the keyboard has moved to it; a click leaves no mark.
  // Clearing the colour would hand the row back to the browser's grey button default.
  const mark = on => (entry.style.backgroundColor = on ? theme.focus : 'transparent');
  entry.addEventListener('mouseenter', () => mark(true));
  entry.addEventListener('mouseleave', () => mark(false));
  entry.addEventListener('click', () => mark(false));
  entry.addEventListener('focus', () => mark(menuByKeyboard));
  entry.addEventListener('blur', () => mark(false));

  function show(label, operation, title = '') {
    operations.set(entry, operation);
    busy(state, false);
    state.textContent = label;
    state.style.color = operation ? theme.action : theme.muted;
    entry.title = title;
    entry.setAttribute('aria-label', `${server.name}: ${label}`);
    entry.setAttribute('aria-disabled', operation ? 'false' : 'true');
  }
  function refresh() {
    const latest = nextLookup(entry);
    // While waiting the entry keeps what it showed, dimmed, and offers no action.
    if (!state.textContent) show('…');
    operations.set(entry, undefined);
    busy(state, true);
    lookup(spec.lookup(url, server.id))
      .then(message => {
        if (!latest()) return;
        const current = pendingState(kind, message.binding, url, spec.state(message));
        const operation = current.action && {
          action: current.action,
          link: current.link,
          binding: message.binding,
        };
        show(current.label, operation, current.title);
      })
      .catch(error => {
        if (!latest()) return;
        const state = trouble(error);
        show(state.label, { action: state.action }, state.title);
      });
  }

  entry.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.isTrusted) return;
    // The menu belongs to one pill and its video; once YouTube replaces either, nothing acts.
    if (!pill.isConnected || stale(pill)) {
      closeServerMenu(false);
      return;
    }
    const operation = operations.get(entry);
    if (!operation) return;
    if (operation.action === 'signin') closeServerMenu(false);
    if (solve(operation.action, refresh)) return;
    if (operation.action === 'open') {
      openLink(operation.link);
      closeServerMenu(false);
      return;
    }
    const latest = nextLookup(entry);
    operations.set(entry, undefined);
    busy(state, true);
    // The pill shows the active server; keep it current when that server changes.
    // The buttons count across all servers, so any server's change can alter them.
    const after = () => {
      checkPill(pill);
      recheckSiblings(pill);
    };
    sendMessage({
      type: operation.action,
      url,
      binding: operation.binding,
      server: server.id,
    }).then(
      result => {
        // Lookups started before the action may still read the old state.
        inFlight.clear();
        if (spec.isPending(result)) {
          if (kind !== 'playlist') pendingRequests.add(pendingKey(kind, operation.binding, url));
          if (latest()) {
            show(spec.pending.label, undefined, spec.pending.title);
            if (kind === 'playlist') refresh();
          }
        } else if (latest()) refresh();
        after();
      },
      error => {
        // Like a failed lookup: Sign in or Unavailable, resolved by the next click.
        if (latest()) {
          const failed = trouble(error);
          show(failed.label, { action: failed.action }, failed.title);
        }
        after();
      },
    );
  });
  refresh();
  return entry;
}

function cleanButtons() {
  subscriptions.clear();
  closeServerMenu(false);
  document
    .querySelectorAll(
      '.archive-channel-button, .archive-video-button, .archive-audiobook-button, .archive-playlist-actions, .archive-mobile-actions',
    )
    .forEach(button => {
      button.parentElement.hasArchiveButtons = false;
      button.remove();
    });
  for (const pill of pills) if (!pill.isConnected) pills.delete(pill);
}

let oldHref = document.location.href;

function throttled(callback, time) {
  let throttleBlock = false;
  let lastArgs;
  return (...args) => {
    lastArgs = args;
    if (throttleBlock) return;
    throttleBlock = true;
    setTimeout(() => {
      throttleBlock = false;
      callback(...lastArgs);
    }, time);
  };
}

let observer = new MutationObserver(list => {
  if (openMenu && !openMenu.pill.isConnected) closeServerMenu(false);
  const currentHref = document.location.href;
  const navigated = currentHref !== oldHref;
  if (navigated) {
    cleanButtons();
    oldHref = currentHref;
  }
  // After a navigation the buttons come back even if this change only removed nodes.
  if (navigated || list.some(i => i.type === 'childList' && i.addedNodes.length > 0)) {
    ensureArchiveButtons();
  }
});

// Another saved or chosen server, or a new label, changes what the buttons show and may do.
browserType.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ('servers' in changes || 'activeServer' in changes)) refreshServers();
});

observer.observe(document.body, { attributes: false, childList: true, subtree: true });
// Check the browser session again after sign-in, expiry or account switching.
// Only visible pages poll. Unchanged sessions do not trigger another channel lookup.
let checking = false;
async function checkSessions(force = false) {
  if (document.visibilityState !== 'visible' || checking || serverListLoading) return;
  checking = true;
  const load = serverListLoad;
  try {
    const list = await sendMessage({ type: 'serverNames' }).catch(() => []);
    if (load !== serverListLoad) return;
    if (force || JSON.stringify(list) !== JSON.stringify(serverList)) refreshServers(list);
    else if (list.length) {
      for (const pill of pills) {
        if (pill.isConnected && ['playlist', 'audiobook'].includes(pillKinds.get(pill))) {
          checkPill(pill);
        }
      }
    }
  } finally {
    checking = false;
  }
}
document.addEventListener('visibilitychange', event => {
  if (event.isTrusted) checkSessions(true);
});
window.addEventListener('focus', event => {
  if (event.isTrusted) checkSessions(true);
});
window.setInterval(() => checkSessions(), 30000);
window.addEventListener('resize', fitSoon);
// Buttons built before the list arrives already check their channel.
refreshServers();
ensureArchiveButtons();
