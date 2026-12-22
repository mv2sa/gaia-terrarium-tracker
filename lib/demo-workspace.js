'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildDemoFixtures, DEMO_TERRARIUM_ID } = require('./demo-fixtures');
const { materializeArcadiaScenario } = require('./arcadia/materialize-workspace');
const { withObservationLock } = require('./observation-lock');

const WORKSPACE_KEY_LABEL = 'arcadia-workspace:';
const WORKSPACE_KEY_PATTERN = /^[a-f0-9]{64}$/;
const DEFAULT_WORKSPACE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WORKSPACE_MAX_BYTES = 100 * 1024 * 1024;
const WORKSPACE_META_FILE = '.workspace-meta.json';

function lstatIfExists(candidatePath) {
  try {
    return fs.lstatSync(candidatePath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function assertNoWorkspacePathSymlinks(candidatePath) {
  const resolved = path.resolve(candidatePath || '');
  const root = path.parse(resolved).root;
  let current = root;
  const relative = path.relative(root, resolved);
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = lstatIfExists(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      const err = new Error('Demo workspace path and its ancestors must not be a symlink.');
      err.code = 'DEMO_WORKSPACE_SYMLINK';
      throw err;
    }
  }
  return resolved;
}

function canonicalPathThroughExistingAncestor(candidatePath) {
  const resolved = path.resolve(candidatePath);
  let existing = resolved;
  const missing = [];
  while (!lstatIfExists(existing)) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(fs.realpathSync(existing), ...missing);
}

function assertDemoRootIsSeparate(demoRoot, notesDir) {
  const resolvedDemo = assertNoWorkspacePathSymlinks(demoRoot);
  const resolvedNotes = path.resolve(notesDir || '');
  const canonicalDemo = canonicalPathThroughExistingAncestor(resolvedDemo);
  const canonicalNotes = canonicalPathThroughExistingAncestor(resolvedNotes);
  const demoContainsNotes = path.relative(canonicalDemo, canonicalNotes);
  const notesContainsDemo = path.relative(canonicalNotes, canonicalDemo);
  if (!resolvedDemo ||
      canonicalDemo === canonicalNotes ||
      (demoContainsNotes && !demoContainsNotes.startsWith('..') && !path.isAbsolute(demoContainsNotes)) ||
      (notesContainsDemo && !notesContainsDemo.startsWith('..') && !path.isAbsolute(notesContainsDemo))) {
    const err = new Error('Demo workspace root must be separate from real NOTES_DIR.');
    err.code = 'DEMO_ROOT_NOT_SEPARATE';
    throw err;
  }
  return resolvedDemo;
}

function demoWorkspacePaths(demoRoot, terrariumId = DEMO_TERRARIUM_ID) {
  const root = path.resolve(demoRoot);
  const terrariumDir = path.join(root, terrariumId);
  return {
    root,
    registryFile: path.join(root, 'terrariums.json'),
    provenanceFile: path.join(root, 'demo-provenance.json'),
    terrariumDir,
    configFile: path.join(terrariumDir, 'config.json'),
    baselineJsonFile: path.join(terrariumDir, 'enclosure_baseline.json'),
    observationsDir: path.join(terrariumDir, 'observations'),
    photosDir: path.join(terrariumDir, 'photos'),
    sensorsDir: path.join(terrariumDir, 'sensors')
  };
}

function deriveWorkspaceKey(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) {
    const err = new Error('A session id is required to derive a demo workspace key.');
    err.code = 'DEMO_WORKSPACE_SESSION_REQUIRED';
    throw err;
  }
  return crypto.createHash('sha256').update(`${WORKSPACE_KEY_LABEL}${sessionId}`, 'utf8').digest('hex');
}

function isValidWorkspaceKey(value) {
  return typeof value === 'string' && WORKSPACE_KEY_PATTERN.test(value);
}

function assertNoWorkspaceSymlink(candidatePath) {
  assertNoWorkspacePathSymlinks(candidatePath);
}

function sessionWorkspaceRoot(demoNotesDir, workspaceKey) {
  if (!isValidWorkspaceKey(workspaceKey)) {
    const err = new Error('Invalid demo workspace key.');
    err.code = 'DEMO_WORKSPACE_KEY_INVALID';
    throw err;
  }
  const root = path.resolve(demoNotesDir || '');
  assertNoWorkspacePathSymlinks(root);
  const candidate = path.join(root, workspaceKey);
  const relative = path.relative(root, candidate);
  /* istanbul ignore if -- the sha256-only workspaceKey validation above makes path escape
     unreachable; this remains as defense-in-depth if that validation is ever weakened. */
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
    const err = new Error('Demo workspace key resolved outside the demo workspace root.');
    err.code = 'DEMO_WORKSPACE_TRAVERSAL';
    throw err;
  }
  assertNoWorkspaceSymlink(candidate);
  return candidate;
}

// The per-workspace lifecycle lock lives as a sibling of the workspace root INSIDE the demo notes
// root (never inside the swappable tree), so a reset/delete that renames or removes the workspace
// tree can never orphan it. Its name is not a valid 64-hex workspace key, so the idle sweep and
// status scan both skip it. Reset, delete, sweep, and every simulator write acquire this single lock
// so a tree swap/removal and a concurrent observation mutation are strictly mutually exclusive.
function workspaceLifecycleLockDir(workspaceRoot) {
  const resolved = path.resolve(workspaceRoot);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.lifecycle.lock`);
}

function withWorkspaceLifecycleLock(workspaceRoot, fn) {
  return withObservationLock(null, null, fn, { lockDir: workspaceLifecycleLockDir(workspaceRoot) });
}

// Same-filesystem atomic directory replacement: `buildContents(tmpRoot)` must write every file
// for the new workspace into the sibling temp directory `tmpRoot` it is given and return
// whatever the caller wants back. Only once that finishes without throwing do we swap `tmpRoot`
// into place with two `fs.renameSync` calls (each atomic on a POSIX filesystem) -- so a
// mid-provision crash or thrown error never leaves `root` partially written, and a concurrent
// reader of `root` never observes an empty or half-populated directory. `tmpRoot`/the retired
// previous root both live next to `root` (same parent directory), so the swap never crosses a
// filesystem boundary.
function atomicReplaceDirectory(root, buildContents) {
  assertNoWorkspacePathSymlinks(root);
  const parent = path.dirname(root);
  const base = path.basename(root);
  const suffix = crypto.randomBytes(8).toString('hex');
  const tmpRoot = path.join(parent, `.${base}.tmp-${suffix}`);
  const staleRoot = path.join(parent, `.${base}.stale-${suffix}`);
  fs.mkdirSync(parent, { recursive: true });
  assertNoWorkspacePathSymlinks(parent);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
  let result;
  try {
    result = buildContents(tmpRoot);
  } catch (err) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    throw err;
  }
  fs.rmSync(staleRoot, { recursive: true, force: true });
  const hadExisting = fs.existsSync(root);
  assertNoWorkspacePathSymlinks(root);
  if (hadExisting) fs.renameSync(root, staleRoot);
  try {
    fs.renameSync(tmpRoot, root);
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    if (hadExisting) fs.renameSync(staleRoot, root);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    throw err;
  }
  if (hadExisting) fs.rmSync(staleRoot, { recursive: true, force: true });
  return result;
}

function provisionDemoWorkspace({ demoRoot, notesDir, scenario = buildDemoFixtures() }) {
  const root = assertDemoRootIsSeparate(demoRoot, notesDir);
  const terrariumId = scenario.registry.default_terrarium;
  const { files: relativeFiles } = atomicReplaceDirectory(root, tmpRoot => {
    const tmpPaths = demoWorkspacePaths(tmpRoot, terrariumId);
    const { files } = materializeArcadiaScenario(tmpPaths, scenario);
    return { files: files.map(file => path.relative(tmpRoot, file)) };
  });
  return {
    demoRoot: root,
    terrariumId,
    files: relativeFiles.map(relativeFile => path.join(root, relativeFile))
  };
}

function deleteDemoWorkspace({ demoRoot, notesDir }) {
  const root = assertDemoRootIsSeparate(demoRoot, notesDir);
  fs.rmSync(root, { recursive: true, force: true });
  return { demoRoot: root, deleted: true };
}

function demoWorkspaceStatus({ demoRoot, notesDir }) {
  const root = assertDemoRootIsSeparate(demoRoot, notesDir);
  const paths = demoWorkspacePaths(root);
  return {
    demoRoot: root,
    provisioned: fs.existsSync(paths.registryFile) && fs.existsSync(paths.provenanceFile),
    registryFile: paths.registryFile,
    provenanceFile: paths.provenanceFile
  };
}

function workspaceMetaPath(workspaceRoot) {
  return path.join(workspaceRoot, WORKSPACE_META_FILE);
}

function readWorkspaceMeta(workspaceRoot) {
  try {
    return JSON.parse(fs.readFileSync(workspaceMetaPath(workspaceRoot), 'utf8'));
  } catch (_) {
    return null;
  }
}

function touchWorkspaceActivity(workspaceRoot, now = new Date()) {
  const meta = readWorkspaceMeta(workspaceRoot) || {};
  const nowIso = now.toISOString();
  if (!meta.generation) meta.generation = crypto.randomBytes(16).toString('hex');
  if (!meta.createdAt) meta.createdAt = nowIso;
  meta.lastActiveAt = nowIso;
  fs.writeFileSync(workspaceMetaPath(workspaceRoot), JSON.stringify(meta, null, 2), 'utf8');
  return meta;
}

function assertWorkspaceGeneration(tPaths) {
  if (tPaths?.demo !== true) return true;
  const workspaceRoot = assertNoWorkspacePathSymlinks(tPaths.workspaceRoot);
  const expected = tPaths.workspaceGeneration;
  const actual = readWorkspaceMeta(workspaceRoot)?.generation;
  if (!expected || !actual || expected !== actual) {
    const err = new Error('Demo workspace changed while the request was in progress.');
    err.code = 'DEMO_WORKSPACE_STALE';
    throw err;
  }
  return true;
}

function directorySizeBytes(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySizeBytes(fullPath);
    if (entry.isFile()) {
      try {
        total += fs.statSync(fullPath).size;
      } catch (_) {}
    }
  }
  return total;
}

function sessionWorkspaceStatus({
  demoNotesDir,
  notesDir,
  workspaceKey,
  idleTtlMs = DEFAULT_WORKSPACE_IDLE_TTL_MS,
  maxBytes = DEFAULT_WORKSPACE_MAX_BYTES,
  now = new Date()
}) {
  assertDemoRootIsSeparate(demoNotesDir, notesDir);
  const workspaceRoot = sessionWorkspaceRoot(demoNotesDir, workspaceKey);
  const paths = demoWorkspacePaths(workspaceRoot);
  const provisioned = fs.existsSync(paths.registryFile) && fs.existsSync(paths.provenanceFile);
  const meta = provisioned ? readWorkspaceMeta(workspaceRoot) : null;
  const generation = meta?.generation || null;
  const lastActiveAt = meta?.lastActiveAt || null;
  const idleMs = provisioned && lastActiveAt ? now.getTime() - new Date(lastActiveAt).getTime() : 0;
  const expired = Boolean(provisioned && lastActiveAt && idleMs > idleTtlMs);
  const sizeBytes = provisioned ? directorySizeBytes(workspaceRoot) : 0;
  const oversized = provisioned && sizeBytes > maxBytes;
  let terrariumId = null;
  if (provisioned) {
    try {
      terrariumId = JSON.parse(fs.readFileSync(paths.registryFile, 'utf8')).default_terrarium || null;
    } catch (_) {}
  }
  return { workspaceKey, workspaceRoot, provisioned, expired, oversized, sizeBytes, lastActiveAt, generation, terrariumId };
}

// The browser reviewed one specific workspace. Check its generation inside
// the same lifecycle lock as the swap/delete. Null means first provision.
function checkReviewedWorkspace(workspaceRoot, expected) {
  if (expected === undefined) return; // Internal fixture and maintenance callers.
  if (expected === null && !fs.existsSync(workspaceRoot)) return;
  assertWorkspaceGeneration({ demo: true, workspaceRoot, workspaceGeneration: expected });
}

function provisionSessionWorkspace({
  demoNotesDir,
  notesDir,
  workspaceKey,
  expectedGeneration,
  scenario = buildDemoFixtures(),
  maxBytes = DEFAULT_WORKSPACE_MAX_BYTES
}) {
  const workspaceRoot = sessionWorkspaceRoot(demoNotesDir, workspaceKey);
  // The ENTIRE provision transaction (atomic tree swap + metadata + quota check + oversized cleanup)
  // runs under the workspace lifecycle lock, which lives OUTSIDE the swappable tree, so a concurrent
  // demo writer can never interleave with (and be orphaned by) the reset's directory replacement.
  return withWorkspaceLifecycleLock(workspaceRoot, () => {
    checkReviewedWorkspace(workspaceRoot, expectedGeneration);
    const result = provisionDemoWorkspace({ demoRoot: workspaceRoot, notesDir, scenario });
    const meta = touchWorkspaceActivity(workspaceRoot);
    const sizeBytes = directorySizeBytes(workspaceRoot);
    if (sizeBytes > maxBytes) {
      // We already hold the lifecycle lock: use the unlocked primitive to avoid a self-deadlock.
      deleteSessionWorkspaceUnlocked({ demoNotesDir, notesDir, workspaceKey });
      const err = new Error('Demo workspace exceeds its storage quota.');
      err.code = 'DEMO_WORKSPACE_OVERSIZED';
      throw err;
    }
    return {
      workspaceKey,
      workspaceRoot,
      terrariumId: result.terrariumId,
      anchorDate: scenario.meta.anchorDate,
      files: result.files,
      maxBytes,
      sizeBytes,
      generation: meta.generation
    };
  });
}

// Delete a session workspace WITHOUT taking the lifecycle lock. Callers that already hold the lock
// (provision's oversized cleanup, sweep) use this; the public deleteSessionWorkspace wraps it in the
// lock. Keeping one shared primitive prevents a recursive lifecycle-lock acquisition (self-deadlock).
function deleteSessionWorkspaceUnlocked({ demoNotesDir, notesDir, workspaceKey }) {
  const workspaceRoot = sessionWorkspaceRoot(demoNotesDir, workspaceKey);
  deleteDemoWorkspace({ demoRoot: workspaceRoot, notesDir });
  return { workspaceKey, workspaceRoot, deleted: true };
}

function deleteSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, expectedGeneration }) {
  const workspaceRoot = sessionWorkspaceRoot(demoNotesDir, workspaceKey);
  return withWorkspaceLifecycleLock(workspaceRoot, () => {
    checkReviewedWorkspace(workspaceRoot, expectedGeneration);
    return deleteSessionWorkspaceUnlocked({ demoNotesDir, notesDir, workspaceKey });
  });
}

async function sweepIdleSessionWorkspaces({
  demoNotesDir,
  notesDir,
  idleTtlMs = DEFAULT_WORKSPACE_IDLE_TTL_MS,
  now = new Date()
}) {
  assertDemoRootIsSeparate(demoNotesDir, notesDir);
  let entries;
  try {
    entries = fs.readdirSync(demoNotesDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return { removed: [] };
    throw error;
  }
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isValidWorkspaceKey(entry.name)) continue;
    const workspaceRoot = sessionWorkspaceRoot(demoNotesDir, entry.name);
    // Take the lifecycle lock, then RE-READ expiry inside it: a workspace made active while we waited
    // for the lock must be skipped, and no writer can be mid-mutation when we remove the tree. Sweeping
    // is intentionally sequential — each workspace is an independent lock + removal, which bounds
    // concurrent filesystem churn.
    await withWorkspaceLifecycleLock(workspaceRoot, () => {
      const status = sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey: entry.name, idleTtlMs, now });
      if (status.provisioned && status.expired) {
        deleteSessionWorkspaceUnlocked({ demoNotesDir, notesDir, workspaceKey: entry.name });
        removed.push(entry.name);
      }
    });
  }
  return { removed };
}

module.exports = {
  DEFAULT_WORKSPACE_IDLE_TTL_MS,
  DEFAULT_WORKSPACE_MAX_BYTES,
  assertDemoRootIsSeparate,
  atomicReplaceDirectory,
  deriveWorkspaceKey,
  isValidWorkspaceKey,
  sessionWorkspaceRoot,
  demoWorkspacePaths,
  provisionDemoWorkspace,
  deleteDemoWorkspace,
  demoWorkspaceStatus,
  touchWorkspaceActivity,
  assertWorkspaceGeneration,
  directorySizeBytes,
  sessionWorkspaceStatus,
  provisionSessionWorkspace,
  deleteSessionWorkspace,
  sweepIdleSessionWorkspaces,
  workspaceLifecycleLockDir,
  withWorkspaceLifecycleLock
};
