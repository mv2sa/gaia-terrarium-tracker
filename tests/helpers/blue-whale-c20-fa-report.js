'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { directoryIdentity, SAFE_FAILURE_CODES, fixedError, sha256 } = require('./blue-whale-c20-fa-policy');

const MAX_REPORT_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_REPORT_KEYS = /(?:absolutePath|fixtureRoot|rawError|error|message|environment|env|rawContents|credential|secretValue)/i;
const SAFE_BOOLEAN_REPORT_KEYS = new Set(['ownerApprovedDeploymentEnvelope']);
const ABSOLUTE_PATH_FRAGMENT = /(?:^|[\s=:])\/(?:home|tmp|root|var|mnt|opt|usr|etc|proc|run|data)\/|[A-Za-z]:[\\/]/i;
const FIXTURE_CANARY = /FA_TEST_[A-Z0-9_]*(?:CANARY|NEVER_EXPORT)/i;

function sanitizeNumericBoolean(value, depth = 0) {
  if (depth > 8) throw fixedError('C20_FA_STAGED_DATASET_INVALID');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) throw fixedError('C20_FA_STAGED_DATASET_INVALID');
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 128) throw fixedError('C20_FA_STAGED_DATASET_INVALID');
    return value.map(item => sanitizeNumericBoolean(item, depth + 1));
  }
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw fixedError('C20_FA_STAGED_DATASET_INVALID');
  const sanitized = {};
  for (const [key, nested] of Object.entries(value)) {
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(key)) throw fixedError('C20_FA_STAGED_DATASET_INVALID');
    sanitized[key] = sanitizeNumericBoolean(nested, depth + 1);
  }
  return sanitized;
}

function relativePathIsSafe(value) {
  return typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) && !value.includes('\\') &&
    !value.includes('\0') && value.split('/').every(part => part && part !== '.' && part !== '..');
}

function validateReportValue(value, key = '', depth = 0) {
  if (depth > 14) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (typeof value === 'string') {
    if (value.length > 4000 || /[\x00-\x1f\x7f]/.test(value)) return false;
    if (key === 'relativePath' || key === 'pathLabel') return relativePathIsSafe(value);
    if (key === 'failureCode' || key === 'errorCode' || key === 'stageFailureCode') return SAFE_FAILURE_CODES.has(value);
    return !FIXTURE_CANARY.test(value) && !ABSOLUTE_PATH_FRAGMENT.test(value) &&
      !path.isAbsolute(value) && !/^[A-Za-z]:[\\/]/.test(value) && !value.startsWith('\\\\');
  }
  if (Array.isArray(value)) return value.length <= 4096 && value.every(item => validateReportValue(item, key, depth + 1));
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  for (const [nestedKey, nested] of Object.entries(value)) {
    const safeCodeField = ['failureCode', 'errorCode', 'stageFailureCode'].includes(nestedKey);
    const safeTypedBoolean = SAFE_BOOLEAN_REPORT_KEYS.has(nestedKey) && typeof nested === 'boolean';
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(nestedKey) ||
        (FORBIDDEN_REPORT_KEYS.test(nestedKey) && !safeCodeField && !safeTypedBoolean) ||
        !validateReportValue(nested, nestedKey, depth + 1)) return false;
  }
  return true;
}

function validateReport(report) {
  if (!report || Object.getPrototypeOf(report) !== Object.prototype || report.authority !== false ||
      report.fullRun !== false || report.receiptPublished !== false || report.productionActivated !== false ||
      report.ciAcceptanceClaimed !== false || !validateReportValue(report)) {
    throw fixedError('C20_FA_REPORT_WRITE_FAILED');
  }
  return report;
}

function createReportName(nonce = crypto.randomBytes(8).toString('hex'), milestone = 'C20-Fa') {
  if (typeof nonce !== 'string' || !/^[0-9a-f]{16}$/.test(nonce)) throw fixedError('C20_FA_REPORT_WRITE_FAILED');
  if (!['C20-Fa', 'C20-Fb'].includes(milestone)) throw fixedError('C20_FA_REPORT_WRITE_FAILED');
  return `blue-whale-c20-${milestone.slice(-2).toLowerCase()}-${nonce}.json`;
}

function publishReportSibling(fixtureRoot, report, nonce = undefined, milestone = 'C20-Fa') {
  const parent = path.dirname(fixtureRoot);
  const parentIdentity = directoryIdentity(parent, { code: 'C20_FA_REPORT_WRITE_FAILED' });
  const fileName = createReportName(nonce, milestone);
  const reportPath = path.join(parent, fileName);
  const bytes = Buffer.from(`${JSON.stringify(validateReport(report), null, 2)}\n`, 'utf8');
  if (bytes.length > MAX_REPORT_BYTES) throw fixedError('C20_FA_REPORT_WRITE_FAILED');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  let fd;
  let createdIdentity = null;
  try {
    fd = fs.openSync(reportPath, flags, 0o600);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.uid !== BigInt(process.getuid()) || opened.nlink !== 1n ||
        Number(opened.mode & 0o777n) !== 0o600) throw fixedError('C20_FA_REPORT_WRITE_FAILED');
    createdIdentity = { dev: String(opened.dev), ino: String(opened.ino) };
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const after = fs.lstatSync(reportPath, { bigint: true });
    const parentAfter = directoryIdentity(parent, { code: 'C20_FA_REPORT_WRITE_FAILED' });
    if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1n || after.uid !== BigInt(process.getuid()) ||
        Number(after.mode & 0o777n) !== 0o600 || String(after.dev) !== createdIdentity.dev ||
        String(after.ino) !== createdIdentity.ino || parentAfter.dev !== parentIdentity.dev ||
        parentAfter.ino !== parentIdentity.ino) throw fixedError('C20_FA_REPORT_WRITE_FAILED');
    const dirFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    if (createdIdentity) {
      try {
        const current = fs.lstatSync(reportPath, { bigint: true });
        if (!current.isSymbolicLink() && current.isFile() && current.nlink === 1n &&
            String(current.dev) === createdIdentity.dev && String(current.ino) === createdIdentity.ino) fs.unlinkSync(reportPath);
      } catch (_) {}
    }
    if (error?.code === 'C20_FA_REPORT_WRITE_FAILED') throw error;
    throw fixedError('C20_FA_REPORT_WRITE_FAILED');
  }
  return Object.freeze({ fileName, sha256: sha256(bytes), sizeBytes: bytes.length, mode: '0600' });
}

module.exports = Object.freeze({ MAX_REPORT_BYTES, sanitizeNumericBoolean, relativePathIsSafe,
  validateReportValue, validateReport, createReportName, publishReportSibling });
