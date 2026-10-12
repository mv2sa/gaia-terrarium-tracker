'use strict';

const path = require('path');

function outside(pathImpl, base, candidate) {
  const relative = pathImpl.relative(base, candidate);
  return relative === '..' || relative.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(relative);
}

function overlap(pathImpl, left, right) {
  return !outside(pathImpl, left, right) || !outside(pathImpl, right, left);
}

function profileConfigError(message) {
  return Object.assign(new Error(message), { code: 'RESIDENT_PROFILE_AUTHORITY_ROOT_UNSAFE' });
}

function assertDistinctRoots(authorityDir, roots, fs, pathImpl) {
  const authority = pathImpl.resolve(authorityDir);
  for (const root of roots.filter(Boolean)) {
    const resolved = pathImpl.resolve(root);
    if (overlap(pathImpl, authority, resolved)) throw profileConfigError('Resident profile authority must not overlap another data root.');
    try {
      if (overlap(pathImpl, fs.realpathSync(authorityDir), fs.realpathSync(root))) {
        throw profileConfigError('Resident profile authority resolves across another data root.');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function assertResidentProfileAuthorityLayout({ authorityDir, dataRoots, env = {}, fs, path: pathImpl = path }) {
  assertDistinctRoots(authorityDir, dataRoots, fs, pathImpl);
  const authorityHost = env.RESIDENT_PROFILE_AUTHORITY_HOST_DIR;
  const hostRoots = [env.NOTES_HOST_DIR, env.DEMO_NOTES_HOST_DIR, env.TIMELAPSE_HOST_DIR,
    env.SENSOR_AUTHORITY_HOST_DIR, env.PUBLIC_TIMELAPSE_HOST_DIR].filter(Boolean);
  if (!authorityHost || !hostRoots.length) return true;
  const all = [authorityHost, ...hostRoots];
  const mixed = all.some(value => pathImpl.isAbsolute(value)) && all.some(value => !pathImpl.isAbsolute(value));
  const base = typeof env.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR === 'string' &&
    pathImpl.isAbsolute(env.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR) ? env.RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR : null;
  if (mixed && !base) throw profileConfigError('Mixed host data paths require RESIDENT_PROFILE_AUTHORITY_HOST_BASE_DIR.');
  const comparisonBase = base || pathImpl.parse(pathImpl.resolve(authorityDir)).root;
  assertDistinctRoots(pathImpl.resolve(comparisonBase, authorityHost), hostRoots.map(root => pathImpl.resolve(comparisonBase, root)), fs, pathImpl);
  return true;
}

function effectiveResidentProfileIsolationRoots({ runtimeConstants, env = Object.freeze({}), uploadStagingDir, path: pathImpl = path }) {
  const notesDir = runtimeConstants.NOTES_DIR;
  const parent = pathImpl.dirname(notesDir);
  return [
    notesDir,
    runtimeConstants.DEMO_NOTES_DIR,
    runtimeConstants.TIMELAPSE_DIR,
    runtimeConstants.PUBLIC_DIR,
    uploadStagingDir,
    pathImpl.resolve((typeof env.SENSOR_AUTHORITY_DIR === 'string' && env.SENSOR_AUTHORITY_DIR.trim()) || pathImpl.join(parent, 'sensor-authority')),
    pathImpl.resolve((typeof env.BACKUP_EXPORT_STAGING_DIR === 'string' && env.BACKUP_EXPORT_STAGING_DIR.trim()) || pathImpl.join(parent, 'backup-export-staging')),
    pathImpl.resolve((typeof env.BACKUP_RESTORE_STAGING_DIR === 'string' && env.BACKUP_RESTORE_STAGING_DIR.trim()) || pathImpl.join(parent, 'backup-restore-staging'))
  ].filter(Boolean).map(value => pathImpl.resolve(value));
}

module.exports = { assertResidentProfileAuthorityLayout, effectiveResidentProfileIsolationRoots };
