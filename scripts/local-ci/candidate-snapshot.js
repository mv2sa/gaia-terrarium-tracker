'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { git, sourceIdentity, digest } = require('./candidate-inputs');
const { fingerprintInputs } = require('./input-fingerprint');
const { HEADROOM_BYTES, assessResourceReadiness, assertHeavyRunAdmission, assertSnapshotReadiness,
  candidateInodeEstimate } = require('./resource-readiness');

function validateScratchParent(parent = os.tmpdir(), { cwd = process.cwd(), candidate = null, requiredBytes = 0,
  io = fs, checkSpace = true } = {}) {
  // npm prepends ancestor .bin directories. Never nest beneath the origin or
  // any installed dependencies, even when that nested directory is ignored.
  if (!path.isAbsolute(parent) || io.realpathSync(parent) !== parent || !io.lstatSync(parent).isDirectory() ||
      parent.split(path.sep).includes('.slim')) {
    throw new Error('Unsafe candidate scratch root.');
  }
  if (parent === cwd || parent.startsWith(cwd + path.sep)) {
    throw new Error('Unsafe candidate scratch root: scratch parent must be outside the checkout' +
      (parent === os.tmpdir() ? ' (inherited TMPDIR is checkout-local; pass --scratch-parent with an external directory).' : '.'));
  }
  if (candidate?.dependencyRoot) {
    const toolRoot = path.dirname(path.dirname(candidate.dependencyRoot));
    if (parent === toolRoot || parent.startsWith(toolRoot + path.sep)) throw new Error('Scratch must be outside the prepared toolset.');
  }
  let ancestor = parent;
  while (true) {
    const stat = io.lstatSync(ancestor);
    if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) {
      const octalMode = (stat.mode & 0o7777).toString(8).padStart(4, '0');
      throw new Error(`Snapshot parent ancestry must not be writable by other users without the sticky bit (offending ancestor: ${ancestor}, mode ${octalMode}).`);
    }
    try {
      io.lstatSync(path.join(ancestor, 'node_modules'));
      throw new Error(`Snapshot ancestor contains installed dependencies (${path.join(ancestor, 'node_modules')}).`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const next = path.dirname(ancestor); if (next === ancestor) break; ancestor = next;
  }
  if (checkSpace) {
    const space = io.statfsSync(parent);
    if (space.bavail * space.bsize < requiredBytes + HEADROOM_BYTES) {
      throw new Error('Insufficient snapshot disk space; use --scratch-parent /absolute/private/disk-backed-directory outside the checkout and npm ancestors. No shared data was removed.');
    }
  }
  return parent;
}

function privateDirectory(cwd, candidate, parent = os.tmpdir(), requiredBytes = 0, { checkSpace = true } = {}) {
  validateScratchParent(parent, { cwd, candidate, requiredBytes, io: fs, checkSpace });
  const directory = fs.mkdtempSync(path.join(parent, 'candidate-'));
  try {
    fs.chmodSync(directory, 0o700);
    return directory;
  } catch (error) {
    try { fs.rmSync(directory, { recursive: true }); } catch (_) { error.cleanupUnknown = true; }
    throw error;
  }
}

// Same logical input and root-relative depth as root/dependencies/node_modules
// in captureToolset. No alternate directory-hash format or origin dependency read.
function dependencyFingerprint(dependencyRoot) {
  return fingerprintInputs({ inputs: [{ id: 'node-dependencies', kind: 'tree', path: dependencyRoot }],
    allowedRoots: [path.dirname(path.dirname(dependencyRoot))] }).digest;
}

// Diagnostic only: authoritative acceptance still uses input-fingerprint. Record
// logical names, modes and hashes, never contents, link targets or absolute paths.
function dependencyManifest(root) {
  const entries = {};
  let count = 0, bytes = 0;
  function walk(file, relative) {
    if (++count > 100000) throw new Error('Dependency diagnostic entry limit.');
    const stat = fs.lstatSync(file);
    const item = { mode: stat.mode & 0o7777, type: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : stat.isFile() ? 'file' : 'special' };
    if (item.type === 'link') item.sha256 = digest(fs.readlinkSync(file));
    if (item.type === 'file') {
      const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(65536);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        let size;
        while ((size = fs.readSync(fd, buffer, 0, buffer.length, null))) {
          bytes += size;
          if (bytes > 4 * 1024 ** 3) throw new Error('Dependency diagnostic byte limit.');
          hash.update(buffer.subarray(0, size));
        }
      } finally { fs.closeSync(fd); }
      item.sha256 = hash.digest('hex');
    }
    entries[relative] = item;
    if (item.type === 'directory') for (const name of fs.readdirSync(file).sort()) {
      if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new Error('Unsafe dependency diagnostic name.');
      walk(path.join(file, name), relative ? `${relative}/${name}` : name);
    }
  }
  walk(root, '');
  return entries;
}

function dependencyFailure(checkout, before) {
  const after = dependencyManifest(path.join(checkout, 'node_modules'));
  const changes = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter(name => JSON.stringify(before[name]) !== JSON.stringify(after[name]))
    .map(name => ({ path: `node_modules/${name}`, category: !before[name] ? 'added' : !after[name] ? 'removed' : 'changed', before: before[name], after: after[name] }));
  const directory = path.join(checkout, '.local-ci-tmp');
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) throw new Error('Unsafe snapshot diagnostic directory.');
  const text = JSON.stringify({ version: 1, category: 'dependencies', changes });
  if (Buffer.byteLength(text) > 16 * 1024 ** 2) throw new Error('Dependency diagnostic report limit.');
  fs.writeFileSync(path.join(directory, 'snapshot-integrity.json'), text, { flag: 'wx', mode: 0o600 });
  return new Error(`Snapshot inputs changed during full gate: dependencies; ${changes.length} paths; ${JSON.stringify(changes.slice(0, 10).map(change => change.path))}`);
}

function copyDependencies(source, destination, expectedDigest) {
  if (dependencyFingerprint(source) !== expectedDigest) throw new Error('Prepared dependencies differ.');
  const directories = [];
  function inspect(directory) {
    directories.push({ relative: path.relative(source, directory), mode: fs.lstatSync(directory).mode & 0o7777 });
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      if (stat.isDirectory()) inspect(file);
      else if (stat.isSymbolicLink()) {
        // Absolute links would still read the prepared installation after copying.
        // Keep legitimate relative aliases verbatim, never rebase or rewrite them.
        const target = fs.realpathSync(file), relative = path.relative(source, target);
        if (path.isAbsolute(fs.readlinkSync(file)) || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
          throw new Error('Nonportable dependency symlink.');
        }
      }
    }
  }
  inspect(source);
  fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  // cpSync preserves regular-file modes but creates directories using its default
  // mkdir mode and the caller's umask. Restore only owned copied directories,
  // deepest first, without following any link or changing the process umask.
  for (const { relative, mode } of directories.reverse()) {
    const directory = path.join(destination, relative);
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) throw new Error('Unsafe copied dependency directory.');
    fs.chmodSync(directory, mode);
  }
  if (dependencyFingerprint(source) !== expectedDigest) throw new Error('Prepared dependencies changed during copy.');
  if (dependencyFingerprint(destination) !== expectedDigest) throw new Error('Snapshot dependencies differ.');
}

function candidateSourceBytes(cwd, candidate) {
  if (Number.isSafeInteger(candidate.sourceBytes) && candidate.sourceBytes >= 0) {
    return candidate.sourceBytes;
  }
  let total = 0;
  if (Array.isArray(candidate.entries)) {
    for (const entry of candidate.entries) {
      if (Number.isSafeInteger(entry.size) && entry.size >= 0) {
        total += entry.size;
      } else if (cwd && typeof entry.path === 'string') {
        try {
          const stat = fs.lstatSync(path.join(cwd, entry.path));
          total += stat.size;
        } catch {
          // ignore unreadable/missing entry in fallback
        }
      }
    }
  }
  return total;
}

function candidateRequiredBytes(cwd, candidate) {
  const depBytes = candidate.accounting?.depBytes ?? candidate.accounting?.dependencies?.bytes ?? (candidate.dependencyRoot ? (candidate.accounting?.bytes || 0) : 0);
  const sourceBytes = candidateSourceBytes(cwd, candidate);
  const requiredBytes = depBytes + sourceBytes;
  if (!Number.isSafeInteger(depBytes) || depBytes < 0 || !Number.isSafeInteger(sourceBytes) || sourceBytes < 0 ||
      !Number.isSafeInteger(requiredBytes)) throw new Error('Unable to determine candidate byte requirements; no snapshot was created.');
  return requiredBytes;
}

function qualifyCandidateSnapshot({ cwd, candidate, scratchParent, resourceObservers = {}, admission } = {}) {
  if (admission) assertHeavyRunAdmission(admission);
  if (candidate.entries.some(entry => entry.path.startsWith('.local-ci-tmp/') || entry.path.startsWith('node_modules/'))) {
    throw new Error('Generated/dependency roots must not be tracked.');
  }
  const requiredBytes = candidateRequiredBytes(cwd, candidate);
  let inodeEstimate;
  try { inodeEstimate = candidateInodeEstimate(candidate); }
  catch (_) { throw new Error('Unable to determine candidate inode requirements; no snapshot was created.'); }
  const selectedScratch = validateScratchParent(scratchParent, { cwd, candidate, requiredBytes, io: fs, checkSpace: false });
  const readinessObservers = admission ? { ...resourceObservers, admission: () => {
    assertHeavyRunAdmission(admission);
    return { status: 'clear', lease: 'owned-by-this-run' };
  } } : resourceObservers;
  const readiness = assessResourceReadiness({ target: selectedScratch, requiredBytes,
    requiredInodes: inodeEstimate.requiredInodes, fsImpl: fs, observers: readinessObservers, includeAdmission: Boolean(admission) });
  readiness.inodes = { ...readiness.inodes, estimate: 'lower-bound', basis: inodeEstimate.basis };
  if (readiness.status === 'ready') readiness.status = 'conditional';
  assertSnapshotReadiness(readiness, { requireAdmission: Boolean(admission) });
  return { requiredBytes, inodeEstimate, selectedScratch, readiness };
}

function createCandidateSnapshot({ cwd, candidate, scratchParent, resourceObservers = {}, admission } = {}) {
  const { requiredBytes, selectedScratch, readiness } = qualifyCandidateSnapshot({ cwd, candidate, scratchParent, resourceObservers, admission });
  const directory = privateDirectory(cwd, candidate, selectedScratch, requiredBytes, { checkSpace: false });
  const checkout = path.join(directory, 'checkout');
  const cleanup = () => {
    fs.rmSync(directory, { recursive: true });
  };
  try {
    fs.mkdirSync(checkout, { mode: 0o700 });
    git(checkout, ['init', '-q', '--template=']);
    git(checkout, ['config', 'core.hooksPath', '/dev/null']);
    // A self-contained pack, never a linked worktree or shared config/refs.
    const pack = git(cwd, ['pack-objects', '--stdout', '--revs'], {
      input: `${candidate.candidateTree}\n${candidate.comparisonBase}\n`, encoding: null
    });
    git(checkout, ['index-pack', '--stdin'], { input: pack });
    git(checkout, ['update-ref', 'refs/remotes/origin/master', candidate.comparisonBase]);
    git(checkout, ['update-ref', '--no-deref', 'HEAD', candidate.comparisonBase]);
    git(checkout, ['read-tree', '--reset', '-u', candidate.candidateTree]);
    // HEAD is the same pinned base before and after committing an identical tree.
    if (sourceIdentity(checkout).sourceDigest !== candidate.sourceDigest) throw new Error('Snapshot source differs from candidate.');
    if (!candidate.dependencyRoot) throw new Error('Prepared dependencies differ.');
    copyDependencies(candidate.dependencyRoot, path.join(checkout, 'node_modules'), candidate.dependencyDigest);
    const dependenciesBefore = dependencyManifest(path.join(checkout, 'node_modules'));
    if (dependencyFingerprint(path.join(checkout, 'node_modules')) !== candidate.dependencyDigest) throw new Error('Snapshot dependencies changed during diagnostic capture.');
    fs.writeFileSync(path.join(directory, 'python-source.json'), JSON.stringify({ version: 1, root: checkout,
      origin: cwd, tree: candidate.candidateTree }), { flag: 'wx', mode: 0o600 });
    function verify() {
      if (admission) assertHeavyRunAdmission(admission);
      const after = sourceIdentity(checkout);
      if (after.sourceDigest !== candidate.sourceDigest) throw new Error('Snapshot inputs changed during full gate: sourceDigest.');
      if (after.candidateTree !== candidate.candidateTree) throw new Error('Snapshot inputs changed during full gate: candidateTree.');
      if (git(checkout, ['rev-parse', 'origin/master']).trim() !== candidate.comparisonBase) throw new Error('Snapshot inputs changed during full gate: comparisonBase.');
      if (git(checkout, ['rev-parse', 'HEAD']).trim() !== candidate.comparisonBase) throw new Error('Snapshot inputs changed during full gate: HEAD.');
      if (dependencyFingerprint(path.join(checkout, 'node_modules')) !== candidate.dependencyDigest) throw dependencyFailure(checkout, dependenciesBefore);
    }
    return { cwd: checkout, cleanup, verify, resourceReadiness: readiness };
  } catch (error) {
    try { cleanup(); } catch (_) { error.cleanupUnknown = true; }
    if (error.code === 'ENOSPC') {
      const failure = new Error('Snapshot ran out of disk space; use --scratch-parent /absolute/private/disk-backed-directory. Only the owned snapshot was removed.');
      if (error.cleanupUnknown) failure.cleanupUnknown = true;
      throw failure;
    }
    throw error;
  }
}

function createCandidateInspector({ cwd, candidate, scratchParent }) {
  const directory = privateDirectory(cwd, candidate, scratchParent);
  const checkout = path.join(directory, 'checkout');
  const cleanup = () => fs.rmSync(directory, { recursive: true });
  try {
    fs.mkdirSync(path.join(checkout, 'scripts/local-ci'), { recursive: true, mode: 0o700 });
    const entries = ['command-manifest.js', 'snapshot-runner.js'].map(name => {
      const entry = candidate.entries.find(entry => entry.path === `scripts/local-ci/${name}`);
      if (!entry || !['100644', '100755'].includes(entry.mode)) throw new Error('Missing regular candidate inspection policy.');
      const bytes = git(cwd, ['cat-file', 'blob', entry.oid], { encoding: null });
      if (digest(bytes) !== entry.sha256) throw new Error('Candidate inspection policy differs.');
      fs.writeFileSync(path.join(checkout, entry.path), bytes, { mode: entry.mode === '100755' ? 0o755 : 0o644, flag: 'wx' });
      return entry;
    });
    const verify = () => {
      for (const entry of entries) {
        const file = path.join(checkout, entry.path);
        if (!fs.lstatSync(file).isFile() || digest(fs.readFileSync(file)) !== entry.sha256) throw new Error('Inspection policy changed.');
      }
    };
    return { cwd: checkout, cleanup, verify };
  } catch (error) { cleanup(); throw error; }
}

module.exports = { createCandidateSnapshot, qualifyCandidateSnapshot, candidateRequiredBytes, createCandidateInspector, dependencyFingerprint, validateScratchParent };
