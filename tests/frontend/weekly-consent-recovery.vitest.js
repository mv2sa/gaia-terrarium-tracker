import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWeeklyPanelController } from '../../public/app/features/keeper-ai/weekly-panel.js';
import { deferred } from './helpers/reports-test-context.js';

const el = id => document.getElementById(`reports-weekly-ai-${id}`);
const scope = { scopeId: 'room', scopeName: 'East room', workspace: 'local' };
const response = (notes, overrides = {}) => ({
  scope: { id: scope.scopeId, kind: 'reference' },
  active_provider: 'google', provider_ready: true, provider_config_epoch: 2,
  policy: { enabled: true, include_notes: notes, consented_provider: 'google', consent_revision: notes ? 4 : 3 },
  ...overrides
});
let api, panel, controller, confirm;
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  api = {
    weeklyScope: vi.fn().mockResolvedValue(response(false, { running: true })),
    updateWeeklyScope: vi.fn().mockResolvedValue(response(true)),
    weeklyEnrichment: vi.fn(), weeklyEnrichmentEvidence: vi.fn(), retryWeeklyEnrichment: vi.fn()
  };
  confirm = vi.fn().mockResolvedValue(true);
  const ctx = { deps: { document }, state: { terrariumsRegistry: [{ id: 'room', role: 'reference' }],
    experimentalFeatures: { features: { keeper_ai: true } } } };
  panel = createWeeklyPanelController(ctx, {
    api, isDemo: () => false, isOwner: () => true, canUseProvider: () => true, getIdentityKey: () => 'owner',
    getActiveTabId: () => 'tab-reports', showConfirmDialog: confirm
  });
  controller = new AbortController();
  panel.bind({ signal: controller.signal });
});
afterEach(() => {
  controller.abort();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it.each([null, { id: 'room', kind: 'enclosure' }, { id: 'wrong', kind: 'reference' }])('rejects an unverified initial scope %j', async issued => {
  api.weeklyScope.mockResolvedValueOnce(response(true, { scope: issued }));
  await panel.loadScope(scope);
  expect(el('controls').hidden).toBe(true); expect(el('error').textContent).toContain('unknown');
  expect(api.updateWeeklyScope).not.toHaveBeenCalled();
});

it.each(['resource', 'deployment'])('a mismatched Azure %s cannot confirm a grant via a save or later read', async field => {
  const connection = { resource: 'east', deployment: 'model' };
  const azure = (notes, target) => response(notes, { active_provider: 'azure_foundry', active_connection: target,
    policy: { ...response(notes).policy, consented_provider: 'azure_foundry', consented_connection: target } });
  const other = azure(true, { ...connection, [field]: 'different' });
  api.weeklyScope.mockResolvedValueOnce(azure(false, connection)).mockResolvedValueOnce(other).mockResolvedValueOnce(azure(true, connection));
  api.updateWeeklyScope.mockResolvedValueOnce(other);
  await panel.loadScope(scope); el('notes').click(); await vi.advanceTimersByTimeAsync(0);
  expect(api.updateWeeklyScope.mock.calls[0][0].body.expected_connection).toEqual(connection);
  expect(el('controls').hidden).toBe(true);
  panel.reset(); await panel.loadScope(scope); expect(el('controls').hidden).toBe(true);
  await panel.loadScope(scope); expect(el('notes').checked).toBe(true); expect(el('controls').hidden).toBe(false);
  expect(api.updateWeeklyScope).toHaveBeenCalledOnce();
});

it('an unchanged read after timeout cannot settle an in-flight grant; an explicit check fences only that revision', async () => {
  await panel.loadScope(scope);
  api.updateWeeklyScope.mockRejectedValueOnce({ code: 'TIMEOUT' });
  el('notes').click(); await vi.advanceTimersByTimeAsync(0);
  panel.reset(); await panel.loadScope(scope);
  expect(el('controls').hidden).toBe(true); expect(el('error').textContent).toContain('unknown');
  expect(el('error').textContent).toMatch(/opt-outs.*other tabs/i);
  expect(api.updateWeeklyScope).toHaveBeenCalledOnce();
  api.updateWeeklyScope.mockResolvedValueOnce(response(false, { settled_consent_revision: 3, enrichment_triggered: false,
    policy: { ...response(false).policy, consent_revision: 4 } }));
  el('resolve').click(); await vi.advanceTimersByTimeAsync(0);
  expect(api.updateWeeklyScope.mock.calls[1][0].body).toEqual({ settle_consent_revision: 3, expected_scope_kind: 'reference' });
  expect(el('controls').hidden).toBe(false); expect(el('notes').checked).toBe(false);
});

it('keeps refusal guidance and permits a fresh unchanged read after definitive rejection', async () => {
  await panel.loadScope(scope);
  api.updateWeeklyScope.mockRejectedValueOnce({ code: 'NOTES_CONSENT_REQUIRED', status: 400 });
  el('notes').click(); await vi.advanceTimersByTimeAsync(0);
  expect(el('error').textContent).toMatch(/confirm the keeper notes consent prompt/i);
  expect(el('controls').hidden).toBe(true);
  await panel.loadScope(scope); expect(el('controls').hidden).toBe(false);
});

it.each(['wrong revision', 'unexpected sweep', 'recipient change'])('a settlement cannot publish an unverified choice: %s', async issue => {
  await panel.loadScope(scope);
  api.updateWeeklyScope.mockRejectedValueOnce({ code: 'TIMEOUT' });
  el('notes').click(); await vi.advanceTimersByTimeAsync(0);
  const settled = response(true, { settled_consent_revision: issue === 'wrong revision' ? 2 : 3,
    enrichment_triggered: issue === 'unexpected sweep', provider_config_epoch: issue === 'recipient change' ? 3 : 2 });
  api.updateWeeklyScope.mockResolvedValueOnce(settled);
  el('resolve').click(); el('resolve').click(); await vi.advanceTimersByTimeAsync(0);
  expect(api.updateWeeklyScope).toHaveBeenCalledTimes(2);
  expect(el('controls').hidden).toBe(true); expect(el('error').textContent).toContain('unknown');
  expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
});

it.each(['invalid revision', 'missing connection', 'unverified connection'])('rejects incomplete consent evidence: %s', async issue => {
  const active = { resource: 'east', deployment: 'model' };
  api.weeklyScope.mockResolvedValueOnce(response(true, { active_provider: 'azure_foundry',
    active_connection: issue === 'missing connection' ? null : active,
    policy: { ...response(true).policy, consented_provider: 'azure_foundry', consent_revision: issue === 'invalid revision' ? -1 : 4,
      consented_connection: issue === 'unverified connection' ? { ...active, resource: 'west' } : active } }));
  await panel.loadScope(scope);
  expect(el('controls').hidden).toBe(true); expect(el('error').textContent).toContain('unknown');
  expect(api.updateWeeklyScope).not.toHaveBeenCalled();
});

it('never retries a completed synthesis when the latest deterministic week failed', async () => {
  api.weeklyScope.mockResolvedValue(response(false, { badge: 'needs_review', deterministic_failed_week: '2026-07-18',
    job: { status: 'completed', revision_id: 'weekly-reference-2026-07-11-1783746000000', saturday: '2026-07-11' } }));
  await panel.loadScope(scope); expect(el('retry').hidden).toBe(true);
  el('retry').click(); await vi.advanceTimersByTimeAsync(0);
  expect(confirm).not.toHaveBeenCalled(); expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
});

it('discards a pre-save poll even when it ignores abort and settles after notes are enabled', async () => {
  await panel.loadScope(scope);
  const poll = deferred();
  api.weeklyScope.mockReturnValueOnce(poll.promise);
  await vi.advanceTimersByTimeAsync(3000);
  expect(api.weeklyScope).toHaveBeenCalledTimes(2);
  el('notes').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(el('notes').checked).toBe(true);
  poll.resolve(response(false));
  await vi.advanceTimersByTimeAsync(3000);
  expect(el('notes').checked).toBe(true);
  expect(api.updateWeeklyScope).toHaveBeenCalledTimes(1);
  await panel.loadScope(scope);
  expect(el('controls').hidden).toBe(true);
  expect(el('error').textContent).toContain('unknown');
});

it.each(['lost', 'unreadable', 'wrong scope', 'wrong choice', 'stale revision'])('keeps weekly consent unknown after a %s reply until a confirmed read', async problem => {
  await panel.loadScope(scope);
  if (problem === 'lost') api.updateWeeklyScope.mockRejectedValueOnce(new Error('synthetic network loss'));
  if (problem === 'unreadable') api.updateWeeklyScope.mockResolvedValueOnce({});
  if (problem === 'wrong scope') api.updateWeeklyScope.mockResolvedValueOnce(response(true, { scope: { id: 'other' } }));
  if (problem === 'wrong choice') api.updateWeeklyScope.mockResolvedValueOnce(response(false));
  if (problem === 'stale revision') api.updateWeeklyScope.mockResolvedValueOnce(response(true, {
    policy: { ...response(true).policy, consent_revision: 3 }
  }));
  el('notes').click();
  await vi.advanceTimersByTimeAsync(10000);
  expect(el('controls').hidden).toBe(true);
  expect(el('error').textContent).toContain('unknown');
  expect(el('retry').hidden).toBe(true);
  api.weeklyScope.mockResolvedValueOnce(response(false, { policy: { state: 'unavailable', enabled: false, include_notes: false } }));
  await panel.loadScope(scope);
  expect(el('controls').hidden).toBe(true);
  api.weeklyScope.mockResolvedValueOnce(response(false, { scope: null }));
  await panel.loadScope(scope);
  expect(el('controls').hidden).toBe(true);
  api.weeklyScope.mockResolvedValueOnce(response(true));
  await panel.loadScope(scope);
  expect(el('controls').hidden).toBe(false);
  expect(el('notes').checked).toBe(true);
  expect(api.updateWeeklyScope).toHaveBeenCalledTimes(1);
  expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
});

it('rebinds without notes and requires a separate Owner confirmation against the new revision', async () => {
  const paused = { status: 'paused_reconfirm' };
  api.weeklyScope.mockResolvedValueOnce(response(true, { job: paused, policy: {
    ...response(true).policy, binding_valid: false, needs_reconfirm: true, notes_needs_reconfirm: true,
    effective_enabled: false, effective_include_notes: false
  } }));
  api.updateWeeklyScope.mockResolvedValueOnce(response(false, { job: paused, policy: {
    ...response(false).policy, consent_revision: 6, binding_valid: true, needs_reconfirm: false,
    effective_enabled: true, effective_include_notes: false
  } })).mockResolvedValueOnce(response(true, { policy: { ...response(true).policy, consent_revision: 7 } }));
  await panel.loadScope(scope);
  expect(el('notes').checked).toBe(false);
  expect(el('notes').disabled).toBe(true);
  expect(el('status').textContent).toContain('separately approve any notes');
  el('reconfirm').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.updateWeeklyScope.mock.calls[0][0].body).toMatchObject({
    enabled: true, confirm_enrichment: true, include_notes: false, expected_consent_revision: 4
  });
  expect(el('enabled').checked).toBe(true);
  expect(el('notes').checked).toBe(false);
  expect(el('notes').disabled).toBe(false);
  confirm.mockResolvedValueOnce(false);
  el('notes').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.updateWeeklyScope).toHaveBeenCalledTimes(1);
  expect(el('notes').checked).toBe(false);
  el('notes').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.updateWeeklyScope.mock.calls[1][0].body).toMatchObject({
    include_notes: true, confirm_notes: true, expected_consent_revision: 6
  });
  expect(el('notes').checked).toBe(true);
});

it.each(['notes', 'enabled'])('explains how to reapply a %s opt-out refused after another tab closed the revision', async field => {
  api.weeklyScope.mockResolvedValueOnce(response(true));
  await panel.loadScope(scope);
  api.updateWeeklyScope.mockRejectedValueOnce({ status: 409, code: 'CONSENT_STALE' });
  el(field).click(); await vi.advanceTimersByTimeAsync(0);
  expect(el('error').textContent).toMatch(/opt-out.*not saved.*refresh.*again/i);
  expect(el('resolve').hidden).toBe(true); expect(el('controls').hidden).toBe(true);
});

it.each(['failed_manual_retry', 'save_uncertain'])('a %s job cannot be retried without current archive eligibility', async status => {
  const job = { status, revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  api.weeklyScope.mockResolvedValueOnce(response(false, { job }))
    .mockResolvedValueOnce(response(false, { job, can_retry: false }))
    .mockResolvedValueOnce(response(false, { job, can_retry: true }))
    .mockResolvedValueOnce(response(false, { job, can_retry: false }));
  await panel.loadScope(scope); expect(el('retry').hidden).toBe(true);
  await panel.loadScope(scope); expect(el('retry').hidden).toBe(true);
  el('retry').click(); expect(confirm).not.toHaveBeenCalled();
  await panel.loadScope(scope); expect(el('retry').hidden).toBe(false);
  el('retry').click(); await vi.advanceTimersByTimeAsync(0);
  expect(el('retry').hidden).toBe(true); expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
  expect(el('controls').hidden).toBe(false); expect(el('status').textContent).toContain('Nothing was sent');
});

it('requires a new selection if a different retry becomes available while confirming', async () => {
  const job = { status: 'failed_manual_retry', revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  api.weeklyScope.mockResolvedValueOnce(response(false, { job, can_retry: true }))
    .mockResolvedValueOnce(response(false, { job: { ...job, revision_id: 'weekly-reference-2026-07-11-1783746000001' }, can_retry: true }));
  await panel.loadScope(scope); el('retry').click(); await vi.advanceTimersByTimeAsync(0);
  expect(el('retry').hidden).toBe(true); expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
});

it('does not report a refused send when only the read after retry fails', async () => {
  const job = { status: 'save_uncertain', revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  const state = response(false, { job, can_retry: true });
  api.weeklyScope.mockResolvedValueOnce(state).mockResolvedValueOnce(state)
    .mockRejectedValueOnce({ code: 'REPORT_WEEKLY_ABSENT', status: 404 });
  api.retryWeeklyEnrichment.mockResolvedValueOnce({ status: 'completed' });
  await panel.loadScope(scope); el('retry').click(); await vi.advanceTimersByTimeAsync(0);
  expect(el('error').textContent).toContain('Retry outcome unconfirmed');
  expect(el('error').textContent).not.toContain('Nothing was sent');
  expect(api.retryWeeklyEnrichment).toHaveBeenCalledOnce();
});

it('shows an explicit absent-report refusal when removal races the last check', async () => {
  const job = { status: 'failed_manual_retry', revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  api.weeklyScope.mockResolvedValue(response(false, { job, can_retry: true }));
  api.retryWeeklyEnrichment.mockRejectedValueOnce({ code: 'REPORT_WEEKLY_ABSENT', status: 404 });
  await panel.loadScope(scope); el('retry').click(); await vi.advanceTimersByTimeAsync(0);
  expect(el('retry').hidden).toBe(true); expect(el('controls').hidden).toBe(false);
  expect(el('status').textContent).toMatch(/no longer available.*nothing was sent/i);
  expect(api.retryWeeklyEnrichment).toHaveBeenCalledOnce();
});

it('checks the recipient again on manual retry even when no running job is being polled', async () => {
  const job = { status: 'failed_manual_retry', revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  api.weeklyScope.mockResolvedValueOnce(response(false, { job, can_retry: true }))
    .mockResolvedValueOnce(response(false, { active_provider: 'openai', job, can_retry: true }));
  await panel.loadScope(scope);
  el('retry').click();
  await vi.advanceTimersByTimeAsync(10000);
  expect(el('error').textContent).toContain('Nothing was sent');
  expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
});

it('does not authorize a retry with an obsolete dialog after a provider change', async () => {
  const job = { status: 'failed_manual_retry', revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  api.weeklyScope.mockResolvedValueOnce(response(false, { running: true, job, can_retry: true }))
    .mockResolvedValueOnce(response(false, { running: false, job, can_retry: true }))
    .mockResolvedValueOnce(response(false, { active_provider: 'openai', job, can_retry: true }));
  await panel.loadScope(scope);
  expect(el('retry').hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(3000);
  expect(el('retry').hidden).toBe(false);
  const dialog = deferred();
  confirm.mockReturnValueOnce(dialog.promise);
  el('retry').click();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm.mock.calls[0][0].message).toContain('2026-07-11');
  await panel.loadScope(scope);
  dialog.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
  expect(el('retry').hidden).toBe(true);
  expect(el('reconfirm').hidden).toBe(false);
});
