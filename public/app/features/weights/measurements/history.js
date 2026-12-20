import { validDate, installationDate } from '../values.js';
import { validLengthProjection } from '../lengths/values.js';
import { assertHistoryRoster } from '../../residents/roster-scope.js';

export async function measurementRequest({ ctx, view, current, scope, invalidate, definition }, path, options = {}) {
  assertHistoryRoster(scope);
  const controller = new AbortController(); view.controllers.add(controller);
  let timer, abort;
  try {
    return await Promise.race([
      (async () => {
        const response = await ctx.deps.fetch(path, { ...options, signal: controller.signal });
        if (!current()) throw new Error('Request context changed.');
        if ([401, 403].includes(response.status)) { invalidate(); throw new Error('Access is no longer available.'); }
        const data = await response.json();
        if (!current()) throw new Error('Request context changed.');
        if (!response.ok) throw Object.assign(new Error(data.error || `${definition.name} history is unavailable.`), { status: response.status, code: data.code });
        if (!options.method || options.method === 'GET') {
          assertHistoryRoster(scope, data);
          if (view.context && view.context !== data?.context_epoch) {
            throw Object.assign(new Error('This measurement belongs to a different enclosure revision.'), { code: 'RESIDENT_ROSTER_CHANGED' });
          }
        }
        return data;
      })(),
      new Promise((_, reject) => { abort = () => reject(new Error('Request context changed.')); controller.signal.addEventListener('abort', abort, { once: true }); }),
      new Promise((_, reject) => { timer = setTimeout(() => { reject(new Error('The request timed out. Please retry.')); controller.abort(); }, 30000); })
    ]);
  } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abort); view.controllers.delete(controller); }
}

export function createMeasurementHistory({ definition, scope, view, current, request, url, el, domAction, status, availability, redraw, resetForm, target, lengths, clearStaleHistoryDisplay, clearDateRetry, syncPreferenceReload, restoreRecordedDate }) {
  function validate(data, append) {
    if (data.resident_id !== scope.resident || data.terrarium_id !== scope.terrarium || !Array.isArray(data.items) || !Array.isArray(data.records) || data.items.some(item => !validDate(item.measured_date)) || !definition.units.includes(data.preferred_unit) || (definition.validTarget && !definition.validTarget(data.target)) || !data.installation_timezone || !data.context_epoch) throw new Error('The response did not match this resident. Retry loading.');
    if (lengths && !validLengthProjection(data, view.seriesKey || null)) throw new Error('The response did not match the selected measurement type. Retry loading.');
    if (append && data.revision !== view.revision) throw new Error('History changed while loading. Retry loading to avoid mixing measurements.');
    if (!Number.isSafeInteger(data.total) || data.total < data.items.length || (data.next_offset !== null && (!Number.isSafeInteger(data.next_offset) || data.next_offset <= (append ? view.next : 0)))) throw new Error('History pagination could not be read. Retry loading.');
  }
  async function load(append = false) {
    if (!current() || view.scopeChanged || view.busy || view.dateBusy || (append && view.next === null)) return;
    const generation = ++view.generation;
    const previousRecordedDate = !append && view.dateMode ? el('recorded-date')?.value || '' : '';
    if (!append) clearStaleHistoryDisplay?.();
    view.ready = false; availability();
    const overlay = el('chart-state'); overlay.hidden = false; overlay.dataset.chartState = 'loading';
    overlay.innerHTML = `<div class="chart-plot-state-body"><span class="chart-state-spinner" aria-hidden="true"></span><span>Loading ${definition.id} history…</span></div>`;
    status('history-status', `Loading ${definition.id} history…`);
    try {
      do {
        const query = new URLSearchParams(lengths && !view.seriesKey ? {} : { limit: '100', offset: String(append ? view.next : 0) });
        if (append) query.set('revision', view.revision);
        if (lengths && view.seriesKey) query.set('series', view.seriesKey);
        const parameters = query.toString();
        const data = await request(parameters ? `${url()}&${parameters}` : url());
        if (!current() || generation !== view.generation) return;
        validate(data, append);
        view.items = append ? [...view.items, ...data.items] : data.items;
        view.records = append ? [...view.records, ...data.records] : data.records;
        Object.assign(view, { context: data.context_epoch, timezone: data.installation_timezone, unit: data.preferred_unit,
          revision: data.revision, next: data.next_offset, total: data.total, skipped: data.skipped_lines, target: lengths ? null : data.target, series: lengths ? data.series : [] });
        if (!view.savedRecord || view.records.some(record => record.record_id === view.savedRecord)) break;
        append = true;
      } while (view.next !== null);
      if (view.savedRecord && !view.records.some(record => record.record_id === view.savedRecord)) throw new Error('The saved measurement is not in this history response. Retry loading; do not enter it again.');
      view.savedRecord = null; view.ready = true; target.sync(); lengths?.sync();
      if (!view.preferenceDirty) el('display-unit').value = view.unit;
      el('timezone').textContent = `Calendar dates · ${view.timezone}`;
      el('measured').max = installationDate(new Date(), view.timezone);
      if (!view.dirty && !view.operation && !view.dateMode) resetForm();
      if (!view.dateMode) {
        view.dateFailed = false;
        clearDateRetry?.();
        const dateRetry = domAction('date-retry');
        if (dateRetry) dateRetry.hidden = true;
        status('date-status', '');
      }
      const retry = domAction('reload');
      if (retry === retry.ownerDocument.activeElement) { el('entry-title').tabIndex = -1; el('entry-title').focus({ preventScroll: true }); }
      retry.hidden = true;
      syncPreferenceReload?.();
      if (view.conflict) status('save-status', view.operation?.uncertain
        ? `This ${definition.id} may already be saved. Check the refreshed history before entering it again.`
        : 'History reloaded. Your submitted entry is preserved. Start a new entry or choose the current measurement to correct; nothing has been resubmitted.', true);
      redraw();
      if (previousRecordedDate && view.dateMode) restoreRecordedDate?.(previousRecordedDate);
      for (const format of ['json', 'csv']) {
        el(`export-${format}`).href = `${url('/export')}&format=${format}&context_epoch=${encodeURIComponent(view.context)}`;
      }
      return true;
    } catch (error) {
      if (!current() || generation !== view.generation) return;
      view.ready = false;
      if (view.scopeChanged) return false;
      overlay.hidden = false; overlay.dataset.chartState = 'error'; overlay.textContent = `${definition.name} history unavailable. Retry loading to try again.`;
      status('history-status', error.status === 409 ? 'History changed while loading. Retry loading to start again; your entry is kept.' : error.code === `${definition.code}_LEDGER_VERSION_UNSUPPORTED` ? `This ${definition.id} history uses an older format and cannot be loaded. Ask the installation owner to review it. No records have been changed.` : error.message, true);
      domAction('reload').hidden = false; availability();
      return false;
    }
  }
  return { load };
}
