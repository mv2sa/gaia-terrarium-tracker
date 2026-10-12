'use strict';

const fs = require('fs');
const path = require('path');
const {
  FilePublisherError,
  SymlinkRejectedError,
  InvalidPermissionsError
} = require('./file-errors');

const SAFE_OPERATION_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function assertValidOperationId(operationId) {
  if (typeof operationId !== 'string' || !SAFE_OPERATION_ID_REGEX.test(operationId)) {
    throw new FilePublisherError(
      'INVALID_OPERATION_ID',
      `operationId must be a safe identifier (1-128 chars of a-z, A-Z, 0-9, _, -): got ${operationId}`,
      { operationId }
    );
  }
}

function normalizeAndAssertPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new FilePublisherError('INVALID_PATH', 'Path must be a non-empty string', { path: relPath });
  }

  // Reject backslashes explicitly (no backslash ambiguity)
  if (relPath.includes('\\')) {
    throw new FilePublisherError('INVALID_PATH', 'Backslashes are not permitted in root-relative paths', { path: relPath });
  }

  // Reject absolute paths
  if (path.posix.isAbsolute(relPath) || relPath.startsWith('/')) {
    throw new FilePublisherError('INVALID_PATH', 'Absolute paths are not permitted in root-relative paths', { path: relPath });
  }

  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new FilePublisherError('INVALID_PATH', `Path traversal or empty segment detected: "${seg}" in ${relPath}`, { path: relPath, segment: seg });
    }
  }

  return segments.join('/');
}

function assertNoSymlinkAncestors(fullPath) {
  const resolved = path.resolve(fullPath);
  const parts = resolved.split(path.sep);

  let current = parts[0] === '' ? path.sep : parts[0];
  for (let i = 1; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    if (fs.existsSync(current)) {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink()) {
        throw new SymlinkRejectedError(
          `Symlink ancestor strictly rejected: ${current} (target: ${fullPath})`,
          { path: current, target: fullPath }
        );
      }
    }
  }

  try {
    const real = fs.realpathSync(resolved);
    if (real !== resolved) {
      throw new SymlinkRejectedError(
        `Symlink resolution mismatch: realpath (${real}) !== resolved (${resolved})`,
        { resolved, real }
      );
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function assertPathContained(parentDir, candidatePath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);

  const relative = path.relative(resolvedParent, resolvedCandidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new FilePublisherError(
      'PATH_TRAVERSAL_DETECTED',
      `Path escapes authorized root directory: ${candidatePath} outside ${parentDir}`,
      { parentDir, candidatePath }
    );
  }
}

function assertRootRequirements(roots, journalRoot) {
  if (!roots || typeof roots !== 'object') {
    throw new FilePublisherError('INVALID_ROOTS', 'Roots object required');
  }

  const requiredKeys = ['N', 'T', 'R'];
  for (const rKey of requiredKeys) {
    const rootPath = roots[rKey];
    if (!rootPath || typeof rootPath !== 'string') {
      throw new FilePublisherError('ROOT_MISSING', `Root ${rKey} path required`, { root: rKey });
    }

    const resolved = path.resolve(rootPath);
    // MUST ALREADY EXIST! Fail closed if missing
    if (!fs.existsSync(resolved)) {
      throw new FilePublisherError(
        'ROOT_MISSING',
        `Required root directory ${rKey} does not exist: ${resolved}. Automatic creation rejected (fail-closed).`,
        { root: rKey, path: resolved }
      );
    }

    assertNoSymlinkAncestors(resolved);

    const st = fs.lstatSync(resolved);
    if (!st.isDirectory()) {
      throw new InvalidPermissionsError(`Root ${rKey} is not a directory: ${resolved}`, { path: resolved });
    }

    if (process.platform !== 'win32') {
      const mode = st.mode & 0o777;
      if ((mode & 0o022) !== 0) {
        throw new InvalidPermissionsError(
          `Root ${rKey} directory has unsafe permissions (0o${mode.toString(8)}), expected 0o700 or no group/world write`,
          { path: resolved, mode }
        );
      }
    }
  }

  const resolvedJournal = path.resolve(journalRoot);
  assertNoSymlinkAncestors(path.dirname(resolvedJournal));

  // Verify journal does not overlap with any payload root
  for (const rKey of requiredKeys) {
    const resolvedRoot = path.resolve(roots[rKey]);

    const relJournalToRoot = path.relative(resolvedJournal, resolvedRoot);
    if (!relJournalToRoot.startsWith('..') && !path.isAbsolute(relJournalToRoot)) {
      throw new FilePublisherError(
        'ROOT_OVERLAP_DETECTED',
        `Root ${rKey} (${resolvedRoot}) is nested inside journalRoot (${resolvedJournal})`,
        { root: rKey, journalRoot: resolvedJournal, rootPath: resolvedRoot }
      );
    }

    const relRootToJournal = path.relative(resolvedRoot, resolvedJournal);
    if (!relRootToJournal.startsWith('..') && !path.isAbsolute(relRootToJournal)) {
      throw new FilePublisherError(
        'ROOT_OVERLAP_DETECTED',
        `journalRoot (${resolvedJournal}) is nested inside root ${rKey} (${resolvedRoot})`,
        { root: rKey, journalRoot: resolvedJournal, rootPath: resolvedRoot }
      );
    }
  }

  // Verify payload roots do not overlap with each other
  for (let i = 0; i < requiredKeys.length; i++) {
    for (let j = i + 1; j < requiredKeys.length; j++) {
      const rA = path.resolve(roots[requiredKeys[i]]);
      const rB = path.resolve(roots[requiredKeys[j]]);
      const relAtoB = path.relative(rA, rB);
      const relBtoA = path.relative(rB, rA);
      if ((!relAtoB.startsWith('..') && !path.isAbsolute(relAtoB)) ||
          (!relBtoA.startsWith('..') && !path.isAbsolute(relBtoA))) {
        throw new FilePublisherError(
          'ROOT_OVERLAP_DETECTED',
          `Roots ${requiredKeys[i]} and ${requiredKeys[j]} overlap (${rA} vs ${rB})`,
          { rootA: rA, rootB: rB }
        );
      }
    }
  }
}

module.exports = {
  SAFE_OPERATION_ID_REGEX,
  assertValidOperationId,
  normalizeAndAssertPath,
  assertNoSymlinkAncestors,
  assertPathContained,
  assertRootRequirements
};
