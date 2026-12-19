'use strict';

const crypto = require('crypto');
const { prepareOccupiedFiles, pendingOccupiedRelease } = require('./registry-occupied-creation');

const participantKeys = ['jobId', 'archiveSha256', 'mode', 'lockToken', 'planSha256', 'repairSha256', 'preimageSha256', 'targetSha256'];
const hashPattern = /^[a-f0-9]{64}$/;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
function validateRestoreParticipant(value) {
  if (!exactKeys(value, participantKeys) ||
      typeof value.jobId !== 'string' || value.jobId.length !== 36 || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.jobId) ||
      !['additive', 'overwrite'].includes(value.mode) ||
      typeof value.lockToken !== 'string' || value.lockToken.length !== 48 || !/^[a-f0-9]{48}$/.test(value.lockToken) ||
      !['archiveSha256', 'planSha256', 'repairSha256', 'targetSha256'].every(key => typeof value[key] === 'string' && value[key].length === 64 && hashPattern.test(value[key])) ||
      !(value.preimageSha256 === null || typeof value.preimageSha256 === 'string' && value.preimageSha256.length === 64 && hashPattern.test(value.preimageSha256)) ||
      value.preimageSha256 === value.targetSha256) {
    throw Object.assign(new Error('Registry restore publication requires authorized recovery.'), { code: 'REGISTRY_PUBLICATION_PENDING', retryable: true });
  }
  return value;
}

function createRegistryPublication({ fs, path, registryFile, notesDir, terrariumIdPattern, durableWrite, directorySync }) {
  const journalFile = `${registryFile}.publication-journal`;
  const notesRoot = path.resolve(notesDir);
  const inside = target => {
    const root = notesRoot; const candidate = path.resolve(target);
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
  };
  const pending = (message, cause) => Object.assign(new Error(message), { code: 'REGISTRY_PUBLICATION_PENDING', retryable: true, cause });
  const restorePending = () => pending('Registry restore publication requires authorized recovery.');
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  // Recovery and restore inspect the same bounded, no-follow snapshot.
  function readRegistryBytes() {
    const limit = 16 * 1024 * 1024;
    if (!fs.constants?.O_NOFOLLOW) throw new Error('No-follow registry reads are unavailable');
    let fd;
    try {
      fd = fs.openSync(registryFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK || 0));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > limit) throw new Error('Registry is not a bounded regular file');
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0, count;
      while (length < buffer.length && (count = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += count;
      if (length !== stat.size) throw new Error('Registry size changed during the read');
      return buffer.subarray(0, length);
    } finally { fs.closeSync(fd); }
  }
  function registryBytesValid(bytes) {
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw restorePending();
    let registry;
    try { registry = JSON.parse(text); } catch (_) { throw restorePending(); }
    if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums) ||
        registry.terrariums.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
          typeof item.id !== 'string' || !terrariumIdPattern.test(item.id)) ||
        new Set(registry.terrariums.map(item => item.id)).size !== registry.terrariums.length) throw restorePending();
    return bytes;
  }
  function validateRestoreJournal(value) {
    if (!exactKeys(value, ['version', 'registry', 'restoreParticipant']) || value.version !== 2 ||
        typeof value.registry !== 'string') throw restorePending();
    const bytes = Buffer.from(value.registry, 'base64');
    if (bytes.toString('base64') !== value.registry) throw restorePending();
    registryBytesValid(bytes);
    const participant = validateRestoreParticipant(value.restoreParticipant);
    if (digest(bytes) !== participant.targetSha256) throw restorePending();
    return value;
  }
  function creationFiles(journal) {
    const { registry, creation, preimageSha256, sha256 } = journal;
    if (!exactKeys(journal, ['version', 'registry', 'creation', 'preimageSha256', 'sha256']) ||
        !exactKeys(creation, ['id', 'baseline', 'markdown']) || typeof registry !== 'string' ||
        !(preimageSha256 === null || (typeof preimageSha256 === 'string' && hashPattern.test(preimageSha256))) ||
        digest(JSON.stringify([registry, creation, preimageSha256])) !== sha256) throw pending('Invalid occupied creation journal.');
    const bytes = registryBytesValid(Buffer.from(registry, 'base64'));
    const files = prepareOccupiedFiles({ fs, path, notesDir, durableWrite, directorySync }, JSON.parse(bytes), creation);
    return { bytes, files };
  }
  function publishCreationSync(registry, creation) {
    assertNoJournal();
    const encoded = Buffer.from(JSON.stringify(registry, null, 2)).toString('base64');
    const preimageSha256 = currentHash();
    const journal = { version: 3, registry: encoded, creation, preimageSha256,
      sha256: digest(JSON.stringify([encoded, creation, preimageSha256])) };
    creationFiles(journal).files.assertFresh();
    try {
      durableWrite(fs, journalFile, JSON.stringify(journal));
      directorySync(fs, path.dirname(journalFile));
    } catch (error) {
      if (fs.existsSync(journalFile)) throw pending('Occupied creation is pending.', error);
      throw error;
    }
    applyJournal(journal);
  }
  function applyCreation(journal, isOwnerAlive) {
    const { bytes, files } = creationFiles(journal);
    const current = currentHash();
    const registryHash = digest(bytes);
    const published = current === registryHash;
    if (!published && current !== journal.preimageSha256) throw pending('Registry changed during creation.');
    files.apply({ published, isOwnerAlive, journalHash: journal.sha256, registryHash, publishRegistry() {
      if (currentHash() !== current) throw pending('Registry changed during creation.');
      if (!published) durableWrite(fs, registryFile, bytes);
      if (currentHash() !== registryHash) throw pending('Registry publication was not confirmed.');
      finishPublication();
      assertJournalFileAbsent();
    } });
  }
  function readJournal() {
    let value;
    try { value = JSON.parse(fs.readFileSync(journalFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw pending('Registry publication journal is corrupt.', error); }
    if (value?.version === 2) return validateRestoreJournal(value);
    if (value?.version === 3) {
      try { creationFiles(value); return value; }
      catch (error) { throw pending('Invalid occupied creation journal.', error); }
    }
    if (!value || value.version !== 1 || typeof value.registry !== 'string' || !Array.isArray(value.manifests) ||
      value.manifests.some(item => !item || typeof item.path !== 'string' || typeof item.bytes !== 'string' || !inside(item.path))) {
      throw pending('Registry publication journal is invalid.');
    }
    const seen = new Set();
    for (const item of value.manifests) {
      const relative = path.relative(notesRoot, path.resolve(item.path));
      const parts = relative.split(path.sep);
      if (parts.length !== 2 || parts[1] !== 'terrarium.json' || !terrariumIdPattern.test(parts[0]) || seen.has(item.path)) throw pending('Registry publication journal is invalid.');
      seen.add(item.path);
      try {
        const manifest = JSON.parse(Buffer.from(item.bytes, 'base64').toString('utf8'));
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.id !== parts[0]) throw new Error('manifest identity');
      } catch (error) { throw pending('Registry publication journal is invalid.', error); }
    }
    try {
      const registry = JSON.parse(Buffer.from(value.registry, 'base64').toString('utf8'));
      if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums) ||
        registry.terrariums.some(item => !item || typeof item !== 'object' || typeof item.id !== 'string' || !terrariumIdPattern.test(item.id)) ||
        new Set(registry.terrariums.map(item => item.id)).size !== registry.terrariums.length) throw new Error('registry');
    } catch (error) { throw pending('Registry publication journal is invalid.', error); }
    return value;
  }
  function finishPublication() {
    directorySync(fs, path.dirname(registryFile));
    fs.rmSync(journalFile, { force: true });
    directorySync(fs, path.dirname(journalFile));
  }
  function applyJournal(journal, isOwnerAlive) {
    try {
      if (journal.version === 3) return applyCreation(journal, isOwnerAlive);
      for (const item of [...journal.manifests].sort((a, b) => a.path.localeCompare(b.path))) {
        fs.mkdirSync(path.dirname(item.path), { recursive: true });
        durableWrite(fs, item.path, Buffer.from(item.bytes, 'base64'));
      }
      durableWrite(fs, registryFile, Buffer.from(journal.registry, 'base64'));
      finishPublication();
    } catch (error) { throw pending('Registry publication remains pending.', error); }
  }
  function pendingRelease(startup = false) {
    try { return pendingOccupiedRelease({ fs, path, notesDir, readRegistryBytes, directorySync }, startup); }
    catch (error) { throw pending('Cannot verify occupied publication.', error); }
  }
  function recoverPendingPublication({ isOwnerAlive } = {}) {
    const journal = readJournal();
    if (journal?.version === 2) throw restorePending();
    if (journal) applyJournal(journal, isOwnerAlive);
    const startup = typeof isOwnerAlive === 'function';
    if (journal && !startup) return true;
    const release = pendingRelease(startup);
    if (!release) return Boolean(journal);
    try {
      directorySync(fs, path.dirname(journalFile));
      assertJournalFileAbsent();
      release();
      return true;
    } catch (error) { throw pending('Occupied publication remains pending.', error); }
  }
  function collect(publish, registry) {
    const manifests = new Map();
    const add = terrarium => {
      if (!terrarium || typeof terrarium.id !== 'string' || !terrariumIdPattern.test(terrarium.id)) throw new Error('Invalid registry manifest target.');
      const target = path.join(notesDir, terrarium.id, 'terrarium.json');
      manifests.set(target, Buffer.from(JSON.stringify(terrarium, null, 2), 'utf8'));
    };
    if (typeof publish === 'function') publish(registry, add);
    return [...manifests].map(([target, bytes]) => ({ path: target, bytes: bytes.toString('base64') })).sort((a, b) => a.path.localeCompare(b.path));
  }
  function publishSync(registry, publish) {
    assertNoJournal();
    if (!registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums) ||
      registry.terrariums.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.id !== 'string' || !terrariumIdPattern.test(item.id)) ||
      new Set(registry.terrariums.map(item => item.id)).size !== registry.terrariums.length) {
      throw new Error('Invalid registry snapshot.');
    }
    const journal = { version: 1, registry: Buffer.from(JSON.stringify(registry, null, 2), 'utf8').toString('base64'), manifests: collect(publish, registry) };
    let journalDurable = false;
    try {
      durableWrite(fs, journalFile, JSON.stringify(journal)); directorySync(fs, path.dirname(journalFile));
      journalDurable = true; applyJournal(journal);
    } catch (error) {
      if (!journalDurable) throw error;
      throw error;
    }
  }
  function readRegistryPublicationState() {
    const journal = readJournal();
    if (!journal) return pendingRelease() ? { kind: 'generic' } : null;
    return journal.version === 2 ? { kind: 'restore', participant: { ...journal.restoreParticipant } } : { kind: 'generic' };
  }
  function readPendingRestorePublication() {
    const state = readRegistryPublicationState();
    return state?.kind === 'restore' ? state.participant : null;
  }
  function requireSyncResult(fn, args, expected) {
    if (typeof fn !== 'function') throw restorePending();
    const result = fn(...args);
    if (result !== expected) {
      if (result !== undefined) Promise.resolve(result).catch(() => {});
      throw restorePending();
    }
  }
  function currentHash() {
    try { return digest(fs.readFileSync(registryFile)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function matchParticipant(a, b) {
    return participantKeys.every(key => a[key] === b[key]);
  }
  function openTarget(participant, sync) {
    const fd = fs.openSync(registryFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (!fs.fstatSync(fd).isFile() || digest(fs.readFileSync(fd)) !== participant.targetSha256) throw restorePending();
      if (sync) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function reverifyTarget(participant) {
    openTarget(participant, true);
    directorySync(fs, path.dirname(registryFile));
    openTarget(participant, false);
  }
  function checkAuthority(participant, verifyAuthority, assertBeforeCommit) {
    requireSyncResult(verifyAuthority, [participant], true);
    requireSyncResult(assertBeforeCommit, [], undefined);
  }
  function finishRestore(participant, verifyAuthority, assertBeforeCommit, sealReceipt) {
    checkAuthority(participant, verifyAuthority, assertBeforeCommit);
    requireSyncResult(sealReceipt, [participant], undefined);
    checkAuthority(participant, verifyAuthority, assertBeforeCommit);
    fs.rmSync(journalFile); directorySync(fs, path.dirname(journalFile));
  }
  function assertJournalFileAbsent() {
    try { fs.lstatSync(journalFile); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    throw restorePending();
  }
  function assertNoJournal() {
    assertJournalFileAbsent();
    if (pendingRelease()) throw pending('Occupied publication remains pending.');
  }
  function verifyCompletedRestoreSync(participant, { verifyAuthority, assertBeforeCommit } = {}) {
    validateRestoreParticipant(participant);
    checkAuthority(participant, verifyAuthority, assertBeforeCommit);
    assertNoJournal();
    reverifyTarget(participant);
    checkAuthority(participant, verifyAuthority, assertBeforeCommit);
    assertNoJournal();
    openTarget(participant, false);
  }
  function validateCollaborators(verifyAuthority, assertBeforeCommit, sealReceipt) {
    if ([verifyAuthority, assertBeforeCommit, sealReceipt].some(fn => typeof fn !== 'function')) throw restorePending();
  }
  function publishRestoreSync(registry, { participant, verifyAuthority, assertBeforeCommit, sealReceipt } = {}) {
    validateRestoreParticipant(participant);
    validateCollaborators(verifyAuthority, assertBeforeCommit, sealReceipt);
    requireSyncResult(verifyAuthority, [participant], true);
    if (readRegistryPublicationState()) throw restorePending();
    const bytes = registryBytesValid(Buffer.from(JSON.stringify(registry, null, 2), 'utf8'));
    if (digest(bytes) !== participant.targetSha256 || currentHash() !== participant.preimageSha256) throw restorePending();
    requireSyncResult(assertBeforeCommit, [], undefined);
    const journal = { version: 2, registry: bytes.toString('base64'), restoreParticipant: { ...participant } };
    durableWrite(fs, journalFile, JSON.stringify(journal)); directorySync(fs, path.dirname(journalFile));
    if (currentHash() !== participant.preimageSha256) throw restorePending();
    requireSyncResult(assertBeforeCommit, [], undefined);
    durableWrite(fs, registryFile, bytes); directorySync(fs, path.dirname(registryFile));
    finishRestore(participant, verifyAuthority, assertBeforeCommit, sealReceipt);
  }
  function resumeRestoreSync(participant, { verifyAuthority, assertBeforeCommit, sealReceipt, allowRegistryWrite = false } = {}) {
    validateRestoreParticipant(participant);
    validateCollaborators(verifyAuthority, assertBeforeCommit, sealReceipt);
    requireSyncResult(verifyAuthority, [participant], true);
    const journal = readJournal();
    if (!journal || journal.version !== 2 || !matchParticipant(journal.restoreParticipant, participant)) throw restorePending();
    const current = currentHash();
    if (current === participant.targetSha256) {
      reverifyTarget(participant);
    } else if (current === participant.preimageSha256 && allowRegistryWrite === true) {
      requireSyncResult(assertBeforeCommit, [], undefined);
      durableWrite(fs, registryFile, Buffer.from(journal.registry, 'base64'));
      directorySync(fs, path.dirname(registryFile));
    } else throw restorePending();
    finishRestore(participant, verifyAuthority, assertBeforeCommit, sealReceipt);
  }
  return { journalFile, assertJournalFileAbsent, readRegistryBytes, recoverPendingPublication, readRegistryPublicationState, readPendingRestorePublication,
    verifyCompletedRestoreSync, publishSync, publishCreationSync, publishRestoreSync, resumeRestoreSync,
    publish: async (...args) => publishSync(...args) };
}

module.exports = { createRegistryPublication, validateRestoreParticipant };
