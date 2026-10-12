'use strict';

const path = require('path');

const DIR_MODE = 0o700;
const DB_MODE = 0o600;
const DB_NAME = 'sensor-authority.db';

function authorityError(code, message, cause) {
  return Object.assign(new Error(message), { code, cause });
}

function isOutside(pathImpl, base, candidate) {
  const relative = pathImpl.relative(base, candidate);
  return relative === '..' || relative.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(relative);
}
function pathsOverlap(pathImpl, left, right) {
  return !isOutside(pathImpl, left, right) || !isOutside(pathImpl, right, left);
}
function resolveFrom(pathImpl, base, value) {
  return pathImpl.resolve(base, value);
}

function assertAuthorityDirSafe({ authorityDir, notesDir, dataRoots = [notesDir], fs, path: pathImpl = path }) {
  const target = pathImpl.resolve(authorityDir);
  for (const root of dataRoots) {
    const resolvedRoot = pathImpl.resolve(root);
    if (pathsOverlap(pathImpl, resolvedRoot, target)) throw authorityError('SENSOR_AUTHORITY_DIR_UNSAFE', 'Sensor authority directory must not overlap another data root.');
    try {
      const rootReal = fs.realpathSync(root);
      const authorityReal = fs.realpathSync(authorityDir);
      if (pathsOverlap(pathImpl, rootReal, authorityReal)) throw authorityError('SENSOR_AUTHORITY_DIR_UNSAFE', 'Sensor authority directory resolves into another data root.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

function resolveSensorAuthorityConfig({ env = {}, notesDir, fs, path: pathImpl = path } = {}) {
  if (!notesDir || typeof notesDir !== 'string') {
    throw authorityError('SENSOR_AUTHORITY_NOTES_DIR_REQUIRED', 'NOTES_DIR is required.');
  }
  if (env.SENSOR_AUTHORITY_ENABLED !== undefined && !['0', '1'].includes(env.SENSOR_AUTHORITY_ENABLED)) {
    throw authorityError('SENSOR_AUTHORITY_FLAG_INVALID', 'SENSOR_AUTHORITY_ENABLED must be 0 or 1.');
  }
  const enabled = env.SENSOR_AUTHORITY_ENABLED === '1';
  const runtimeSchema = env.SENSOR_AUTHORITY_RUNTIME_SCHEMA === undefined ? 'v7' : String(env.SENSOR_AUTHORITY_RUNTIME_SCHEMA).trim().toLowerCase();
  if (!['v7', 'v8', 'v9', 'v10'].includes(runtimeSchema)) throw authorityError('SENSOR_AUTHORITY_RUNTIME_SCHEMA_INVALID', 'SENSOR_AUTHORITY_RUNTIME_SCHEMA must be v7, v8, v9, or v10.');
  if (env.SENSOR_PURPOSE_EDIT_ENABLED !== undefined && !['0', '1'].includes(env.SENSOR_PURPOSE_EDIT_ENABLED)) {
    throw authorityError('SENSOR_PURPOSE_EDIT_FLAG_INVALID', 'SENSOR_PURPOSE_EDIT_ENABLED must be 0 or 1.');
  }
  const purposeEditEnabled = env.SENSOR_PURPOSE_EDIT_ENABLED === '1';
  const assignmentControlsEnabled = env.SENSOR_ASSIGNMENT_CONTROLS_ENABLED === '1';
  const assignmentPublishEnabled = env.SENSOR_ASSIGNMENT_PUBLISH_ENABLED === '1';
  const configured = typeof env.SENSOR_AUTHORITY_DIR === 'string' ? env.SENSOR_AUTHORITY_DIR.trim() : '';
  if (env.SENSOR_AUTHORITY_DIR !== undefined && !configured) {
    throw authorityError('SENSOR_AUTHORITY_DIR_INVALID', 'SENSOR_AUTHORITY_DIR must be a non-empty path.');
  }
  const authorityDir = pathImpl.resolve(configured || pathImpl.join(pathImpl.dirname(notesDir), 'sensor-authority'));
  // A dormant authority opens no storage, so it cannot collide with another data root or be
  // displaced by a bind mount. Validating layout while disabled would let an unused feature refuse
  // to start the whole app - for example when NOTES_HOST_DIR is absolute and the other host
  // defaults are relative, which is an ordinary deployment shape.
  if (!enabled) return Object.freeze({ enabled, authorityDir, dbPath: pathImpl.join(authorityDir, DB_NAME), runtimeSchema, assignmentControlsEnabled, assignmentPublishEnabled, purposeEditEnabled });
  const containerRoots = [notesDir, env.DEMO_NOTES_DIR, env.TIMELAPSE_DIR, env.PUBLIC_DIR && pathImpl.join(env.PUBLIC_DIR, 'timelapse')].filter(Boolean);
  assertAuthorityDirSafe({ authorityDir, notesDir, dataRoots: containerRoots, fs, path: pathImpl });
  const hostPaths = [env.SENSOR_AUTHORITY_HOST_DIR, env.NOTES_HOST_DIR, env.DEMO_NOTES_HOST_DIR, env.TIMELAPSE_HOST_DIR, env.PUBLIC_TIMELAPSE_HOST_DIR].filter(Boolean);
  const hostBase = env.SENSOR_AUTHORITY_HOST_BASE_DIR;
  const usableBase = typeof hostBase === 'string' && pathImpl.isAbsolute(hostBase) ? hostBase : '';
  // Relative host paths all resolve against the same Compose file directory, so comparing them to
  // each other stays valid without knowing it. Mixing absolute and relative spellings is the
  // ambiguous case: the two cannot be compared unless that directory is supplied, and guessing it
  // could let a colliding override through and displace the authority store.
  const mixedHostPaths = hostPaths.some(value => !pathImpl.isAbsolute(value)) && hostPaths.some(value => pathImpl.isAbsolute(value));
  if (mixedHostPaths && !usableBase) throw authorityError('SENSOR_AUTHORITY_DIR_UNSAFE', 'Mixed absolute and relative host data paths require SENSOR_AUTHORITY_HOST_BASE_DIR, the absolute Compose file directory.');
  const comparisonBase = usableBase || pathImpl.parse(pathImpl.resolve(authorityDir)).root;
  const hostRoots = hostPaths.slice(1).map(value => resolveFrom(pathImpl, comparisonBase, value));
  if (env.SENSOR_AUTHORITY_HOST_DIR && hostRoots.length) assertAuthorityDirSafe({ authorityDir: resolveFrom(pathImpl, comparisonBase, env.SENSOR_AUTHORITY_HOST_DIR), notesDir: hostRoots[0], dataRoots: hostRoots, fs, path: pathImpl });
  return Object.freeze({ enabled, authorityDir, dbPath: pathImpl.join(authorityDir, DB_NAME), runtimeSchema, assignmentControlsEnabled, assignmentPublishEnabled, purposeEditEnabled });
}

module.exports = {
  DIR_MODE,
  DB_MODE,
  authorityError,
  assertAuthorityDirSafe,
  resolveSensorAuthorityConfig
};
