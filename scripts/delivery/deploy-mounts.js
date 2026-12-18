'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { fail, hash } = require('./deploy-policy');

const SCRIPT_PATH = path.join(__dirname, 'deploy-mount-metadata.py');
const SCRIPT_SOURCE = fs.readFileSync(SCRIPT_PATH, 'utf8');

const REQUIRED_MOUNT_TARGETS = [
  { role: 'notes', envKey: 'NOTES_DIR', fallback: '/data/notes' },
  { role: 'resident-profile-authority', envKey: 'RESIDENT_PROFILE_AUTHORITY_DIR', fallback: '/data/resident-profile-authority' },
  { role: 'demo-notes', envKey: 'DEMO_NOTES_DIR', fallback: '/data/demo-notes' },
  { role: 'timelapse', envKey: 'TIMELAPSE_DIR', fallback: '/data/timelapse' },
  { role: 'generated-timelapse', envKey: 'PUBLIC_DIR', fallback: '/app/public', suffix: '/timelapse' },
  { role: 'sensor-authority', envKey: 'SENSOR_AUTHORITY_DIR', fallback: '/data/sensor-authority' },
  { role: 'backup-export-staging', envKey: 'BACKUP_EXPORT_STAGING_DIR', fallback: '/data/backup-export-staging' },
  { role: 'backup-restore-staging', envKey: 'BACKUP_RESTORE_STAGING_DIR', fallback: '/data/backup-restore-staging' },
  { role: 'evergreen-installation-state', envKey: 'EVERGREEN_INSTALLATION_STATE_DIR', fallback: '/data/evergreen-installation-state' },
];

const ALLOWED_METADATA_KEYS = new Set([
  'path', 'dev', 'ino', 'uid', 'gid', 'mode', 'setuid', 'setgid', 'sticky', 'aclAccess', 'aclDefault'
]);

function validateMetadataRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail('DEPLOY_PATH');
  const keys = Object.keys(record);
  if (keys.length !== ALLOWED_METADATA_KEYS.size || keys.some(k => !ALLOWED_METADATA_KEYS.has(k))) {
    fail('DEPLOY_PATH');
  }
  const { path: p, dev, ino, uid, gid, mode, setuid, setgid, sticky, aclAccess, aclDefault } = record;
  if (typeof p !== 'string' || !path.isAbsolute(p) || path.resolve(p) !== p) fail('DEPLOY_PATH');

  // Canonical decimal string for uint64: 1 to 20 digits, no leading zero unless '0'
  if (typeof dev !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(dev)) fail('DEPLOY_PATH');
  if (typeof ino !== 'string' || !/^(?:0|[1-9]\d{0,19})$/.test(ino)) fail('DEPLOY_PATH');
  try {
    const bDev = BigInt(dev);
    const bIno = BigInt(ino);
    if (bDev < 0n || bDev > 18446744073709551615n) fail('DEPLOY_PATH');
    if (bIno < 0n || bIno > 18446744073709551615n) fail('DEPLOY_PATH');
  } catch (_) {
    fail('DEPLOY_PATH');
  }

  // Safe integers: UID/GID 0..uint32
  if (!Number.isSafeInteger(uid) || uid < 0 || uid > 4294967295) fail('DEPLOY_PATH');
  if (!Number.isSafeInteger(gid) || gid < 0 || gid > 4294967295) fail('DEPLOY_PATH');

  // Mode: 0..0o7777
  if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o7777) fail('DEPLOY_PATH');

  // Mode flags must be strictly consistent with mode bits
  if (typeof setuid !== 'boolean' || setuid !== Boolean(mode & 0o4000)) fail('DEPLOY_PATH');
  if (typeof setgid !== 'boolean' || setgid !== Boolean(mode & 0o2000)) fail('DEPLOY_PATH');
  if (typeof sticky !== 'boolean' || sticky !== Boolean(mode & 0o1000)) fail('DEPLOY_PATH');

  // Only null (verified absence via ENODATA) or 64-character lowercase hex string
  if (aclAccess !== null && (typeof aclAccess !== 'string' || !/^[a-f0-9]{64}$/.test(aclAccess))) fail('DEPLOY_PATH');
  if (aclDefault !== null && (typeof aclDefault !== 'string' || !/^[a-f0-9]{64}$/.test(aclDefault))) fail('DEPLOY_PATH');

  return { path: p, dev, ino, uid, gid, mode, setuid, setgid, sticky, aclAccess, aclDefault };
}

function normalizeProtectedPaths(raw) {
  if (!raw || typeof raw !== 'object') fail('DEPLOY_STATE_LOCATION');
  let installation, stateDir, files = [], tooling = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') fail('DEPLOY_STATE_LOCATION');
      if (item.kind === 'installation') installation = item.path;
      else if (item.kind === 'stateDir') stateDir = item.path;
      else if (item.kind === 'file') files.push(item.path);
      else if (item.kind === 'tooling') tooling.push(item.path);
      else fail('DEPLOY_STATE_LOCATION');
    }
  } else {
    installation = raw.installation;
    stateDir = raw.stateDir;
    if (Array.isArray(raw.files)) files = raw.files;
    if (Array.isArray(raw.tooling)) tooling = raw.tooling;
  }
  if (typeof installation !== 'string' || !path.isAbsolute(installation) || path.resolve(installation) !== installation) {
    fail('DEPLOY_STATE_LOCATION');
  }
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || path.resolve(stateDir) !== stateDir) {
    fail('DEPLOY_STATE_LOCATION');
  }
  for (const f of [...files, ...tooling]) {
    if (typeof f !== 'string' || !path.isAbsolute(f) || path.resolve(f) !== f) fail('DEPLOY_STATE_LOCATION');
  }
  return { installation, stateDir, files, tooling };
}

function verifySeparation(descriptors, protectedPathsInput, customFs) {
  const fsImpl = customFs || fs;
  const { installation, stateDir, files, tooling } = normalizeProtectedPaths(protectedPathsInput);

  function getStat(p) {
    let stat;
    try {
      stat = fsImpl.lstatSync(p, { bigint: true });
    } catch (_) {
      fail('DEPLOY_STATE_LOCATION');
    }
    if (stat.isSymbolicLink()) fail('DEPLOY_PATH');
    let real;
    try { real = fsImpl.realpathSync(p); } catch (_) { fail('DEPLOY_PATH'); }
    if (real !== p) fail('DEPLOY_PATH');
    return {
      path: p,
      dev: String(stat.dev),
      ino: String(stat.ino),
      stat
    };
  }

  const instEntry = getStat(installation);
  if (!instEntry.stat.isDirectory()) fail('DEPLOY_STATE_LOCATION');

  const stateEntry = getStat(stateDir);
  if (!stateEntry.stat.isDirectory()) fail('DEPLOY_STATE_LOCATION');

  const stateAncestors = new Map();
  for (let cur = path.dirname(stateDir); cur !== path.dirname(cur); cur = path.dirname(cur)) {
    const a = getStat(cur);
    stateAncestors.set(`${a.dev}:${a.ino}`, a);
  }
  const rootAncestors = getStat('/');
  stateAncestors.set(`${rootAncestors.dev}:${rootAncestors.ino}`, rootAncestors);

  const fileEntries = [];
  const fileAncestors = new Map();
  for (const f of files) {
    const entry = getStat(f);
    if (!entry.stat.isFile() || Number(entry.stat.nlink) !== 1) fail('DEPLOY_PATH');
    fileEntries.push(entry);
    for (let cur = path.dirname(f); cur !== path.dirname(cur); cur = path.dirname(cur)) {
      const a = getStat(cur);
      fileAncestors.set(`${a.dev}:${a.ino}`, a);
    }
  }
  for (const t of tooling) {
    let realT;
    try { realT = fsImpl.realpathSync(t); } catch (_) { fail('DEPLOY_PATH'); }
    const entry = getStat(realT);
    if (!entry.stat.isFile() || (Number(entry.stat.mode) & 0o022)) fail('DEPLOY_PATH');
    fileEntries.push(entry);
    for (let cur = path.dirname(realT); cur !== path.dirname(cur); cur = path.dirname(cur)) {
      const a = getStat(cur);
      fileAncestors.set(`${a.dev}:${a.ino}`, a);
    }
  }

  const rootEntries = [];
  for (const desc of descriptors) {
    const root = desc.source;
    if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root) fail('DEPLOY_PATH');
    const rEntry = getStat(root);
    if (!rEntry.stat.isDirectory()) fail('DEPLOY_PATH');

    // Collect and check ancestors of root
    const curAncestors = new Map();
    for (let cur = path.dirname(root); cur !== path.dirname(cur); cur = path.dirname(cur)) {
      const a = getStat(cur);
      curAncestors.set(`${a.dev}:${a.ino}`, a);
    }

    // Direct physical alias checks
    if (rEntry.dev === instEntry.dev && rEntry.ino === instEntry.ino) fail('DEPLOY_STATE_LOCATION');
    if (rEntry.dev === stateEntry.dev && rEntry.ino === stateEntry.ino) fail('DEPLOY_STATE_LOCATION');

    for (const f of fileEntries) {
      if (rEntry.dev === f.dev && rEntry.ino === f.ino) fail('DEPLOY_STATE_LOCATION');
    }

    // State outside both directions:
    // 1. Inode / ancestor check
    if (stateAncestors.has(`${rEntry.dev}:${rEntry.ino}`)) fail('DEPLOY_STATE_LOCATION');
    if (curAncestors.has(`${stateEntry.dev}:${stateEntry.ino}`)) fail('DEPLOY_STATE_LOCATION');
    // 2. Relative path check
    const relFromState = path.relative(stateDir, root);
    const relToState = path.relative(root, stateDir);
    if (!relFromState.startsWith(`..${path.sep}`) && relFromState !== '..') fail('DEPLOY_STATE_LOCATION');
    if (!relToState.startsWith(`..${path.sep}`) && relToState !== '..') fail('DEPLOY_STATE_LOCATION');

    // Installation:
    const relToInstall = path.relative(root, installation);
    if (!relToInstall.startsWith(`..${path.sep}`) && relToInstall !== '..') fail('DEPLOY_STATE_LOCATION');

    // Files & Tooling:
    for (const f of fileEntries) {
      const relToFile = path.relative(root, f.path);
      const relFromRoot = path.relative(f.path, root);
      if (!relToFile.startsWith(`..${path.sep}`) && relToFile !== '..') fail('DEPLOY_STATE_LOCATION');
      if (!relFromRoot.startsWith(`..${path.sep}`) && relFromRoot !== '..') fail('DEPLOY_STATE_LOCATION');
      if (fileAncestors.has(`${rEntry.dev}:${rEntry.ino}`)) fail('DEPLOY_STATE_LOCATION');
    }

    rootEntries.push({ ...rEntry, role: desc.role, ancestors: curAncestors });
  }
  assertDistinctPrivateRoot(rootEntries);
}

const STRICT_PRIVATE_ROLES = new Set(['media-quality-cache', 'backup-retention-audit', 'backup-scheduler-state']);

function assertDistinctPrivateRoot(entries) {
  for (const role of STRICT_PRIVATE_ROLES) {
    const privateEntry = entries.find(entry => entry.role === role);
    if (!privateEntry) continue;
    const privateIdentity = `${privateEntry.dev}:${privateEntry.ino}`;
    for (const other of entries) {
      if (other === privateEntry) continue;
      const identity = `${other.dev}:${other.ino}`;
      if (identity === privateIdentity || privateEntry.ancestors.has(identity) ||
          other.ancestors.has(privateIdentity)) fail('DEPLOY_PATH');
    }
  }
}

function validateSnapshotSchema(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') fail('DEPLOY_PLAN');
  if (snapshot.schemaVersion !== 1) fail('DEPLOY_PLAN');
  if (!Array.isArray(snapshot.descriptors) || snapshot.descriptors.length === 0) fail('DEPLOY_PLAN');
  if (!Array.isArray(snapshot.roots) || snapshot.roots.length !== snapshot.descriptors.length) fail('DEPLOY_PLAN');
  if (!Array.isArray(snapshot.ancestors)) fail('DEPLOY_PLAN');
  if (typeof snapshot.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.snapshotHash)) fail('DEPLOY_PLAN');

  const validatedRoots = snapshot.roots.map(validateMetadataRecord);
  const validatedAncestors = snapshot.ancestors.map(validateMetadataRecord);

  const recomputed = hash({
    schemaVersion: 1,
    descriptors: snapshot.descriptors,
    roots: validatedRoots,
    ancestors: validatedAncestors
  });
  if (recomputed !== snapshot.snapshotHash) fail('DEPLOY_PLAN');
  return { validatedRoots, validatedAncestors };
}

function createMountBoundary(deps = {}) {
  const customFs = deps.fs || fs;

  function describe(validatedRender) {
    const app = validatedRender?.services?.app;
    if (!app) fail('DEPLOY_PATH');
    const env = app.environment || {};
    const volumes = Array.isArray(app.volumes) ? app.volumes : [];

    const expectedMap = new Map();
    for (const item of REQUIRED_MOUNT_TARGETS) {
      let target = env[item.envKey] || item.fallback;
      if (item.suffix) {
        target = `${env[item.envKey] || item.fallback}${item.suffix}`;
      }
      expectedMap.set(target, item.role);
    }
    const target = env.MEDIA_QUALITY_CACHE_DIR;
    if (target !== undefined && target !== '/tmp/gaia-media-quality-cache') {
      if (target !== '/data/media-quality-cache' || expectedMap.has(target)) fail('DEPLOY_PATH');
      expectedMap.set(target, 'media-quality-cache');
    }
    const auditTarget = env.BACKUP_RETENTION_AUDIT_DIR;
    if (auditTarget !== undefined || volumes.some(v => v?.target === '/data/backup-retention-audit')) {
      if ((auditTarget !== undefined && auditTarget !== '/data/backup-retention-audit') ||
          expectedMap.has('/data/backup-retention-audit')) fail('DEPLOY_PATH');
      expectedMap.set('/data/backup-retention-audit', 'backup-retention-audit');
    }
    const schedTarget = env.BACKUP_SCHEDULE_STATE_DIR;
    if (schedTarget !== undefined || volumes.some(v => v?.target === '/data/backup-scheduler-state')) {
      if ((schedTarget !== undefined && schedTarget !== '/data/backup-scheduler-state') ||
          expectedMap.has('/data/backup-scheduler-state')) fail('DEPLOY_PATH');
      expectedMap.set('/data/backup-scheduler-state', 'backup-scheduler-state');
    }

    const hasRecovery = volumes.some(v => v?.target === '/data/sensor-recovery');
    if (hasRecovery) {
      expectedMap.set('/data/sensor-recovery', 'sensor-recovery');
    }

    const descriptors = [];
    const seenTargets = new Set();
    const seenSources = new Set();

    for (const volume of volumes) {
      if (!volume || typeof volume !== 'object' || volume.type !== 'bind') {
        fail('DEPLOY_PATH');
      }
      const source = volume.source;
      const target = volume.target;
      if (typeof source !== 'string' || typeof target !== 'string') fail('DEPLOY_PATH');
      if (!path.isAbsolute(source) || path.resolve(source) !== source) fail('DEPLOY_PATH');
      if (!path.posix.isAbsolute(target) || path.posix.normalize(target) !== target) fail('DEPLOY_PATH');
      if (/[,\r\n\0]/.test(source + target)) fail('DEPLOY_PATH');

      const role = expectedMap.get(target);
      if (!role) fail('DEPLOY_PATH');
      if (seenTargets.has(target) || seenSources.has(source)) fail('DEPLOY_PATH');
      if (STRICT_PRIVATE_ROLES.has(role) && (volume.read_only === true || volume.bind?.create_host_path === true)) fail('DEPLOY_PATH');
      for (const prior of descriptors) {
        const overlaps = (a, b) => a === b || a.startsWith(`${b.replace(/\/$/, '')}/`) || b.startsWith(`${a.replace(/\/$/, '')}/`);
        if ((STRICT_PRIVATE_ROLES.has(role) || STRICT_PRIVATE_ROLES.has(prior.role)) &&
            (overlaps(target, prior.target) || overlaps(source, prior.source))) fail('DEPLOY_PATH');
      }
      seenTargets.add(target);
      seenSources.add(source);

      descriptors.push({
        role,
        source,
        target,
        readOnly: Boolean(volume.read_only)
      });
    }

    for (const [target] of expectedMap) {
      if (!seenTargets.has(target)) fail('DEPLOY_PATH');
    }

    descriptors.sort((a, b) => a.target.localeCompare(b.target));
    return descriptors;
  }

  async function collect(paths) {
    if (deps.collectMetadata) {
      return await deps.collectMetadata({ paths });
    }
    const args = ['-I', '-S', '-B', SCRIPT_PATH, 'host', ...paths];
    let output;
    const isolatedEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
    if (deps.command) {
      output = await deps.command('python3', args, '/');
    } else if (deps.run) {
      output = await deps.run('/usr/bin/python3', args, { cwd: '/', env: isolatedEnv, timeout: 120000, shell: false });
    } else {
      const nativeExec = promisify(execFile);
      const res = await nativeExec('/usr/bin/python3', args, { env: isolatedEnv, timeout: 120000, shell: false });
      output = res.stdout;
    }
    if (typeof output !== 'string' && !Buffer.isBuffer(output)) fail('DEPLOY_PROCESS');
    try {
      return JSON.parse(output.toString());
    } catch (_) {
      fail('DEPLOY_PATH');
    }
  }

  async function capture({ descriptors, protectedPaths }) {
    if (!Array.isArray(descriptors) || descriptors.length === 0) fail('DEPLOY_PATH');
    verifySeparation(descriptors, protectedPaths, customFs);

    const paths = descriptors.map(d => d.source);
    let metadata;
    try {
      metadata = await collect(paths);
    } catch (err) {
      if (err?.deployCode) throw err;
      fail('DEPLOY_PATH');
    }

    if (!metadata || !Array.isArray(metadata.roots) || !Array.isArray(metadata.ancestors)) {
      fail('DEPLOY_PATH');
    }

    // Exact rootset verification
    const expectedRootSet = new Set(paths);
    if (metadata.roots.length !== expectedRootSet.size) fail('DEPLOY_PATH');
    const seenRoots = new Set();
    const roots = metadata.roots.map(r => {
      const validated = validateMetadataRecord(r);
      if (!expectedRootSet.has(validated.path) || seenRoots.has(validated.path)) fail('DEPLOY_PATH');
      seenRoots.add(validated.path);
      return validated;
    }).sort((a, b) => a.path.localeCompare(b.path));

    // Exact ancestor paths verification through '/'
    const expectedAncestorPaths = new Set();
    for (const p of paths) {
      for (let cur = path.dirname(p); cur !== path.dirname(cur); cur = path.dirname(cur)) {
        expectedAncestorPaths.add(cur);
      }
    }
    expectedAncestorPaths.add('/');
    for (const rootPath of expectedRootSet) expectedAncestorPaths.delete(rootPath);
    if (metadata.ancestors.length !== expectedAncestorPaths.size) fail('DEPLOY_PATH');
    const seenAncestors = new Set();
    const ancestors = metadata.ancestors.map(a => {
      const validated = validateMetadataRecord(a);
      if (!expectedAncestorPaths.has(validated.path) || seenAncestors.has(validated.path)) fail('DEPLOY_PATH');
      seenAncestors.add(validated.path);
      return validated;
    }).sort((a, b) => a.path.localeCompare(b.path));

    // Preserve optional recovery existing mode 0700 UID/GID 10001 requirement
    const rootsByPath = new Map(roots.map(r => [r.path, r]));
    for (const desc of descriptors) {
      const root = rootsByPath.get(desc.source);
      if (!root) fail('DEPLOY_PATH');
      if (desc.role === 'sensor-recovery' || STRICT_PRIVATE_ROLES.has(desc.role)) {
        if (root.uid !== 10001 || root.gid !== 10001 || root.mode !== 0o700 ||
            root.setuid || root.setgid || root.sticky) {
          fail('DEPLOY_PATH');
        }
        if (STRICT_PRIVATE_ROLES.has(desc.role) && (root.aclAccess !== null || root.aclDefault !== null)) fail('DEPLOY_PATH');
      }
    }

    const snapshot = {
      schemaVersion: 1,
      descriptors,
      roots,
      ancestors
    };
    const snapshotHash = hash(snapshot);
    return { ...snapshot, snapshotHash };
  }

  async function assertCurrent({ expected, descriptors, protectedPaths }) {
    validateSnapshotSchema(expected);
    if (hash(descriptors) !== hash(expected.descriptors)) {
      fail('DEPLOY_DRIFT');
    }
    const current = await capture({ descriptors, protectedPaths });
    if (current.snapshotHash !== expected.snapshotHash) {
      fail('DEPLOY_DRIFT');
    }
    return current;
  }

  function assertMountedRoots({ expected, measuredRoots }) {
    validateSnapshotSchema(expected);
    if (!Array.isArray(measuredRoots) || measuredRoots.length !== expected.descriptors.length) {
      fail('DEPLOY_RUNTIME_ENVELOPE');
    }

    const expectedRootsMap = new Map();
    for (const r of expected.roots) {
      expectedRootsMap.set(r.path, r);
    }

    const measuredMap = new Map();
    for (const m of measuredRoots) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) fail('DEPLOY_RUNTIME_ENVELOPE');
      const targetPath = m.target || m.path;
      if (typeof targetPath !== 'string' || !path.posix.isAbsolute(targetPath)) fail('DEPLOY_RUNTIME_ENVELOPE');
      const { target: _t, ...rest } = m;
      let validated;
      try {
        validated = validateMetadataRecord({ ...rest, path: targetPath });
      } catch (_) {
        fail('DEPLOY_RUNTIME_ENVELOPE');
      }
      if (measuredMap.has(targetPath)) fail('DEPLOY_RUNTIME_ENVELOPE');
      measuredMap.set(targetPath, validated);
    }

    for (const desc of expected.descriptors) {
      const expectedRoot = expectedRootsMap.get(desc.source);
      if (!expectedRoot) fail('DEPLOY_PLAN');
      const measured = measuredMap.get(desc.target);
      if (!measured) fail('DEPLOY_RUNTIME_ENVELOPE');

      // Compare BOTH dev and ino
      if (measured.dev !== expectedRoot.dev) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.ino !== expectedRoot.ino) fail('DEPLOY_RUNTIME_ENVELOPE');

      // Compare ownership, mode, special bits, and ACLs
      if (measured.uid !== expectedRoot.uid) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.gid !== expectedRoot.gid) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.mode !== expectedRoot.mode) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.setuid !== expectedRoot.setuid) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.setgid !== expectedRoot.setgid) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.sticky !== expectedRoot.sticky) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.aclAccess !== expectedRoot.aclAccess) fail('DEPLOY_RUNTIME_ENVELOPE');
      if (measured.aclDefault !== expectedRoot.aclDefault) fail('DEPLOY_RUNTIME_ENVELOPE');
    }
    return true;
  }

  return {
    describe,
    capture,
    assertCurrent,
    assertMountedRoots,
    SCRIPT_SOURCE
  };
}

module.exports = {
  createMountBoundary,
  SCRIPT_SOURCE,
  REQUIRED_MOUNT_TARGETS,
  validateMetadataRecord
};
