const BUFFER_SECONDS = 3;
const BUFFER_TIMEOUT_MS = 7000;
const END_TOLERANCE = 0.05;

export function bindTimelapsePlaybackBuffer(video, status) {
  if (!video) return { cancel() {}, resume() {}, destroy() {} };
  let operation = 0;
  let pending = false;
  let replay = null;
  let resume = null;
  let retryOnce = false;
  let internalPauses = 0;
  let timer;
  let previousPreload;
  let source;
  const listeners = [];
  const observer = new MutationObserver(records => {
    if ((pending || replay?.unsettled || retryOnce) && (records.some(record => record.target === video && record.attributeName === 'src') || !visible())) cancel();
  });

  function visible() {
    const pane = video.closest('.tab-pane');
    return video.isConnected && !document.hidden && !video.closest('[hidden]') &&
      (!pane || pane.classList.contains('active')) &&
      getComputedStyle(video).display !== 'none' && getComputedStyle(video).visibility !== 'hidden';
  }

  function setStatus(message = '') {
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('visually-hidden', !message);
  }

  function clear(message = '', keepObserver = false) {
    clearTimeout(timer);
    if (!keepObserver) observer.disconnect();
    if (pending) {
      if (previousPreload === null) video.removeAttribute('preload');
      else video.setAttribute('preload', previousPreload);
    }
    pending = false;
    setStatus(message);
  }

  function retire(pauseReplay) {
    operation++;
    const shouldPause = pauseReplay && replay?.unsettled && video.getAttribute('src') === replay.source && !video.paused;
    replay = null;
    resume = null;
    retryOnce = false;
    clear();
    if (shouldPause) pauseForBuffer();
  }

  function cancel() { retire(true); }

  function valid() {
    return pending && visible() && video.paused && !video.seeking && !video.error &&
      video.getAttribute('src') === source && Boolean(source);
  }

  function buffered() {
    const time = video.currentTime;
    if (!Number.isFinite(time)) return false;
    const remaining = Number.isFinite(video.duration) ? Math.max(0, video.duration - time) : BUFFER_SECONDS;
    if (Number.isFinite(video.duration) && remaining <= END_TOLERANCE) return true;
    const required = Math.min(BUFFER_SECONDS, remaining);
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= time && video.buffered.end(i) >= time + required - END_TOLERANCE) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  function start() {
    if (!valid()) return cancel();
    const current = operation;
    const attempt = { source, unsettled: true, playEventSeen: false };
    replay = attempt;
    clear('', true);
    const settle = () => {
      if (replay !== attempt || current !== operation || !attempt.unsettled) return;
      if (video.paused || !visible() || video.getAttribute('src') !== attempt.source) return cancel();
      attempt.unsettled = false;
      observer.disconnect();
      if (attempt.playEventSeen) replay = null;
    };
    const fallback = error => {
      if (replay !== attempt || current !== operation || !attempt.unsettled) return;
      replay = null;
      if (error?.name !== 'NotAllowedError' || !visible() ||
          video.getAttribute('src') !== attempt.source) {
        observer.disconnect();
        return;
      }
      retryOnce = true;
      setStatus('Ready. Press Play again.');
    };
    try {
      Promise.resolve(video.play()).then(settle, fallback);
    } catch (error) {
      fallback(error);
    }
  }

  function check() {
    if (!pending) return;
    if (!valid()) cancel();
    else if (buffered()) start();
  }

  function listen(target, type, handler) {
    target.addEventListener(type, handler);
    listeners.push([target, type, handler]);
  }

  function pauseForBuffer() {
    if (!video.paused) {
      internalPauses++;
      video.pause();
    }
  }

  setStatus('');
  listen(video, 'play', () => {
    if (video.paused) return;
    if (resume) {
      if (video.getAttribute('src') === resume.source) { resume = null; return; }
      resume = null;
    }
    if (replay) {
      replay.playEventSeen = true;
      if (!replay.unsettled) replay = null;
      return;
    }
    if (retryOnce) { retryOnce = false; observer.disconnect(); setStatus(''); return; }
    if (pending) { pauseForBuffer(); return; }
    if (!visible() || video.seeking || video.error || !video.getAttribute('src') || buffered()) return;
    cancel();
    source = video.getAttribute('src');
    previousPreload = video.getAttribute('preload');
    pending = true;
    setStatus('Buffering video…');
    pauseForBuffer();
    video.preload = 'auto';
    observer.observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['src', 'hidden', 'class'] });
    timer = setTimeout(start, BUFFER_TIMEOUT_MS);
    check();
  });
  listen(video, 'pause', () => {
    if (internalPauses > 0) { internalPauses--; return; }
    // The browser may deliver Pause after the user has already requested a new Play.
    if (pending || replay || resume || retryOnce) retire(false);
  });
  listen(video, 'playing', () => {
    if (!replay?.unsettled) return;
    if (video.paused) return;
    if (!visible() || video.getAttribute('src') !== replay.source) return cancel();
    replay.unsettled = false;
    observer.disconnect();
    if (replay.playEventSeen) replay = null;
  });
  for (const type of ['progress', 'loadedmetadata', 'canplay', 'canplaythrough', 'durationchange']) listen(video, type, check);
  listen(video, 'seeking', () => {
    // Reload restores the old position before its source-bound programmatic Play.
    if (!resume || video.getAttribute('src') !== resume.source) cancel();
  });
  for (const type of ['emptied', 'error']) listen(video, type, cancel);
  listen(document, 'visibilitychange', () => { if (document.hidden) cancel(); });
  listen(window, 'pagehide', cancel);
  return {
    cancel,
    resume() {
      const token = { source: video.getAttribute('src') };
      resume = token;
      try {
        const result = video.play();
        Promise.resolve(result).then(
          () => { if (resume === token) resume = null; },
          () => { if (resume === token) resume = null; }
        );
      } catch {
        if (resume === token) resume = null;
      }
    },
    destroy() { cancel(); for (const [target, type, handler] of listeners) target.removeEventListener(type, handler); }
  };
}
