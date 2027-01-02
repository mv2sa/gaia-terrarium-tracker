import fs from 'node:fs';
import { showToast } from '../../public/app/core/ui-primitives.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSelectiveExportController } from '../../public/app/features/backup-restore/selective-export.js';
import { coverageLines, exportProgress, selectionSummary, stagedRestoreSummary, validateOptions, validateStagedPreview, limitFailureSummary } from '../../public/app/features/backup-restore/selective-view.js';
import { authoritySelectionValid, syncAuthorityChoice } from '../../public/app/features/backup-restore/sensor-authority-view.js';

const source = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const options = () => ({ format_version: 2, terrariums: [{ id: 'fern', name: 'Fern enclosure', role: 'animal' }, { id: 'room', name: 'Room Reference', role: 'reference' }], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'].map(id => ({ id, label: id, mandatory: id === 'core', available: id !== 'sensor_authority', selected_by_default: id !== 'sensor_authority' })), limits: { max_entries: 5000, max_entry_bytes: 52428800, max_total_bytes: 536870912 } });
const response = (data, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => data });
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
let dispose;

function fixture(metadata = options(), overrides = {}) {
  document.body.innerHTML = source;
  const ctx = { state: { backupAvailabilityKnown: true, terrariumsRegistry: [], experimentalFeatures: { features: { blue_whale: true } } } };
  const ports = { document, window, fetch: vi.fn().mockResolvedValue(response(metadata)), currentRole: vi.fn(() => 'owner'), isExperimentalEnabled: vi.fn(() => true), showToast: vi.fn(), isRestoreActive: vi.fn(() => false), syncRestore: vi.fn(), navigateProtectedProfile: vi.fn(), getManagedSelection: vi.fn(() => null), getManagedSelectionSummary: vi.fn(() => null) };
  Object.assign(ports, overrides);
  const controller = createSelectiveExportController(ctx, ports);
  dispose = controller.bind();
  return { ctx, ports, controller, button: document.getElementById('btn-download-backup'), status: document.getElementById('backup-options-status') };
}

afterEach(() => {
  dispose?.(); dispose = null;
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = '';
});

describe('selective backup choices and scope', () => {
  it.each([
    ['primary', 'btn-download-backup', true],
    ['secondary', 'btn-prepare-backup-destination', true],
    ['primary', 'btn-download-backup', false],
    ['secondary', 'btn-prepare-backup-destination', false]
  ])('uses the shared %s button style for %s (disabled: %s)', async (role, id, disabled) => {
    const { controller } = fixture();
    await controller.load();
    if (disabled) document.querySelectorAll('[data-backup-terrarium]').forEach(input => input.click());

    const action = document.getElementById(id);
    expect(action.matches(`.backup-selection-actions button.btn.${role}`)).toBe(true);
    expect(action.disabled).toBe(disabled);
    const style = document.createElement('style');
    style.textContent = fs.readFileSync('public/index.css', 'utf8');
    const reference = document.createElement('button');
    reference.className = `btn ${role}`;
    reference.disabled = disabled;
    document.body.append(style, reference);

    const shared = getComputedStyle(reference);
    const actual = getComputedStyle(action);
    expect(actual.cursor).toBe(disabled ? 'not-allowed' : 'pointer');
    expect(actual.opacity).toBe(disabled ? '0.5' : shared.opacity);
    for (const property of ['backgroundColor', 'color', 'borderTopStyle', 'borderTopWidth', 'borderTopColor']) {
      expect(actual[property], property).toBe(shared[property]);
    }
  });

  it('blocks both export paths until a retention write settles', async () => {
    const { ctx, controller, ports, button } = fixture();
    await controller.load();
    ctx.state.retentionWriteBusy = true;
    controller.sync();
    expect(button.disabled).toBe(true);
    await controller.start();
    await controller.start({ forDestination: true });
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    ctx.state.retentionWriteBusy = false;
    controller.sync();
    expect(button.disabled).toBe(false);
  });
  it('requires explicit ports and safely skips surfaces without the new markup', () => {
    expect(() => createSelectiveExportController({ state: {} }, {})).toThrow('missing required port fetch');
    expect(() => createSelectiveExportController({ state: {} }, { document, window, fetch: vi.fn(), currentRole: vi.fn(), showToast: vi.fn(), isRestoreActive: vi.fn(), syncRestore: vi.fn(), navigateProtectedProfile: vi.fn(), getManagedSelection: vi.fn(() => null), getManagedSelectionSummary: vi.fn(() => null) })).toThrow('missing required port isExperimentalEnabled');
  });
  it('defaults to every registered ID, locks core and marks canonical history unavailable', async () => {
    const { ports, controller, button } = fixture(); await controller.load();
    expect(ports.fetch).toHaveBeenCalledWith('/api/backup/export/options', expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }));
    expect([...controller.model.terrariums]).toEqual(['fern', 'room']);
    const switches = [...document.querySelectorAll('.backup-choice input.switch-input[role="switch"]')];
    expect(switches).toHaveLength(8);
    for (const input of switches) {
      expect(input.type).toBe('checkbox');
      expect(input.labels[0].htmlFor).toBe(input.id);
      expect(input.nextElementSibling.matches('.switch-state[aria-hidden="true"]')).toBe(true);
      expect(document.getElementById(input.getAttribute('aria-labelledby')).textContent).toBeTruthy();
    }
    expect(document.querySelectorAll('#backup-encryption-choice input[type="radio"]')).toHaveLength(2);
    expect(document.querySelector('#backup-destination-risk-ack').getAttribute('role')).toBeNull();
    expect(document.querySelector('#backup-destination-risk-ack').checked).toBe(false);
    expect(document.querySelector('#backup-category-core')).toHaveProperty('disabled', true);
    expect(document.querySelector('#backup-category-core')).toHaveProperty('checked', true);
    expect(document.querySelector('#backup-category-sensor_authority')).toHaveProperty('disabled', true);
    expect(document.querySelector('#backup-category-sensor_authority')).toHaveProperty('checked', false);
    expect(document.querySelector('.backup-choice-unavailable').textContent).toContain('not include canonical history');
    expect(button.disabled).toBe(false);
    expect(document.getElementById('backup-size-limits').textContent).toContain('512 MB');
  });
  it('uses native selection changes with an honest empty state and no background POST', async () => {
    const { ports, controller, button } = fixture(); await controller.load();
    document.querySelector('[data-backup-category="uploads"]').click();
    expect(document.getElementById('backup-selection-summary').textContent).toContain('Not selected: Uploaded photos');
    document.querySelectorAll('[data-backup-terrarium]').forEach(input => input.click());
    expect(button.disabled).toBe(true); expect(controller.model.terrariums.size).toBe(0);
    expect(document.getElementById('backup-selection-summary').textContent).toContain('Select at least one');
    await controller.start(); expect(ports.fetch).toHaveBeenCalledTimes(1);
    document.querySelector('[data-backup-terrarium]').click(); expect(button.disabled).toBe(false);
  });
  it('uses server availability to offer canonical history, with full-installation and core guidance', async () => {
    const metadata = options(); metadata.categories.at(-1).available = true;
    const { controller, button, ports } = fixture(metadata); await controller.load();
    const authority = document.querySelector('#backup-category-sensor_authority');
    expect(authority.type).toBe('checkbox'); expect(authority.disabled).toBe(false); expect(authority.checked).toBe(false);
    expect(authority.closest('label').textContent).toContain('Requires all enclosures and reference zones');
    expect(authority.closest('label').textContent).toContain('Enclosure records (core)');
    expect(authority.closest('label').textContent).toContain('Full installation');
    expect(document.getElementById(authority.getAttribute('aria-describedby')).textContent).toContain('Server-canonical');
    authority.click(); expect(controller.model.categories.has('sensor_authority')).toBe(true);
    expect(button.disabled).toBe(false); expect(ports.fetch).toHaveBeenCalledTimes(1);
    expect(document.getElementById('backup-selection-summary').textContent).toContain('full installation, with core records included');
    expect(document.getElementById('backup-selection-summary').getAttribute('role')).toBe('status');
    controller.model.categories.delete('core'); controller.sync();
    expect(button.disabled).toBe(true); await controller.start(); expect(ports.fetch).toHaveBeenCalledTimes(1);
  });
  it('never adds scope or silently drops history when a selected canonical backup becomes partial', async () => {
    const metadata = options(); metadata.categories.at(-1).available = true;
    const { controller, button, ports } = fixture(metadata); await controller.load();
    const authority = document.querySelector('#backup-category-sensor_authority');
    const room = document.querySelector('[data-backup-terrarium="room"]');
    authority.click(); room.focus(); room.click();
    expect(document.activeElement).toBe(room); expect(room.checked).toBe(false);
    expect([...controller.model.terrariums]).toEqual(['fern']);
    expect(authority.checked).toBe(true); expect(authority.disabled).toBe(false); expect(button.disabled).toBe(true);
    const summary = document.getElementById('backup-selection-summary');
    expect(summary.textContent).toContain('Select every zone or deselect canonical sensor history');
    expect(summary.classList.contains('backup-selection-empty')).toBe(true);
    await controller.start(); expect(ports.fetch).toHaveBeenCalledTimes(1);
    room.click(); expect(button.disabled).toBe(false); expect(authority.checked).toBe(true);
    room.click(); authority.click();
    expect(button.disabled).toBe(false); expect(authority.disabled).toBe(true); expect(authority.checked).toBe(false);
    authority.click(); expect(controller.model.categories.has('sensor_authority')).toBe(false);
    room.click(); expect(authority.disabled).toBe(false);
  });
  it('honours canonical selection defaults only from available metadata and rejects invalid model scope', async () => {
    const metadata = options(); metadata.categories.at(-1).selected_by_default = true;
    const { controller } = fixture(metadata); await controller.load();
    expect(controller.model.categories.has('sensor_authority')).toBe(false);
    controller.model.categories.add('sensor_authority'); expect(authoritySelectionValid(controller.model)).toBe(false);
    syncAuthorityChoice(document.createElement('div'), controller.model);
    metadata.categories.at(-1).available = true; await controller.load();
    expect(controller.model.categories.has('sensor_authority')).toBe(true);
    controller.model.terrariums.add('unknown'); expect(authoritySelectionValid(controller.model)).toBe(false);
    syncAuthorityChoice(document.createElement('div'), controller.model);
  });
  it('opens the existing protected-export surface through a draft-aware navigation port', async () => {
    const { ports, controller } = fixture(); await controller.load();
    document.getElementById('backup-protected-profile-link').click(); expect(ports.navigateProtectedProfile).toHaveBeenCalledOnce();
  });
  it.each(['keeper', 'demo'])('never requests real metadata for the %s role', async role => {
    const { ports, controller, button } = fixture(); ports.currentRole.mockReturnValue(role);
    await controller.load(); controller.sync(); expect(ports.fetch).not.toHaveBeenCalled(); expect(button.disabled).toBe(true);
  });
  it('does not request metadata before demo availability is known or while demo is active', async () => {
    const { ctx, ports, controller } = fixture(); ctx.state.backupAvailabilityKnown = false;
    await controller.load(); ctx.state.backupAvailabilityKnown = true; ctx.state.demoModeActive = true;
    await controller.load(); expect(ports.fetch).not.toHaveBeenCalled();
  });
  it('keeps both legends, summary and limits out of the initial and failed options states', async () => {
    document.body.innerHTML = source;
    const fields = document.getElementById('backup-selection-fields');
    expect(fields.hidden).toBe(true);
    expect(document.getElementById('backup-selection-summary').textContent).toBe('');
    const { ports, controller, button, status } = fixture({});
    await controller.load();
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent).toContain('could not be verified');
    expect(status.hidden).toBe(false);
    for (const id of ['backup-selection-fields', 'backup-selection-summary', 'backup-size-limits']) {
      expect(document.getElementById(id).hidden).toBe(true);
    }
    expect(document.getElementById('backup-options-retry').disabled).toBe(false);
    expect(document.getElementById('backup-encryption-choice').hidden).toBe(false);
    expect(document.getElementById('backup-encryption-choice').textContent).toContain('Anyone with the ZIP can read it.');
    expect(document.getElementById('backup-selective').textContent).not.toContain('Backup choices are unavailable.');
    expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(true);
    expect(button.disabled).toBe(true);
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('owns focus during Retry, repeats failure once and restores the verified selection without a POST', async () => {
    const { ports, controller, button, status, ctx } = fixture();
    document.getElementById('data-protection-section').hidden = false;
    const retry = document.getElementById('backup-options-retry');
    const root = document.getElementById('backup-selective');
    const summary = document.getElementById('backup-selection-summary');
    const encryption = document.getElementById('backup-encryption-summary').firstChild;
    ports.fetch.mockResolvedValueOnce(response({})).mockResolvedValueOnce(response({}));
    await controller.load();
    ctx.state.retentionWriteBusy = true;
    controller.sync();
    retry.click();
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    ctx.state.retentionWriteBusy = false;
    controller.sync();
    retry.focus();
    retry.click();
    expect(document.activeElement).toBe(status);
    expect(root.getAttribute('aria-busy')).toBe('true');
    expect(status.classList.contains('backup-status-error')).toBe(false);
    expect(status.textContent).toBe('Loading backup choices…');
    expect(summary.textContent).toBe('');
    expect(retry.hidden).toBe(true);
    await flush();
    expect(root.getAttribute('aria-busy')).toBe('false');
    expect(status.textContent).toContain('could not be verified');
    expect(retry.hidden).toBe(false);
    retry.focus();
    retry.click();
    await flush();
    expect(document.activeElement).toBe(document.querySelector('[data-backup-terrarium]'));
    expect(status.hidden).toBe(true);
    expect(summary.hidden).toBe(false);
    expect(summary.textContent).toContain('2 of 2');
    expect(document.getElementById('backup-encryption-summary').firstChild).toBe(encryption);
    expect(document.getElementById('backup-selection-fields').hidden).toBe(false);
    expect(document.getElementById('backup-size-limits').hidden).toBe(false);
    expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(false);
    expect(button.disabled).toBe(false);
    expect(ports.fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/backup/export/options'));
    expect(ports.showToast).not.toHaveBeenCalled();
  });

  it('clears stale selections during reload and leaves focus where the keeper moved it', async () => {
    const { ports, controller, status } = fixture();
    document.getElementById('data-protection-section').hidden = false;
    await controller.load();
    const fields = document.getElementById('backup-selection-fields');
    const summary = document.getElementById('backup-selection-summary');
    fields.querySelector('input').focus();
    let settle;
    ports.fetch.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    const pending = controller.load();
    expect(fields.hidden).toBe(true);
    expect(fields.querySelector('input')).toBeNull();
    expect(summary.textContent).toBe('');
    expect(document.activeElement).toBe(status);
    const plain = document.querySelector('[name="backup-encryption-mode"][value="plain"]');
    plain.focus();
    settle(response(options()));
    await pending;
    expect(document.activeElement).toBe(plain);
    expect(fields.hidden).toBe(false);
    expect(summary.hidden).toBe(false);
  });

  it('keeps a replacement intact after late failure and repeated teardown of the old binding', async () => {
    const { ctx, ports, controller } = fixture();
    const releaseOld = dispose;
    let settle;
    ports.fetch.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
    const pending = controller.load();
    const other = createSelectiveExportController(ctx, ports);
    dispose = other.bind();
    await other.load();
    settle(response({}));
    await pending;
    releaseOld();
    controller.sync();
    expect(document.getElementById('backup-options-status').hidden).toBe(true);
    expect(document.getElementById('backup-selection-summary').textContent).toContain('2 of 2');
    expect(document.querySelectorAll('[data-backup-terrarium]')).toHaveLength(2);
  });

  it('surfaces malformed metadata and retries without inventing enclosure choices', async () => {
    const { ports, controller, button, status } = fixture();
    ports.fetch.mockResolvedValueOnce(response({})); await controller.load();
    expect(button.disabled).toBe(true); expect(status.textContent).toContain('could not be verified');
    expect(document.getElementById('backup-options-retry').hidden).toBe(false);
    document.getElementById('backup-options-retry').click(); await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(controller.model.metadata.format_version).toBe(2);
  });
  it('keeps empty registry and HTTP failure distinct from a successful nonempty response', async () => {
    const { ports, controller, status, button } = fixture();
    ports.fetch.mockResolvedValueOnce(response({}, false)); await controller.load(); expect(status.textContent).toContain('unavailable');
    ports.fetch.mockResolvedValueOnce(response({ ...options(), terrariums: [] })); await controller.load();
    expect(status.textContent).toContain('No registered'); expect(button.disabled).toBe(true);
    expect(document.getElementById('backup-enclosures').closest('fieldset').hidden).toBe(true);
    expect(document.getElementById('backup-selection-summary').textContent).toBe('');
    expect(document.getElementById('backup-options-retry').hidden).toBe(true);
    expect(document.getElementById('backup-category-core').disabled).toBe(true);
    expect(document.getElementById('backup-category-sensor_authority').disabled).toBe(true);
    expect(document.getElementById('btn-prepare-backup-destination').disabled).toBe(true);
    await controller.load();
    expect(document.getElementById('backup-enclosures').closest('fieldset').hidden).toBe(false);
    expect(button.disabled).toBe(false);
  });
  it('fences stale registry, reset, demo and retry completions', async () => {
    const { ctx, ports, controller } = fixture(); let complete;
    ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = controller.load(); ctx.state.terrariumsRegistry = []; controller.sync();
    complete(response(options())); await pending; expect(controller.model.metadata).toBeNull();
    ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const second = controller.load(); controller.reset(); complete(response(options())); await second; expect(controller.model.metadata).toBeNull();
    ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const third = controller.load(); ctx.state.demoModeActive = true; controller.sync(); complete(response(options())); await third;
    expect(controller.model.metadata).toBeNull();
  });
  it('owns one listener set and cleans up through the supplied abort signal', async () => {
    const { ctx, ports, controller } = fixture(); await controller.load();
    const other = createSelectiveExportController(ctx, ports); const abort = new AbortController(); dispose = other.bind({ signal: abort.signal });
    await other.load(); const input = document.querySelector('[data-backup-terrarium="fern"]'); input.click();
    expect(other.model.terrariums.has('fern')).toBe(false); expect(controller.model.terrariums.size).toBe(0);
    abort.abort(); expect(other.model.metadata).toBeNull(); await other.load(); expect(ports.fetch).toHaveBeenCalledTimes(2);
  });
});

describe('explicit format-2 export lifecycle', () => {
  function ready(overrides = {}) {
    return {
      job_id: 'job-2',
      status: 'ready',
      sha256: 'a'.repeat(64),
      bytes: { archive: 13 },
      phase: 'ready',
      archive_scope: 'selective',
      selection: { terrariums: ['fern', 'room'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] },
      categories: [{ id: 'core', status: 'included' }, { id: 'sensor_authority', status: 'unavailable' }],
      files: [],
      exclusions_summary: [{ reason: 'terrarium-not-selected', count: 1 }],
      ...overrides
    };
  }
  function mockDownload(ports) {
    ports.fetch.mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['synthetic zip']),
      headers: { get: key => key === 'x-backup-sha256' ? 'a'.repeat(64) : 'attachment; filename="selective.zip"' } });
    window.URL.createObjectURL = vi.fn(() => 'blob:synthetic'); window.URL.revokeObjectURL = vi.fn();
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  }

  it.each([false, true])('keeps a single announcement on failure and retry with hidden progress: %s', async hidden => {
    const { ports, controller } = fixture(options(), { showToast });
    await controller.load();
    const progress = document.getElementById('backup-export-progress');
    document.getElementById('data-protection-section').hidden = hidden;
    ports.fetch.mockResolvedValueOnce(response({}, false));
    await controller.start();
    expect(progress.textContent).toContain('Backup unavailable');
    expect(Boolean(progress.closest('[hidden]'))).toBe(hidden);
    expect.soft(document.querySelector('.toast.error').getAttribute('role')).toBe(hidden ? 'alert' : null);
    ports.fetch.mockResolvedValueOnce(response(ready()));
    mockDownload(ports);
    await controller.start();
    expect(progress.textContent).toContain('Download started');
    expect(document.querySelector('.toast.success').getAttribute('role')).toBe(hidden ? 'status' : null);
  });
  it.each([false, true])('keeps one group badge through interruption, rejection and retry (destination: %s)', async forDestination => {
    const { ctx, ports, controller, button } = fixture(options(), {
      onDestinationPreparationState: vi.fn(() => true), onSettledDestinationSource: vi.fn(() => true)
    });
    const prepare = document.getElementById('btn-prepare-backup-destination');
    const buttons = [button, prepare];
    const badge = document.querySelector('#backup-selective .backup-selection-heading .experimental-badge');
    const actions = buttons.map(action => ({ action, idle: action.textContent, description: action.getAttribute('aria-describedby') }));
    expect(actions.map(({ idle }) => idle)).toEqual(['Create & download', 'Prepare to copy']);
    const verify = busy => {
      expect(button.parentElement.querySelectorAll('.primary')).toHaveLength(1);
      expect(document.querySelectorAll('#backup-selective .backup-selection-heading .experimental-badge')).toHaveLength(1);
      expect(badge.isConnected).toBe(true);
      expect(badge.textContent).toBe('Experimental');
      expect(badge.closest('[aria-hidden="true"], button')).toBeNull();
      for (const { action, idle, description } of actions) {
        expect(action.querySelector('.experimental-badge')).toBeNull();
        expect(description.split(' ')).toContain(badge.id);
        expect(action.getAttribute('aria-describedby')).toBe(description);
        expect(action.disabled).toBe(busy);
        expect(action.textContent).toBe(busy && action === (forDestination ? prepare : button)
          ? (forDestination ? 'Preparing source…' : 'Preparing backup…') : idle);
      }
    };
    await controller.load();
    verify(false);
    let release;
    ports.fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = controller.start({ forDestination });
    verify(true);
    buttons.forEach(action => action.click());
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    ctx.state.demoModeActive = true;
    controller.sync();
    expect(button.disabled && prepare.disabled).toBe(true);
    release(response(ready()));
    await pending;
    expect(ports.onSettledDestinationSource).not.toHaveBeenCalled();
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    expect(ports.showToast).not.toHaveBeenCalled();
    ctx.state.demoModeActive = false;
    ports.currentRole.mockReturnValue('keeper');
    await controller.load();
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    ports.currentRole.mockReturnValue('owner');
    await controller.load();
    const refusal = Promise.withResolvers();
    ports.fetch.mockReturnValueOnce(refusal.promise);
    const rejected = controller.start({ forDestination });
    verify(true);
    refusal.resolve(response({}, false));
    await rejected;
    verify(false);
    expect(document.getElementById('backup-export-progress').textContent).toContain('Backup unavailable');
    ports.fetch.mockResolvedValueOnce(response(ready({ job_id: '01234567-89ab-4cde-8f01-23456789abcd' })));
    if (!forDestination) mockDownload(ports);
    await controller.start({ forDestination });
    verify(false);
    expect(ports.onSettledDestinationSource).toHaveBeenCalledTimes(Number(forDestination));
    expect(ports.fetch.mock.calls.filter(([url]) => url.endsWith('/download'))).toHaveLength(Number(!forDestination));

    const late = Promise.withResolvers();
    ports.fetch.mockReturnValueOnce(late.promise);
    const stale = controller.start({ forDestination });
    verify(true);
    controller.reset();
    late.resolve(response(ready()));
    await stale;
    await controller.load();
    verify(false);
    expect(ports.onSettledDestinationSource).toHaveBeenCalledTimes(Number(forDestination));
    expect(ports.fetch.mock.calls.filter(([url]) => url.endsWith('/download'))).toHaveLength(Number(!forDestination));
    expect(ports.fetch.mock.calls.some(([url]) => url.includes('/deliveries'))).toBe(false);
  });
  it.each([undefined, 0, '13', 12, 14])('never offers a file for an invalid or mismatched job size (%s)', async archive => {
    const { ports, controller } = fixture(); await controller.load();
    ports.fetch.mockResolvedValueOnce(response(ready({ bytes: { archive } })));
    mockDownload(ports);
    await controller.start();
    expect(window.URL.createObjectURL).not.toHaveBeenCalled();
    expect(document.getElementById('backup-export-progress').textContent).toContain('could not be verified');
  });
  it('declines the transfer when the browser cannot enforce integrity', async () => {
    const { ports, controller } = fixture(); await controller.load();
    vi.stubGlobal('Request', class RequestWithoutIntegrity {});
    ports.fetch.mockResolvedValueOnce(response(ready()));
    await controller.start();
    expect(ports.fetch.mock.calls.some(([url]) => url.endsWith('/download'))).toBe(false);
    expect(document.getElementById('backup-export-progress').textContent).toContain('cannot verify');
  });
  it('posts exact unique IDs and core, polls to ready and only then downloads', async () => {
    const { ctx, ports, controller, button } = fixture(); await controller.load();
    document.querySelector('[data-backup-terrarium="room"]').click();
    vi.useFakeTimers();
    const expectedSelection = { terrariums: ['fern'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] };
    ports.fetch.mockResolvedValueOnce(response({ job_id: 'job-2', status: 'queued', phase: 'queued', archive_scope: 'selective', selection: expectedSelection })).mockResolvedValueOnce(response(ready({ selection: expectedSelection }))); mockDownload(ports);
    const pending = controller.start(); await flush(); expect(ctx.state.dataProtectionBusy).toBe(true); expect(button.disabled).toBe(true);
    expect(ports.fetch.mock.calls[1][1].body).toBe(JSON.stringify({ format_version: 2, terrariums: ['fern'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] }));
    await vi.advanceTimersByTimeAsync(750); await pending;
    expect(ports.fetch.mock.calls.map(call => call[0])).toEqual(['/api/backup/export/options', '/api/backup/export/jobs', '/api/backup/export/jobs/job-2', '/api/backup/export/jobs/job-2/download']);
    expect(ports.fetch.mock.calls[3][1].integrity).toBe(`sha256-${Buffer.alloc(32, 0xaa).toString('base64')}`);
    expect(document.getElementById('backup-export-progress').textContent).toContain('Download started');
    expect(document.getElementById('backup-export-progress').textContent).toContain('Canonical sensor history: unavailable');
    expect(ctx.state.dataProtectionBusy).toBe(false); expect(button.disabled).toBe(false);
    expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:synthetic');
  });
  it('sends canonical history only with the explicitly visible full-installation selection and core', async () => {
    const metadata = options(); metadata.categories.at(-1).available = true;
    const { ports, controller } = fixture(metadata); await controller.load();
    document.querySelector('#backup-category-sensor_authority').click();
    const expectedSelection = { terrariums: ['fern', 'room'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'] };
    ports.fetch.mockResolvedValueOnce(response(ready({ selection: expectedSelection }))); mockDownload(ports);
    await controller.start();
    expect(JSON.parse(ports.fetch.mock.calls[1][1].body)).toEqual({ format_version: 2, terrariums: ['fern', 'room'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'] });
  });
  it('refuses a 409 active export conflict without attaching or downloading an unrequested job and preserves selections', async () => {
    const { ports, controller } = fixture(); await controller.load();
    document.querySelector('[data-backup-terrarium="room"]').click();
    ports.fetch.mockResolvedValueOnce(response({ code: 'BACKUP_EXPORT_JOB_ACTIVE', active_job_id: 'job-other' }, false, 409));
    await controller.start();
    expect(ports.fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(ports.fetch.mock.calls.some(([url]) => String(url).includes('job-other'))).toBe(false);
    expect(ports.fetch.mock.calls.some(([url]) => String(url).endsWith('/download'))).toBe(false);
    expect(document.getElementById('backup-export-progress').textContent).toContain('Another backup is running. Try again when it finishes.');
    expect([...controller.model.terrariums]).toEqual(['fern']);
  });
  it.each([['BACKUP_V2_LIMIT_EXCEEDED', 'separate backups'], ['BACKUP_EXPORT_DISK_FULL', 'free space']])('explains %s without claiming a downloaded archive', async (code, copy) => {
    const { ctx, ports, controller } = fixture(); await controller.load();
    ports.fetch.mockResolvedValueOnce(response({ job_id: 'job-2', status: 'failed', error: { code, message: 'Synthetic failure' } }));
    await controller.start(); expect(document.getElementById('backup-export-progress').textContent).toContain(copy);
    expect(document.getElementById('backup-export-progress').textContent).not.toContain('Download started'); expect(ctx.state.dataProtectionBusy).toBe(false);
  });
  it('handles start failures, missing job id, failed polling and download failure', async () => {
    const { ports, controller } = fixture(); await controller.load();
    ports.fetch.mockResolvedValueOnce(response({ error: 'No job' }, false)); await controller.start();
    expect(document.getElementById('backup-export-progress').textContent).toContain('The backup could not be completed');
    ports.fetch.mockResolvedValueOnce(response({})); await controller.start(); expect(document.getElementById('backup-export-progress').textContent).toContain('did not return');
    vi.useFakeTimers(); ports.fetch.mockResolvedValueOnce(response({ job_id: 'job-2', status: 'queued' })).mockResolvedValueOnce(response({ error: 'Refresh failed' }, false));
    const pending = controller.start(); await vi.advanceTimersByTimeAsync(750); await pending;
    expect(document.getElementById('backup-export-progress').textContent).toContain('The backup could not be completed');
    ports.fetch.mockResolvedValueOnce(response(ready())).mockResolvedValueOnce(response({ error: 'Download failed' }, false)); await controller.start();
    expect(document.getElementById('backup-export-progress').textContent).toContain('download could not be verified');
  });
  it('stops pending polling and stale downloads after reset without stale success', async () => {
    const { ctx, ports, controller } = fixture(); await controller.load(); vi.useFakeTimers();
    ports.fetch.mockResolvedValueOnce(response({ job_id: 'job-2', status: 'queued' }));
    const pending = controller.start(); await flush(); controller.reset(); await pending;
    expect(ctx.state.dataProtectionBusy).toBe(false); expect(ports.showToast).not.toHaveBeenCalled();
    await controller.load(); let complete;
    ports.fetch.mockResolvedValueOnce(response(ready())).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const second = controller.start(); await flush();
    const button = document.getElementById('btn-download-backup');
    expect(button.textContent).toContain('Downloading…');
    const badge = document.getElementById('backup-selection-experiment');
    expect(badge.textContent).toBe('Experimental');
    controller.reset(); complete({ ok: true, blob: async () => new Blob(['zip']) }); await second;
    expect(button.textContent).toContain('Create & download');
    expect(document.getElementById('backup-selection-experiment')).toBe(badge);
    expect(button.querySelector('.experimental-badge')).toBeNull();
    expect(ports.showToast).not.toHaveBeenCalled();
  });
});

describe('coverage presentation is sourced rather than invented', () => {
  it.each([null, { ...options(), format_version: 1 }, { ...options(), categories: [] }, { ...options(), limits: {} }, { ...options(), terrariums: [{ id: 'bad' }] }])('rejects incomplete metadata %#', data => expect(() => validateOptions(data)).toThrow());
  it('shows conditional unclassified copy only for positive backend counts and never leaks paths', () => {
    expect(coverageLines({ files: [] })).toEqual([]);
    const lines = coverageLines({ selection: { terrariums: [], categories: ['core'] }, omissions: [{ reason: 'category-not-selected', path: '/private/secret' }], files: [{ candidate_filter: { unclassified: { unparseable: 2, oversize: 0, invalid_utf8: -1 } } }] }).join('\n');
    expect(lines).toContain('2 rows could not be classified and were kept as-is; they may include pending candidates.');
    expect(lines).not.toContain('/private'); expect(lines).toContain('category-not-selected: 1');
    expect(coverageLines({ unclassified_counts: { oversize: 1, invalid_utf8: 2, unparseable: 0 } }).join('\n')).toContain('3 rows could not be classified');
    expect(exportProgress({ phase: 'hashing', counts: { files_total: 5, files_processed: 2 } })).toContain('2 / 5');
    expect(selectionSummary({ metadata: options(), terrariums: new Set(['fern']), categories: new Set(['core']) })).toContain('1 unselected zone is excluded');
    expect(stagedRestoreSummary({ archive_scope: 'selective', selection: { terrariums: ['fern'], categories: ['core'] } })).toContain('no whole-restore rollback');
    expect(stagedRestoreSummary({ archive_scope: 'keeper_continuity' })).toContain('No accounts');
    expect(() => validateStagedPreview(null)).toThrow('unavailable');
    expect(() => validateStagedPreview({ archive_scope: 'keeper_continuity' })).toThrow('could not be verified');
    expect(() => validateStagedPreview({ archive_scope: 'selective', checksum_verified: true, files: [], terrariums: [] })).toThrow('coverage could not be verified');
    expect(validateStagedPreview({ checksum_verified: true, files: [], terrariums: [] })).toBeTruthy();
    const limit = limitFailureSummary({ total_bytes: 536870913, category_totals: { uploads: 52428800, unknown: 1, core: 0 }, terrarium_totals: { fern: 52428800, unknown: 1, room: -1 } }, options());
    expect(limit).toContain('Selected data: 512 MB'); expect(limit).toContain('Uploaded photos: 50 MB'); expect(limit).toContain('Fern enclosure: 50 MB'); expect(limit).not.toContain('unknown');
    expect(limitFailureSummary(null, options(), new Set(['core', 'sensor_authority']))).toContain('deselect canonical sensor history before choosing fewer zones');
  });
});
