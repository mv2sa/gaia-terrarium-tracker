'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fsyncDirectory, writeFileAtomicDurable } = require('../../lib/atomic-write');

function fail(message) {
  throw Object.assign(new Error(message), { code: 'EVERGREEN_MIGRATION_RECOVERY_FAILED' });
}
function sha(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function allowed(relative) {
  return relative === 'terrariums.json' || relative === 'app-data-format.json' ||
    /^[a-z0-9][a-z0-9_-]{0,63}\/(?:enclosure_baseline\.(?:json|txt)|terrarium\.json)$/.test(relative);
}
function components(relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) fail('Recovery path is invalid.');
  const parts = relative.split(path.sep);
  if (parts.some(part => !part || part === '.' || part === '..')) fail('Recovery path component is invalid.');
  return parts;
}
function directoryFlags(fsImpl) {
  return fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY | (fsImpl.constants.O_NOFOLLOW || 0);
}
function openRoot(root, fsImpl = fs) {
  const fd = fsImpl.openSync(path.resolve(root), directoryFlags(fsImpl));
  if (!fsImpl.fstatSync(fd).isDirectory()) { fsImpl.closeSync(fd); fail('Recovery root is not a directory.'); }
  return fd;
}
function openParent(root, relative, fsImpl = fs) {
  const parts = components(relative);
  let fd = openRoot(root, fsImpl);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = fsImpl.openSync(`/proc/self/fd/${fd}/${part}`, directoryFlags(fsImpl));
      if (!fsImpl.fstatSync(next).isDirectory()) { fsImpl.closeSync(next); fail('Recovery parent is not a directory.'); }
      fsImpl.closeSync(fd);
      fd = next;
    }
    return { fd, target: `/proc/self/fd/${fd}/${parts.at(-1)}` };
  } catch (error) {
    fsImpl.closeSync(fd);
    throw error;
  }
}
function readAnchored(root, relative, fsImpl = fs) {
  const parent = openParent(root, relative, fsImpl);
  let fd;
  try {
    try { fd = fsImpl.openSync(parent.target, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!fsImpl.fstatSync(fd).isFile()) fail('Recovery object is not a regular file.');
    return fsImpl.readFileSync(fd);
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
    fsImpl.closeSync(parent.fd);
  }
}
function writeAnchored(root, relative, bytes, fsImpl = fs) {
  const parent = openParent(root, relative, fsImpl);
  const temporary = `${parent.target}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fsImpl.openSync(temporary, fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
      fsImpl.constants.O_WRONLY | (fsImpl.constants.O_NOFOLLOW || 0), 0o600);
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd); fd = undefined;
    fsImpl.renameSync(temporary, parent.target);
    fsImpl.fsyncSync(parent.fd);
  } catch (error) {
    if (fd !== undefined) try { fsImpl.closeSync(fd); } catch (_) {}
    try { fsImpl.unlinkSync(temporary); } catch (_) {}
    throw error;
  } finally { fsImpl.closeSync(parent.fd); }
}
function removeAnchored(root, relative, fsImpl = fs) {
  const parent = openParent(root, relative, fsImpl);
  try { fsImpl.unlinkSync(parent.target); fsImpl.fsyncSync(parent.fd); }
  finally { fsImpl.closeSync(parent.fd); }
}
function listBundle(root, fsImpl = fs) {
  const rootFd = openRoot(root, fsImpl);
  function visit(fd, prefix) {
    const output = [];
    for (const name of fsImpl.readdirSync(`/proc/self/fd/${fd}`).sort((a, b) => Buffer.from(a).compare(Buffer.from(b)))) {
      const relative = prefix ? `${prefix}/${name}` : name;
      const anchored = `/proc/self/fd/${fd}/${name}`;
      const stat = fsImpl.lstatSync(anchored);
      if (stat.isSymbolicLink()) fail('Migration bundle contains a symlink.');
      if (stat.isDirectory()) {
        const child = fsImpl.openSync(anchored, directoryFlags(fsImpl));
        try { output.push(...visit(child, relative)); } finally { fsImpl.closeSync(child); }
      } else if (stat.isFile()) output.push(relative);
      else fail('Migration bundle contains an unsupported object.');
    }
    return output;
  }
  try { return visit(rootFd, ''); } finally { fsImpl.closeSync(rootFd); }
}
function syncTree(directory, fsImpl = fs) {
  for (const name of fsImpl.readdirSync(directory)) {
    const item = path.join(directory, name); const stat = fsImpl.lstatSync(item);
    if (stat.isSymbolicLink()) fail('Migration bundle contains a symlink.');
    if (stat.isDirectory()) syncTree(item, fsImpl);
    else { const fd = fsImpl.openSync(item, 'r'); try { fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); } }
  }
  fsyncDirectory(fsImpl, directory);
}
function copyPreimages({ notesDir, stateDir, registry, destination, operationId, evidenceSha256, fsImpl = fs }) {
  if (!/^[a-f0-9-]{36}$/.test(operationId || '') || !/^[a-f0-9]{64}$/.test(evidenceSha256 || '')) fail('Migration bundle identity is invalid.');
  fsImpl.mkdirSync(destination, { mode: 0o700 });
  const candidates = [{ root: notesDir, relative: 'terrariums.json' }];
  for (const item of registry.terrariums || []) if (item && item.role !== 'reference') {
    for (const name of ['enclosure_baseline.json', 'enclosure_baseline.txt', 'terrarium.json']) candidates.push({ root: notesDir, relative: `${item.id}/${name}` });
  }
  candidates.push({ root: stateDir, relative: 'app-data-format.json' });
  const entries = [];
  for (const item of candidates) {
    if (!allowed(item.relative)) fail('Migration preimage path is not allowed.');
    const bytes = readAnchored(item.root, item.relative, fsImpl);
    if (bytes === null) { entries.push({ path: item.relative, exists: false, sha256: null }); continue; }
    const output = path.join(destination, item.relative);
    fsImpl.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    const fd = fsImpl.openSync(output, fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
      fsImpl.constants.O_WRONLY | (fsImpl.constants.O_NOFOLLOW || 0), 0o600);
    try { fsImpl.writeFileSync(fd, bytes); fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
    entries.push({ path: item.relative, exists: true, sha256: sha(bytes) });
  }
  const manifest = { schema_version: 1, operation_id: operationId, evidence_sha256: evidenceSha256, entries };
  writeFileAtomicDurable(fsImpl, path.join(destination, 'manifest.json'), `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
  syncTree(destination, fsImpl); fsyncDirectory(fsImpl, path.dirname(destination));
  return { ...manifest, manifest_sha256: sha(fsImpl.readFileSync(path.join(destination, 'manifest.json'))) };
}
function readCheckpoint(file, fsImpl) {
  try { const bytes=readAnchored(path.dirname(file), path.basename(file), fsImpl);return bytes===null?{completed:[]}:JSON.parse(bytes.toString('utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { completed: [] }; throw error; }
}
function writeCheckpoint(file, completed, fsImpl) {
  writeAnchored(path.dirname(file), path.basename(file), Buffer.from(`${JSON.stringify({ schema_version: 1, completed: [...completed] })}\n`), fsImpl);
}
function restorePreimages({ notesDir, stateDir, bundle, operationId, evidenceSha256,
  expectedManifestSha256, expectedOutputs, checkpointFile, apply = false, fsImpl = fs }) {
  if (!expectedOutputs || !checkpointFile || !/^[a-f0-9]{64}$/.test(expectedManifestSha256 || '')) fail('Recovery requires exact output expectations, manifest hash, and checkpoint.');
  const manifestBytes = readAnchored(bundle, 'manifest.json', fsImpl);
  if (sha(manifestBytes) !== expectedManifestSha256) fail('Recovery manifest hash differs from journal.');
  const manifest = JSON.parse(manifestBytes);
  if (manifest.operation_id !== operationId || manifest.evidence_sha256 !== evidenceSha256) fail('Recovery bundle identity differs from journal.');
  const expectedFiles = ['manifest.json', ...manifest.entries.filter(entry => entry.exists).map(entry => entry.path)]
    .sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
  if (JSON.stringify(listBundle(bundle, fsImpl)) !== JSON.stringify(expectedFiles)) fail('Recovery bundle closure is invalid.');
  if (Object.keys(expectedOutputs).sort().join('\0') !== manifest.entries.map(entry => entry.path).sort().join('\0')) fail('Recovery expectations do not close over the manifest.');
  const checkpoint = readCheckpoint(checkpointFile, fsImpl); const completed = new Set(checkpoint.completed);
  const plans = [];
  // Preflight every target and bundle source before the first mutation.
  for (const entry of manifest.entries) {
    if (!allowed(entry.path) || !(entry.path in expectedOutputs)) fail('Recovery manifest/expectation is incomplete or not allowed.');
    const root = entry.path === 'app-data-format.json' ? stateDir : notesDir;
    const current = readAnchored(root, entry.path, fsImpl); const currentHash = current === null ? null : sha(current);
    if (completed.has(entry.path)) {
      if (currentHash !== entry.sha256) fail(`Completed recovery object drifted: ${entry.path}.`);
      plans.push({ entry, root, action: 'complete' }); continue;
    }
    if (currentHash === entry.sha256) { plans.push({ entry, root, action: 'checkpoint' }); continue; }
    if (currentHash !== expectedOutputs[entry.path]) fail(`Recovery target drifted: ${entry.path}.`);
    let source = null;
    if (entry.exists) {
      source = readAnchored(bundle, entry.path, fsImpl);
      if (source === null || sha(source) !== entry.sha256) fail(`Recovery preimage hash mismatch: ${entry.path}.`);
    }
    plans.push({ entry, root, source, action: entry.exists ? 'restore' : 'remove' });
  }
  if (!apply) return { applied: false, restored: plans.map(plan => plan.entry.path), complete: false };
  const restored = [];
  for (const plan of plans) {
    if (plan.action === 'restore') writeAnchored(plan.root, plan.entry.path, plan.source, fsImpl);
    else if (plan.action === 'remove') removeAnchored(plan.root, plan.entry.path, fsImpl);
    if (plan.action !== 'complete') { completed.add(plan.entry.path); writeCheckpoint(checkpointFile, completed, fsImpl); }
    restored.push(plan.entry.path);
  }
  return { applied: true, restored, complete: restored.length === manifest.entries.length };
}
module.exports = { copyPreimages, restorePreimages };
