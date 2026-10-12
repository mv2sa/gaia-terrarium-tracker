'use strict';

// Small, dependency-free guards shared by the pilot cost writer/measurement lane.
// They enforce fresh owner-only scratch/output directories, reject symlink ancestors,
// refuse to adopt stale worker evidence, and provide canonical repository-root git
// identity. Kept separate from pilot-costs.js so each module stays within budget.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CANONICAL_REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// Worker evidence names that must never be adopted from a previous run. Scoped to
// tracer/worker artifacts only: fixture databases legitimately carry -wal/-shm files.
const STALE_EVIDENCE_NAMES = Object.freeze(['worker-output.json', 'worker-config.json']);
const STALE_EVIDENCE_PREFIXES = Object.freeze(['trace-', 'time-']);

function assertNoSymlinkAncestors(targetPath) {
  const resolved = path.resolve(targetPath);
  const parts = resolved.split(path.sep).filter(Boolean);
  let current = path.sep;
  for (const part of parts) {
    current = path.join(current, part);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (_) {
      return; // Remaining path does not exist yet; nothing further to inspect.
    }
    if (st.isSymbolicLink()) {
      throw new Error(`SYMLINK_ANCESTOR_REJECTED: ${current} is a symbolic link (for ${resolved})`);
    }
  }
}

function assertOwnedDirectory(dir, label = 'directory') {
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${label} must be a concrete directory: ${dir}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${label} is not owned by the current user: ${dir}`);
  }
  const mode = st.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`${label} must be owner-only (0700): ${dir} mode ${mode.toString(8)}`);
  }
}

function ensureFreshOwnedDirectory(dir, label = 'directory') {
  assertNoSymlinkAncestors(dir);
  if (fs.existsSync(dir)) {
    assertOwnedDirectory(dir, label);
    return false;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNoSymlinkAncestors(dir);
  fs.chmodSync(dir, 0o700);
  assertOwnedDirectory(dir, label);
  return true;
}

function assertNoStaleWorkerEvidence(outputRoot, label = 'outputRoot') {
  assertNoSymlinkAncestors(outputRoot);
  if (!fs.existsSync(outputRoot)) return;
  assertOwnedDirectory(outputRoot, label);
  for (const name of fs.readdirSync(outputRoot)) {
    const stale = STALE_EVIDENCE_NAMES.includes(name) ||
      STALE_EVIDENCE_PREFIXES.some(prefix => name.startsWith(prefix));
    if (stale) {
      throw new Error(`STALE_EVIDENCE_REJECTED: refusing to adopt ${path.join(outputRoot, name)}`);
    }
  }
}

function assertTracedExecSucceeded(execResult, label = 'traced exec') {
  if (!execResult || typeof execResult !== 'object') {
    throw new Error(`${label} produced no exec result`);
  }
  if (execResult.timedOut === true) {
    throw new Error(`${label} timed out; refusing to read worker output`);
  }
  if (execResult.signal) {
    throw new Error(`${label} was killed by signal ${execResult.signal}; refusing to read worker output`);
  }
  if (execResult.code !== 0) {
    throw new Error(`${label} exited with code ${execResult.code}; refusing to read worker output`);
  }
}

function gitHead(repoRoot = CANONICAL_REPO_ROOT) {
  const commit = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) {
    throw new Error(`Git HEAD is not a valid object id: ${commit}`);
  }
  return commit;
}

function gitDirty(repoRoot = CANONICAL_REPO_ROOT) {
  const out = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain'], { encoding: 'utf8' });
  return out.trim().length > 0;
}

// Canonical measured identity: the code-tree digest is authoritative. A dirty tree makes
// HEAD descriptive only, never a claim that the checkout matches the recorded commit.
function captureGitIdentity(repoRoot = CANONICAL_REPO_ROOT) {
  const commit = gitHead(repoRoot);
  const dirty = gitDirty(repoRoot);
  return Object.freeze({
    commit,
    dirty,
    headDescriptiveOnly: dirty,
    identitySource: dirty ? 'CODE_TREE_DIGEST_AUTHORITATIVE' : 'HEAD_AND_CODE_TREE'
  });
}

module.exports = {
  CANONICAL_REPO_ROOT,
  STALE_EVIDENCE_NAMES,
  STALE_EVIDENCE_PREFIXES,
  assertNoSymlinkAncestors,
  assertOwnedDirectory,
  ensureFreshOwnedDirectory,
  assertNoStaleWorkerEvidence,
  assertTracedExecSucceeded,
  gitHead,
  gitDirty,
  captureGitIdentity
};
