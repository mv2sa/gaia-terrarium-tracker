/* v8 ignore start -- Timelapse player DOM orchestration extracted from public/app.js; covered by focused Vitest and smoke tests. */
import * as timelapse from './timelapse.js';
import { bindTimelapsePlaybackBuffer } from './timelapse-playback-buffer.js';

let timelapsePlayerCard = null;
let timelapsePlayer = null;
let linkWatchTimelapse = null;
let linkDownloadTimelapse = null;
let timelapsePlayerMeta = null;
let playbackBuffer = null;
let reloadGeneration = 0;

export function init(ctx) {
  reloadGeneration++;
  playbackBuffer?.destroy();
  timelapsePlayerCard = document.getElementById('timelapse-player-card');
  timelapsePlayer = document.getElementById('timelapse-player');
  linkWatchTimelapse = document.getElementById('link-watch-timelapse');
  linkDownloadTimelapse = document.getElementById('link-download-timelapse');
  timelapsePlayerMeta = document.getElementById('timelapse-player-meta');
  playbackBuffer = bindTimelapsePlaybackBuffer(
    timelapsePlayer,
    document.getElementById('timelapse-playback-buffer-status')
  );
  return ctx;
}

function setTimelapsePlayerVisible(visible) {
  if (!visible) {
    reloadGeneration++;
    playbackBuffer?.cancel();
    linkWatchTimelapse?.removeAttribute('href');
    linkDownloadTimelapse?.removeAttribute('href');
    linkDownloadTimelapse?.removeAttribute('download');
    if (timelapsePlayerMeta) timelapsePlayerMeta.textContent = '';
  }
  if (!timelapsePlayerCard) return;
  timelapsePlayerCard.hidden = !visible;
  if (!visible && timelapsePlayer) {
    timelapsePlayer.removeAttribute('src');
    timelapsePlayer.removeAttribute('poster');
    renderTimelapseCoverage(null);
    renderTimelapsePosterUnavailableNotice(false);
    timelapsePlayer.load();
  }
}

export function renderTimelapseCoverage(coverage, quality) {
  const panel = document.getElementById('timelapse-source-coverage');
  if (!panel) return;
  const model = timelapse.buildTimelapseCoverage(coverage, quality);
  if (!model) {
    panel.replaceChildren();
    const notice = document.createElement('p');
    notice.textContent = 'Source coverage unavailable for this video. Its photo range, selected photo count and encoded frame count are unknown.';
    panel.appendChild(notice);
    return;
  }
  const detailsOpen = panel.querySelector('details')?.open || false;
  panel.innerHTML = '<strong>Source coverage</strong><dl class="timelapse-coverage-metrics"><div><dt>Selected photos</dt><dd></dd></div><div><dt>Encoded video frames</dt><dd></dd></div></dl><p class="timelapse-coverage-availability" hidden></p><p class="timelapse-coverage-range"></p><p class="timelapse-coverage-note"></p><details class="timelapse-coverage-details"><summary>Selection details</summary><dl></dl></details>';
  const counts = panel.querySelectorAll('.timelapse-coverage-metrics dd');
  counts[0].textContent = model.selected;
  counts[1].textContent = model.encoded;
  const availability = panel.querySelector('.timelapse-coverage-availability');
  availability.hidden = !model.availability;
  availability.textContent = model.availability;
  panel.querySelector('.timelapse-coverage-range').textContent = [model.range, model.unknown].filter(Boolean).join(' ');
  panel.querySelector('.timelapse-coverage-note').textContent = model.note;
  const details = panel.querySelector('details');
  details.open = detailsOpen;
  const list = details.querySelector('dl');
  for (const [label, value] of model.rows) {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    row.append(term, description);
    list.appendChild(row);
  }
}

function renderTimelapsePosterUnavailableNotice(show) {
  const shell = timelapsePlayer?.closest('.timelapse-player-shell');
  if (!shell) return;
  const existing = shell.parentElement?.querySelector('.timelapse-poster-unavailable');
  if (existing) existing.remove();
  if (show) {
    shell.insertAdjacentHTML('afterend', '<p class="section-desc timelapse-poster-unavailable">No preview image for this video.</p>');
  }
}

function updateTimelapsePlayer(videoUrl, videoStats, downscaleHd = false, posterUrl = null, coverage = null, quality = null, refresh = false) {
  if (!timelapsePlayerCard || !timelapsePlayer || !videoUrl) return;
  // Without version metadata a fresh cache key would restart the same clip
  // on every poll, retiring its pending media error during the splash.
  const retained = refresh && !videoStats?.mtime && !videoStats?.size && timelapsePlayer.getAttribute('src');
  const playerUrl = retained || timelapse.timelapseUrlWithCacheBust(videoUrl, videoStats);
  const posterCacheKey = videoStats?.mtime || videoStats?.size || Date.now();
  const posterUnavailable = !posterUrl;
  setTimelapsePlayerVisible(true);

  if (timelapsePlayer.src !== new URL(playerUrl, window.location.origin).href) {
    reloadGeneration++;
    playbackBuffer?.cancel();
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
    linkDownloadTimelapse.download = '';
  }

  if (timelapsePlayerMeta) {
    timelapsePlayerMeta.textContent = downscaleHd === null
      ? 'Saved video · resolution unavailable.' : timelapse.buildTimelapsePlayerMetaText(videoStats, downscaleHd);
  }
  const title = document.getElementById('timelapse-player-title');
  if (title) title.textContent = 'Latest Timelapse';
  renderTimelapseCoverage(coverage, quality);
}

function reloadTimelapsePlayer() {
  const generation = ++reloadGeneration;
  playbackBuffer?.cancel();
  if (!timelapsePlayer || !timelapsePlayer.src) return;
  const player = timelapsePlayer;
  const buffer = playbackBuffer;
  const source = player.getAttribute('src');
  const wasPaused = player.paused;
  const currentTime = player.currentTime;
  player.load();
  const restorePlayback = () => {
    if (generation !== reloadGeneration || player !== timelapsePlayer || source !== player.getAttribute('src')) return;
    if (Number.isFinite(currentTime) && currentTime > 0) {
      player.currentTime = currentTime;
    }
    if (!wasPaused) {
      buffer.resume();
    }
  };
  if (player.readyState >= HTMLMediaElement.HAVE_METADATA) {
    restorePlayback();
  } else {
    player.addEventListener('loadedmetadata', restorePlayback, { once: true });
  }
}

export {
  setTimelapsePlayerVisible,
  renderTimelapsePosterUnavailableNotice,
  updateTimelapsePlayer,
  reloadTimelapsePlayer
};
