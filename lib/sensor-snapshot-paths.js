'use strict';

const path = require('path');

const DIR_MODE = 0o700;

function pathError(code, message, status = 500) {
  return Object.assign(new Error(message), {
    code,
    status,
    statusCode: status
  });
}

function isOutside(pathImpl, base, candidate) {
  const relative = pathImpl.relative(base, candidate);
  return relative === '..' || relative.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(relative);
}

function pathsOverlap(pathImpl, left, right) {
  return !isOutside(pathImpl, left, right) || !isOutside(pathImpl, right, left);
}

function validateCanonicalSpelling(targetPath, label = 'Snapshot parent') {
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} path must be absolute.`);
  }
  if (path.normalize(targetPath) !== targetPath || (targetPath.length > 1 && targetPath.endsWith(path.sep))) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} path spelling must be canonical.`);
  }
}

function validateAncestrySafety(parentPath, fs, label = 'Snapshot parent') {
  let current = path.dirname(parentPath);
  while (true) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (_) {
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} ancestry is inaccessible.`);
    }
    if (stat.isSymbolicLink()) {
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} ancestry contains symbolic links.`);
    }
    const isSticky = (stat.mode & 0o1000) !== 0;
    if ((stat.mode & 0o022) !== 0 && !isSticky) {
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} ancestry is group or world writable.`);
    }
    if (stat.uid !== process.getuid() && stat.uid !== 0 && !isSticky) {
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} ancestry ownership is untrusted.`);
    }
    const next = path.dirname(current);
    if (next === current) break;
    current = next;
  }
}

function normalizeProtectedRoots(protectedRoots) {
  const roots = [];
  if (Array.isArray(protectedRoots)) {
    roots.push(...protectedRoots.filter(r => Boolean(r && r.path)));
  } else if (protectedRoots && typeof protectedRoots === 'object') {
    if (protectedRoots.authorityDir) {
      roots.push({ name: 'authorityDir', path: protectedRoots.authorityDir, required: true, isLiveAuthority: true });
    }
    if (protectedRoots.liveDir) {
      roots.push({ name: 'liveDir', path: protectedRoots.liveDir, required: true, isLiveAuthority: true });
    }
    if (protectedRoots.notesDir) {
      roots.push({ name: 'notesDir', path: protectedRoots.notesDir, required: false, isLiveAuthority: false });
    }
    if (protectedRoots.authDir) {
      roots.push({ name: 'authDir', path: protectedRoots.authDir, required: false, isLiveAuthority: false });
    }
    if (protectedRoots.mediaDir) {
      roots.push({ name: 'mediaDir', path: protectedRoots.mediaDir, required: false, isLiveAuthority: false });
    }
  }
  return roots;
}

function checkProtectedRootOverlap(parentPath, realParent, parentStat, protectedRoots, fs) {
  const roots = normalizeProtectedRoots(protectedRoots);
  const parentId = `${parentStat.dev}:${parentStat.ino}`;

  for (const target of roots) {
    const rootPath = target.path;

    if (pathsOverlap(path, path.resolve(rootPath), path.resolve(parentPath))) {
      if (target.isLiveAuthority) {
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent must not overlap sensor authority storage.');
      }
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent overlaps protected storage.');
    }

    let realRoot;
    try {
      realRoot = fs.realpathSync(rootPath);
    } catch (err) {
      if (!target.required && err && err.code === 'ENOENT') {
        continue;
      }
      if (target.isLiveAuthority) {
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Live sensor authority storage is inaccessible.');
      }
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Protected storage directory is inaccessible.');
    }

    if (pathsOverlap(path, realRoot, realParent)) {
      if (target.isLiveAuthority) {
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent must not overlap sensor authority storage.');
      }
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent overlaps protected storage.');
    }

    let rootStat;
    try {
      rootStat = fs.statSync(realRoot);
    } catch (_) {
      if (target.isLiveAuthority) {
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Live sensor authority storage is inaccessible.');
      }
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Protected storage verification failed.');
    }
    const rootId = `${rootStat.dev}:${rootStat.ino}`;

    // Ancestor BIND alias check: parentPath or any ancestor of parentPath vs rootId
    let current = parentPath;
    while (true) {
      let s;
      try {
        s = fs.statSync(current);
      } catch (_) {
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent is inaccessible.');
      }
      if (`${s.dev}:${s.ino}` === rootId) {
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent overlaps protected storage.');
      }
      const next = path.dirname(current);
      if (next === current) break;
      current = next;
    }

    // Ancestor BIND alias check: realRoot or any ancestor of realRoot vs parentId
    let rootAncestor = realRoot;
    while (true) {
      let s;
      try {
        s = fs.statSync(rootAncestor);
      } catch (_) {
        if (target.isLiveAuthority) {
          throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Live sensor authority storage is inaccessible.');
        }
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Protected storage verification failed.');
      }
      if (`${s.dev}:${s.ino}` === parentId) {
        throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent overlaps protected storage.');
      }
      const next = path.dirname(rootAncestor);
      if (next === rootAncestor) break;
      rootAncestor = next;
    }
  }
}

function validateSnapshotParent(snapshotParent, protectedRoots, fs) {
  validateCanonicalSpelling(snapshotParent);

  let stat;
  try {
    stat = fs.lstatSync(snapshotParent);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent directory must exist.');
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent directory is unsafe.');
  }
  if ((stat.mode & 0o777) !== DIR_MODE) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent permissions are not exact.');
  }
  if (stat.uid !== process.getuid()) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent is not owned by current process.');
  }

  let realParent;
  try {
    realParent = fs.realpathSync(snapshotParent);
  } catch (_) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent is unsafe.');
  }
  if (realParent !== snapshotParent) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent path contains symbolic links.');
  }

  validateAncestrySafety(snapshotParent, fs);

  let parentStat;
  try {
    parentStat = fs.statSync(realParent);
  } catch (_) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent is inaccessible.');
  }

  checkProtectedRootOverlap(snapshotParent, realParent, parentStat, protectedRoots, fs);

  return {
    parentPath: snapshotParent,
    stat: parentStat,
    dev: parentStat.dev,
    ino: parentStat.ino
  };
}

function safeRemoveAllocatedDir(allocatedDir, expectedStat, fs) {
  let current;
  try {
    current = fs.lstatSync(allocatedDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (current.isSymbolicLink() || !current.isDirectory()) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot allocation root identity is unsafe.');
  }
  if (current.dev !== expectedStat.dev || current.ino !== expectedStat.ino) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot allocation root identity is unsafe.');
  }
  if (expectedStat.uid !== undefined && current.uid !== expectedStat.uid) {
    throw pathError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot allocation root identity is unsafe.');
  }
  fs.rmSync(allocatedDir, { recursive: true, force: true });
}

module.exports = {
  normalizeProtectedRoots,
  checkProtectedRootOverlap,
  validateSnapshotParent,
  safeRemoveAllocatedDir
};
