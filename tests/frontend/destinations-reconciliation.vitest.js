import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import {
  mergeDestinationCatalogAttempts, rememberDestinationAttempt, trustedDestinationAttemptBinding,
  updateDestinationAttempt
} from '../../public/app/features/backup-restore/destinations-bindings.js';
import {
  destinationAttemptRequestBinding, validateDestinationAttempt
} from '../../public/app/features/backup-restore/destinations-view.js';
import {
  ATTEMPT_ID, BYTES, CONFIG_REVISION, DESTINATION_ID, IDEMPOTENCY_KEY, RISK, SHA, SOURCE_ID,
  attempt, catalog, cleanupDestinationsTest, createDestinationController, installDestinationCrypto,
  flushDestinationMicrotasks, jsonResponse, ownerState
} from './backup-destinations-test-fixtures.js';

const OTHER_ATTEMPT_ID = '20000000-0000-4000-8000-000000000010';
const OTHER_IDEMPOTENCY_KEY = '30000000-0000-4000-8000-000000000010';
const OTHER_SOURCE_ID = '10000000-0000-4000-8000-000000000010';
const OTHER_CONFIG_REVISION = 'c'.repeat(64);
const RECONCILIATION_ATTEMPT = () => attempt({
  status: 'completion-uncertain', reconciliationRequired: true, cancelAvailable: true
});

const bindingChanges = [
  ['idempotency key', value => { value.idempotency_key = OTHER_IDEMPOTENCY_KEY; }],
  ['source job', value => { value.source.job_id = OTHER_SOURCE_ID; }],
  ['source SHA-256', value => { value.source.sha256 = 'c'.repeat(64); }],
  ['source byte count', value => { value.source.bytes = BYTES + 1; }],
  ['destination ID', value => { value.destination.id = 'changed-shelf'; }],
  ['destination configuration revision', value => { value.destination.config_revision = OTHER_CONFIG_REVISION; }],
  ['risk acknowledgement', value => { value.risk.condition = 'same-filesystem'; }]
];

function changedAttempt(change) {
  const value = RECONCILIATION_ATTEMPT();
  change(value);
  return value;
}

function expectedRequest() {
  return {
    destination_id: DESTINATION_ID,
    config_revision: CONFIG_REVISION,
    source_job_id: SOURCE_ID,
    sha256: SHA,
    bytes: BYTES,
    idempotency_key: IDEMPOTENCY_KEY,
    risk_acknowledgement: { accepted: true, condition: RISK }
  };
}

function deliveryPosts(fetch) {
  return fetch.mock.calls.filter(([path, init]) => path === '/api/backup/deliveries' && init?.method === 'POST');
}

async function waitForRemoteAttempt(h, count = 1) {
  await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(count));
}

async function reconcileRemote(h) {
  const reconcile = document.querySelector('[data-destination-attempt-reconcile]');
  expect(reconcile).not.toBeNull();
  expect(reconcile.disabled).toBe(false);
  reconcile.click();
  await vi.waitFor(() => expect(deliveryPosts(h.fetch)).toHaveLength(1));
  expect(JSON.parse(deliveryPosts(h.fetch)[0][1].body)).toEqual(expectedRequest());
}

afterEach(() => {
  cleanupDestinationsTest();
  appState.auth = { role: null };
});

describe('same-attempt immutable bindings on refreshed Owner views', () => {
  it.each(bindingChanges)('rejects changed %s in a remote status refresh, then reconciles the original request', async (_label, change) => {
    installDestinationCrypto();
    const trusted = RECONCILIATION_ATTEMPT();
    let statusReply = changedAttempt(change);
    const h = createDestinationController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) {
        return jsonResponse(catalog({ state: 'reconciliation-required', attempts: [trusted] }));
      }
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}` && init.method !== 'POST') return jsonResponse(statusReply);
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(trusted);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);

    await h.controller.refreshAttempt(ATTEMPT_ID);
    expect(h.controller.model.remoteAttempts[0]).toMatchObject({
      attempt_id: ATTEMPT_ID, idempotency_key: IDEMPOTENCY_KEY, status: 'completion-uncertain',
      source: { job_id: SOURCE_ID, sha256: SHA, bytes: BYTES },
      destination: { id: DESTINATION_ID, config_revision: CONFIG_REVISION },
      risk: { condition: RISK }
    });
    expect(h.controller.model.notice).toContain('different source or destination bindings (immutable source, destination, configuration, risk acknowledgement, or request key)');
    expect(deliveryPosts(h.fetch)).toHaveLength(0);

    await reconcileRemote(h);
    expect(h.fetch.mock.calls.filter(([path]) => path === `/api/backup/deliveries/${ATTEMPT_ID}`)).toHaveLength(1);
    expect(window.crypto.randomUUID).not.toHaveBeenCalled();
  });

  it.each(bindingChanges)('rejects changed %s in a catalog refresh and preserves the original binding', async (_label, change) => {
    installDestinationCrypto();
    const trusted = RECONCILIATION_ATTEMPT();
    let catalogReply = catalog({ state: 'reconciliation-required', attempts: [trusted] });
    const h = createDestinationController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalogReply);
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(trusted);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);

    catalogReply = catalog({ state: 'reconciliation-required', attempts: [changedAttempt(change)] });
    await h.controller.loadCatalog();
    expect(h.controller.model.catalogFreshness).toBe('unavailable');
    expect(h.controller.model.remoteAttempts[0]).toMatchObject({
      attempt_id: ATTEMPT_ID, idempotency_key: IDEMPOTENCY_KEY, status: 'completion-uncertain',
      source: { job_id: SOURCE_ID, sha256: SHA, bytes: BYTES },
      destination: { id: DESTINATION_ID, config_revision: CONFIG_REVISION },
      risk: { condition: RISK }
    });
    expect(h.controller.model.notice).toContain('changed its original source, destination, configuration, risk acknowledgement, or request key');
    expect(document.querySelector('[data-destination-attempt-reconcile]').disabled).toBe(true);
    document.querySelector('[data-destination-attempt-reconcile]').click();
    expect(deliveryPosts(h.fetch)).toHaveLength(0);

    catalogReply = catalog({ state: 'reconciliation-required', attempts: [trusted] });
    await h.controller.loadCatalog();
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
    await reconcileRemote(h);
    expect(window.crypto.randomUUID).not.toHaveBeenCalled();
  });

  it.each(bindingChanges)('rejects changed %s for a current attempt without a local request binding', async (_label, change) => {
    installDestinationCrypto();
    const trusted = RECONCILIATION_ATTEMPT();
    const h = createDestinationController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) {
        return jsonResponse(catalog({ state: 'reconciliation-required', attempts: [trusted] }));
      }
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}` && init.method !== 'POST') {
        return jsonResponse(changedAttempt(change));
      }
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(trusted);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);

    h.controller.model.currentAttempt = h.controller.model.remoteAttempts[0];
    h.controller.model.remoteAttempts = [];
    h.controller.model.requestBinding = null;
    await h.controller.refreshAttempt(ATTEMPT_ID);
    expect(h.controller.model.currentAttempt.status).toBe('completion-uncertain');
    expect(h.controller.model.currentAttempt.idempotency_key).toBe(IDEMPOTENCY_KEY);
    expect(h.controller.model.requestBinding).toBeNull();
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(h.controller.model.notice).toContain('different source or destination bindings (immutable source, destination, configuration, risk acknowledgement, or request key)');
    expect(deliveryPosts(h.fetch)).toHaveLength(0);

    await h.controller.reconcile();
    await vi.waitFor(() => expect(deliveryPosts(h.fetch)).toHaveLength(1));
    expect(JSON.parse(deliveryPosts(h.fetch)[0][1].body)).toEqual(expectedRequest());
    expect(window.crypto.randomUUID).not.toHaveBeenCalled();
  });

  it('accepts stable progress and verified receipt updates with the original binding only', async () => {
    const trusted = RECONCILIATION_ATTEMPT();
    let statusReply = attempt({ status: 'verifying', copiedBytes: BYTES });
    const h = createDestinationController({ pollIntervalMs: 10_000, fetchImpl: async path => {
      if (String(path).startsWith('/api/backup/destinations')) {
        return jsonResponse(catalog({ state: 'reconciliation-required', attempts: [trusted] }));
      }
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}`) return jsonResponse(statusReply);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);

    await h.controller.refreshAttempt(ATTEMPT_ID);
    expect(h.controller.model.remoteAttempts[0]).toMatchObject({ status: 'verifying', copied_bytes: BYTES });

    h.controller.model.currentAttempt = h.controller.model.remoteAttempts[0];
    h.controller.model.remoteAttempts = [];
    h.controller.model.requestBinding = null;
    statusReply = attempt({ status: 'verified', cancelAvailable: false });
    await h.controller.refreshAttempt(ATTEMPT_ID);
    expect(h.controller.model.currentAttempt).toMatchObject({
      status: 'verified', idempotency_key: IDEMPOTENCY_KEY,
      receipt: { attempt_id: ATTEMPT_ID, sha256: SHA, bytes: BYTES }
    });
    expect(h.controller.model.requestBinding).toBeNull();
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Verified');
    expect(document.getElementById('backup-destination-attempt-receipt').textContent).toContain(SHA);
  });

  it('accepts a stable verified receipt update from the catalog without losing the pending source-cleanup action', async () => {
    const uncertain = RECONCILIATION_ATTEMPT();
    const verified = attempt({ status: 'verified', reconciliationRequired: true, cancelAvailable: false });
    let catalogReply = catalog({ state: 'reconciliation-required', attempts: [uncertain] });
    const h = createDestinationController({ fetchImpl: async path => String(path).startsWith('/api/backup/destinations')
      ? jsonResponse(catalogReply) : jsonResponse({}) });
    await waitForRemoteAttempt(h);
    catalogReply = catalog({ state: 'reconciliation-required', attempts: [verified] });
    await h.controller.loadCatalog();

    expect(h.controller.model.remoteAttempts[0]).toMatchObject({
      status: 'verified', reconciliation_required: true,
      receipt: { attempt_id: ATTEMPT_ID, sha256: SHA, bytes: BYTES }
    });
    expect(document.querySelector('[data-destination-attempt-reconcile]').textContent).toBe('Reconcile same attempt');
    expect(document.querySelector('[data-destination-attempt-cancel]')).toBeNull();
    expect(h.root.querySelector('#backup-destination-pending-attempts .backup-destination-attempt-inspection').textContent).toContain(SHA);
  });

  it('adopts an exact locally bound catalog record without confusing it with another pending attempt', () => {
    const original = validateDestinationAttempt(RECONCILIATION_ATTEMPT());
    const binding = destinationAttemptRequestBinding(original);
    const merged = mergeDestinationCatalogAttempts({ incoming: [original], knownAttempts: new Map(),
      currentAttempt: null, remoteAttempts: [], requestBinding: binding });

    expect(merged.currentAttempt).toBe(original);
    expect(merged.remoteAttempts).toEqual([]);
    expect(merged.knownAttempts.get(ATTEMPT_ID).binding).toEqual(binding);
  });

  it('keeps each remembered attempt binding bounded and refuses both known and explicit rebinding', () => {
    let known = new Map();
    let firstId = '';
    for (let index = 0; index < 130; index++) {
      const suffix = String(index + 1).padStart(12, '0');
      const value = validateDestinationAttempt(attempt({
        attemptId: `20000000-0000-4000-8000-${suffix}`, status: 'completion-uncertain',
        reconciliationRequired: true
      }));
      if (index === 0) firstId = value.attempt_id;
      known = rememberDestinationAttempt(known, value, destinationAttemptRequestBinding(value));
    }
    expect(known.size).toBe(129);
    expect(known.has(firstId)).toBe(false);

    const original = validateDestinationAttempt(RECONCILIATION_ATTEMPT());
    const binding = destinationAttemptRequestBinding(original);
    const pinned = new Map([[ATTEMPT_ID, { attempt: original, binding }]]);
    expect(() => rememberDestinationAttempt(pinned, validateDestinationAttempt(changedAttempt(bindingChanges[0][1]))))
      .toThrow(/changed immutable bindings for a known attempt/);
    expect(() => rememberDestinationAttempt(new Map(), original,
      { ...binding, idempotency_key: OTHER_IDEMPOTENCY_KEY })).toThrow(/different source or destination bindings/);
  });

  it('derives only the stored remote binding when a status update has no prebuilt binding entry', () => {
    const previous = validateDestinationAttempt(RECONCILIATION_ATTEMPT());
    const next = validateDestinationAttempt(attempt({ status: 'verifying', copiedBytes: BYTES }));
    const trusted = trustedDestinationAttemptBinding({ attemptId: ATTEMPT_ID, candidate: previous,
      knownAttempts: new Map(), currentAttempt: null, remoteAttempts: [previous] });
    const updated = updateDestinationAttempt({ attempt: next, attemptId: ATTEMPT_ID, binding: null,
      currentAttempt: null, remoteAttempts: [previous], knownAttempts: new Map(), requestBinding: null });

    expect(trusted.binding).toEqual(destinationAttemptRequestBinding(previous));
    expect(trustedDestinationAttemptBinding({ attemptId: ATTEMPT_ID, candidate: changedAttempt(bindingChanges[0][1]),
      knownAttempts: new Map(), currentAttempt: null, remoteAttempts: [previous] })).toBeNull();
    expect(updated.promote).toBe(false);
    expect(updated.remoteAttempts[0].status).toBe('verifying');
    expect(updated.knownAttempts.get(ATTEMPT_ID).binding).toEqual(trusted.binding);
    expect(() => updateDestinationAttempt({ attempt: next, attemptId: ATTEMPT_ID, binding: null,
      currentAttempt: null, remoteAttempts: [], knownAttempts: new Map(), requestBinding: null }))
      .toThrow(/No previously validated attempt exists/);
  });

  it.each([
    ['verified', attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true })],
    ['copying', attempt({ status: 'copying', copiedBytes: BYTES, reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true })]
  ])('keeps %s destination truth while reporting source-cleanup progress', async (status, initial) => {
    const updated = status === 'verified' ? initial : attempt({ status, copiedBytes: BYTES,
      reconciliationRequired: true, sourceReleaseReconciliationRequired: true });
    const h = createDestinationController({ pollIntervalMs: 10_000, fetchImpl: async path => {
      if (String(path).startsWith('/api/backup/destinations')) {
        return jsonResponse(catalog({ state: 'reconciliation-required', attempts: [initial] }));
      }
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}`) return jsonResponse(updated);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);

    await h.controller.refreshAttempt(ATTEMPT_ID);
    expect(h.controller.model.remoteAttempts[0].status).toBe(status);
    expect(h.controller.model.notice).toContain(status === 'verified'
      ? 'Destination readback and receipt remain valid. Reconcile local source cleanup only.'
      : 'Local source cleanup remains unresolved; the recorded destination outcome is unchanged.');
  });
});

describe('fresh Owner cancellation of an existing pending delivery', () => {
  it.each([
    ['cancel-requested', true, 'Cancellation requested; waiting for the server to confirm closure', false, false],
    ['cancelled', false, 'cancelled before publication', false, true],
    ['verified', false, 'completion receipt were recorded', true, true]
  ])('promotes a server %s response so its destination truth stays visible', async (status, cancelAvailable,
    expectedCopy, hasReceipt, cancelHidden) => {
    installDestinationCrypto();
    const remote = attempt({ status: 'copying', copiedBytes: 0 });
    const response = attempt({ status, cancelAvailable, copiedBytes: 0 });
    const h = createDestinationController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) {
        return jsonResponse(catalog({ attempts: [remote] }));
      }
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}/cancel`) return jsonResponse(response);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);

    const cancel = document.querySelector(`[data-destination-attempt-cancel="${ATTEMPT_ID}"]`);
    expect(cancel).not.toBeNull();
    expect(cancel.disabled).toBe(false);
    expect(cancel.tagName).toBe('BUTTON');
    expect(cancel.getAttribute('aria-label')).toContain('Canopy reserve');
    cancel.focus();
    expect(document.activeElement).toBe(cancel);
    cancel.click();
    await vi.waitFor(() => expect(h.controller.model.currentAttempt?.status).toBe(status));

    expect(h.controller.model.currentAttempt.attempt_id).toBe(ATTEMPT_ID);
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain(expectedCopy);
    const writes = h.fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(`/api/backup/deliveries/${ATTEMPT_ID}/cancel`);
    expect(writes[0][1]).toMatchObject({ method: 'POST', body: '{}' });
    expect(h.fetch.mock.calls.some(([path]) => path === '/api/backup/deliveries')).toBe(false);
    expect(h.fetch.mock.calls.some(([path]) => String(path).startsWith('/api/backup/export/jobs'))).toBe(false);
    expect(window.crypto.randomUUID).not.toHaveBeenCalled();
    expect(document.getElementById('backup-destination-attempt-receipt').textContent.includes(SHA)).toBe(hasReceipt);
    expect(document.getElementById('backup-destination-cancel').hidden).toBe(cancelHidden);
  });

  it('cancels only the selected remote attempt and never starts reconciliation or a new copy', async () => {
    installDestinationCrypto();
    const first = attempt({ status: 'copying', copiedBytes: 0 });
    const second = attempt({ status: 'copying', attemptId: OTHER_ATTEMPT_ID,
      idempotencyKey: OTHER_IDEMPOTENCY_KEY, copiedBytes: 0 });
    const h = createDestinationController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog({ attempts: [first, second] }));
      if (path === `/api/backup/deliveries/${OTHER_ATTEMPT_ID}/cancel`) {
        return jsonResponse(attempt({ status: 'cancel-requested', attemptId: OTHER_ATTEMPT_ID,
          idempotencyKey: OTHER_IDEMPOTENCY_KEY, copiedBytes: 0 }));
      }
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h, 2);

    document.querySelector(`[data-destination-attempt-cancel="${OTHER_ATTEMPT_ID}"]`).click();
    await vi.waitFor(() => expect(h.controller.model.currentAttempt?.attempt_id).toBe(OTHER_ATTEMPT_ID));
    const writes = h.fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(`/api/backup/deliveries/${OTHER_ATTEMPT_ID}/cancel`);
    expect(h.fetch.mock.calls.some(([path]) => path === `/api/backup/deliveries/${ATTEMPT_ID}/cancel`)).toBe(false);
    expect(h.fetch.mock.calls.some(([path]) => path === '/api/backup/deliveries')).toBe(false);
    expect(window.crypto.randomUUID).not.toHaveBeenCalled();
  });

  it('refuses a stale changed-binding card before sending its cancellation', async () => {
    const trusted = attempt({ status: 'copying', copiedBytes: 0 });
    const h = createDestinationController({ fetchImpl: async path => String(path).startsWith('/api/backup/destinations')
      ? jsonResponse(catalog({ attempts: [trusted] })) : jsonResponse({}) });
    await waitForRemoteAttempt(h);
    const staleButton = document.querySelector(`[data-destination-attempt-cancel="${ATTEMPT_ID}"]`);
    const changed = changedAttempt(bindingChanges[0][1]);
    h.controller.model.remoteAttempts = [changed];
    staleButton.click();

    expect(h.controller.model.notice).toContain('did not match the original validated attempt');
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    expect(h.controller.model.currentAttempt).toBeNull();
  });

  it('does not send an old Owner cancellation after access is revoked', async () => {
    const remote = attempt({ status: 'copying', copiedBytes: 0 });
    const h = createDestinationController({ fetchImpl: async path => String(path).startsWith('/api/backup/destinations')
      ? jsonResponse(catalog({ attempts: [remote] })) : jsonResponse({}) });
    await waitForRemoteAttempt(h);
    appState.auth = { ...ownerState().auth, role: 'keeper', userId: 'synthetic-keeper' };
    h.controller.sync();

    expect(await h.controller.cancelAttempt(remote)).toBeNull();
    expect(document.getElementById('backup-destinations').hidden).toBe(true);
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('keeps cancellation unavailable after publication and keeps source cleanup as a separate action', async () => {
    const released = attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true });
    const h = createDestinationController({ fetchImpl: async path => String(path).startsWith('/api/backup/destinations')
      ? jsonResponse(catalog({ state: 'reconciliation-required', attempts: [released] })) : jsonResponse({}) });
    await waitForRemoteAttempt(h);

    expect(document.querySelector('[data-destination-attempt-cancel]')).toBeNull();
    expect(document.querySelector('[data-destination-attempt-reconcile]').textContent).toBe('Reconcile source cleanup');
    expect(h.root.querySelector('#backup-destination-pending-attempts .backup-destination-attempt-inspection').textContent).toContain(SHA);
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('promotes the cancellation response only when it matches the original immutable attempt', async () => {
    const trusted = attempt({ status: 'copying', copiedBytes: 0 });
    const changedResponse = attempt({ status: 'cancel-requested', idempotencyKey: OTHER_IDEMPOTENCY_KEY,
      copiedBytes: 0 });
    const h = createDestinationController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog({ attempts: [trusted] }));
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}/cancel` && init.method === 'POST') return jsonResponse(changedResponse);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);
    document.querySelector(`[data-destination-attempt-cancel="${ATTEMPT_ID}"]`).click();
    await vi.waitFor(() => expect(h.controller.model.cancelBusy).toBe(false));

    expect(h.controller.model.currentAttempt).toBeNull();
    expect(h.controller.model.remoteAttempts[0].status).toBe('copying');
    expect(h.controller.model.notice).toContain('different source or destination bindings (immutable source, destination, configuration, risk acknowledgement, or request key)');
    expect(h.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([path]) => path))
      .toEqual([`/api/backup/deliveries/${ATTEMPT_ID}/cancel`]);
    expect(document.getElementById('backup-destination-pending-attempts').textContent).toContain('Copying');
    expect(document.getElementById('backup-destination-pending-attempts').textContent).not.toContain('cancelled');
  });

  it('does not claim server cancellation when the browser stops waiting for the response', async () => {
    const remote = attempt({ status: 'copying', copiedBytes: 0 });
    const h = createDestinationController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog({ attempts: [remote] }));
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}/cancel` && init.method === 'POST') {
        throw new DOMException('request interrupted', 'AbortError');
      }
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);
    document.querySelector(`[data-destination-attempt-cancel="${ATTEMPT_ID}"]`).click();
    await vi.waitFor(() => expect(h.controller.model.cancelBusy).toBe(false));

    expect(h.controller.model.currentAttempt).toBeNull();
    expect(h.controller.model.remoteAttempts[0].status).toBe('copying');
    expect(document.getElementById('backup-destination-status').textContent).toContain('browser stopped waiting for the cancellation response');
    expect(document.getElementById('backup-destination-status').textContent).not.toContain('cancelled before publication');
    expect(h.fetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([path]) => path))
      .toEqual([`/api/backup/deliveries/${ATTEMPT_ID}/cancel`]);
  });

  it('keeps a visible cancellation-pending state if the browser status timer fails', async () => {
    const remote = attempt({ status: 'copying', copiedBytes: 0 });
    const response = attempt({ status: 'cancel-requested', copiedBytes: 0 });
    const h = createDestinationController({ pollIntervalMs: 0, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog({ attempts: [remote] }));
      if (path === `/api/backup/deliveries/${ATTEMPT_ID}/cancel` && init.method === 'POST') return jsonResponse(response);
      return jsonResponse({});
    } });
    await waitForRemoteAttempt(h);

    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => { throw new Error('timer unavailable'); });
    const cancellation = h.controller.cancelAttempt(remote);
    await cancellation;
    timer.mockRestore();
    await flushDestinationMicrotasks();

    expect(h.controller.model.currentAttempt.status).toBe('cancel-requested');
    expect(h.controller.model.notice).toContain('Live status could not be refreshed');
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Cancellation requested');
  });
});
