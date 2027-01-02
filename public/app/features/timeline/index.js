import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { appendUnique, beginPage, invalidateEvidenceViews, pageState, retryDelay, pageDeadline } from '../evidence/paging.js';
import { recordAccessChanged } from '../evidence/record-actor.js';
import { bindEvidenceMedia, mediaMarkup, timelineCaption } from '../evidence/media.js';
import { evidenceDate } from '../evidence/caption.js';
import { evidenceLoading, evidenceStatus } from '../evidence/view-state.js';
import { loadCaretakerNote } from '../observations/caretaker-note.js';
import { hasResidentMetadata, residentLabel, residentNoteName } from '../resident-notes/values.js';
import { isValidCivilDate } from '../../domain/civil-date.js';

function residentNoteMarkup(item, caption) {
  const name = residentNoteName(item.resident);
  const baseName = residentLabel(item.resident);
  const revision = item.resident?.context_epoch;
  let action = '';
  if (hasResidentMetadata(item.resident)) {
    action = typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)
      ? `<button type="button" class="btn secondary" data-resident-notes="${escapeAttr(item.resident.id)}" data-roster-revision="${revision}" data-resident-name="${escapeAttr(baseName)}" data-archived="${!!item.resident.archived}">View all notes for ${escapeHtml(name)}</button>`
      : '<button type="button" class="btn secondary" data-refresh-note-scope>Refresh Timeline to open this resident’s notes</button>';
  }
  const text = item.unavailable ? "This note's history could not be read." : typeof item.note === 'string' ? item.note : '';
  return `<div class="timeline-note"><h3>Resident note · ${escapeHtml(name)}${item.edited && !item.unavailable ? ' <span class="evidence-revision">Edited</span>' : ''}</h3>${caption.html}${item.source && !item.unavailable ? `<p class="evidence-meta">Linked from the general note for ${escapeHtml(evidenceDate(item.source.date))}</p>` : ''}<p class="raw-note-text">${escapeHtml(text)}</p>${action}</div>`;
}

const SOURCE_NAMES = { camera: 'Camera', upload: 'Uploads', note: 'Notes' };

export function timelineItem(item, timezone, photoEpoch) {
  const source = SOURCE_NAMES[item.type];
  if (!source) return '';
  const undated = !item.date;
  const heading = undated ? 'Undated uploads' : evidenceDate(item.date);
  const caption = timelineCaption(item, timezone);
  const body = item.type === 'note'
     ? item.kind === 'resident' ? residentNoteMarkup(item, caption) : `<div class="timeline-note"><h3>Caretaker note${item.revision?.current === false ? ' <span class="evidence-revision">Earlier revision</span>' : ''}</h3>${caption.html}<p class="raw-note-text">${escapeHtml(typeof item.note === 'string' ? item.note : '')}</p></div>`
    : `${mediaMarkup(item.media, caption.accessible, `${source} photo · ${heading}`, { photoEpoch })}<div class="timeline-photo-copy">${caption.html}</div>`;
  return `<article class="glass-card timeline-entry timeline-entry-${item.type}" data-event-id="${escapeAttr(item.id)}" tabindex="-1"><header class="timeline-entry-header"><span class="evidence-source-label">${source}</span><span>${escapeHtml(heading)}</span></header><div class="timeline-entry-body">${body}</div></article>`;
}

export function setTimelineTypes(ctx, types) {
  ctx.state.timelineTypes = Object.keys(SOURCE_NAMES).filter(type => types.includes(type));
  ctx.deps.document.querySelectorAll('[data-timeline-type]').forEach(button => { button.setAttribute('aria-pressed', String(ctx.state.timelineTypes.includes(button.dataset.timelineType))); });
}

export function bindTimeline(ctx) {
  const root = ctx.deps.document.getElementById('tab-timeline');
  if (!root || root.dataset.bound) return;
  root.dataset.bound = 'true';
  bindEvidenceMedia(ctx, root);
  root.addEventListener('click', event => {
    const toggle = event.target.closest('[data-timeline-type]');
    if (toggle) {
      const type = toggle.dataset.timelineType;
      setTimelineTypes(ctx, ctx.state.timelineTypes.includes(type) ? ctx.state.timelineTypes.filter(value => value !== type) : [...ctx.state.timelineTypes, type]);
      ctx.deps.syncStateToUrl(ctx.state.selectedDate, 'tab-timeline', ctx.state.activeTerrarium);
      loadTimeline(ctx, { editor: false });
    }
    if (event.target.closest('[data-timeline-refresh], [data-refresh-note-scope]')) loadTimeline(ctx, { refresh: true });
     if (event.target.closest('[data-timeline-more]')) loadTimeline(ctx, { append: true });
  });
}

export async function loadTimeline(ctx, { append = false, attempt = 0, refresh = false, editor = true, expectedScope = null, startedAt = Date.now(), verifyRestore = false } = {}) {
  const doc = ctx.deps.document;
  const root = doc.getElementById('timeline-list');
  if (!root) return;
  if (recordAccessChanged(ctx)) {
    evidenceStatus(doc, 'timeline', 'Account or Demo Mode changed. Reload this page to view Timeline.', true);
    return;
  }
  if (expectedScope && (
    expectedScope.terrarium !== ctx.state.activeTerrarium ||
    expectedScope.date !== ctx.state.selectedDate ||
    (expectedScope.epoch !== undefined && expectedScope.epoch !== (ctx.state.evidenceEpoch || 0))
  )) return;
  const existing = pageState(ctx, 'timelineView');
  if (append && (existing.busy || !existing.cursor)) return;
  const page = beginPage(ctx, 'timelineView', append);
  const access = ctx.state.photoAccessEpoch;
  const { view, current, signal } = page;
  const types = [...ctx.state.timelineTypes];
  const status = doc.getElementById('timeline-status');
  const more = doc.querySelector('[data-timeline-more]');
  evidenceStatus(doc, 'timeline', 'Loading timeline…');
  more.setAttribute('aria-disabled', 'true');
  status.setAttribute('role', 'status');
  if (!append) {
    root.replaceChildren();
    more.hidden = true;
  }
  const dateValid = isValidCivilDate(ctx.state.selectedDate);
  const editorBusy = Boolean(ctx.state.caretakerNoteSaving || ctx.state.caretakerResidentEditor?.view?.busy);
  const note = editor && dateValid && !editorBusy && !append && !attempt ? loadCaretakerNote(ctx) : null;
  const noteGeneration = ctx.state.caretakerNoteGeneration;
  const name = ctx.deps.getTerrariumName();
  doc.getElementById('timeline-context').textContent = dateValid ? `${name} · ${ctx.state.selectedDate}` : name;
  if (!types.length || !ctx.state.activeTerrarium || !dateValid) {
    view.busy = false;
    status.textContent = !types.length
      ? 'Choose at least one source: Camera, Uploads or Notes.'
      : !ctx.state.activeTerrarium
        ? 'Choose an enclosure to view its timeline.'
        : 'Choose a valid date (YYYY-MM-DD) to view its timeline.';
    root.innerHTML = ctx.deps.renderEmptyState({
      title: !types.length ? 'Choose a source' : !ctx.state.activeTerrarium ? 'Choose an enclosure' : 'Invalid date',
      message: status.textContent
    });
    return;
  }
  status.textContent = append ? 'Loading more timeline entries…' : 'Loading timeline…';
  if (append) more.textContent = 'Loading…';
  if (!append) root.innerHTML = evidenceLoading('Loading timeline…');
  const query = new URLSearchParams({ terrarium: ctx.state.activeTerrarium, start: ctx.state.selectedDate, end: ctx.state.selectedDate, types: types.join(','), undated: 'true', limit: '50' });
  if (append) query.set('cursor', view.cursor);
  if (refresh && !append && !attempt) query.set('refresh', 'true');
  const deadline = pageDeadline(page, root, startedAt, () => {
    evidenceStatus(doc, 'timeline', 'Timeline could not finish loading. Please retry.', true);
    if (!append) root.replaceChildren();
    more.setAttribute('aria-disabled', String(!view.cursor));
    if (view.cursor) more.textContent = 'Load more entries';
  });
  let preparing = false;
  try {
    let response, data;
    for (;;) {
      if (deadline.expired() || !current() || signal.aborted) return false;
      response = await deadline.wait(ctx.deps.fetch(`/api/timeline?${query}`, { signal }));
      if (deadline.expired() || !current()) return false;
      if (response.status === 401 || response.status === 403) {
        if (ctx.actions?.invalidateEvidenceViews) ctx.actions.invalidateEvidenceViews({ accessLost: true });
        else invalidateEvidenceViews(ctx, { accessLost: true });
        more.hidden = true;
        evidenceStatus(doc, 'timeline', 'Timeline access is no longer available. Reload this page to check access.', true);
        return false;
      }
      data = await deadline.wait(response.json());
      if (deadline.expired() || !current()) return false;
      if (access !== ctx.state.photoAccessEpoch) throw new Error('Photo access changed. Refresh Timeline.');
      if (response.status !== 202 || data.code !== 'TIMELINE_PREPARING') break;
      const delay = retryDelay(response);
      if (attempt >= 15 || Date.now() - startedAt + delay > 30000) throw new Error('Timeline could not finish loading. Please retry.');
      if (verifyRestore) {
        attempt++;
        query.delete('refresh');
        await deadline.wait(new Promise(resolve => { view.timer = setTimeout(resolve, delay); }));
        continue;
      }
      preparing = true;
      view.timer = setTimeout(() => { if (!deadline.expired() && current()) loadTimeline(ctx, { append, attempt: attempt + 1, startedAt, expectedScope, editor }); }, delay);
      return;
    }
    if (response.status === 409) {
      view.cursor = null;
      if (doc.activeElement === more) { const retry = doc.querySelector('[data-timeline-refresh]'); retry.hidden = false; retry.focus({ preventScroll: true }); }
      more.hidden = true;
      throw new Error('This timeline has expired. Retry to load current records.');
    }
    if (!response.ok || (verifyRestore && (response.status !== 200 || response.redirected))) {
      throw new Error('Timeline could not be loaded. Please retry.');
    }
    if (data.terrarium_id !== ctx.state.activeTerrarium || !Array.isArray(data.items)) throw new Error('The timeline response did not match this enclosure. Refresh to try again.');
    if (!append) root.replaceChildren();
    const added = appendUnique(view, data.items);
    root.insertAdjacentHTML('beforeend', added.map(item => timelineItem(item, data.timezone, access)).join(''));
    const failedSources = types.filter(type => !['ok', 'available', 'empty', 'not_configured', 'disabled'].includes(data.sources?.[type]?.status));
    const incomplete = failedSources.length > 0;
    if (!view.items.length) root.innerHTML = incomplete
      ? ctx.deps.renderErrorState({ title: 'Some sources could not be read', message: 'Retry to check for missing records.' })
      : ctx.deps.renderEmptyState({ icon: '📷', title: 'No entries for these sources', message: 'Try another date or source.' });
    view.cursor = data.next_cursor || null;
    more.hidden = !view.cursor && doc.activeElement !== more;
    more.textContent = view.cursor ? 'Load more entries' : 'All entries loaded';
    evidenceStatus(doc, 'timeline', incomplete ? `${failedSources.map(type => SOURCE_NAMES[type]).join(', ')} could not be fully loaded. Other records remain available.` : 'Timeline loaded.', incomplete);
    if (verifyRestore && editor) {
      if (note === null) return false;
      await deadline.wait(note);
      if (!ctx.state.caretakerNoteReady || noteGeneration !== ctx.state.caretakerNoteGeneration || deadline.expired() || !current()) return false;
    }
    return !incomplete;
  } catch (error) {
    if (!current()) return false;
    evidenceStatus(doc, 'timeline', error.message, true);
    if (!append) root.replaceChildren();
    return false;
  } finally {
    if (!preparing) deadline.finish();
    if (current()) {
      view.busy = false;
      more.setAttribute('aria-disabled', String(!view.cursor));
      if (view.cursor) more.textContent = 'Load more entries';
    }
  }
}
