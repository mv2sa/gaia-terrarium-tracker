'use strict';

const fs = require('fs');
const path = require('path');

const MAX_PHASES = 16;
const MAX_METADATA_BYTES = 4096;
const ID = /^[a-f0-9]{32}$/;
const PHASES = new Set(['guarded-work', 'registry-validated', 'awaiting-authorization',
  'claim-writing', 'claim-persisted', 'inputs-writing', 'inputs-persisted', 'successor-writing',
  'successor-persisted', 'handoff-writing', 'handoff-persisted', 'reservation-transfer-writing',
  'reservation-transferred', 'cleanup-started']);
const STATUS_KEYS = Object.freeze(['version', 'state', 'busy', 'phase', 'owner', 'ownerLiveness', 'uncertain', 'authority']);
const OWNER_STATUS_KEYS = Object.freeze(['pid', 'boot', 'start']);
const LINUX_BOOT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const OWNER_START = /^[0-9]{1,32}$/;
const fail = () => { throw new Error('Unsafe or unresolved source allocation guard.'); };

function inodeBinding(stat) { return { device: String(stat.dev), inode: String(stat.ino) }; }
function sameBinding(first, second) {
  return first?.device === second?.device && first?.inode === second?.inode;
}
function bindingSchema(value, keys) {
  keys(value, ['device', 'inode']);
  if (!/^(?:0|[1-9]\d*)$/.test(value.device) || !/^(?:0|[1-9]\d*)$/.test(value.inode)) fail();
}
function sameFileState(first, second) {
  return first.dev === second.dev && first.ino === second.ino && first.mode === second.mode &&
    first.uid === second.uid && first.nlink === second.nlink && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}
function privateMetadataStat(stat, uid) {
  return stat.isFile() && stat.uid === uid && (stat.mode & 0o7777) === 0o600 && stat.nlink === 1 &&
    stat.size <= MAX_METADATA_BYTES;
}

function ownDataRecord(value, expectedKeys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expectedKeys.length || keys.some(key => typeof key !== 'string' || !expectedKeys.includes(key))) return null;
  const record = Object.create(null);
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
    record[key] = descriptor.value;
  }
  return record;
}

function projectAllocationStatus(value) {
  try {
    const record = ownDataRecord(value, STATUS_KEYS);
    if (!record || record.version !== 1 || typeof record.state !== 'string'
      || typeof record.busy !== 'boolean' || typeof record.phase !== 'string'
      || typeof record.ownerLiveness !== 'string' || typeof record.uncertain !== 'boolean'
      || record.authority !== false) return null;
    if (record.state === 'idle') {
      if (record.busy || record.phase !== 'idle' || record.owner !== null
        || record.ownerLiveness !== 'absent' || record.uncertain) return null;
      return { version: 1, state: 'idle', busy: false, phase: 'idle', owner: null,
        ownerLiveness: 'absent', uncertain: false, authority: false };
    }
    if (record.state === 'unknown') {
      if (!record.busy || record.phase !== 'unknown' || record.owner !== null
        || record.ownerLiveness !== 'unknown' || !record.uncertain) return null;
      return { version: 1, state: 'unknown', busy: true, phase: 'unknown', owner: null,
        ownerLiveness: 'unknown', uncertain: true, authority: false };
    }
    if (record.state !== 'present' || !record.busy
      || !(record.phase === 'owner-published' || PHASES.has(record.phase))
      || !['alive', 'different-owner', 'unknown'].includes(record.ownerLiveness)) return null;
    const owner = ownDataRecord(record.owner, OWNER_STATUS_KEYS);
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
      || typeof owner.boot !== 'string' || !LINUX_BOOT_ID.test(owner.boot)
      || typeof owner.start !== 'string' || !OWNER_START.test(owner.start)) return null;
    const mustBeUncertain = record.ownerLiveness !== 'alive' || record.phase === 'owner-published'
      || record.phase === 'cleanup-started' || record.phase.endsWith('-writing');
    if (mustBeUncertain && !record.uncertain) return null;
    return { version: 1, state: 'present', busy: true, phase: record.phase,
      owner: { pid: owner.pid, boot: owner.boot, start: owner.start },
      ownerLiveness: record.ownerLiveness, uncertain: record.uncertain, authority: false };
  } catch (_) { return null; }
}

/** Durable, fail-closed owner protocol for the shared source-journal allocation directory. */
function createSourceAllocationGuard({ fsImpl: disk = fs, registryDir, uid = process.getuid(), directory,
  processIdentity, ownerSchema, keys, liveness, canonicalBytes, fsyncDirectory, onRemoved = () => {} } = {}) {
  if (!path.isAbsolute(registryDir) || [directory, processIdentity, ownerSchema, keys, liveness,
    canonicalBytes, fsyncDirectory].some(value => typeof value !== 'function')) fail();
  const allocation = path.join(registryDir, '.allocation');
  let active = null;

  function allocationDirectoryStat(file) {
    directory(file);
    const stat = disk.lstatSync(file);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700 ||
        disk.realpathSync(file) !== file) fail();
    return stat;
  }

  function readMetadata(file) {
    const parent = path.dirname(file);
    allocationDirectoryStat(parent);
    const before = disk.lstatSync(file);
    if (!privateMetadataStat(before, uid) || disk.realpathSync(file) !== file) fail();
    const fd = disk.openSync(file, disk.constants.O_RDONLY | disk.constants.O_NOFOLLOW);
    try {
      const opened = disk.fstatSync(fd);
      if (!privateMetadataStat(opened, uid) || !sameFileState(before, opened)) fail();
      const buffer = Buffer.alloc(MAX_METADATA_BYTES + 1);
      let length = 0, count;
      while ((count = disk.readSync(fd, buffer, length, buffer.length - length, null)) > 0) {
        length += count;
        if (length > MAX_METADATA_BYTES) fail();
      }
      const bytes = Buffer.from(buffer.subarray(0, length));
      const after = disk.fstatSync(fd);
      allocationDirectoryStat(parent);
      const pathAfter = disk.lstatSync(file);
      if (!privateMetadataStat(after, uid) || !privateMetadataStat(pathAfter, uid) ||
          after.size !== length || !sameFileState(opened, after) || !sameFileState(opened, pathAfter) ||
          disk.realpathSync(file) !== file) fail();
      const value = JSON.parse(bytes.toString('utf8'));
      if (!canonicalBytes(value).equals(bytes)) fail();
      const finalFd = disk.fstatSync(fd), finalPath = disk.lstatSync(file);
      if (!privateMetadataStat(finalFd, uid) || !privateMetadataStat(finalPath, uid) ||
          !sameFileState(after, finalFd) || !sameFileState(after, finalPath) || disk.realpathSync(file) !== file) fail();
      return { value, bytes, identity: inodeBinding(opened) };
    } finally { disk.closeSync(fd); }
  }

  function ownerSchemaFor(value) {
    keys(value, ['version', 'kind', 'owner', 'directory', 'file']);
    if (value.version !== 1 || value.kind !== 'source-journal-allocation-owner-v1') fail();
    ownerSchema(value.owner); bindingSchema(value.directory, keys); bindingSchema(value.file, keys);
  }

  function phaseSchema(value) {
    keys(value, ['version', 'kind', 'sequence', 'token', 'directory', 'ownerFile', 'file', 'phase']);
    if (value.version !== 1 || value.kind !== 'source-journal-allocation-phase-v1' ||
        !Number.isSafeInteger(value.sequence) || value.sequence < 1 || value.sequence > MAX_PHASES ||
        !ID.test(value.token) || !PHASES.has(value.phase)) fail();
    bindingSchema(value.directory, keys); bindingSchema(value.ownerFile, keys); bindingSchema(value.file, keys);
  }

  function unknownStatus() {
    return { version: 1, state: 'unknown', busy: true, phase: 'unknown', owner: null,
      ownerLiveness: 'unknown', uncertain: true, authority: false };
  }

  function status() {
    let stat;
    try { stat = disk.lstatSync(allocation); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, state: 'idle', busy: false, phase: 'idle', owner: null,
        ownerLiveness: 'absent', uncertain: false, authority: false };
      return unknownStatus();
    }
    try {
      if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700 ||
          disk.realpathSync(allocation) !== allocation) return unknownStatus();
      const directoryStat = allocationDirectoryStat(allocation), names = disk.readdirSync(allocation).sort();
      if (!names.includes('owner.json') || names.length > MAX_PHASES + 1) return unknownStatus();
      const phaseNames = names.filter(name => name !== 'owner.json');
      if (phaseNames.some(name => !/^phase-\d{2}\.json$/.test(name))) return unknownStatus();
      const ownerFile = readMetadata(path.join(allocation, 'owner.json'));
      ownerSchemaFor(ownerFile.value);
      if (!sameBinding(ownerFile.value.directory, inodeBinding(directoryStat)) ||
          !sameBinding(ownerFile.value.file, ownerFile.identity)) return unknownStatus();
      let phase = 'owner-published';
      for (let index = 0; index < phaseNames.length; index++) {
        const name = phaseNames[index], sequence = index + 1;
        if (name !== `phase-${String(sequence).padStart(2, '0')}.json`) return unknownStatus();
        const stored = readMetadata(path.join(allocation, name));
        phaseSchema(stored.value);
        if (stored.value.sequence !== sequence || stored.value.token !== ownerFile.value.owner.token ||
            !sameBinding(stored.value.directory, ownerFile.value.directory) ||
            !sameBinding(stored.value.ownerFile, ownerFile.value.file) ||
            !sameBinding(stored.value.file, stored.identity)) return unknownStatus();
        phase = stored.value.phase;
      }
      const ownerLiveness = liveness(ownerFile.value.owner);
      const uncertain = ownerLiveness !== 'alive' || phase === 'owner-published' || phase.endsWith('-writing') ||
        phase === 'cleanup-started';
      return { version: 1, state: 'present', busy: true, phase,
        owner: { pid: ownerFile.value.owner.pid, boot: ownerFile.value.owner.boot, start: ownerFile.value.owner.ticks },
        ownerLiveness, uncertain, authority: false };
    } catch (_) { return unknownStatus(); }
  }

  function writeMetadata(file, makeValue) {
    const parent = path.dirname(file), parentBefore = allocationDirectoryStat(parent);
    const flags = disk.constants.O_CREAT | disk.constants.O_EXCL | disk.constants.O_WRONLY | disk.constants.O_NOFOLLOW;
    const fd = disk.openSync(file, flags, 0o600);
    let bytes, value, opened;
    try {
      // This descriptor belongs to a just-created O_EXCL|O_NOFOLLOW file, so hardening it
      // cannot follow or repair a substituted pathname.
      disk.fchmodSync(fd, 0o600);
      opened = disk.fstatSync(fd);
      if (!privateMetadataStat(opened, uid) || opened.size !== 0) fail();
      value = makeValue(opened);
      bytes = canonicalBytes(value);
      if (bytes.length > MAX_METADATA_BYTES) fail();
      let offset = 0;
      while (offset < bytes.length) {
        const written = disk.writeSync(fd, bytes, offset, bytes.length - offset, null);
        if (!Number.isInteger(written) || written <= 0) fail();
        offset += written;
      }
      disk.fsyncSync(fd);
      const after = disk.fstatSync(fd);
      if (!privateMetadataStat(after, uid) || after.size !== bytes.length || after.dev !== opened.dev ||
          after.ino !== opened.ino) fail();
    } finally { disk.closeSync(fd); }
    const parentAfter = allocationDirectoryStat(parent);
    if (!sameBinding(inodeBinding(parentBefore), inodeBinding(parentAfter))) fail();
    fsyncDirectory(disk, parent);
    const stored = readMetadata(file);
    if (!stored.bytes.equals(bytes) || !sameBinding(stored.identity, inodeBinding(opened))) fail();
    return { value, bytes, identity: stored.identity };
  }

  function assertOwner(guard) {
    const directoryStat = allocationDirectoryStat(guard.directory);
    if (!sameBinding(inodeBinding(directoryStat), guard.ownerRecord.directory)) fail();
    const stored = readMetadata(path.join(guard.directory, 'owner.json'));
    ownerSchemaFor(stored.value);
    if (!sameBinding(stored.identity, guard.ownerRecord.file) || !stored.bytes.equals(guard.ownerBytes) ||
        !sameBinding(stored.value.directory, guard.ownerRecord.directory) ||
        !sameBinding(stored.value.file, guard.ownerRecord.file) || liveness(guard.ownerRecord.owner) !== 'alive') fail();
  }

  function assertPhaseFile(guard, phaseFile) {
    const stored = readMetadata(path.join(guard.directory, phaseFile.name));
    phaseSchema(stored.value);
    if (!sameBinding(stored.identity, phaseFile.identity) || !stored.bytes.equals(phaseFile.bytes) ||
        stored.value.sequence !== phaseFile.sequence || stored.value.token !== guard.ownerRecord.owner.token ||
        !sameBinding(stored.value.directory, guard.ownerRecord.directory) ||
        !sameBinding(stored.value.ownerFile, guard.ownerRecord.file) || !sameBinding(stored.value.file, phaseFile.identity) ||
        stored.value.phase !== phaseFile.phase) fail();
  }

  function expectedNames(phases) { return ['owner.json', ...phases.map(item => item.name)].sort(); }
  function assertGuard(guard) {
    if (!guard || guard.closed || active !== guard) fail();
    assertOwner(guard);
    if (JSON.stringify(disk.readdirSync(guard.directory).sort()) !== JSON.stringify(expectedNames(guard.phaseFiles))) fail();
    for (const phaseFile of guard.phaseFiles) assertPhaseFile(guard, phaseFile);
  }

  function createGuard() {
    directory(registryDir);
    disk.mkdirSync(allocation, { mode: 0o700 });
    fsyncDirectory(disk, registryDir);
    const directoryStat = allocationDirectoryStat(allocation);
    if (disk.readdirSync(allocation).length !== 0) fail();
    const owner = processIdentity(process.pid);
    const ownerFile = writeMetadata(path.join(allocation, 'owner.json'), opened => ({
      version: 1, kind: 'source-journal-allocation-owner-v1', owner,
      directory: inodeBinding(directoryStat), file: inodeBinding(opened)
    }));
    ownerSchemaFor(ownerFile.value);
    if (!sameBinding(ownerFile.value.directory, inodeBinding(directoryStat)) ||
        !sameBinding(ownerFile.value.file, ownerFile.identity)) fail();
    return { directory: allocation, ownerRecord: ownerFile.value, ownerBytes: ownerFile.bytes,
      phaseFiles: [], closed: false };
  }

  function setPhase(phase) {
    const guard = active;
    if (!guard || !PHASES.has(phase)) fail();
    if (guard.phaseFiles.at(-1)?.phase === phase) return;
    if (guard.phaseFiles.length >= MAX_PHASES) fail();
    assertGuard(guard);
    const sequence = guard.phaseFiles.length + 1, name = `phase-${String(sequence).padStart(2, '0')}.json`;
    const stored = writeMetadata(path.join(guard.directory, name), opened => ({
      version: 1, kind: 'source-journal-allocation-phase-v1', sequence,
      token: guard.ownerRecord.owner.token, directory: guard.ownerRecord.directory,
      ownerFile: guard.ownerRecord.file, file: inodeBinding(opened), phase
    }));
    phaseSchema(stored.value);
    const phaseFile = { sequence, name, phase, bytes: stored.bytes, identity: stored.identity };
    if (!sameBinding(stored.value.file, phaseFile.identity)) fail();
    guard.phaseFiles.push(phaseFile);
    assertGuard(guard);
  }

  function forgetIfAbsent(guard) {
    try { disk.lstatSync(guard.directory); }
    catch (error) { if (error.code === 'ENOENT') onRemoved(guard.directory); }
  }

  function cleanup(guard) {
    try {
      setPhase('cleanup-started');
      assertGuard(guard);
      let remaining = [...guard.phaseFiles];
      const finalPhase = remaining.pop();
      for (const phaseFile of [...remaining]) {
        assertOwner(guard);
        if (JSON.stringify(disk.readdirSync(guard.directory).sort()) !==
            JSON.stringify(expectedNames(remaining.concat(finalPhase)))) fail();
        assertPhaseFile(guard, phaseFile);
        disk.unlinkSync(path.join(guard.directory, phaseFile.name));
        fsyncDirectory(disk, guard.directory);
        remaining = remaining.filter(item => item !== phaseFile);
      }
      assertOwner(guard);
      if (JSON.stringify(disk.readdirSync(guard.directory).sort()) !== JSON.stringify(expectedNames([finalPhase]))) fail();
      assertPhaseFile(guard, finalPhase);
      disk.unlinkSync(path.join(guard.directory, 'owner.json'));
      fsyncDirectory(disk, guard.directory);
      allocationDirectoryStat(guard.directory);
      if (JSON.stringify(disk.readdirSync(guard.directory)) !== JSON.stringify([finalPhase.name])) fail();
      assertPhaseFile(guard, finalPhase);
      disk.unlinkSync(path.join(guard.directory, finalPhase.name));
      fsyncDirectory(disk, guard.directory);
      const currentDirectory = allocationDirectoryStat(guard.directory);
      if (!sameBinding(inodeBinding(currentDirectory), guard.ownerRecord.directory) || disk.readdirSync(guard.directory).length) fail();
      disk.rmdirSync(guard.directory);
      fsyncDirectory(disk, registryDir);
      guard.closed = true;
    } catch (error) {
      forgetIfAbsent(guard);
      throw Object.assign(new Error('Source allocation guard cleanup is uncertain.'), {
        code: 'SOURCE_ALLOCATION_CLEANUP_UNCERTAIN', cause: error
      });
    }
    onRemoved(guard.directory);
  }

  function run(action) {
    if (active) fail();
    const guard = createGuard();
    active = guard;
    let result, actionError;
    try { setPhase('guarded-work'); result = action(); }
    catch (error) { actionError = error; }
    try { cleanup(guard); }
    catch (error) { active = null; throw error; }
    active = null;
    if (actionError) throw actionError;
    return result;
  }

  async function runAsync(action) {
    if (active) fail();
    const guard = createGuard();
    active = guard;
    let result, actionError;
    try { setPhase('guarded-work'); result = await action(); }
    catch (error) { actionError = error; }
    try { cleanup(guard); }
    catch (error) { active = null; throw error; }
    active = null;
    if (actionError) throw actionError;
    return result;
  }

  return Object.freeze({ run, runAsync, setPhase, status });
}

module.exports = { createSourceAllocationGuard, projectAllocationStatus };
