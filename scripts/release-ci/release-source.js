'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { readLedger, assertLedgerIntegrity } = require('../../lib/services/release-ledger');
const { assertReleasePublishable } = require('./quarantined-releases');

const PUBLIC_ROOT_ANCESTOR = '2e1281517bd2a91a64d6c1cc04b54d9657b9098a';
const LEDGER_FILE = 'release-ledger.jsonl';
const SOURCE_PREFIX = 'gaia-release-source-';

function defaultExec(command, args, options = {}) {
  const env = { ...process.env, ...(options.env || {}) };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return execFileSync(command, args, { encoding: 'utf8', ...options, env });
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function oneReservation(entries, version) {
  const matches = entries.filter(entry => entry.version === version);
  if (matches.length !== 1) throw new Error(`Release ${version} must have exactly one ledger reservation.`);
  return matches[0];
}

function requireCleanCheckout(repoRoot, exec = defaultExec) {
  const status = exec('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repoRoot });
  if (status.trim()) throw new Error('Release reservation checkout must be clean, including untracked files.');
}

function committedLedger(repoRoot, exec = defaultExec, fsImpl = fs) {
  const disk = fsImpl.readFileSync(path.join(repoRoot, LEDGER_FILE));
  const committed = Buffer.from(exec('git', ['show', `HEAD:${LEDGER_FILE}`], { cwd: repoRoot }), 'utf8');
  if (!disk.equals(committed)) throw new Error('Release ledger must match the copy committed at reservation HEAD.');
  return disk.toString('utf8');
}

function verifyRevision(repoRoot, revision, exec = defaultExec) {
  exec('git', ['cat-file', '-e', `${revision}^{commit}`], { cwd: repoRoot });
  exec('git', ['merge-base', '--is-ancestor', PUBLIC_ROOT_ANCESTOR, revision], { cwd: repoRoot });
}

function verifyDetachedWorktree(worktree, revision, exec = defaultExec) {
  const head = exec('git', ['rev-parse', 'HEAD'], { cwd: worktree }).trim();
  if (head !== revision) throw new Error('Detached release worktree HEAD differs from the ledger revision.');
  const status = exec('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: worktree });
  if (status.trim()) throw new Error('Detached release worktree must be clean, including untracked files.');
  const submodules = exec('git', ['submodule', 'status', '--recursive'], { cwd: worktree });
  if (submodules.split(/\r?\n/).filter(Boolean).some(line => line[0] !== ' ')) {
    throw new Error('Detached release worktree submodules are not clean and initialized.');
  }
  return exec('git', ['rev-parse', 'HEAD^{tree}'], { cwd: worktree }).trim();
}

function fileHash(root, name, fsImpl = fs) {
  return sha256(fsImpl.readFileSync(path.join(root, name)));
}

function prepareReleaseSource({ repoRoot = process.cwd(), version, exec = defaultExec, fsImpl = fs, tempRoot = os.tmpdir() }) {
  if (typeof version !== 'string' || !version) throw new Error('Release version is required.');
  assertReleasePublishable(version);
  requireCleanCheckout(repoRoot, exec);
  const ledgerContent = committedLedger(repoRoot, exec, fsImpl);
  const entries = readLedger(ledgerContent);
  assertLedgerIntegrity(entries);
  const reservation = oneReservation(entries, version);
  verifyRevision(repoRoot, reservation.revision, exec);
  const reservationRevision = exec('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).trim();
  const privateRoot = fsImpl.mkdtempSync(path.join(tempRoot, SOURCE_PREFIX));
  const worktree = path.join(privateRoot, `${SOURCE_PREFIX}checkout`);
  try {
    exec('git', ['worktree', 'add', '--detach', worktree, reservation.revision], { cwd: repoRoot });
    const tree = verifyDetachedWorktree(worktree, reservation.revision, exec);
    return {
      version,
      revision: reservation.revision,
      reservation_revision: reservationRevision,
      worktree,
      tree,
      dockerfile_sha256: fileHash(worktree, 'Dockerfile', fsImpl),
      dockerignore_sha256: fileHash(worktree, '.dockerignore', fsImpl),
      command_manifest_sha256: fileHash(worktree, 'scripts/release-ci/command-manifest.js', fsImpl),
      ledger_sha256: sha256(Buffer.from(ledgerContent, 'utf8'))
    };
  } catch (error) {
    try { exec('git', ['worktree', 'remove', worktree], { cwd: repoRoot }); } catch (_) { fsImpl.rmSync(worktree, { recursive: true, force: true }); }
    fsImpl.rmSync(privateRoot, { recursive: true, force: true });
    throw error;
  }
}

function cleanupReleaseSource({ repoRoot = process.cwd(), worktree, exec = defaultExec }) {
  const resolved = path.resolve(worktree || '');
  if (path.basename(resolved).indexOf(SOURCE_PREFIX) !== 0) throw new Error('Refusing to remove an unrecognized release worktree.');
  exec('git', ['worktree', 'remove', resolved], { cwd: repoRoot });
  const parent = path.dirname(resolved);
  if (path.basename(parent).indexOf(SOURCE_PREFIX) === 0) require('fs').rmSync(parent, { recursive: true, force: true });
}

function verifyImageMetadata({ metadata, version, revision }) {
  if (!metadata || metadata.version !== version || metadata.revision !== revision || metadata.appDataFormatVersion !== 2) {
    throw new Error('Built image metadata does not match the reserved release identity.');
  }
  return true;
}

module.exports = {
  PUBLIC_ROOT_ANCESTOR,
  SOURCE_PREFIX,
  sha256,
  oneReservation,
  requireCleanCheckout,
  committedLedger,
  verifyRevision,
  verifyDetachedWorktree,
  prepareReleaseSource,
  cleanupReleaseSource,
  verifyImageMetadata
};
