'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const PREPARATION = 'Prepare an OFFLINE filesystem snapshot or completed export/recovery artifact whose actual consistency boundary covers ALL selected notes/cache files and the genuine existing installation/app-data-format.json marker required for populated startup. Supply its existing manifest, provenance, selection and omissions to independent qualification. A manifest, chmod, read-only bind or hash of a mutable directory is NOT proof. Configure an independently reviewed trusted acquisition verifier before launch. Authority history and private media are omitted; raw sensor authority and held DLA exports are forbidden.';

function assertPlainAncestors(target) {
  const absolute = path.resolve(target);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error('UNSAFE_PATH: ancestor link rejected');
    if (current !== absolute && !stat.isDirectory()) throw new Error('UNSAFE_PATH: non-directory ancestor');
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;
}

function verifyDescriptor(fd, source, sourceRoot) {
  const actual = fs.realpathSync(`/proc/self/fd/${fd}`);
  if (actual !== source || !actual.startsWith(`${sourceRoot}/`)) throw new Error('SOURCE_DESCRIPTOR_OUTSIDE_ROOT');
}

// Low-level bounded copy only. This does NOT qualify a mutable source snapshot.
function safeCopyFileWithNoFollow(source, destination, { sourceRoot, maxBytes = MAX_FILE_BYTES } = {}) {
  if (!sourceRoot) throw new Error('SOURCE_ROOT_REQUIRED');
  source = path.resolve(source);
  sourceRoot = path.resolve(sourceRoot);
  assertPlainAncestors(source);
  assertPlainAncestors(destination);
  const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let out;
  try {
    verifyDescriptor(fd, source, sourceRoot);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new Error('UNSAFE_FILE: regular non-hardlinked file required');
    if (before.size > BigInt(maxBytes)) throw new Error('SOURCE_SIZE_LIMIT');
    out = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    copyBytes(fd, out, Number(before.size));
    verifyDescriptor(fd, source, sourceRoot);
    assertPlainAncestors(source);
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true })) ||
        !sameFile(before, fs.lstatSync(source, { bigint: true }))) throw new Error('SOURCE_CHANGED_DURING_COPY');
    fs.fsyncSync(out);
  } finally {
    if (out !== undefined) fs.closeSync(out);
    fs.closeSync(fd);
  }
}

function copyBytes(fd, out, size) {
  const buffer = Buffer.alloc(64 * 1024);
  let offset = 0;
  while (offset < size) {
    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!count) throw new Error('SOURCE_SHORT_READ');
    let written = 0;
    while (written < count) {
      const n = fs.writeSync(out, buffer, written, count - written, offset + written);
      if (!n) throw new Error('DESTINATION_SHORT_WRITE');
      written += n;
    }
    offset += count;
  }
}

function isExcludedSourceEntry(relative) {
  return relative.replace(/\\/g, '/').split('/').some(part => {
    const name = part.toLowerCase();
    return /auth|credential|secret|token|sensor-authority/.test(name) ||
      ['.git', '.ssh', '.aws', '.gnupg', '.npmrc', '.netrc', '.keeper-reports',
        'safety-acceptance.json', 'onboarding-checklist.json', 'beta-privacy-consent.json',
        'support.log'].includes(name) || /^\.env(?:\.|$)/.test(name) || /\.(?:key|pem|p12|pfx)$/.test(name);
  });
}

function blocked(reason, capabilities) {
  const error = new Error(`MIRROR_LAUNCH_BLOCKED: ${reason} ${PREPARATION}`);
  error.capabilities = { ...capabilities, complete: false, immutableInputQualified: false,
    consistencyBoundaryVerified: false, authorityHistory: 'omitted', launchAllowed: false };
  throw error;
}

function hashFile(filename, root) {
  assertPlainAncestors(filename);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    verifyDescriptor(fd, filename, root);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_FILE_BYTES)) throw new Error('UNSAFE_BUNDLE_FILE');
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(65536);
    let position = 0;
    while (position < Number(before.size)) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - position), position);
      if (!count) throw new Error('SOURCE_SHORT_READ');
      hash.update(buffer.subarray(0, count));
      position += count;
    }
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true })) ||
        !sameFile(before, fs.lstatSync(filename, { bigint: true }))) throw new Error('SOURCE_CHANGED_DURING_COPY');
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function validateSelection(selection) {
  if (!Array.isArray(selection) || !selection.length || selection.length > 10000) throw new Error('INVALID_SELECTION');
  const seen = new Set();
  let total = 0;
  for (const entry of selection) {
    if (!entry || typeof entry.path !== 'string' ||
        (!/^(notes|cache)\/[a-zA-Z0-9_./-]+$/.test(entry.path) && entry.path !== 'installation/app-data-format.json') ||
        entry.path.split('/').some(p => !p || p === '.' || p === '..') || isExcludedSourceEntry(entry.path) ||
        !/\.(?:json|jsonl|ndjson|txt|md|csv)$/i.test(entry.path) ||
        /\.(?:db|sqlite|sqlite3)(?:-|$)/i.test(entry.path) || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_FILE_BYTES || seen.has(entry.path)) {
      throw new Error('INVALID_SELECTION: unsafe, duplicate, secret or authority path');
    }
    seen.add(entry.path);
    total += entry.size;
  }
  if (total > 256 * 1024 * 1024) throw new Error('BUNDLE_SIZE_LIMIT');
}

function verifySelectedFiles(root, manifest) {
  for (const entry of manifest.selection) {
    const filename = path.join(root, entry.path);
    if (hashFile(filename, root) !== entry.sha256 || fs.lstatSync(filename).size !== entry.size) throw new Error('BUNDLE_HASH_MISMATCH');
  }
}

function readManifestBytes(filename, root) {
  assertPlainAncestors(filename);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    verifyDescriptor(fd, filename, root);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 1024n * 1024n) throw new Error('UNSAFE_MANIFEST');
    const buffer = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) throw new Error('SOURCE_SHORT_READ');
      offset += count;
    }
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true })) ||
        !sameFile(before, fs.lstatSync(filename, { bigint: true }))) throw new Error('SOURCE_CHANGED_DURING_COPY');
    return buffer;
  } finally { fs.closeSync(fd); }
}

// Parsing/hash checking is consistency checking, NOT provenance qualification.
// The returned handle must be admitted by an independently trusted verifier.
function readBundleManifest(bundle) {
  if (!bundle || !path.isAbsolute(bundle)) throw new Error('ABSOLUTE_BUNDLE_REQUIRED');
  const root = path.resolve(bundle);
  assertPlainAncestors(root);
  const filename = path.join(root, 'manifest.json');
  const bytes = readManifestBytes(filename, root);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  const manifest = JSON.parse(bytes.toString('utf8'));
  if (manifest.version !== 1 || manifest.kind !== 'notes-cache' ||
      !manifest.provenance || manifest.provenance.boundary !== 'entire-artifact' ||
      typeof manifest.provenance.artifactId !== 'string' || !manifest.provenance.artifactId ||
      !Array.isArray(manifest.omissions) || !['authority-history', 'credentials', 'private-media'].every(o => manifest.omissions.includes(o))) {
    throw new Error('INVALID_MANIFEST: provenance, selection and omissions required');
  }
  validateSelection(manifest.selection);
  const revalidate = () => {
    if (hashFile(filename, root) !== digest) throw new Error('MANIFEST_CHANGED');
    verifySelectedFiles(root, manifest);
  };
  revalidate();
  return { root, manifest, digest, revalidate };
}

function immutableFilesystem(bundle) {
  const result = spawnSync('/usr/bin/findmnt', ['--json', '--output', 'TARGET,SOURCE,FSTYPE,OPTIONS', '--target', bundle],
    { encoding: 'utf8', timeout: 3000, env: { PATH: '/usr/bin:/bin' } });
  if (result.error || result.status !== 0) throw new Error('IMMUTABLE_FILESYSTEM_PROBE_UNAVAILABLE');
  const mount = JSON.parse(result.stdout).filesystems?.[0];
  if (!mount || mount.target !== bundle || !['squashfs', 'erofs'].includes(mount.fstype) ||
      !mount.options.split(',').includes('ro')) throw new Error('IMMUTABLE_FILESYSTEM_REQUIRED: mount root must be read-only squashfs/erofs; live directory binds do not qualify');
  return mount;
}

function qualifySnapshot(bundle, capabilities, { verifyAcquisition } = {}) {
  try {
    if (!bundle) throw new Error('No qualified immutable offline bundle supplied');
    assertPlainAncestors(bundle);
    const mount = immutableFilesystem(path.resolve(bundle));
    const artifact = readBundleManifest(bundle);
    // An immutable image establishes an image boundary, not how production was
    // acquired. There is deliberately no unsigned-manifest "approval" switch.
    // A deployment-specific trusted acquisition verifier is still required.
    if (!verifyAcquisition) {
      blocked(`Immutable ${mount.fstype} image checked (${artifact.manifest.selection.length} selected files), but no trusted offline acquisition provenance verifier is configured.`,
        { ...capabilities, immutableFilesystemVerified: true });
    }
    const proof = verifyAcquisition({ artifact, mount });
    if (!proof || proof.artifactDigest !== artifact.digest || proof.artifactId !== artifact.manifest.provenance.artifactId ||
        proof.boundary !== 'entire-artifact') throw new Error('ACQUISITION_PROOF_DOES_NOT_BIND_SELECTION');
    const revalidate = artifact.revalidate;
    artifact.revalidate = () => {
      if (JSON.stringify(immutableFilesystem(artifact.root)) !== JSON.stringify(mount)) throw new Error('IMMUTABLE_MOUNT_CHANGED');
      revalidate();
    };
    artifact.revalidate();
    artifact.qualification = 'immutable-filesystem-and-trusted-acquisition';
    return artifact;
  } catch (error) {
    if (error.capabilities) throw error;
    blocked(error.message, capabilities);
  }
}

function copyQualifiedSelection(artifact, state) {
  artifact.revalidate();
  for (const entry of artifact.manifest.selection) {
    const destination = path.join(state, entry.path);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    safeCopyFileWithNoFollow(path.join(artifact.root, entry.path), destination, { sourceRoot: artifact.root });
    if (hashFile(destination, state) !== entry.sha256) throw new Error('COPIED_HASH_MISMATCH');
  }
  artifact.revalidate();
}

module.exports = { MAX_FILE_BYTES, PREPARATION, assertPlainAncestors, safeCopyFileWithNoFollow,
  isExcludedSourceEntry, qualifySnapshot, readBundleManifest, immutableFilesystem,
  copyQualifiedSelection, hashFile };
