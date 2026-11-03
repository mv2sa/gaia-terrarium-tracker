import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { renderProgress } from '../../public/app/features/reports/progress.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import {
  element, deferred, selected, snapshot, setupReportsTestContext, teardownReportsTestContext
} from './helpers/reports-test-context.js';

const LATEST = 'Reading latest sensor readings…';
const QUERY = 'Querying historical sensor telemetry…';
const HISTORY = 'Reading enclosure history';
const PRE_HISTORY = { stage: 'acquisition', pct: 2, step: 1, total_steps: 3,
  action: LATEST, cursor_date: null };
const RANGE = { timeframe: 'custom', startDate: '2026-06-11', endDate: '2026-07-10' };
let ctx, controller;

beforeEach(() => {
  ({ ctx, controller } = setupReportsTestContext());
  ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports,
    requestReport: ctx.deps.requestReport,
    requestReportProgress: async args => ({ contract_version: 'keeper-report-progress-v2',
      scope: { id: args.scopeId, kind: 'enclosure' }, report_id: args.reportId,
      status: 'generating', ...await ctx.deps.requestReportProgress(args) }) };
});
afterEach(() => teardownReportsTestContext(controller));

function expectProgress(pct, label, date = '') {
  expect(element('reports-progress-percent').textContent).toBe(`${pct}%`);
  expect(element('reports-progress-fill').style.width).toBe(`${pct}%`);
  expect(element('reports-progress-stage').textContent).toBe(label);
  expect(element('reports-progress-date').textContent).toBe(date);
  expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe(String(pct));
  expect(element('reports-progress-bar').getAttribute('aria-valuetext')).toBe(`${pct}% · ${label}`);
}

describe('Reviewed acquisition copy', () => {
  it('uses static preparing copy for real snapshot-page receipts without showing internal counts or inventing a cursor', () => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    for (const [pct, completed_units] of [[0, 0], [1, 128]]) {
      renderProgress(document, { ...PRE_HISTORY, action: 'Preparing report…', pct,
        completed_units, total_units: 256, unit: 'snapshot_pages', cursor_date: null });
      expectProgress(pct, 'Preparing report…');
      expect(element('reports-progress-units').hidden).toBe(true);
      expect(element('reports-progress-units').textContent).toBe('');
      expect(element('reports-progress').textContent).not.toMatch(/snapshot|pages|128|256|history|ETA|remaining/);
    }
    renderProgress(document, PRE_HISTORY);
    expectProgress(2, LATEST);
    renderProgress(document, { ...PRE_HISTORY, action: QUERY, pct: 5 });
    expectProgress(5, 'Querying 30 days of sensor history…');
  });

  it.each([
    [QUERY, null, 'Querying 30 days of sensor history…', ''],
    ['Reading enclosure history…', null, HISTORY, ''],
    ['Reading enclosure history…', '2026-07-09', HISTORY, ': Jul 9, 2026'],
    ['unrecognized', '2026-07-09', HISTORY, ': Jul 9, 2026']
  ])('keeps confirmed %s ahead of equal or lower preparing receipts with cursor %s', (action, cursor_date, label, date) => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { ...PRE_HISTORY, action, pct: 58, cursor_date });
    for (const pct of [0, 1, 58]) {
      renderProgress(document, { ...PRE_HISTORY, action: 'Preparing report…', pct });
      expectProgress(58, label, date);
    }
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { ...PRE_HISTORY, action: 'Preparing report…', pct: 0 });
    expectProgress(0, 'Preparing report…');
  });

  it('retains the confirmed latest label through lower preparing receipts', () => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, PRE_HISTORY);
    for (const pct of [0, 1]) {
      renderProgress(document, { ...PRE_HISTORY, action: 'Preparing report…', pct });
      expectProgress(2, LATEST);
    }
  });

  it('uses generic indeterminate copy before any validated receipt', () => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    expect(element('reports-progress-percent').textContent).toBe('—');
    expect(element('reports-progress-bar').hasAttribute('aria-valuenow')).toBe(false);
  });
  it('distinguishes exact latest/query receipts and keeps the existing range-aware copy', () => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, PRE_HISTORY);
    expectProgress(2, LATEST);
    renderProgress(document, { ...PRE_HISTORY, action: QUERY, pct: 5 });
    expectProgress(5, 'Querying 30 days of sensor history…');
    renderProgress(document, {}, { reset: true, range: { timeframe: 'custom',
      startDate: '2026-07-10', endDate: '2026-07-10' } });
    renderProgress(document, { ...PRE_HISTORY, action: QUERY, pct: 5 });
    expectProgress(5, 'Querying 1 day of sensor history…');
    renderProgress(document, {}, { reset: true, range: RANGE, sensors: false });
    renderProgress(document, { ...PRE_HISTORY, action: QUERY, pct: 5 });
    expectProgress(5, 'Preparing report…');
  });

  it.each([
    'Reading enclosure history…',
    'Enclosure history scan complete',
    'Reference acquisition…',
    'Reference acquisition complete',
    'Reading enclosure history through 2026-07-09',
    'Reference acquisition through 2026-07-09'
  ])('maps exact %s to static history copy without inventing a date', action => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { ...PRE_HISTORY, action, pct: 40 });
    expectProgress(40, HISTORY);
    renderProgress(document, { ...PRE_HISTORY, pct: 40 });
    expectProgress(40, HISTORY);
  });

  it('maps Reading retained evidence to reviewed latest copy and keeps later latest receipts valid', () => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { stage: 'acquisition', action: 'Reading retained evidence', pct: 0 });
    expectProgress(0, LATEST);
    renderProgress(document, PRE_HISTORY);
    expectProgress(2, LATEST);
  });

  it('uses only the validated real cursor, never a date or private text embedded in the action', () => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { ...PRE_HISTORY, pct: 40,
      action: 'Reading enclosure history through 2099-12-31 PRIVATE_SENTINEL', cursor_date: '2026-07-09' });
    expectProgress(40, HISTORY, ': Jul 9, 2026');
    expect(element('reports-progress').textContent).not.toMatch(/2099|PRIVATE_SENTINEL/);
    for (const pct of [2, 40]) {
      renderProgress(document, { ...PRE_HISTORY, pct });
      expectProgress(40, HISTORY, ': Jul 9, 2026');
    }
  });

  it('shows real cursor date when installation timezone is null on first report', () => {
    renderProgress(document, {}, { reset: true, range: { timeframe: '30' }, today: null });
    renderProgress(document, { stage: 'acquisition', action: 'Reading enclosure history through 2026-07-09',
      cursor_date: '2026-07-09', pct: 40 });
    expectProgress(40, HISTORY, ': Jul 9, 2026');
  });

  it('rejects invalid cursor date when installation timezone is null on first report', () => {
    renderProgress(document, {}, { reset: true, range: { timeframe: '30' }, today: null });
    renderProgress(document, { stage: 'acquisition', action: 'Reading enclosure history through 2026-07-09',
      cursor_date: '2026-02-30', pct: 40 });
    expectProgress(40, HISTORY);
  });

  it.each([null, '', '2026-02-30', '2026-06-10', '2026-07-11', 'PRIVATE_SENTINEL'])
  ('does not invent a cursor from an action when cursor_date is %s', cursor_date => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { ...PRE_HISTORY, action: 'Reading enclosure history through 2026-07-09', cursor_date });
    expectProgress(2, HISTORY);
  });

  it.each([
    null, undefined, '', 'Reading latest sensor readings...', ' Reading latest sensor readings…',
    'Preparing report...', ' Preparing report…', 'Preparing report… PRIVATE_SENTINEL',
    `${LATEST} PRIVATE_SENTINEL`, `${LATEST}\nPRIVATE_SENTINEL`, 'Error: /private/PRIVATE_SENTINEL',
    'password=PRIVATE_SENTINEL', '__proto__', 'toString', 42, [LATEST],
    { toString: () => { throw new Error('Must not coerce receipt actions'); } }
  ])('falls back without rendering or coercing unknown/malformed action %j', action => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { ...PRE_HISTORY, action });
    expectProgress(2, 'Querying 30 days of sensor history…');
    expect(element('reports-progress').innerHTML).not.toMatch(/PRIVATE_SENTINEL|password=|\/private\//);
  });

  it('keeps confirmed history-query copy ahead of latest text and resets it only for a new attempt', () => {
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, { ...PRE_HISTORY, action: QUERY, pct: 5 });
    for (const pct of [2, 5]) {
      renderProgress(document, { ...PRE_HISTORY, pct });
      expectProgress(5, 'Querying 30 days of sensor history…');
    }
    renderProgress(document, {}, { reset: true, range: RANGE });
    renderProgress(document, PRE_HISTORY);
    expectProgress(2, LATEST);
  });
});

describe('Acquisition receipts during one generation POST', () => {
  it('holds repeated valid 2% latest receipts through 60s without fabricated progress or another POST', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockResolvedValue(PRE_HISTORY);
    const pending = generateReport(ctx, selected('orchard'));
    const { reportId, signal } = ctx.deps.requestReport.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(1000);
    const stageNode = element('reports-progress-stage').firstChild;
    await vi.advanceTimersByTimeAsync(59000);
    expectProgress(2, LATEST);
    expect(element('reports-progress-stage').firstChild).toBe(stageNode);
    expect(element('reports-progress-elapsed').textContent).toBe('1m 0s elapsed');
    expect(ctx.deps.requestReportProgress.mock.calls.length).toBeGreaterThan(40);
    await generateReport(ctx, selected('orchard'));
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    expect(element('reports-progress-notice')).toBeNull();
    body.resolve(snapshot(undefined, { report_id: reportId })); await pending;
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the delivered 2% state through failed and held reads while local elapsed time moves', async () => {
    vi.useFakeTimers();
    const body = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockResolvedValueOnce(PRE_HISTORY)
      .mockRejectedValueOnce(new Error('/private/PRIVATE_SENTINEL')).mockReturnValue(reading.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const { reportId, signal } = ctx.deps.requestReport.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(1000);
    expectProgress(2, LATEST);
    await vi.advanceTimersByTimeAsync(19000);
    expectProgress(2, LATEST);
    expect(element('reports-progress-elapsed').textContent).toBe('20s elapsed');
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-progress-notice')).toBeNull();
    expect(element('reports-progress').textContent).not.toMatch(/unavailable|PRIVATE_SENTINEL|Still working|ETA/);
    expect(ctx.deps.requestReportProgress.mock.calls.length).toBeGreaterThan(3);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    // A held GET/decoder cannot block durable completion or repaint it afterwards.
    body.resolve(snapshot(undefined, { report_id: reportId })); await pending;
    expectProgress(100, 'Report ready');
    reading.resolve(PRE_HISTORY);
    await vi.advanceTimersByTimeAsync(400);
    expectProgress(100, 'Report ready');
    expect(element('reports-progress').hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('adopts 2→5→real cursor→80→calculation directly and reaches100 only from a matching durable snapshot', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockResolvedValueOnce(PRE_HISTORY)
      .mockResolvedValueOnce({ ...PRE_HISTORY, pct: 5, action: QUERY })
      .mockResolvedValueOnce({ ...PRE_HISTORY, pct: 40, action: 'Reading enclosure history through 2026-07-09', cursor_date: '2026-07-09' })
      .mockResolvedValueOnce({ ...PRE_HISTORY, pct: 80, action: 'Enclosure history scan complete', cursor_date: '2026-07-10' })
      .mockResolvedValueOnce({ stage: 'calculation', pct: 84 })
      .mockResolvedValue({ stage: 'saving', pct: 100 });
    const pending = generateReport(ctx, { ...selected('orchard'), range: RANGE });
    const { reportId, signal } = ctx.deps.requestReport.mock.calls[0][0];
    for (const [pct, label, date] of [
      [2, LATEST], [5, 'Querying 30 days of sensor history…'],
      [40, HISTORY, ': Jul 9, 2026'], [80, HISTORY, ': Jul 10, 2026'],
      [84, 'Calculating report…'], [99, 'Saving report…']
    ]) {
      await vi.advanceTimersByTimeAsync(1000);
      expectProgress(pct, label, date);
    }
    expect(ctx.state.reportsView.pending.reportId).toBe(reportId);
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    body.resolve(snapshot(undefined, { report_id: reportId })); await pending;
    expectProgress(100, 'Report ready');
    expect(ctx.state.reportsView.snapshot.status).toBe('saved');
    expect(ctx.state.reportsView.snapshot.report_id).toBe(reportId);
    await vi.advanceTimersByTimeAsync(399);
    expect(element('reports-progress').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(element('reports-progress').hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  // The broad DTO, cleanup, A→B→A, deadline and single-flight matrices stay in
  // reports-view-model, reports-workspace, reports-errors and reports-recovery-interactions.
  it('ignores an unknown admission check until an actual generating latest receipt arrives', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockResolvedValueOnce({ status: 'unknown', ...PRE_HISTORY }).mockResolvedValue(PRE_HISTORY);
    const pending = generateReport(ctx, selected('orchard'));
    const { reportId, signal } = ctx.deps.requestReport.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-percent').textContent).toBe('—');
    expect(element('reports-progress-bar').hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    await vi.advanceTimersByTimeAsync(1000);
    expectProgress(2, LATEST);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    body.resolve(snapshot(undefined, { report_id: reportId })); await pending;
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['scope', 'auth'])('ignores an exact latest receipt decoded after %s invalidation without cancelling POST', async reason => {
    vi.useFakeTimers();
    const body = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockReturnValue(reading.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const { reportId, signal } = ctx.deps.requestReport.mock.calls[0][0];
    await vi.advanceTimersByTimeAsync(1000);
    if (reason === 'scope') { ctx.state.activeTerrarium = 'room'; enterReports(ctx); }
    else {
      ctx.state.auth = { userId: 'another-keeper', role: 'keeper', authenticated: true };
      invalidateReports(ctx, { reason: 'auth' });
    }
    await pending;
    reading.resolve(PRE_HISTORY);
    body.resolve(snapshot(undefined, { report_id: reportId }));
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-progress').hidden).toBe(true);
    expect(element('reports-progress-stage').textContent).not.toBe(LATEST);
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
