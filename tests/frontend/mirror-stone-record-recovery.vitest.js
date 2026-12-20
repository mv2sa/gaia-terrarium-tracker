import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setup as setupNotes, history as noteHistory, item, ready as notesReady, submit as submitNote } from './notes-fixture.js';
import { setup as setupWeights, history as weightHistory, row, ready as weightReady, click, el, edit, change } from './weight-fixture.js';
import { setupLengths, lengthRow } from './length-fixture.js';

let feature;
beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(() => {
  feature?.dispose(); feature = null;
  vi.restoreAllMocks();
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
