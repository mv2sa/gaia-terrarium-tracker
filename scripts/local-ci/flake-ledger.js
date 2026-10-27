'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIN_ENVELOPE_BYTES = 32;
// Default diagnostic history limits:
// 64KB cap as approved in tracker bounded diagnostic history.
// With ~300-350 bytes per normalized outcome record, 200 entries comfortably fits
// inside the 64KB envelope while preserving history across 64 individual test repeat runs
// or ~10 full-gate runs (each recording ~20 commands).
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_BYTES = 64 * 1024; // 64 KB cap
const LEDGER_FILENAME = 'flake-ledger.json';
const LOCK_DIRNAME = '.flake-ledger.lock';

const COMPARABLE_STATUSES = new Set(['passed', 'failed']);

function normalizeStatus(status) {
  if (typeof status !== 'string') return 'infra_failure';
  const s = status.trim().toLowerCase();
  if (s === 'passed' || s === 'pass' || s === 'success') return 'passed';
  if (s === 'failed' || s === 'fail' || s === 'failure') return 'failed';
  if (s === 'skipped' || s === 'skip' || s === 'pending' || s === 'todo' || s === 'skipped-by-fail-fast') return 'skipped';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'missing') return 'missing';
  return 'infra_failure';
}

function normalizeOutcome(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('INVALID_OUTCOME: record must be an object');
  }
  const isCommand = raw.isCommand === true || raw.kind === 'command' || (!raw.testId && Boolean(raw.commandId));
  const rawId = typeof raw.testId === 'string' && raw.testId.trim()
    ? raw.testId.trim()
    : (isCommand && typeof raw.commandId === 'string' && raw.commandId.trim() ? raw.commandId.trim() : null);
  if (!rawId || rawId.length > 500) {
    throw new Error('INVALID_OUTCOME: testId must be a non-empty string <= 500 characters');
  }
  const testId = rawId;

  const status = normalizeStatus(raw.status);

  const rawCand = typeof raw.candidate === 'string' ? raw.candidate.trim() : '';
  const rawTool = typeof raw.toolset === 'string' ? raw.toolset.trim() : '';
  const rawEnv = typeof raw.environment === 'string' ? raw.environment.trim() : '';

  const missingIdentity = !rawCand || rawCand.length > 200 || rawCand.startsWith('unknown-') ||
                           !rawTool || rawTool.length > 200 || rawTool.startsWith('unknown-') ||
                           !rawEnv || rawEnv.length > 200 || rawEnv.startsWith('unknown-') ||
                          raw.incompleteIdentity === true;

  const candidate = rawCand && rawCand.length <= 200 ? rawCand : 'unknown-candidate';
  const toolset = rawTool && rawTool.length <= 200 ? rawTool : 'unknown-toolset';
  const environment = rawEnv && rawEnv.length <= 200 ? rawEnv : 'unknown-env';

  let seed = null;
  if (raw.seed !== undefined && raw.seed !== null) {
    const s = String(raw.seed).trim();
    if (s.length <= 100) seed = s;
  } else if (isCommand) {
    seed = 'command';
  }

  const attempt = Number.isSafeInteger(raw.attempt) && raw.attempt > 0 ? raw.attempt : 1;
  const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
    ? raw.durationMs
    : null;

  return {
    testId,
    status,
    candidate,
    toolset,
    environment,
    seed,
    attempt,
    durationMs,
    incompleteIdentity: Boolean(missingIdentity || (!isCommand && !seed)),
    kind: isCommand ? 'command' : 'test',
    isCommand,
    timestamp: typeof raw.timestamp === 'string' && raw.timestamp.length <= 100
      ? raw.timestamp
      : new Date().toISOString()
  };
}

function isComparableOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') return false;
  if (outcome.incompleteIdentity === true) return false;
  if (!COMPARABLE_STATUSES.has(outcome.status)) return false;
  if (!outcome.candidate || outcome.candidate.startsWith('unknown-')) return false;
  if (!outcome.toolset || outcome.toolset.startsWith('unknown-')) return false;
  if (!outcome.environment || outcome.environment.startsWith('unknown-')) return false;
  if (!outcome.testId) return false;
  if (!outcome.isCommand && (outcome.seed === null || outcome.seed === undefined || outcome.seed === '')) return false;
  return true;
}

function makeComparableKey(outcome) {
  // Delimiter-collision-safe key via JSON array
  return JSON.stringify([
    outcome.candidate,
    outcome.toolset,
    outcome.environment,
    outcome.testId,
    outcome.isCommand ? 'command' : (outcome.seed ?? null)
  ]);
}

function findSuspectedFlakes(records) {
  if (!Array.isArray(records)) return [];

  const groups = new Map();
  for (const record of records) {
    if (!isComparableOutcome(record)) continue;
    const key = makeComparableKey(record);
    if (!groups.has(key)) {
      groups.set(key, {
        testId: record.testId,
        candidate: record.candidate,
        toolset: record.toolset,
        environment: record.environment,
        seed: record.seed,
        passed: 0,
        failed: 0,
        attempts: 0,
        isCommand: Boolean(record.isCommand)
      });
    }
    const g = groups.get(key);
    g.attempts++;
    if (record.status === 'passed') g.passed++;
    else if (record.status === 'failed') g.failed++;
  }

  const flakes = [];
  for (const group of groups.values()) {
    if (group.passed > 0 && group.failed > 0) {
      if (group.isCommand) {
        flakes.push({
          testId: group.testId,
          commandId: group.testId,
          candidate: group.candidate,
          toolset: group.toolset,
          environment: group.environment,
          seed: group.seed,
          passes: group.passed,
          failures: group.failed,
          totalAttempts: group.attempts,
          suspectedFlake: false,
          commandInstabilitySuspicion: true,
          classification: 'command_instability_suspicion'
        });
      } else {
        flakes.push({
          testId: group.testId,
          candidate: group.candidate,
          toolset: group.toolset,
          environment: group.environment,
          seed: group.seed,
          passes: group.passed,
          failures: group.failed,
          totalAttempts: group.attempts,
          suspectedFlake: true,
          commandInstabilitySuspicion: false,
          classification: 'suspected_flake'
        });
      }
    }
  }

  return flakes;
}

function validateDirectorySecurity(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') {
    throw new Error('UNSAFE_LEDGER_DIRECTORY: directory path must be a non-empty string');
  }
  const resolved = path.resolve(dirPath);

  // Check all ancestors for symlinks
  let curr = resolved;
  while (curr !== path.dirname(curr)) {
    if (fs.existsSync(curr) && fs.lstatSync(curr).isSymbolicLink()) {
      throw new Error(`UNSAFE_LEDGER_DIRECTORY: ancestor is a symbolic link: ${curr}`);
    }
    curr = path.dirname(curr);
  }

  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }

  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`UNSAFE_LEDGER_DIRECTORY: path is not a directory: ${resolved}`);
  }
  if (fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`UNSAFE_LEDGER_DIRECTORY: directory cannot be a symbolic link: ${resolved}`);
  }
  if (process.getuid && stat.uid !== process.getuid()) {
    throw new Error(`UNSAFE_LEDGER_DIRECTORY: directory must be owned by current user (uid ${process.getuid()})`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`UNSAFE_LEDGER_DIRECTORY: directory permissions must be owner-only (0700): ${resolved}`);
  }

  return resolved;
}

function validateFileSecurity(filePath, maxBytes) {
  if (!fs.existsSync(filePath)) return false;

  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink()) {
    throw new Error(`UNSAFE_LEDGER_FILE: target file cannot be a symbolic link: ${filePath}`);
  }
  if (!lstat.isFile()) {
    throw new Error(`UNSAFE_LEDGER_FILE: target must be a regular file: ${filePath}`);
  }
  if (lstat.nlink !== 1) {
    throw new Error(`UNSAFE_LEDGER_FILE: target file hardlinks prohibited (nlink = ${lstat.nlink})`);
  }
  if (process.getuid && lstat.uid !== process.getuid()) {
    throw new Error(`UNSAFE_LEDGER_FILE: target file must be owned by current user (uid ${process.getuid()})`);
  }
  if ((lstat.mode & 0o077) !== 0) {
    throw new Error(`UNSAFE_LEDGER_FILE: target file permissions must be owner-only (0600): ${filePath}`);
  }
  if (lstat.size > maxBytes) {
    throw new Error(`OVERSIZE_LEDGER_FILE: file size (${lstat.size} bytes) exceeds limit (${maxBytes} bytes) before reading`);
  }

  return true;
}

class FlakeLedger {
  constructor({ directory = null, maxEntries = DEFAULT_MAX_ENTRIES, maxBytes = DEFAULT_MAX_BYTES } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_ENVELOPE_BYTES || maxBytes > 50 * 1024 * 1024) {
      throw new Error(`INVALID_MAX_BYTES: maxBytes must be between ${MIN_ENVELOPE_BYTES} and 50MB (received ${maxBytes})`);
    }
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000) {
      throw new Error(`INVALID_MAX_ENTRIES: maxEntries must be between 1 and 100000 (received ${maxEntries})`);
    }

    this.directory = directory;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entries = [];
    this.loadedDigest = null;
  }

  recordOutcome(raw) {
    const normalized = normalizeOutcome(raw);
    this.entries.push(normalized);
    this._prune();
    return normalized;
  }

  recordOutcomes(rawList) {
    if (!Array.isArray(rawList)) throw new Error('INVALID_ARGUMENT: outcomes must be an array');
    const recorded = [];
    for (const raw of rawList) {
      recorded.push(this.recordOutcome(raw));
    }
    return recorded;
  }

  getEntries() {
    return [...this.entries];
  }

  getSuspectedFlakes() {
    return findSuspectedFlakes(this.entries);
  }

  _prune() {
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    }
  }

  save(dir = this.directory) {
    const resolvedDir = validateDirectorySecurity(dir);
    const targetFile = path.join(resolvedDir, LEDGER_FILENAME);
    const lockDir = path.join(resolvedDir, LOCK_DIRNAME);

    // Lock contention protection
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
    } catch (err) {
      if (err.code === 'EEXIST') {
        throw new Error('LEDGER_LOCK_CONTENTION: concurrent ledger operation in progress');
      }
      throw err;
    }

    try {
      // If target file exists, check file security & verify it is not foreign JSON
      const exists = validateFileSecurity(targetFile, this.maxBytes);
      if (exists) {
        const rawExisting = fs.readFileSync(targetFile, 'utf8');
        try {
          const parsed = JSON.parse(rawExisting);
          if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
            throw new Error('FOREIGN_JSON_OVERWRITE_PREVENTED: target file is not a valid flake ledger');
          }
          const currentDigest = crypto.createHash('sha256').update(rawExisting).digest('hex');
          if (currentDigest !== this.loadedDigest) throw new Error('LEDGER_CHANGED_RELOAD_REQUIRED');
        } catch (parseErr) {
          throw new Error(`FOREIGN_JSON_OVERWRITE_PREVENTED: existing target file is corrupt or foreign: ${parseErr.message}`);
        }
      }

      this._prune();

      let serialized = JSON.stringify({ version: 1, entries: this.entries }, null, 2);
      while (Buffer.byteLength(serialized, 'utf8') > this.maxBytes && this.entries.length > 0) {
        this.entries.shift();
        serialized = JSON.stringify({ version: 1, entries: this.entries }, null, 2);
      }

      if (Buffer.byteLength(serialized, 'utf8') > this.maxBytes) {
        throw new Error('OVERSIZE_LEDGER_ENVELOPE: serialized ledger exceeds maxBytes even after pruning');
      }

      const tempFile = path.join(resolvedDir, `.tmp-${crypto.randomUUID()}.json`);
      const fd = fs.openSync(tempFile, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, serialized, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }

      try {
        fs.renameSync(tempFile, targetFile);
        this.loadedDigest = crypto.createHash('sha256').update(serialized).digest('hex');
      } catch (err) {
        try { fs.unlinkSync(tempFile); } catch (_) {}
        throw err;
      }

      // Fsync directory to ensure atomic metadata persistence
      const dirFd = fs.openSync(resolvedDir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } finally {
      try {
        fs.rmdirSync(lockDir);
      } catch (_) {}
    }
  }

  load(dir = this.directory) {
    const resolvedDir = validateDirectorySecurity(dir);
    const targetFile = path.join(resolvedDir, LEDGER_FILENAME);

    if (!fs.existsSync(targetFile)) { this.loadedDigest = null; return []; }

    validateFileSecurity(targetFile, this.maxBytes);

    const raw = fs.readFileSync(targetFile, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`MALFORMED_LEDGER_FILE: JSON parse error: ${err.message}`);
    }

    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error('MALFORMED_LEDGER_FILE: schema validation failed; expected version 1 and entries array');
    }

    this.entries = parsed.entries.map(normalizeOutcome);
    this.loadedDigest = crypto.createHash('sha256').update(raw).digest('hex');
    this._prune();
    return this.getEntries();
  }
}

function createFlakeLedger(options) {
  return new FlakeLedger(options);
}

module.exports = {
  FlakeLedger,
  createFlakeLedger,
  normalizeOutcome,
  normalizeStatus,
  isComparableOutcome,
  makeComparableKey,
  findSuspectedFlakes,
  validateDirectorySecurity,
  validateFileSecurity,
  MIN_ENVELOPE_BYTES,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_BYTES,
  LEDGER_FILENAME
};
