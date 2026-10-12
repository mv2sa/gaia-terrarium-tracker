'use strict';

const fs = require('fs');
const path = require('path');
const { assertNoSymlinkAncestors, assertPathContained, normalizeAndAssertPath } = require('./file-path-security');
const { BlockedStateError } = require('./file-errors');

function assertStrictAncestors(target) {
  const absolute = path.resolve(target);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new BlockedStateError('Symlink in pilot-owned path');
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  assertNoSymlinkAncestors(absolute);
  return absolute;
}

function privateDirectory(directory, create = false) {
  const absolute = assertStrictAncestors(directory);
  let stat;
  try { stat = fs.lstatSync(absolute); } catch (err) {
    if (err.code !== 'ENOENT' || !create) throw err;
    fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
    stat = fs.lstatSync(absolute);
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new BlockedStateError('Pilot directory must be owned and mode 0700');
  }
  return absolute;
}

const ADMITTED_ALLOCATION_SCOPES = new Set();

function isAdmittedAllocationFile(filePath, scope = null) {
  const { assertAuthenticatedAllocationFile } = require('./pilot-component-authority');

  function checkScope(targetScope) {
    if (!targetScope || typeof targetScope !== 'object') return false;
    const auth = targetScope.authority;
    const state = targetScope.enrollmentOrState || targetScope.state || targetScope.enrollment;
    if (!auth || !state) return false;
    try {
      const head = auth.readHead();
      const isGenesisEnrollment = state.format === 'bw-c20-authority-enrollment' && !state.headSha256 && !targetScope.session;
      if (isGenesisEnrollment) {
        if (head !== null) {
          return false;
        }
      } else {
        const expectedHead = state.headSha256 || state.currentHead?.headSha256 || targetScope.session?.headSha256;
        if (!expectedHead || head?.headSha256 !== expectedHead) {
          return false;
        }
        if (targetScope.session) {
          const { assertCurrentComponentSession } = require('./pilot-component-authority');
          assertCurrentComponentSession({ authority: auth, session: targetScope.session });
        }
      }
      assertAuthenticatedAllocationFile({ authority: auth, enrollmentOrState: state, filePath });
      return true;
    } catch (_) {
      return false;
    }
  }

  if (scope) {
    return checkScope(scope);
  }

  for (const entry of ADMITTED_ALLOCATION_SCOPES) {
    if (checkScope(entry)) {
      return true;
    }
  }

  return false;
}

function admitAuthorityAllocationScope({ authority, enrollmentOrState, session = null } = {}) {
  if (!authority || typeof authority !== 'object') {
    throw new TypeError('authority instance is required');
  }
  if (!enrollmentOrState || typeof enrollmentOrState !== 'object') {
    throw new TypeError('enrollmentOrState is required');
  }

  const scopeEntry = {
    authority,
    enrollmentOrState,
    session
  };

  ADMITTED_ALLOCATION_SCOPES.add(scopeEntry);

  return {
    release() {
      ADMITTED_ALLOCATION_SCOPES.delete(scopeEntry);
    }
  };
}

function privateFile(file, optional = false, scope = null) {
  const absolute = assertStrictAncestors(file);
  let stat;
  try { stat = fs.lstatSync(absolute); } catch (err) {
    if (optional && err.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) {
    throw new BlockedStateError('Pilot file must be private, owned and regular');
  }
  if (stat.nlink === 1) {
    return stat;
  }
  if (stat.nlink === 2 && isAdmittedAllocationFile(absolute, scope)) {
    return stat;
  }
  throw new BlockedStateError('Pilot file must be private, owned and regular');
}

function payloadPath(root, relative, createParents = false) {
  const absoluteRoot = privateDirectory(root);
  const normalized = normalizeAndAssertPath(relative);
  const target = path.join(absoluteRoot, normalized);
  assertPathContained(absoluteRoot, target);
  assertStrictAncestors(target);
  const parts = normalized.split('/');
  let directory = absoluteRoot;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    privateDirectory(directory, createParents);
  }
  privateFile(target, true);
  return target;
}

function assertGeneratedBaseline(root, terrariumId) {
  const baseline = payloadPath(root, `${terrariumId}/enclosure_baseline.json`, true);
  if (!privateFile(baseline, true)) return;
  const data = readPrivateJson(baseline);
  if (data?.provenance?.source !== 'pilot-test-fixture') {
    throw new BlockedStateError('Non-generated source baseline is outside the research pilot');
  }
}

function readPrivateJson(file, optional = false) {
  if (!privateFile(file, optional)) return null;
  return JSON.parse(readPrivateFile(file, 'utf8'));
}

function readPrivateFile(file, encoding = null) {
  const before = privateFile(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const pinned = fs.fstatSync(fd);
    if (pinned.ino !== before.ino || pinned.dev !== before.dev) throw new BlockedStateError('Private reader inode changed');
    return fs.readFileSync(fd, encoding || undefined);
  } finally { fs.closeSync(fd); }
}

module.exports = {
  assertStrictAncestors,
  privateDirectory,
  privateFile,
  payloadPath,
  readPrivateJson,
  readPrivateFile,
  assertGeneratedBaseline,
  admitAuthorityAllocationScope,
  isAdmittedAllocationFile
};
