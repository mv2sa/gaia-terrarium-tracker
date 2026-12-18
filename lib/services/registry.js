'use strict';

const crypto = require('crypto');
const { parseExactRegistryBytes } = require('../json-number-exactness');
const { writeFileAtomicDurable, fsyncDirectory } = require('../atomic-write');
const { withFileMutationLock, withFileMutationLockSync, processStartTicks } = require('../fs-mutation-lock');
const { createRegistryPublication, validateRestoreParticipant } = require('../registry-publication');

function fallbackTerrarium() {
  return { id: 'unconfigured', name: 'Active Enclosure', theme: 'tropical', has_sensors: false, has_camera: false };
}

function writeSensorLogAtomicHelper(fs, logFile, records) {
  const tmp = `${logFile}.tmp`;
  fs.writeFileSync(tmp, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.renameSync(tmp, logFile);
}

function slugifyTerrariumIdHelper(value, terrariumIdPattern) {
  if (typeof value !== 'string') return '';
  const slug = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return terrariumIdPattern.test(slug) ? slug : '';
}

function createRegistryService(deps) {
  const {
    fs, path, notesDir, publicDir, registryFile, terrariumIdPattern: injectedTerrariumIdPattern,
    reservedTerrariumIds = new Set(), referenceRole = 'reference',
    referenceZoneId = 'ambient', referenceZoneName = 'Room Reference',
    localAuthApiPaths = new Set(), terrariumScopeExemptApiPaths = [],
    writeFileAtomic, writeFileAtomicDurable: durableWrite = writeFileAtomicDurable,
    fsyncDirectory: durableDirectorySync = fsyncDirectory,
    withFileMutationLock: mutationLock = withFileMutationLock,
    withFileMutationLockSync: mutationLockSync = withFileMutationLockSync,
    logger = console
  } = deps;
  const terrariumIdPattern = injectedTerrariumIdPattern || /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
  const pendingRepairProjection = deps.pendingRepairProjection || (item => { const copy = { ...item }; delete copy.resident; delete copy.species; return copy; });
  let isRepairPending = deps.isRepairPending || (() => false);
  let restoreRegistryMutationFence = () => {};
  const invalidTerrariumId = Symbol('invalid-terrarium-id');
  const scopeExemptApiPaths = new Set(terrariumScopeExemptApiPaths);
  const publication = createRegistryPublication({ fs, path, registryFile, notesDir, terrariumIdPattern,
    durableWrite, directorySync: durableDirectorySync });

  const writeSensorLogAtomic = (logFile, records) => writeSensorLogAtomicHelper(fs, logFile, records);

  // `strict` is additive and opt-in. By default an unreadable or corrupt registry degrades to an
  // empty one, which is right for callers that should keep serving. A STATUS caller cannot use
  // that: an empty registry is indistinguishable from "no cameras configured", so a corrupt file
  // would render as a confident all-clear. An ABSENT registry is not a fault in either mode - a
  // fresh install genuinely has no enclosures yet.
  function registryInvalid(reason) {
    const invalid = new Error(`Registry file is structurally invalid: ${reason}.`);
    invalid.code = 'REGISTRY_INVALID';
    logger.error('Error reading registry:', invalid);
    return invalid;
  }

  function validateStrictRegistry(parsed) {
      // Valid JSON is not enough. `null`, an array, or `{ terrariums: "bad" }` all parse cleanly
      // and then silently yield zero enclosures, which a status surface cannot tell apart from
      // "nothing is configured" - a corrupt file would render as a confident all-clear.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.terrariums)) {
        throw registryInvalid('expected an object with a terrariums array');
      }
      // Validation must not stop at the array boundary. getRegistryTerrariums and
      // cameraOwnersFromRegistry both silently DROP malformed entries, so a registry holding
      // `[null]`, or one valid entry beside one corrupt entry, would otherwise surface as an empty
      // or partial fleet - configuration corruption presented as a quiet, healthy install. A
      // partial fleet is the more dangerous case, because the enclosures that vanish look exactly
      // like enclosures that were checked and found fine.
      if (parsed.terrariums.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.id !== 'string' || !terrariumIdPattern.test(item.id))) {
        throw registryInvalid('every terrarium entry must be an object with a valid id');
      }
      // Duplicate ids are corruption too, and they hide rather than announce themselves: consumers
      // key enclosures by id, so two entries sharing one id collapse into a single reported
      // enclosure. The second enclosure then looks checked-and-fine when it was never checked.
      const ids = parsed.terrariums.map(item => item.id);
      if (new Set(ids).size !== ids.length) {
        throw registryInvalid('terrarium ids must be unique');
      }
      // Camera fields are coerced downstream rather than rejected: `has_camera: "false"` is a
      // truthy string, so it reads as camera-capable, and a non-string camera_prefix degrades to
      // "no prefix", which can turn a multi-camera install into a legacy single-camera one and
      // attribute somebody else's frames as this enclosure's. Absent or null stays legal - that is
      // the legitimate legacy shape.
      if (parsed.terrariums.some(item =>
        (item.camera_prefix !== undefined && item.camera_prefix !== null && typeof item.camera_prefix !== 'string') ||
        (item.has_camera !== undefined && item.has_camera !== null && typeof item.has_camera !== 'boolean'))) {
        throw registryInvalid('camera_prefix must be a string and has_camera must be a boolean when present');
      }
    return parsed;
  }

  function loadRegistry({ strict = false, raw = false } = {}) {
    if (strict) {
      let journalExists = false;
      try { fs.statSync(publication.journalFile); journalExists = true; }
      catch (e) {
        if (e.code !== 'ENOENT') {
          throw Object.assign(new Error('Registry publication is pending.'), { code: 'REGISTRY_PUBLICATION_PENDING', retryable: true, cause: e });
        }
      }
      if (journalExists) {
        throw Object.assign(new Error('Registry publication is pending.'), { code: 'REGISTRY_PUBLICATION_PENDING', retryable: true });
      }
      // Deliberately NOT gated on existsSync: it answers false for EACCES and ENOTDIR as well as
      // genuine absence, so an unreadable registry would still degrade to an empty one and a status
      // surface would render "no cameras configured". Read directly and treat only a caught ENOENT
      // as absence.
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      } catch (e) {
        if (e && e.code === 'ENOENT') return { default_terrarium: null, terrariums: [] };
        logger.error('Error reading registry:', e);
        throw e;
      }
      validateStrictRegistry(parsed);
      return raw ? parsed : projectPendingAliases(parsed);
    }
    if (fs.existsSync(registryFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
        return raw ? parsed : projectPendingAliases(parsed);
      } catch (e) {
        logger.error('Error reading registry:', e);
      }
    }
    return { default_terrarium: null, terrariums: [] };
  }

  // Explicit recovery proof only: never replay or bypass a journal on ordinary reads.
  function readRestoreRegistrySnapshot() {
    const limit = 16 * 1024 * 1024;
    if (!fs.constants?.O_NOFOLLOW) throw new Error('No-follow registry reads are unavailable');
    let fd;
    try {
      fd = fs.openSync(registryFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK || 0));
    } catch (error) {
      if (error.code === 'ENOENT') return { registry: { default_terrarium: null, terrariums: [] }, sha256: null };
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > limit) throw new Error('Registry is not a bounded regular file');
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0, count;
      while (length < buffer.length && (count = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += count;
      if (length !== stat.size) throw new Error('Registry size changed during the read');
      const bytes = buffer.subarray(0, length);
      return { registry: validateStrictRegistry(parseExactRegistryBytes(bytes)), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    } finally { fs.closeSync(fd); }
  }

  function setRestoreRegistryMutationFence(assert) {
    validateSyncFunction(assert, 'restoreRegistryMutationFence');
    restoreRegistryMutationFence = assert;
  }

  function assertRestoreRegistryMutationClear() { assertSyncVoid(restoreRegistryMutationFence); }

  function projectPendingAliases(registry) {
    if (!registry || !Array.isArray(registry.terrariums)) return registry;
    return { ...registry, terrariums: registry.terrariums.map(item => {
      if (!item || !isRepairPending(item.id)) return item;
      return pendingRepairProjection(item);
    }) };
  }

  function setLifecycleRepairPending(probe) {
    isRepairPending = typeof probe === 'function' ? id => { try { return probe(id) === true; } catch (_) { return true; } } : (() => false);
  }

  function saveRegistry(registry, { expectedBytes } = {}) {
    return mutationLockSync(`${registryFile}.mutation-lock`, () => {
      assertRestoreRegistryMutationClear();
      assertNoPublication();
      let currentBytes = null;
      try { currentBytes = fs.readFileSync(registryFile, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (expectedBytes !== undefined && currentBytes !== expectedBytes) throw registryCasError();
      const validSnapshot = registry && typeof registry === 'object' && !Array.isArray(registry) && Array.isArray(registry.terrariums);
      if (validSnapshot && expectedBytes === undefined) throw registryCasError();
      fs.mkdirSync(notesDir, { recursive: true });
      if (validSnapshot) publication.publishSync(registry);
      else writeFileAtomic(registryFile, JSON.stringify(registry, null, 2));
    }, { fsImpl: fs });
  }

  function recoverPendingPublicationLocked() {
    return mutationLockSync(`${registryFile}.mutation-lock`, () => { assertRestoreRegistryMutationClear(); return publication.recoverPendingPublication(); }, { fsImpl: fs });
  }

  function recoverPendingPublicationAtStartup() {
    return mutationLockSync(`${registryFile}.mutation-lock`, () => { assertRestoreRegistryMutationClear(); return publication.recoverPendingPublication(); }, {
      fsImpl: fs,
      startupRecovery: true,
      isOwnerAlive: owner => {
        if (!Number.isSafeInteger(owner?.pid) || typeof owner.start_ticks !== 'string') return null;
        const currentStartTicks = processStartTicks(owner.pid, fs);
        return currentStartTicks === null ? null : currentStartTicks === owner.start_ticks;
      }
    });
  }

  function registryCasError() {
    return Object.assign(new Error('Registry changed while the mutation was in progress.'), {
      code: 'REGISTRY_CAS_MISMATCH', retryable: true
    });
  }

  function mutationResult(result) {
    const registry = result && result.registry ? result.registry : result;
    if (!registry || !Array.isArray(registry.terrariums)) throw new Error('Invalid registry mutation result');
    return { registry, publish: result && result.publish };
  }

  // The resident-less publisher uses this instead of saveRegistry: unlike the legacy API this
  // reloads while holding the shared lock and commits both the file and its directory entry.
  function validateSyncFunction(fn, name) {
    if (typeof fn !== 'function' || fn.constructor?.name === 'AsyncFunction') throw new TypeError(`${name} must be synchronous`);
  }

  function assertSyncVoid(fn) {
    const result = fn();
    if (result !== undefined) {
      if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
      throw new TypeError('assertBeforeCommit must return undefined synchronously');
    }
  }

  async function mutateRegistryDurably(mutator, { assertBeforeCommit } = {}) {
    if (assertBeforeCommit !== undefined) validateSyncFunction(assertBeforeCommit, 'assertBeforeCommit');
    const lockPath = `${registryFile}.mutation-lock`;
    return mutationLock(lockPath, async () => {
      assertRestoreRegistryMutationClear();
      if (assertBeforeCommit) assertSyncVoid(assertBeforeCommit);
      publication.recoverPendingPublication();
      const current = loadRegistry({ strict: true, raw: true });
      const next = await mutator(current);
      assertRestoreRegistryMutationClear();
      if (assertBeforeCommit) assertSyncVoid(assertBeforeCommit);
      const committed = mutationResult(next);
      fs.mkdirSync(notesDir, { recursive: true });
      await publication.publish(committed.registry, committed.publish);
      return committed.registry;
    }, { fsImpl: fs });
  }

  function restorePending() {
    return Object.assign(new Error('Registry restore publication requires authorized recovery.'), { code: 'REGISTRY_PUBLICATION_PENDING', retryable: true });
  }

  function assertNoPublication() {
    if (publication.readRegistryPublicationState() !== null) throw restorePending();
  }

  function assertSyncTrue(fn, args = []) {
    const result = fn(...args);
    if (result !== true) {
      if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
      throw restorePending();
    }
  }

  // Unknown identity, inaccessible proc, and permission errors are never evidence of death.
  function typedOwnerAlive(owner) {
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !/^\d+$/.test(owner.start_ticks || '')) return true;
    try {
      const stat = fs.readFileSync(`/proc/${owner.pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const fields = stat.slice(end + 2).trim().split(/\s+/);
      if (end < 0 || !/^\d+$/.test(fields[19] || '')) return true;
      return fields[19] === owner.start_ticks;
    } catch (error) {
      if (error.code !== 'ENOENT') return true;
      try { fs.readFileSync('/proc/self/stat', 'utf8'); } catch (_) { return true; }
      try { process.kill(owner.pid, 0); } catch (probeError) { return probeError.code !== 'ESRCH'; }
      return true;
    }
  }

  function typedLockOptions() {
    return { fsImpl: fs, startupRecovery: true, isOwnerAlive: typedOwnerAlive };
  }

  async function mutateRestoreRegistryDurably(mutator, { buildParticipant, verifyAuthority, assertBeforeCommit, sealReceipt, verifyRecoveryAdmission } = {}) {
    if (typeof mutator !== 'function') throw new TypeError('mutator must be a function');
    for (const [name, fn] of Object.entries({ buildParticipant, verifyAuthority, assertBeforeCommit, sealReceipt })) validateSyncFunction(fn, name);
    if (verifyRecoveryAdmission !== undefined) validateSyncFunction(verifyRecoveryAdmission, 'verifyRecoveryAdmission');
    assertNoPublication();
    assertSyncVoid(assertBeforeCommit);
    if (verifyRecoveryAdmission) assertSyncTrue(verifyRecoveryAdmission);
    return mutationLock(`${registryFile}.mutation-lock`, async () => {
      assertNoPublication();
      assertSyncVoid(assertBeforeCommit);
      if (verifyRecoveryAdmission) assertSyncTrue(verifyRecoveryAdmission);
      const { registry: current, sha256: preimageSha256 } = readRestoreRegistrySnapshot();
      const next = await mutator(current);
      assertSyncVoid(assertBeforeCommit);
      const committed = mutationResult(next);
      if (committed.publish !== undefined) throw new Error('Restore registry publication cannot publish manifests.');
      const targetSha256 = crypto.createHash('sha256').update(Buffer.from(JSON.stringify(committed.registry, null, 2), 'utf8')).digest('hex');
      const participant = buildParticipant({ preimageSha256, targetSha256 });
      if (participant && typeof participant.then === 'function') {
        Promise.resolve(participant).catch(() => {});
        throw new TypeError('buildParticipant must return synchronously');
      }
      publication.publishRestoreSync(committed.registry, { participant, verifyAuthority, assertBeforeCommit, sealReceipt });
      return committed.registry;
    }, verifyRecoveryAdmission ? typedLockOptions() : { fsImpl: fs, startupRecovery: true, isOwnerAlive: () => true });
  }

  function assertTypedRecovery(participant, options, expectJournal) {
    validateRestoreParticipant(participant);
    validateSyncFunction(options?.verifyAuthority, 'verifyAuthority');
    validateSyncFunction(options?.assertBeforeCommit, 'assertBeforeCommit');
    const state = publication.readRegistryPublicationState();
    if (expectJournal) {
      if (state?.kind !== 'restore' || Object.keys(participant).some(key => participant[key] !== state.participant[key])) throw restorePending();
    } else if (state !== null) throw restorePending();
    assertSyncTrue(options.verifyAuthority, [participant]);
    assertSyncVoid(options.assertBeforeCommit);
  }

  async function resumeRestoreRegistryPublication(participant, options) {
    assertTypedRecovery(participant, options, true);
    return mutationLock(`${registryFile}.mutation-lock`, () => {
      assertTypedRecovery(participant, options, true);
      return publication.resumeRestoreSync(participant, options);
    }, typedLockOptions());
  }

  async function verifyCompletedRestoreRegistryPublication(participant, options) {
    assertTypedRecovery(participant, options, false);
    return mutationLock(`${registryFile}.mutation-lock`, () => {
      assertTypedRecovery(participant, options, false);
      return publication.verifyCompletedRestoreSync(participant, options);
    }, typedLockOptions());
  }

  function mutateRegistryDurablySync(mutator) {
    return mutationLockSync(`${registryFile}.mutation-lock`, () => {
      assertRestoreRegistryMutationClear();
      publication.recoverPendingPublication();
      const current = loadRegistry({ strict: true, raw: true });
      const result = mutator(current);
      const committed = mutationResult(result);
      fs.mkdirSync(notesDir, { recursive: true });
      if (result.registry && Object.hasOwn(result, 'occupiedCreation')) {
        publication.publishCreationSync(committed.registry, result.occupiedCreation);
      } else publication.publishSync(committed.registry, committed.publish);
      return committed.registry;
    }, { fsImpl: fs });
  }

  function getRegistryTerrariums(registry = loadRegistry()) {
    return (Array.isArray(registry.terrariums) ? registry.terrariums : [])
      .filter(t => t && typeof t.id === 'string' && terrariumIdPattern.test(t.id));
  }

  function getRawRegistryTerrariums(registry = loadRegistry({ raw: true })) {
    return getRegistryTerrariums(registry);
  }

  function getTerrariumManifestPath(terrariumId) {
    return path.join(notesDir, terrariumId, 'terrarium.json');
  }

  function writeTerrariumManifest(terrarium) {
    if (!terrarium || !terrariumIdPattern.test(terrarium.id || '')) return;
    return mutationLockSync(`${registryFile}.mutation-lock`, () => {
      assertRestoreRegistryMutationClear();
      assertNoPublication();
      try {
        fs.mkdirSync(path.join(notesDir, terrarium.id), { recursive: true });
        writeFileAtomic(getTerrariumManifestPath(terrarium.id), JSON.stringify(terrarium, null, 2));
      } catch (e) {
        logger.error('Failed to write terrarium manifest:', e);
      }
    }, { fsImpl: fs });
  }

  function syncRegistryPrimaryResident(terrariumIdOrTPaths, primaryResident = {}) {
    if (terrariumIdOrTPaths && typeof terrariumIdOrTPaths === 'object' && terrariumIdOrTPaths.demo === true) {
      return;
    }
    const terrariumId = typeof terrariumIdOrTPaths === 'string'
      ? terrariumIdOrTPaths
      : terrariumIdOrTPaths?.terrariumId;
    let updatedTerrarium;
    mutateRegistryDurablySync(registry => {
    // A null primary is an explicit clearing operation, not an omitted update. This keeps
    // compatibility aliases from resurrecting an archived or absent resident.
    if (primaryResident === null) primaryResident = { name: '', species: '' };
    const items = registry.terrariums;
    const nextItems = items.map(item => {
      if (!item || item.id !== terrariumId) return item;
      const updated = { ...item };
      if (Object.prototype.hasOwnProperty.call(primaryResident, 'name')) {
        if (primaryResident.name) updated.resident = primaryResident.name;
        else delete updated.resident;
      }
      if (Object.prototype.hasOwnProperty.call(primaryResident, 'species')) {
        if (primaryResident.species) updated.species = primaryResident.species;
        else delete updated.species;
      }
      return updated;
    });
    updatedTerrarium = nextItems.find(item => item && item.id === terrariumId);
    return { registry: { ...registry, terrariums: nextItems }, publish: (_registry, add) => { if (updatedTerrarium) add(updatedTerrarium); } };
    });
  }

  const slugifyTerrariumId = value => slugifyTerrariumIdHelper(value, terrariumIdPattern);

  function isReferenceZone(terrariumOrId) {
    if (!terrariumOrId) return false;
    if (typeof terrariumOrId === 'string') {
      if (reservedTerrariumIds.has(terrariumOrId)) return true;
      const match = getRegistryTerrariums().find(t => t.id === terrariumOrId);
      return !!match && match.role === referenceRole;
    }
    return terrariumOrId.role === referenceRole || reservedTerrariumIds.has(terrariumOrId.id);
  }

  function referenceZoneDefinition() {
    return {
      id: referenceZoneId,
      name: referenceZoneName,
      role: referenceRole,
      theme: 'tropical',
      has_sensors: true,
      has_camera: false
    };
  }

  function ensureReferenceZone() {
    const zone = referenceZoneDefinition();
    let added = false;
    mutateRegistryDurablySync(registry => {
      const items = registry.terrariums;
      if (items.some(t => t && t.id === referenceZoneId)) return registry;
      added = true;
      return { registry: { ...registry, default_terrarium: registry.default_terrarium || null, terrariums: [...items, zone] }, publish: (_registry, add) => add(zone) };
    });
    return added;
  }

  function sensorMapTargetsReference(mapBody) {
    const probes = mapBody && Array.isArray(mapBody.probes)
      ? mapBody.probes
      : (Array.isArray(mapBody) ? mapBody : []);
    return probes.some(p => {
      const t = p && typeof p.terrarium === 'string' ? p.terrarium.trim().toLowerCase() : p && p.terrarium;
      return isReferenceZone(t);
    });
  }

  function terrariumDataExistsOnDisk(terrariumId) {
    const dir = path.join(notesDir, terrariumId);
    try {
      return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
    } catch (_) {
      return false;
    }
  }

  function readTerrariumManifest(terrariumId) {
    try {
      const manifestPath = getTerrariumManifestPath(terrariumId);
      if (fs.existsSync(manifestPath)) {
        const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (data && data.id === terrariumId && terrariumIdPattern.test(data.id)) {
          return data;
        }
      }
    } catch (_) {}
    return null;
  }

  function findPreservedTerrariumByName(name, registryItems) {
    const target = String(name || '').trim().toLowerCase();
    if (!target || !fs.existsSync(notesDir)) return null;
    const registeredIds = new Set((Array.isArray(registryItems) ? registryItems : []).map(t => t && t.id));
    let entries;
    try {
      entries = fs.readdirSync(notesDir, { withFileTypes: true });
    } catch (_) {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      if (!terrariumIdPattern.test(id) || registeredIds.has(id)) continue;
      const manifest = readTerrariumManifest(id);
      if (manifest && typeof manifest.name === 'string' && manifest.name.trim().toLowerCase() === target) {
        return manifest;
      }
    }
    return null;
  }

  function ensureTerrariumManifests() {
    mutateRegistryDurablySync(registry => ({ registry, publish: (_registry, add) => getRegistryTerrariums(registry).forEach(add) }));
  }

  function getAnimalTerrariums(registry = loadRegistry()) {
    return getRegistryTerrariums(registry).filter(t => !isReferenceZone(t));
  }

  function resolveTerrarium(terrariumId) {
    const registry = loadRegistry();
    const terrariums = getRegistryTerrariums(registry);
    const animalTerrariums = terrariums.filter(t => !isReferenceZone(t));
    const requested = typeof terrariumId === 'string' ? terrariumId : '';
    const defaultId = (typeof registry.default_terrarium === 'string' && terrariumIdPattern.test(registry.default_terrarium) && !isReferenceZone(registry.default_terrarium))
      ? registry.default_terrarium
      : (animalTerrariums[0]?.id || null);

    const match = terrariums.find(t => {
      if (t.id === requested) return true;
      return Array.isArray(t.aliases) && t.aliases.some(alias => alias === requested);
    });

    return match || terrariums.find(t => t.id === defaultId) || animalTerrariums[0] || terrariums[0] || fallbackTerrarium();
  }

  function explicitTerrariumId(req) {
    let requested = req.query?.terrarium;
    if (typeof requested === 'string' && !requested.trim() && req.body?.terrarium !== undefined) {
      requested = req.body.terrarium;
    } else if (requested === undefined) {
      requested = req.body?.terrarium;
    }
    if (requested === undefined || requested === null) return null;
    if (typeof requested !== 'string') return invalidTerrariumId;
    if (!requested.trim()) return null;
    return terrariumIdPattern.test(requested) ? requested : invalidTerrariumId;
  }

  function terrariumIdIsRegistered(requestedId, registry = loadRegistry()) {
    if (typeof requestedId !== 'string' || !requestedId) return false;
    return getRegistryTerrariums(registry).some(t => (
      t.id === requestedId || (Array.isArray(t.aliases) && t.aliases.includes(requestedId))
    ));
  }

  function isTerrariumScopedRequestPath(pathname) {
    if (typeof pathname !== 'string') return false;
    const normalizedPathname = pathname.toLowerCase();
    if (normalizedPathname === '/timelapse.mp4') return true;
    if (!normalizedPathname.startsWith('/api/')) return false;
    if (localAuthApiPaths.has(normalizedPathname)) return false;
    if (scopeExemptApiPaths.has(normalizedPathname)) return false;
    if (normalizedPathname.startsWith('/api/demo/')) return false;
    if (normalizedPathname.startsWith('/api/backup/')) return false;
    if (normalizedPathname === '/api/terrariums' || normalizedPathname.startsWith('/api/terrariums/')) return false;
    return true;
  }

  function sendTerrariumScopeError(res, status, payload) {
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'no-store');
    }
    res.status(status).json(payload);
    return true;
  }

  function rejectUnresolvedTerrariumScope(req, res) {
    const requestedId = explicitTerrariumId(req);
    if (requestedId === null || !isTerrariumScopedRequestPath(req.path)) return false;
    if (requestedId === invalidTerrariumId) {
      return sendTerrariumScopeError(res, 400, {
        code: 'TERRARIUM_INVALID',
        error: 'A valid terrarium identifier is required.',
        retryable: false
      });
    }
    if (!terrariumIdIsRegistered(requestedId)) {
      return sendTerrariumScopeError(res, 404, {
        code: 'TERRARIUM_NOT_FOUND',
        error: `Terrarium not found: ${requestedId}`,
        retryable: false
      });
    }
    return false;
  }

  function getTerrariumTimelapseOutputDir(terrariumId) {
    const safeId = terrariumIdPattern.test(String(terrariumId || '')) ? terrariumId : resolveTerrarium().id;
    return path.join(publicDir, 'timelapse', safeId);
  }

  function getTerrariumTimelapseVideoPath(terrariumId, filename = 'timelapse.mp4') {
    return path.join(getTerrariumTimelapseOutputDir(terrariumId), filename);
  }

  function getTerrariumTimelapseVideoUrl(terrariumId, filename = 'timelapse.mp4') {
    const safeId = terrariumIdPattern.test(String(terrariumId || '')) ? terrariumId : resolveTerrarium().id;
    return `/timelapse/${encodeURIComponent(safeId)}/${encodeURIComponent(filename)}`;
  }

  function getTerrariumPaths(terrariumId) {
    const terrarium = resolveTerrarium(terrariumId);
    const tId = terrarium.id;
    const tDir = path.join(notesDir, tId);
    return {
      terrariumId: tId,
      terrarium,
      notesDir: tDir,
      configFile: path.join(tDir, 'config.json'),
      baselineFile: path.join(tDir, 'enclosure_baseline.txt'),
      baselineJsonFile: path.join(tDir, 'enclosure_baseline.json'),
      observationsDir: path.join(tDir, 'observations'),
      photosDir: path.join(tDir, 'photos'),
      sensorsDir: path.join(tDir, 'sensors'),
      analyzerStateDir: path.join(notesDir, 'cache', 'vision'),
      timelapseOutputDir: getTerrariumTimelapseOutputDir(tId)
    };
  }

  function rejectUnresolvedTerrariumUpload(req, res) {
    const explicit = explicitTerrariumId(req);
    const terrarium = explicit === invalidTerrariumId ? null : explicit;
    req.tPaths = getTerrariumPaths(terrarium);
    if (!rejectUnresolvedTerrariumScope(req, res)) return false;
    try {
      if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    } catch (err) {
      logger.error('[upload] Failed to clean up staged upload for unresolved terrarium:', err);
    }
    return true;
  }

  function getSensorTerrariumParam(terrarium) {
    return terrarium.sensor_id || terrarium.id;
  }

  return {
    writeSensorLogAtomic, fallbackTerrarium, loadRegistry, saveRegistry,
    mutateRegistryDurably, mutateRegistryDurablySync, syncRegistryPrimaryResident,
    mutateRestoreRegistryDurably, resumeRestoreRegistryPublication, verifyCompletedRestoreRegistryPublication,
    readRestoreRegistrySnapshot, setRestoreRegistryMutationFence,
    readRegistryPublicationState: () => publication.readRegistryPublicationState(),
    readPendingRestorePublication: () => publication.readPendingRestorePublication(),
    getRegistryTerrariums, getRawRegistryTerrariums,
    recoverPendingPublication: recoverPendingPublicationLocked,
    recoverPendingPublicationAtStartup, setLifecycleRepairPending,
    slugifyTerrariumId, isReferenceZone, referenceZoneDefinition,
    ensureReferenceZone, sensorMapTargetsReference, terrariumDataExistsOnDisk,
    getTerrariumManifestPath, writeTerrariumManifest, readTerrariumManifest,
    findPreservedTerrariumByName, ensureTerrariumManifests, getAnimalTerrariums,
    resolveTerrarium, invalidTerrariumId, explicitTerrariumId,
    terrariumIdIsRegistered, isTerrariumScopedRequestPath,
    rejectUnresolvedTerrariumScope, rejectUnresolvedTerrariumUpload,
    getSensorTerrariumParam, getTerrariumTimelapseOutputDir,
    getTerrariumTimelapseVideoPath, getTerrariumTimelapseVideoUrl,
    getTerrariumPaths
  };
}

module.exports = { createRegistryService };
