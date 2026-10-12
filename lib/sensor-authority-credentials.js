'use strict';

const path = require('path');

function credentialError(message, cause) {
  return Object.assign(new Error(message), { code: 'SENSOR_CREDENTIAL_STORAGE_INSECURE', cause });
}
function credentialFile(authDir, credentialId, pathImpl = path) {
  if (typeof credentialId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(credentialId)) throw credentialError('Credential id is invalid.');
  return pathImpl.join(authDir, 'sensor-node-credentials', `${credentialId}.secret`);
}
function writeNodeCredentialSecret({ authDir, credentialId, secret, fs, path: pathImpl = path }) {
  if (!Buffer.isBuffer(secret) || secret.length !== 32) throw credentialError('Credential secret must contain exactly 32 bytes.');
  const dir = pathImpl.join(authDir, 'sensor-node-credentials');
  const existing = (() => { try { return fs.lstatSync(dir); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } })();
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) throw credentialError('Credential directory is unsafe.');
  if (!existing) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const target = credentialFile(authDir, credentialId, pathImpl);
  try { fs.writeFileSync(target, secret.toString('base64url'), { encoding: 'utf8', flag: 'wx', mode: 0o600 }); } catch (error) { throw credentialError('Credential secret write failed.', error); }
  fs.chmodSync(target, 0o600);
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o777) !== 0o600) throw credentialError('Credential secret file is unsafe.');
  return { credentialId, path: target };
}

// Read only the exact file shape emitted by writeNodeCredentialSecret.  In particular, do not use
// readFile (which follows links) or accept Buffer's permissive base64 decoder here.
function readNodeCredentialSecret({ authDir, credentialId, fs, path: pathImpl = path }) {
  credentialFile(authDir, credentialId, pathImpl);
  const dir = pathImpl.join(authDir, 'sensor-node-credentials');
  let dirFd;
  let fd;
  let encoded;
  try {
    // Bind the lookup to an opened directory inode. This prevents an attacker replacing a parent
    // path between validation and file open; O_NOFOLLOW independently rejects a linked directory
    // or secret. Linux /proc/self/fd supplies the openat-like sync primitive Node does not expose.
    dirFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const dirStat = fs.fstatSync(dirFd);
    if (!dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700) throw credentialError('Credential directory is unsafe.');
    const boundTarget = `/proc/self/fd/${dirFd}/${credentialId}.secret`;
    fd = fs.openSync(boundTarget, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const value = fs.fstatSync(fd);
    if (!value.isFile() || (value.mode & 0o777) !== 0o600) throw credentialError('Credential secret file is unsafe.');
    if (value.size !== 43) throw credentialError('Credential secret file size is invalid.');
    encoded = fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if (error.code === 'SENSOR_CREDENTIAL_STORAGE_INSECURE') throw error;
    if (error.code === 'ENOENT') throw credentialError('Credential secret is missing.', error);
    if (error.code === 'ELOOP') throw credentialError('Credential secret file is unsafe.', error);
    throw credentialError('Credential secret read failed.', error);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (error) { if (encoded !== undefined) throw credentialError('Credential secret close failed.', error); }
    }
    if (dirFd !== undefined) {
      try { fs.closeSync(dirFd); } catch (error) { if (encoded !== undefined) throw credentialError('Credential directory close failed.', error); }
    }
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded) || Buffer.from(encoded, 'base64url').length !== 32 || Buffer.from(encoded, 'base64url').toString('base64url') !== encoded) {
    throw credentialError('Credential secret encoding is invalid.');
  }
  return Buffer.from(encoded, 'base64url');
}

function deleteNodeCredentialSecret({ authDir, credentialId, fs, path: pathImpl = path }) {
  const target = credentialFile(authDir, credentialId, pathImpl);
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) {
    if (error.code === 'ENOENT') return { credentialId, deleted: false };
    throw credentialError('Credential secret inspection failed.', error);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw credentialError('Credential secret file is unsafe.');
  try { fs.unlinkSync(target); } catch (error) {
    if (error.code === 'ENOENT') return { credentialId, deleted: false };
    throw credentialError('Credential secret deletion failed.', error);
  }
  return { credentialId, deleted: true };
}

module.exports = { credentialFile, writeNodeCredentialSecret, readNodeCredentialSecret, deleteNodeCredentialSecret };
