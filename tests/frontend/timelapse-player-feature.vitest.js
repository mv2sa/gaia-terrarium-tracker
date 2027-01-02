import { beforeEach, describe, expect, it, vi } from 'vitest';
import { init, setTimelapsePlayerVisible, updateTimelapsePlayer } from '../../public/app/features/core/timelapse-player.js';

function setupTimelapse() {
  document.body.innerHTML = `
    <div id="timelapse-player-card" hidden>
      <div class="timelapse-player-shell"><video id="timelapse-player"></video></div>
      <span id="timelapse-player-meta"></span>
    </div>
    <a id="link-watch-timelapse"></a>
    <a id="link-download-timelapse"></a>
  `;
  Object.defineProperty(window.HTMLMediaElement.prototype, 'load', { configurable: true, value: vi.fn() });
  const ctx = {
    deps: {
      isCameraUnavailableMediaUrl: vi.fn(url => url === 'poster-unavailable'),
      renderCameraUnavailableMedia: vi.fn(() => '<div class="timelapse-poster-unavailable">Poster unavailable</div>')
    },
    actions: {}
  };
  init(ctx);
  return ctx;
}

describe('features/core/timelapse-player', () => {
  beforeEach(() => {
    setupTimelapse();
  });

  it('updates the timelapse player source, poster, links, and metadata', () => {
    setupTimelapse();

    updateTimelapsePlayer('/timelapse.mp4', { mtime: '2026-07-10T12:00:00Z', size: 2048 }, true, '/poster.jpg');

    const video = document.getElementById('timelapse-player');
    expect(document.getElementById('timelapse-player-card').hidden).toBe(false);
    expect(video.src).toBe('http://localhost:3000/timelapse.mp4?v=2026-07-10T12%3A00%3A00Z');
    expect(video.poster).toBe('http://localhost:3000/poster.jpg?v=2026-07-10T12%3A00%3A00Z');
    expect(document.getElementById('link-watch-timelapse').href).toBe(video.src);
    expect(document.getElementById('link-download-timelapse').href).toBe(video.src);
    expect(document.getElementById('timelapse-player-meta').textContent).toMatch(/HD 1080p · 2\.0 KB/);
  });

  it('renders and clears the poster-unavailable notice when hiding the player', () => {
    const ctx = setupTimelapse();

    updateTimelapsePlayer('/timelapse.mp4', { size: 1024 }, false, null);

    const player = document.getElementById('timelapse-player');
    player.dispatchEvent(new Event('playing'));
    expect(document.querySelector('.timelapse-poster-unavailable')?.textContent).toBe('No preview image for this video.');
    expect(document.getElementById('link-download-timelapse').href).toBe(player.src);
    expect(document.getElementById('link-watch-timelapse').href).toBe(player.src);
    expect(document.getElementById('timelapse-player').hasAttribute('poster')).toBe(false);

    setTimelapsePlayerVisible(false);
    expect(document.getElementById('timelapse-player-card').hidden).toBe(true);
    expect(document.getElementById('timelapse-player').hasAttribute('src')).toBe(false);
    expect(document.querySelector('.timelapse-poster-unavailable')).toBeNull();
  });
});
