/* v8 ignore start -- Timelapse player DOM orchestration extracted from public/app.js; covered by focused Vitest and smoke tests. */
import * as timelapse from './timelapse.js';

let timelapsePlayerCard = null;
let timelapsePlayer = null;
let linkWatchTimelapse = null;
let linkDownloadTimelapse = null;
let timelapsePlayerMeta = null;

export function init(ctx) {
  timelapsePlayerCard = document.getElementById('timelapse-player-card');
  timelapsePlayer = document.getElementById('timelapse-player');
  linkWatchTimelapse = document.getElementById('link-watch-timelapse');
  linkDownloadTimelapse = document.getElementById('link-download-timelapse');
  timelapsePlayerMeta = document.getElementById('timelapse-player-meta');
  return ctx;
}

function setTimelapsePlayerVisible(visible) {
  if (!timelapsePlayerCard) return;
  timelapsePlayerCard.hidden = !visible;
  if (!visible && timelapsePlayer) {
    timelapsePlayer.removeAttribute('src');
    renderTimelapsePosterUnavailableNotice(false);
    timelapsePlayer.load();
  }
}

function renderTimelapsePosterUnavailableNotice(show) {
  const shell = timelapsePlayer?.closest('.timelapse-player-shell');
  if (!shell) return;
  const existing = shell.parentElement?.querySelector('.timelapse-poster-unavailable');
  if (existing) existing.remove();
  if (show) {
    shell.insertAdjacentHTML('afterend', '<p class="section-desc timelapse-poster-unavailable">Camera preview unavailable.</p>');
  }
}

function updateTimelapsePlayer(videoUrl, videoStats, downscaleHd = false, posterUrl = null) {
  if (!timelapsePlayerCard || !timelapsePlayer || !videoUrl) return;

  const playerUrl = timelapse.timelapseUrlWithCacheBust(videoUrl, videoStats);
  const posterCacheKey = videoStats?.mtime || videoStats?.size || Date.now();
  const posterUnavailable = !posterUrl;
  setTimelapsePlayerVisible(true);

  if (timelapsePlayer.src !== new URL(playerUrl, window.location.origin).href) {
    timelapsePlayer.src = playerUrl;
    timelapsePlayer.load();
  }
  if (posterUrl && !posterUnavailable) {
    timelapsePlayer.poster = timelapse.mediaUrlWithCacheBust(posterUrl, posterCacheKey);
  } else {
    timelapsePlayer.removeAttribute('poster');
  }
  renderTimelapsePosterUnavailableNotice(posterUnavailable);

  if (linkWatchTimelapse) {
    linkWatchTimelapse.href = playerUrl;
  }
  if (linkDownloadTimelapse) {
    linkDownloadTimelapse.href = playerUrl;
  }

  if (timelapsePlayerMeta) {
    timelapsePlayerMeta.textContent = timelapse.buildTimelapsePlayerMetaText(videoStats, downscaleHd);
  }
}

function reloadTimelapsePlayer() {
  if (!timelapsePlayer || !timelapsePlayer.src) return;
  const wasPaused = timelapsePlayer.paused;
  const currentTime = timelapsePlayer.currentTime;
  timelapsePlayer.load();
  const restorePlayback = () => {
    if (Number.isFinite(currentTime) && currentTime > 0) {
      timelapsePlayer.currentTime = currentTime;
    }
    if (!wasPaused) {
      timelapsePlayer.play().catch(() => {});
    }
  };
  if (timelapsePlayer.readyState >= HTMLMediaElement.HAVE_METADATA) {
    restorePlayback();
  } else {
    timelapsePlayer.addEventListener('loadedmetadata', restorePlayback, { once: true });
  }
}

export {
  setTimelapsePlayerVisible,
  renderTimelapsePosterUnavailableNotice,
  updateTimelapsePlayer,
  reloadTimelapsePlayer
};
