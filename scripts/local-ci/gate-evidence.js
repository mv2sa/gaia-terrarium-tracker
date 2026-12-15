'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { FlakeLedger } = require('./flake-ledger');
const { journeyOutput, visualOutput } = require('./command-manifest');
const { isSuiteTimingEnvelope, MAX_BYTES: MAX_SUITE_TIMING_BYTES } = require('./jest-suite-timings');

const LIMITS = Object.freeze({ entries: 4096, bytes: 256 * 1024 ** 2, summary: 1024 * 1024 });
const NODE_FILES = new Set(['coverage-final.json', 'coverage-summary.json', 'node-policy.json', 'eligible-sources.json']);
const fail = category => new Error(`Gate evidence retention failed: ${category}`);
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeMs, stat.ctimeMs].join(':');

function privateDirectory(directory) {
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw fail('unsafe-storage');
}

function commandsSummary(results = []) {
  if (!Array.isArray(results) || results.length > 256) throw fail('command-limit');
  return results.map(result => {
    if (typeof result.id !== 'string' || result.id.length > 8192 || !['pass', 'fail', 'warn', 'error', 'skipped-by-fail-fast'].includes(result.status)) throw fail('command-shape');
    return { id: result.id, status: result.status,
      durationMs: Number.isSafeInteger(result.durationMs) && result.durationMs >= 0 ? result.durationMs : null,
      signal: ['SIGINT', 'SIGTERM', 'SIGKILL'].includes(result.signal) ? result.signal : null };
  });
}

function browserArtifact(relative) {
  return (relative.startsWith('test-results/') && /\/(?:[^/]+-(?:actual|expected|diff)\.png|test-failed-\d+\.png|trace\.zip|error-context\.md|\.last-run\.json)$/.test(relative)) ||
    relative === 'playwright-report/index.html' || /^playwright-report\/data\/[a-f0-9]+\.(?:png|zip|md)$/.test(relative);
}

function copyArtifacts(snapshot, target, limits, { browserOnly = false, output, budget = { entries: 0, bytes: 0 } } = {}) {
  let { entries, bytes } = budget;
  const artifacts = [];
  function walk(relative, accepts, source = relative) {
    // Optional observations are outside blocking artifact retention and its entry budget.
    if (/^\.local-ci-tmp\/node-coverage-[A-Za-z0-9]+\/native-jest-(?:suite-timings|recurrence)\.json$/.test(relative)) return;
    if (++entries > limits.entries) throw fail('entry-limit');
    const file = path.join(snapshot, source);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink() || fs.realpathSync(file) !== file || (!stat.isDirectory() && !stat.isFile())) throw fail('unsafe-artifact');
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw fail('unsafe-name');
        walk(`${relative}/${name}`, accepts, `${source}/${name}`);
      }
      return;
    }
    if (!accepts(relative)) return;
    if (stat.size > limits.bytes - bytes) throw fail('byte-limit');
    const destination = path.join(target, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    const input = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const output = fs.openSync(destination, 'wx', 0o600);
    const hash = crypto.createHash('sha256'); let copied = 0;
    try {
      if (identity(fs.fstatSync(input)) !== identity(stat)) throw fail('unstable-artifact');
      const buffer = Buffer.alloc(65536); let count;
      while ((count = fs.readSync(input, buffer, 0, buffer.length, null))) {
        if (count > limits.bytes - bytes) throw fail('byte-limit');
        hash.update(buffer.subarray(0, count)); bytes += count; copied += count;
        let written = 0;
        while (written < count) {
          const size = fs.writeSync(output, buffer, written, count - written);
          if (!size) throw fail('short-write');
          written += size;
        }
      }
      if (copied !== stat.size || identity(fs.fstatSync(input)) !== identity(stat) || identity(fs.lstatSync(file)) !== identity(stat)) throw fail('unstable-artifact');
    } finally { fs.closeSync(input); fs.closeSync(output); }
    artifacts.push({ path: relative, bytes: copied, sha256: hash.digest('hex') });
  }
  if (snapshot && !browserOnly) {
    walk('.local-ci-tmp/snapshot-integrity.json', relative => relative === '.local-ci-tmp/snapshot-integrity.json');
    // Never copy HOME, environment, source, care fixtures, logs or arbitrary caches.
    for (const name of ['.local-ci-tmp/gate-node-evidence', 'coverage']) {
      walk(name, relative => NODE_FILES.has(path.posix.basename(relative)) && path.posix.dirname(relative) === name);
    }
    // A failed Node policy deliberately withholds conventional published maps.
    // Its fresh run-owned raw map and policy remain useful failure diagnostics.
    const scratch = path.join(snapshot, '.local-ci-tmp');
    if (fs.existsSync(scratch)) {
      if (!fs.lstatSync(scratch).isDirectory() || fs.realpathSync(scratch) !== scratch) throw fail('unsafe-scratch');
      const names = fs.readdirSync(scratch);
      if (names.length > limits.entries) throw fail('entry-limit');
      for (const name of names.filter(name => /^node-coverage-[A-Za-z0-9]+$/.test(name))) {
        const directory = `.local-ci-tmp/${name}`;
        walk(directory, relative => path.posix.dirname(relative) === directory && NODE_FILES.has(path.posix.basename(relative)));
      }
    }
    walk('.local-ci-tmp/gate-browser-evidence', relative => {
      const match = /^\.local-ci-tmp\/gate-browser-evidence\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/(.+)$/.exec(relative);
      return !!match && browserArtifact(match[1]);
    });
  }
  // Never traverse another live journey's output. Keep the retained layout
  // identical to serial commands and leave the final interrupted-run sweep intact.
  if (output) walk('test-results', browserArtifact, output);
  else if (snapshot) for (const directory of ['test-results', 'playwright-report']) walk(directory, browserArtifact);
  Object.assign(budget, { entries, bytes });
  return { artifacts, entries, bytes };
}

function copyOptionalNativeTimings(snapshot, target, limits, copied) {
  if (!snapshot) return;
  let partial;
  const removeOwnedPartial = () => {
    if (!partial) return;
    try {
      const current = fs.lstatSync(partial.file);
      if (current.isFile() && !current.isSymbolicLink() &&
          current.dev === partial.dev && current.ino === partial.ino) fs.unlinkSync(partial.file);
    } catch (_) { /* Unknown ownership is never permission to remove another file. */ }
  };
  try {
    const canonicalSnapshot = fs.realpathSync(snapshot);
    const pointer = path.join(canonicalSnapshot, '.local-ci-tmp/gate-native-jest.json');
    const directoryStat = fs.lstatSync(path.dirname(pointer));
    if (!directoryStat.isDirectory() || directoryStat.uid !== process.getuid() || (directoryStat.mode & 0o077) ||
        fs.realpathSync(path.dirname(pointer)) !== path.dirname(pointer)) return;
    const readPrivate = (file, maxBytes) => {
      const before = fs.lstatSync(file);
      if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid() ||
          (before.mode & 0o077) || fs.realpathSync(file) !== file || before.size > maxBytes) throw new Error('unsafe');
      const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const opened = fs.fstatSync(descriptor);
        if (identity(opened) !== identity(before)) throw new Error('unstable');
        const buffer = Buffer.alloc(maxBytes + 1);
        const size = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
        if (size !== before.size || size > maxBytes || identity(fs.fstatSync(descriptor)) !== identity(before) ||
            identity(fs.lstatSync(file)) !== identity(before) || fs.realpathSync(file) !== file) throw new Error('unstable');
        return buffer.subarray(0, size).toString('utf8');
      } finally { fs.closeSync(descriptor); }
    };
    const ref = JSON.parse(readPrivate(pointer, 1024));
    if (!ref || Object.keys(ref).sort().join(',') !== 'directory,version' ||
        ref.version !== 1 || !/^node-coverage-[A-Za-z0-9]+$/.test(ref.directory)) return;
    const source = path.join(canonicalSnapshot, '.local-ci-tmp', ref.directory, 'native-jest-suite-timings.json');
    const parent = fs.lstatSync(path.dirname(source));
    if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077) ||
        fs.realpathSync(path.dirname(source)) !== path.dirname(source)) return;
    const value = JSON.parse(readPrivate(source, MAX_SUITE_TIMING_BYTES));
    if (!isSuiteTimingEnvelope(value)) return;
    const text = JSON.stringify(value);
    const bytes = Buffer.byteLength(text);
    if (copied.entries + 1 > limits.entries || bytes > limits.bytes - copied.bytes) return;
    const destination = path.join(target, 'node-suite-timings.json');
    if (fs.existsSync(destination)) return;
    let descriptor;
    try {
      descriptor = fs.openSync(destination, 'wx', 0o600);
      const created = fs.fstatSync(descriptor);
      partial = { file: destination, dev: created.dev, ino: created.ino };
      const buffer = Buffer.from(text);
      let offset = 0;
      while (offset < buffer.length) {
        const count = fs.writeSync(descriptor, buffer, offset, buffer.length - offset, offset);
        if (count <= 0) throw new Error('Incomplete optional timing write.');
        offset += count;
      }
      const opened = fs.fstatSync(descriptor), current = fs.lstatSync(destination);
      if (!current.isFile() || current.isSymbolicLink() || opened.dev !== created.dev ||
          opened.ino !== created.ino || current.dev !== created.dev || current.ino !== created.ino ||
          opened.size !== bytes || current.size !== bytes || (current.mode & 0o077) ||
          current.nlink !== 1 || fs.realpathSync(destination) !== destination) throw new Error('Output identity changed.');
      fs.closeSync(descriptor); descriptor = undefined;
      const digest = crypto.createHash('sha256').update(text).digest('hex');
      copied.artifacts.push({ path: 'node-suite-timings.json', bytes, sha256: digest });
      copied.entries += 1; copied.bytes += bytes;
      partial = undefined;
    } catch (_error) {
      if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch (_) {} }
      removeOwnedPartial();
    }
  } catch (_) {
    removeOwnedPartial();
  }
}

function browserEvidenceCapture(snapshot, limits = LIMITS) {
  const budget = { entries: 0, bytes: 0 };
  const seen = new Set();
  return commandId => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(commandId) || seen.has(commandId)) throw fail('browser-command-id');
    seen.add(commandId);
    const scratch = path.join(snapshot, '.local-ci-tmp');
    if (!fs.lstatSync(scratch).isDirectory() || fs.realpathSync(scratch) !== scratch) throw fail('unsafe-scratch');
    const directory = path.join(scratch, 'gate-browser-evidence');
    privateDirectory(directory);
    const target = path.join(directory, commandId);
    // Never overwrite an earlier capture or follow a preexisting target.
    fs.mkdirSync(target, { mode: 0o700 });
    try { return copyArtifacts(snapshot, target, limits, { browserOnly: true, output: journeyOutput(commandId) || visualOutput(commandId), budget }); }
    catch (error) { fs.rmSync(target, { recursive: true, force: true }); throw error; }
  };
}

function mapResultStatus(r) {
  if (r.signal) return 'infra_failure';
  const s = typeof r.status === 'string' ? r.status.trim().toLowerCase() : '';
  if (s === 'pass' || s === 'passed' || s === 'success') return 'passed';
  if (s === 'fail' || s === 'failed' || s === 'failure') return 'failed';
  if (s === 'skipped' || s === 'skip' || s === 'pending' || s === 'todo' || s === 'skipped-by-fail-fast') return 'skipped';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'missing') return 'missing';
  return 'infra_failure';
}

function recordPassiveOutcomes({ gitDir, candidate, results = [], testOutcomes = [] }) {
  try {
    const ledgerDir = path.join(gitDir, 'flake-ledger');
    const ledger = new FlakeLedger({ directory: ledgerDir });
    try { ledger.load(); } catch (_) {}

    const authCandidate = candidate?.sourceDigest || candidate?.fingerprint || candidate?.candidateTree || null;
    const authToolset = candidate?.toolchainDigest || null;
    const authEnv = candidate?.environmentDigest || null;

    const outcomes = [];
    if (Array.isArray(testOutcomes)) {
      for (const t of testOutcomes) {
        if (!t || typeof t !== 'object') continue;
        const candidateMismatch = Boolean(t.candidate && authCandidate && t.candidate !== authCandidate);
        const toolsetMismatch = Boolean(t.toolset && authToolset && t.toolset !== authToolset);
        const envMismatch = Boolean(t.environment && authEnv && t.environment !== authEnv);
        const incomplete = Boolean(
          t.incompleteIdentity ||
          !authCandidate ||
          !authToolset ||
          !authEnv ||
          candidateMismatch ||
          toolsetMismatch ||
          envMismatch
        );

        outcomes.push({
          testId: t.testId,
          status: mapResultStatus(t),
          candidate: authCandidate || 'unknown-candidate',
          toolset: authToolset || 'unknown-toolset',
          environment: authEnv || 'unknown-env',
          seed: t.seed !== undefined ? t.seed : null,
          attempt: t.attempt || 1,
          durationMs: t.durationMs,
          kind: 'test',
          isCommand: false,
          incompleteIdentity: incomplete
        });
      }
    }

    if (Array.isArray(results)) {
      for (const r of results) {
        if (!r || typeof r !== 'object') continue;
        const id = r.testId || r.id;
        if (!id) continue;
        const isCmd = !r.testId;
        const status = mapResultStatus(r);
        outcomes.push({
          testId: id,
          commandId: isCmd ? id : undefined,
          status,
          candidate: authCandidate || 'unknown-candidate',
          toolset: authToolset || 'unknown-toolset',
          environment: authEnv || 'unknown-env',
          seed: r.seed !== undefined ? r.seed : (isCmd ? 'gate' : null),
          attempt: r.attempt || 1,
          durationMs: r.durationMs,
          kind: isCmd ? 'command' : 'test',
          isCommand: isCmd,
          incompleteIdentity: Boolean(!authCandidate || !authToolset || !authEnv)
        });
      }
    }

    if (outcomes.length > 0) {
      ledger.recordOutcomes(outcomes);
      ledger.save();
    }
    return { status: 'saved' };
  } catch (_) {
    console.warn('[gate-evidence] Warning: passive flake ledger persistence skipped (storage unavailable or unwritable).');
    return { status: 'failed', warning: 'storage unavailable or unwritable' };
  }
}

function readNativeOutcomes(snapshot, identityComplete) {
  if (!snapshot) return [];
  const pointer = path.join(snapshot, '.local-ci-tmp/gate-native-jest.json');
  if (!fs.existsSync(pointer)) return [];
  function read(file, bytes) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file || stat.size > bytes ||
        stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('UNSAFE_NATIVE_REPORT');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  try {
    const ref = read(pointer, 1024);
    if (ref.version !== 1 || !/^node-coverage-[A-Za-z0-9]+$/.test(ref.directory)) throw new Error('INVALID_NATIVE_POINTER');
    const report = read(path.join(snapshot, '.local-ci-tmp', ref.directory, 'native-jest-outcomes.json'), 64 * 1024);
    if (report.version !== 1 || !Array.isArray(report.testCases) || report.testCases.length > 200) throw new Error('INVALID_NATIVE_REPORT');
    const outcomes = report.testCases.map(test => {
      if (!/^jest:[a-f0-9]{64}$/.test(test.testId) || test.seed !== '42' ||
          !['passed', 'failed', 'skipped', 'cancelled', 'infra_failure'].includes(test.status) ||
          typeof test.incompleteIdentity !== 'boolean') throw new Error('INVALID_NATIVE_CASE');
      return { testId: test.testId, status: test.status, seed: test.seed,
        durationMs: test.durationMs, incompleteIdentity: test.incompleteIdentity || !identityComplete };
    });
    fs.unlinkSync(pointer); // Consume once; later fallback preservation must not replay cases.
    return outcomes;
  } catch (_) {
    console.warn('[gate-evidence] Native Jest diagnostic unavailable (missing, unsafe or invalid report).');
    return [];
  }
}

function gateEvidence(cwd, limits = LIMITS) {
  const { git } = require('./candidate-inputs');
  const gitDir = git(cwd, ['rev-parse', '--absolute-git-dir']).trim();
  const directory = path.join(gitDir, 'ex02-gate-evidence');
  privateDirectory(directory);
  let lastLedgerStatus = { status: 'idle' };
  function preserve({ snapshot, runId, candidate, startedAt, endedAt, status, results = [], retentionFailed = false,
    testOutcomes = [], nativeIdentityComplete = true }) {
    if (!['passed', 'failed'].includes(status) || !/^[a-f0-9-]{36}$/.test(runId)) throw fail('summary-identity');
    const slot = path.join(directory, status === 'passed' ? 'last-success' : 'last-failure');
    const pending = path.join(directory, 'pending');
    // Called only under the existing worktree full-gate lock. At most two slots
    // plus one bounded interrupted write are retained, not an accumulating ledger.
    if (fs.existsSync(pending)) { privateDirectory(pending); fs.rmSync(pending, { recursive: true }); }
    privateDirectory(pending);
    try {
      if (snapshot && !results.length) {
        const progress = path.join(snapshot, '.local-ci-tmp/gate-progress.json');
        if (fs.existsSync(progress)) {
          const stat = fs.lstatSync(progress);
          if (!stat.isFile() || fs.realpathSync(progress) !== progress || stat.size > limits.summary) throw fail('unsafe-progress');
          results = JSON.parse(fs.readFileSync(progress, 'utf8'));
        }
      }
      const copied = copyArtifacts(snapshot, pending, limits);
      copyOptionalNativeTimings(snapshot, pending, limits, copied);
      const summary = { version: 1, runId, status, acceptanceReceipt: false, startedAt, endedAt, retentionFailed,
        candidate: Object.fromEntries(['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase']
          .filter(key => typeof candidate?.[key] === 'string').map(key => [key, candidate[key]])),
        commands: commandsSummary(results), ...copied };
      const text = JSON.stringify(summary);
      if (Buffer.byteLength(text) > limits.summary) throw fail('summary-limit');
      fs.writeFileSync(path.join(pending, 'summary.json'), text, { flag: 'wx', mode: 0o600 });
      if (fs.existsSync(slot)) { privateDirectory(slot); fs.rmSync(slot, { recursive: true }); }
      fs.renameSync(pending, slot);

      lastLedgerStatus = recordPassiveOutcomes({ gitDir, candidate, results,
        testOutcomes: [...testOutcomes, ...readNativeOutcomes(snapshot, nativeIdentityComplete)] });

      return slot;
    } catch (error) { fs.rmSync(pending, { recursive: true, force: true }); throw error; }
  }
  return {
    preserve,
    getLedger: () => {
      const ledger = new FlakeLedger({ directory: path.join(gitDir, 'flake-ledger') });
      try { ledger.load(); } catch (_) {}
      return ledger;
    },
    getLastLedgerStatus: () => ({ ...lastLedgerStatus })
  };
}

module.exports = { gateEvidence, browserEvidenceCapture };
