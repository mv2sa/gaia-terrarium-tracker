import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { getObservationBucket } from '../observation-identity.js';
import { bindCaretakerNote, loadCaretakerNote } from './caretaker-note.js';
import { photoCaption } from '../../domain/photo-caption.js';
import { clockFormat, displayClockOptions } from '../../core/clock-preference.js';
import { revokePhotoAccess } from '../../core/lightbox-recovery.js';

export function init(ctx) { return ctx; }

export function bind(ctx) {
  bindCaretakerNote(ctx);
  const root = ctx.deps.document.getElementById('observations-list');
  if (!root || root.dataset.bound) return;
  root.dataset.bound = 'true';
  root.addEventListener('click', event => {
    const image = event.target.closest('[data-camera-url]');
    if (image?.dataset.photoEpoch === String(ctx.state.photoAccessEpoch || 0)) ctx.actions.openImageLightbox(image.dataset.cameraUrl, image.dataset.caption);
    if (event.target.closest('[data-camera-retry]')) fetchData(ctx);
  });
}

export function buildObsCard(ctx, observation) {
  const timestamp = observation.image_time || observation.datetime || observation.timestamp;
  const date = new Date(timestamp);
  const caption = Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, displayClockOptions()) : 'Needs timestamp review';
  const photo = photoCaption({ capturedAt: timestamp }, { format: clockFormat() });
  const url = observation.image_url || observation.url || (observation.image
    ? `/timelapse/${ctx.deps.pathRelativeTimelapse(observation.image)}` : '');
  // The neutral endpoint supplies camera projections and manual notes only. Never render
  // historical narrative, inference, geometry, or scores even if a stale response includes them.
  const media = ctx.state.observationsPhotoEpoch === ctx.state.photoAccessEpoch && url.startsWith('/') && !url.startsWith('//')
    ? `<button type="button" class="obs-image-container raw-camera-image" data-photo-epoch="${ctx.state.observationsPhotoEpoch || 0}" data-camera-url="${escapeAttr(url)}" data-caption="${escapeAttr(photo.accessible)}" aria-label="Open camera frame: ${escapeAttr(photo.accessible)}"><img src="${escapeAttr(url)}" alt="Camera frame" loading="lazy"></button>` : '';
  const note = observation.type === 'caretaker_note' && observation.note ? `<p class="raw-note-text">${escapeHtml(observation.note)}</p>` : '';
  return `<article class="obs-card glass-card${media ? ' raw-camera-card' : ' text-only-card'}">${media}<div class="obs-content">${media ? photo.html : `<h3>Manual note</h3><p class="obs-time">${escapeHtml(caption)}</p>`}${note}</div></article>`;
}

export function renderObservations(ctx) {
  const root = ctx.deps.document.getElementById('observations-list');
  if (!root) return;
  const observations = ctx.state.currentObservations || [];
  const groups = new Map();
  observations.forEach(observation => {
    const bucket = getObservationBucket(observation);
    if (!groups.has(bucket.id)) groups.set(bucket.id, { ...bucket, observations: [] });
    groups.get(bucket.id).observations.push(observation);
  });
  root.innerHTML = observations.length
    ? [...groups.values()].sort((a, b) => a.sort - b.sort).map(group => `<details class="observation-bucket" open><summary class="observation-bucket-summary">${escapeHtml(group.label)} · ${group.observations.length}</summary><div class="observation-bucket-body">${group.observations.map(observation => buildObsCard(ctx, observation)).join('')}</div></details>`).join('')
    : ctx.deps.renderEmptyState({ icon: '📷', title: 'No camera frames or notes for this date', message: 'Choose another date, or add a caretaker note.' });
}

export async function fetchData(ctx) {
  const access = ctx.state.photoAccessEpoch;
  const request = ctx.deps.captureRequestContext(['terrarium', 'date']);
  const root = ctx.deps.document.getElementById('observations-list');
  if (!root || !request.terrarium) return;
  ctx.state.caretakerNoteReady = false;
  const saveNote = ctx.deps.document.getElementById('btn-save-note');
  if (saveNote) saveNote.disabled = true;
  root.innerHTML = '<div class="loading-state" role="status"><div class="spinner"></div><p>Loading camera frames and notes…</p></div>';
  let noteRequest;
  try {
    const historyRequest = fetch(ctx.deps.apiPathForTerrarium(`/api/observations?date=${encodeURIComponent(request.date)}`, request.terrarium));
    noteRequest = loadCaretakerNote(ctx, request);
    const response = await historyRequest;
    if ([401, 403].includes(response.status) && ctx.deps.requestContextIsCurrent(request)) revokePhotoAccess(ctx);
    if (!response.ok) throw new Error('Camera frames and notes could not be loaded.');
    const observations = await response.json();
    if (!ctx.deps.requestContextIsCurrent(request)) return;
    if (!Array.isArray(observations)) throw new Error('Unexpected camera history response.');
    if (access !== ctx.state.photoAccessEpoch) throw new Error('Photo access changed. Retry loading camera history.');
    ctx.state.observationsPhotoEpoch = access;
    ctx.state.currentObservations = observations;
    renderObservations(ctx);
  } catch (error) {
    if (!ctx.deps.requestContextIsCurrent(request)) return;
    root.innerHTML = ctx.deps.renderErrorState({ title: 'History unavailable', message: error.message }) + '<button type="button" class="btn secondary" data-camera-retry>Retry</button>';
  } finally {
    await noteRequest;
  }
}
