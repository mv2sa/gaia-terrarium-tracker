'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const { createResticRepository } = require('../../lib/backup-engine-restic');
const { createBackupRecoveryService } = require('../../lib/services/backup-recovery');
const { createSensorAuthorityService } = require('../../lib/services/sensor-authority');
const { createKeeperContinuityService } = require('../../lib/services/keeper-continuity');
const { createApplyContextFactory } = require('../../scripts/blue-whale-apply-context');

const PATH_ARGUMENTS = Object.freeze({ renameSync: [0, 1], rename: [0, 1], copyFileSync: [0, 1], copyFile: [0, 1],
  cpSync: [0, 1], cp: [0, 1], linkSync: [0, 1], link: [0, 1], symlinkSync: [0, 1], symlink: [0, 1] });

function safeError(code) { return Object.assign(new Error(code), { code }); }

function createRepos(fixture, engine) {
  return { binaryPath: engine.binaryPath, appRepoDir: fixture.appRepoDir, mediaRepoDir: fixture.mediaRepoDir,
    passwordFile: fixture.passwordFile, scratchDir: fixture.scratchDir };
}

function wrapRepository(options, fixture, fault, calls) {
  const repository = createResticRepository({ ...options, fs: options.fs || fs, spawn });
  const role = options.repositoryDir === fixture.appRepoDir ? 'app' : 'media';
  const wrapped = { ...repository };
  wrapped.inspectSnapshot = async input => {
    calls[`${role}Inspects`] = (calls[`${role}Inspects`] || 0) + 1;
    const inspection = await repository.inspectSnapshot(input);
    if (fault?.kind === 'tag-drift' && role === fault.role) return { ...inspection, tags: [] };
    return inspection;
  };
  wrapped.readAppManifest = async input => {
    calls.appManifestReads = (calls.appManifestReads || 0) + 1;
    return repository.readAppManifest(input);
  };
  wrapped.restore = async input => {
    calls[`${role}Restores`] = (calls[`${role}Restores`] || 0) + 1;
    if (fault?.kind === 'readback-failure' && fault.capture && role === 'media') {
      throw safeError('C20_FB_INJECTED_READBACK_FAILURE');
    }
    if (fault?.kind === 'reconstruction-failure' && !fault.capture && role === 'media') {
      throw safeError('C20_FB_INJECTED_RECONSTRUCTION_FAILURE');
    }
    await repository.restore(input);
    if (fault?.kind === 'content-corruption' && role === 'app') mutateExtractedFile(input.targetDir, false);
    if (fault?.kind === 'content-omission' && role === 'app') mutateExtractedFile(input.targetDir, true);
  };
  return wrapped;
}

function mutateExtractedFile(root, omit) {
  const target = require('node:path').join(root, 'notes', 'terra-1', 'care', 'keeper-notes.md');
  const bytes = fs.readFileSync(target);
  if (omit) fs.unlinkSync(target);
  else {
    if (bytes.length < 1) throw safeError('C20_FB_RECONSTRUCTION_MISMATCH');
    bytes[0] ^= 1;
    fs.writeFileSync(target, bytes);
  }
}

function createRecoveryService(fixture, engine, { fault = null, calls = {}, fsImpl = fs, DatabaseImpl = Database } = {}) {
  const createRepository = options => wrapRepository(options, fixture, fault, calls);
  return { service: createBackupRecoveryService({ fs: fsImpl, Database: DatabaseImpl, createResticRepository: createRepository,
    createSensorAuthorityService, createKeeperContinuityService,
    createApplyContext: createApplyContextFactory({ fsImpl, DatabaseImpl }) }), calls };
}

function sourceRepos(fixture, engine) { return createRepos(fixture, engine); }

function isWithinRoot(candidate, roots) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const resolved = path.resolve(candidate);
  return roots.some(root => {
    const relative = path.relative(root, resolved);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

function createSourceAccessGuard({ roots, fsImpl = fs, DatabaseImpl = Database }) {
  const attempts = [];
  let closed = false;
  const absoluteRoots = ['N', 'R', 'T', 'A'].map(name => path.resolve(roots[name]));
  function assertAllowed(value, operation) {
    let target = Buffer.isBuffer(value) ? value.toString() : value;
    if (target instanceof URL) {
      try { target = fileURLToPath(target); } catch (_) { return; }
    }
    if (isWithinRoot(target, absoluteRoots)) {
      attempts.push(operation);
      throw safeError('C20_FB_SOURCE_ACCESS_BLOCKED');
    }
  }
  function guardedFilesystem(target) {
    return new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key, object);
        if (key === 'promises' && value) return guardedFilesystem(value);
        if (typeof value !== 'function') return value;
        const indexes = PATH_ARGUMENTS[key] || [0];
        const wrap = method => function guardedFileSystemMethod(...args) {
          for (const index of indexes) assertAllowed(args[index], String(key));
          return Reflect.apply(method, object, args);
        };
        const wrapped = wrap(value);
        if (typeof value.native === 'function') wrapped.native = wrap(value.native);
        return wrapped;
      }
    });
  }
  const guardedFs = guardedFilesystem(fsImpl);
  const guardedDatabase = new Proxy(DatabaseImpl, {
    construct(target, args, newTarget) {
      assertAllowed(args[0], 'DatabaseConstructor');
      return Reflect.construct(target, args, newTarget);
    }
  });
  return Object.freeze({ fs: guardedFs, Database: guardedDatabase,
    attempts: () => [...attempts], close: ledger => {
      if (closed) return;
      closed = true;
      if (ledger) {
        ledger.guardedOperations += 1;
        ledger.sourceAccessAttempts += attempts.length;
      }
    } });
}

function createGuardedRecoveryService(fixture, engine, options = {}) {
  const sourceAccessGuard = createSourceAccessGuard({ roots: fixture.roots });
  const result = createRecoveryService(fixture, engine, { ...options,
    fsImpl: sourceAccessGuard.fs, DatabaseImpl: sourceAccessGuard.Database });
  return { ...result, sourceAccessGuard };
}

module.exports = Object.freeze({ createRepos, createRecoveryService, createGuardedRecoveryService,
  createSourceAccessGuard, sourceRepos });
