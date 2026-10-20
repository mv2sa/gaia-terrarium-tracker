import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { loadLatestReport } from '../../public/app/features/reports/latest.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { bindKeeperReview, enterKeeperReview, invalidateKeeperReview, keeperSnapshotChanged } from '../../public/app/features/keeper-ai/review.js';
import { setupReportsTestContext, teardownReportsTestContext, snapshot, deferred, selected, change, element } from './helpers/reports-test-context.js';

let ctx, controller, changed, invalidated, busy;
beforeEach(async () => {
  ({ ctx, controller } = setupReportsTestContext());
  for (let i = 0; i < 5; i++) await Promise.resolve();
  changed = vi.fn(); invalidated = vi.fn(); busy = false;
  bindReports(ctx, { ...ctx.deps, onReportSnapshot: changed, onReportInvalidated: invalidated, isReviewBusy: () => busy }, { signal: controller.signal });
});
afterEach(() => teardownReportsTestContext(controller));

describe('Keeper / deterministic Reports public composition ports', () => {
  function wireKeeper(statusRequest) {
    const api = { status: vi.fn(statusRequest), prepare: vi.fn(), turn: vi.fn(), evidence: vi.fn(), end: vi.fn(async () => null) };
    bindKeeperReview(ctx, { api, getReportContext: () => ({ snapshot: ctx.state.reportsView.snapshot, scopeId: 'orchard', blocked: false, demo: false, epoch: 1 }),
      canUseProvider: () => true, getIdentityKey: () => 'synthetic-verified-owner', getActiveTabId: () => 'tab-reports' }, { signal: controller.signal });
    bindReports(ctx, { ...ctx.deps, onReportSnapshot: () => keeperSnapshotChanged(ctx), onReportInvalidated: options => invalidateKeeperReview(ctx, options), isReviewBusy: () => Boolean(ctx.state.keeperReview.busy) }, { signal: controller.signal });
    return api;
  }
  const available = () => ({ configured: true, enabled: true, validated: true, model: 'gemini-example', model_name: 'Gemini example', daily_limit: 20,
    usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 },
    limits: { input_tokens: 16000, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 } });

  it('does not grab focus or scroll a keeper who moved to another control during a pending follow-up', async () => {
    const api = wireKeeper(async () => available());
    const prepared = { review_id: 'focus-review', manifest: { snapshot_id: 'focus-snapshot', scope_name: 'Example orchard', model: { id: 'gemini-example' }, sections: [], evidence_count: 0, record_count: 0, notes_included: false }, expires_at: new Date(Date.now() + 1800000).toISOString() };
    const turn = { review_id: prepared.review_id, snapshot_id: prepared.manifest.snapshot_id,
      response: { answer: 'Inspect the retained report evidence.', evidence_backed_findings: [], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: [] },
      provenance: { provider: 'Google', model: 'gemini-example', snapshot_id: prepared.manifest.snapshot_id, generated_at: '2026-10-15T12:00:00Z' }, usage: { calls: 2 }, remaining_followups: 9 };
    api.prepare.mockResolvedValue(prepared); api.turn.mockResolvedValue(turn);
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot());
    await loadLatestReport(ctx); await enterKeeperReview(ctx);
    element('keeper-prepare-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(ctx.state.keeperReview.prepared).not.toBeNull());
    element('keeper-send-consent').click(); element('keeper-generate').click();
    await vi.waitFor(() => expect(document.querySelectorAll('.keeper-turn')).toHaveLength(1));
    const gate = deferred(); api.turn.mockReturnValueOnce(gate.promise);
    element('keeper-followup').value = 'Which gap?'; element('keeper-send-followup').focus();
    element('keeper-followup-form').dispatchEvent(new Event('submit', { cancelable: true }));
    const outside = document.createElement('button'); document.body.append(outside); outside.focus();
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    gate.resolve(turn);
    await vi.waitFor(() => expect(document.querySelectorAll('.keeper-turn')).toHaveLength(2));
    expect(document.activeElement).toBe(outside);
    expect(scroll).not.toHaveBeenCalled();
  });

  it.each(['snapshot-first', 'status-first'])('publishes initial saved Reports and Keeper availability with exactly one status read: %s', async order => {
    const reportGate = deferred(), statusGate = deferred();
    ctx.deps.requestLatestReport.mockReturnValue(reportGate.promise);
    const api = wireKeeper(() => statusGate.promise);
    const reportLoading = loadLatestReport(ctx), statusLoading = enterKeeperReview(ctx);
    const statusSignal = api.status.mock.calls[0][0].signal;
    if (order === 'snapshot-first') {
      reportGate.resolve(snapshot()); await reportLoading;
      expect(statusSignal.aborted).toBe(false);
      expect(api.status).toHaveBeenCalledTimes(1);
      const coalesced = enterKeeperReview(ctx);
      expect(api.status).toHaveBeenCalledTimes(1);
      statusGate.resolve(available()); await Promise.all([statusLoading, coalesced]);
    } else {
      statusGate.resolve(available()); await statusLoading;
      reportGate.resolve(snapshot()); await reportLoading;
    }
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(element('keeper-prepare-form').hidden).toBe(false);
    expect(ctx.state.keeperReview.statusRequest).toBeNull();
    expect(element('keeper-error').hidden).toBe(true);
  });

  it('does not retry a failed status read on snapshot publication; returning to Reports recovers at zero provider cost', async () => {
    const reportGate = deferred(), statusGate = deferred();
    ctx.deps.requestLatestReport.mockReturnValue(reportGate.promise);
    const api = wireKeeper(() => statusGate.promise);
    const reportLoading = loadLatestReport(ctx), statusLoading = enterKeeperReview(ctx);
    statusGate.reject(new Error('Synthetic status failure')); await statusLoading;
    const failure = element('keeper-error').textContent;
    reportGate.resolve(snapshot()); await reportLoading;
    expect(api.status).toHaveBeenCalledTimes(1);
    expect(element('keeper-error').hidden).toBe(false);
    expect(element('keeper-error').textContent).toBe(failure);
    api.status.mockResolvedValueOnce(available());
    expect(element('keeper-recheck')).toBeNull();
    await enterKeeperReview(ctx);
    await vi.waitFor(() => expect(element('keeper-prepare-form').hidden).toBe(false));
    expect(api.status).toHaveBeenCalledTimes(2);
    expect(element('keeper-error').hidden).toBe(true);
  });

  it('retains explicit lifecycle hooks, and staged selections never relabel or invalidate the displayed snapshot', async () => {
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot());
    await loadLatestReport(ctx);
    expect(changed).toHaveBeenCalledTimes(1);
    const pinned = ctx.state.reportsView.snapshot;
    change('reports-timeframe', '3');
    expect(ctx.state.reportsView.snapshot).toBe(pinned);
    expect(invalidated).not.toHaveBeenCalled();
    expect(element('reports-metadata').textContent).toContain('2026-06-11');
    invalidateReports(ctx, { reason: 'scope' });
    expect(invalidated).toHaveBeenCalledWith({ reason: 'scope' });
  });

  it('notifies full snapshot replacement after deterministic generation without changing download behavior', async () => {
    ctx.deps.requestReport.mockImplementation(async ({ reportId }) => ({ ...snapshot(), report_id: reportId }));
    await generateReport(ctx, selected('orchard'));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(ctx.state.reportsView.snapshot.saved_at).toBe(snapshot().saved_at);
    expect(element('btn-download-report').disabled).toBe(false);
    expect(element('reports-result').hidden).toBe(false);
  });

  it('does not replace or acquire a new latest snapshot during an in-flight AI operation', async () => {
    busy = true;
    ctx.deps.requestLatestReport.mockClear();
    await loadLatestReport(ctx);
    expect(ctx.deps.requestLatestReport).not.toHaveBeenCalled();
    expect(element('reports-snapshot-status').textContent).toContain('AI review is in progress');
    busy = false;
    const gate = deferred();
    ctx.deps.requestLatestReport.mockReturnValue(gate.promise);
    const load = loadLatestReport(ctx);
    busy = true;
    gate.resolve(snapshot());
    await load;
    expect(changed).not.toHaveBeenCalled();
    expect(ctx.state.reportsView.snapshot).toBeNull();
    expect(element('reports-snapshot-status').textContent).toContain('pinned snapshot has not changed');
    expect(element('btn-reload-report').disabled).toBe(false);
  });
});
