'use strict';

const { spawn: defaultSpawn } = require('child_process');
const path = require('path');
const {
  holdWriterSourceLease,
  sourceLeaseSpawnOptions,
  LEASE_ENV
} = require('../source-lease');

function createLeaseAwareSpawn(baseSpawn, lease) {
  if (!lease) return baseSpawn;
  return function leaseAwareSpawn(command, args, options) {
    let opts = options;
    let actualArgs = args;
    if (!Array.isArray(actualArgs) && typeof actualArgs === 'object' && actualArgs !== null) {
      opts = actualArgs;
      actualArgs = [];
    }
    const leaseOptions = sourceLeaseSpawnOptions(lease, opts || {});
    return baseSpawn(command, actualArgs, leaseOptions);
  };
}

function resolveManagedSourceLease({
  notesDir,
  runtimeConstants,
  env = process.env,
  pathImpl = path,
  baseSpawn = defaultSpawn
} = {}) {
  const sessionPath = env?.[LEASE_ENV.sessionPath];
  const required = env?.[LEASE_ENV.required];
  const inheritedFd = env?.[LEASE_ENV.inheritedFd];
  const hasSessionMetadata = sessionPath !== undefined || required !== undefined || inheritedFd !== undefined;
  if (!hasSessionMetadata) {
    return Object.freeze({
      enabled: false,
      lease: null,
      spawn: baseSpawn,
      roots: null
    });
  }

  if (required !== '1' || typeof sessionPath !== 'string' || !sessionPath ||
      typeof inheritedFd !== 'string' || !/^\d+$/.test(inheritedFd)) {
    throw Object.assign(new Error('Temporary source-session environment is incomplete or invalid.'), {
      code: 'SOURCE_LEASE_SESSION_REQUIRED'
    });
  }

  if (!notesDir || !runtimeConstants?.RESIDENT_PROFILE_AUTHORITY_DIR || !runtimeConstants?.TIMELAPSE_DIR) {
    throw Object.assign(new Error('Configured source roots are incomplete for the required temporary source session.'), {
      code: 'SOURCE_LEASE_ROOTS_REQUIRED'
    });
  }
  const roots = Object.freeze({
    N: pathImpl.resolve(notesDir),
    R: pathImpl.resolve(runtimeConstants.RESIDENT_PROFILE_AUTHORITY_DIR),
    T: pathImpl.resolve(runtimeConstants.TIMELAPSE_DIR),
    A: pathImpl.resolve(env.SENSOR_AUTHORITY_DIR || pathImpl.join(pathImpl.dirname(notesDir), 'sensor-authority'))
  });
  const lease = holdWriterSourceLease({ sessionPath, roots, inheritedFd: Number(inheritedFd) });
  const wrappedSpawn = createLeaseAwareSpawn(baseSpawn, lease);

  return Object.freeze({
    enabled: true,
    lease,
    spawn: wrappedSpawn,
    roots
  });
}

module.exports = {
  resolveManagedSourceLease,
  createLeaseAwareSpawn
};
