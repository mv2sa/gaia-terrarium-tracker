'use strict';

const { cameraCredentialFile, readCameraLiveConfig, validateInactiveCamera } = require('./camera-credentials');

// Link/unlink changes ctime. Capture identity only after detachment and
// compare it again before any later disposal, including after a restart.
function identity(fs, file) {
  const stat = fs.lstatSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs].map(String).join(':');
}

function disposeRetiredCamera({ fs, path, authDir, terrariumId }, expected) {
  const name = path.basename(cameraCredentialFile(authDir, terrariumId, path));
  const dir = openDirectory(fs, authDir);
  if (dir === null) throw new Error('Camera storage unavailable.');
  try {
    const inactive = `/proc/self/fd/${dir}/.${name}.disconnecting`;
    if (inspect(fs, inactive)) {
      if (identity(fs, inactive) !== expected) throw new Error('Camera file changed.');
      fs.unlinkSync(inactive);
    }
    // Confirm an earlier unlink even when its directory sync failed.
    fs.fsyncSync(dir);
  } finally { fs.closeSync(dir); }
}

function inspect(fs, file, allowPair = false) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.nlink !== 1 && !(allowPair && stat.nlink === 2)) || (stat.mode & 0o7777) !== 0o600) {
      throw new Error('Unsafe camera file.');
    }
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function openDirectory(fs, authDir) {
  const flags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY;
  let auth;
  try {
    auth = fs.openSync(authDir, flags);
    const dir = fs.openSync(`/proc/self/fd/${auth}/camera-credentials`, flags);
    try {
      const stat = fs.fstatSync(dir);
      if (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw new Error('Unsafe camera directory.');
      return dir;
    } catch (error) { fs.closeSync(dir); throw error; }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (auth !== undefined) fs.closeSync(auth);
  }
}

// Creation is not authority to remove or even temporarily move an Owner's file.
function cameraFilesPresent({ fs, path, authDir, terrariumId }, requireBoth = false) {
  if (terrariumId.length > 64) return false;
  const name = path.basename(cameraCredentialFile(authDir, terrariumId, path));
  const dir = openDirectory(fs, authDir);
  if (dir === null) return false;
  try {
    const root = `/proc/self/fd/${dir}`;
    const active = inspect(fs, `${root}/${name}`, true);
    const inactive = inspect(fs, `${root}/.${name}.disconnecting`, true);
    return requireBoth ? Boolean(active && inactive) : Boolean(active || inactive);
  } finally { fs.closeSync(dir); }
}

// One synchronous registry mutation owns this private directory handle. The
// inactive filename cannot be read by a camera or imported from a backup.
// Link before unlink so neither staging nor rollback can overwrite a file.
function stageCameraRemoval({ fs, path, authDir, terrariumId, cleanupOnly = false, restoring = false }) {
  const name = path.basename(cameraCredentialFile(authDir, terrariumId, path));
  const dir = openDirectory(fs, authDir);
  if (dir === null) return null;
  const active = `/proc/self/fd/${dir}/${name}`;
  const inactive = `/proc/self/fd/${dir}/.${name}.disconnecting`;
  let original, saved, detached = false, handedOff = false;

  function finish(action) {
    try {
      if (action === 'hold' || (action === 'restore' && !detached)) return;
      const found = inspect(fs, inactive);
      if (found?.dev !== saved.dev || found.ino !== saved.ino || (finish.identity && identity(fs, inactive) !== finish.identity)) {
        throw new Error('Camera file changed.');
      }
      if (action === 'restore') fs.linkSync(inactive, active);
      fs.unlinkSync(inactive);
      fs.fsyncSync(dir);
    } finally { fs.closeSync(dir); }
  }

  try {
    original = inspect(fs, active, true);
    saved = inspect(fs, inactive, true);
    if (original && saved && (original.dev !== saved.dev || original.ino !== saved.ino)) {
      throw Object.assign(new Error('Camera ownership requires review.'), { code: 'CAMERA_REVIEW_REQUIRED' });
    }
    if (original && !readCameraLiveConfig({ fs, path, authDir, terrariumId })) throw new Error('Camera file changed.');
    if (saved) validateInactiveCamera({ fs, path, authDir, terrariumId });
    // Both staging and rollback can stop between link and unlink. Only the
    // exact pair in this private directory accounts for both links.
    if (original?.nlink === 2 || saved?.nlink === 2) {
      if (original?.nlink !== 2 || saved?.nlink !== 2 || original.dev !== saved.dev || original.ino !== saved.ino) {
        throw new Error('Unexpected camera link.');
      }
    }
    if (saved && (original || cleanupOnly)) {
      fs.unlinkSync(inactive);
      fs.fsyncSync(dir);
      saved = null;
      original = inspect(fs, active);
    }
    if (cleanupOnly) return null;
    if (!original && !saved) {
      // A prior unlink may have succeeded immediately before a failed sync.
      if (restoring) fs.fsyncSync(dir);
      return null;
    }
    if (original) {
      saved = original;
      fs.linkSync(active, inactive);
      try { fs.unlinkSync(active); }
      catch (error) { fs.unlinkSync(inactive); throw error; }
      detached = true;
      try { fs.fsyncSync(dir); }
      catch (error) {
        handedOff = true;
        try { finish('restore'); }
        catch { throw Object.assign(new Error('Camera recovery required.'), { code: 'CAMERA_RECOVERY_REQUIRED' }); }
        throw error;
      }
    }
    try { finish.identity = identity(fs, inactive); }
    catch {
      handedOff = true;
      finish('hold');
      throw Object.assign(new Error('Camera recovery required.'), { code: 'CAMERA_RECOVERY_REQUIRED' });
    }
    handedOff = true;
    return finish;
  } finally {
    if (!handedOff) fs.closeSync(dir);
  }
}

// Only a single, safely stored active file can retain an offline clearance.
function reviewableCameraIdentity({ fs, path, authDir, terrariumId }) {
  const name = path.basename(cameraCredentialFile(authDir, terrariumId, path));
  const dir = openDirectory(fs, authDir);
  if (dir === null) return null;
  try {
    const root = `/proc/self/fd/${dir}`;
    return !inspect(fs, `${root}/.${name}.disconnecting`) && inspect(fs, `${root}/${name}`)
      ? identity(fs, `${root}/${name}`) : null;
  } finally { fs.closeSync(dir); }
}

module.exports = { stageCameraRemoval, cameraFilesPresent, disposeRetiredCamera, reviewableCameraIdentity };
