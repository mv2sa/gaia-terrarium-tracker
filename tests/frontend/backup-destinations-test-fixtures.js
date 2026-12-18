import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { currentRole } from '../../public/app/features/auth/role.js';
import { createBackupDestinationsController } from '../../public/app/features/backup-restore/destinations.js';
import { createSelectiveExportController, settledDestinationSource } from '../../public/app/features/backup-restore/selective-export.js';
import {
  attemptIsUnresolved, attemptPhaseCopy, attemptReconciliationCopy, attemptStatusCopy, catalogStatusCopy,
  destinationAttemptMatchesBinding, destinationAttemptRequestBinding, destinationReconciliationBlockedCopy,
  destinationRiskCopy,
  destinationSourceKey, formatDestinationBytes, renderDestinationOptions, sourceStatusCopy,
  isDestinationConfigurationRefusal, sourceReleaseFailureCopy,
  validateDestinationAttempt, validateDestinationCatalog, validateDestinationSource
} from '../../public/app/features/backup-restore/destinations-view.js';

const html = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
export const SOURCE_ID = '10000000-0000-4000-8000-000000000009';
export const ATTEMPT_ID = '20000000-0000-4000-8000-000000000009';
export const IDEMPOTENCY_KEY = '30000000-0000-4000-8000-000000000009';
export const SHA = 'a'.repeat(64);
export const CONFIG_REVISION = 'b'.repeat(64);
export const BYTES = 1536;
export const RISK = 'different-filesystem-unverified';
export const DESTINATION_ID = 'synthetic-archive';

export const source = (extra = {}) => ({
  job_id: SOURCE_ID,
  sha256: SHA,
  bytes: BYTES,
  encryption: 'managed',
  ...extra
});

export const destination = (extra = {}) => ({
  id: DESTINATION_ID,
  label: 'Canopy reserve',
  kind: 'mounted',
  state: 'available',
  code: null,
  risk_condition: RISK,
  independence: 'unverified',
  ...extra
});

export const attempt = ({
  status = 'copying',
  attemptId = ATTEMPT_ID,
  idempotencyKey = IDEMPOTENCY_KEY,
  sourceRecord = source(),
  destinationRecord = { ...destination(), config_revision: CONFIG_REVISION },
  copiedBytes = 512,
  cancelAvailable = true,
  reconciliationRequired = false,
  sourceReleaseReconciliationRequired = false,
  receipt = status === 'verified'
    ? { version: 1, attempt_id: attemptId, sha256: sourceRecord.sha256, bytes: sourceRecord.bytes, verified_at: '2026-11-13T10:00:00.000Z' }
    : null,
  error = null
} = {}) => ({
  attempt_id: attemptId,
  idempotency_key: idempotencyKey,
  destination: destinationRecord,
  source: sourceRecord,
  status,
  phase: status === 'verified' ? 'durable-completion' : 'copy-readback',
  copied_bytes: status === 'verified' ? sourceRecord.bytes : copiedBytes,
  capacity: { state: 'advisory' },
  risk: { condition: RISK, independence: 'unverified', acknowledged: true },
  receipt,
  reconciliation_required: reconciliationRequired,
  source_release_reconciliation_required: sourceReleaseReconciliationRequired,
  cancel_available: cancelAvailable,
  error
});

export const catalog = ({
  state = 'available',
  enabled = true,
  configRevision = CONFIG_REVISION,
  destinations = [destination()],
  attempts = []
} = {}) => ({
  enabled,
  state,
  config_revision: configRevision,
  destinations,
  attempts
});

export function ownerState(overrides = {}) {
  return {
    backupAvailabilityKnown: true,
    demoModeActive: false,
    evidenceEpoch: 0,
    experimentalFeatures: { features: { blue_whale: true } },
    activeSettingsSubPage: 'data-support',
    auth: { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic-current-owner' },
    ...overrides
  };
}

export function mountDestinationDom({ state = ownerState(), settingsActive = true } = {}) {
  document.body.innerHTML = `<div id="tab-settings" class="${settingsActive ? 'active' : ''}">${html}</div><button id="outside-action">Outside action</button>`;
  document.getElementById('data-protection-section').hidden = false;
  Object.assign(appState, state);
  appState.auth = state.auth;
  return { ctx: { state: appState }, root: document.getElementById('backup-destinations') };
}

export function createDestinationController({ state = ownerState(), fetchImpl = async () => jsonResponse(catalog()),
  settingsActive = true, pollIntervalMs = 750, isExperimentalEnabled = () => true } = {}) {
  const mounted = mountDestinationDom({ state, settingsActive });
  const fetch = vi.fn(fetchImpl);
  const controller = createBackupDestinationsController(mounted.ctx, {
    document, window, currentRole, fetch, pollIntervalMs, isExperimentalEnabled
  });
  const dispose = controller.bind();
  controller.sync();
  registerDestinationDisposer(dispose);
  return { ...mounted, fetch, controller, dispose };
}

function selectiveOptions({ sensorHistoryAvailable = false, sensorHistorySelected = false } = {}) {
  return {
    format_version: 2,
    terrariums: [{ id: 'fern', name: 'Synthetic fern enclosure', role: 'animal' }],
    categories: [
      { id: 'core', available: true, mandatory: true, selected_by_default: true },
      { id: 'observations', available: true, mandatory: false, selected_by_default: true },
      { id: 'reports', available: true, mandatory: false, selected_by_default: true },
      { id: 'uploads', available: true, mandatory: false, selected_by_default: true },
      { id: 'sensor_cache', available: true, mandatory: false, selected_by_default: true },
      { id: 'sensor_authority', available: sensorHistoryAvailable, mandatory: false,
        selected_by_default: sensorHistorySelected }
    ],
    limits: { max_entries: 5, max_entry_bytes: 4096, max_total_bytes: 8192 }
  };
}

function settledExportJob(request, extra = {}) {
  return {
    job_id: SOURCE_ID,
    status: 'ready',
    phase: 'ready',
    archive_scope: 'selective',
    selection: { terrariums: [...request.terrariums], categories: [...request.categories] },
    sha256: SHA,
    bytes: { archive: BYTES },
    ...extra
  };
}

function createSelectiveController({ fetchImpl, sensorHistoryAvailable = false, sensorHistorySelected = false,
  onDestinationPreparationState = vi.fn(() => true), onSettledDestinationSource = vi.fn(value => value),
  isDestinationPreparationBlocked = () => false } = {}) {
  const { ctx } = mountDestinationDom({ state: ownerState() });
  const fetch = vi.fn(fetchImpl || (async path => path === '/api/backup/export/options'
    ? jsonResponse(selectiveOptions({ sensorHistoryAvailable, sensorHistorySelected }))
    : jsonResponse({})));
  const controller = createSelectiveExportController(ctx, {
    document, window, currentRole, fetch, isExperimentalEnabled: () => true, showToast: vi.fn(),
    isRestoreActive: () => false, syncRestore: vi.fn(), navigateProtectedProfile: vi.fn(),
    getManagedSelection: () => null, getManagedSelectionSummary: () => null,
    isDestinationPreparationBlocked, onDestinationPreparationState, onSettledDestinationSource
  });
  const dispose = controller.bind();
  registerDestinationDisposer(dispose);
  return { ctx, fetch, controller, onDestinationPreparationState, onSettledDestinationSource };
}

function environmentFor(win, create = true) {
  let environment = environments.get(win);
  if (!environment && create) {
    environment = { disposers: [], cryptoDescriptor: null };
    environments.set(win, environment);
  }
  return environment;
}

const environments = new WeakMap();

export function registerDestinationDisposer(dispose) {
  environmentFor(window).disposers.push(dispose);
  return dispose;
}

export function installDestinationCrypto() {
  const environment = environmentFor(window);
  environment.cryptoDescriptor = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', {
    configurable: true,
    value: {
      randomUUID: vi.fn(() => IDEMPOTENCY_KEY),
      getRandomValues: vi.fn(bytes => { bytes.fill(9); return bytes; })
    }
  });
}

export function jsonResponse(data, { ok = true, status = ok ? 200 : 500 } = {}) {
  return { ok, status, json: async () => data };
}

export async function flushDestinationMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

export function cleanupDestinationsTest() {
  const environment = environmentFor(window, false);
  for (const dispose of environment?.disposers.splice(0) || []) dispose?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.body.innerHTML = '';
  appState.auth = { role: null };
  if (environment?.cryptoDescriptor) Object.defineProperty(window, 'crypto', environment.cryptoDescriptor);
  environments.delete(window);
}

export function registerDestinationSourceTests() {
  describe('C09 settled source and public DTO contracts', () => {
    it('keeps only the public source binding and rejects ineligible source shapes', () => {
      expect(validateDestinationSource(source({ internal_path: '/private/source.zip' }))).toEqual(source());
      expect(destinationSourceKey(source())).toBe(`${SOURCE_ID}\u0000${SHA}\u0000${BYTES}`);
      expect(() => validateDestinationSource({ ...source(), job_id: '../not-a-job' })).toThrow(/prepared archive source/);
      expect(() => validateDestinationSource({ ...source(), sha256: 'not-a-digest' })).toThrow(/prepared archive source/);
      expect(() => validateDestinationSource({ ...source(), bytes: 0 })).toThrow(/prepared archive source/);
      expect(() => validateDestinationSource({ ...source(), encryption: 'unknown' })).toThrow(/prepared archive source/);
      expect(destinationSourceKey(null)).toBe('');
    });

    it('accepts only a settled selective-v2 application source and preserves explicit managed ciphertext', () => {
      const plainRequest = { format_version: 2, terrariums: ['fern'], categories: ['core'] };
      expect(settledDestinationSource(settledExportJob(plainRequest), plainRequest)).toEqual({
        job_id: SOURCE_ID, sha256: SHA, bytes: BYTES, encryption: 'plain'
      });
      const managedRequest = { ...plainRequest, encryption: {
        mode: 'managed-key', modelId: '40000000-0000-4000-8000-000000000001',
        keyId: '50000000-0000-4000-8000-000000000001', fingerprint: 'c'.repeat(64), expectedRevision: 7
      } };
      const managedJob = settledExportJob(managedRequest, { encryption: { ...managedRequest.encryption } });
      expect(settledDestinationSource(managedJob, managedRequest).encryption).toBe('managed');
      expect(() => settledDestinationSource({ ...managedJob, encryption: { ...managedJob.encryption, keyId: 'different-key' } }, managedRequest)).toThrow(/did not match the explicit request/);
      expect(() => settledDestinationSource(settledExportJob(plainRequest, { encryption: { mode: 'managed-key' } }), plainRequest)).toThrow(/did not match the explicit plain choice/);
      expect(() => settledDestinationSource({ ...settledExportJob(plainRequest), archive_scope: 'protected_resident_profile' }, plainRequest)).toThrow(/selective-v2 application archive/);
      expect(() => settledDestinationSource({ ...settledExportJob(plainRequest), archive_scope: 'keeper_continuity' }, plainRequest)).toThrow(/selective-v2 application archive/);
      expect(() => settledDestinationSource({ ...settledExportJob(plainRequest), selection: { terrariums: ['another'], categories: ['core'] } }, plainRequest)).toThrow(/selective-v2 application archive/);
      expect(() => settledDestinationSource(settledExportJob({ ...plainRequest, format_version: 1 }), { ...plainRequest, format_version: 1 })).toThrow(/selective-v2 application archive/);
      const nativePointsRequest = { ...plainRequest, categories: ['core', 'sensor_authority'] };
      expect(() => settledDestinationSource(settledExportJob(nativePointsRequest), nativePointsRequest)).toThrow(/canonical sensor-history exports are not eligible/);
      expect(() => settledDestinationSource({ ...settledExportJob(plainRequest), status: 'failed' }, plainRequest)).toThrow(/settled selective-v2 application archive/);
    });

    it('validates a bounded catalog, unique targets, redacted risk, and attempt projections', () => {
      const data = catalog({ attempts: [attempt({ status: 'completion-uncertain', reconciliationRequired: true })] });
      const parsed = validateDestinationCatalog(data);
      expect(parsed.destinations[0]).toMatchObject({ id: DESTINATION_ID, label: 'Canopy reserve', independence: 'unverified' });
      expect(parsed.attempts[0].source).toEqual(source());
      expect(parsed.attempts[0].destination.config_revision).toBe(CONFIG_REVISION);
      expect(JSON.stringify(parsed)).not.toContain('/private');
      const mixedFaultCatalog = validateDestinationCatalog(catalog({
        state: 'reconciliation-required',
        destinations: [destination(), destination({ id: 'faulted-shelf', label: 'Faulted shelf', state: 'unavailable',
          code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', risk_condition: null })],
        attempts: [attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
          sourceReleaseReconciliationRequired: true })]
      }));
      expect(mixedFaultCatalog.destinations.map(item => [item.id, item.state, item.code])).toEqual([
        [DESTINATION_ID, 'available', null],
        ['faulted-shelf', 'unavailable', 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED']
      ]);
      expect(mixedFaultCatalog.attempts[0]).toMatchObject({ status: 'verified', reconciliation_required: true,
        source_release_reconciliation_required: true, idempotency_key: IDEMPOTENCY_KEY });
      expect(() => validateDestinationCatalog({ ...catalog(), destinations: [destination(), destination()] })).toThrow(/status could not be verified/);
      expect(() => validateDestinationCatalog({ ...catalog(), state: 'healthy' })).toThrow(/unavailable or invalid/);
      expect(() => validateDestinationCatalog({ ...catalog(), attempts: new Array(129).fill(attempt()) })).toThrow(/unavailable or invalid/);
      expect(() => validateDestinationCatalog({ ...catalog(), destinations: [destination({ independence: 'verified' })] })).toThrow(/status could not be verified/);
      expect(() => validateDestinationCatalog({ ...catalog(), attempts: [attempt(), attempt()] })).toThrow(/duplicate attempt/);
    });

    it('requires a receipt that matches the exact verified attempt and source', () => {
      const verified = attempt({ status: 'verified', cancelAvailable: false });
      const parsedVerified = validateDestinationAttempt(verified);
      expect(parsedVerified.receipt).toMatchObject({ attempt_id: ATTEMPT_ID, sha256: SHA, bytes: BYTES });
      expect(parsedVerified).toMatchObject({ idempotency_key: IDEMPOTENCY_KEY, source_release_reconciliation_required: false });
      expect(() => validateDestinationAttempt({ ...verified, idempotency_key: undefined })).toThrow(/status could not be verified/);
      expect(() => validateDestinationAttempt({ ...verified, source_release_reconciliation_required: undefined })).toThrow(/status could not be verified/);
      expect(() => validateDestinationAttempt({ ...verified, reconciliation_required: false,
        source_release_reconciliation_required: true })).toThrow(/status could not be verified/);
      expect(() => validateDestinationAttempt({ ...verified, receipt: null })).toThrow(/without a matching receipt/);
      expect(() => validateDestinationAttempt({ ...verified, receipt: { ...verified.receipt, sha256: 'c'.repeat(64) } })).toThrow(/completion receipt/);
      expect(() => validateDestinationAttempt({ ...attempt(), status: 'unknown' })).toThrow(/status could not be verified/);
      expect(() => validateDestinationAttempt({ ...attempt(), copied_bytes: BYTES + 1 })).toThrow(/status could not be verified/);
      expect(validateDestinationAttempt(attempt({ status: 'failed', cancelAvailable: false,
        error: { code: 'BACKUP_DELIVERY_IO_FAILED', message: 'A fixed public failure.' } })).error.code)
        .toBe('BACKUP_DELIVERY_IO_FAILED');
      expect(() => validateDestinationAttempt(attempt({ status: 'failed', error: { code: 'path', message: 'fixed' } })))
        .toThrow(/status could not be verified/);
      expect(() => validateDestinationAttempt(attempt({ status: 'failed', error: { code: 'BACKUP_DELIVERY_IO_FAILED', message: 1 } })))
        .toThrow(/status could not be verified/);
    });

    it('reconstructs only the original immutable request from a validated pending attempt', () => {
      const held = attempt({ status: 'verified', cancelAvailable: false, reconciliationRequired: true,
        sourceReleaseReconciliationRequired: true });
      const validated = validateDestinationAttempt(held);
      const binding = destinationAttemptRequestBinding(validated);
      expect(binding).toEqual({
        destination_id: DESTINATION_ID,
        config_revision: CONFIG_REVISION,
        source_job_id: SOURCE_ID,
        sha256: SHA,
        bytes: BYTES,
        idempotency_key: IDEMPOTENCY_KEY,
        risk_acknowledgement: { accepted: true, condition: RISK }
      });
      expect(destinationAttemptMatchesBinding(validated, binding)).toBe(true);
      expect(destinationAttemptMatchesBinding(validated, { ...binding, idempotency_key: '30000000-0000-4000-8000-000000000010' }))
        .toBe(false);
      expect(attemptStatusCopy(validated)).toContain('Destination readback and receipt remain valid');
      expect(attemptStatusCopy(validated)).toContain('local source cleanup needs reconciliation');
      expect(attemptReconciliationCopy(validated)).toBe('Reconcile source cleanup');
      expect(attemptIsUnresolved(validated)).toBe(true);
      expect(sourceReleaseFailureCopy({ status: 403 }, validated)).toContain('Sign in again');
      expect(sourceReleaseFailureCopy({ status: 429 }, validated)).toContain('Wait, then refresh');
      expect(sourceReleaseFailureCopy(new Error('private path detail'), validated)).toContain('no new copy was started');
      const cancelledRelease = validateDestinationAttempt(attempt({ status: 'cancelled', copiedBytes: 0,
        cancelAvailable: false, reconciliationRequired: true, sourceReleaseReconciliationRequired: true }));
      expect(attemptStatusCopy(cancelledRelease)).toContain('cancelled before publication');
      expect(attemptStatusCopy(cancelledRelease)).toContain('destination outcome is unchanged');
      expect(attemptIsUnresolved(cancelledRelease)).toBe(true);
      const reconciliationRelease = validateDestinationAttempt(attempt({ status: 'reconciliation-required',
        cancelAvailable: false, reconciliationRequired: true, sourceReleaseReconciliationRequired: true }));
      expect(attemptStatusCopy(reconciliationRelease)).toContain('Local source cleanup also needs reconciliation');
      expect(attemptReconciliationCopy(attempt({ status: 'completion-uncertain', reconciliationRequired: true })))
        .toBe('Reconcile same attempt');
    });

    it('blocks reconciliation truthfully when original destination configuration is unavailable', () => {
      const held = validateDestinationAttempt(attempt({ status: 'verified', cancelAvailable: false,
        reconciliationRequired: true, sourceReleaseReconciliationRequired: true }));
      const binding = destinationAttemptRequestBinding(held);
      expect(destinationReconciliationBlockedCopy(binding, catalog(), 'fresh')).toBe('');
      expect(destinationReconciliationBlockedCopy(binding, catalog({ state: 'disabled', enabled: false,
        destinations: [] }), 'fresh')).toContain('disabled');
      expect(destinationReconciliationBlockedCopy(binding, catalog({ state: 'invalid-configuration',
        destinations: [] }), 'fresh')).toContain('invalid');
      expect(destinationReconciliationBlockedCopy(binding, catalog({ configRevision: 'c'.repeat(64) }), 'fresh'))
        .toContain('configuration changed');
      expect(destinationReconciliationBlockedCopy(binding, catalog({ enabled: false, state: 'available' }), 'fresh'))
        .toContain('does not permit reconciliation');
      expect(destinationReconciliationBlockedCopy(binding, catalog({ destinations: [destination({ state: 'unavailable',
        code: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', risk_condition: null })] }), 'fresh'))
        .toContain('no alternate target');
      expect(destinationReconciliationBlockedCopy(binding, null, 'unavailable')).toContain('Refresh destination status');
      expect(sourceReleaseFailureCopy({ status: 503, code: 'BACKUP_DELIVERY_CONFIG_STALE' }, held))
        .toContain('destination configuration or availability changed');
      expect(isDestinationConfigurationRefusal('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED')).toBe(true);
      expect(isDestinationConfigurationRefusal('BACKUP_DELIVERY_RECONCILIATION_REQUIRED')).toBe(false);
    });

    it('keeps status, phase, risk, source, and byte copy distinct', () => {
      expect(attemptStatusCopy({ status: 'copying' })).toContain('Copying');
      expect(attemptStatusCopy({ status: 'verifying' })).toContain('Checking');
      expect(attemptStatusCopy({ status: 'verified' })).toContain('completion receipt');
      expect(attemptStatusCopy({ status: 'cancel-requested' })).toContain('waiting');
      expect(attemptStatusCopy({ status: 'cancelled' })).toContain('cancelled');
      expect(attemptStatusCopy({ status: 'failed' })).toContain('failed');
      expect(attemptStatusCopy({ status: 'completion-uncertain' })).toContain('may have published');
      expect(attemptStatusCopy({ status: 'reconciliation-required' })).toContain('Do not start another copy');
      expect(attemptStatusCopy(null)).toBe('');
      expect(attemptStatusCopy({ status: 'future-status' })).toContain('server is updating');
      expect(attemptPhaseCopy('copy-readback')).toContain('Reading back');
      expect(attemptPhaseCopy('future-phase')).toContain('current copy phase');
      expect(attemptIsUnresolved(attempt({ status: 'copying' }))).toBe(true);
      expect(attemptIsUnresolved(attempt({ status: 'verified', cancelAvailable: false }))).toBe(false);
      expect(attemptIsUnresolved(attempt({ status: 'failed', reconciliationRequired: true }))).toBe(true);
      expect(destinationRiskCopy('same-filesystem')).toContain('Same filesystem');
      expect(destinationRiskCopy(RISK)).toContain('share a device');
      expect(destinationRiskCopy('unknown')).toContain('unknown');
      expect(destinationRiskCopy(null)).toContain('Choose an available destination');
      expect(sourceStatusCopy('preparing', null)).toContain('not download it automatically');
      expect(sourceStatusCopy('unavailable', null)).toContain('Protected-profile');
      expect(sourceStatusCopy('empty', null)).toContain('Create & download keeps its existing behavior');
      expect(sourceStatusCopy('ready', source())).toContain('Managed ciphertext');
      expect(sourceStatusCopy('ready', source())).toContain('1.5 KiB');
      expect(sourceStatusCopy('ready', source({ encryption: 'plain' }))).toContain('Plain archive');
      expect(catalogStatusCopy(null, 'loading')).toContain('does not create');
      expect(catalogStatusCopy(null, 'unavailable')).toContain('No copy was started');
      expect(catalogStatusCopy(catalog({ state: 'disabled', enabled: false }))).toContain('Manual copy is off. Backup and restore are unaffected.');
      expect(catalogStatusCopy(catalog({ state: 'invalid-configuration' }))).toContain('invalid');
      expect(catalogStatusCopy(catalog({ state: 'reconciliation-required' }))).toContain('reconciliation');
      expect(catalogStatusCopy(catalog({ destinations: [] }))).toContain('No registered destinations');
      expect(catalogStatusCopy(catalog({ destinations: [destination({ state: 'unavailable' })] }))).toContain('No browser');
      expect(formatDestinationBytes(0)).toBe('0 bytes');
      expect(formatDestinationBytes(1024)).toContain('1 KiB');
      expect(formatDestinationBytes(BYTES)).toContain('bytes');
      expect(formatDestinationBytes(-1)).toBe('Unavailable');
    });

    it('renders only opaque destination IDs and public labels', () => {
      const select = document.createElement('select');
      renderDestinationOptions(document, select, [destination(), destination({ id: 'alternate', state: 'unavailable', label: 'Offline shelf' })]);
      expect([...select.options].map(option => [option.value, option.textContent, option.disabled])).toEqual([
        ['', 'Choose one registered destination', false],
        [DESTINATION_ID, 'Canopy reserve · Mounted · Available', false],
        ['alternate', 'Offline shelf · Mounted · Unavailable', true]
      ]);
      expect(select.textContent).not.toContain('/private');
      renderDestinationOptions(document, select, [destination({ kind: 'local' })]);
      expect(select.options[1].textContent).toContain('Local · Available');
    });
  });

  describe('C09 status failures never expose host detail', () => {
    it.each([
      [401, 'BACKUP_DELIVERY_AUTHORITY_REQUIRED', 'Owner session or permission changed'],
      [403, 'BACKUP_DELIVERY_AUTHORITY_REQUIRED', 'Owner session or permission changed'],
      [429, 'BACKUP_DELIVERY_IO_FAILED', 'too many requests'],
      [409, 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', 'source, destination configuration'],
      [503, 'BACKUP_DELIVERY_REVISION_STALE', 'source, destination configuration'],
      [503, 'BACKUP_DELIVERY_SOURCE_CHANGED', 'source, destination configuration'],
      [503, 'BACKUP_DELIVERY_IO_FAILED', 'server response could not be verified']
    ])('uses fixed catalog error copy for HTTP %s', async (status, code, copy) => {
      const h = createDestinationController({ fetchImpl: async () => jsonResponse({ code, error: 'I/O failed at /private/host/root' }, { ok: false, status }) });
      await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('unavailable'));
      expect(document.getElementById('backup-destination-status').textContent).toContain(copy);
      expect(document.body.textContent).not.toContain('/private/host/root');
      expect(h.fetch).toHaveBeenCalledTimes(1);
    });

    it('refuses malformed catalog JSON without showing a raw parser path', async () => {
      const h = createDestinationController({ fetchImpl: async () => ({ ok: true, status: 200,
        json: async () => { throw new Error('bad JSON in /private/registry.json'); } }) });
      await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('unavailable'));
      expect(document.getElementById('backup-destination-status').textContent).toContain('invalid');
      expect(document.body.textContent).not.toContain('/private/registry.json');
      expect(h.controller.model.catalog).toBeNull();
    });
  });

  describe('C09 source preparation reuses one existing selective-v2 producer', () => {
    it.each([
      [401, 'BACKUP_EXPORT_UNAVAILABLE', 'Owner session or permission changed'],
      [429, 'BACKUP_EXPORT_UNAVAILABLE', 'too many requests'],
      [507, 'BACKUP_EXPORT_DISK_FULL', 'No plaintext fallback was attempted'],
      [503, 'BACKUP_KEY_SELECTION_UNAVAILABLE', 'no plaintext fallback was attempted'],
      [503, 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE', 'no plaintext fallback was attempted'],
      [500, 'BACKUP_EXPORT_UNAVAILABLE', 'Refresh status before trying again']
    ])('keeps selective-export failure copy safe for HTTP %s / %s', async (status, code, copy) => {
      const h = createSelectiveController({ fetchImpl: async (path, init = {}) => {
        if (path === '/api/backup/export/options') return jsonResponse(selectiveOptions());
        if (path === '/api/backup/export/jobs' && init.method === 'POST') {
          return jsonResponse({ code, error: 'I/O error at /private/export.zip' }, { ok: false, status });
        }
        return jsonResponse({});
      } });
      await h.controller.load();
      await h.controller.start();
      expect(document.getElementById('backup-export-progress').textContent.toLowerCase()).toContain(copy.toLowerCase());
      expect(document.getElementById('backup-export-progress').textContent).not.toContain('/private/export.zip');
      expect(h.ctx.state.dataProtectionBusy).toBe(false);
    });

    it('prepares the existing plain or managed selection without browser download or per-target export', async () => {
      const requests = [];
      const h = createSelectiveController({ fetchImpl: async (path, init = {}) => {
        if (path === '/api/backup/export/options') return jsonResponse(selectiveOptions());
        if (path === '/api/backup/export/jobs' && init.method === 'POST') {
          const request = JSON.parse(init.body);
          requests.push(request);
          return jsonResponse(settledExportJob(request));
        }
        return jsonResponse({});
      } });
      await h.controller.load();
      document.getElementById('btn-prepare-backup-destination').click();
      await vi.waitFor(() => expect(h.onSettledDestinationSource).toHaveBeenCalledTimes(1));
      expect(requests).toHaveLength(1);
      expect(requests[0].format_version).toBe(2);
      expect(requests[0]).not.toHaveProperty('encryption');
      expect(h.onDestinationPreparationState.mock.calls).toEqual([['preparing']]);
      expect(h.onSettledDestinationSource).toHaveBeenCalledExactlyOnceWith({
        job_id: SOURCE_ID, sha256: SHA, bytes: BYTES, encryption: 'plain'
      }, expect.objectContaining({ terrariums: requests[0].terrariums, categories: requests[0].categories,
        selectionFingerprint: h.controller.currentSelectionFingerprint() }));
      expect(h.fetch.mock.calls.some(([path]) => /\/download$/.test(String(path)))).toBe(false);
      expect(h.fetch.mock.calls.filter(([path, init]) => path === '/api/backup/export/jobs' && init.method === 'POST')).toHaveLength(1);
      expect(document.getElementById('backup-export-progress').textContent).toContain('No browser download was started');
    });

    it('disables destination preparation for canonical sensor-history selections', async () => {
      const h = createSelectiveController({ sensorHistoryAvailable: true, sensorHistorySelected: true,
        fetchImpl: async path => path === '/api/backup/export/options' ? jsonResponse(selectiveOptions({ sensorHistoryAvailable: true, sensorHistorySelected: true })) : jsonResponse({}) });
      await h.controller.load();
      expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(true);
      expect(document.getElementById('backup-destination-preparation-help').textContent).toContain('separate recovery scope');
      await h.controller.prepareForDestination();
      expect(h.fetch.mock.calls.some(([path]) => path === '/api/backup/export/jobs')).toBe(false);
      expect(h.onSettledDestinationSource).not.toHaveBeenCalled();
    });

    it('explains an unresolved destination hold before another source is prepared', async () => {
      const h = createSelectiveController({ isDestinationPreparationBlocked: () => true,
        fetchImpl: async path => path === '/api/backup/export/options' ? jsonResponse(selectiveOptions()) : jsonResponse({}) });
      await h.controller.load();
      expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(true);
      expect(document.getElementById('backup-destination-preparation-help').textContent).toContain('earlier destination attempt is unresolved');
      await h.controller.prepareForDestination();
      expect(h.fetch.mock.calls.some(([path]) => path === '/api/backup/export/jobs')).toBe(false);
    });

    it('refuses source preparation when the destination lifecycle callback is unavailable', async () => {
      const h = createSelectiveController({ onDestinationPreparationState: null,
        fetchImpl: async path => path === '/api/backup/export/options' ? jsonResponse(selectiveOptions()) : jsonResponse({}) });
      await h.controller.load();
      await h.controller.prepareForDestination();
      expect(h.fetch.mock.calls.some(([path]) => path === '/api/backup/export/jobs')).toBe(false);
      expect(document.getElementById('backup-export-progress').textContent).toContain('workflow is unavailable');
    });

    it('does not start an export when source-preparation authority is lost at the button boundary', async () => {
      const preparationState = vi.fn(() => false);
      const h = createSelectiveController({ onDestinationPreparationState: preparationState,
        fetchImpl: async path => path === '/api/backup/export/options' ? jsonResponse(selectiveOptions()) : jsonResponse({}) });
      await h.controller.load();
      await h.controller.prepareForDestination();
      expect(preparationState).toHaveBeenCalledExactlyOnceWith('preparing');
      expect(h.fetch.mock.calls.some(([path]) => path === '/api/backup/export/jobs')).toBe(false);
      expect(h.ctx.state.dataProtectionBusy).toBe(false);
    });

    it('never attaches an unrelated active export when preparation receives 409', async () => {
      const h = createSelectiveController({ fetchImpl: async (path, init = {}) => {
        if (path === '/api/backup/export/options') return jsonResponse(selectiveOptions());
        if (path === '/api/backup/export/jobs' && init.method === 'POST') {
          return jsonResponse({ active_job_id: '60000000-0000-4000-8000-000000000001' }, { ok: false, status: 409 });
        }
        return jsonResponse({});
      } });
      await h.controller.load();
      await h.controller.prepareForDestination();
      expect(h.fetch.mock.calls.filter(([path]) => path === '/api/backup/export/jobs')).toHaveLength(1);
      expect(h.fetch.mock.calls.some(([path]) => String(path).includes('60000000-0000-4000-8000-000000000001'))).toBe(false);
      expect(h.onSettledDestinationSource).not.toHaveBeenCalled();
      expect(h.onDestinationPreparationState.mock.calls).toEqual([['preparing'], ['unavailable']]);
      expect(document.getElementById('backup-export-progress').textContent).toContain('No existing job was attached');
      expect(h.fetch.mock.calls.some(([path]) => /\/download$/.test(String(path)))).toBe(false);
    });

    it('keeps the existing Create & download action on its original request path', async () => {
      const h = createSelectiveController({ fetchImpl: async (path, init = {}) => {
        if (path === '/api/backup/export/options') return jsonResponse(selectiveOptions());
        if (path === '/api/backup/export/jobs' && init.method === 'POST') return jsonResponse(settledExportJob(JSON.parse(init.body)));
        if (/\/api\/backup\/export\/jobs\/[^/]+\/download$/.test(String(path))) {
          return { ok: false, status: 503, json: async () => { throw new Error('I/O failed at /private/export.zip'); } };
        }
        return jsonResponse({});
      } });
      await h.controller.load();
      document.getElementById('btn-download-backup').click();
      await vi.waitFor(() => expect(document.getElementById('backup-export-progress').textContent).toContain('Backup unavailable'));
      expect(h.fetch.mock.calls.filter(([path, init]) => path === '/api/backup/export/jobs' && init.method === 'POST')).toHaveLength(1);
      expect(h.fetch.mock.calls.some(([path]) => String(path).startsWith('/api/backup/deliveries'))).toBe(false);
      expect(h.onSettledDestinationSource).not.toHaveBeenCalled();
      expect(document.getElementById('backup-export-progress').textContent).not.toContain('/private/export.zip');
      expect(h.ctx.state.dataProtectionBusy).toBe(false);
    });

    it('refuses preparation when the export endpoint returns an unreadable error body', async () => {
      const h = createSelectiveController({ fetchImpl: async (path, init = {}) => {
        if (path === '/api/backup/export/options') return jsonResponse(selectiveOptions());
        if (path === '/api/backup/export/jobs' && init.method === 'POST') {
          return { ok: false, status: 500, json: async () => { throw new Error('private response body'); } };
        }
        return jsonResponse({});
      } });
      await h.controller.load();
      await h.controller.prepareForDestination();
      expect(document.getElementById('backup-export-progress').textContent).toContain('Backup unavailable');
      expect(document.getElementById('backup-export-progress').textContent).not.toContain('private response body');
      expect(h.onDestinationPreparationState.mock.calls).toEqual([['preparing'], ['unavailable']]);
      expect(h.onSettledDestinationSource).not.toHaveBeenCalled();
    });

    it('does not publish a source when the destination controller rejects the handoff', async () => {
      const h = createSelectiveController({ onSettledDestinationSource: vi.fn(() => false), fetchImpl: async (path, init = {}) => {
        if (path === '/api/backup/export/options') return jsonResponse(selectiveOptions());
        if (path === '/api/backup/export/jobs' && init.method === 'POST') {
          return jsonResponse(settledExportJob(JSON.parse(init.body)));
        }
        return jsonResponse({});
      } });
      await h.controller.load();
      await h.controller.prepareForDestination();
      expect(h.onDestinationPreparationState.mock.calls).toEqual([['preparing'], ['unavailable']]);
      expect(h.onSettledDestinationSource).toHaveBeenCalledTimes(1);
      expect(document.getElementById('backup-export-progress').textContent).toContain('did not accept this exact settled source');
      expect(h.fetch.mock.calls.some(([path]) => /\/download$/.test(String(path)))).toBe(false);
    });

    it('clears destination-source busy state when an in-flight producer is reset', async () => {
      let resolvePendingExport;
      const pending = new Promise(resolve => { resolvePendingExport = resolve; });
      let requestBody = null;
      const h = createSelectiveController({ fetchImpl: async (path, init = {}) => {
        if (path === '/api/backup/export/options') return jsonResponse(selectiveOptions());
        if (path === '/api/backup/export/jobs' && init.method === 'POST') {
          requestBody = JSON.parse(init.body);
          return pending;
        }
        return jsonResponse({});
      } });
      await h.controller.load();
      const preparation = h.controller.prepareForDestination();
      await vi.waitFor(() => expect(requestBody).not.toBeNull());
      expect(h.ctx.state.dataProtectionBusy).toBe(true);
      h.controller.reset();
      expect(h.ctx.state.dataProtectionBusy).toBe(false);
      resolvePendingExport(jsonResponse(settledExportJob(requestBody)));
      await preparation;
      expect(h.onSettledDestinationSource).not.toHaveBeenCalled();
      expect(h.ctx.state.dataProtectionBusy).toBe(false);
    });
  });
}
