// Re:ANIME Auto Level — FlixCloud frame observer/controller.
// Only observes until the background arms this frame for the automation tab.
(() => {
  const params = new URLSearchParams(location.search);
  const isEmbed =
    window.top !== window ||
    params.has('project_r_ts') ||
    (document.referrer || '').includes('reanime.cz');
  if (!isEmbed) return;

  let attached = null;
  let armed = false;
  let lastSentAt = 0;
  let lastSentKey = '';
  let timer = null;

  function sendBackground(payload) {
    try {
      return chrome.runtime.sendMessage(payload).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined);
    }
  }

  function pickVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (!videos.length) return null;
    videos.sort((a, b) => {
      const areaA = (a.clientWidth || 0) * (a.clientHeight || 0);
      const areaB = (b.clientWidth || 0) * (b.clientHeight || 0);
      if (areaA !== areaB) return areaB - areaA;
      const durA = Number.isFinite(a.duration) ? a.duration : 0;
      const durB = Number.isFinite(b.duration) ? b.duration : 0;
      return durB - durA;
    });
    return videos[0];
  }

  function readState(video) {
    if (!video) return null;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    return {
      t: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      d: duration,
      paused: !!video.paused,
      ended: !!video.ended,
      muted: !!video.muted,
      volume: Number(video.volume),
      readyState: Number(video.readyState),
      networkState: Number(video.networkState),
      error: video.error ? String(video.error.message || video.error.code || 'video error') : null
    };
  }

  function currentVideo() {
    if (attached && attached.isConnected) return attached;
    const found = pickVideo();
    if (found && found !== attached) attach(found);
    return attached && attached.isConnected ? attached : null;
  }

  function pushState(force = false) {
    const video = currentVideo();
    if (!video) return null;
    const state = readState(video);
    if (!state) return null;
    const now = Date.now();
    const key = `${Math.floor(state.t)}|${Math.floor(state.d)}|${state.paused}|${state.ended}|${state.readyState}|${state.error || ''}`;
    if (!force) {
      if (now - lastSentAt < 700) return state;
      if (key === lastSentKey && now - lastSentAt < 2500) return state;
    }
    lastSentAt = now;
    lastSentKey = key;
    sendBackground({ type: 'FLIX_STATE', state });
    return state;
  }

  function onVideoEvent() {
    if (!armed) return;
    pushState(false);
  }

  function attach(video) {
    if (attached === video) {
      if (armed) pushState(true);
      return;
    }
    if (attached) {
      attached.removeEventListener('loadedmetadata', onVideoEvent);
      attached.removeEventListener('durationchange', onVideoEvent);
      attached.removeEventListener('timeupdate', onVideoEvent);
      attached.removeEventListener('play', onVideoEvent);
      attached.removeEventListener('playing', onVideoEvent);
      attached.removeEventListener('pause', onVideoEvent);
      attached.removeEventListener('ended', onVideoEvent);
      attached.removeEventListener('waiting', onVideoEvent);
      attached.removeEventListener('error', onVideoEvent);
    }
    attached = video;
    video.addEventListener('loadedmetadata', onVideoEvent);
    video.addEventListener('durationchange', onVideoEvent);
    video.addEventListener('timeupdate', onVideoEvent);
    video.addEventListener('play', onVideoEvent);
    video.addEventListener('playing', onVideoEvent);
    video.addEventListener('pause', onVideoEvent);
    video.addEventListener('ended', onVideoEvent);
    video.addEventListener('waiting', onVideoEvent);
    video.addEventListener('error', onVideoEvent);
    if (armed) pushState(true);
  }

  function arm() {
    if (!armed) {
      armed = true;
      if (!timer) {
        timer = setInterval(() => {
          if (!armed) return;
          const video = currentVideo();
          if (video) pushState(false);
        }, 1200);
      }
    }
    const video = pickVideo();
    if (video) attach(video);
    return pushState(true);
  }

  function applyPlay() {
    const video = pickVideo();
    if (!video) return null;
    attach(video);
    video.muted = true;
    const promise = video.play();
    if (promise && typeof promise.catch === 'function') promise.catch(() => {});
    return pushState(true);
  }

  function applyPause() {
    const video = pickVideo();
    if (!video) return null;
    attach(video);
    video.pause();
    return pushState(true);
  }

  function applySeek(value) {
    const video = pickVideo();
    if (!video) return null;
    attach(video);
    const target = Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
    try {
      if (video.readyState >= 1) video.currentTime = target;
      else {
        const once = () => {
          try {
            video.currentTime = target;
          } catch {}
          video.removeEventListener('loadedmetadata', once);
        };
        video.addEventListener('loadedmetadata', once);
      }
    } catch {}
    return pushState(true);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return undefined;

    if (message.type === 'FLIX_ARM') {
      arm();
      sendResponse({ ok: true, state: readState(currentVideo()) });
      return undefined;
    }

    if (message.type === 'FLIX_GET_STATE') {
      const video = currentVideo();
      if (!video) {
        sendResponse({ ok: false });
        return undefined;
      }
      if (armed) pushState(true);
      sendResponse({ ok: true, state: readState(video) });
      return undefined;
    }

    if (message.type === 'FLIX_PLAY') {
      sendResponse({ ok: true, state: applyPlay() });
      return undefined;
    }

    if (message.type === 'FLIX_PAUSE') {
      sendResponse({ ok: true, state: applyPause() });
      return undefined;
    }

    if (message.type === 'FLIX_SEEK') {
      sendResponse({ ok: true, state: applySeek(message.value) });
      return undefined;
    }

    if (message.type === 'FLIX_DISARM') {
      armed = false;
      sendResponse({ ok: true });
      return undefined;
    }

    return undefined;
  });

  // Watch for a player inserted after load, without waking the worker.
  const observer = new MutationObserver(() => {
    if (armed) currentVideo();
  });
  const observeRoot = () => {
    if (document.documentElement) {
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
  };
  if (document.documentElement) observeRoot();
  else window.addEventListener('DOMContentLoaded', observeRoot, { once: true });
})();
