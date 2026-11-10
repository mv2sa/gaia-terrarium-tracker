'use strict';

const fsDefault = require('node:fs');
const path = require('node:path');
const { fixedError } = require('./blue-whale-c20-fa-policy');

const SNAPSHOT_DIRECTORY = 'snapshots';
const REFUSAL_MODE = 0o500;

function identity(directory, fsImpl) {
  let stat;
  try { stat = fsImpl.lstatSync(directory, { bigint: true }); }
  catch (_) { throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED'); }
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== BigInt(process.getuid()) ||
      fsImpl.realpathSync(directory) !== directory) throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
  return Object.freeze({ path: directory, dev: String(stat.dev), ino: String(stat.ino),
    uid: String(stat.uid), mode: Number(stat.mode & 0o777n) });
}

function sameDirectory(left, right) {
  return left.path === right.path && left.dev === right.dev && left.ino === right.ino && left.uid === right.uid;
}

function restrictResticSnapshotPublication(repositoryDir, { fsImpl = fsDefault } = {}) {
  if (typeof repositoryDir !== 'string' || !path.isAbsolute(repositoryDir) ||
      path.resolve(repositoryDir) !== repositoryDir) throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
  const repository = identity(repositoryDir, fsImpl);
  if (repository.mode !== 0o700) throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
  const snapshotPath = path.join(repositoryDir, SNAPSHOT_DIRECTORY);
  const snapshot = identity(snapshotPath, fsImpl);
  if (snapshot.mode !== 0o700) throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
  try { fsImpl.chmodSync(snapshotPath, REFUSAL_MODE); }
  catch (_) { throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED'); }
  const refused = identity(snapshotPath, fsImpl);
  const repositoryAfter = identity(repositoryDir, fsImpl);
  if (!sameDirectory(snapshot, refused) || refused.mode !== REFUSAL_MODE ||
      !sameDirectory(repository, repositoryAfter) || repositoryAfter.mode !== repository.mode) {
    throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
  }

  let restored = false;
  return Object.freeze({
    leaf: SNAPSHOT_DIRECTORY,
    refusalMode: REFUSAL_MODE,
    restore({ operationSettled } = {}) {
      if (operationSettled !== true || restored) throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
      const currentRepository = identity(repositoryDir, fsImpl);
      const currentSnapshot = identity(snapshotPath, fsImpl);
      if (!sameDirectory(repository, currentRepository) || currentRepository.mode !== repository.mode ||
          !sameDirectory(snapshot, currentSnapshot) || currentSnapshot.mode !== REFUSAL_MODE) {
        throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
      }
      try { fsImpl.chmodSync(snapshotPath, snapshot.mode); }
      catch (_) { throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED'); }
      const afterRestore = identity(snapshotPath, fsImpl);
      const finalRepository = identity(repositoryDir, fsImpl);
      if (!sameDirectory(snapshot, afterRestore) || afterRestore.mode !== snapshot.mode ||
          !sameDirectory(repository, finalRepository) || finalRepository.mode !== repository.mode) {
        throw fixedError('C20_FA_STORAGE_FAULT_UNOBSERVED');
      }
      restored = true;
      return Object.freeze({ restored: true, leaf: SNAPSHOT_DIRECTORY,
        originalMode: snapshot.mode, refusalMode: REFUSAL_MODE });
    }
  });
}

module.exports = Object.freeze({ SNAPSHOT_DIRECTORY, REFUSAL_MODE, restrictResticSnapshotPublication });
