import { afterEach, expect, it, vi } from 'vitest';
import { setupLengths, lengthRow, lengthHistory, lengthReady, selectSeries, fillLength, submitLength, el, change, edit, click, response, deferred } from './length-fixture.js';
import { openWeightHistory } from '../../public/app/features/weights/controller.js';

let feature;
afterEach(() => { feature?.dispose(); feature = null; vi.restoreAllMocks(); vi.useRealTimers(); });
async function open(items) { const fixture = setupLengths(items); feature = await fixture.open(); return fixture; }
it('loads explicit Total Length history with blank entry type, own mm preference and complete Other series', async () => {
  const fixture = await open([lengthRow(), lengthRow('other', 'other', 'Shell width')]);
  expect(new URL(fixture.handlers.history.mock.calls[0][0], 'http://localhost').searchParams.get('series')).toBe('total');
  expect(new URL(fixture.handlers.history.mock.calls[0][0], 'http://localhost').searchParams.get('offset')).toBe('0');
  expect(new URL(fixture.handlers.history.mock.calls[0][0], 'http://localhost').searchParams.get('limit')).toBe('100');
  expect(feature.view.items).toEqual([]); expect(el('length-type').value).toBe(''); expect(el('length-display-unit').value).toBe('mm');
  expect(el('length-series').value).toBe('total'); expect(el('length-chart-state').textContent).toBe('No Total Length measurements recorded yet.');
  expect(el('length-series').querySelector('option[value=""]')).toBeNull();
  expect(document.querySelector('#length-panel table, #length-panel [id*="target"], #length-panel input[placeholder], #length-panel textarea[placeholder]')).toBeNull();
  expect(el('length-export-json').href).toContain('/api/resident-lengths/export?terrarium=custom&resident_id=animal');
  await selectSeries('other:Shell width'); expect(feature.view.items).toHaveLength(1); expect(feature.view.items[0].measurement_label).toBe('Shell width');
  expect(el('length-recorded-date').options).toHaveLength(2); expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(1);
  expect(el('length-type').value).toBe(''); expect(el('length-labels').options[0].value).toBe('Shell width');
});
it('keeps a length label, value and note selectable after losing the recipient at submit', async () => {
  const { handlers } = await open(); fillLength('other', '003.120', '2026-01-03', 'Shell width'); edit('length-note', 'Copy this');
  handlers.post.mockResolvedValueOnce(response({ code: 'LENGTH_EPOCH_CONFLICT' }, 409)); submitLength();
  await vi.waitFor(() => expect(el('length-save-status').textContent).toMatch(/copy.*refresh Settings/i));
  expect(el('length-save').disabled).toBe(true);
  for (const [name, value] of [['value','003.120'], ['label','Shell width'], ['note','Copy this']]) {
    const field = el(`length-${name}`); field.focus(); field.select();
    expect(document.activeElement).toBe(field); expect(field.readOnly).toBe(true);
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(value);
  }
  expect(el('length-export-csv').hasAttribute('href')).toBe(false);
  expect(el('length-export-json').hasAttribute('href')).toBe(false);
  submitLength(); expect(handlers.post).toHaveBeenCalledOnce();
});
it('requires explicit classification and canonical Other label, submits exact decimals and null for standards', async () => {
  const fixture = await open();
  expect(el('length-type').required).toBe(true); expect(el('length-type').querySelector('option[value=""]')).not.toBeNull();
  fillLength('', '000120.500000'); submitLength(); expect(el('length-type').getAttribute('aria-invalid')).toBe('true');
  expect(el('length-series').value).toBe('total'); expect(fixture.handlers.post).not.toHaveBeenCalled(); expect(fixture.handlers.date).not.toHaveBeenCalled();
  change('length-type', 'other'); edit('length-label', '  Cafe\u0301   width\t '); submitLength();
  await vi.waitFor(() => expect(el('length-save-status').textContent).toBe('Length saved.'));
  const payload = JSON.parse(fixture.handlers.post.mock.calls[0][1].body);
  expect(payload).toMatchObject({ measurement_type: 'other', measurement_label: 'Café width', source_value: '000120.500000', source_unit: 'mm' });
  expect(feature.view.seriesKey).toBe('other:Café width'); expect(el('length-series').value).toBe('other:Café width');
  fillLength('total', '1.250000', '2026-01-04'); change('length-unit', 'in'); submitLength(); await vi.waitFor(() => expect(fixture.handlers.post).toHaveBeenCalledTimes(2));
  expect(JSON.parse(fixture.handlers.post.mock.calls[1][1].body)).toMatchObject({ measurement_type: 'total', measurement_label: null, source_value: '1.250000', source_unit: 'in' });
});
it('ignores an invalid blank history change without discarding a draft or loading another series', async () => {
  const fixture = await open([lengthRow(), lengthRow('width', 'other', 'Shell width')]); await selectSeries('other:Shell width');
  fillLength('svl', '00099.500000'); edit('length-note', 'Keep this draft');
  const items = feature.view.items, records = feature.view.records, calls = fixture.handlers.history.mock.calls.length;
  change('length-series', ''); await Promise.resolve();
  expect(el('length-series').value).toBe('other:Shell width'); expect(feature.view.seriesKey).toBe('other:Shell width');
  expect(feature.view.items).toBe(items); expect(feature.view.records).toBe(records); expect(feature.view.dirty).toBe(true);
  expect(el('length-type').value).toBe('svl'); expect(el('length-value').value).toBe('00099.500000'); expect(el('length-note').value).toBe('Keep this draft');
  expect(fixture.ctx.deps.showConfirmDialog).not.toHaveBeenCalled(); expect(fixture.handlers.history).toHaveBeenCalledTimes(calls);
  expect(fixture.handlers.post).not.toHaveBeenCalled();
  const disposed = feature.view; feature.dispose(); expect(disposed.seriesKey).toBeNull();
});
it('edit has revision-bound series lookup and complete corrections can change type label and date without relookup', async () => {
  const fixture = await open([lengthRow()]); await selectSeries('svl'); click('[data-length-correct]');
  await vi.waitFor(() => expect(el('length-date-picker').hidden).toBe(false)); change('length-recorded-date', '2026-01-01'); await lengthReady();
  expect(el('length-value').value).toBe('000120.50'); expect(el('length-type').value).toBe('svl'); expect(el('length-note').value).toBe('<script>length note</script>'); expect(el('length-amendments').querySelector('script')).toBeNull();
  const query = new URL(fixture.handlers.date.mock.calls[0][1], 'http://localhost').searchParams;
  expect(query.get('series')).toBe('svl'); expect(query.get('revision')).toBe('b'.repeat(64));
  change('length-type', 'other'); edit('length-label', 'Shell width'); change('length-measured', '2026-01-04'); submitLength();
  await vi.waitFor(() => expect(el('length-save-status').textContent).toBe('Length saved.'));
  expect(fixture.handlers.date).toHaveBeenCalledOnce(); const [path, options] = fixture.handlers.post.mock.calls[0];
  expect(path).toContain('/length-one/corrections?'); expect(JSON.parse(options.body)).toMatchObject({ measured_date: '2026-01-04', measurement_type: 'other', measurement_label: 'Shell width' });
  expect(feature.view.seriesKey).toBe('other:Shell width');
});
it('history series selection cannot silently reclassify a dirty correction and Cancel preserves selection', async () => {
  const fixture = await open([lengthRow(), lengthRow('two', 'total')]); await selectSeries('svl'); click('[data-length-correct]'); await vi.waitFor(() => expect(el('length-date-picker').hidden).toBe(false)); change('length-recorded-date', '2026-01-01'); await lengthReady();
  edit('length-value', '77.00'); fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); change('length-series', 'total');
  await vi.waitFor(() => expect(el('length-series').value).toBe('svl'));
  expect(el('length-type').value).toBe('svl'); expect(el('length-value').value).toBe('77.00'); expect(feature.view.correction).toBe('length-one');
  change('length-series', 'total'); await vi.waitFor(() => expect(feature.view.seriesKey).toBe('total')); await lengthReady();
  expect(feature.view.correction).toBeNull(); expect(el('length-type').value).toBe(''); expect(el('length-value').value).toBe('');
});
it('keeps a manually moved Length correction date when a recorded-date replacement is cancelled', async () => {
  const second = { ...lengthRow('second', 'svl', null, '2026-01-02'), source_value: '000130.250000', millimetres: '130.25', note: 'Second day' };
  const fixture = await open([lengthRow(), second]); await selectSeries('svl');
  click('[data-length-correct]'); await vi.waitFor(() => expect(el('length-date-picker').hidden).toBe(false));
  change('length-recorded-date', '2026-01-01'); await lengthReady();
  change('length-type', 'other'); edit('length-label', 'Tail span'); edit('length-value', '00012.500000');
  change('length-unit', 'cm'); edit('length-note', 'Keep this draft'); change('length-measured', '2026-01-04');
  fixture.handlers.preference.mockRejectedValueOnce(new Error('Preference unavailable')); change('length-display-unit', 'in');
  await vi.waitFor(() => expect(feature.view.preferenceDirty).toBe(true));
  const operation = feature.view.operation, target = feature.view.target;
  fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); change('length-recorded-date', '2026-01-02');
  await vi.waitFor(() => expect(el('length-recorded-date').value).toBe('2026-01-01'));
  expect(el('length-measured').value).toBe('2026-01-04');
  expect(feature.view.correction).toBe('length-one'); expect(el('length-type').value).toBe('other'); expect(el('length-label').value).toBe('Tail span');
  expect(el('length-value').value).toBe('00012.500000'); expect(el('length-unit').value).toBe('cm'); expect(el('length-note').value).toBe('Keep this draft');
  expect(el('length-display-unit').value).toBe('in'); expect(feature.view.preferenceDirty).toBe(true); expect(feature.view.dirty).toBe(true);
  expect(feature.view.operation).toBe(operation); expect(feature.view.target).toBe(target); expect(fixture.handlers.date).toHaveBeenCalledOnce(); expect(fixture.handlers.post).not.toHaveBeenCalled();
  change('length-recorded-date', ''); fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); change('length-recorded-date', '2026-01-02');
  await vi.waitFor(() => expect(el('length-recorded-date').value).toBe(''));
  expect(el('length-measured').value).toBe('2026-01-04'); expect(feature.view.correction).toBe('length-one'); expect(fixture.handlers.date).toHaveBeenCalledOnce();
  change('length-recorded-date', '2026-01-02'); await vi.waitFor(() => expect(feature.view.correction).toBe('second')); await lengthReady();
  expect(el('length-measured').value).toBe('2026-01-02'); expect(el('length-recorded-date').value).toBe('2026-01-02');
  expect(el('length-value').value).toBe('000130.250000'); expect(el('length-unit').value).toBe('mm'); expect(el('length-note').value).toBe('Second day');
  expect(el('length-type').value).toBe('svl'); expect(el('length-label').value).toBe(''); expect(el('length-display-unit').value).toBe('mm');
  expect(feature.view.dirty).toBe(false); expect(feature.view.preferenceDirty).toBe(false); expect(fixture.handlers.date).toHaveBeenCalledTimes(2); expect(fixture.handlers.post).not.toHaveBeenCalled();
});
it('a late recorded-date cancellation cannot restore its draft into Weight after panel replacement', async () => {
  const fixture = await open([lengthRow(), lengthRow('second', 'svl', null, '2026-01-02')]); await selectSeries('svl');
  click('[data-length-correct]'); await vi.waitFor(() => expect(el('length-date-picker').hidden).toBe(false));
  change('length-recorded-date', '2026-01-01'); await lengthReady(); change('length-measured', '2026-01-04');
  const pending = deferred(); fixture.ctx.deps.showConfirmDialog.mockReturnValueOnce(pending.promise);
  change('length-recorded-date', '2026-01-02'); await vi.waitFor(() => expect(fixture.ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
  const detached = el('length-measured'); feature.dispose();
  feature = openWeightHistory(fixture.ctx, { terrarium: 'custom', resident: 'animal', name: 'Fern' });
  await vi.waitFor(() => expect(el('weight-save').disabled).toBe(false)); click('#length-tab'); await lengthReady();
  click('#weight-tab'); await vi.waitFor(() => expect(el('weight-save').disabled).toBe(false));
  edit('weight-value', '0019.500000'); edit('weight-note', 'New weight draft'); edit('weight-measured', '2026-01-07');
  pending.resolve(false); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(detached.value).toBe(''); expect(el('length-panel').children).toHaveLength(0);
  expect(el('weight-measured').value).toBe('2026-01-07'); expect(el('weight-value').value).toBe('0019.500000'); expect(el('weight-note').value).toBe('New weight draft');
  expect(feature.view.operation).toBeNull(); expect(fixture.handlers.date).toHaveBeenCalledOnce();
});
it.each([['LENGTH_OUTSIDE_RESIDENCY', 409], ['LENGTH_LABEL_RESERVED', 400], ['LENGTH_FUTURE_DATE', 400]])('%s keeps the complete entry editable without reusing the operation id', async (code, status) => {
  const fixture = await open(); fillLength(); fixture.handlers.post.mockResolvedValueOnce(response({ error: code, code }, status)); submitLength();
  await vi.waitFor(() => expect(el('length-save-status').textContent).toContain('Edit your entry'));
  expect(feature.view.operation).toBeNull(); expect(el('length-entry-fields').disabled).toBe(false); expect(el('length-value').value).toBe('000120.50'); expect(el('length-type').value).toBe('svl');
});
it.each([['LENGTH_EPOCH_CONFLICT', 409], ['LENGTH_RESIDENT_NOT_FOUND', 404]])('lost length receipt followed by %s never claims a failed save', async (code, status) => {
  const { handlers, ctx } = await open(); fillLength('other', '00012.500000', '2026-01-03', 'Shell width');
  handlers.post.mockRejectedValueOnce(new Error('Reply lost')); submitLength();
  await vi.waitFor(() => expect(el('length-save').textContent).toBe('Retry same length'));
  handlers.post.mockResolvedValueOnce(response({ code }, status)); submitLength();
  await vi.waitFor(() => expect(feature.view.scopeChanged).toBe(true));
  expect(el('length-save').textContent).toBe('Save unconfirmed');
  expect(el('length-save-status').textContent).toMatch(/may already be saved.*check.*history before/i);
  expect(el('weight-draft-status').textContent).not.toMatch(/unsaved/i);
  expect(el('length-label').value).toBe('Shell width'); expect(el('length-value').readOnly).toBe(true);
  expect(handlers.post.mock.calls[1][1].body).toBe(handlers.post.mock.calls[0][1].body);
  expect(el('length-save').disabled).toBe(true); submitLength(); expect(handlers.post).toHaveBeenCalledTimes(2);
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); await feature.close();
  expect(ctx.deps.showConfirmDialog.mock.calls.at(-1)[0].message).toContain('may already be saved');
});

it('uncertain retry retains UUID, classification and complete payload; discard warns may already be saved', async () => {
  const fixture = await open(); fillLength('other', '00012.500000', '2026-01-03', 'Shell width'); fixture.handlers.post.mockRejectedValueOnce(new Error('Offline')); submitLength();
  await vi.waitFor(() => expect(el('length-save').textContent).toBe('Retry same length')); const original = fixture.handlers.post.mock.calls[0][1].body;
  expect(el('length-entry-fields').disabled).toBe(true); fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); el('weight-tab').click();
  await vi.waitFor(() => expect(fixture.ctx.deps.showConfirmDialog).toHaveBeenCalledOnce()); expect(fixture.ctx.deps.showConfirmDialog.mock.calls[0][0].message).toContain('may already be saved');
  await vi.waitFor(() => expect(el('weight-tab').getAttribute('aria-disabled')).toBe('false')); submitLength();
  await vi.waitFor(() => expect(el('length-save-status').textContent).toBe('Length saved.')); expect(fixture.handlers.post.mock.calls[1][1].body).toBe(original);
});
it.each([['LENGTH_DATE_CONFLICT', 409], ['LENGTH_LABEL_CONFLICT', 409], ['LENGTH_LEDGER_CAPACITY', 413]])('%s preserves exact classification and does not automatically resend', async (code, status) => {
  const fixture = await open(); fillLength('other', '98.765432', '2026-01-03', 'Shell width'); fixture.handlers.post.mockResolvedValueOnce(response({ error: code, code }, status)); submitLength();
  await vi.waitFor(() => expect(fixture.handlers.post).toHaveBeenCalledOnce()); await vi.waitFor(() => expect(feature.view.busy).toBe(false));
  expect(el('length-value').value).toBe('98.765432'); expect(el('length-label').value).toBe('Shell width'); expect(fixture.handlers.post).toHaveBeenCalledOnce();
  if (status === 413) { expect(el('length-value').readOnly).toBe(true); expect(el('length-save-status').textContent).toContain('do not delete evidence'); }
  else { click('[data-length-reload]'); await vi.waitFor(() => expect(el('length-save-status').textContent).toContain('nothing has been resubmitted')); expect(fixture.handlers.post).toHaveBeenCalledOnce(); }
});
it('saved history failure is separate from submission retry and keeps a saved-record fence', async () => {
  const fixture = await open(); fillLength(); fixture.handlers.history.mockRejectedValueOnce(new Error('Offline')); submitLength();
  await vi.waitFor(() => expect(el('length-save-status').textContent).toContain('Length saved, but history could not be loaded'));
  expect(feature.view.operation).toBeNull(); click('[data-length-reload]'); await lengthReady(); expect(fixture.handlers.post).toHaveBeenCalledOnce(); expect(feature.view.items).toHaveLength(1);
});
it('403 before body handling removes detached type label note DTOs and exports without confirmation', async () => {
  const fixture = await open([lengthRow('other', 'other', 'Private type')]); await selectSeries('other:Private type'); fillLength('other', '12', '2026-01-03', 'Private type'); edit('length-note', 'Private note');
  const note = el('length-note'), type = el('length-type'), label = el('length-label'), suggestion = el('length-labels').options[0]; const body = vi.fn(() => new Promise(() => {})); fixture.handlers.post.mockResolvedValueOnce({ status: 403, ok: false, json: body }); submitLength();
  await vi.waitFor(() => expect(el('weight-title').textContent).toBe('Measurements unavailable'));
  expect(body).not.toHaveBeenCalled(); expect(note.value).toBe(''); expect(type.options).toHaveLength(0); expect(label.value).toBe(''); expect(feature.view.series).toEqual([]); expect(feature.view.operation).toBeNull();
  expect(suggestion.textContent).toBe(''); expect(suggestion.value).toBe('');
  expect(el('resident-weight-modal').outerHTML).not.toMatch(/Fern|Private type|Private note|resident_id=/); expect(fixture.ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
});
it('length body timeout keeps exact retry payload and a late body cannot repaint another panel', async () => {
  const fixture = await open(); fillLength(); const pending = deferred(); fixture.handlers.post.mockResolvedValueOnce({ ok: true, status: 201, json: () => pending.promise });
  vi.useFakeTimers(); submitLength(); await vi.advanceTimersByTimeAsync(30000);
  expect(el('length-save-status').textContent).toContain('timed out'); expect(feature.view.operation.payload.measurement_type).toBe('svl'); const old = feature.view;
  feature.invalidate(); pending.resolve({ record: lengthRow() }); await vi.advanceTimersByTimeAsync(0); expect(old.operation).toBeNull(); expect(el('length-panel')).toBeNull();
});
it('malformed metadata or a mixed Other series fails closed, never empty or writable', async () => {
  const fixture = await open(); fixture.handlers.history.mockResolvedValueOnce(response(lengthHistory([lengthRow('other', 'other', 'Wrong label')], 'other:Wrong label')));
  change('length-series', 'svl'); await vi.waitFor(() => expect(el('length-history-status').getAttribute('role')).toBe('alert'));
  expect(el('length-save').disabled).toBe(true); expect(feature.view.items).toEqual([]);
});

it('length preference rounds display only and never changes a classified correction draft', async () => {
  const item = lengthRow(); const fixture = await open([item]); await selectSeries('svl');
  click('[data-length-correct]'); await vi.waitFor(() => expect(el('length-date-picker').hidden).toBe(false)); change('length-recorded-date', '2026-01-01'); await lengthReady();
  edit('length-value', '000123.500000'); change('length-display-unit', 'in');
  await vi.waitFor(() => expect(el('length-preference-status').textContent).toBe('Saved.'));
  expect(el('length-accessible-values').textContent).toContain('4.744 in'); expect(el('length-recorded-date').options[1].textContent).toContain('4.744 in');
  expect(el('length-value').value).toBe('000123.500000'); expect(el('length-unit').value).toBe('mm'); expect(el('length-type').value).toBe('svl');
  expect(feature.view.items[0]).toEqual(item); expect(fixture.handlers.post).not.toHaveBeenCalled();
});
it('Other label blur uses Redline, clears live, and shows the required state only for Other', async () => {
  await open(); change('length-type', 'other'); expect(el('length-label').required).toBe(true);
  el('length-label').dispatchEvent(new FocusEvent('blur')); expect(el('length-label').getAttribute('aria-invalid')).toBe('true');
  edit('length-label', 'Shell width'); expect(el('length-label').hasAttribute('aria-invalid')).toBe(false);
  change('length-type', 'total'); expect(el('length-label').required).toBe(false); expect(el('length-label-group').hidden).toBe(true);
});
it('revision-bound length pagination uses one projection and reports skipped lines', async () => {
  const rows = [lengthRow(), lengthRow('second', 'svl', null, '2026-01-02')]; const fixture = await open(rows);
  fixture.handlers.history.mockResolvedValueOnce(response(lengthHistory([rows[0]], 'svl', { total: 2, next_offset: 1, skipped_lines: 2 })));
  await selectSeries('svl'); expect(el('length-history-status').textContent).toContain('1 of 2'); expect(el('length-history-status').textContent).toContain('2 history lines could not be read');
  fixture.handlers.history.mockResolvedValueOnce(response(lengthHistory([rows[1]], 'svl', { total: 2 })));
  click('[data-length-more]'); await vi.waitFor(() => expect(feature.view.items).toHaveLength(2));
  const query = new URL(fixture.handlers.history.mock.calls.at(-1)[0], 'http://localhost').searchParams;
  expect(query.get('series')).toBe('svl'); expect(query.get('offset')).toBe('1'); expect(query.get('revision')).toBe('b'.repeat(64));
  expect(el('length-recorded-date').options).toHaveLength(3); expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(2);
});

it('occupied-series create offers deliberate correction and empty edit dates cannot create evidence', async () => {
  const fixture = await open([lengthRow()]); fillLength('svl', '99', '2026-01-01'); submitLength();
  await vi.waitFor(() => expect(feature.view.correction).toBe('length-one')); expect(fixture.handlers.post).not.toHaveBeenCalled(); expect(fixture.ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  expect(el('length-type').value).toBe('svl'); expect(el('length-value').value).toBe('000120.50');
  change('length-recorded-date', ''); change('length-measured', '2026-01-02');
  // A correction's arbitrary date is an explicit edit, not a request to replace its identity.
  expect(feature.view.correction).toBe('length-one');
  click('[data-length-new]'); await vi.waitFor(() => expect(feature.view.correction).toBeNull());
  await selectSeries('svl'); click('[data-length-correct]'); await vi.waitFor(() => expect(el('length-date-picker').hidden).toBe(false));
  change('length-measured', '2026-01-02'); await vi.waitFor(() => expect(el('length-date-status').textContent).toBe('No length recorded on this date.'));
  expect(el('length-save').disabled).toBe(true); submitLength(); expect(fixture.handlers.post).not.toHaveBeenCalled();
});
