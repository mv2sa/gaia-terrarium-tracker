import { canonicalManagedSelection } from './owner-workflow-contract.js';
import { describeRestoreError } from './restore-copy.js';

const MAX_PASSPHRASE_BYTES = 1024;
const MAX_RECOVERY_FILE_BYTES = 8192;
const safeError = message => Object.assign(new Error(message), { safeCopy: true });

async function sha256Hex(cryptoApi, bytes) {
  if (!cryptoApi?.subtle?.digest) throw safeError('Secure browser hashing is unavailable. No restore request was sent.');
  try {
    const digest = new Uint8Array(await cryptoApi.subtle.digest('SHA-256', bytes));
    return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  } catch { throw safeError('Secure browser hashing failed. No restore request was sent.'); }
}

function newRestoreOperationId(windowObj) {
  const cryptoApi = windowObj?.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    const id = cryptoApi.randomUUID();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return id;
  }
  if (typeof cryptoApi?.getRandomValues !== 'function') throw safeError('Secure browser randomness is unavailable. No key action was started.');
  const bytes = new Uint8Array(16);
  try { cryptoApi.getRandomValues(bytes); }
  catch { throw safeError('Secure browser randomness failed. No key action was started.'); }
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  bytes.fill(0);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function captureRecovery(file, cryptoApi) {
  if (!file) throw safeError('Choose the matching recovery file. No restore request was sent.');
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_RECOVERY_FILE_BYTES) throw safeError('The recovery file must be 8 KiB or smaller. No restore request was sent.');
  let raw;
  try {
    raw = await file.arrayBuffer();
    const bytes = new Uint8Array(raw);
    if (bytes.byteLength > MAX_RECOVERY_FILE_BYTES) throw safeError('The recovery file must be 8 KiB or smaller. No restore request was sent.');
    const sourceSha256 = await sha256Hex(cryptoApi, bytes);
    let recoveryFile;
    try { recoveryFile = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw safeError('The recovery file is not valid UTF-8. No recovery material was sent and nothing was applied.'); }
    return { source: 'recovery-file', payload: { recoveryFile }, expectedRevision: 0, sourceSha256, summary: 'The exact selected recovery-file bytes' };
  } finally { if (raw) new Uint8Array(raw).fill(0); }
}

export async function captureRestoreMaterial({ source, passphrase, recoveryFile, managedSelection, managedChoice, cryptoApi }) {
  if (source === 'none') return { source, payload: Object.create(null) };
  if (source === 'passphrase') {
    if (typeof passphrase !== 'string' || !passphrase.length) throw safeError('Enter the exact backup passphrase. No restore request was sent.');
    const bytes = new TextEncoder().encode(passphrase);
    try {
      if (bytes.byteLength > MAX_PASSPHRASE_BYTES) throw safeError('The passphrase must be no more than 1 KiB in UTF-8. No restore request was sent.');
      return { source, payload: { passphrase } };
    } finally { bytes.fill(0); }
  }
  if (source === 'recovery-file') return captureRecovery(recoveryFile, cryptoApi);
  if (source === 'managed-key') {
    const selection = managedSelection || managedChoice?.selection;
    let canonical;
    try { canonical = canonicalManagedSelection(selection); }
    catch { throw safeError('The selected managed key changed. Refresh key status and choose it again.'); }
    const bytes = new TextEncoder().encode(canonical);
    try {
      const sourceSha256 = await sha256Hex(cryptoApi, bytes);
      return { source, payload: { managedKey: selection }, expectedRevision: selection.expectedRevision, sourceSha256,
        summary: `Managed key generation ${managedChoice?.generation ?? ''} (${selection.fingerprint})` };
    } finally { bytes.fill(0); }
  }
  throw safeError('Choose exactly one supported restore material source. No request was sent.');
}

export function wipeMaterialPayload(material) {
  if (material?.payload) { material.payload.passphrase = ''; material.payload.recoveryFile = ''; }
}

export async function confirmStandaloneRestoreMaterial({ fetch, windowObj, jobId, sha256, phase, sourceSha256, expectedRevision = 0, password, signal }) {
  const request = { opId: newRestoreOperationId(windowObj), expectedRevision, type: 'RESTORE_MATERIAL', jobId, sha256, phase, sourceSha256 };
  let body = '';
  try {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(jobId || '')
      || !/^[a-f0-9]{64}$/.test(sha256 || '') || !/^[a-f0-9]{64}$/.test(sourceSha256 || '')
      || !['preview', 'apply'].includes(phase) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw safeError('Fresh Owner confirmation is unavailable. Re-enter the material and try again.');
    }
    if (typeof password !== 'string' || !password.length || new TextEncoder().encode(password).byteLength > MAX_PASSPHRASE_BYTES) {
      throw safeError('Enter your Owner password to continue.');
    }
    body = JSON.stringify({ request, password });
    password = '';
    let response;
    try { response = await fetch('/api/backup/keys/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal }); }
    catch {
      const copy = describeRestoreError({ status: 500 }, { code: 'BACKUP_KEY_CONFIRM_UNAVAILABLE' });
      throw Object.assign(new Error(copy.message), copy, { safeCopy: true, status: 0 });
    }
    body = '';
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const copy = describeRestoreError(response, data);
      throw Object.assign(new Error(copy.message), copy, { safeCopy: true, status: response.status });
    }
    if (typeof data.grant !== 'string' || !data.grant.length || data.grant.length > 128
      || typeof data.expiresAt !== 'string' || !Number.isFinite(Date.parse(data.expiresAt))) {
      const copy = describeRestoreError({ status: 500 }, { code: 'BACKUP_KEY_CONFIRM_UNAVAILABLE' });
      throw Object.assign(new Error(copy.message), copy, { safeCopy: true, status: 500 });
    }
    return { request, grant: data.grant, expiresAt: data.expiresAt };
  } finally { password = ''; body = ''; }
}
