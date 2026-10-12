'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable } = require('../../lib/atomic-write');

const REQUIRED_ROLES = new Set([
  'auth', 'sensor-authority', 'resident-profile-authority',
  'backup-export', 'backup-restore', 'replay-state', 'app-data-format'
]);
const O_PATH = 0x200000;

function fail(message) {
  throw Object.assign(new Error(message), { code: 'EVERGREEN_OWNERSHIP_UNSAFE' });
}

function directoryFlags(fsImpl) {
  return fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY |
    (fsImpl.constants.O_NOFOLLOW || 0);
}

function safeDirectory(directory, fsImpl = fs) {
  const resolved = path.resolve(directory);
  const stat = fsImpl.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory() || fsImpl.realpathSync(resolved) !== resolved) {
    fail('Ownership root is unsafe.');
  }
  return resolved;
}

function openDirectoryChain(directory, expected, fsImpl = fs) {
  const resolved = path.resolve(directory);
  const parts = resolved.split(path.sep).filter(Boolean);
  let fd = fsImpl.openSync(path.parse(resolved).root, directoryFlags(fsImpl));
  const chain = [];
  try {
    let stat = fsImpl.fstatSync(fd);
    chain.push({ path: path.parse(resolved).root, device: stat.dev, inode: stat.ino });
    let currentPath = path.parse(resolved).root;
    for (const part of parts) {
      const nextFd = fsImpl.openSync(`/proc/self/fd/${fd}/${part}`, directoryFlags(fsImpl));
      fsImpl.closeSync(fd); fd = nextFd;
      currentPath = path.join(currentPath, part);
      stat = fsImpl.fstatSync(fd);
      chain.push({ path: currentPath, device: stat.dev, inode: stat.ino });
    }
    if (expected && (expected.length !== chain.length || expected.some((item, index) =>
      item.path !== chain[index].path || item.device !== chain[index].device ||
      item.inode !== chain[index].inode))) fail('Ownership root ancestors changed after planning.');
    return { fd, chain, path: resolved, stat };
  } catch (error) { try { fsImpl.closeSync(fd); } catch (_) {} throw error; }
}

function directoryChain(directory, fsImpl = fs) {
  const opened = openDirectoryChain(directory, null, fsImpl);
  try { return { path: opened.path, chain: opened.chain, stat: opened.stat }; }
  finally { fsImpl.closeSync(opened.fd); }
}

function inventoryPrivateTree(directoryFd, relative = '', fsImpl = fs) {
  const items = [];
  for (const name of fsImpl.readdirSync(`/proc/self/fd/${directoryFd}`).sort()) {
    if (!name || name === '.' || name === '..' || name.includes(path.sep)) {
      fail('Ownership child name is unsafe.');
    }
    const rel = relative ? path.join(relative, name) : name;
    const anchored = `/proc/self/fd/${directoryFd}/${name}`;
    const before = fsImpl.lstatSync(anchored);
    if (before.isSymbolicLink() || (!before.isDirectory() && !before.isFile())) {
      fail('Ownership object has an unsafe type.');
    }
    const flags = before.isDirectory() ? directoryFlags(fsImpl) :
      fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0);
    const childFd = fsImpl.openSync(anchored, flags);
    const stat = fsImpl.fstatSync(childFd);
    if (stat.dev !== before.dev || stat.ino !== before.ino) {
      fsImpl.closeSync(childFd);
      fail('Ownership object changed during inventory.');
    }
    const mode = stat.mode & 0o777;
    try { if (stat.isDirectory()) {
      if (mode !== 0o700) fail(`Private directory has unexpected mode: ${rel}.`);
      items.push({ relative_path: rel, type: 'directory', mode: 0o700,
        inode: stat.ino, device: stat.dev, before_uid: stat.uid, before_gid: stat.gid });
      items.push(...inventoryPrivateTree(childFd, rel, fsImpl));
    } else {
      if (mode !== 0o600) fail(`Private file has unexpected mode: ${rel}.`);
      items.push({ relative_path: rel, type: 'file', mode: 0o600,
        inode: stat.ino, device: stat.dev, before_uid: stat.uid, before_gid: stat.gid });
    } } finally { fsImpl.closeSync(childFd); }
  }
  return items;
}

function hashDocument(document) {
  return crypto.createHash('sha256').update(JSON.stringify(document)).digest('hex');
}

function planOwnershipMigration({ privateRoots, targetUid = 10001, targetGid = 10001, fsImpl = fs }) {
  const specs = privateRoots || [];
  const roles = specs.map(spec => spec.role);
  if (roles.length !== REQUIRED_ROLES.size || new Set(roles).size !== roles.length ||
      roles.some(role => !REQUIRED_ROLES.has(role))) {
    fail('Ownership migration requires the exact private-root role set.');
  }
  const objects = [];
  for (const spec of specs) {
    const plannedRoot = openDirectoryChain(spec.root, null, fsImpl);
    try {
      const root = plannedRoot.path, stat = plannedRoot.stat;
      if ((stat.mode & 0o777) !== 0o700) fail('Private root must be mode 0700.');
      objects.push({ role: spec.role, root, relative_path: '.', type: 'directory', mode: 0o700,
        inode: stat.ino, device: stat.dev, before_uid: stat.uid, before_gid: stat.gid,
        target_uid: targetUid, target_gid: targetGid, root_chain: plannedRoot.chain });
      for (const item of inventoryPrivateTree(plannedRoot.fd, '', fsImpl)) {
        objects.push({ ...item, role: spec.role, root, target_uid: targetUid,
          target_gid: targetGid, root_chain: plannedRoot.chain });
      }
    } finally { fsImpl.closeSync(plannedRoot.fd); }
  }
  const document = { schema_version: 1, objects };
  return { ...document, plan_sha256: hashDocument(document) };
}

function openAnchored(item, fsImpl = fs, fileFlags = fsImpl.constants.O_RDWR) {
  const finalFlags = (item.type === 'directory'
    ? fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY
    : fileFlags) | (fsImpl.constants.O_NOFOLLOW || 0);
  let currentFd = openDirectoryChain(item.root, item.root_chain, fsImpl).fd;
  if (item.relative_path === '.') return currentFd;
  const parts = item.relative_path.split(path.sep);
  try {
    for (let index = 0; index < parts.length - 1; index += 1) {
      const nextFd = fsImpl.openSync(`/proc/self/fd/${currentFd}/${parts[index]}`, directoryFlags(fsImpl));
      fsImpl.closeSync(currentFd); currentFd = nextFd;
    }
    return fsImpl.openSync(`/proc/self/fd/${currentFd}/${parts.at(-1)}`, finalFlags);
  } finally { fsImpl.closeSync(currentFd); }
}

function readManifest(file, fsImpl = fs) {
  try { return JSON.parse(fsImpl.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { schema_version: 1, completed: [] }; throw error; }
}

function createIdentity(item) {
  return `${item.root}:${item.relative_path}:${item.device}:${item.inode}`;
}

function applyOwnershipMigration({ plan, manifestFile, apply = false, fsImpl = fs }) {
  if (!manifestFile) fail('Ownership migration requires a durable manifest path.');
  if (!plan || !Array.isArray(plan.objects) ||
      plan.plan_sha256 !== hashDocument({ schema_version: 1, objects: plan.objects })) {
    fail('Ownership plan hash is invalid.');
  }
  const manifest = readManifest(manifestFile, fsImpl);
  if (manifest.plan_sha256 !== undefined && manifest.plan_sha256 !== plan.plan_sha256) {
    fail('Ownership manifest plan hash differs.');
  }
  const completed = new Set(manifest.completed || []);
  const known = new Set(plan.objects.map(createIdentity));
  if ([...completed].some(identity => !known.has(identity))) {
    fail('Ownership manifest contains an unknown completed object.');
  }
  const results = [];
  for (const item of plan.objects) {
    const identity = createIdentity(item);
    const fd = openAnchored(item, fsImpl);
    try {
      const before = fsImpl.fstatSync(fd);
      if (item.type === 'directory' && !before.isDirectory()) fail('Ownership object changed after inventory.');
      if (before.ino !== item.inode || before.dev !== item.device ||
          (before.mode & 0o777) !== item.mode) fail('Ownership object changed after inventory.');
      const duplicate = plan.objects.some(other => other !== item &&
        other.device === before.dev && other.inode === before.ino);
      if (duplicate) fail('Private roots resolve through an alias.');
      if (completed.has(identity) && (before.uid !== item.target_uid || before.gid !== item.target_gid)) {
        fail('Completed ownership object has drifted.');
      }
      if (apply && !completed.has(identity)) {
        fsImpl.fchownSync(fd, item.target_uid, item.target_gid);
        fsImpl.fchmodSync(fd, item.mode);
        fsImpl.fsyncSync(fd);
        const after = fsImpl.fstatSync(fd);
        if (after.uid !== item.target_uid || after.gid !== item.target_gid ||
            (after.mode & 0o777) !== item.mode) fail('Ownership migration verification failed.');
        completed.add(identity);
        writeFileAtomicDurable(fsImpl, manifestFile, `${JSON.stringify({ schema_version: 1,
          plan_sha256: plan.plan_sha256, completed: [...completed] })}\n`, { mode: 0o600 });
        fsImpl.chmodSync(manifestFile, 0o600);
      }
      results.push({ ...item, completed: completed.has(identity) });
    } finally { fsImpl.closeSync(fd); }
  }
  return { applied: apply, objects: results, complete: results.every(item => item.completed) };
}

function pathInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' &&
    !path.isAbsolute(relative));
}

function privateDescriptor(root, fsImpl = fs) {
  const planned = directoryChain(root, fsImpl);
  return { path: planned.path, device: planned.stat.dev, inode: planned.stat.ino,
    root_chain: planned.chain };
}

function sameIdentity(stat, descriptor) {
  return descriptor.device !== null && stat.dev === descriptor.device && stat.ino === descriptor.inode;
}

function walkShared(root, privateDescriptors, fsImpl = fs, exec = execFileSync) {
  const plannedRoot = directoryChain(root, fsImpl), base = plannedRoot.path;
  const lexical = new Set(privateDescriptors.map(item => item.path));
  const items = [];
  function record(fd, displayPath, type, stat) {
    const acl = exec('getfacl', ['-ncp', `/proc/${process.pid}/fd/${fd}`], { encoding: 'utf8' });
    items.push({ path: displayPath, root: base, root_chain: plannedRoot.chain,
      relative_path: displayPath === base ? '.' : path.relative(base, displayPath),
      type, inode: stat.ino, device: stat.dev, uid: stat.uid, gid: stat.gid,
      ...(type === 'file' ? { mode: stat.mode & 0o777 } : {}),
      acl_sha256: crypto.createHash('sha256').update(acl).digest('hex'), acl,
      expected_acl: Object.fromEntries(expectedAcl(acl, type, stat)) });
  }
  function visit(fd, displayPath) {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isDirectory()) fail('Shared ACL path changed during planning.');
    record(fd, displayPath, 'directory', stat);
    for (const name of fsImpl.readdirSync(`/proc/self/fd/${fd}`).sort()) {
      const item = path.join(displayPath, name);
      if (lexical.has(item)) continue;
      const anchored = `/proc/self/fd/${fd}/${name}`;
      const childStat = fsImpl.lstatSync(anchored);
      if (childStat.isSymbolicLink()) fail('Shared ACL path contains a symlink.');
      if (childStat.isDirectory() && privateDescriptors.some(descriptor => sameIdentity(childStat, descriptor))) continue;
      const flags = childStat.isDirectory() ? directoryFlags(fsImpl) :
        O_PATH | (fsImpl.constants.O_NOFOLLOW || 0);
      const childFd = fsImpl.openSync(anchored, flags);
      try {
        const opened = fsImpl.fstatSync(childFd);
        if (opened.dev !== childStat.dev || opened.ino !== childStat.ino) fail('Shared ACL path changed during planning.');
        if (opened.isDirectory()) visit(childFd, item);
        else if (opened.isFile()) {
          if (opened.nlink !== 1) fail('Shared data file must not have hard links.');
          record(childFd, item, 'file', opened);
        }
        else fail('Shared ACL path has an unsupported type.');
      } finally { fsImpl.closeSync(childFd); }
    }
  }
  const rootFd = openDirectoryChain(base, plannedRoot.chain, fsImpl).fd;
  try { visit(rootFd, base); } finally { fsImpl.closeSync(rootFd); }
  return items;
}

function parseAcl(value) {
  const map = new Map();
  for (const raw of String(value).split(/\r?\n/)) {
    const line = raw.split(/\s+#effective:/)[0].trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.lastIndexOf(':');
    if (index < 0) fail('ACL output is malformed.');
    map.set(line.slice(0, index + 1), line.slice(index + 1));
  }
  return map;
}

function permissionIntersection(first, second) {
  if (!first || !second) return '---';
  const left = new Set(first);
  const right = new Set(second);
  return `${left.has('r') && right.has('r') ? 'r' : '-'}${left.has('w') && right.has('w') ? 'w' : '-'}${left.has('x') && right.has('x') ? 'x' : '-'}`;
}

function permissionUnion(values) {
  const flags = new Set(values.join('').replace(/-/g, ''));
  return `${flags.has('r') ? 'r' : '-'}${flags.has('w') ? 'w' : '-'}${flags.has('x') ? 'x' : '-'}`;
}

function expectedAcl(preimage, type, stat = null) {
  const map = parseAcl(preimage);
  const preimageMask = map.get('mask::');
  if (preimageMask !== undefined) {
    if (map.has('group::')) map.set('group::', permissionIntersection(map.get('group::'), preimageMask));
    for (const [key, value] of map) {
      if ((key.startsWith('user:') && key !== 'user::' && key !== 'user:10001:') ||
          (key.startsWith('group:') && key !== 'group::')) {
        map.set(key, permissionIntersection(value, preimageMask));
      }
    }
  }
  if (stat?.uid === 10001) {
    if (type === 'directory') {
      map.set('user::', permissionUnion([map.get('user::') || '---', 'rwx']));
    } else {
      map.set('user::', permissionUnion([map.get('user::') || '---', 'rw-']).replace(/x/g, '-'));
    }
  }
  map.set('user:10001:', type === 'directory' ? 'rwx' : 'rw-');
  const access = [map.get('group::') || '---', ...[...map]
    .filter(([key]) => (key.startsWith('user:') && key !== 'user::') ||
      (key.startsWith('group:') && key !== 'group::')).map(([, value]) => value)];
  let accessMask = permissionUnion(access);
  if (type === 'file') accessMask = accessMask.replace(/x/g, '-');
  map.set('mask::', accessMask);
  if (type === 'directory') {
    const preimageDefaultMask = map.get('default:mask::');
    if (preimageDefaultMask !== undefined) {
      if (map.has('default:group::')) {
        map.set('default:group::', permissionIntersection(map.get('default:group::'), preimageDefaultMask));
      }
      for (const [key, value] of map) {
        if ((key.startsWith('default:user:') && key !== 'default:user::' && key !== 'default:user:10001:') ||
            (key.startsWith('default:group:') && key !== 'default:group::')) {
          map.set(key, permissionIntersection(value, preimageDefaultMask));
        }
      }
    }
    if (!map.has('default:group::')) map.set('default:group::', map.get('group::'));
    if (!map.has('default:other::')) map.set('default:other::', map.get('other::'));
    map.set('default:user::', 'rwx');
    map.set('default:user:10001:', 'rwx');
    const defaults = [map.get('default:group::') || '---', ...[...map]
      .filter(([key]) => (key.startsWith('default:user:') && key !== 'default:user::') ||
        (key.startsWith('default:group:') && key !== 'default:group::')).map(([, value]) => value)];
    map.set('default:mask::', permissionUnion(defaults));
  }
  return map;
}

function aclEqual(actual, expected) {
  const left = parseAcl(actual);
  if (left.size !== expected.size) return false;
  for (const [key, value] of expected) if (left.get(key) !== value) return false;
  return true;
}

function validateRootRelations(shared, privateDescriptors, sharedStats) {
  for (let left = 0; left < shared.length; left += 1) {
    for (let right = left + 1; right < shared.length; right += 1) {
      if (pathInside(shared[left], shared[right]) || pathInside(shared[right], shared[left]) ||
          (sharedStats[left].dev === sharedStats[right].dev && sharedStats[left].ino === sharedStats[right].ino)) {
        fail('Shared ACL roots overlap.');
      }
    }
  }
  const privateIdentities = new Set();
  for (const descriptor of privateDescriptors) {
    if (descriptor.device !== null) {
      const identity = `${descriptor.device}:${descriptor.inode}`;
      if (privateIdentities.has(identity)) fail('Private ACL roots resolve through an alias.');
      privateIdentities.add(identity);
    }
    for (let index = 0; index < shared.length; index += 1) {
      if (descriptor.path === shared[index] || pathInside(descriptor.path, shared[index]) ||
          sameIdentity(sharedStats[index], descriptor)) fail('Shared ACL root overlaps a private root.');
    }
  }
}

function planSharedAcl({ roots, privateRoots = [], fsImpl = fs, exec = execFileSync }) {
  const shared = (roots || []).map(root => safeDirectory(root, fsImpl));
  const sharedStats = shared.map(root => fsImpl.lstatSync(root));
  const privateDescriptors = privateRoots.map(root => privateDescriptor(root, fsImpl));
  validateRootRelations(shared, privateDescriptors, sharedStats);
  const items = [];
  for (const root of shared) {
    items.push(...walkShared(root, privateDescriptors, fsImpl, exec));
  }
  const document = { schema_version: 2, private_roots: privateDescriptors, items };
  return { ...document, plan_sha256: hashDocument(document) };
}

function exactAcl(actual, item) {
  return aclEqual(actual, new Map(Object.entries(item.expected_acl)));
}

function currentPrivateDescriptors(plan, fsImpl) {
  return plan.private_roots.map(planned => {
    const opened = openDirectoryChain(planned.path, planned.root_chain, fsImpl);
    const current = { path: opened.path, device: opened.stat.dev, inode: opened.stat.ino,
      root_chain: opened.chain };
    fsImpl.closeSync(opened.fd);
    if (planned.device !== null && (current.device !== planned.device || current.inode !== planned.inode)) {
      fail('Private ACL root changed after planning.');
    }
    return current;
  });
}

function privatePath(value, descriptors) {
  const resolved = path.resolve(value);
  return descriptors.some(descriptor => pathInside(descriptor.path, resolved));
}

function applySharedAcl({ plan, manifestFile, apply = false, fsImpl = fs, exec = execFileSync }) {
  if (!manifestFile) fail('Shared ACL migration requires a manifest.');
  if (!plan || plan.schema_version !== 2 || !Array.isArray(plan.private_roots) || !Array.isArray(plan.items) ||
      plan.plan_sha256 !== hashDocument({ schema_version: 2,
        private_roots: plan.private_roots, items: plan.items })) fail('Shared ACL plan hash is invalid.');
  const privateDescriptors = currentPrivateDescriptors(plan, fsImpl);
  for (const item of plan.items) {
    if (privatePath(item.path, privateDescriptors) ||
        privateDescriptors.some(descriptor => descriptor.device !== null &&
          item.device === descriptor.device && item.inode === descriptor.inode)) {
      fail('Shared ACL plan contains a private path.');
    }
  }
  let manifest = readManifest(manifestFile, fsImpl);
  if (!Array.isArray(manifest.preimages)) {
    manifest = { schema_version: 2, plan_sha256: plan.plan_sha256, preimages: [], completed: [] };
  }
  if (manifest.plan_sha256 !== plan.plan_sha256) fail('ACL manifest plan hash differs.');
  if ((manifest.preimages || []).some(item => privatePath(item.path, privateDescriptors)) ||
      (manifest.completed || []).some(item => privatePath(item, privateDescriptors))) {
    fail('ACL manifest contains a private path.');
  }
  const completed = new Set(manifest.completed);
  const planned = new Map(plan.items.map(item => [item.path, item]));
  if ([...completed].some(item => !planned.has(item))) fail('ACL manifest contains an unknown completed path.');
  for (const item of plan.items) {
    const fd = openAnchored(item, fsImpl, O_PATH);
    try {
      const stat = fsImpl.fstatSync(fd);
      if (stat.ino !== item.inode || stat.dev !== item.device) fail('Shared ACL object changed after planning.');
      if (stat.uid !== item.uid || stat.gid !== item.gid) fail('Shared ACL object changed after planning.');
      if (privateDescriptors.some(descriptor => sameIdentity(stat, descriptor))) fail('Shared ACL object became a private-root alias.');
      if (item.type === 'file') {
        if (stat.nlink !== 1) fail('Shared data file must not have hard links.');
        if ((stat.mode & 0o111) !== 0) fail('Shared data file must not be executable.');
      }
      const descriptorPath = `/proc/${process.pid}/fd/${fd}`;
      const currentAcl = exec('getfacl', ['-ncp', descriptorPath], { encoding: 'utf8' });
      const currentHash = crypto.createHash('sha256').update(currentAcl).digest('hex');
      const preimage = manifest.preimages.find(entry => entry.path === item.path);
      const isCompleted = completed.has(item.path);
      const isUnchanged = !isCompleted && currentHash === item.acl_sha256;
      const isInterrupted = !isCompleted && preimage?.acl === item.acl &&
        preimage?.acl_sha256 === item.acl_sha256 && exactAcl(currentAcl, item);
      const isCompletedValid = isCompleted && exactAcl(currentAcl, item);
      if (!isUnchanged && !isInterrupted && !isCompletedValid) {
        fail(isCompleted ? 'Completed shared ACL object has drifted.' : 'Shared ACL changed after planning.');
      }
    } finally { fsImpl.closeSync(fd); }
  }
  const results = [];
  for (const item of plan.items) {
    const fd = openAnchored(item, fsImpl, O_PATH);
    try {
      const stat = fsImpl.fstatSync(fd);
      if (stat.ino !== item.inode || stat.dev !== item.device) fail('Shared ACL object changed after planning.');
      if (stat.uid !== item.uid || stat.gid !== item.gid) fail('Shared ACL object changed after planning.');
      if (privateDescriptors.some(descriptor => sameIdentity(stat, descriptor))) fail('Shared ACL object became a private-root alias.');
      if (item.type === 'file') {
        if (stat.nlink !== 1) fail('Shared data file must not have hard links.');
        if ((stat.mode & 0o111) !== 0) fail('Shared data file must not be executable.');
      }
      const descriptorPath = `/proc/${process.pid}/fd/${fd}`;
      const before = exec('getfacl', ['-ncp', descriptorPath], { encoding: 'utf8' });
      const beforeHash = crypto.createHash('sha256').update(before).digest('hex');
      const preimage = manifest.preimages.find(entry => entry.path === item.path);
      const interrupted = !completed.has(item.path) && preimage?.acl === item.acl &&
        preimage?.acl_sha256 === item.acl_sha256 && exactAcl(before, item);
      if (!completed.has(item.path) && beforeHash !== item.acl_sha256 && !interrupted) {
        fail('Shared ACL changed after planning.');
      }
      if (completed.has(item.path) && !exactAcl(before, item)) fail('Completed shared ACL object has drifted.');
      if (completed.has(item.path) && item.type === 'file' && (stat.mode & 0o111) !== 0) fail('Completed shared file has drifted.');
      if (apply && interrupted) {
        const afterStat = fsImpl.fstatSync(fd);
        if (afterStat.uid !== item.uid || afterStat.gid !== item.gid) fail('Shared ACL postcondition failed.');
        if (item.type === 'file') {
          if (afterStat.nlink !== 1) fail('Shared data file must not have hard links.');
          if ((afterStat.mode & 0o111) !== 0) fail('Shared ACL postcondition failed.');
        }
        completed.add(item.path); manifest.completed = [...completed];
        writeFileAtomicDurable(fsImpl, manifestFile, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
        fsImpl.chmodSync(manifestFile, 0o600);
      }
      if (apply && !completed.has(item.path)) {
        if (!manifest.preimages.some(entry => entry.path === item.path)) {
          manifest.preimages.push({ path: item.path, acl: item.acl, acl_sha256: item.acl_sha256 });
          writeFileAtomicDurable(fsImpl, manifestFile, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
        }
        const spec = Object.entries(item.expected_acl).map(([k, v]) => `${k}${v}`).join(',');
        exec('setfacl', ['-m', spec, descriptorPath]);
        const actual = exec('getfacl', ['-ncp', descriptorPath], { encoding: 'utf8' });
        if (!exactAcl(actual, item)) fail('Shared ACL postcondition failed.');
        const afterStat = fsImpl.fstatSync(fd);
        if (afterStat.uid !== item.uid || afterStat.gid !== item.gid) fail('Shared ACL postcondition failed.');
        if (item.type === 'file') {
          if (afterStat.nlink !== 1) fail('Shared data file must not have hard links.');
          if ((afterStat.mode & 0o111) !== 0) fail('Shared ACL postcondition failed.');
        }
        completed.add(item.path); manifest.completed = [...completed];
        writeFileAtomicDurable(fsImpl, manifestFile, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
        fsImpl.chmodSync(manifestFile, 0o600);
      }
      results.push({ ...item, acl: undefined });
    } finally { fsImpl.closeSync(fd); }
  }
  return { applied: apply, items: results, complete: completed.size === plan.items.length };
}

module.exports = { planOwnershipMigration, applyOwnershipMigration, planSharedAcl, applySharedAcl };
