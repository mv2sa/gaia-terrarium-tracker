'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

function copyArtifacts(snapshot, target, limits, { browserOnly = false, budget = { entries: 0, bytes: 0 } } = {}) {
  let { entries, bytes } = budget;
  const artifacts = [];
  function walk(relative, accepts) {
    if (++entries > limits.entries) throw fail('entry-limit');
    const file = path.join(snapshot, relative);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink() || fs.realpathSync(file) !== file || (!stat.isDirectory() && !stat.isFile())) throw fail('unsafe-artifact');
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw fail('unsafe-name');
        walk(`${relative}/${name}`, accepts);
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
  if (snapshot) for (const directory of ['test-results', 'playwright-report']) walk(directory, browserArtifact);
  Object.assign(budget, { entries, bytes });
  return { artifacts, entries, bytes };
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
    try { return copyArtifacts(snapshot, target, limits, { browserOnly: true, budget }); }
    catch (error) { fs.rmSync(target, { recursive: true, force: true }); throw error; }
  };
}

function gateEvidence(cwd, limits = LIMITS) {
  const { git } = require('./candidate-inputs');
  const directory = path.join(git(cwd, ['rev-parse', '--absolute-git-dir']).trim(), 'ex02-gate-evidence');
  privateDirectory(directory);
  function preserve({ snapshot, runId, candidate, startedAt, endedAt, status, results = [], retentionFailed = false }) {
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
      const summary = { version: 1, runId, status, acceptanceReceipt: false, startedAt, endedAt, retentionFailed,
        candidate: Object.fromEntries(['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase']
          .filter(key => typeof candidate?.[key] === 'string').map(key => [key, candidate[key]])),
        commands: commandsSummary(results), ...copied };
      const text = JSON.stringify(summary);
      if (Buffer.byteLength(text) > limits.summary) throw fail('summary-limit');
      fs.writeFileSync(path.join(pending, 'summary.json'), text, { flag: 'wx', mode: 0o600 });
      if (fs.existsSync(slot)) { privateDirectory(slot); fs.rmSync(slot, { recursive: true }); }
      fs.renameSync(pending, slot);
      return slot;
    } catch (error) { fs.rmSync(pending, { recursive: true, force: true }); throw error; }
  }
  return { preserve };
}

module.exports = { gateEvidence, browserEvidenceCapture };
