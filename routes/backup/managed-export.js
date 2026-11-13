'use strict';

const { ENCRYPTION_MODE } = require('../../lib/backup-encrypted-zip');

const MANAGED_SELECTION_FIELDS = Object.freeze(['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const PASSPHRASE = /^[A-Za-z0-9_-]{43}$/;

function exactFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function isManagedSelection(value) {
  return exactFields(value, MANAGED_SELECTION_FIELDS) && value.mode === 'managed-key' &&
    typeof value.modelId === 'string' && UUID.test(value.modelId) &&
    typeof value.keyId === 'string' && UUID.test(value.keyId) &&
    typeof value.fingerprint === 'string' && FINGERPRINT.test(value.fingerprint) &&
    Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0;
}

function parseManagedExportRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'encryption')) {
    return { ok: true, selectionBody: body, encryption: null };
  }
  if (!isManagedSelection(body.encryption)) {
    return { ok: false, code: 'BACKUP_ENCRYPTION_SELECTION_INVALID' };
  }
  const selectionBody = Object.create(null);
  for (const [key, value] of Object.entries(body)) {
    if (key !== 'encryption') selectionBody[key] = value;
  }
  return { ok: true, selectionBody, encryption: { ...body.encryption } };
}

function detachedSelectionMatches(value, expected) {
  if (!isManagedSelection(value) || !isManagedSelection(expected)) return false;
  return MANAGED_SELECTION_FIELDS.every(field => value[field] === expected[field]);
}

function exportPassphraseString(value) {
  if (!Buffer.isBuffer(value) || value.length !== 43) {
    throw Object.assign(new Error('Managed backup material is invalid.'), { code: 'BACKUP_ENCRYPTION_INVALID' });
  }
  const passphrase = value.toString('utf8');
  if (!PASSPHRASE.test(passphrase)) {
    throw Object.assign(new Error('Managed backup material is invalid.'), { code: 'BACKUP_ENCRYPTION_INVALID' });
  }
  return passphrase;
}

async function createManagedExportArchive({ backupKeys, authority, selection, expectedSelection, jobId,
  createExportArchiveFile, options, captureArchive, publishCompletion }) {
  if (!backupKeys || typeof backupKeys.withExportMaterial !== 'function') {
    throw Object.assign(new Error('Managed backup encryption is unavailable.'), { code: 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE' });
  }
  if (!detachedSelectionMatches(selection, expectedSelection)) {
    throw Object.assign(new Error('Managed backup selection is unavailable.'), { code: 'BACKUP_KEY_SELECTION_UNAVAILABLE' });
  }
  if (typeof publishCompletion !== 'function') {
    throw Object.assign(new Error('Managed backup completion cannot be verified.'), { code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' });
  }
  let callbackCount = 0;
  let archiveResult;
  await backupKeys.withExportMaterial(authority, selection, jobId, async passphraseBytes => {
    callbackCount++;
    if (callbackCount !== 1) throw Object.assign(new Error('Managed backup material is unavailable.'), { code: 'BACKUP_ENCRYPTION_FAILED' });
    let passphrase;
    try {
      passphrase = exportPassphraseString(passphraseBytes);
      archiveResult = await createExportArchiveFile({
        ...options,
        encryption: { mode: ENCRYPTION_MODE, passphrase }
      });
      if (typeof captureArchive === 'function') captureArchive(archiveResult);
    } finally {
      passphrase = undefined;
    }
  });
  if (callbackCount !== 1 || !archiveResult) {
    throw Object.assign(new Error('Managed backup archive was not produced.'), { code: 'BACKUP_EXPORT_FAILED' });
  }
  await publishCompletion(archiveResult);
}

function isBackupKeyAccountingUncertain(error) {
  return error?.code === 'BACKUP_KEY_ACCOUNTING_UNCERTAIN';
}

function managedSelectionFailure(error) {
  if (error?.code === 'BACKUP_KEY_MANAGEMENT_DISABLED' || error?.code === 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE') {
    return { status: 503, body: { error: 'Managed backup encryption is not available on this installation.', code: 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE' } };
  }
  if (error?.code === 'C07C_RECOVERY_REQUIRED') {
    return { status: 409, body: { error: 'Backup key recovery is required before managed encryption can be used.', code: 'BACKUP_KEY_RECOVERY_REQUIRED' } };
  }
  return { status: 409, body: { error: 'The selected managed backup key is not available for encryption.', code: 'BACKUP_KEY_SELECTION_UNAVAILABLE' } };
}

module.exports = {
  MANAGED_SELECTION_FIELDS,
  exactFields,
  isManagedSelection,
  parseManagedExportRequest,
  detachedSelectionMatches,
  exportPassphraseString,
  createManagedExportArchive,
  isBackupKeyAccountingUncertain,
  managedSelectionFailure
};
