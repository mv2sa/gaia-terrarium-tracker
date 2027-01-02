import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { showToast } from '../../public/app/core/ui-primitives.js';
import { currentRole } from '../../public/app/features/auth/role.js';
import { createSelectiveExportController } from '../../public/app/features/backup-restore/selective-export.js';
import { exportProgress } from '../../public/app/features/backup-restore/selective-view.js';
import { createBackupDestinationsController } from '../../public/app/features/backup-restore/destinations.js';
import { catalogStatusCopy, formatDestinationCopyLabel, sourceStatusCopy } from '../../public/app/features/backup-restore/destinations-view.js';
import { createBackupKeyOwnerWorkflow } from '../../public/app/features/backup-restore/owner-workflow.js';
import {
  ATTEMPT_ID, BYTES, CONFIG_REVISION, DESTINATION_ID, IDEMPOTENCY_KEY, RISK, SHA, SOURCE_ID,
  attempt, catalog, cleanupDestinationsTest, createDestinationController, destination,
  flushDestinationMicrotasks, installDestinationCrypto, jsonResponse, mountDestinationDom, ownerState,
  registerDestinationDisposer, source
} from './backup-destinations-test-fixtures.js';

const html14 = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const MODEL_ID = '10000000-0000-4000-8000-000000000001';
const KEY_ID = '20000000-0000-4000-8000-000000000001';
const FINGERPRINT = 'a'.repeat(64);
const MANAGED_SELECTION = Object.freeze({
  mode: 'managed-key',
  modelId: MODEL_ID,
  keyId: KEY_ID,
  fingerprint: FINGERPRINT,
  expectedRevision: 5
});

function selectiveMetadata() {
  return {
    format_version: 2,
    terrariums: [
      { id: 'east', name: 'East enclosure', role: 'animal' },
      { id: 'west', name: 'West enclosure', role: 'animal' }
    ],
    categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'].map(id => ({
      id,
      label: id,
      mandatory: id === 'core',
      available: id !== 'sensor_authority',
      selected_by_default: id !== 'sensor_authority'
    })),
    limits: { max_entries: 5000, max_entry_bytes: 52428800, max_total_bytes: 536870912 }
  };
}

function readyJob(overrides = {}) {
  return {
    job_id: SOURCE_ID,
    status: 'ready',
    phase: 'ready',
    archive_scope: 'selective',
    selection: { terrariums: ['east'], categories: ['core', 'observations', 'uploads'] },
    categories: [{ id: 'core', status: 'included' }],
    sha256: SHA,
    bytes: { archive: BYTES },
    files: [],
    ...overrides
  };
}

function mockZipDownload(fetchMock, shaHeader = SHA) {
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    blob: async () => new Blob([new Uint8Array(BYTES)]),
    headers: {
      get: name => {
        const lower = String(name).toLowerCase();
        if (lower === 'content-disposition') return 'attachment; filename="backup.zip"';
        if (lower === 'x-backup-sha256') return shaHeader;
        return null;
      }
    }
  });
  window.URL.createObjectURL = vi.fn(() => 'blob:w1b-zip');
  window.URL.revokeObjectURL = vi.fn();
  return vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
}

function mountSelectiveWithDestinations({
  state = ownerState(),
  toast = vi.fn(),
  exportFetchImpl,
  destinationFetchImpl = async () => jsonResponse(catalog()),
  managedSelection = () => null,
  managedSummary = () => null
} = {}) {
  const mounted = mountDestinationDom({ state });
  const destinationFetch = vi.fn(destinationFetchImpl);
  const exportFetch = vi.fn(exportFetchImpl || (async path => path === '/api/backup/export/options'
    ? jsonResponse(selectiveMetadata())
    : jsonResponse({})));
  let selective;
  const destinations = createBackupDestinationsController(mounted.ctx, {
    document,
    window,
    currentRole,
    fetch: destinationFetch,
    isExperimentalEnabled: () => true,
    pollIntervalMs: 0,
    getSelectionFingerprint: () => selective?.currentSelectionFingerprint(),
    onStateChange: () => selective?.sync()
  });
  registerDestinationDisposer(destinations.bind());
  selective = createSelectiveExportController(mounted.ctx, {
    document,
    window,
    currentRole,
    fetch: exportFetch,
    isExperimentalEnabled: () => true,
    showToast: toast,
    isRestoreActive: () => false,
    syncRestore: vi.fn(),
    navigateProtectedProfile: vi.fn(),
    getManagedSelection: managedSelection,
    getManagedSelectionSummary: managedSummary,
    isDestinationPreparationBlocked: () => destinations.isSourcePreparationBlocked() !== false,
    getDestinationPreparationState: () => destinations.getSourcePreparationState(),
    onSelectionChanged: change => destinations.selectionChanged(change),
    onDestinationPreparationState: nextState => nextState === 'preparing'
      ? destinations.beginSourcePreparation() === true
      : (destinations.failSourcePreparation(), true),
    onSettledDestinationSource: (src, scope) => destinations.setSource(src, scope)
  });
  registerDestinationDisposer(selective.bind());
  return { ...mounted, destinations, selective, destinationFetch, exportFetch };
}

afterEach(() => {
  cleanupDestinationsTest();
  appState.retentionWriteBusy = false;
  appState.auth = { role: null };
});

describe('MS-02 · never attach unrequested jobs and verify accepted/ready job before download', () => {
  it('refuses 409 BACKUP_EXPORT_JOB_ACTIVE without polling or downloading, preserves choices, and uses exact conflict copy', async () => {
    const h = mountSelectiveWithDestinations();
    await h.selective.load();
    document.querySelector('[data-backup-terrarium="west"]').click();
    document.querySelector('[data-backup-category="reports"]').click();
    document.querySelector('[data-backup-category="sensor_cache"]').click();

    h.exportFetch.mockResolvedValueOnce(jsonResponse({
      code: 'BACKUP_EXPORT_JOB_ACTIVE',
      error: 'Another backup is running. Try again when it finishes.',
      active_job_id: '90000000-0000-4000-8000-000000000099'
    }, { ok: false, status: 409 }));

    await h.selective.start();

    expect(h.exportFetch.mock.calls.filter(([url]) => String(url).includes('90000000-0000-4000-8000-000000000099'))).toHaveLength(0);
    expect(h.exportFetch.mock.calls.some(([url]) => /\/download$/.test(String(url)))).toBe(false);
    expect(document.getElementById('backup-export-progress').textContent).toContain('Another backup is running. Try again when it finishes.');
    expect([...h.selective.model.terrariums]).toEqual(['east']);
    expect(h.selective.model.categories.has('observations')).toBe(true);
    expect(h.selective.model.categories.has('uploads')).toBe(true);
    expect(h.selective.model.categories.has('reports')).toBe(false);
  });

  it.each([
    ['different job_id', { job_id: '90000000-0000-4000-8000-000000000077' }, false],
    ['protected archive_scope', { archive_scope: 'protected_resident_profile' }, false],
    ['missing archive_scope', { archive_scope: undefined }, false],
    ['different enclosure set', { selection: { terrariums: ['west'], categories: ['core', 'observations', 'uploads'] } }, false],
    ['different category set', { selection: { terrariums: ['east'], categories: ['core'] } }, false],
    ['duplicate category conceals an omission', { selection: { terrariums: ['east'], categories: ['core', 'uploads', 'uploads'] } }, false],
    ['missing archive digest', { sha256: undefined }, false],
    ['managed job returned for plain request', { encryption: MANAGED_SELECTION }, false],
    ['plain job returned for managed request', { encryption: null }, true],
    ['wrong managed keyId', { encryption: { ...MANAGED_SELECTION, keyId: '20000000-0000-4000-8000-000000000099' } }, true],
    ['wrong managed expectedRevision', { encryption: { ...MANAGED_SELECTION, expectedRevision: 6 } }, true]
  ])('refuses download when ready job mismatches request (%s)', async (_label, overrides, requestManaged) => {
    const h = mountSelectiveWithDestinations({
      managedSelection: () => (requestManaged ? MANAGED_SELECTION : null),
      managedSummary: () => (requestManaged ? { generation: 1, fingerprint: FINGERPRINT, expectedRevision: 5 } : null)
    });
    await h.selective.load();
    document.querySelector('[data-backup-terrarium="west"]').click();
    document.querySelector('[data-backup-category="reports"]').click();
    document.querySelector('[data-backup-category="sensor_cache"]').click();
    if (requestManaged) {
      const radio = document.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const accepted = {
      job_id: SOURCE_ID,
      status: 'queued',
      phase: 'queued',
      archive_scope: 'selective',
      selection: { terrariums: ['east'], categories: ['core', 'observations', 'uploads'] },
      ...(requestManaged ? { encryption: MANAGED_SELECTION } : {})
    };
    const ready = readyJob({
      ...(requestManaged ? { encryption: MANAGED_SELECTION } : {}),
      ...overrides
    });
    vi.useFakeTimers();
    h.exportFetch
      .mockResolvedValueOnce(jsonResponse(accepted, { ok: true, status: 202 }))
      .mockResolvedValueOnce(jsonResponse(ready));

    const run = h.selective.start();
    await vi.advanceTimersByTimeAsync(750);
    await run;

    expect(h.exportFetch.mock.calls.some(([url]) => /\/download$/.test(String(url)))).toBe(false);
    expect(document.getElementById('backup-export-progress').textContent).not.toContain('Download started');
    expect(document.getElementById('backup-export-progress').classList.contains('backup-status-error')).toBe(true);
    vi.useRealTimers();
  });

  it('refuses accepted POST responses whose archive_scope or selection mismatches before polling', async () => {
    const h = mountSelectiveWithDestinations();
    await h.selective.load();
    document.querySelector('[data-backup-terrarium="west"]').click();

    for (const badAccepted of [
      { job_id: SOURCE_ID, status: 'queued', phase: 'queued', archive_scope: 'protected_resident_profile' },
      { job_id: SOURCE_ID, status: 'queued', phase: 'queued', archive_scope: 'selective', selection: { terrariums: ['west'], categories: ['core'] } }
    ]) {
      h.exportFetch.mockResolvedValueOnce(jsonResponse(badAccepted, { ok: true, status: 202 }));
      await h.selective.start();
      expect(h.exportFetch.mock.calls.some(([url]) => /\/download$/.test(String(url)))).toBe(false);
      expect(document.getElementById('backup-export-progress').classList.contains('backup-status-error')).toBe(true);
    }
  });

  it.each(['f'.repeat(64), null])('refuses a mismatched or missing X-Backup-SHA256 header (%s)', async digest => {
    const h = mountSelectiveWithDestinations();
    await h.selective.load();
    document.querySelector('[data-backup-terrarium="west"]').click();
    document.querySelector('[data-backup-category="reports"]').click();
    document.querySelector('[data-backup-category="sensor_cache"]').click();
    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob()));
    const clickSpy = mockZipDownload(h.exportFetch, digest);

    await h.selective.start();

    expect(clickSpy).not.toHaveBeenCalled();
    expect(document.getElementById('backup-export-progress').textContent).not.toContain('Download started');
    expect(document.getElementById('backup-export-progress').classList.contains('backup-status-error')).toBe(true);
  });
});

describe('MS-12 · honest encryption receipt for managed and plain exports', () => {
  it('formats managed encrypted completion receipt without claiming unencrypted and instructs keeping the recovery file', () => {
    const managedText = exportProgress(readyJob({ encryption: MANAGED_SELECTION }), true);
    expect(managedText).toContain('Download started');
    expect(managedText.toLowerCase()).not.toContain('unencrypted');
    expect(managedText).toMatch(/encrypted/i);
    expect(managedText).toMatch(/recovery file/i);

    const plainText = exportProgress(readyJob(), true);
    expect(plainText).toContain('Download started');
    expect(plainText).toMatch(/unencrypted/i);
    expect(plainText).toMatch(/anyone with the ZIP can read it/i);
  });

  it('shows the verified encrypted receipt after a managed download', async () => {
    const h = mountSelectiveWithDestinations({
      managedSelection: () => MANAGED_SELECTION,
      managedSummary: () => ({ generation: 2, fingerprint: FINGERPRINT, expectedRevision: 5 })
    });
    await h.selective.load();
    document.querySelector('[data-backup-terrarium="west"]').click();
    document.querySelector('[data-backup-category="reports"]').click();
    document.querySelector('[data-backup-category="sensor_cache"]').click();
    const radio = document.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
    radio.checked = true;
    radio.dispatchEvent(new Event('change', { bubbles: true }));

    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob({ encryption: MANAGED_SELECTION })));
    mockZipDownload(h.exportFetch);
    await h.selective.start();

    const progressText = document.getElementById('backup-export-progress').textContent;
    expect(progressText).toContain('Download started');
    expect(progressText.toLowerCase()).not.toContain('unencrypted');
    expect(progressText).toMatch(/recovery file/i);
  });
});

describe('MS-14 · honest destination preparation reason states (clean install, checking, disabled, busy, unresolved)', () => {
  it.each(['initial', 'refresh', 'unlisted hold'])('blocks preparation until the live catalog rules out holds (%s)', async phase => {
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    const h = mountSelectiveWithDestinations({ destinationFetchImpl: () => phase === 'initial' ? pending : jsonResponse(catalog()) });
    await h.selective.load();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe(phase === 'initial' ? 'loading' : 'fresh'));
    if (phase !== 'initial') {
      h.destinationFetch.mockReturnValueOnce(pending);
      void h.destinations.loadCatalog();
    }
    const button = document.getElementById('btn-prepare-backup-destination');
    expect(button.disabled).toBe(true);
    expect(h.destinations.beginSourcePreparation()).toBe(false);
    await h.selective.prepareForDestination();
    const held = attempt({ status: 'completion-uncertain', reconciliationRequired: true, cancelAvailable: false });
    resolve(jsonResponse(catalog({ state: 'reconciliation-required', attempts: phase === 'unlisted hold' ? [] : [held] })));
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    expect(button.disabled).toBe(true);
    expect(h.destinations.beginSourcePreparation()).toBe(false);
    expect(h.exportFetch.mock.calls.some(([, init]) => init.method === 'POST')).toBe(false);
  });

  it('does not claim an unresolved attempt on a clean install with Local Auth disabled', async () => {
    const h = mountSelectiveWithDestinations({
      state: ownerState({ auth: { enabled: false, authenticated: false, role: 'owner', userId: null } })
    });
    await h.selective.load();
    expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(true);
    const helpText = document.getElementById('backup-destination-preparation-help').textContent;
    expect(helpText).not.toContain('unresolved');
    expect(helpText).not.toContain('earlier destination attempt');
  });

  it('distinguishes disabled manual copy (TB-73 / TB-74) from an unresolved attempt', async () => {
    const h = mountSelectiveWithDestinations({
      destinationFetchImpl: async () => jsonResponse(catalog({ state: 'disabled', enabled: false, destinations: [] }))
    });
    await h.selective.load();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(true);
    expect(document.getElementById('backup-destination-preparation-help').textContent)
      .toContain('Manual copy is off. Backup and restore are unaffected.');
    expect(document.getElementById('backup-destination-source-status').textContent)
      .not.toContain('Prepare one above');
  });

  it('distinguishes an actively running copy (busy) from an earlier unresolved attempt', async () => {
    installDestinationCrypto();
    let resolveCopy;
    const pendingCopy = new Promise(resolve => { resolveCopy = resolve; });
    const h = mountSelectiveWithDestinations({
      destinationFetchImpl: async (url, init = {}) => {
        if (String(url).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
        if (url === '/api/backup/deliveries' && init.method === 'POST') return pendingCopy;
        return jsonResponse({});
      }
    });
    await h.selective.load();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    expect(h.destinations.beginSourcePreparation()).toBe(true);
    h.destinations.setSource(source(), { ...source(), selectionFingerprint: h.selective.currentSelectionFingerprint() });
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    const select = document.getElementById('backup-destination-select');
    select.value = DESTINATION_ID;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const ack = document.getElementById('backup-destination-risk-ack');
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));

    const copyRun = h.destinations.copy();
    expect(h.destinations.getSourcePreparationState()).toEqual({ blocked: true, reason: 'busy' });
    expect(document.getElementById('backup-destination-preparation-help').textContent).not.toContain('earlier destination attempt is unresolved');
    expect(document.getElementById('backup-destination-preparation-help').textContent).toMatch(/in progress/i);

    resolveCopy(jsonResponse(attempt({ status: 'verified', cancelAvailable: false })));
    await copyRun;
  });

  it('renders distinct preparation help and blocked notices for checking, retention-busy, invalid-configuration, inactive, and unresolved states', async () => {
    const mounted = mountDestinationDom({ state: ownerState() });
    let stateValue = { blocked: true, reason: 'checking' };
    const fetchMock = vi.fn(async () => jsonResponse(selectiveMetadata()));
    const sel = createSelectiveExportController(mounted.ctx, {
      document, window, currentRole, fetch: fetchMock, isExperimentalEnabled: () => true,
      showToast: vi.fn(), isRestoreActive: () => false, syncRestore: vi.fn(),
      navigateProtectedProfile: vi.fn(), getManagedSelection: () => null, getManagedSelectionSummary: () => null,
      getDestinationPreparationState: () => stateValue
    });
    registerDestinationDisposer(sel.bind());
    await sel.load();
    const cases = [
      [{ blocked: true, reason: 'checking' }, 'Checking registered destinations'],
      [{ blocked: true, reason: 'retention-busy' }, 'Wait for retention'],
      [{ blocked: true, reason: 'invalid-configuration' }, 'configuration is invalid'],
      [{ blocked: true, reason: 'inactive' }, 'Open Data & Support'],
      [{ blocked: true, reason: 'unresolved-attempt' }, 'earlier destination attempt is unresolved']
    ];
    for (const [next, expected] of cases) {
      stateValue = next;
      sel.sync();
      expect(document.getElementById('backup-destination-preparation-help').textContent).toContain(expected);
    }

    // Also verify beginSourcePreparation notices on destinations controller across blocked reasons
    const d1 = createDestinationController({
      fetchImpl: async () => jsonResponse(catalog({ state: 'invalid-configuration', destinations: [] }))
    });
    await vi.waitFor(() => expect(d1.controller.model.catalogFreshness).toBe('fresh'));
    expect(d1.controller.beginSourcePreparation()).toBe(false);
    expect(d1.controller.model.notice).toContain('configuration is invalid');
    d1.ctx.state.retentionWriteBusy = true;
    expect(d1.controller.beginSourcePreparation()).toBe(false);
    expect(d1.controller.model.notice).toContain('Wait for retention');
  });
});

describe('MS-59 · frozen source naming, obsolete selection invalidation, and changed risk re-confirmation', () => {
  it('publishes a single live result through real destination attachment, retry and selection', async () => {
    const h = mountSelectiveWithDestinations({ toast: showToast });
    await h.selective.load();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    const byId = id => document.getElementById(`backup-${id}`);
    const progress = byId('export-progress'), summary = byId('destination-source-status');
    const messages = [];
    const observer = new MutationObserver(records => {
      for (const change of records) {
        if (!change.target.matches('[role=status], [aria-live=polite]')) continue;
        for (const node of change.addedNodes) messages.push(node.textContent);
      }
    });
    for (const el of [progress, summary]) observer.observe(el, { childList: true });
    try {
      h.exportFetch.mockResolvedValueOnce(jsonResponse({}, { ok: false }));
      await h.selective.prepareForDestination();
      expect(progress.textContent).toContain('Backup unavailable');
      expect(document.querySelector('.toast.error').getAttribute('aria-hidden')).toBe('true');
      await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
      await prepareEastAndAcknowledge(h);
      expect(summary.textContent).toContain('Ready to copy · East enclosure');
      expect(byId('destination-source-hash').textContent).toBe(SHA);
      expect(progress.textContent).toContain('No browser download was started');
      expect(document.querySelector('.toast.success').getAttribute('aria-hidden')).toBe('true');
      expect(byId('destination-copy').disabled).toBe(false);
      document.querySelector('[data-backup-terrarium="west"]').click();
      await flushDestinationMicrotasks();
      expect(byId('destination-copy').disabled).toBe(true);
      expect(byId('destination-risk-ack').checked).toBe(false);
      expect(summary.textContent).not.toContain('Ready to copy');
      expect(h.destinationFetch.mock.calls.some(([url]) => url.includes('/deliveries'))).toBe(false);
      expect(messages.filter(text => /Ready to (download|copy)|Source ready/.test(text))).toEqual([expect.stringContaining('Source ready')]);
    } finally { observer.disconnect(); }
  });
  async function prepareEastAndAcknowledge(h, encryption) {
    await h.selective.load();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    document.querySelector('[data-backup-terrarium="west"]').click();
    document.querySelector('[data-backup-category="reports"]').click();
    document.querySelector('[data-backup-category="sensor_cache"]').click();
    if (encryption) document.querySelector('[name="backup-encryption-mode"][value="managed-key"]').click();
    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob({ encryption })));
    await h.selective.prepareForDestination();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    const select = document.getElementById('backup-destination-select');
    select.value = DESTINATION_ID;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const ack = document.getElementById('backup-destination-risk-ack');
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));
  }

  it.each(['revision', 'key', 'unavailable', 'reload', 'registry'])(
    'non-form changes invalidate an acknowledged source even after switching back (%s)', async kind => {
      let key = MANAGED_SELECTION;
      const h = mountSelectiveWithDestinations({ managedSelection: () => key,
        managedSummary: () => key && { generation: 1, fingerprint: key.fingerprint, expectedRevision: key.expectedRevision } });
      await prepareEastAndAcknowledge(h, MANAGED_SELECTION);
      const copy = document.getElementById('backup-destination-copy');
      expect(copy.disabled).toBe(false);
      if (kind === 'reload' || kind === 'registry') {
        const choices = selectiveMetadata();
        for (const category of choices.categories) {
          if (['reports', 'sensor_cache'].includes(category.id)) category.selected_by_default = false;
        }
        h.exportFetch.mockResolvedValueOnce(jsonResponse(choices));
        if (kind === 'registry') { h.ctx.state.terrariumsRegistry = []; h.selective.sync(); }
        await h.selective.load();
        document.querySelector('[data-backup-terrarium="west"]').click();
      } else {
        key = { revision: { ...key, expectedRevision: 6 }, key: { ...key, keyId: MODEL_ID }, unavailable: null }[kind];
        h.selective.sync();
        key = MANAGED_SELECTION;
        h.selective.sync();
      }
      expect(copy.disabled).toBe(true);
      expect(h.destinations.model.source).toBeNull();
      expect(document.getElementById('backup-destination-risk-ack').checked).toBe(false);
      await h.destinations.copy();
      expect(h.destinationFetch.mock.calls.some(([, init]) => init.method === 'POST')).toBe(false);
    });

  it.each(['download', 'prepare'])('locks both encryption choices through a managed %s', async action => {
    const h = mountSelectiveWithDestinations({ managedSelection: () => MANAGED_SELECTION,
      managedSummary: () => ({ generation: 1, fingerprint: FINGERPRINT, expectedRevision: 5 }) });
    await prepareEastAndAcknowledge(h, MANAGED_SELECTION);
    let complete;
    h.exportFetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const operation = h.selective.start({ forDestination: action === 'prepare' });
    const plain = document.querySelector('[name="backup-encryption-mode"][value="plain"]');
    const managed = document.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
    expect(plain.matches(':disabled')).toBe(true);
    expect(managed.matches(':disabled')).toBe(true);
    plain.click();
    expect(managed.checked).toBe(true);
    complete(jsonResponse({ code: 'BACKUP_EXPORT_JOB_ACTIVE' }, { status: 409, ok: false }));
    await operation;
    expect(plain.matches(':disabled')).toBe(false);
    expect(managed.checked).toBe(true);
  });

  it.each(['registry', 'key'])('a %s change during preparation discards the late result and allows a new preparation', async kind => {
    let key = MANAGED_SELECTION;
    const h = mountSelectiveWithDestinations({ managedSelection: () => key,
      managedSummary: () => key && { generation: 1, fingerprint: key.fingerprint, expectedRevision: key.expectedRevision } });
    await prepareEastAndAcknowledge(h, key);
    let finish;
    h.exportFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = h.selective.prepareForDestination();
    expect(h.destinations.model.sourceState).toBe('preparing');
    expect(document.getElementById('backup-destination-preparation-help').textContent).toContain('No destination copy has started');
    if (kind === 'registry') h.ctx.state.terrariumsRegistry = [];
    else key = null;
    h.selective.sync();
    key = MANAGED_SELECTION;
    h.selective.sync();
    finish(jsonResponse(readyJob({ encryption: key })));
    await pending;
    expect(h.destinations.model.source).toBeNull();
    expect(h.destinations.model.sourceState).not.toBe('preparing');
    await h.selective.load();
    await vi.waitFor(() => expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(false));
    expect(document.getElementById('btn-prepare-backup-destination').textContent).not.toContain('Preparing source');
    expect(h.destinations.beginSourcePreparation()).toBe(true);
  });

  it('managed status loss clears the next Copy, not the unanswered delivery key', async () => {
    installDestinationCrypto();
    let key = MANAGED_SELECTION;
    const h = mountSelectiveWithDestinations({ managedSelection: () => key,
      managedSummary: () => key && { generation: 1, fingerprint: key.fingerprint, expectedRevision: key.expectedRevision } });
    await prepareEastAndAcknowledge(h, key);
    h.destinationFetch.mockRejectedValueOnce(new Error('Lost reply'));
    await h.destinations.copy();
    const original = h.destinations.model.requestBinding;
    key = null;
    h.selective.sync();
    expect(h.destinations.model.source).toBeNull();
    expect(h.destinations.model.requestBinding).toEqual(original);
    key = MANAGED_SELECTION;
    h.selective.sync();
    h.destinationFetch.mockResolvedValueOnce(jsonResponse(attempt({ status: 'verified', cancelAvailable: false })));
    await h.destinations.reconcile();
    expect(JSON.parse(h.destinationFetch.mock.calls.at(-1)[1].body)).toEqual(original);
    expect(h.destinations.model.currentAttempt.status).toBe('verified');
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
  });

  it.each(['ready', 'expired', 'offline'])('a late %s catalog for a discarded source cannot strand Refresh', async outcome => {
    const h = mountSelectiveWithDestinations();
    await prepareEastAndAcknowledge(h);
    let finish;
    h.destinationFetch.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'offline' ? reject(new Error('Offline')) : resolve(outcome === 'expired'
        ? jsonResponse({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' }, { ok: false, status: 409 })
        : jsonResponse(catalog({ state: 'disabled', enabled: false, destinations: [] })));
    }));
    const pending = h.destinations.loadCatalog();
    const refresh = document.getElementById('backup-destinations-refresh');
    expect(refresh.disabled).toBe(true);
    document.querySelector('[data-backup-terrarium="west"]').click();
    finish();
    await pending;
    await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    expect(h.destinations.model.source).toBeNull();
    expect(h.destinations.model.catalogFreshness).not.toBe('unavailable');
    expect(document.getElementById('backup-destination-status').textContent).not.toMatch(/expired|could not be checked/i);
    refresh.click();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    expect(h.destinationFetch.mock.calls.at(-1)[0]).toBe('/api/backup/destinations');
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
  });

  it.each(['in flight', 'lost response'])('a scope round trip keeps only the original delivery binding (%s)', async phase => {
    installDestinationCrypto();
    const h = mountSelectiveWithDestinations();
    await prepareEastAndAcknowledge(h);
    let finish;
    const observed = [];
    const accepted = binding => jsonResponse(attempt({ status: 'verified', cancelAvailable: false,
      idempotencyKey: binding.idempotency_key, sourceRecord: source({ encryption: 'plain' }) }));
    h.destinationFetch.mockImplementationOnce((_url, init) => new Promise((resolve, reject) => {
      observed.push(JSON.parse(init.body));
      finish = () => phase === 'in flight' ? resolve(accepted(observed[0])) : reject(new Error('Lost response'));
    }));
    const pending = h.destinations.copy();
    const original = h.destinations.model.requestBinding;
    if (phase === 'lost response') { finish(); await pending; }
    const west = document.querySelector('[data-backup-terrarium="west"]');
    west.click(); west.click();
    if (phase === 'in flight') { finish(); await pending; }
    else {
      h.destinationFetch.mockImplementationOnce(async (_url, init) => {
        observed.push(JSON.parse(init.body));
        return accepted(observed[1]);
      });
      await h.destinations.reconcile();
    }
    expect(observed).toEqual(phase === 'in flight' ? [original] : [original, original]);
    expect(h.destinations.model.currentAttempt?.status).toBe('verified');
    expect(document.getElementById('backup-destination-risk-ack').checked).toBe(false);
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
    expect(h.destinations.model.source).toBeNull();
    expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(false);
  });

  it.each(['reply', 'catalog'])('a separate download keeps the original delivery encryption check on a late %s', async channel => {
    installDestinationCrypto();
    const h = mountSelectiveWithDestinations();
    await prepareEastAndAcknowledge(h);
    let finish;
    h.destinationFetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = h.destinations.copy();
    const original = h.destinations.model.requestBinding;
    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob()));
    mockZipDownload(h.exportFetch);
    await h.selective.start();
    expect(h.destinations.model.source).toBeNull();
    const wrong = attempt({ status: 'verified', cancelAvailable: false, sourceRecord: source({ encryption: 'managed' }) });
    finish(channel === 'reply' ? jsonResponse(wrong) : jsonResponse({}, { status: 502, ok: false }));
    await pending;
    if (channel === 'catalog') {
      h.destinationFetch.mockResolvedValueOnce(jsonResponse(catalog({ attempts: [wrong] })));
      await h.destinations.loadCatalog();
    }
    expect(h.destinations.model.currentAttempt).toBeNull();
    expect(h.destinations.model.requestBinding).toEqual(original);
    expect(h.destinations.model.submissionUncertain).toBe(true);
    expect(document.getElementById('backup-destination-attempt-receipt').textContent).toContain('No receipt');
    await h.destinations.loadCatalog();
    h.destinationFetch.mockResolvedValueOnce(jsonResponse({ ...wrong, source: source({ encryption: 'plain' }) }));
    await h.destinations.reconcile();
    expect(JSON.parse(h.destinationFetch.mock.calls.at(-1)[1].body)).toEqual(original);
    expect(h.destinations.model.currentAttempt?.status).toBe('verified');
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
  });

  it('names the frozen source on the Copy control and invalidates prepared East when scope, category, encryption, or a West download occurs', async () => {
    const h = mountSelectiveWithDestinations({
      managedSelection: () => MANAGED_SELECTION,
      managedSummary: () => ({ generation: 1, fingerprint: FINGERPRINT, expectedRevision: 5 })
    });
    await prepareEastAndAcknowledge(h);

    expect(document.getElementById('backup-destination-source-status').textContent).toContain('East enclosure');
    expect(document.getElementById('backup-destination-copy').textContent).toContain('East enclosure');
    expect(document.getElementById('backup-destination-copy').disabled).toBe(false);

    // 1. Scope change (check West) invalidates prepared East source and clears acknowledgement
    document.querySelector('[data-backup-terrarium="west"]').click();
    expect(h.destinations.model.source).toBeNull();
    expect(document.getElementById('backup-destination-risk-ack').checked).toBe(false);
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);

    // 2. Re-prepare East, then change category -> invalidates
    document.querySelector('[data-backup-terrarium="west"]').click();
    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob()));
    await h.selective.prepareForDestination();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    expect(h.destinations.model.source).not.toBeNull();
    document.querySelector('[data-backup-category="uploads"]').click();
    expect(h.destinations.model.source).toBeNull();
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);

    // 3. Re-prepare East (core+observations), then switch encryption -> invalidates
    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob({ selection: { terrariums: ['east'], categories: ['core', 'observations'] } })));
    await h.selective.prepareForDestination();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    expect(h.destinations.model.source).not.toBeNull();
    const managedRadio = document.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
    managedRadio.checked = true;
    managedRadio.dispatchEvent(new Event('change', { bubbles: true }));
    expect(h.destinations.model.source).toBeNull();

    // 4. Re-prepare East (managed), then start Create & download -> invalidates prepared source
    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob({
      selection: { terrariums: ['east'], categories: ['core', 'observations'] },
      encryption: MANAGED_SELECTION
    })));
    await h.selective.prepareForDestination();
    await vi.waitFor(() => expect(h.destinations.model.catalogFreshness).toBe('fresh'));
    expect(h.destinations.model.source).not.toBeNull();
    h.exportFetch.mockResolvedValueOnce(jsonResponse(readyJob({
      selection: { terrariums: ['east'], categories: ['core', 'observations'] },
      encryption: MANAGED_SELECTION
    })));
    mockZipDownload(h.exportFetch);
    await h.selective.start();
    expect(h.destinations.model.source).toBeNull();
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
  });

  it('requires fresh acknowledgement when a destination risk_condition changes under the same config_revision', async () => {
    let riskCondition = 'unknown';
    const h = createDestinationController({
      fetchImpl: async () => jsonResponse(catalog({
        destinations: [destination({ risk_condition: riskCondition })]
      }))
    });
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
    expect(h.controller.beginSourcePreparation()).toBe(true);
    h.controller.setSource(source());
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));

    const select = document.getElementById('backup-destination-select');
    select.value = DESTINATION_ID;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const ack = document.getElementById('backup-destination-risk-ack');
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.getElementById('backup-destination-copy').disabled).toBe(false);

    // Same config_revision, destination still available, but filesystem relationship changed!
    riskCondition = 'same-filesystem';
    await h.controller.loadCatalog();
    expect(h.controller.model.acknowledgedRisk).toBe(false);
    expect(ack.checked).toBe(false);
    expect(document.getElementById('backup-destination-copy').disabled).toBe(true);
    expect(document.getElementById('backup-destination-status').textContent).toMatch(/relationship changed/i);
    expect(await h.controller.copy()).toBeNull();
  });
});

describe('MS-60 · per-attempt receipts, two holds sharing a source and expired source refresh', () => {
  it('clears a prior verified receipt when a new attempt loses its response and allows reconciling the new attempt', async () => {
    installDestinationCrypto();
    const SECOND_IDEMPOTENCY_KEY = '30000000-0000-4000-8000-000000000012';
    const SECOND_ATTEMPT_ID = '20000000-0000-4000-8000-000000000012';
    const SECOND_DEST = destination({ id: 'second-reserve', label: 'Second reserve' });
    let nextUuid = 0;
    window.crypto.randomUUID = vi.fn(() => (++nextUuid === 1 ? IDEMPOTENCY_KEY : SECOND_IDEMPOTENCY_KEY));
    let deliveryCalls = 0;
    const postedBodies = [];
    const h = createDestinationController({
      fetchImpl: async (url, init = {}) => {
        if (String(url).startsWith('/api/backup/destinations')) {
          return jsonResponse(catalog({ destinations: [destination(), SECOND_DEST] }));
        }
        if (url === '/api/backup/deliveries' && init.method === 'POST') {
          deliveryCalls++;
          postedBodies.push(JSON.parse(init.body));
          if (deliveryCalls === 1) return jsonResponse(attempt({ status: 'verified', cancelAvailable: false }));
          if (deliveryCalls === 2) throw new Error('network dropped before response');
          return jsonResponse(attempt({
            status: 'verified',
            attemptId: SECOND_ATTEMPT_ID,
            idempotencyKey: SECOND_IDEMPOTENCY_KEY,
            destinationRecord: { ...SECOND_DEST, config_revision: CONFIG_REVISION },
            cancelAvailable: false
          }));
        }
        return jsonResponse({});
      }
    });
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
    expect(h.controller.beginSourcePreparation()).toBe(true);
    h.controller.setSource(source());
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));

    // First attempt succeeds and records a verified receipt
    const select = document.getElementById('backup-destination-select');
    select.value = DESTINATION_ID;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const ack = document.getElementById('backup-destination-risk-ack');
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));
    await h.controller.copy();
    expect(document.getElementById('backup-destination-attempt-status').textContent).toContain('Verified');

    // Second attempt to another destination loses its response
    select.value = SECOND_DEST.id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));
    await h.controller.copy();

    expect(h.controller.model.currentAttempt).toBeNull();
    expect(h.controller.model.submissionUncertain).toBe(true);
    expect(document.getElementById('backup-destination-attempt-status').textContent).not.toContain('Verified');
    expect(document.getElementById('backup-destination-attempt-receipt').textContent).toContain('No receipt has been confirmed');
    expect(document.getElementById('backup-destination-copy').disabled).toBe(false);
    expect(document.getElementById('backup-destination-copy').textContent).toBe('Reconcile same attempt');

    await h.controller.reconcile();
    expect(postedBodies[2]).toEqual(postedBodies[1]);
    expect(h.controller.model.currentAttempt.attempt_id).toBe(SECOND_ATTEMPT_ID);
    expect(h.controller.model.currentAttempt.status).toBe('verified');
  });

  it('releases definitively rejected new attempts (source expired / config stale) without stranding preparation', async () => {
    installDestinationCrypto();
    const h = createDestinationController({
      fetchImpl: async (url, init = {}) => {
        if (String(url).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
        if (url === '/api/backup/deliveries' && init.method === 'POST') {
          return jsonResponse({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', error: 'Expired' }, { ok: false, status: 409 });
        }
        return jsonResponse({});
      }
    });
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
    expect(h.controller.beginSourcePreparation()).toBe(true);
    h.controller.setSource(source());
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));

    const select = document.getElementById('backup-destination-select');
    select.value = DESTINATION_ID;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const ack = document.getElementById('backup-destination-risk-ack');
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));

    await h.controller.copy();
    expect(h.controller.model.requestBinding).toBeNull();
    expect(h.controller.model.submissionUncertain).toBe(false);
    expect(h.controller.model.source).toBeNull();
    expect(h.controller.model.sourceState).toBe('unavailable');
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);

    // Definitive config-stale and capacity-insufficient refusals also release requestBinding without stranding
    for (const [status, code] of [[409, 'BACKUP_DELIVERY_CONFIG_STALE'], [507, 'BACKUP_DELIVERY_CAPACITY_INSUFFICIENT']]) {
      const h2 = createDestinationController({
        fetchImpl: async (url, init = {}) => {
          if (String(url).startsWith('/api/backup/destinations')) return jsonResponse(catalog());
          if (url === '/api/backup/deliveries' && init.method === 'POST') {
            return jsonResponse({ code, error: 'Rejected before start' }, { ok: false, status });
          }
          return jsonResponse({});
        }
      });
      await vi.waitFor(() => expect(h2.controller.model.catalogFreshness).toBe('fresh'));
      expect(h2.controller.beginSourcePreparation()).toBe(true);
      h2.controller.setSource(source());
      await vi.waitFor(() => expect(h2.controller.model.catalogFreshness).toBe('fresh'));
      const sel2 = document.getElementById('backup-destination-select');
      sel2.value = DESTINATION_ID;
      sel2.dispatchEvent(new Event('change', { bubbles: true }));
      const ack2 = document.getElementById('backup-destination-risk-ack');
      ack2.checked = true;
      ack2.dispatchEvent(new Event('change', { bubbles: true }));
      await h2.controller.copy();
      expect(h2.controller.model.requestBinding).toBeNull();
      expect(h2.controller.model.submissionUncertain).toBe(false);
      h2.dispose();
    }
  });

  it('allows two shared-source cleanup holds to reconcile sequentially without deadlocking each other', async () => {
    const destB = destination({ id: 'second-reserve', label: 'Second reserve' });
    const holdA = attempt({
      attemptId: '20000000-0000-4000-8000-000000000021',
      idempotencyKey: '30000000-0000-4000-8000-000000000021',
      status: 'verified',
      cancelAvailable: false,
      reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true
    });
    const holdB = attempt({
      attemptId: '20000000-0000-4000-8000-000000000022',
      idempotencyKey: '30000000-0000-4000-8000-000000000022',
      destinationRecord: { ...destB, config_revision: CONFIG_REVISION },
      status: 'verified',
      cancelAvailable: false,
      reconciliationRequired: true,
      sourceReleaseReconciliationRequired: true
    });
    const approved = new Set();
    const h = createDestinationController({
      fetchImpl: async (url, init = {}) => {
        if (String(url).startsWith('/api/backup/destinations')) {
          const allApproved = approved.has(holdA.attempt_id) && approved.has(holdB.attempt_id);
          return jsonResponse(catalog({
            state: allApproved ? 'available' : 'reconciliation-required',
            destinations: [destination(), destB],
            attempts: allApproved ? [] : [holdA, holdB]
          }));
        }
        if (url === '/api/backup/deliveries' && init.method === 'POST') {
          const body = JSON.parse(init.body);
          const target = body.idempotency_key === holdA.idempotency_key ? holdA : holdB;
          approved.add(target.attempt_id);
          const allApproved = approved.has(holdA.attempt_id) && approved.has(holdB.attempt_id);
          return jsonResponse({
            ...target,
            reconciliation_required: !allApproved,
            source_release_reconciliation_required: !allApproved
          });
        }
        return jsonResponse({});
      }
    });
    await vi.waitFor(() => expect(h.controller.model.remoteAttempts).toHaveLength(2));

    // Reconcile A first -> deferred because B has not approved yet
    document.querySelector(`[data-destination-attempt-reconcile="${holdA.attempt_id}"]`).click();
    await vi.waitFor(() => expect(approved.has(holdA.attempt_id)).toBe(true));
    await vi.waitFor(() => expect(h.controller.model.busy).toBe(false));

    // B's reconcile button MUST remain enabled so A and B do not deadlock!
    const reconcileB = document.querySelector(`[data-destination-attempt-reconcile="${holdB.attempt_id}"]`);
    expect(reconcileB).not.toBeNull();
    expect(reconcileB.disabled).toBe(false);

    reconcileB.click();
    await vi.waitFor(() => expect(approved.has(holdB.attempt_id)).toBe(true));
    await vi.waitFor(() => expect(h.controller.model.catalog?.state).toBe('available'));
    expect(h.controller.hasUnresolvedAttempt()).toBe(false);
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);
  });

  it('clears an expired prepared source on Refresh instead of trapping Refresh in repeated 409 failures', async () => {
    let sourceExpired = false;
    const h = createDestinationController({
      fetchImpl: async url => {
        if (sourceExpired && String(url).includes('source_job_id=')) {
          return jsonResponse({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', error: 'Source expired' }, { ok: false, status: 409 });
        }
        return jsonResponse(catalog());
      }
    });
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));
    expect(h.controller.beginSourcePreparation()).toBe(true);
    h.controller.setSource(source());
    await vi.waitFor(() => expect(h.controller.model.catalogFreshness).toBe('fresh'));

    sourceExpired = true;
    await h.controller.loadCatalog();
    expect(h.controller.model.source).toBeNull();
    expect(h.controller.model.sourceState).toBe('unavailable');
    expect(h.controller.model.catalogFreshness).toBe('fresh');
    expect(document.getElementById('backup-destination-status').textContent).toMatch(/expired|no longer available/i);
    expect(h.controller.isSourcePreparationBlocked()).toBe(false);
  });
});

describe('TB-53 and TB-62–78 backup and restore copy', () => {
  it('applies HTML 14 copy decisions TB-53, TB-68–72, TB-74, TB-76 (+ MS-85 newer-record warning), TB-77, TB-78', () => {
    const container = document.createElement('div');
    container.innerHTML = html14;
    expect(container.querySelector('#data-protection-section > .section-desc').textContent.trim())
      .toBe('Download a ZIP or preview a backup before restoring.');
    expect(container.querySelector('#backup-encryption-choice').textContent).toContain('Anyone with the ZIP can read it.');
    expect(container.querySelector('#backup-encryption-choice').textContent).toContain('Requires an active key and an acknowledged recovery file.');
    expect(container.querySelector('.backup-selection-actions').textContent).toContain('Source records stay unchanged.');
    expect(container.querySelector('#backup-destination-preparation-help').textContent.trim())
      .toBe('Prepare without downloading, then choose one destination.');
    expect(container.querySelector('.backup-destinations-intro').textContent.trim())
      .toBe('Copies the prepared archive without downloading or rebuilding it.');
    expect(container.querySelector('#backup-destination-source-status').textContent).not.toContain('Prepare one above');
    const restoreRow = container.querySelector('.data-protection-row > div > p').textContent;
    expect(restoreRow).toContain('Preview and confirm the same ZIP.');
    expect(restoreRow).toContain('Additive stops on conflicts.');
    expect(restoreRow).toMatch(/records added after this backup/i);
    expect(restoreRow).toContain('Interrupted restores can leave some files applied.');
    expect(container.querySelector('#restore-material-help').textContent.trim())
      .toBe('For encrypted ZIPs, choose one key source. Gaia won’t try other keys or switch to plaintext.');
    expect(container.querySelector('#backup-media-merge > .section-desc').textContent.trim())
      .toBe('Review a verified merge preview. A separate, authorized offline step is required. This browser changes no files and runs no commands.');
  });

  it('applies selective-export / selective-view copy decisions TB-62–67 (incl. MS-02 resident reference photos disclosure)', async () => {
    const h = mountSelectiveWithDestinations();
    await h.selective.load();
    // TB-62: omit "Choose what travels with this backup." when choices loaded
    const status = document.getElementById('backup-options-status');
    expect(status.textContent).not.toContain('Choose what travels');
    expect(status.hidden).toBe(true);
    // TB-63–67
    expect(document.getElementById('backup-category-help-core').textContent)
      .toBe('Settings, measurements, care profiles and resident reference photos, even if uploads are off.');
    expect(document.getElementById('backup-category-help-observations').textContent)
      .toBe('Daily logs, including caretaker and resident notes. Classified pending sightings excluded.');
    expect(document.getElementById('backup-category-help-reports').textContent)
      .toBe('Original reports only. Nothing is regenerated.');
    expect(document.getElementById('backup-category-help-uploads').textContent)
      .toBe('Includes uploads from enclosures without cameras.');
    expect(document.getElementById('backup-category-help-sensor_cache').textContent)
      .toBe('Local readings only, not canonical history.');
  });

  it('applies destinations-view TB-73 / TB-74 and owner-workflow TB-75 copy decisions', async () => {
    expect(catalogStatusCopy(catalog({ state: 'disabled', enabled: false, destinations: [] })))
      .toBe('Manual copy is off. Backup and restore are unaffected.');
    expect(sourceStatusCopy('empty', null, { preparationAvailable: false })).not.toContain('Prepare one above');
    expect(formatDestinationCopyLabel(null)).toBe('Copy this archive');
    expect(formatDestinationCopyLabel(source(), { terrariumLabels: ['East', 'West', 'North'] }))
      .toBe('Copy 3 enclosures (encrypted)');

    document.body.innerHTML = html14;
    document.getElementById('data-protection-section').hidden = false;
    const ctx = { state: ownerState() };
    const wf = createBackupKeyOwnerWorkflow(ctx, {
      document,
      window,
      currentRole: () => 'owner',
      isExperimentalEnabled: () => true,
      onStatusChange: vi.fn(),
      fetch: vi.fn(async () => jsonResponse({
        enabled: false, state: 'disabled', modelId: null, revision: null,
        keys: [], exports: [], operations: [], recoveryRequired: false
      }))
    });
    registerDestinationDisposer(wf.bind());
    await vi.waitFor(() => expect(document.getElementById('backup-key-status').textContent)
      .toBe('Managed keys are off on the server. Plain ZIPs remain available.'));
  });
});
