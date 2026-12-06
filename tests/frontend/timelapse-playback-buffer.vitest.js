import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindTimelapsePlaybackBuffer } from '../../public/app/features/core/timelapse-playback-buffer.js';
import { init, reloadTimelapsePlayer, updateTimelapsePlayer } from '../../public/app/features/core/timelapse-player.js';

let video, status, ranges, binding, play, paused;
function setRanges(value) { ranges = value; video.dispatchEvent(new Event('progress')); }
function nativePlay() { paused = false; video.dispatchEvent(new Event('play')); }

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `<div class="tab-pane active"><div id="timelapse-player-card">
    <video id="timelapse-player" src="/video.mp4" preload="metadata"></video>
    <p id="timelapse-playback-buffer-status" class="timelapse-playback-buffer-status visually-hidden" role="status"></p></div></div>`;
  video = document.getElementById('timelapse-player');
  status = document.getElementById('timelapse-playback-buffer-status');
  ranges = [];
  paused = true;
  Object.defineProperties(video, {
    paused: { configurable: true, get: () => paused },
    readyState: { configurable: true, value: 1 },
    duration: { configurable: true, value: 20 },
    currentTime: { configurable: true, writable: true, value: 5 },
    buffered: { configurable: true, get: () => ({ length: ranges.length,
      start: i => ranges[i][0], end: i => ranges[i][1] }) }
  });
  play = vi.fn(() => { nativePlay(); return Promise.resolve(); });
  video.play = play;
  video.pause = vi.fn(() => { paused = true; video.dispatchEvent(new Event('pause')); });
  video.load = vi.fn();
  binding = bindTimelapsePlaybackBuffer(video, status);
});
afterEach(() => {
  binding?.destroy();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('default native buffered playback', () => {
  it('does not eagerly preload before play and keeps idle status visually hidden', () => {
    expect(video.preload).toBe('metadata');
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
  });

  it('defers native play for one contiguous current range, shows live status, and ignores duplicate play', () => {
    nativePlay();
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(video.preload).toBe('auto');
    expect(status.textContent).toBe('Buffering video…');
    expect(status.classList.contains('visually-hidden')).toBe(false);
    nativePlay();
    setRanges([[0, 5.5], [5.6, 12]]);
    expect(play).not.toHaveBeenCalled();
    setRanges([[5, 8]]);
    expect(play).toHaveBeenCalledTimes(1);
    expect(video.preload).toBe('metadata');
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
  });

  it('passes through already buffered play, short remaining clips, and zero-remaining clips', () => {
    Object.defineProperty(video, 'duration', { configurable: true, value: 6 });
    ranges = [[4, 5.97]];
    nativePlay();
    expect(video.pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();

    paused = true;
    ranges = [];
    Object.defineProperty(video, 'duration', { configurable: true, value: 0 });
    video.currentTime = 0;
    nativePlay();
    expect(video.pause).not.toHaveBeenCalled();
    expect(status.classList.contains('visually-hidden')).toBe(true);

    paused = true;
    Object.defineProperty(video, 'duration', { configurable: true, value: 20 });
    video.currentTime = 20;
    nativePlay();
    expect(video.pause).not.toHaveBeenCalled();
    expect(status.classList.contains('visually-hidden')).toBe(true);
  });

  it('does not intercept a stale play event whose element is paused', () => {
    video.dispatchEvent(new Event('play'));
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.preload).toBe('metadata');
  });

  it('replays once at deadline and allows one native retry after rejection', async () => {
    play.mockRejectedValue(new DOMException('blocked', 'NotAllowedError'));
    nativePlay();
    await vi.advanceTimersByTimeAsync(7000);
    expect(play).toHaveBeenCalledTimes(1);
    expect(status.textContent).toBe('Ready. Press Play again.');
    expect(status.classList.contains('visually-hidden')).toBe(false);
    expect(video.preload).toBe('metadata');
    nativePlay();
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
    nativePlay();
    expect(video.pause).toHaveBeenCalledTimes(2);
  });

  it('clears a pending manual-retry prompt when the player panel is hidden', async () => {
    play.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'));
    nativePlay();
    await vi.advanceTimersByTimeAsync(7000);
    expect(status.textContent).toBe('Ready. Press Play again.');
    expect(status.classList.contains('visually-hidden')).toBe(false);
    video.closest('.tab-pane').classList.remove('active');
    await Promise.resolve();
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
    video.closest('.tab-pane').classList.add('active');
    nativePlay();
    expect(video.pause).toHaveBeenCalledTimes(2);
    expect(status.textContent).toBe('Buffering video…');
  });

  it.each(['seeking', 'emptied', 'error'])('cancels on %s', event => {
    nativePlay();
    video.dispatchEvent(new Event(event));
    vi.advanceTimersByTime(8000);
    expect(play).not.toHaveBeenCalled();
    expect(video.preload).toBe('metadata');
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
  });

  it('cancels source changes, tab visibility, and pagehide', async () => {
    nativePlay();
    video.src = '/different.mp4';
    await Promise.resolve();
    vi.advanceTimersByTime(8000);
    expect(play).not.toHaveBeenCalled();
    nativePlay();
    video.closest('.tab-pane').classList.remove('active');
    await Promise.resolve();
    vi.advanceTimersByTime(8000);
    expect(play).not.toHaveBeenCalled();
    video.closest('.tab-pane').classList.add('active');
    nativePlay();
    window.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(8000);
    expect(play).not.toHaveBeenCalled();
    expect(status.classList.contains('visually-hidden')).toBe(true);
  });

  it('binds unconditionally without experimental flags, retains same-source polling, and cancels reload or replacement', () => {
    binding.destroy();
    binding = null;
    init({ state: { demoModeActive: true } });
    updateTimelapsePlayer('/video.mp4', { size: 123 });
    nativePlay();
    expect(status.textContent).toBe('Buffering video…');
    expect(status.classList.contains('visually-hidden')).toBe(false);
    updateTimelapsePlayer('/video.mp4', { size: 123 });
    setRanges([[5, 8]]);
    expect(play).toHaveBeenCalledTimes(1);
    expect(status.classList.contains('visually-hidden')).toBe(true);
    ranges = [];
    nativePlay();
    reloadTimelapsePlayer();
    vi.advanceTimersByTime(8000);
    expect(play).toHaveBeenCalledTimes(1);
    expect(status.classList.contains('visually-hidden')).toBe(true);
    nativePlay();
    updateTimelapsePlayer('/next.mp4', {});
    vi.advanceTimersByTime(8000);
    expect(play).toHaveBeenCalledTimes(1);
    expect(status.classList.contains('visually-hidden')).toBe(true);
    init({});
  });

  it('cancels an unsettled owned replay when hidden without stale fallback', async () => {
    let reject;
    play.mockImplementation(() => {
      paused = false;
      setTimeout(() => video.dispatchEvent(new Event('play')), 0);
      return new Promise((_resolve, fail) => { reject = fail; });
    });
    video.pause = vi.fn(() => { paused = true; setTimeout(() => video.dispatchEvent(new Event('pause')), 0); });
    nativePlay();
    setRanges([[5, 8]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(paused).toBe(false);
    video.closest('.tab-pane').hidden = true;
    await Promise.resolve();
    expect(paused).toBe(true);
    reject(new DOMException('blocked', 'NotAllowedError'));
    await Promise.resolve();
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
    expect(video.preload).toBe('metadata');
  });

  it('does not rebuffer queued owned play or pause settled playback', async () => {
    let resolve;
    play.mockImplementation(() => {
      paused = false;
      setTimeout(() => video.dispatchEvent(new Event('play')), 0);
      return new Promise(done => { resolve = done; });
    });
    video.pause = vi.fn(() => { paused = true; setTimeout(() => video.dispatchEvent(new Event('pause')), 0); });
    nativePlay();
    setRanges([[5, 8]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(video.pause).toHaveBeenCalledTimes(1);
    resolve();
    await Promise.resolve();
    expect(video.pause).toHaveBeenCalledTimes(1);
    expect(paused).toBe(false);
  });

  it('ignores an AbortError after manual pause during deferred replay', async () => {
    let reject;
    play.mockImplementation(() => {
      paused = false;
      setTimeout(() => video.dispatchEvent(new Event('play')), 0);
      return new Promise((_resolve, fail) => { reject = fail; });
    });
    video.pause = vi.fn(() => { paused = true; setTimeout(() => video.dispatchEvent(new Event('pause')), 0); });
    nativePlay();
    setRanges([[5, 8]]);
    await vi.advanceTimersByTimeAsync(0);
    video.pause();
    await vi.advanceTimersByTimeAsync(0);
    reject(new DOMException('interrupted', 'AbortError'));
    await Promise.resolve();
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
    expect(paused).toBe(true);
  });

  it('does not let a late Pause notification pause a newer native Play', async () => {
    let reject;
    play.mockImplementation(() => {
      paused = false;
      setTimeout(() => video.dispatchEvent(new Event('play')), 0);
      return new Promise((_resolve, fail) => { reject = fail; });
    });
    video.pause.mockImplementation(() => { paused = true; setTimeout(() => video.dispatchEvent(new Event('pause')), 0); });
    nativePlay();
    setRanges([[5, 8]]);
    await vi.advanceTimersByTimeAsync(0);
    video.pause();
    paused = false; // The user requested Play again before the browser delivered the previous Pause.
    await vi.advanceTimersByTimeAsync(0);
    expect(paused).toBe(false);
    expect(video.pause).toHaveBeenCalledTimes(2);
    video.dispatchEvent(new Event('play'));
    reject(new DOMException('interrupted', 'AbortError'));
    await Promise.resolve();
    expect(status.textContent).toBe('');
    expect(status.classList.contains('visually-hidden')).toBe(true);
    expect(paused).toBe(false);
  });

  it.each([0, 5])('reload resumes an active unbuffered player at %is despite the native event order', async position => {
    binding.destroy();
    binding = null;
    init({});
    video.currentTime = position;
    paused = false;
    let resolvePlay;
    play.mockImplementation(() => {
      paused = false;
      return new Promise(resolve => { resolvePlay = resolve; });
    });
    reloadTimelapsePlayer();
    await Promise.resolve();
    // At a restored nonzero position the queued event can arrive before Play,
    // even if the native seek has completed by the time the Play listener runs.
    if (position > 0) video.dispatchEvent(new Event('seeking'));
    video.dispatchEvent(new Event('play'));
    resolvePlay();
    await Promise.resolve();
    expect(play).toHaveBeenCalledTimes(1);
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.preload).toBe('metadata');
    init({});
  });
});
