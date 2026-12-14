import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateReport } from '../../public/app/features/reports/request.js';
import { invalidateReports } from '../../public/app/features/reports/index.js';
import { deferred, element, selected, snapshot, setupReportsTestContext, teardownReportsTestContext } from './helpers/reports-test-context.js';

let ctx, controller, reviewBusy;
beforeEach(() => {
  ({ ctx, controller } = setupReportsTestContext());
  reviewBusy = false;
  ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, isReviewBusy: () => reviewBusy };
  ctx.deps.requestReport.mockReturnValue(deferred().promise);
  ctx.deps.requestReportProgress.mockImplementation(async ({ scopeId, reportId }) => ({
    contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' },
    report_id: reportId, status: 'generating', stage: 'acquisition', pct: 12
  }));
});
afterEach(() => teardownReportsTestContext(controller));

it('continues bounded report observation during and after an AI review', async () => {
  vi.useFakeTimers();
  const operation = generateReport(ctx, selected('orchard'));
  await vi.advanceTimersByTimeAsync(2500);
  const beforeReview = ctx.deps.requestReportProgress.mock.calls.length;
  reviewBusy = true;
  await vi.advanceTimersByTimeAsync(3000);
  expect(ctx.deps.requestReportProgress.mock.calls.length).toBeGreaterThan(beforeReview);
  const duringReview = ctx.deps.requestReportProgress.mock.calls.length;
  reviewBusy = false;
  await vi.advanceTimersByTimeAsync(3000);
  expect(ctx.deps.requestReportProgress.mock.calls.length).toBeGreaterThan(duringReview);
  expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  invalidateReports(ctx, { reason: 'tab-exit' });
  await operation;
  expect(vi.getTimerCount()).toBe(0);
});

it('Check saved report is not a silent no-op during an AI review', async () => {
  vi.useFakeTimers();
  ctx.deps.requestReportProgress.mockClear();
  const operation = generateReport(ctx, selected('orchard'));
  reviewBusy = true;
  element('btn-reload-report').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
  expect(element('reports-snapshot-status').hidden).toBe(false);
  expect(element('reports-snapshot-status').textContent).toBe('Preparing report…');
  expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  invalidateReports(ctx, { reason: 'tab-exit' });
  await operation;
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['unknown', 'saved'])('keeps the AI snapshot pinned when a %s receipt reads an unrelated latest report', async status => {
  vi.useFakeTimers();
  const published = vi.fn();
  ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, onReportSnapshot: published };
  const transport = deferred();
  ctx.deps.requestReport.mockReturnValue(transport.promise);
  ctx.deps.requestLatestReport.mockResolvedValue(snapshot(undefined, { report_id: 'older-request' }));
  ctx.deps.requestReportProgress.mockImplementation(async ({ scopeId, reportId }) => ({
    contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' }, report_id: reportId, status
  }));
  const operation = generateReport(ctx, selected('orchard'));
  reviewBusy = true;
  transport.reject(new Error('connection lost'));
  await operation;
  await vi.advanceTimersByTimeAsync(1500);
  expect(published).not.toHaveBeenCalled();
  expect(element('reports-snapshot-status').textContent).toContain('still using its original report');
  if (status === 'unknown') expect(element('reports-recovery').hidden).toBe(false);
  else expect(ctx.state.reportsView.pending).toBeNull();
  expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  invalidateReports(ctx, { reason: 'tab-exit' });
  expect(vi.getTimerCount()).toBe(0);
});
