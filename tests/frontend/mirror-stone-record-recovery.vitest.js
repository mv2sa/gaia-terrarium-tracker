import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setup as setupNotes, history as noteHistory, item, ready as notesReady, submit as submitNote } from './notes-fixture.js';
import { setup as setupWeights, history as weightHistory, row, ready as weightReady, click, el, edit, change, fill, submit, response } from './weight-fixture.js';
import { setupLengths, lengthRow, fillLength, submitLength, lengthHistory } from './length-fixture.js';

let feature;
beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(() => {
  feature?.dispose(); feature = null;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each(['later page', 'failed refresh'])('keeps a verified dialog usable after a %s', async kind => {
  const data = noteHistory([item()]);
  const { ctx, open, handlers } = setupNotes(data);
  const trigger = el('trigger');
  const list = document.createElement('div');
  list.id = 'timeline-list';
  document.body.append(list);
  list.append(trigger);
  ctx.state.selectedDate = data.items[0].date;
  ctx.deps.getActiveTabId = () => 'tab-timeline';
  ctx.actions = { refreshTimeline: vi.fn(async () => {
    list.replaceChildren();
    if (kind === 'failed refresh') throw new Error('Timeline offline');
    const button = document.createElement('button');
    button.dataset.residentNotes = 'another';
    button.dataset.rosterRevision = data.context_epoch;
    list.append(button);
  }) };
  feature = open({ trigger, rosterRevision: data.context_epoch, timelineRevision: data.context_epoch,
    rosterCurrent: () => trigger.isConnected });
  await notesReady();
  click('[data-notes-edit]');
  edit('notes-text', 'First edit');
  submitNote();
  await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(feature.view.loading).toBe(false));
  expect(feature.view.scopeChanged).toBe(false);
  click('[data-notes-edit]');
  edit('notes-text', 'Second edit');
  submitNote();
  await vi.waitFor(() => expect(handlers.post).toHaveBeenCalledTimes(2));
  expect(JSON.parse(handlers.post.mock.calls[1][1].body)).toMatchObject({ context_epoch: data.context_epoch, note: 'Second edit' });
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
});

it.each(['weight', 'length'])('keeps the failed %s lookup when a different date is cancelled', async kind => {
  const dates = ['2026-01-01', '2026-01-02', '2026-01-03'];
  const fixture = kind === 'weight' ? setupWeights(weightHistory(dates.map((date, i) => row(`item-${i}`, date))))
    : setupLengths(dates.map((date, i) => lengthRow(`item-${i}`, 'total', null, date)));
  feature = await fixture.open();
  if (kind === 'weight') await weightReady();
  click(`[data-${kind}-correct]`);
  await vi.waitFor(() => expect(feature.view.dateMode).toBe(true));
  const choose = date => change(`${kind}-recorded-date`, date);
  choose(dates[0]);
  await vi.waitFor(() => expect(feature.view.correction).toBe('item-0'));
  edit(`${kind}-note`, 'Draft for the first record');
  fixture.handlers.date.mockRejectedValueOnce(new Error('Lookup interrupted'));
  choose(dates[1]);
  await vi.waitFor(() => expect(feature.view.dateFailed).toBe(true));
  fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  choose(dates[2]);
  await vi.waitFor(() => expect(el(`${kind}-recorded-date`).value).not.toBe(dates[2]));
  choose('');
  expect(fixture.handlers.date).toHaveBeenCalledTimes(2);
  expect(el(`${kind}-note`).value).toBe('Draft for the first record');
  click(`[data-${kind}-date-retry]`);
  await vi.waitFor(() => expect(fixture.handlers.date).toHaveBeenCalledTimes(3));
  expect(fixture.handlers.date.mock.calls[2][0]).toBe(dates[1]);
  expect(fixture.handlers.date.mock.calls[2][1]).toBe(fixture.handlers.date.mock.calls[1][1]);
  await vi.waitFor(() => expect(feature.view.correction).toBe('item-1'));
  expect(fixture.handlers.post).not.toHaveBeenCalled();
});

for (const kind of ['weight', 'length']) {
  const weight = kind === 'weight';
  const date = '2026-01-03';
  const input = id => el(`${kind}-${id}`);
  const action = id => document.querySelector(`[data-${kind}-${id}]`);
  const makeRow = id => weight ? row(id, date) : lengthRow(id, 'total', null, date);
  const makeHistory = (rows, extra) => weight ? weightHistory(rows, extra) : lengthHistory(rows, 'total', extra);
  async function mount(rows) {
    const fixture = weight ? setupWeights(weightHistory(rows)) : setupLengths(rows);
    feature = await fixture.open();
    if (weight) await weightReady();
    return fixture.handlers;
  }
  it(`retains a failed new ${kind} lookup through history reload without submitting`, async () => {
    const handlers = await mount(weight ? [makeRow('a')] : [makeRow('a'), lengthRow('svl-1', 'svl', null, date)]);
    if (weight) fill('47', date); else fillLength('svl', '127', date);
    handlers.date.mockResolvedValueOnce(response({ error: 'History changed.' }, 409));
    if (weight) submit(); else submitLength();
    await vi.waitFor(() => expect(feature.view.dateFailed).toBe(true));
    action('reload').click();
    await vi.waitFor(() => expect(feature.view.ready).toBe(true));
    expect(action('date-retry').hidden).toBe(false);
    expect(input('save').disabled).toBe(true);
    expect(handlers.date).toHaveBeenCalledOnce();
    action('date-retry').click();
    await vi.waitFor(() => expect(feature.view.correction).toBe(weight ? 'a' : 'svl-1'));
    expect(handlers.date.mock.calls[1][1]).toBe(handlers.date.mock.calls[0][1]);
    expect(input('recorded-date').value).toBe(weight ? date : '');
    expect(input('measured').value).toBe(date);
    edit(`${kind}-note`, 'Keep the original selection');
    handlers.preference.mockResolvedValueOnce(response({ error: 'Busy' }, 409));
    change(`${kind}-display-unit`, weight ? 'oz' : 'in');
    await vi.waitFor(() => expect(feature.view.preferenceDirty).toBe(true));
    action('reload').click();
    await vi.waitFor(() => expect(feature.view.ready).toBe(true));
    expect(handlers.date.mock.calls[2][1]).toBe(handlers.date.mock.calls[0][1]);
    expect(input('recorded-date').value).toBe(weight ? date : '');
    expect(input('note').value).toBe('Keep the original selection');
    expect(handlers.post).not.toHaveBeenCalled();
  });

  it.each(['same', 'newer', 'unrelated'])(`clears obsolete ${kind} amendments and recovers a selected date through a failed then %s revision reload`, async revision => {
    const initial = { ...makeRow('a'), note: 'Earlier saved note' };
    const handlers = await mount([initial]);
    action('correct').click();
    await vi.waitFor(() => expect(feature.view.dateMode).toBe(true));
    change(`${kind}-recorded-date`, date);
    await vi.waitFor(() => expect(feature.view.correction).toBe('a'));
    expect(input('amendment-values').textContent).toContain('Earlier saved note');
    edit(`${kind}-note`, 'Keep my correction');
    handlers.preference.mockResolvedValueOnce(response({ error: 'Busy' }, 409));
    change(`${kind}-display-unit`, weight ? 'oz' : 'in');
    await vi.waitFor(() => expect(feature.view.preferenceDirty).toBe(true));
    handlers.history.mockRejectedValueOnce(new Error('Offline'));
    action('reload').click();
    await vi.waitFor(() => expect(input('history-status').textContent).toContain('Offline'));
    expect(input('amendments').hidden).toBe(true);
    expect(input('amendment-values').textContent).toBe('');
    expect(input('note').value).toBe('Keep my correction');
    const record = revision === 'same' ? initial : { ...makeRow('new'), root_record_id: revision === 'newer' ? 'a' : 'new', note: 'Latest saved note' };
    const updated = makeHistory([record], { revision: 'c'.repeat(64) });
    handlers.history.mockResolvedValueOnce(response(updated));
    handlers.date.mockResolvedValueOnce(response({ ...updated, measured_date: date }));
    action('reload').click();
    await vi.waitFor(() => expect(feature.view.ready).toBe(true));
    expect(input('recorded-date').value).toBe(revision === 'unrelated' ? '' : date);
    expect(input('note').value).toBe('Keep my correction');
    expect(feature.view.correction).toBe('a');
    expect(input('amendment-values').textContent.includes(record.note)).toBe(revision !== 'unrelated');
    expect(input('amendments').hidden).toBe(revision === 'unrelated');
    expect(input('save').disabled).toBe(revision !== 'same');
    if (revision !== 'same') input('entry-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(handlers.post).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure', 'focus moved'])(`Retry unit in ${kind} keeps keyboard focus in the dialog: %s`, async outcome => {
    const handlers = await mount([makeRow('a')]);
    handlers.preference.mockResolvedValueOnce(response({ error: 'Busy' }, 409));
    change(`${kind}-display-unit`, weight ? 'oz' : 'in');
    await vi.waitFor(() => expect(feature.view.preferenceDirty).toBe(true));
    action('reload').click();
    await vi.waitFor(() => expect(action('preference-retry')).not.toBeNull());
    const result = Promise.withResolvers();
    handlers.preference.mockReturnValueOnce(result.promise);
    action('preference-retry').focus(); action('preference-retry').click();
    const close = document.querySelector('.weight-dialog-header [data-weight-close]');
    if (outcome === 'focus moved') close.focus();
    result.resolve(outcome === 'failure' ? response({ error: 'Busy' }, 409) : response({ preferred_unit: weight ? 'oz' : 'in', context_epoch: feature.view.context }));
    await vi.waitFor(() => expect(feature.view.busy).toBe(false));
    expect(document.activeElement).toBe(outcome === 'focus moved' ? close : input('entry-title'));
  });
}

it('never reports empty weight history for skipped records with a target and no chart renderer', async () => {
  vi.stubGlobal('Chart', undefined);
  const { open } = setupWeights(weightHistory([], { target: { lower: '40', upper: '50', unit: 'g' }, skipped_lines: 1 }));
  feature = open(); await weightReady();
  expect(el('weight-chart-state').textContent).toContain('No readable weights shown.');
  expect(el('weight-chart-state').dataset.chartState).toBe('error');
  expect(el('weight-accessible-values').textContent).not.toContain('No weights recorded yet.');
});
