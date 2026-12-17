'use strict';

// Executed only in the temporary first-party tab.
async function archivarSession(baseUrl, path, payload, method, accountId, generation) {
  const base = new URL(baseUrl);
  if (
    window.top !== window ||
    location.origin !== base.origin ||
    !location.pathname.startsWith(base.pathname)
  ) {
    throw new Error('Session origin changed');
  }
  const allowed =
    /^api\/(user\/(account|logout)\/|channel\/(?:|request\/|search\/\?q=[^#]*|(?:UC[A-Za-z0-9_-]{22})\/follow\/)|download\/(?:[A-Za-z0-9_-]{11}\/)?|video\/[A-Za-z0-9_-]{11}\/)$/;
  const verbAllowed =
    method === 'GET'
      ? /^(api\/user\/account\/|api\/channel\/(request\/|search\/\?q=)|api\/video\/|api\/download\/[A-Za-z0-9_-]{11}\/$)/.test(
          path,
        )
      : method === 'DELETE'
        ? /\/follow\/$/.test(path)
        : method === 'POST' &&
          /^(api\/user\/logout\/|api\/channel\/(?:request\/|UC[A-Za-z0-9_-]{22}\/follow\/)?$|api\/download\/$)/.test(
            path,
          );
  const playlistWrite =
    method === 'POST' && /^api\/playlist\/(?:[A-Za-z0-9_-]{2,34}\/)?$/.test(path);
  const cookieUpload = method === 'PUT' && path === 'api/appsettings/cookie/';
  if (!cookieUpload && !playlistWrite && (!verbAllowed || !allowed.test(path))) {
    throw new Error('Session action not allowed');
  }
  const firefox = typeof content !== 'undefined' && Boolean(content.fetch);
  const initialCsrf = document.cookie.split('; ').find(item => item.startsWith('csrftoken='));
  const controller = new window.AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  async function request(endpoint, body, verb) {
    const csrf = document.cookie
      .split('; ')
      .find(item => item.startsWith('csrftoken='))
      ?.slice(10);
    const options = {
      method: verb,
      signal: controller.signal,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(csrf ? { 'X-CSRFToken': csrf } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    let response;
    try {
      const target = new URL(endpoint, base).href;
      response = firefox
        ? await content.fetch(target, cloneInto(options, window, { wrapReflectors: true }))
        : await fetch(target, options);
    } catch {
      throw new Error('Could not connect to server (redirects are not allowed)');
    }
    if (!response.ok) {
      throw new Error(
        `Server returned HTTP ${response.status}: ${{ 400: 'Invalid channel input', 401: 'Session expired; sign in again', 403: 'Session expired or action forbidden; sign in again', 404: 'Not found', 409: 'Not accepted', 429: 'Too many pending requests; retry later' }[response.status] || 'Server failure'}`,
      );
    }
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new Error('The server answered with a sign-in page or invalid data. Sign in again.');
    }
  }
  try {
    const account = await request('api/user/account/', undefined, 'GET');
    if (
      !Number.isInteger(account?.id) ||
      typeof account.name !== 'string' ||
      typeof account.can_administer !== 'boolean' ||
      typeof account.can_manage_app !== 'boolean'
    ) {
      throw new Error('Invalid account response');
    }
    if (accountId !== undefined && account.id !== accountId) {
      throw new Error('Account changed; refresh the buttons');
    }
    if (path === 'api/user/account/') return account;
    if (method !== 'GET' && (!Number.isInteger(accountId) || !initialCsrf)) {
      throw new Error('Account changed; sign in again');
    }
    if (
      (cookieUpload || playlistWrite || path === 'api/channel/' || path === 'api/download/') &&
      !account.can_manage_app
    ) {
      throw new Error('Administrator required');
    }
    if (initialCsrf !== document.cookie.split('; ').find(item => item.startsWith('csrftoken='))) {
      throw new Error('Account changed; refresh the buttons');
    }
    const fence = await (typeof browser !== 'undefined' ? browser : chrome).runtime.sendMessage({
      type: 'sessionFence',
      accountId,
      generation,
    });
    if (
      !fence?.success ||
      controller.signal.aborted ||
      initialCsrf !== document.cookie.split('; ').find(item => item.startsWith('csrftoken='))
    ) {
      throw new Error('Account changed; refresh the buttons');
    }
    return await request(path, payload, method);
  } catch (error) {
    if (controller.signal.aborted) return Promise.reject(new Error('Server request timed out'));
    return Promise.reject(
      new Error(
        /^Server returned|^The server answered|^Account changed|^Invalid account|^Administrator|^Could not connect/.test(
          error.message,
        )
          ? error.message
          : 'Session unavailable; sign in again',
      ),
    );
  } finally {
    clearTimeout(timer);
  }
}

// Return the result to executeScript. Keep request data out of URLs and injected source.
(typeof browser !== 'undefined' ? browser : chrome).runtime
  .sendMessage({ type: 'sessionWrite' })
  .then(async job => {
    if (!job?.success) return { ok: false };
    try {
      return { ok: true, value: await archivarSession(...job.value) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
