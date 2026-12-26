// Re:ANIME content bridge: same-origin API proxy, sign-in watch, and a relay
// from the real video clock back to the site's own progress handler.
(() => {
  const STATE_PATH = '/api/v1/user';
  let loginTimer = null;
  let loginBusy = false;

  function sendBackground(payload) {
    try {
      return chrome.runtime.sendMessage(payload).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined);
    }
  }

  function pageInfo() {
    return {
      href: location.href,
      path: location.pathname,
      title: document.title,
      readyState: document.readyState,
      ts: Date.now()
    };
  }

  function notifyPage() {
    sendBackground({ type: 'RN_PAGE_READY', ...pageInfo() });
  }

  function playerFrame() {
    const frame = document.getElementById('video-player');
    return frame && frame.contentWindow ? frame : null;
  }

  function postToPlayer(message) {
    const frame = playerFrame();
    if (!frame) return false;
    try {
      frame.contentWindow.postMessage(message, '*');
      return true;
    } catch {
      return false;
    }
  }

  async function checkSignedIn() {
    if (loginBusy) return;
    loginBusy = true;
    try {
      const res = await fetch(STATE_PATH, {
        credentials: 'include',
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const user = data && data.user;
        if (user) {
          stopLoginWatch();
          sendBackground({
            type: 'RN_AUTH_OK',
            user: {
              username: user.username || '',
              name: user.displayName || user.name || user.username || ''
            }
          });
        }
      }
    } catch {
      // Offline or navigation in flight; the next tick tries again.
    } finally {
      loginBusy = false;
    }
  }

  function startLoginWatch() {
    if (loginTimer) clearInterval(loginTimer);
    checkSignedIn();
    loginTimer = setInterval(checkSignedIn, 4000);
  }

  function stopLoginWatch() {
    if (loginTimer) clearInterval(loginTimer);
    loginTimer = null;
  }

  // The page's own progress handler consumes these messages from its player
  // iframe. Every value here comes from the real <video> clock; sending it
  // keeps the site's save throttle from stalling in a background tab.
  function relayProgress(message) {
    if (!message || typeof message.currentTime !== 'number' || typeof message.duration !== 'number') return;
    if (!Number.isFinite(message.currentTime) || !Number.isFinite(message.duration) || message.duration <= 0) return;
    const status = message.paused ? 'Paused' : 'Playing';
    window.postMessage({ playerStatus: status }, '*');
    window.postMessage(
      {
        currentTime: message.currentTime,
        duration: message.duration,
        playerStatus: status
      },
      '*'
    );
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return undefined;

    if (message.type === 'RN_PING') {
      sendResponse({ ok: true, ...pageInfo() });
      return undefined;
    }

    if (message.type === 'RN_FETCH') {
      (async () => {
        try {
          const init = {
            method: message.method || 'GET',
            credentials: 'include',
            cache: 'no-store',
            headers: {
              Accept: message.accept || 'application/json'
            }
          };
          if (message.body !== undefined) {
            init.headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(message.body);
          }
          const res = await fetch(message.path, init);
          const text = await res.text();
          sendResponse({ ok: res.ok, status: res.status, text });
        } catch (error) {
          sendResponse({ ok: false, status: 0, text: '', error: String((error && error.message) || error) });
        }
      })();
      return true;
    }

    if (message.type === 'RN_WAIT_LOGIN') {
      startLoginWatch();
      sendResponse({ ok: true });
      return undefined;
    }

    if (message.type === 'RN_STOP_LOGIN') {
      stopLoginWatch();
      sendResponse({ ok: true });
      return undefined;
    }

    if (message.type === 'RN_WATCH_NUDGE') {
      const sent = postToPlayer({ command: 'getTime' });
      setTimeout(() => postToPlayer({ command: 'getStatus' }), 60);
      sendResponse({ ok: sent });
      return undefined;
    }

    if (message.type === 'RN_WATCH_PLAY') {
      sendResponse({ ok: postToPlayer({ command: 'play' }) });
      return undefined;
    }

    if (message.type === 'RN_WATCH_PAUSE') {
      sendResponse({ ok: postToPlayer({ command: 'pause' }) });
      return undefined;
    }

    if (message.type === 'RN_WATCH_SEEK') {
      const value = Number.isFinite(Number(message.value)) ? Math.max(0, Number(message.value)) : 0;
      sendResponse({ ok: postToPlayer({ command: 'seek', value }) });
      return undefined;
    }

    if (message.type === 'RN_WATCH_RELAY') {
      relayProgress(message);
      sendResponse({ ok: true });
      return undefined;
    }

    return undefined;
  });

  notifyPage();
  window.addEventListener('load', notifyPage);
  window.addEventListener('popstate', notifyPage);
  window.addEventListener('hashchange', notifyPage);

  let lastHref = location.href;
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    notifyPage();
  }, 1500);
})();
