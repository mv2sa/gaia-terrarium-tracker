import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { currentRole, fetchAuthRole } from '../../public/app/features/auth/role.js';
import { createBackupDestinationsController } from '../../public/app/features/backup-restore/destinations.js';
import {
  ATTEMPT_ID, BYTES, CONFIG_REVISION, DESTINATION_ID, IDEMPOTENCY_KEY, RISK, SHA, SOURCE_ID,
  attempt, catalog, cleanupDestinationsTest, createDestinationController as createController, destination,
  flushDestinationMicrotasks, installDestinationCrypto, jsonResponse, ownerState,
  mountDestinationDom, registerDestinationDisposer, registerDestinationSourceTests, source
} from './backup-destinations-test-fixtures.js';

afterEach(() => {
  cleanupDestinationsTest();
  appState.retentionWriteBusy = false;
  appState.auth = { role: null };
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function waitForCatalog(fetch, expectedCount = 1) {
  await vi.waitFor(() => expect(fetch.mock.calls.filter(([path]) => String(path).startsWith('/api/backup/destinations')).length).toBeGreaterThanOrEqual(expectedCount));
}

async function waitForFreshCatalog(h, expectedCount = 1) {
  await waitForCatalog(h.fetch, expectedCount);
  await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
}

async function prepareSource(h, expectedCatalogReads = 2) {
  await waitForFreshCatalog(h);
  expect(h.controller.beginSourcePreparation()).toBe(true);
  h.controller.setSource(source());
  await waitForFreshCatalog(h, expectedCatalogReads);
}

function chooseDestination(id = DESTINATION_ID, acknowledge = true) {
  const select = document.getElementById('backup-destination-select');
  select.value = id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  const acknowledgement = document.getElementById('backup-destination-risk-ack');
  acknowledgement.checked = acknowledge;
  acknowledgement.dispatchEvent(new Event('change', { bubbles: true }));
}

registerDestinationSourceTests();

describe('C09 affirmative Owner and lazy Data & Support access', () => {
  it('blocks source preparation and delivery during retention without binding a new attempt', async () => {
    const h = createController();
    await prepareSource(h);
    chooseDestination();
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);
    h.ctx.state.retentionWriteBusy = true;
    h.controller.sync();
    expect(h.controller.isSourcePreparationBlocked()).toBe(true);
    await h.controller.copy();
    expect(h.controller.model.requestBinding).toBeNull();
    expect(h.fetch.mock.calls.some(([url]) => url === '/api/backup/deliveries')).toBe(false);
  });
  it('accepts only the exact in-flight source settlement while the feature gate is temporarily off', async () => {
    let enabled = true;
    const fetch = vi.fn(async () => jsonResponse(catalog()));
    const h = createController({ fetchImpl: fetch, isExperimentalEnabled: () => enabled });
    await waitForFreshCatalog(h);
    expect(h.controller.beginSourcePreparation()).toBe(true);
    enabled = false;
    h.controller.sync();
    expect(h.controller.model.sourceState).toBe('preparing');
    expect(() => h.controller.setSource(source({ sha256: 'c'.repeat(64) }))).not.toThrow();
    expect(h.controller.model.source.sha256).toBe('c'.repeat(64));
    expect(fetch.mock.calls.filter(([path]) => String(path).startsWith('/api/backup/destinations'))).toHaveLength(1);
    expect(h.controller.beginSourcePreparation()).toBe(false);
    enabled = true;
    h.controller.sync();
    await waitForCatalog(fetch, 2);
  });
  it('does not construct DOM actions when the destination view is absent', () => {
    document.body.innerHTML = '';
    const controller = createBackupDestinationsController({ state: ownerState() }, {
      document, window, currentRole, fetch: vi.fn(), isExperimentalEnabled: () => true
    });
    expect(controller).toBeNull();
  });

  it.each([
    ['unknown startup', ownerState({ backupAvailabilityKnown: false, auth: { role: null } })],
    ['Local Auth off', ownerState({ auth: { enabled: false, authenticated: false, role: 'owner', userId: null } })],
    ['signed out', ownerState({ auth: { enabled: true, authenticated: false, role: 'owner', userId: null } })],
    ['Keeper', ownerState({ auth: { enabled: true, authenticated: true, role: 'keeper', userId: 'keeper-account' } })],
    ['Demo role', ownerState({ auth: { enabled: true, authenticated: true, role: 'demo', userId: 'demo-account' } })],
    ['Demo workspace', ownerState({ demoModeActive: true })],
    ['missing native account identity', ownerState({ auth: { enabled: true, authenticated: true, role: 'owner', userId: '' } })]
  ])('makes zero privileged requests for %s', async (_label, state) => {
    const fetch = vi.fn(async () => jsonResponse(catalog()));
    const h = createController({ state, fetchImpl: fetch });
    h.controller.sync();
    await h.controller.loadCatalog();
    await flushDestinationMicrotasks();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.root.hidden).toBe(true);
  });

  it('waits for the actual Data & Support surface, then reads the installation-wide catalog', async () => {
    const h = createController({ state: ownerState({ activeSettingsSubPage: 'residents-care' }), settingsActive: false });
    expect(h.fetch).not.toHaveBeenCalled();
    h.ctx.state.activeSettingsSubPage = 'data-support';
    document.getElementById('tab-settings').classList.add('active');
    h.controller.sync();
    await waitForCatalog(h.fetch);
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith('/api/backup/destinations', expect.objectContaining({ cache: 'no-store' }));
    expect(h.root.hidden).toBe(false);
  });

  it('does not bind an already-aborted view and disposes subscriptions on its owner signal', async () => {
    const pending = deferred();
    const mounted = mountDestinationDom({ state: ownerState() });
    const fetch = vi.fn(() => pending.promise);
    const controller = createBackupDestinationsController(mounted.ctx, { document, window, currentRole, fetch, isExperimentalEnabled: () => true });
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    controller.bind({ signal: alreadyAborted.signal });
    expect(fetch).not.toHaveBeenCalled();
    const lifetime = new AbortController();
    const dispose = controller.bind({ signal: lifetime.signal });
    registerDestinationDisposer(dispose);
    await waitForCatalog(fetch);
    const readSignal = fetch.mock.calls[0][1].signal;
    lifetime.abort();
    expect(readSignal.aborted).toBe(true);
    dispose();
    dispose();
    pending.resolve(jsonResponse(catalog()));
    await flushDestinationMicrotasks();
    expect(controller.model.catalog).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('shows disabled, invalid, and unavailable states without paths or fallback targets', async () => {
    for (const [response, expected] of [
      [catalog({ state: 'disabled', enabled: false, destinations: [] }), 'Manual copy is off. Backup and restore are unaffected.'],
      [catalog({ state: 'invalid-configuration', destinations: [] }), 'configuration is invalid']
    ]) {
      const h = createController({ fetchImpl: async () => jsonResponse(response) });
      await waitForCatalog(h.fetch);
      await vi.waitFor(() => expect(document.getElementById('backup-destination-status').textContent).toContain(expected));
      expect(h.fetch.mock.calls.some(([path]) => String(path).includes('/private'))).toBe(false);
      h.dispose();
    }
    const unavailable = createController({ fetchImpl: async () => { throw new Error('cannot read /private/host/destinations'); } });
    await waitForCatalog(unavailable.fetch);
    await vi.waitFor(() => expect(unavailable.controller.model.catalogFreshness).toBe('unavailable'));
    expect(document.getElementById('backup-destination-status').textContent).toContain('Refresh status');
    expect(document.body.textContent).not.toContain('/private/host');
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
  });
});

describe('C09 manual copy of one settled source', () => {
  it.each(['before reply', 'after reply', 'before loss', 'after loss', 'late failure'])(
    'a previous status read cannot displace a new delivery (%s)', async order => {
      installDestinationCrypto();
      const nextKey = '30000000-0000-4000-8000-000000000082';
      window.crypto.randomUUID = vi.fn().mockReturnValueOnce(IDEMPOTENCY_KEY).mockReturnValueOnce(nextKey);
      const first = attempt({ status: 'verified', cancelAvailable: false });
      const second = attempt({ attemptId: '20000000-0000-4000-8000-000000000082', idempotencyKey: nextKey,
        status: 'verified', cancelAvailable: false });
      const h = createController();
      await prepareSource(h);
      chooseDestination();
      h.fetch.mockResolvedValueOnce(jsonResponse(first));
      await h.controller.copy();
      const refresh = deferred(), submit = deferred();
      h.fetch.mockReturnValueOnce(refresh.promise).mockReturnValueOnce(submit.promise);
      const stale = h.controller.refreshAttempt();
      const copy = h.controller.copy();
      const binding = h.controller.model.requestBinding;
      expect(binding.idempotency_key).toBe(nextKey);
      const settleOld = async () => {
        refresh.resolve(order === 'late failure' ? jsonResponse({}, { ok: false }) : jsonResponse(first));
        await stale;
      };
      if (order.startsWith('before')) await settleOld();
      expect(h.controller.model.requestBinding).toEqual(binding);
      expect(h.controller.model.currentAttempt).toBeNull();
      const lost = order.endsWith('loss');
      submit.resolve(lost ? jsonResponse({}, { ok: false, status: 502 }) : jsonResponse(second));
      await copy;
      if (!order.startsWith('before')) await settleOld();
      if (lost) {
        expect(h.controller.model.currentAttempt).toBeNull();
        expect(h.controller.model.requestBinding).toEqual(binding);
        expect(document.getElementById('backup-destination-attempt-receipt').textContent).toContain('No receipt');
        h.fetch.mockResolvedValueOnce(jsonResponse(second));
        await h.controller.reconcile();
        expect(JSON.parse(h.fetch.mock.calls.at(-1)[1].body)).toEqual(binding);
      } else {
        expect(h.controller.model.notice).toBe('');
      }
      expect(h.controller.model.currentAttempt.receipt.attempt_id).toBe(second.attempt_id);
      expect(h.controller.model.requestBinding).toBeNull();
      expect(h.controller.model.submissionUncertain).toBe(false);
    });

  it.each(['refresh', 'cancel', 'reconcile'])('a superseded read cannot undo a confirmed %s', async action => {
    installDestinationCrypto();
    const h = createController({ pollIntervalMs: 60000 });
    await prepareSource(h);
    chooseDestination();
    const copying = attempt();
    h.fetch.mockResolvedValueOnce(jsonResponse(copying));
    await h.controller.copy();
    const late = deferred(), reply = deferred();
    h.fetch.mockReturnValueOnce(late.promise).mockReturnValueOnce(reply.promise);
    const stale = h.controller.refreshAttempt();
    const current = { refresh: h.controller.refreshAttempt, cancel: h.controller.cancelAttempt, reconcile: h.controller.reconcile }[action]();
    const refresh = document.getElementById('backup-destination-attempt-refresh');
    expect(refresh.disabled).toBe(action !== 'refresh');
    const status = action === 'cancel' ? 'cancelled' : 'verified';
    reply.resolve(jsonResponse(attempt({ status, cancelAvailable: false })));
    await current;
    late.resolve(jsonResponse(copying));
    await stale;
    expect(h.controller.model.currentAttempt.status).toBe(status);
    expect(h.controller.model.requestBinding).toBeNull();
    expect(h.controller.model.submissionUncertain).toBe(false);
    expect(refresh.disabled).toBe(false);
  });

  it.each(['cancelled', 'verified'])('a stale catalog cannot replace a confirmed %s outcome', async status => {
    installDestinationCrypto();
    const h = createController({ pollIntervalMs: 60000 });
    await prepareSource(h);
    chooseDestination();
    const copying = attempt();
    const late = deferred();
    h.fetch.mockResolvedValueOnce(jsonResponse(copying)).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(jsonResponse(attempt({ status, cancelAvailable: false })));
    await h.controller.copy();
    const stale = h.controller.loadCatalog();
    if (status === 'cancelled') await h.controller.cancelAttempt();
    else await h.controller.refreshAttempt();
    late.resolve(jsonResponse(catalog({ attempts: [copying] })));
    await stale;
    await waitForFreshCatalog(h, 4);
    expect(h.controller.model.currentAttempt.status).toBe(status);
    expect(h.controller.hasUnresolvedAttempt()).toBe(false);
  });

  it('switching cleanup holds ignores an older read even when the transport ignores abort', async () => {
    const hold = fields => attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true, ...fields });
    const first = hold({});
    const second = hold({ attemptId: '20000000-0000-4000-8000-000000000083', idempotencyKey: '30000000-0000-4000-8000-000000000083' });
    const h = createController({ pollIntervalMs: 60000, fetchImpl: async () => jsonResponse(catalog({
      state: 'reconciliation-required', attempts: [first, second] })) });
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(2));
    const reconcile = id => document.querySelector(`[data-destination-attempt-reconcile="${id}"]`).click();
    h.fetch.mockResolvedValueOnce(jsonResponse(first));
    reconcile(first.attempt_id);
    await vi.waitFor(() => expect(h.controller.model.busy).toBe(false));
    const late = deferred();
    h.fetch.mockReturnValueOnce(late.promise).mockResolvedValueOnce(jsonResponse({}, { status: 502, ok: false }));
    const pending = h.controller.refreshAttempt();
    reconcile(second.attempt_id);
    await vi.waitFor(() => expect(h.controller.model.submissionUncertain).toBe(true));
    late.resolve(jsonResponse(first));
    await pending;
    expect(h.controller.model.currentAttempt.attempt_id).toBe(second.attempt_id);
    expect(h.controller.model.requestBinding.idempotency_key).toBe(second.idempotency_key);
    expect(h.controller.model.remoteAttempts.map(item => item.attempt_id)).toEqual([first.attempt_id]);
    expect(h.controller.model.submissionUncertain).toBe(true);
  });

  it.each([[409, 'SOURCE_UNAVAILABLE', /expired/i], [409, 'SOURCE_MISMATCH', /expired/i], [507, 'CAPACITY_INSUFFICIENT', /space/i],
    [409, 'CONFIG_STALE', /refresh destinations/i], [503, 'CONFIG_UNAVAILABLE', /refresh destinations/i]])(
    'an unanswered POST followed by definitive %i %s frees preparation without retrying a new key', async (status, reason, message) => {
      installDestinationCrypto();
      const h = createController();
      await prepareSource(h);
      chooseDestination();
      h.fetch.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(jsonResponse({
        code: `BACKUP_DELIVERY_${reason}` }, { status, ok: false }));
      await h.controller.copy();
      const original = h.controller.model.requestBinding;
      await h.controller.reconcile();
      const posts = h.fetch.mock.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => JSON.parse(init.body));
      expect(posts).toEqual([original, original]);
      expect(h.controller.model.requestBinding).toBeNull();
      expect(h.controller.model.submissionUncertain).toBe(false);
      expect(h.controller.model.notice).toMatch(message);
      expect(h.controller.model.notice).not.toMatch(/reconcile/i);
      if (reason.startsWith('CONFIG')) await h.controller.loadCatalog();
      await vi.waitFor(() => expect(h.controller.isSourcePreparationBlocked()).toBe(false));
      expect(h.controller.beginSourcePreparation()).toBe(true);
      const replacement = source({ job_id: '10000000-0000-4000-8000-000000000082' });
      h.controller.setSource(replacement);
      await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
      expect(h.controller.model.source).toEqual(replacement);
      expect(h.controller.model.acknowledgedRisk).toBe(false);
    });

  it.each(['AUTHORITY_REQUIRED', 'INVALID_INPUT', 'JOURNAL_UNAVAILABLE', 'COMPLETION_UNCERTAIN'])(
    'a replay refusal without proof of absence preserves the unanswered binding (%s)', async reason => {
      installDestinationCrypto();
      const h = createController();
      await prepareSource(h);
      chooseDestination();
      const status = { AUTHORITY_REQUIRED: 403, INVALID_INPUT: 400 }[reason] || 503;
      h.fetch.mockRejectedValueOnce(new Error('Lost')).mockResolvedValueOnce(jsonResponse({
        code: `BACKUP_DELIVERY_${reason}` }, { status, ok: false }));
      await h.controller.copy();
      const original = h.controller.model.requestBinding;
      await h.controller.reconcile();
      expect(h.controller.model.requestBinding).toEqual(original);
      expect(h.controller.model.submissionUncertain).toBe(true);
      expect(h.controller.isSourcePreparationBlocked()).toBe(true);
    });

  it.each([false, true])('a recorded hold survives a source refusal on replay (cleanup=%s)', async cleanup => {
    installDestinationCrypto();
    const h = createController({ pollIntervalMs: 60000 });
    await prepareSource(h);
    chooseDestination();
    h.fetch.mockResolvedValueOnce(jsonResponse(attempt({ status: cleanup ? 'verified' : 'reconciliation-required',
      reconciliationRequired: true, sourceReleaseReconciliationRequired: cleanup, cancelAvailable: false })))
      .mockResolvedValueOnce(jsonResponse({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' }, { ok: false, status: 409 }));
    await h.controller.copy();
    const original = h.controller.model.requestBinding;
    await h.controller.reconcile();
    expect(h.controller.model.requestBinding).toEqual(original);
    expect(h.controller.model.currentAttempt.attempt_id).toBe(ATTEMPT_ID);
    expect(h.controller.hasUnresolvedAttempt()).toBe(true);
    expect(h.controller.beginSourcePreparation()).toBe(false);
  });

  it('shows preparing, unavailable, and ready source states without requesting another archive', async () => {
    const h = createController();
    await waitForFreshCatalog(h);
    expect(h.controller.beginSourcePreparation()).toBe(true);
    expect(h.controller.model.sourceState).toBe('preparing');
    expect(document.getElementById('backup-destination-source-status').textContent).toContain('not download it automatically');
    h.controller.failSourcePreparation();
    expect(h.controller.model.sourceState).toBe('unavailable');
    expect(document.getElementById('backup-destination-source-status').textContent)
      .toContain('No eligible settled selective-v2 application archive');
    await waitForFreshCatalog(h, 2);
    expect(h.controller.beginSourcePreparation()).toBe(true);
    expect(() => h.controller.setSource({ ...source(), internal_path: '/private/archive.zip' })).not.toThrow();
    await waitForFreshCatalog(h, 3);
    const sourceDetails = document.getElementById('backup-destination-source-details');
    expect(sourceDetails.hidden).toBe(false);
    expect(sourceDetails.open).toBe(false);
    expect(document.getElementById('backup-destination-source-hash').textContent).toBe(SHA);
    expect(h.fetch.mock.calls.some(([path]) => String(path).startsWith('/api/backup/export/jobs'))).toBe(false);
    expect(document.body.textContent).not.toContain('/private/archive.zip');
    sourceDetails.open = true;
    expect(h.controller.beginSourcePreparation()).toBe(true);
    expect(sourceDetails.hidden).toBe(true);
    expect(sourceDetails.open).toBe(false);
    h.controller.setSource(source({ encryption: 'plain' }));
    await waitForFreshCatalog(h, 4);
    expect(document.getElementById('backup-destination-source-encryption').textContent).toContain('Plain archive');
  });

  it('shows the exact source SHA and size only after the source-bound risk preview', async () => {
    const h = createController();
    await prepareSource(h);
    chooseDestination(DESTINATION_ID, false);
    const queryPath = h.fetch.mock.calls.map(([path]) => String(path)).find(path => path.includes('source_job_id='));
    expect(queryPath).toBe(`/api/backup/destinations?source_job_id=${SOURCE_ID}&sha256=${SHA}&bytes=${BYTES}`);
    expect(document.getElementById('backup-destination-source-status').textContent).toContain('Ready to copy');
    const sourceDetails = document.getElementById('backup-destination-source-details');
    expect(sourceDetails.hidden).toBe(false);
    expect(sourceDetails.open).toBe(false);
    expect(sourceDetails.querySelector('summary').textContent).toBe('Exact archive details');
    expect(document.getElementById('backup-destination-source-hash').textContent).toBe(SHA);
    expect(document.getElementById('backup-destination-source-bytes').textContent).toContain('1,536 bytes');
    expect(document.getElementById('backup-destination-risk').textContent).toContain('Different filesystem observed');
    expect(document.body.textContent).not.toContain('/private');
  });

  it('clears a stale destination choice and acknowledgement when configuration revision changes', async () => {
    let responseCount = 0;
    const h = createController({ fetchImpl: async path => {
      responseCount++;
      return jsonResponse(catalog({ configRevision: responseCount >= 3 ? 'c'.repeat(64) : CONFIG_REVISION }));
    } });
    await prepareSource(h);
    chooseDestination();
    expect(h.controller.model.selectedId).toBe(DESTINATION_ID);
    expect(h.controller.model.acknowledgedRisk).toBe(true);
    document.getElementById('backup-destinations-refresh').click();
    await vi.waitFor(() => expect(h.controller.model.catalog?.config_revision).toBe('c'.repeat(64)));
    expect(h.controller.model.selectedId).toBe('');
    expect(h.controller.model.acknowledgedRisk).toBe(false);
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
  });

  it('clears a destination that disappeared from a refreshed registry revision', async () => {
    let responseCount = 0;
    const h = createController({ fetchImpl: async () => jsonResponse(catalog({
      destinations: responseCount++ >= 2 ? [] : [destination()]
    })) });
    await prepareSource(h);
    chooseDestination();
    document.getElementById('backup-destinations-refresh').click();
    await vi.waitFor(() => expect(h.controller.model.catalog?.destinations).toHaveLength(0));
    expect(h.controller.model.selectedId).toBe('');
    expect(h.controller.model.acknowledgedRisk).toBe(false);
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
  });

  it('does not copy without one available target and its exact risk acknowledgement', async () => {
    const h = createController({ fetchImpl: async () => jsonResponse(catalog()) });
    await prepareSource(h);
    chooseDestination(DESTINATION_ID, false);
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
    expect(await h.controller.copy()).toBeNull();
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    const unavailable = createController({ fetchImpl: async () => jsonResponse(catalog({ destinations: [destination({ state: 'unavailable' })] })) });
    await prepareSource(unavailable);
    unavailable.controller.model.selectedId = DESTINATION_ID;
    unavailable.controller.model.acknowledgedRisk = true;
    unavailable.controller.sync();
    expect(await unavailable.controller.copy()).toBeNull();
    expect(unavailable.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('sends one exact binding, polls read-only status, and shows verified receipt evidence', async () => {
    installDestinationCrypto();
    const statusUpdates = [
      attempt({ status: 'verifying', copiedBytes: BYTES }),
      attempt({ status: 'verified', cancelAvailable: false })
    ];
    const h = createController({ pollIntervalMs: 0, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(attempt({ status: 'copying' }));
      if (String(path).startsWith('/api/backup/deliveries/') && !String(path).endsWith('/cancel')) {
        return jsonResponse(statusUpdates.shift() || attempt({ status: 'verified', cancelAvailable: false }));
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    document.getElementById('backup-destination-copy').click();
    await vi.waitFor(() => expect(h.controller.model.currentAttempt?.status).toBe('verified'));
    const post = h.fetch.mock.calls.find(([path, init]) => path === '/api/backup/deliveries' && init.method === 'POST');
    expect(JSON.parse(post[1].body)).toEqual({
      destination_id: DESTINATION_ID,
      config_revision: CONFIG_REVISION,
      source_job_id: SOURCE_ID,
      sha256: SHA,
      bytes: BYTES,
      idempotency_key: IDEMPOTENCY_KEY,
      risk_acknowledgement: { accepted: true, condition: RISK }
    });
    expect(h.fetch.mock.calls.filter(([path, init]) => path === '/api/backup/deliveries' && init.method === 'POST')).toHaveLength(1);
    expect(h.fetch.mock.calls.filter(([path]) => String(path).startsWith('/api/backup/deliveries/'))).toHaveLength(2);
    expect(h.fetch.mock.calls.some(([path]) => String(path).startsWith('/api/backup/export/jobs'))).toBe(false);
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('destination readback and the completion receipt');
    expect(document.getElementById('backup-destination-attempt-receipt').textContent).toContain('independence remains unverified');
    expect(document.getElementById('backup-destination-cancel').hidden).toBe(true);
    expect(document.body.textContent).not.toContain('/private');
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);
  });

  it('removes a terminal remote projection when the same attempt settles locally', async () => {
    installDestinationCrypto();
    const h = createController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(attempt({ status: 'verified', cancelAvailable: false }));
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    h.controller.model.remoteAttempts = [attempt({ status: 'verified', cancelAvailable: false })];
    await h.controller.copy();
    expect(h.controller.model.remoteAttempts).toEqual([]);
    expect(h.controller.model.currentAttempt.status).toBe('verified');
  });

  it('retries an uncertain reply with the same idempotency key and immutable request', async () => {
    installDestinationCrypto();
    let postCount = 0;
    const bodies = [];
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        bodies.push(init.body);
        postCount++;
        if (postCount === 1) throw new Error('network broke at /private/response');
        return jsonResponse(attempt({ status: 'verified', cancelAvailable: false }));
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(document.getElementById('backup-destination-copy').textContent).toBe('Reconcile same attempt');
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('server may still be copying');
    await h.controller.reconcile();
    expect(postCount).toBe(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[0]).idempotency_key).toBe(IDEMPOTENCY_KEY);
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Verified');
    expect(document.body.textContent).not.toContain('/private/response');
  });

  it('refuses a response with different source bindings and reconciles with the original request', async () => {
    installDestinationCrypto();
    let postCount = 0;
    const bodies = [];
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        bodies.push(init.body);
        postCount++;
        const sourceRecord = postCount === 1 ? source({ job_id: '10000000-0000-4000-8000-000000000010' }) : source();
        return jsonResponse(attempt({ status: 'verified', sourceRecord, cancelAvailable: false }));
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(h.controller.model.currentAttempt).toBeNull();
    expect(document.getElementById('backup-destination-status').textContent).toContain('did not match this request');
    await h.controller.reconcile();
    expect(postCount).toBe(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(h.controller.model.currentAttempt.status).toBe('verified');
    expect(document.getElementById('backup-destination-source-job').textContent).toBe(SOURCE_ID);
  });

  it('keeps an attempt unchanged when a status reply changes its source binding', async () => {
    installDestinationCrypto();
    const h = createController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(attempt({ status: 'copying', copiedBytes: 0 }));
      if (String(path).startsWith('/api/backup/deliveries/')) {
        return jsonResponse(attempt({ status: 'verifying', sourceRecord: source({ job_id: '10000000-0000-4000-8000-000000000010' }) }));
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    await h.controller.refreshAttempt();
    expect(h.controller.model.currentAttempt.status).toBe('copying');
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(document.getElementById('backup-destination-status').textContent).toContain('different source or destination bindings');
    h.controller.reset();
  });

  it('refuses delivery status whose encryption kind differs from the prepared source', async () => {
    installDestinationCrypto();
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        return jsonResponse(attempt({ status: 'verified', sourceRecord: source({ encryption: 'plain' }), cancelAvailable: false }));
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    expect(h.controller.model.currentAttempt).toBeNull();
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(document.getElementById('backup-destination-status').textContent).toContain('does not match the prepared source');
  });

  it('refuses a delivery whose public destination label differs from the selected registry entry', async () => {
    installDestinationCrypto();
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        const response = attempt({ status: 'verified', cancelAvailable: false });
        response.destination.label = 'Different registered label';
        return jsonResponse(response);
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    expect(h.controller.model.currentAttempt).toBeNull();
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(document.getElementById('backup-destination-status').textContent).toContain('does not match the prepared source or registered destination');
  });

  it('uses cryptographic random bytes if randomUUID is unavailable and refuses without secure randomness', async () => {
    installDestinationCrypto();
    const getRandomValues = vi.fn(bytes => { bytes.fill(9); return bytes; });
    Object.defineProperty(window, 'crypto', { configurable: true, value: {
      randomUUID: () => { throw new Error('randomUUID unavailable'); }, getRandomValues
    } });
    const posted = [];
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        posted.push(JSON.parse(init.body));
        return jsonResponse(attempt({ status: 'verified', cancelAvailable: false,
          idempotencyKey: JSON.parse(init.body).idempotency_key }));
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(posted[0].idempotency_key).toBe('09090909-0909-4909-8909-090909090909');

    Object.defineProperty(window, 'crypto', { configurable: true, value: { randomUUID: () => '' } });
    await h.controller.copy();
    expect(posted).toHaveLength(1);
    expect(document.getElementById('backup-destination-status').textContent).toContain('Secure browser randomness is unavailable');
    Object.defineProperty(window, 'crypto', { configurable: true, value: {
      randomUUID: () => null, getRandomValues: () => { throw new Error('random generator failed'); }
    } });
    await h.controller.copy();
    expect(posted).toHaveLength(1);
    expect(document.getElementById('backup-destination-status').textContent).toContain('Secure browser randomness failed');
  });

  it('uses the cancellation endpoint only on explicit request and sends an empty JSON object', async () => {
    installDestinationCrypto();
    const h = createController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(attempt({ status: 'copying', copiedBytes: 0 }));
      if (String(path).endsWith('/cancel')) return jsonResponse(attempt({ status: 'cancelled', cancelAvailable: false, copiedBytes: 0 }));
      return jsonResponse(attempt({ status: 'copying', copiedBytes: 0 }));
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    expect(document.getElementById('backup-destination-cancel').hidden).toBe(false);
    document.getElementById('backup-destination-cancel').click();
    await vi.waitFor(() => expect(h.controller.model.currentAttempt?.status).toBe('cancelled'));
    const cancelCall = h.fetch.mock.calls.find(([path]) => String(path).endsWith('/cancel'));
    expect(cancelCall[0]).toBe(`/api/backup/deliveries/${ATTEMPT_ID}/cancel`);
    expect(cancelCall[1]).toMatchObject({ method: 'POST', body: '{}' });
    expect(h.fetch.mock.calls.filter(([path]) => path === '/api/backup/deliveries' && path.includes('cancel'))).toHaveLength(0);
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('cancelled before publication');
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);
  });

  it('does not call an unresolved catalog attempt reconciled until its status is refreshed', async () => {
    const held = attempt({ status: 'completion-uncertain', reconciliationRequired: true, cancelAvailable: false });
    const completed = attempt({ status: 'verified', attemptId: held.attempt_id, cancelAvailable: false });
    const nextCatalog = deferred();
    let reads = 0;
    const h = createController({ fetchImpl: async path => {
      if (String(path).startsWith('/api/backup/deliveries/')) return jsonResponse(completed);
      if (++reads > 1) return nextCatalog.promise;
      return jsonResponse(catalog({ state: 'reconciliation-required', attempts: [held] }));
    } });
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(1));
    const refresh = document.querySelector('[data-destination-attempt-refresh]');
    expect(refresh).not.toBeNull();
    refresh.click();
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts[0].status).toBe('verified'));
    expect(document.getElementById('backup-destination-pending-attempts').hidden).toBe(true);
    await waitForCatalog(h.fetch, 2);
    expect(h.controller.isSourcePreparationBlocked()).toBe(true);
    nextCatalog.resolve(jsonResponse(catalog()));
    await waitForFreshCatalog(h, 2);
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);
  });

  it('shows a fixed status error and same-attempt reconciliation when a readback poll is unavailable', async () => {
    installDestinationCrypto();
    const bodies = [];
    let deliveryPosts = 0;
    const h = createController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        bodies.push(init.body);
        deliveryPosts++;
        return jsonResponse(deliveryPosts === 1
          ? attempt({ status: 'copying', copiedBytes: 0 })
          : attempt({ status: 'reconciliation-required', reconciliationRequired: true, cancelAvailable: false }));
      }
      if (String(path).startsWith('/api/backup/deliveries/')) {
        return jsonResponse({ code: 'BACKUP_DELIVERY_IO_FAILED', error: 'I/O error at /private/destination' }, { ok: false, status: 503 });
      }
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    document.getElementById('backup-destination-attempt-refresh').click();
    await vi.waitFor(() => expect(h.controller.model.notice).toContain('could not be verified'));
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(document.getElementById('backup-destination-status').textContent).toContain('could not be verified');
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Copying');
    expect(document.body.textContent).not.toContain('/private/destination');
    await h.controller.reconcile();
    expect(deliveryPosts).toBe(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(h.controller.model.currentAttempt.status).toBe('reconciliation-required');
    h.controller.reset();
  });

  it('does not claim a cancellation when its server response cannot be confirmed', async () => {
    installDestinationCrypto();
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(attempt({ status: 'copying', copiedBytes: 0 }));
      if (String(path).endsWith('/cancel')) return jsonResponse({ code: 'BACKUP_DELIVERY_IO_FAILED', error: '/private/destination' }, { ok: false, status: 503 });
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    document.getElementById('backup-destination-cancel').click();
    await vi.waitFor(() => expect(h.controller.model.cancelBusy).toBe(false));
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(h.controller.model.currentAttempt.status).toBe('copying');
    expect(document.getElementById('backup-destination-status').textContent).toContain('could not be verified');
    expect(document.body.textContent).not.toContain('/private/destination');
    h.controller.reset();
  });

  it('does not request cancellation after publication and keeps verified evidence visible', async () => {
    installDestinationCrypto();
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') return jsonResponse(attempt({ status: 'verified', cancelAvailable: false }));
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    await h.controller.copy();
    expect(await h.controller.cancelAttempt()).toBeNull();
    expect(h.fetch.mock.calls.some(([path]) => String(path).endsWith('/cancel'))).toBe(false);
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Verified');
  });

  it('keeps unresolved catalog attempts visible and blocks new source preparation', async () => {
    const held = attempt({ status: 'completion-uncertain', reconciliationRequired: true, cancelAvailable: false });
    const h = createController({ fetchImpl: async () => jsonResponse(catalog({ state: 'reconciliation-required', attempts: [held] })) });
    await waitForCatalog(h.fetch);
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(1));
    expect(h.controller.model.remoteAttempts).toHaveLength(1);
    expect(h.controller.isSourcePreparationBlocked()).toBe(true);
    expect(h.controller.beginSourcePreparation()).toBe(false);
    expect(() => h.controller.setSource(source())).toThrow(/earlier destination attempt is unresolved/);
    expect(document.getElementById('backup-destination-pending-attempts').textContent).toContain('Completion uncertain');
    expect(document.getElementById('backup-destination-pending-attempts').textContent).toContain(SHA);
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    expect(document.body.textContent).not.toContain('/private');
  });

  it('offers explicit same-attempt source cleanup reconciliation after an Owner refresh', async () => {
    installDestinationCrypto();
    const held = attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true });
    const released = attempt({ status: 'verified', attemptId: held.attempt_id, idempotencyKey: held.idempotency_key,
      cancelAvailable: false, reconciliationRequired: false, sourceReleaseReconciliationRequired: false,
      receipt: held.receipt });
    const posts = [];
    let destinationReads = 0;
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) {
        destinationReads++;
        return jsonResponse(destinationReads <= 2
          ? catalog({ state: 'reconciliation-required', attempts: [held] })
          : catalog());
      }
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        posts.push(JSON.parse(init.body));
        return jsonResponse(released);
      }
      return jsonResponse({});
    } });
    await waitForCatalog(h.fetch);
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(1));
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      enabled: true, authenticated: true, user: { id: 'synthetic-current-owner', role: 'owner' }
    })));
    await fetchAuthRole();
    await waitForCatalog(h.fetch, 2);
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(1));
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    const pending = document.getElementById('backup-destination-pending-attempts');
    const reconcile = pending.querySelector('[data-destination-attempt-reconcile]');
    expect(reconcile.textContent).toBe('Reconcile source cleanup');
    expect(reconcile.disabled).toBe(false);
    expect(pending.textContent).toContain('Destination readback and receipt remain valid');
    expect(pending.querySelector('details').textContent).toContain(`SHA-256 ${SHA}`);
    expect(document.body.textContent).not.toContain(IDEMPOTENCY_KEY);
    expect(window.crypto.randomUUID).not.toHaveBeenCalled();

    reconcile.click();
    await vi.waitFor(() => expect(h.controller.model.currentAttempt?.source_release_reconciliation_required).toBe(false));
    await vi.waitFor(() => expect(h.controller.model.catalog?.state).toBe('available'));
    expect(posts).toEqual([{
      destination_id: DESTINATION_ID,
      config_revision: CONFIG_REVISION,
      source_job_id: SOURCE_ID,
      sha256: SHA,
      bytes: BYTES,
      idempotency_key: IDEMPOTENCY_KEY,
      risk_acknowledgement: { accepted: true, condition: RISK }
    }]);
    expect(window.crypto.randomUUID).not.toHaveBeenCalled();
    expect(h.fetch.mock.calls.filter(([path, init]) => path === '/api/backup/export/jobs' && init.method === 'POST')).toHaveLength(0);
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Verified');
    expect(document.getElementById('backup-destination-attempt-receipt').textContent).toContain(SHA);
    expect(h.controller.model.requestBinding).toBeNull();
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);
    expect(h.controller.model.sourceState).toBe('empty');
  });

  it('keeps source cleanup blocked when the original target is unavailable despite a healthy alternative', async () => {
    const held = attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true });
    const h = createController({ fetchImpl: async path => path === '/api/backup/destinations'
      ? jsonResponse(catalog({ state: 'reconciliation-required', destinations: [
        destination({ id: 'healthy-alternative', label: 'Healthy shelf' }),
        destination({ state: 'unavailable', code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', risk_condition: null })
      ], attempts: [held] }))
      : jsonResponse({}) });
    await waitForCatalog(h.fetch);
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(1));
    const pending = document.getElementById('backup-destination-pending-attempts');
    const reconcile = pending.querySelector('[data-destination-attempt-reconcile]');
    expect(reconcile.textContent).toBe('Reconcile source cleanup');
    expect(reconcile.disabled).toBe(true);
    expect(pending.textContent).toContain('original registered destination is unavailable');
    expect(pending.textContent).toContain('no alternate target will be used');
    expect(pending.querySelector('details').textContent).toContain(`SHA-256 ${SHA}`);
    reconcile.click();
    expect(h.fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    expect(h.controller.isSourcePreparationBlocked()).toBe(true);
  });

  it('keeps terminal source-release truth visible but blocks reconciliation after an unavailable response', async () => {
    const held = attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true });
    const h = createController({ pollIntervalMs: 10_000, fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) {
        return jsonResponse(catalog({ state: 'reconciliation-required', attempts: [held] }));
      }
      if (path === '/api/backup/deliveries' && init.method === 'POST') {
        return jsonResponse(attempt({ status: 'verified', attemptId: held.attempt_id,
          idempotencyKey: held.idempotency_key, cancelAvailable: false, reconciliationRequired: true,
          sourceReleaseReconciliationRequired: true, error: {
            code: 'BACKUP_DELIVERY_CONFIG_STALE', message: 'A fixed public refusal.'
          } }));
      }
      return jsonResponse({});
    } });
    await waitForCatalog(h.fetch);
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(1));
    const pending = document.getElementById('backup-destination-pending-attempts');
    pending.querySelector('[data-destination-attempt-reconcile]').click();
    await vi.waitFor(() => expect(h.controller.model.currentAttempt?.error?.code).toBe('BACKUP_DELIVERY_CONFIG_STALE'));
    expect(h.controller.model.currentAttempt.status).toBe('verified');
    expect(h.controller.model.currentAttempt.receipt).toEqual(held.receipt);
    expect(h.controller.model.currentAttempt.source_release_reconciliation_required).toBe(true);
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Destination readback and receipt remain valid');
    expect(document.getElementById('backup-destination-attempt-receipt').textContent).toContain(SHA);
    expect(document.getElementById('backup-destination-status').textContent).toContain('original destination configuration or availability changed');
    expect(document.getElementById('backup-destination-copy').textContent).toBe('Reconcile source cleanup');
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
    expect(h.fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(h.controller.isSourcePreparationBlocked()).toBe(true);
  });

  it('aborts stale catalog reads on Owner/auth publication without stale DOM updates', async () => {
    const pending = deferred();
    const h = createController({ fetchImpl: vi.fn(() => pending.promise) });
    await waitForCatalog(h.fetch);
    const signal = h.fetch.mock.calls[0][1].signal;
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      enabled: true, authenticated: true, user: { id: 'synthetic-keeper', role: 'keeper' }
    })));
    await fetchAuthRole();
    expect(signal.aborted).toBe(true);
    expect(h.root.hidden).toBe(true);
    const statusBefore = document.getElementById('backup-destination-status').textContent;
    pending.resolve(jsonResponse(catalog()));
    await flushDestinationMicrotasks();
    expect(h.controller.model.catalog).toBeNull();
    expect(document.getElementById('backup-destination-status').textContent).toBe(statusBefore);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('invalidates an older response even when identical Owner metadata is republished', async () => {
    const pending = deferred();
    let reads = 0;
    const h = createController({ fetchImpl: vi.fn(() => (++reads === 1 ? pending.promise : Promise.resolve(jsonResponse(catalog())))) });
    await waitForCatalog(h.fetch);
    const staleSignal = h.fetch.mock.calls[0][1].signal;
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      enabled: true, authenticated: true, user: { id: 'synthetic-current-owner', role: 'owner' }
    })));
    await fetchAuthRole();
    expect(staleSignal.aborted).toBe(true);
    await waitForCatalog(h.fetch, 2);
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
    pending.resolve(jsonResponse(catalog({ state: 'disabled', enabled: false, destinations: [] })));
    await flushDestinationMicrotasks();
    expect(h.controller.model.catalog.state).toBe('available');
    expect(reads).toBe(2);
  });

  it('aborts a view-scoped read, ignores its stale result, and reloads when Data & Support returns', async () => {
    const pending = deferred();
    let reads = 0;
    const h = createController({ fetchImpl: vi.fn(() => (++reads === 1 ? pending.promise : Promise.resolve(jsonResponse(catalog())))) });
    await waitForCatalog(h.fetch);
    const staleSignal = h.fetch.mock.calls[0][1].signal;
    document.getElementById('tab-settings').classList.remove('active');
    h.controller.sync();
    expect(staleSignal.aborted).toBe(true);
    pending.resolve(jsonResponse(catalog({ state: 'disabled', enabled: false, destinations: [] })));
    await flushDestinationMicrotasks();
    expect(h.controller.model.catalog).toBeNull();
    document.getElementById('tab-settings').classList.add('active');
    h.controller.sync();
    await waitForCatalog(h.fetch, 2);
    await vi.waitFor(() => expect(h.controller.model.catalog?.state).toBe('available'));
    expect(reads).toBe(2);
  });

  it('does not attach a source result after its Settings view has changed', async () => {
    const h = createController();
    await waitForFreshCatalog(h);
    expect(h.controller.beginSourcePreparation()).toBe(true);
    document.getElementById('tab-settings').classList.remove('active');
    h.controller.sync();
    expect(h.controller.model.sourceState).toBe('unavailable');
    expect(document.getElementById('backup-destination-status').textContent).toContain('result was not attached');
    expect(() => h.controller.setSource(source())).toThrow(/No stale source was attached/);
    expect(h.fetch.mock.calls.some(([path]) => String(path).includes('source_job_id='))).toBe(false);
  });

  it('stops browser polling on view loss without calling the server cancel route or claiming cancellation', async () => {
    installDestinationCrypto();
    const pendingPost = deferred();
    const h = createController({ fetchImpl: async (path, init = {}) => {
      if (String(path).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
      if (path === '/api/backup/deliveries' && init.method === 'POST') return pendingPost.promise;
      return jsonResponse({});
    } });
    await prepareSource(h);
    chooseDestination();
    const copyPromise = h.controller.copy();
    await vi.waitFor(() => expect(h.fetch.mock.calls.some(([path]) => path === '/api/backup/deliveries')).toBe(true));
    const postSignal = h.fetch.mock.calls.find(([path]) => path === '/api/backup/deliveries')[1].signal;
    document.getElementById('tab-settings').classList.remove('active');
    h.controller.sync();
    await vi.waitFor(() => expect(postSignal.aborted).toBe(true));
    expect(document.getElementById('backup-destination-status').textContent).toContain('did not cancel it');
    pendingPost.resolve(jsonResponse(attempt({ status: 'copying', copiedBytes: 0 })));
    await copyPromise;
    expect(h.controller.model.currentAttempt).toBeNull();
    expect(h.fetch.mock.calls.some(([path]) => String(path).endsWith('/cancel'))).toBe(false);
    expect(h.controller.model.submissionUncertain).toBe(true);
  });
});
