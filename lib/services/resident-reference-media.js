'use strict';

const nativeFs = require('fs');
const path = require('path');
const { validateOccupancyAuthority } = require('../occupancy-authority');
const { RESIDENT_ID, RESIDENT_REFERENCE_SLOTS, TERRARIUM_ID } = require('../resident-profile-schema');
const { isAuthProtectedPath } = require('../auth-data-protection');
const { operationalDataPathReason } = require('../source-ownership');

const SLOTS = RESIDENT_REFERENCE_SLOTS;
const MEDIA_PREFIX = 'resident-reference:';
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;

function createResidentReferenceMediaService(deps) {
  const {
    fs = nativeFs,
    notesRoot,
    loadAuthority,
    tPathsFor,
    terrariumIdPattern = TERRARIUM_ID,
    residentIdPattern = RESIDENT_ID,
    authProtected = isAuthProtectedPath,
    operationalReason = operationalDataPathReason
  } = deps;
  if (typeof loadAuthority !== 'function' || typeof tPathsFor !== 'function') {
    throw new Error('RESIDENT_REFERENCE_MEDIA_DEPENDENCY_INVALID');
  }
  const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;

  function openDirectoryAt(parentDescriptor, name) {
    return fs.openSync(`/proc/self/fd/${parentDescriptor}/${name}`, directoryFlags);
  }

  function archivedResident(terrariumId, residentId) {
    if (typeof terrariumId !== 'string' || !terrariumIdPattern.test(terrariumId) ||
        typeof residentId !== 'string' || !residentIdPattern.test(residentId)) return null;
    const authority = loadAuthority(terrariumId);
    if (authority?.schema_version !== 2 || !validateOccupancyAuthority(authority).valid) return null;
    return authority.residents.find(item => item.id === residentId && item.active === false) ?? null;
  }

  function canonicalRelative(residentId, slot) {
    return `residents/${residentId}/${slot}.jpg`;
  }

  function residentSlotValue(resident, slot) {
    return slot === 'profile' ? resident.photo : resident.reference_photos?.[slot];
  }

  function inspectSlot({ resident, tPaths, residentId, slot }) {
    if (!SLOTS.includes(slot)) return null;
    if (!resident || residentSlotValue(resident, slot) !== canonicalRelative(residentId, slot)) return null;
    if (!tPaths || typeof tPaths.notesDir !== 'string') return null;
    const relative = canonicalRelative(residentId, slot);
    const root = path.resolve(tPaths.notesDir);
    let rootDescriptor;
    let residentsDescriptor;
    let residentDescriptor;
    let descriptor;
    try {
      rootDescriptor = fs.openSync(root, directoryFlags);
      residentsDescriptor = openDirectoryAt(rootDescriptor, 'residents');
      residentDescriptor = openDirectoryAt(residentsDescriptor, residentId);
      descriptor = fs.openSync(`/proc/self/fd/${residentDescriptor}/${slot}.jpg`, readFlags);
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.size < 3 || stat.size > MAX_MEDIA_BYTES) throw new Error('invalid media');
      const realRoot = fs.realpathSync(`/proc/self/fd/${rootDescriptor}`);
      const realSource = fs.realpathSync(`/proc/self/fd/${descriptor}`);
      const canonicalRealSource = path.join(realRoot, ...relative.split('/'));
      if (realSource !== canonicalRealSource) throw new Error('media outside canonical slot');
      const globalRoot = path.resolve(notesRoot || path.dirname(root));
      if (authProtected(globalRoot, realSource) || operationalReason(path.relative(globalRoot, realSource))) {
        throw new Error('excluded media');
      }
      const magic = Buffer.alloc(3);
      if (fs.readSync(descriptor, magic, 0, magic.length, 0) !== magic.length ||
          magic[0] !== 0xff || magic[1] !== 0xd8 || magic[2] !== 0xff) {
        throw new Error('invalid jpeg');
      }
      return {
        root,
        relativePath: relative,
        stat,
        descriptor
      };
    } catch (_) {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch (_) {}
      }
      return null;
    } finally {
      for (const directoryDescriptor of [residentDescriptor, residentsDescriptor, rootDescriptor]) {
        if (directoryDescriptor !== undefined) {
          try { fs.closeSync(directoryDescriptor); } catch (_) {}
        }
      }
    }
  }

  function resolveFrozen({ terrariumId, residentId, mediaId, resident, tPaths }) {
    const slot = typeof mediaId === 'string' && mediaId.startsWith(MEDIA_PREFIX)
      ? mediaId.slice(MEDIA_PREFIX.length)
      : '';
    const inspected = inspectSlot({ resident, tPaths, residentId, slot });
    if (!inspected) return null;
    let open = true;
    return {
      media_id: mediaId,
      slot,
      size: inspected.stat.size,
      descriptor: inspected.descriptor,
      close() {
        if (!open) return;
        open = false;
        try { fs.closeSync(inspected.descriptor); } catch (_) {}
      }
    };
  }

  function referenceFor({ terrariumId, residentId, slot }) {
    const resident = archivedResident(terrariumId, residentId);
    if (!resident) return null;
    const tPaths = tPathsFor(terrariumId);
    const inspected = inspectSlot({ resident, tPaths, residentId, slot });
    if (!inspected) return null;
    try { fs.closeSync(inspected.descriptor); } catch (_) {}
    return {
      root: inspected.root,
      relativePath: inspected.relativePath,
      identity: {
        dev: inspected.stat.dev,
        ino: inspected.stat.ino,
        size: inspected.stat.size,
        mtimeMs: inspected.stat.mtimeMs,
        ctimeMs: inspected.stat.ctimeMs
      }
    };
  }

  function catalogueFor({ terrariumId, residentId }) {
    const resident = archivedResident(terrariumId, residentId);
    if (!resident) return [];
    const tPaths = tPathsFor(terrariumId);
    const rows = [];
    for (const slot of SLOTS) {
      if (residentSlotValue(resident, slot) !== canonicalRelative(residentId, slot)) continue;
      const inspected = inspectSlot({ resident, tPaths, residentId, slot });
      if (!inspected) continue;
      try { fs.closeSync(inspected.descriptor); } catch (_) {}
      rows.push({
        media_id: `${MEDIA_PREFIX}${slot}`,
        slot,
        relativePath: inspected.relativePath,
        identity: {
          dev: inspected.stat.dev,
          ino: inspected.stat.ino,
          size: inspected.stat.size,
          mtimeMs: inspected.stat.mtimeMs,
          ctimeMs: inspected.stat.ctimeMs
        }
      });
    }
    return rows;
  }

  function resolve({ terrariumId, residentId, mediaId }) {
    return resolveFrozen({
      terrariumId,
      residentId,
      mediaId,
      resident: archivedResident(terrariumId, residentId),
      tPaths: tPathsFor(terrariumId)
    });
  }

  return { catalogueFor, referenceFor, resolve, resolveFrozen };
}

module.exports = { createResidentReferenceMediaService };
