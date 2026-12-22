'use strict';

const { cameraCredentialFile, readCameraLiveConfig } = require('./camera-credentials');

function inspect(fs, file, allowPair = false) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.nlink !== 1 && !(allowPair && stat.nlink === 2)) || (stat.mode & 0o777) !== 0o600) {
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
    return fs.openSync(`/proc/self/fd/${auth}/camera-credentials`, flags);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (auth !== undefined) fs.closeSync(auth);
  }
}

// One synchronous registry mutation owns this private directory handle. The
// inactive filename cannot be read by a camera or imported from a backup.
// Link before unlink so neither staging nor rollback can overwrite a file.
function stageCameraRemoval({ fs, path, authDir, terrariumId, cleanupOnly = false }) {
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
      if (found?.dev !== saved.dev || found.ino !== saved.ino) throw new Error('Camera file changed.');
      if (action === 'restore') fs.linkSync(inactive, active);
      fs.unlinkSync(inactive);
      fs.fsyncSync(dir);
    } finally { fs.closeSync(dir); }
  }

  try {
    if ((fs.fstatSync(dir).mode & 0o777) !== 0o700) throw new Error('Unsafe camera directory.');
    original = inspect(fs, active, true);
    saved = inspect(fs, inactive, true);
    // Both staging and rollback can stop between link and unlink. Only the
    // exact pair in this private directory accounts for both links.
    if (original?.nlink === 2 || saved?.nlink === 2) {
      if (original?.nlink !== 2 || saved?.nlink !== 2 || original.dev !== saved.dev || original.ino !== saved.ino) {
        throw new Error('Unexpected camera link.');
      }
    } else if (original && saved) {
      // An older client could save a fresh configuration after interruption.
      // Refuse an unrecognised replacement and never restore over either file.
      if (!readCameraLiveConfig({ fs, path, authDir, terrariumId })?.configured) throw new Error('Camera file changed.');
    }
    if (saved && (original || cleanupOnly)) {
      fs.unlinkSync(inactive);
      fs.fsyncSync(dir);
      saved = null;
      original = inspect(fs, active);
    }
    if (cleanupOnly) return null;
    if (!original && !saved) return null;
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
    handedOff = true;
    return finish;
  } finally {
    if (!handedOff) fs.closeSync(dir);
  }
}

module.exports = { stageCameraRemoval };
