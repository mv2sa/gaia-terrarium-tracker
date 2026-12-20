import { afterEach, expect, it, vi } from 'vitest';
import { setup, row, history, response, epoch, el, click, edit, change, fill, submit, ready, correct, deferred } from './weight-fixture.js';

let feature;
function open(data) { const fixture = setup(data); feature = fixture.open(); return fixture; }
afterEach(() => { feature?.dispose(); feature = null; vi.restoreAllMocks(); });

it('opens independently with no visible table, caption, routine reload or empty footer status', async () => {
  const { ctx } = open(); await ready();
  expect(document.querySelector('#baseline-form #weight-entry-form')).toBeNull();
  expect(document.querySelector('table, caption, #weight-table')).toBeNull();
  expect(el('weight-chart-state').textContent).toContain('No weights');
  expect(document.querySelector('[data-weight-reload]').hidden).toBe(true);
  expect(el('weight-draft-status').hidden).toBe(true);
  expect(el('weight-history-status').hidden).toBe(true);
  expect(el('weight-measured').type).toBe('date');
  expect(el('weight-entry-form').textContent).not.toContain('CSV decimal');
  expect([...ctx.state.reloadBlockers][0]()).toBe(true);
  expect(el('baseline-draft').value).toBe('unsaved');
  expect(el('weight-export-json').getAttribute('href')).toBe(`/api/resident-weights/export?terrarium=custom&resident_id=animal&format=json&context_epoch=${epoch}`);
});

it.each(['submit','reload'])('a stale %s keeps submitted weight values copyable and revokes downloads', async phase => {
  const { handlers } = open(); await ready(); fill('00042.20'); edit('weight-note', 'Original draft');
  if (phase === 'submit') {
    handlers.post.mockResolvedValueOnce(response({ code: 'WEIGHT_EPOCH_CONFLICT' }, 409)); submit();
  } else {
    handlers.history.mockResolvedValueOnce(response(history([], { context_epoch: 'b'.repeat(64) })));
    click('[data-weight-reload]');
  }
  await vi.waitFor(() => expect(el('weight-save-status').textContent).toMatch(/copy.*refresh Settings/i));
  expect(el('weight-save').disabled).toBe(true);
  for (const field of [el('weight-note'), el('weight-value')]) {
    field.focus(); field.select(); expect(document.activeElement).toBe(field); expect(field.readOnly).toBe(true);
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(field.id==='weight-value' ? '00042.20' : 'Original draft');
  }
  expect(el('weight-export-json').hasAttribute('href')).toBe(false);
  expect(el('weight-export-csv').hasAttribute('href')).toBe(false);
  expect(document.querySelector('[data-weight-reload]').hidden).toBe(true);
  submit(); expect(handlers.post).toHaveBeenCalledTimes(phase === 'submit' ? 1 : 0);
});

it('uses revision-bound pages for accessible values and a keyboard-readable recorded-date selector', async () => {
  const { handlers } = open(history([row()], { total: 2, next_offset: 1 })); await ready();
  expect(el('weight-history-status').textContent).toContain('1 of 2 dates shown · Partial history');
  handlers.history.mockResolvedValueOnce(response(history([row('two', '2026-01-02')], { total: 2 })));
  click('[data-weight-more]'); await vi.waitFor(() => expect(el('weight-accessible-values').querySelectorAll('li')).toHaveLength(2));
  expect(handlers.history.mock.calls[1][0]).toContain(`offset=1&revision=${'b'.repeat(64)}`);
  expect(el('weight-recorded-date').options).toHaveLength(3);
  expect(el('weight-recorded-date').options[1].textContent).toContain('42.5 g');
  expect(el('weight-history-status').hidden).toBe(true);
  await correct();
  expect(el('weight-value').value).toBe('00042.50');
  expect(el('weight-note').value).toBe('<script>keeper text</script>');
  expect(el('weight-amendments').hidden).toBe(false);
  expect(el('weight-amendments').querySelector('script')).toBeNull();
  expect(el('weight-amendments').textContent).toContain('<script>keeper text</script>');
  expect(feature.view.dirty).toBe(false);
});

it('checks the whole history by date and deliberately changes occupied-day entry into correction before any POST', async () => {
  const { handlers, ctx } = open(history([], { total: 101 })); await ready();
  handlers.date.mockResolvedValueOnce(response(history([row('beyond-page', '2026-01-03')], { total: 101, measured_date: '2026-01-03' })));
  fill('99.00'); submit();
  await vi.waitFor(() => expect(feature.view.correction).toBe('beyond-page'));
  expect(handlers.post).not.toHaveBeenCalled();
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  expect(el('weight-value').value).toBe('00042.50');
  expect(el('weight-save').textContent).toBe('Save correction');
  const url = new URL(handlers.date.mock.calls[0][1], 'http://localhost');
  expect(url.searchParams.get('revision')).toBe('b'.repeat(64));
  expect(url.searchParams.has('offset')).toBe(false); expect(url.searchParams.has('limit')).toBe(false);
});

it.each([['oz', '31.04–34.57', '31.04'], ['lb', '1.94–2.161', '1.94']])('rounded %s displays never change the edit form, original entry or target source strings', async (unit, bounds, value) => {
  const item = { ...row(), source_value: '000880.000001', grams: '880.000001' };
  const target = { lower: '000880.00', upper: '980.000000', unit: 'g' };
  const { handlers } = open(history([item], { target })); await ready(); await correct();
  change('weight-display-unit', unit);
  await vi.waitFor(() => expect(el('weight-preference-status').textContent).toBe('Saved.'));
  expect(el('weight-target-summary').textContent).toBe(`Current keeper-set target: ${bounds} ${unit}`);
  expect(el('weight-accessible-values').textContent).toContain(`${value} ${unit}`);
  expect(el('weight-value').value).toBe('000880.000001'); expect(el('weight-unit').value).toBe('g');
  expect(el('weight-amendments').textContent).toContain('000880.000001 g');
  expect(el('weight-target-lower').value).toBe('000880.00'); expect(el('weight-target-upper').value).toBe('980.000000');
  expect(el('weight-target-unit').value).toBe('g');
  expect(feature.view.items[0]).toEqual(item); expect(feature.view.target).toEqual(target);
  expect(handlers.post).not.toHaveBeenCalled(); expect(handlers.target).not.toHaveBeenCalled();
});

it('cancelled replacement preserves the exact weight and preference drafts', async () => {
  const { ctx, handlers } = open(history([row()])); await ready();
  handlers.preference.mockRejectedValueOnce(new Error('Preference unavailable'));
  fill('99.00', '2026-01-01'); change('weight-display-unit', 'lb');
  await vi.waitFor(() => expect(feature.view.busy).toBe(false));
  ctx.deps.showConfirmDialog.mockResolvedValue(false); submit();
  await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
  expect(el('weight-value').value).toBe('99.00'); expect(el('weight-display-unit').value).toBe('lb');
  expect(feature.view.correction).toBeNull(); expect(feature.view.preferenceDirty).toBe(true);
});

it('Correct chooses any date, including empty dates, without silently creating a measurement', async () => {
  const { handlers } = open(history([row()])); await ready(); await correct('2026-01-02');
  expect(el('weight-date-status').textContent).toBe('No weight recorded on this date.');
  expect(el('weight-value').value).toBe(''); expect(el('weight-save').disabled).toBe(true);
  submit(); expect(handlers.post).not.toHaveBeenCalled();
  change('weight-recorded-date', '2026-01-01'); await ready();
  expect(el('weight-value').value).toBe('00042.50'); expect(el('weight-unit').value).toBe('g');
});

it('locks old values during a date lookup; changing a dirty correction requires consent', async () => {
  const { ctx, handlers } = open(history([row(), row('two', '2026-01-02')])); await ready(); await correct();
  edit('weight-value', '99'); ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  change('weight-measured', '2026-01-02');
  await vi.waitFor(() => expect(el('weight-measured').value).toBe('2026-01-01'));
  expect(el('weight-value').value).toBe('99');
  const slow = deferred(); handlers.date.mockReturnValueOnce(slow.promise);
  change('weight-measured', '2026-01-02'); await vi.waitFor(() => expect(feature.view.dateBusy).toBe(true));
  expect(el('weight-entry-fields').disabled).toBe(true); expect(el('weight-save').disabled).toBe(true);
  feature.invalidate(); slow.resolve(response(history([row('two', '2026-01-02')], { measured_date: '2026-01-02' })));
  await vi.waitFor(() => expect(feature.view.controllers.size).toBe(0));
  expect(el('resident-weight-modal').textContent).not.toContain('00042.50');
});

it.each(['weight-measured', 'weight-recorded-date'])('changing %s protects a shared-unit-only draft and deliberately discards both drafts on confirmation', async control => {
  const second = { ...row('two', '2026-01-02'), source_value: '0.050000', source_unit: 'kg', grams: '50', note: 'Second day' };
  const { ctx, handlers } = open(history([row(), second])); await ready(); await correct();
  expect(feature.view.dirty).toBe(false);
  handlers.preference.mockRejectedValueOnce(new Error('Preference unavailable'));
  change('weight-display-unit', 'lb');
  await vi.waitFor(() => expect(feature.view.busy).toBe(false));
  expect(feature.view.preferenceDirty).toBe(true);
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  change(control, '2026-01-02');
  await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(el('weight-measured').value).toBe('2026-01-01'));
  expect(el('weight-recorded-date').value).toBe('2026-01-01');
  expect(feature.view.correction).toBe('one');
  expect(el('weight-value').value).toBe('00042.50'); expect(el('weight-unit').value).toBe('g');
  expect(el('weight-note').value).toBe('<script>keeper text</script>');
  expect(el('weight-display-unit').value).toBe('lb');
  expect(feature.view.dirty).toBe(false); expect(feature.view.preferenceDirty).toBe(true);
  expect(el('weight-draft-status').textContent).toBe('Unsaved weight changes');
  expect(handlers.date).toHaveBeenCalledOnce();
  change(control, '2026-01-02');
  await vi.waitFor(() => expect(feature.view.correction).toBe('two'));
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledTimes(2);
  expect(el('weight-measured').value).toBe('2026-01-02'); expect(el('weight-recorded-date').value).toBe('2026-01-02');
  expect(el('weight-value').value).toBe('0.050000'); expect(el('weight-unit').value).toBe('kg');
  expect(el('weight-note').value).toBe('Second day'); expect(el('weight-display-unit').value).toBe('g');
  expect(feature.view.dirty).toBe(false); expect(feature.view.preferenceDirty).toBe(false);
  expect(el('weight-draft-status').hidden).toBe(true);
  expect(handlers.post).not.toHaveBeenCalled(); expect(handlers.preference).toHaveBeenCalledOnce();
});

it('confirmed replacement on an empty correction day also discards both drafts', async () => {
  const { ctx, handlers } = open(history([row()])); await ready(); await correct();
  handlers.preference.mockRejectedValueOnce(new Error('Preference unavailable'));
  edit('weight-value', '99.50'); change('weight-display-unit', 'lb');
  await vi.waitFor(() => expect(feature.view.busy).toBe(false));
  change('weight-measured', '2026-01-02');
  await vi.waitFor(() => expect(el('weight-date-status').textContent).toBe('No weight recorded on this date.'));
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  expect(el('weight-value').value).toBe(''); expect(el('weight-display-unit').value).toBe('g');
  expect(feature.view.dirty).toBe(false); expect(feature.view.preferenceDirty).toBe(false);
});

it.each(['local', 'remote'])('a lost weight receipt remains uncertain after a %s roster change', async origin => {
  const fixture = setup(); let current = true;
  feature = fixture.open({ rosterCurrent: () => current, rosterRevision: epoch });
  await ready(); fill('0042.50');
  fixture.handlers.post.mockRejectedValueOnce(new Error('Lost receipt')); submit();
  await vi.waitFor(() => expect(el('weight-save').textContent).toBe('Retry same weight'));
  expect(el('weight-draft-status').textContent).toBe('Save unconfirmed');
  current = origin !== 'local';
  fixture.handlers.post.mockResolvedValueOnce(response({ code: 'WEIGHT_EPOCH_CONFLICT' }, 409));
  submit(); await vi.waitFor(() => expect(feature.view.scopeChanged).toBe(true));
  expect(el('weight-save').textContent).toBe('Save unconfirmed');
  expect(el('weight-save-status').textContent).toMatch(/may already be saved.*check.*history before/i);
  expect(el('weight-draft-status').textContent).not.toMatch(/unsaved/i);
  expect(el('weight-value').value).toBe('0042.50'); expect(el('weight-value').readOnly).toBe(true);
  expect(el('weight-save').disabled).toBe(true); submit();
  expect(fixture.handlers.post).toHaveBeenCalledTimes(origin === 'local' ? 1 : 2);
  fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  await feature.close(); expect(fixture.ctx.deps.showConfirmDialog.mock.calls.at(-1)[0].message).toContain('may already be saved');
});

it('a rejected retry and a same-roster history reload cannot settle an earlier lost reply', async () => {
  const { handlers } = open(); await ready(); fill('007.50');
  handlers.post.mockRejectedValueOnce(new Error('Reply lost')); submit();
  await vi.waitFor(() => expect(el('weight-draft-status').textContent).toBe('Save unconfirmed'));
  handlers.post.mockResolvedValueOnce(response({ code: 'WEIGHT_LOCK_BUSY' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.conflict).toBe(true));
  expect(el('weight-save').textContent).toBe('Save unconfirmed');
  click('[data-weight-reload]');
  await vi.waitFor(() => expect(el('weight-save-status').textContent).toMatch(/check the refreshed history/i));
  expect(el('weight-value').value).toBe('007.50'); expect(el('weight-value').readOnly).toBe(true);
  expect(handlers.post.mock.calls[1][1].body).toBe(handlers.post.mock.calls[0][1].body);
  expect(el('weight-save').disabled).toBe(true); expect(handlers.post).toHaveBeenCalledTimes(2);
  click('[data-weight-new]'); await ready();
  expect(el('weight-draft-status').hidden).toBe(true);
  expect(el('weight-save').textContent).toBe('Save weight');
});

it('retains a byte-exact date-only payload and UUID on uncertain POST retry, then loads the saved result', async () => {
  const { handlers } = open(); await ready(); fill('00042.50');
  handlers.post.mockRejectedValueOnce(new Error('Network unavailable')); submit();
  await vi.waitFor(() => expect(el('weight-save').textContent).toBe('Retry same weight')); await ready();
  const first = handlers.post.mock.calls[0][1].body, payload = JSON.parse(first);
  expect(payload).toEqual({ operation_id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/), context_epoch: epoch, source_value: '00042.50', source_unit: 'g', measured_date: '2026-01-03', note: '' });
  handlers.history.mockResolvedValueOnce(response(history([row('saved', '2026-01-03')]))); submit();
  await vi.waitFor(() => expect(el('weight-save-status').textContent).toBe('Weight saved.'));
  expect(handlers.post.mock.calls[1][1].body).toBe(first);
  expect(handlers.date).toHaveBeenCalledOnce();
  expect(el('weight-value').value).toBe(''); expect(el('baseline-draft').value).toBe('unsaved');
});

it('a date conflict keeps the submitted entry, exposes recovery, and never automatically changes the payload', async () => {
  const { handlers } = open(); await ready(); fill();
  handlers.post.mockResolvedValueOnce(response({ error: 'Date occupied', code: 'WEIGHT_DATE_CONFLICT' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.conflict).toBe(true));
  expect(el('weight-value').value).toBe('42.50'); expect(el('weight-save').disabled).toBe(true);
  expect(document.querySelector('[data-weight-reload]').hidden).toBe(false);
  click('[data-weight-reload]'); await vi.waitFor(() => expect(el('weight-save-status').textContent).toContain('nothing has been resubmitted'));
  expect(handlers.post).toHaveBeenCalledOnce();
});

it.each([['WEIGHT_FUTURE_DATE', 400], ['WEIGHT_INVALID_DATE', 400], ['WEIGHT_OUTSIDE_RESIDENCY', 409]])('keeps %s editable with a fresh operation id on an edited submission', async (code, codeStatus) => {
  const { handlers } = open(); await ready(); fill();
  handlers.post.mockResolvedValueOnce(response({ code, error: code }, codeStatus)); submit();
  await vi.waitFor(() => expect(el('weight-save-status').textContent).toContain('Edit your entry'));
  expect(feature.view.operation).toBeNull(); expect(feature.view.conflict).toBe(false);
  expect(el('weight-entry-fields').disabled).toBe(false);
  const original = JSON.parse(handlers.post.mock.calls[0][1].body);
  fill('43.500'); handlers.history.mockResolvedValueOnce(response(history([row('saved', '2026-01-03')]))); submit();
  await vi.waitFor(() => expect(el('weight-save-status').textContent).toBe('Weight saved.'));
  const next = JSON.parse(handlers.post.mock.calls[1][1].body);
  expect(next.operation_id).not.toBe(original.operation_id); expect(next.source_value).toBe('43.500');
});

it('capacity keeps a copyable entry and exports without recommending retry or deletion', async () => {
  const { handlers } = open(history([row()])); await ready(); fill('98.765432');
  handlers.post.mockResolvedValueOnce(response({ code: 'WEIGHT_LEDGER_CAPACITY', error: 'Full' }, 413)); submit();
  await vi.waitFor(() => expect(feature.view.capacity).toBe(true));
  expect(el('weight-save').textContent).toBe('Not saved'); expect(el('weight-save').disabled).toBe(true);
  expect(el('weight-value').readOnly).toBe(true); expect(el('weight-entry-fields').disabled).toBe(false);
  expect(el('weight-save-status').textContent).toContain('do not delete evidence');
  expect(el('weight-export-json').hasAttribute('href')).toBe(true);
  click('[data-weight-new]'); await vi.waitFor(() => expect(el('weight-value').value).toBe(''));
});

it('reloads through a saved record beyond page one without a routine caption or Refresh', async () => {
  const older = Array.from({ length: 100 }, (_, index) => row(`old-${index}`, new Date(Date.UTC(2024, 0, index + 1)).toISOString().slice(0, 10)));
  const { handlers } = open(history(older)); await ready(); fill();
  handlers.history.mockResolvedValueOnce(response(history(older, { total: 101, next_offset: 100 }))).mockResolvedValueOnce(response(history([row('saved', '2026-01-03')], { total: 101 })));
  submit(); await vi.waitFor(() => expect(el('weight-save-status').textContent).toBe('Weight saved.'));
  expect(feature.view.items).toHaveLength(101); expect(el('weight-recorded-date').options).toHaveLength(102);
  expect(handlers.history.mock.calls[2][0]).toContain('offset=100&revision=');
  expect(el('weight-history-status').hidden).toBe(true);
});

it('reports saved-but-not-loaded separately and recovers without another submission', async () => {
  const { handlers } = open(); await ready(); fill(); handlers.history.mockRejectedValueOnce(new Error('Offline')); submit();
  await vi.waitFor(() => expect(el('weight-save-status').textContent).toContain('Weight saved, but history could not be loaded'));
  expect(feature.view.operation).toBeNull(); expect(el('weight-value').value).toBe('');
  handlers.history.mockResolvedValueOnce(response(history([row('saved', '2026-01-03')])));
  click('[data-weight-reload]'); await ready(); expect(handlers.post).toHaveBeenCalledOnce();
});

it('unsupported legacy history is unavailable, never empty or writable', async () => {
  const fixture = setup(); fixture.handlers.history.mockResolvedValue(response({ code: 'WEIGHT_LEDGER_VERSION_UNSUPPORTED', error: 'Unsupported' }, 503)); feature = fixture.open();
  await vi.waitFor(() => expect(el('weight-history-status').textContent).toContain('older format'));
  expect(el('weight-save').disabled).toBe(true); expect(el('weight-export-json').hasAttribute('href')).toBe(false);
});

it('failed and mismatched all-history date lookups preserve drafts and expose retry without sending', async () => {
  const { handlers } = open(); await ready(); fill('17.50');
  handlers.date.mockRejectedValueOnce(new Error('Date unavailable')); submit();
  await vi.waitFor(() => expect(el('weight-date-status').getAttribute('role')).toBe('alert'));
  expect(el('weight-value').value).toBe('17.50'); expect(handlers.post).not.toHaveBeenCalled();
  handlers.date.mockResolvedValueOnce(response(history([row()], { measured_date: '2026-01-04' })));
  click('[data-weight-date-retry]'); await vi.waitFor(() => expect(el('weight-date-status').textContent).toContain('could not be matched'));
  expect(handlers.post).not.toHaveBeenCalled();
});

it('a date retry cannot discard edits on the currently selected correction without consent', async () => {
  const { handlers, ctx } = open(history([row()])); await ready(); await correct();
  edit('weight-value', '99.00');
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  change('weight-measured', '2026-01-01');
  await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce());
  expect(el('weight-value').value).toBe('99.00'); expect(handlers.date).toHaveBeenCalledOnce();
});
