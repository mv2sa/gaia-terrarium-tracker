'use strict';

// Release identity ledger (Amora 2.0 A2-12.3, docs/release-distribution.md §4).
//
// A git-tracked, append-only JSONL file is the durable write-once authority for release
// identity reservation.  Registry tags and git tags are convenience checks only — they are
// never the authority.  The ledger must be reserved before future publication and refuse
// re-use.  Fail closed on malformed, unreadable, or ambiguous state.
//
// Dry-run is default; mutation requires explicit `apply: true` and uses atomic durable file
// write (temp → fsync → rename → parent-directory fsync).

const path = require('path');
const {
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY
} = require('../image-repository-policy');

const DUAL_IMAGE_REPOSITORIES = Object.freeze([
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY
]);

// ── SemVer ──────────────────────────────────────────────────────────────────
// Strict SemVer without leading `v`, without build metadata (`+…`), and
// without leading zeros in numeric segments.
const SEMVER_IDENTIFIER = '(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_PATTERN = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${SEMVER_IDENTIFIER}(?:\\.${SEMVER_IDENTIFIER})*)?$`
);

const FULL_SHA_PATTERN = /^[a-f0-9]{40}$/;
const ISO_8601_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const RESERVED_BY_PATTERN = /^[^\s].{0,254}$/;

const REQUIRED_FIELDS = ['version', 'revision', 'reserved_at', 'reserved_by'];

// ── Pure validators ─────────────────────────────────────────────────────────

function isStrictSemver(version) {
  return typeof version === 'string' && SEMVER_PATTERN.test(version);
}

function isFullRevision(revision) {
  return typeof revision === 'string' && FULL_SHA_PATTERN.test(revision);
}

function isValidTimestamp(ts) {
  return typeof ts === 'string' && ISO_8601_PATTERN.test(ts) && !Number.isNaN(Date.parse(ts));
}

function isValidReservedBy(who) {
  return typeof who === 'string' && RESERVED_BY_PATTERN.test(who);
}

// ── Ledger entry validation ─────────────────────────────────────────────────

function validateEntry(entry) {
  const errors = [];
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: ['Entry must be a plain object.'] };
  }

  for (const field of REQUIRED_FIELDS) {
    if (!(field in entry)) errors.push(`Missing required field: ${field}.`);
  }

  const extraFields = Object.keys(entry).filter(k => !REQUIRED_FIELDS.includes(k));
  if (extraFields.length > 0) {
    errors.push(`Unexpected fields: ${extraFields.join(', ')}.`);
  }

  if (errors.length > 0) return { valid: false, errors };

  if (!isStrictSemver(entry.version)) {
    errors.push(`Invalid SemVer version: ${String(entry.version)}.`);
  }
  if (!isFullRevision(entry.revision)) {
    errors.push(`Invalid revision (must be a 40-character lowercase hex SHA): ${String(entry.revision)}.`);
  }
  if (!isValidTimestamp(entry.reserved_at)) {
    errors.push(`Invalid ISO 8601 timestamp: ${String(entry.reserved_at)}.`);
  }
  if (!isValidReservedBy(entry.reserved_by)) {
    errors.push(`Invalid reserved_by (non-empty, max 255 chars): ${String(entry.reserved_by)}.`);
  }

  return { valid: errors.length === 0, errors };
}

// ── Ledger parsing ──────────────────────────────────────────────────────────
// Blank lines are tolerated (skipped).  Malformed lines are fatal — the
// ledger is the authority, so ambiguity is an error.

function parseLedgerLine(line, lineNumber) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (_err) {
    throw new Error(`Ledger line ${lineNumber} is not valid JSON: ${line}`);
  }
  const result = validateEntry(parsed);
  if (!result.valid) {
    throw new Error(`Ledger line ${lineNumber} has invalid entry: ${result.errors.join(' ')}`);
  }
  return parsed;
}

function readLedger(content) {
  if (typeof content !== 'string') {
    throw new Error('Ledger content must be a string.');
  }
  const lines = content.split('\n');
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '') continue;
    entries.push(parseLedgerLine(trimmed, i + 1));
  }
  return entries;
}

// ── Uniqueness ──────────────────────────────────────────────────────────────

function findDuplicateVersions(entries) {
  const seen = new Map();
  const duplicates = [];
  for (const entry of entries) {
    if (seen.has(entry.version)) {
      duplicates.push(entry.version);
    }
    seen.set(entry.version, true);
  }
  return duplicates;
}

function assertLedgerIntegrity(entries) {
  const duplicates = findDuplicateVersions(entries);
  if (duplicates.length > 0) {
    throw new Error(`Ledger contains duplicate versions: ${duplicates.join(', ')}.`);
  }
}

function isVersionReserved(entries, version) {
  return entries.some(e => e.version === version);
}

// ── Serialization ───────────────────────────────────────────────────────────

function formatLedgerEntry(entry) {
  return JSON.stringify(entry, REQUIRED_FIELDS);
}

// ── Atomic durable file write ───────────────────────────────────────────────
// temp → fsync → rename → parent-directory fsync

function fsyncDirectory(fs, directory) {
  const handle = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

function atomicAppend({ fs, ledgerPath, newContent }) {
  const tempPath = `${ledgerPath}.tmp`;
  const payload = Buffer.from(newContent);
  const handle = fs.openSync(tempPath, 'w', 0o644);
  try {
    const written = fs.writeSync(handle, payload);
    if (written !== payload.length) {
      throw new Error('Incomplete ledger write.');
    }
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(tempPath, ledgerPath);
  fsyncDirectory(fs, path.dirname(ledgerPath));
}

// ── Git/GHCR existence check seams ──────────────────────────────────────────
// Convenience checks only — the ledger is the authority.  Treat any
// unknown, auth, network, or garbled outcome as an error (fail closed).

function checkGitTagExists({ version, exec }) {
  const tagRef = `refs/tags/v${version}`;
  const result = exec('git', ['ls-remote', '--tags', 'origin', tagRef]);
  if (result.status !== 0) {
    throw new Error(
      `Unable to query git tag ${tagRef}; refusing to proceed.\n${result.stderr}`.trim()
    );
  }
  const output = result.stdout.trim();
  if (output === '') return { exists: false };
  if (FULL_SHA_PATTERN.test(output.split(/\s+/)[0])) return { exists: true };
  throw new Error(`Garbled git ls-remote output for ${tagRef}: ${output}`);
}

const GHCR_UNUSED_PATTERN = /manifest unknown|no such manifest|manifest[^\n]*not found/i;

function checkGhcrTagExists({ version, exec, imageRepository }) {
  const imageRef = `${imageRepository}:${version}`;
  const result = exec('docker', ['buildx', 'imagetools', 'inspect', imageRef]);
  if (result.status === 0) return { exists: true };
  const combined = `${result.stdout}\n${result.stderr}`;
  const authenticatedNotFound = result.stdout === '' &&
    new RegExp(`^ERROR: ${imageRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: not found(?:\\r?\\n)?$`)
      .test(result.stderr);
  if (authenticatedNotFound) return { exists: false };
  if (GHCR_UNUSED_PATTERN.test(combined)) return { exists: false };
  throw new Error(
    `Unable to determine GHCR tag status for ${imageRef}; refusing to proceed.\n${combined.trim()}`
  );
}

// ── Reserve release ID ──────────────────────────────────────────────────────

function reserveReleaseId({
  fs: fsImpl,
  ledgerPath,
  version,
  revision,
  reservedBy,
  clock = () => new Date().toISOString(),
  apply = false,
  exec = null,
  imageRepositories = null,
  logger = console
}) {
  // 1. Validate the proposed entry
  const reservedAt = clock();
  const entry = { version, revision, reserved_at: reservedAt, reserved_by: reservedBy };
  const validation = validateEntry(entry);
  if (!validation.valid) {
    throw new Error(`Invalid reservation: ${validation.errors.join(' ')}`);
  }

  // 2. Read and validate the existing ledger
  let content;
  try {
    content = fsImpl.readFileSync(ledgerPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      content = '';
    } else {
      throw new Error(`Unable to read ledger at ${ledgerPath}: ${err.message}`);
    }
  }

  const entries = readLedger(content);
  assertLedgerIntegrity(entries);

  // 3. Check version uniqueness in ledger (the authority)
  if (isVersionReserved(entries, version)) {
    throw new Error(`Version ${version} is already reserved in the ledger.`);
  }

  // 4. Convenience existence checks (fail closed on any ambiguity)
  if (exec) {
    const gitResult = checkGitTagExists({ version, exec });
    if (gitResult.exists) {
      logger.warn(`Warning: git tag v${version} already exists on origin.`);
    }
    const reposToCheck = Array.isArray(imageRepositories)
      ? imageRepositories
      : DUAL_IMAGE_REPOSITORIES;

    for (const repo of reposToCheck) {
      const ghcrResult = checkGhcrTagExists({ version, exec, imageRepository: repo });
      if (ghcrResult.exists) {
        logger.warn(`Warning: GHCR tag ${repo}:${version} already exists.`);
      }
    }
  }

  // 5. Write
  const newLine = formatLedgerEntry(entry);
  if (!apply) {
    logger.log(`[dry-run] Would reserve version ${version} at revision ${revision}.`);
    logger.log(`[dry-run] Entry: ${newLine}`);
    return { applied: false, entry };
  }

  const newContent = content.endsWith('\n') || content === ''
    ? `${content}${newLine}\n`
    : `${content}\n${newLine}\n`;

  atomicAppend({ fs: fsImpl, ledgerPath, newContent });
  logger.log(`Reserved version ${version} at revision ${revision}.`);
  return { applied: true, entry };
}

module.exports = {
  SEMVER_PATTERN,
  FULL_SHA_PATTERN,
  ISO_8601_PATTERN,
  REQUIRED_FIELDS,
  GHCR_UNUSED_PATTERN,
  DUAL_IMAGE_REPOSITORIES,
  isStrictSemver,
  isFullRevision,
  isValidTimestamp,
  isValidReservedBy,
  validateEntry,
  parseLedgerLine,
  readLedger,
  findDuplicateVersions,
  assertLedgerIntegrity,
  isVersionReserved,
  formatLedgerEntry,
  fsyncDirectory,
  atomicAppend,
  checkGitTagExists,
  checkGhcrTagExists,
  reserveReleaseId
};
