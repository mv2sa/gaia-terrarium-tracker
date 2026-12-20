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
  const ctx = { deps: { document }, state: { experimentalFeatures: { features: { keeper_ai: true } } } };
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

it('checks the recipient again on manual retry even when no running job is being polled', async () => {
  const job = { status: 'failed_manual_retry', revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  api.weeklyScope.mockResolvedValueOnce(response(false, { job }))
    .mockResolvedValueOnce(response(false, { active_provider: 'openai', job }));
  await panel.loadScope(scope);
  el('retry').click();
  await vi.advanceTimersByTimeAsync(10000);
  expect(el('error').textContent).toContain('Nothing was sent');
  expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
});

it('does not authorize a retry with an obsolete dialog after a provider change', async () => {
  const job = { status: 'failed_manual_retry', revision_id: 'weekly-reference-2026-07-11-1783746000000' };
  api.weeklyScope.mockResolvedValueOnce(response(false, { running: true, job }))
    .mockResolvedValueOnce(response(false, { active_provider: 'openai', job }));
  await panel.loadScope(scope);
  const dialog = deferred();
  confirm.mockReturnValueOnce(dialog.promise);
  el('retry').click();
  expect(confirm).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3000);
  dialog.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(api.retryWeeklyEnrichment).not.toHaveBeenCalled();
  expect(el('retry').hidden).toBe(true);
  expect(el('reconfirm').hidden).toBe(false);
});
