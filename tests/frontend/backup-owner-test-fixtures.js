import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, vi } from 'vitest';
import { createBackupKeyOwnerWorkflow } from '../../public/app/features/backup-restore/owner-workflow.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';

export const html = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
export const MODEL_ID = '10000000-0000-4000-8000-000000000001';
export const ACTIVE_KEY_ID = '20000000-0000-4000-8000-000000000001';
export const OLD_KEY_ID = '20000000-0000-4000-8000-000000000002';
const EXPORT_ID = '30000000-0000-4000-8000-000000000001';
export const ACTIVE_FINGERPRINT = 'a'.repeat(64);
export const OLD_FINGERPRINT = 'b'.repeat(64);
export const DIGEST = 'c'.repeat(64);
export const HASH = 'd'.repeat(64);
export const RESTORE_JOB = '40000000-0000-4000-8000-000000000001';
export const SOURCE_SECRET = 'synthetic-recovery-material-canary';
export const response = (data, ok = true, status = ok ? 200 : 500) => ({ ok, status, json: async () => data });
export const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
export const uuid = value => `50000000-0000-4000-8000-${String(value).padStart(12, '0')}`;

export function ownerContextState(role = 'owner') {
  return { backupAvailabilityKnown: true, demoModeActive: false, evidenceEpoch: 0,
    experimentalFeatures: { features: { blue_whale: true } },
    activeSettingsSubPage: 'data-support',
    auth: { enabled: true, authenticated: true, role, userId: 'synthetic-current-owner' } };
}

function makeCrypto() {
  let next = 0;
  return {
    randomUUID: vi.fn(() => uuid(++next)),
    getRandomValues: vi.fn(bytes => { bytes.fill(7); return bytes; }),
    subtle: {
      digest: vi.fn(async (_algorithm, bytes) => {
        const view = bytes instanceof ArrayBuffer ? Buffer.from(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const digest = createHash('sha256').update(view).digest();
        return Uint8Array.from(digest).buffer;
      })
    }
  };
}

const environments = new WeakMap();

function environmentFor(win, create = true) {
  let environment = environments.get(win);
  if (!environment && create) {
    environment = { disposers: [], cryptoDescriptor: null, urlDescriptors: null };
    environments.set(win, environment);
  }
  return environment;
}

export function registerDisposer(dispose) {
  environmentFor(window).disposers.push(dispose);
  return dispose;
}

export function installBrowserCrypto() {
  const environment = environmentFor(window);
  environment.cryptoDescriptor = Object.getOwnPropertyDescriptor(window, 'crypto');
  Object.defineProperty(window, 'crypto', { configurable: true, value: makeCrypto() });
  environment.urlDescriptors = {
    createObjectURL: Object.getOwnPropertyDescriptor(window.URL, 'createObjectURL'),
    revokeObjectURL: Object.getOwnPropertyDescriptor(window.URL, 'revokeObjectURL')
  };
  Object.defineProperty(window.URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:synthetic-recovery') });
  Object.defineProperty(window.URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
}

export function emptyStatus(state = 'ready', extra = {}) {
  return { enabled: true, state, modelId: MODEL_ID, revision: state === 'not-initialized' ? null : 0,
    keys: [], exports: [], operations: [], recoveryRequired: false, ...extra };
}

export function key({ keyId = ACTIVE_KEY_ID, fingerprint = ACTIVE_FINGERPRINT, generation = 1, role = 'active', reason = null } = {}) {
  return { keyId, fingerprint, generation, role, reason };
}

export function exportRecord({ keyRecord = key(), exportId = EXPORT_ID, exportGeneration = 1, status = 'acknowledged' } = {}) {
  return { modelId: MODEL_ID, purpose: 'portable-backup', keyId: keyRecord.keyId, fingerprint: keyRecord.fingerprint,
    keyGeneration: keyRecord.generation, exportId, exportGeneration, descriptorVersion: 1,
    descriptorSha256: DIGEST, status };
}

export function activeStatus(revision = 8) {
  const active = key();
  return emptyStatus('ready', { revision, keys: [active], exports: [exportRecord({ keyRecord: active })] });
}

export function stagedPreview() {
  return { archive_scope: 'selective', checksum_verified: true,
    selection: { terrariums: ['fern'], categories: ['core'] },
    categories: [{ id: 'core', status: 'included' }], files: [], terrariums: [{ id: 'fern', name: 'Synthetic enclosure', action: 'merge' }] };
}

export function stagedJob(extra = {}) {
  return { id: RESTORE_JOB, sha256: HASH, status: 'uploaded', ...extra };
}

export function findButton(container, label) {
  return [...container.querySelectorAll('button')].find(item => item.textContent === label);
}

export function responseWithBlob(content = 'synthetic plaintext recovery artifact') {
  return { ok: true, status: 200, blob: async () => new Blob([content]), headers: { get: () => 'attachment; filename="backup-recovery-key.json"' } };
}

export function mountOwner({ state = emptyStatus(), fetchImpl, role = 'owner', onStatusChange = vi.fn() } = {}) {
  document.body.innerHTML = html;
  document.getElementById('data-protection-section').hidden = false;
  const ctx = { state: ownerContextState(role) };
  const ports = { document, window, currentRole: vi.fn(() => role), isExperimentalEnabled: () => true, onStatusChange,
    fetch: vi.fn(fetchImpl || (async path => path === '/api/backup/keys/status' ? response(state) : response({})) ) };
  const controller = createBackupKeyOwnerWorkflow(ctx, ports);
  const dispose = controller.bind();
  registerDisposer(dispose);
  return { ctx, ports, controller };
}

export async function waitForStatus(text) {
  await vi.waitFor(() => expect(document.getElementById('backup-key-status').textContent).toContain(text));
}

export async function startMaterialRestoreConfirmation(sourceValue, phase = 'preview') {
  installBrowserCrypto();
  document.body.innerHTML = html;
  document.getElementById('data-protection-section').hidden = false;
  const status = activeStatus(9);
  const fetch = vi.fn(async (path, init = {}) => {
    if (path === '/api/backup/keys/status') return response(status);
    if (path === '/api/backup/restore/jobs' && init.method === 'POST') return response(stagedJob());
    if (path.endsWith('/preview') && init.method === 'POST') {
      return response({ ...stagedJob({ status: 'previewed' }), preview: stagedPreview() });
    }
    return response({});
  });
  const ctx = { state: ownerContextState() };
  const stagedRef = { current: null };
  const owner = createBackupKeyOwnerWorkflow(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, onStatusChange: () => stagedRef.current?.sync() });
  const staged = createStagedRestoreController(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, showToast: vi.fn(),
    showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
    confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
    isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => owner.getManagedRestoreSelections(),
    confirmRestoreMaterial: value => owner.confirmRestoreMaterial(value), cancelRestoreMaterial: () => owner.cancelRestoreMaterial(),
    refreshKeyStatus: () => owner.refresh() });
  stagedRef.current = staged;
  const disposeOwner = owner.bind();
  await owner.refresh();
  let stageDisposed = false;
  const disposeStagedController = staged.bind();
  const disposeStaged = () => {
    if (stageDisposed) return;
    stageDisposed = true;
    disposeStagedController();
  };
  registerDisposer(disposeOwner);
  registerDisposer(disposeStaged);
  await waitForStatus('An active key is available');

  const archive = document.getElementById('restore-archive-file');
  Object.defineProperty(archive, 'files', { configurable: true, value: [new File(['synthetic zip'], 'synthetic.zip')] });
  archive.dispatchEvent(new Event('change', { bubbles: true }));
  const previewButton = document.getElementById('btn-restore-dry-run');
  const applyButton = document.getElementById('btn-restore-apply');
  let previewPromise = null;
  if (phase === 'apply') {
    previewButton.focus();
    previewPromise = staged.preview();
    await previewPromise;
  }
  const source = document.querySelector(`[name="restore-material-source"][value="${sourceValue}"]`);
  let selectedFiles = [];
  let recoveryInput = null;
  if (sourceValue === 'recovery-file') {
    const bytes = new TextEncoder().encode(`{"synthetic":"${SOURCE_SECRET}"}`);
    selectedFiles = [{ name: 'synthetic-recovery.json', size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer }];
    recoveryInput = document.getElementById('restore-recovery-file');
    Object.defineProperty(recoveryInput, 'files', { configurable: true, get: () => selectedFiles });
    Object.defineProperty(recoveryInput, 'value', { configurable: true,
      get: () => selectedFiles.length ? 'C:\\fakepath\\synthetic-recovery.json' : '',
      set: value => { if (!value) selectedFiles = []; } });
  }
  source.checked = true; source.dispatchEvent(new Event('change', { bubbles: true }));
  if (sourceValue === 'managed-key') document.getElementById('restore-managed-key').value = ACTIVE_KEY_ID;
  const trigger = phase === 'apply' ? applyButton : previewButton;
  trigger.focus();
  const actionPromise = phase === 'apply' ? staged.apply() : staged.preview();
  await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(false));
  return { ctx, fetch, staged, previewButton, applyButton, actionPromise, recoveryInput, disposeStaged };
}

export async function submitOwnerConfirmation(password = '  synthetic Owner password  ', acknowledge = false) {
  const input = document.getElementById('backup-key-password');
  const ack = document.getElementById('backup-key-ack-check');
  if (acknowledge) ack.checked = true;
  input.value = password;
  document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(true));
}

export function cleanupTestEnvironment() {
  const environment = environmentFor(window, false);
  for (const dispose of environment?.disposers.splice(0) || []) dispose?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.body.innerHTML = '';
  if (environment?.cryptoDescriptor) Object.defineProperty(window, 'crypto', environment.cryptoDescriptor);
  if (environment?.urlDescriptors) {
    if (environment.urlDescriptors.createObjectURL) Object.defineProperty(window.URL, 'createObjectURL', environment.urlDescriptors.createObjectURL);
    else delete window.URL.createObjectURL;
    if (environment.urlDescriptors.revokeObjectURL) Object.defineProperty(window.URL, 'revokeObjectURL', environment.urlDescriptors.revokeObjectURL);
    else delete window.URL.revokeObjectURL;
  }
  environments.delete(window);
}
