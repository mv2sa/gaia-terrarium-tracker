import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindReports, enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { isLatestReportLoading, loadLatestReport } from '../../public/app/features/reports/latest.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { bindKeeperReview, enterKeeperReview, invalidateKeeperReview, keeperSnapshotChanged, syncKeeperPreparationControls } from '../../public/app/features/keeper-ai/review.js';
import { setupReportsTestContext, teardownReportsTestContext, report, snapshot, deferred, selected, change, element } from './helpers/reports-test-context.js';

let ctx, controller, changed, invalidated, busy;
beforeEach(async () => {
  ({ ctx, controller } = setupReportsTestContext({ auth: { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic-verified-owner' } }));
  ctx.state.experimentalFeatures = { features: { keeper_ai: true } };
  document.getElementById('keeper-review').hidden = false;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  changed = vi.fn(); invalidated = vi.fn(); busy = false;
  bindReports(ctx, { ...ctx.deps, onReportSnapshot: changed, onReportInvalidated: invalidated, isReviewBusy: () => busy }, { signal: controller.signal });
});
afterEach(() => teardownReportsTestContext(controller));

describe('Keeper / deterministic Reports public composition ports', () => {
  function wireKeeper(statusRequest, extraPorts = {}) {
    const api = { status: vi.fn(statusRequest), prepare: vi.fn(), turn: vi.fn(), evidence: vi.fn(), end: vi.fn(async () => null) };
    bindKeeperReview(ctx, { api, getReportContext: () => ({ snapshot: ctx.state.reportsView.snapshot, scopeId: ctx.state.activeTerrarium,
      blocked: Boolean(ctx.state.reportsView.scopeBlocked), demo: false, epoch: 1, latestLoading: isLatestReportLoading(ctx) }),
      canUseProvider: () => true, getIdentityKey: () => 'synthetic-verified-owner', getActiveTabId: () => 'tab-reports', ...extraPorts }, { signal: controller.signal });
    bindReports(ctx, { ...ctx.deps, onReportSnapshot: () => keeperSnapshotChanged(ctx), onReportInvalidated: options => invalidateKeeperReview(ctx, options),
      onLatestReportLoadingChanged: () => syncKeeperPreparationControls(ctx), isReviewBusy: () => Boolean(ctx.state.keeperReview.busy) }, { signal: controller.signal });
    return api;
  }
  const available = () => ({ configured: true, enabled: true, validated: true, model: 'gemini-example', model_name: 'Gemini example', daily_limit: 20,
    usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 },
    limits: { input_tokens: 16000, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 } });

  it.each(['saved', 'absent', 'failure'])('reloads retained Reports after preparation failure without clearing the draft or generating (%s)', async outcome => {
    const api = wireKeeper(async () => available(), { reloadSavedReport: async ({ scopeId, signal }) => {
      expect(scopeId).toBe('orchard');
      return loadLatestReport(ctx, { signal, manualReload: true });
    } });
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot());
    await loadLatestReport(ctx); await enterKeeperReview(ctx);
    api.prepare.mockRejectedValue({ code: 'SNAPSHOT_MISMATCH', status: 409, preparation: { reason: 'saved_report_changed' } });
    change('keeper-preset', 'custom');
    element('keeper-question').value = 'Which evidence should I check?';
    element('keeper-include-notes').checked = true;
    element('keeper-prepare-form').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(element('keeper-error').hidden).toBe(false));
    const statusReads = api.status.mock.calls.length;
    expect(element('btn-download-report').disabled).toBe(false);
    const original = ctx.state.reportsView.snapshot;
    if (outcome === 'absent') ctx.deps.requestLatestReport.mockResolvedValue({ ...snapshot(), status: 'absent', saved_at: null, report: null });
    else if (outcome === 'failure') ctx.deps.requestLatestReport.mockRejectedValue(new Error('PRIVATE_SENTINEL'));
    else ctx.deps.requestLatestReport.mockResolvedValue({ ...snapshot(), saved_at: '2026-07-10T13:00:01Z' });
    const count = ctx.deps.requestLatestReport.mock.calls.length;
    const recovery = document.querySelector('[data-keeper-reload-report]'); recovery.focus(); recovery.click();
    await vi.waitFor(() => expect(ctx.state.keeperReview.preparationReload).toBeNull());
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(count + 1);
    expect(api.status).toHaveBeenCalledTimes(statusReads);
    expect(api.prepare).toHaveBeenCalledOnce();
    expect(api.turn).not.toHaveBeenCalled();
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
    expect(element('keeper-question').value).toBe('Which evidence should I check?');
    expect(element('keeper-preset').value).toBe('custom');
    expect(element('keeper-include-notes').checked).toBe(true);
    if (outcome === 'failure') {
      expect(ctx.state.reportsView.snapshot).toBe(original);
      expect(element('btn-download-report').disabled).toBe(false);
      expect(element('keeper-error').textContent).toContain('Could not reload saved report.');
      expect(document.activeElement).toBe(document.querySelector('[data-keeper-reload-report]'));
    } else {
      expect(element('keeper-working').hidden).toBe(false);
      expect(element('keeper-working').closest('[hidden]')).toBeNull();
      expect(element('keeper-working').textContent).toContain('Saved report reloaded.');
      expect(element('keeper-prepare-form').hidden).toBe(outcome === 'absent');
      expect(document.activeElement).toBe(element(outcome === 'absent' ? 'keeper-review-heading' : 'keeper-prepare'));
    }
  });

  it('reenables Prepare and inline recovery after a failed main reload while keeping the exact old download', async () => {
    const api = wireKeeper(async () => available(), { reloadSavedReport: options => loadLatestReport(ctx, { ...options, manualReload: true }) });
    const original = snapshot();
    ctx.deps.requestLatestReport.mockResolvedValue(original);
    await loadLatestReport(ctx); await enterKeeperReview(ctx);
    api.prepare.mockRejectedValue({ code: 'SNAPSHOT_MISMATCH', status: 409, preparation: { reason: 'saved_report_changed' } });
    element('keeper-prepare-form').dispatchEvent(new Event('submit', { cancelable: true }));
    const recovery = await vi.waitFor(() => {
      const button = document.querySelector('[data-keeper-reload-report]');
      expect(button).not.toBeNull();
      return button;
    });

    const gate = deferred();
    ctx.deps.requestLatestReport.mockReturnValueOnce(gate.promise);
    element('btn-reload-report').click();
    expect(element('keeper-prepare').disabled).toBe(true);
    expect(recovery.disabled).toBe(true);
    gate.reject(new Error('Synthetic latest failure'));
    await vi.waitFor(() => expect(element('keeper-prepare').disabled).toBe(false));
    expect(ctx.state.reportsView.snapshot).toBe(original);
    expect(element('reports-snapshot-status').textContent).toContain('The snapshot already shown is still available to download.');
    expect(recovery.disabled).toBe(false);
    expect(element('btn-download-report').disabled).toBe(false);
    element('btn-download-report').click();
    const reader = new FileReader();
    const downloaded = new Promise(resolve => { reader.onload = () => resolve(reader.result); });
    reader.readAsText(URL.createObjectURL.mock.lastCall[0]);
    await expect(downloaded).resolves.toBe(original.report.markdown);
    expect(api.prepare).toHaveBeenCalledOnce();
    expect(api.turn).not.toHaveBeenCalled();
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

  it('does not carry a manual reload into a different scope, which has no snapshot until hydration', async () => {
    const api = wireKeeper(async () => available());
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot());
    await loadLatestReport(ctx); await enterKeeperReview(ctx);
    const old = deferred(), next = deferred();
    ctx.deps.requestLatestReport.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const oldLoading = loadLatestReport(ctx, { manualReload: true });
    expect(element('keeper-prepare').disabled).toBe(true);

    ctx.state.terrariumsRegistry.push({ id: 'grove', name: 'Example grove' });
    ctx.state.activeTerrarium = 'grove';
    enterReports(ctx);
    expect(await oldLoading).toBe(false);
    expect(ctx.deps.requestLatestReport.mock.calls.slice(-2).map(([request]) => request.scopeId)).toEqual(['orchard', 'grove']);
    expect(ctx.deps.requestLatestReport.mock.calls.at(-2)[0].signal.aborted).toBe(true);
    old.resolve(snapshot(report('orchard', { markdown: '# Late orchard evidence\n' })));
    await old.promise;
    expect(ctx.state.reportsView.snapshot).toBeNull();
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    expect(isLatestReportLoading(ctx)).toBe(false);
    expect(element('keeper-prepare-form').hidden).toBe(true);

    const replacement = snapshot(report('grove', { scope: { id: 'grove', name: 'Example grove', kind: 'enclosure' } }));
    next.resolve(replacement);
    await vi.waitFor(() => expect(element('keeper-prepare-form').hidden).toBe(false));
    expect(ctx.state.reportsView.snapshot).toBe(replacement);
    expect(element('keeper-pinned').textContent).toContain('Example grove');
    expect(element('keeper-prepare').disabled).toBe(false);
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.turn).not.toHaveBeenCalled();
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

  it.each([false, true])('binds the reload lock to the winning request (manual replacement: %s)', async manualReload => {
    const api = wireKeeper(async () => available());
    const original = snapshot();
    ctx.deps.requestLatestReport.mockResolvedValue(original);
    await loadLatestReport(ctx); await enterKeeperReview(ctx);
    const old = deferred(), next = deferred();
    const owner = new AbortController();
    ctx.deps.requestLatestReport.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const superseded = loadLatestReport(ctx, { manualReload: true });
    const oldSignal = ctx.deps.requestLatestReport.mock.lastCall[0].signal;
    expect(element('keeper-prepare').disabled).toBe(true);
    const current = loadLatestReport(ctx, { manualReload, signal: owner.signal });
    const nextSignal = ctx.deps.requestLatestReport.mock.lastCall[0].signal;
    expect(element('keeper-prepare').disabled).toBe(manualReload);

    expect(await superseded).toBe(false);
    expect(oldSignal.aborted).toBe(true);
    old.resolve(snapshot(report('orchard', { markdown: '# Superseded evidence\n' })));
    await old.promise;
    expect(nextSignal.aborted).toBe(false);
    expect(element('keeper-prepare').disabled).toBe(manualReload);
    expect(ctx.state.reportsView.snapshot).toBe(original);

    owner.abort();
    expect(await current).toBe(false);
    expect(nextSignal.aborted).toBe(true);
    expect(isLatestReportLoading(ctx)).toBe(false);
    expect(element('keeper-prepare').disabled).toBe(false);
    expect(element('btn-download-report').disabled).toBe(false);
    expect(ctx.state.reportsView.snapshot).toBe(original);
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.turn).not.toHaveBeenCalled();
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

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
