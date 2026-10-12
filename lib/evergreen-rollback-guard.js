'use strict';
const path = require('path');
const { validateOccupancyAuthority } = require('./occupancy-authority');

class EvergreenRollbackGuardError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'EvergreenRollbackGuardError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function createEvergreenRollbackGuard({ fs, loadRegistry, getTerrariumPaths, logger = console }) {
  function assertNoVersionedAuthority() {
    let registry;
    try { registry = loadRegistry({ strict: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return { checked: 0 };
      throw new EvergreenRollbackGuardError('EVERGREEN_ROLLBACK_REGISTRY_UNAVAILABLE', 'Cannot verify rollback safety from the strict registry.', error);
    }
    if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums)) {
      throw new EvergreenRollbackGuardError('EVERGREEN_ROLLBACK_REGISTRY_INVALID', 'The strict registry has an invalid terrariums shape.');
    }
    const seen = new Set();
    for (const item of registry.terrariums) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.id)) throw new EvergreenRollbackGuardError('EVERGREEN_ROLLBACK_REGISTRY_INVALID', 'The strict registry contains an invalid terrarium ID.');
      if (seen.has(item.id)) throw new EvergreenRollbackGuardError('EVERGREEN_ROLLBACK_REGISTRY_INVALID', `Duplicate terrarium ID: ${item.id}.`);
      seen.add(item.id);
      if (!['animal', 'reference'].includes(item.role || 'animal')) throw new EvergreenRollbackGuardError('EVERGREEN_ROLLBACK_REGISTRY_INVALID', `Invalid role: ${item.id}.`);
      if (item.camera !== undefined && (!item.camera || typeof item.camera !== 'object' || Array.isArray(item.camera))) throw new EvergreenRollbackGuardError('EVERGREEN_ROLLBACK_REGISTRY_INVALID', `Invalid camera configuration: ${item.id}.`);
    }
    if (!registry.terrariums.length) return { checked: 0 };
    let checked = 0;
    for (const item of registry.terrariums) {
      if (item.role === 'reference') continue;
      checked += 1;
      const file = getTerrariumPaths(item.id).baselineJsonFile;
      let value;
      try {
        const root = path.dirname(path.dirname(file));
        let cursor = root;
        for (const component of path.relative(root, file).split(path.sep)) {
          cursor = path.join(cursor, component);
          if (fs.lstatSync(cursor).isSymbolicLink()) throw new Error('baseline path contains a symlink component');
        }
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('baseline is not a regular file');
        const realRoot = fs.realpathSync(root);
        const realFile = fs.realpathSync(file);
        const relative = path.relative(realRoot, realFile);
        if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('baseline resolves outside terrarium root');
        value = JSON.parse(fs.readFileSync(file, 'utf8'));
      }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw new EvergreenRollbackGuardError(
          'EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE',
          `Cannot verify rollback safety for ${item.id}.`,
          error
        );
      }
      if ((value?.schema_version === 1 || value?.schema_version === 2) && !validateOccupancyAuthority(value).valid) {
        throw new EvergreenRollbackGuardError('EVERGREEN_ROLLBACK_AUTHORITY_UNAVAILABLE', `Cannot verify rollback safety for ${item.id}.`);
      }
      if (value?.schema_version === 1 || value?.schema_version === 2) {
        throw new EvergreenRollbackGuardError(
          'EVERGREEN_ROLLBACK_FORBIDDEN',
          `EVERGREEN_CUTOVER=0 is forbidden after versioned authority exists (${item.id}).`
        );
      }
    }
    return { checked };
  }
  return { assertNoVersionedAuthority };
}

module.exports = { createEvergreenRollbackGuard };
