import { afterEach, it, expect, vi } from 'vitest';
import { preview, sensorPreview, outcome, applyId } from '../helpers/retention-ui.js';
import { createRetentionController } from '../../public/app/features/backup-restore/retention-view.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import { showConfirmDialog } from '../../public/components.js';
import { appState } from '../../public/app/app-state.js';
import { flush } from './backup-owner-test-fixtures.js';

const el = selector => document.querySelector(selector);
const owner = { enabled: true, authenticated: true, userId: 'owner', role: 'owner' };
const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
let abort;
afterEach(() => {
  abort?.abort();
  document.body.replaceChildren();
  appState.auth = null;
});

function mount(overrides = {}) {
  abort = new AbortController();
  document.body.innerHTML = '<div id="tab-settings" class="active"><div id="data-protection-section"><section hidden><div data-retention-mount></div></section></div></div>';
  const state = { auth: owner, activeSettingsSubPage: 'data-support', backupAvailabilityKnown: true,
    restoredReadOnly: false, terrariumsRegistry: [{ id: 'ref', role: 'reference', name: 'Room' }], ...overrides };
  appState.auth = state.auth;
  state.experimentalFeatures = { identity: experimentalIdentityKey({ state }), authorityVerified: true, features: { blue_whale: true } };
  const ports = {
    document, window, root: el('section'), currentRole: () => state.auth.role, refreshHealth: vi.fn(), conflictingWork: vi.fn(() => false),
    showConfirmDialog: vi.fn(async () => true),
    fetch: vi.fn(async (url, options) => {
      if (url === '/api/auth/status') return response({ ...owner, user: { id: 'owner', role: 'owner' } });
      const body = JSON.parse(options.body);
      if (url.endsWith('sensor-preview')) return response(sensorPreview(body));
      if (url.endsWith('/preview')) return response(preview(body));
      if (url.endsWith('/reconcile')) return response({ ok: true, reconciled: [], reconciled_count: 0, remaining_in_progress: 0 });
      return response(outcome(body));
    })
  };
  const controller = createRetentionController({ state }, ports);
  controller.bind({ signal: abort.signal });
  return { state, controller, ...ports };
}

function edit(input, value) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function submit(sensor = false) {
  const card = el(sensor ? '#retention-sensor' : '#retention-backup');
  card.querySelector('[name=scope]').click();
  edit(card.querySelector('select'), sensor ? 'keep_days' : 'keep_last');
  edit(card.querySelector('[name=value]'), '1');
  card.querySelector('[type=submit]').click();
}

it.each(['navigate', 'registry', 'silent-registry'])('tracks dispatched writes through %s without exposing stale results', async mode => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  const pending = Promise.withResolvers();
  h.fetch.mockResolvedValueOnce(response({ ...owner, user: { id: 'owner', role: 'owner' } }))
    .mockImplementationOnce(() => pending.promise);
  el('.danger').click();
  await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(3));
  const options = h.fetch.mock.calls[2][1];
  if (mode === 'navigate') h.state.activeSettingsSubPage = 'elsewhere';
  else h.state.terrariumsRegistry = [{ id: 'new' }];
  if (mode !== 'silent-registry') h.controller.sync();
  expect(options.signal.aborted).toBe(false);
  expect(h.controller.active()).toBe(true);
  expect(h.state.retentionWriteBusy).toBe(true);
  pending.resolve(response(outcome(JSON.parse(options.body))));
  await vi.waitFor(() => expect(h.controller.active()).toBe(false));
  expect(h.state.retentionWriteBusy).toBe(false);
  h.state.activeSettingsSubPage = 'data-support';
  h.controller.sync();
  expect(h.root.textContent).toContain('Outcome unknown');
  expect(h.root.textContent).not.toContain(applyId);
});

it('keeps scope errors outside the label and preserves a valid review on late contention', async () => {
  const h = mount();
  el('[type=submit]').click();
  const box = el('[name=scope]');
  const error = document.getElementById(box.getAttribute('aria-describedby'));
  expect(error.parentElement).toBe(box.closest('fieldset'));
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  h.conflictingWork.mockReturnValueOnce(false).mockReturnValueOnce(true);
  el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('Finish current backup'));
  expect(el('.danger').disabled).toBe(false);
  expect(h.fetch).toHaveBeenCalledTimes(2);
});

it('refuses an unchanged-looking review if the policy changed silently during confirmation', async () => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  h.showConfirmDialog.mockImplementationOnce(async () => {
    el('#retention-backup-value').value = '2';
    return true;
  });
  el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('out of date'));
  expect(el('code')).toBeNull();
  expect(el('.danger').disabled).toBe(true);
  expect(h.fetch).toHaveBeenCalledTimes(2);
});

it('keeps partial deletion evidence when a write returns a storage error', async () => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  h.fetch.mockResolvedValueOnce(response({ ...owner, user: { id: 'owner', role: 'owner' } }))
    .mockImplementationOnce(async (_, options) => {
      const partial = outcome(JSON.parse(options.body));
      partial.status = 'partial_failure';
      Object.assign(partial.totals, { deleted_points: 1, failed_points: 1, reclaimed_bytes: 8192 });
      const point = partial.scopes[0].deleted_points.pop();
      partial.scopes[0].failed_points.push({ ...point, archive_unlinked: true, error_code: 'BACKUP_RETENTION_DISK_FULL' });
      return response({ code: 'BACKUP_RETENTION_DISK_FULL', partial_apply: partial, error: '/private' }, 507);
    });
  el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('Partial changes reported'));
  expect(h.root.textContent).toContain('Failed: spring · BACKUP_RETENTION_DISK_FULL · archive removed');
  expect(h.root.textContent).toContain('Deleted: summer');
  expect(h.root.textContent).not.toContain('/private');
  expect(h.state.retentionWriteBusy).toBe(false);
});

const uncertainWrites = ['apply', 'reconcile', 'server error', 'malformed response', 'invalid partial'];
it.each(uncertainWrites)('preserves uncertain write guidance through a verified focus refresh: %s', async mode => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  h.fetch.mockResolvedValueOnce(response({ ...owner, user: { id: 'owner', role: 'owner' } }))
    .mockImplementationOnce(async () => {
      if (mode === 'server error') return response({ code: 'BACKUP_RETENTION_DISK_FULL', error: '/private' }, 507);
      if (mode === 'invalid partial') return response({ partial_apply: { error: '/private' } }, 503);
      if (mode === 'malformed response') return response(null);
      throw new Error('/private');
    });
  if (mode === 'reconcile') {
    el('[name=allInterrupted]').click();
    el('#retention-backup details:last-of-type button').click();
  } else el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('Outcome unknown'));
  expect(h.root.textContent).not.toContain('/private');
  expect(h.state.retentionWriteBusy).toBe(false);
  expect(h.controller.active()).toBe(false);
  const grant = h.state.experimentalFeatures;
  grant.request = {};
  grant.authorityVerified = false;
  h.controller.sync();
  expect(h.root.textContent).not.toContain('Outcome unknown');
  grant.request = null;
  grant.authorityVerified = true;
  h.controller.sync();
  expect(el('.retention-audit').textContent).toContain('Outcome unknown. Check the audit and reconcile interrupted work');
  expect(h.root.textContent.includes('Insufficient disk space')).toBe(mode === 'server error');
  expect(el('.danger').disabled).toBe(true);
  expect(h.fetch).toHaveBeenCalledTimes(3);
  expect(h.fetch.mock.calls[2][0]).toBe(`/api/backup/retention/${mode === 'reconcile' ? 'reconcile' : 'apply'}`);
});

it.each(['same', 'disabled', 'owner', 'registry', 'epoch'])('revalidates a settled audit on focus: %s', async mode => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain(applyId));
  expect(h.controller.active()).toBe(false);
  const panel = el('#data-protection-section');
  const grant = h.state.experimentalFeatures;
  grant.request = {};
  grant.authorityVerified = false;
  grant.features = {};
  panel.hidden = true;
  h.controller.sync();
  expect(h.root.textContent).not.toContain(applyId);
  grant.authorityVerified = true;
  h.controller.sync();
  expect(h.root.hidden).toBe(true);
  if (mode === 'owner') h.state.auth = { ...owner, userId: 'replacement' };
  if (mode === 'registry') h.state.terrariumsRegistry = [...h.state.terrariumsRegistry];
  if (mode === 'epoch') h.state.evidenceEpoch = 1;
  grant.identity = experimentalIdentityKey({ state: h.state });
  grant.request = null;
  grant.features = { blue_whale: mode !== 'disabled' };
  panel.hidden = mode === 'disabled';
  h.controller.sync();
  panel.hidden = false;
  grant.features.blue_whale = true;
  h.controller.sync();
  expect(h.root.hidden).toBe(false);
  expect(h.root.textContent.includes(applyId)).toBe(mode === 'same');
  expect(h.root.textContent.includes('Deleted: spring')).toBe(mode === 'same');
  expect(el('.danger').disabled).toBe(true);
  expect(h.fetch).toHaveBeenCalledTimes(3);
});

it('preserves an in-flight write across a focus probe without exposing an unverified result', async () => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  const pending = Promise.withResolvers();
  h.fetch.mockResolvedValueOnce(response({ ...owner, user: { id: 'owner', role: 'owner' } }))
    .mockImplementationOnce(() => pending.promise);
  el('.danger').click();
  await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(3));
  const grant = h.state.experimentalFeatures;
  grant.request = { feature: undefined };
  grant.authorityVerified = false;
  h.controller.sync();
  const reply = response(outcome(JSON.parse(h.fetch.mock.calls[2][1].body)));
  const parsed = vi.spyOn(reply, 'json');
  pending.resolve(reply);
  await vi.waitFor(() => expect(parsed).toHaveBeenCalledOnce());
  await flush();
  expect(h.root.hidden).toBe(true);
  expect(h.controller.active()).toBe(true);
  expect(h.root.textContent).not.toContain('2 deleted');
  grant.request = null;
  grant.authorityVerified = true;
  h.controller.sync();
  await vi.waitFor(() => expect(h.root.textContent).toContain('2 deleted'));
  expect(h.controller.active()).toBe(false);
});

it('settles a replaced dialog without carrying a previous acknowledgement forward', async () => {
  const first = new AbortController();
  const opts = { acknowledge: { label: 'Confirm removal' } };
  const previous = showConfirmDialog({ ...opts, signal: first.signal });
  const stale = el('#system-dialog-acknowledge-input');
  const next = showConfirmDialog(opts);
  expect(await previous).toBe(false);
  first.abort();
  stale.checked = true;
  stale.dispatchEvent(new Event('change'));
  expect(el('#system-dialog-confirm').disabled).toBe(true);
  el('#system-dialog-modal').click();
  expect(await next).toBe(false);
});

it.each([{ restoredReadOnly: true }, { restoredReadOnly: 'unknown' }, { demoModeActive: true },
  { backupAvailabilityKnown: false }, { auth: { ...owner, role: 'keeper' } }, { auth: { ...owner, enabled: false } }])
('fails closed before rendering %j', overrides => {
  const h = mount(overrides);
  expect(h.root.hidden).toBe(true);
  expect(h.fetch).not.toHaveBeenCalled();
});

it('drops stale responses and invalidates confirmation on edits, including edit/revert', async () => {
  const h = mount();
  const deferred = Promise.withResolvers();
  h.fetch.mockImplementationOnce(() => deferred.promise);
  submit();
  const field = el('#retention-backup-value');
  edit(field, '2');
  expect(h.fetch.mock.calls[0][1].signal.aborted).toBe(true);
  const reply = response(preview(JSON.parse(h.fetch.mock.calls[0][1].body)));
  const parsed = vi.spyOn(reply, 'json');
  deferred.resolve(reply);
  await vi.waitFor(() => expect(parsed).toHaveBeenCalledOnce());
  await flush();
  expect(el('code')).toBeNull();
  edit(field, '1');
  el('[type=submit]').click();
  await vi.waitFor(() => expect(el('.danger').disabled).toBe(false));
  el('.danger').click();
  edit(field, '2');
  edit(field, '1');
  await Promise.resolve();
  expect(h.fetch).toHaveBeenCalledTimes(2);
  expect(el('.danger').disabled).toBe(true);
});

it('closes a shared dialog and removes evidence when the experimental grant disappears', async () => {
  const h = mount();
  h.showConfirmDialog.mockImplementation(showConfirmDialog);
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  el('.danger').click();
  expect(h.controller.active()).toBe(true);
  h.state.experimentalFeatures.features.blue_whale = false;
  h.controller.sync();
  expect(el('#system-dialog-modal').hidden).toBe(true);
  expect(el('#system-dialog-message').textContent).toBe('');
  expect(h.root.textContent).toBe('');
  expect(h.fetch).toHaveBeenCalledTimes(1);
});

it('validates the live actor and refuses a different Owner before dispatch', async () => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  h.fetch.mockResolvedValueOnce(response({ ...owner, user: { id: 'other', role: 'owner' } }));
  el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('Owner access'));
  expect(h.fetch).toHaveBeenCalledTimes(2);
});

it('reports only a minimal audit reference when authorization is revoked mid-apply', async () => {
  const h = mount();
  submit();
  await vi.waitFor(() => expect(el('code')).toBeTruthy());
  h.fetch.mockResolvedValueOnce(response({ ...owner, user: { id: 'owner', role: 'owner' } }))
    .mockResolvedValueOnce(response({ code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', audit_reference: { apply_id: applyId, status: 'partial_failure', audit_persisted: true },
      partial_apply: { scopes: ['/private'] }, error: '/private' }, 403));
  el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain(applyId));
  expect(h.root.textContent).not.toMatch(/private|spring|autumn/);
  expect(el('button')).toBeNull();
  h.state.activeSettingsSubPage = 'elsewhere';
  h.controller.sync();
  expect(h.root.textContent).toBe('');
  h.state.activeSettingsSubPage = 'data-support';
  h.controller.sync();
  expect(h.root.textContent).toContain(applyId);
  h.state.auth = { ...owner, userId: 'another' };
  h.state.experimentalFeatures.identity = experimentalIdentityKey({ state: h.state });
  h.controller.sync();
  expect(h.root.textContent).not.toContain(applyId);
});

it('renders blocked proofs independently and consumes both previews after one confirmed request', async () => {
  const h = mount();
  el('[type=submit]').click();
  expect(el('[aria-invalid=true]')).toBeTruthy();
  submit(true);
  await vi.waitFor(() => expect(h.root.textContent).toContain('Encrypted backups'));
  expect(el('#retention-sensor').textContent).toContain('fail closed unproven');
  expect(el('#retention-sensor .danger')).toBeNull();
  submit();
  await vi.waitFor(() => expect(el('.danger').disabled).toBe(false));
  el('.danger').click();
  el('.danger').click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('2 deleted'));
  expect(h.fetch).toHaveBeenCalledTimes(4);
  expect(el('code')).toBeNull();
  expect(h.refreshHealth).toHaveBeenCalledOnce();
  const button = el('#retention-backup details:last-of-type button');
  button.click();
  expect(el('[name=apply_id]').getAttribute('aria-invalid')).toBe('true');
  el('[name=allInterrupted]').click();
  button.click();
  await vi.waitFor(() => expect(h.root.textContent).toContain('0 interrupted'));
  expect(h.fetch.mock.calls.at(-1)[1].body).toBe('{}');
});
