'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const { acquirePublisherLock } = require('./file-journal');
const { assertNoSymlinkAncestors } = require('./file-path-security');
const { assertDirectoryPermissions, assertRegularFileAndPermissions } = require('./file-admission');
const { validatePublicationWire, validateCurrentPointer, PublicationIntegrityError, canonicalJson } = require('./contracts');

const fail = (code, message) => { throw new PublicationIntegrityError(code, message); };

function createPublicationAuthority({ publicationRoot }) {
  if (!path.isAbsolute(publicationRoot || '')) throw new TypeError('Absolute private publicationRoot required');
  assertNoSymlinkAncestors(publicationRoot);
  fs.mkdirSync(publicationRoot, { recursive: true, mode: 0o700 });
  assertDirectoryPermissions(publicationRoot);
  const pubsDir = path.join(publicationRoot, 'publications');
  fs.mkdirSync(pubsDir, { mode: 0o700, recursive: true });
  assertDirectoryPermissions(pubsDir);
  const pointerFile = path.join(publicationRoot, 'CURRENT.json');
  let lock = null;
  let owner = null;
  let closed = false;

  function acquireLock(ownerToken) {
    if (closed) fail('AUTHORITY_CLOSED', 'Publication authority is closed');
    if (typeof ownerToken !== 'string' || !ownerToken) fail('OWNER_TOKEN_REQUIRED', 'Explicit publication owner token required');
    if (lock) {
      if (owner !== ownerToken) fail('PUBLICATION_LOCKED', 'Publication owner differs');
      return lock;
    }
    try { lock = acquirePublisherLock(publicationRoot, { fileName: '.publication.lock' }); }
    catch (error) { fail('PUBLICATION_LOCKED', `Publication lock is active or requires explicit resolution: ${error.message}`); }
    owner = ownerToken;
    return lock;
  }

  function readPublicationChain() {
    assertDirectoryPermissions(publicationRoot);
    assertDirectoryPermissions(pubsDir);
    const entries = fs.readdirSync(pubsDir);
    for (const name of entries) if (!/^[1-9]\d*\.json$/.test(name)) fail('UNKNOWN_PUBLICATION_RESIDUE', 'Unknown publication residue retained');
    entries.sort((a, b) => BigInt(a.slice(0, -5)) < BigInt(b.slice(0, -5)) ? -1 : 1);
    const chain = [];
    for (const [index, name] of entries.entries()) {
      const file = path.join(pubsDir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.nlink === 2 && stat.uid === process.getuid() && !(stat.mode & 0o077)) {
        acquireLock(owner || `record-recovery-${crypto.randomUUID()}`);
        const provisional = JSON.parse(fs.readFileSync(file, 'utf8'));
        validatePublicationWire(provisional);
        const candidate = path.join(publicationRoot, `.candidate-${provisional.ordinal}-${provisional.sha256}`);
        const candidateStat = fs.lstatSync(candidate);
        if (!candidateStat.isFile() || candidateStat.ino !== stat.ino || candidateStat.dev !== stat.dev ||
            candidateStat.uid !== process.getuid() || (candidateStat.mode & 0o077)) fail('UNKNOWN_RECORD_LINK', 'Unknown ordinal hardlink residue is retained');
        fs.unlinkSync(candidate);
        fsyncDirectory(fs, pubsDir); fsyncDirectory(fs, publicationRoot);
      }
      assertRegularFileAndPermissions(file);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      validatePublicationWire(record);
      if (name !== `${index + 1}.json` || record.ordinal !== String(index + 1)) fail('ORDINAL_DISCONTINUITY', 'Publication ordinal chain is incomplete');
      const previous = chain.at(-1);
      if (previous ? record.parent?.sha256 !== previous.sha256 || record.parent.publication_id !== previous.publication_id : record.parent !== null) {
        fail('PARENT_LINK_BROKEN', 'Publication parent identity or digest differs');
      }
      chain.push(record);
    }
    return chain;
  }

  function getLatestPublication() { return readPublicationChain().at(-1) || null; }
  function readCurrentPointer() {
    if (!fs.existsSync(pointerFile)) return null;
    assertRegularFileAndPermissions(pointerFile);
    const pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    validateCurrentPointer(pointer);
    return pointer;
  }

  function repairPointerIfStale() {
    acquireLock(owner || `repair-${crypto.randomUUID()}`);
    const chain = readPublicationChain();
    const pointer = readCurrentPointer();
    const latest = chain.at(-1);
    if (!latest) {
      if (pointer) fail('CHECKPOINT_AHEAD_OF_COMMIT', 'Pointer exists without a committed publication');
      return null;
    }
    if (pointer) {
      const selected = chain.find(record => record.ordinal === pointer.ordinal);
      if (!selected) fail('CHECKPOINT_AHEAD_OF_COMMIT', 'Pointer is ahead of committed publication chain');
      if (selected.publication_id !== pointer.publication_id || selected.sha256 !== pointer.publication_sha256) fail('POINTER_HASH_MISMATCH', 'Pointer conflicts with committed chain');
      if (pointer.ordinal === latest.ordinal) return pointer;
    }
    const updated = { version: 1, ordinal: latest.ordinal, publication_id: latest.publication_id, publication_sha256: latest.sha256 };
    writeFileAtomicDurable(fs, pointerFile, JSON.stringify(updated), { mode: 0o600 });
    return updated;
  }

  function publishCandidateRecord({ candidateRecord, expectedParent, ownerToken, fault = () => {} }) {
    acquireLock(ownerToken);
    validatePublicationWire(candidateRecord);
    const chain = readPublicationChain();
    const existing = chain.find(record => record.publication_id === candidateRecord.publication_id);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(candidateRecord)) fail('CONFLICTING_ORDINAL_REPLAY', 'Publication replay differs');
      repairPointerIfStale();
      return existing;
    }
    const latest = chain.at(-1) || null;
    if (canonicalJson(candidateRecord.parent) !== canonicalJson(latest && { publication_id: latest.publication_id, sha256: latest.sha256 }) ||
        canonicalJson(expectedParent && { publication_id: expectedParent.publication_id, sha256: expectedParent.sha256 }) !==
        canonicalJson(latest && { publication_id: latest.publication_id, sha256: latest.sha256 })) fail('PARENT_PUBLICATION_DRIFT', 'Expected parent is no longer authoritative');
    if (candidateRecord.ordinal !== String(chain.length + 1)) fail('ORDINAL_OUT_OF_SEQUENCE', 'Next publication ordinal differs');
    const file = path.join(pubsDir, `${candidateRecord.ordinal}.json`);
    // The immutable ordinal record is the ONLY commit authority. No append log.
    fault('before_record_write', candidateRecord);
    const temp = path.join(publicationRoot, `.candidate-${candidateRecord.ordinal}-${candidateRecord.sha256}`);
    if (fs.existsSync(temp)) {
      assertRegularFileAndPermissions(temp);
      if (canonicalJson(JSON.parse(fs.readFileSync(temp, 'utf8'))) !== canonicalJson(candidateRecord)) fail('UNKNOWN_CANDIDATE_RESIDUE', 'Candidate residue is conflicting and retained');
    } else fs.writeFileSync(temp, JSON.stringify(candidateRecord), { mode: 0o600, flag: 'wx' });
    const fd = fs.openSync(temp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fault('before_record_commit', candidateRecord);
    // Install without replacement even if a faulty caller races the lease. The
    // only acceptable second link is the exact known candidate inode on recovery.
    fs.linkSync(temp, file);
    fault('after_record_install', candidateRecord);
    fs.unlinkSync(temp);
    fsyncDirectory(fs, pubsDir);
    fsyncDirectory(fs, publicationRoot);
    fault('after_record_commit', candidateRecord);
    try {
      fault('before_pointer_write', candidateRecord);
      repairPointerIfStale();
      fault('after_pointer_write', candidateRecord);
    } catch (error) {
      const result = { ...candidateRecord };
      Object.defineProperty(result, 'cleanupError', { value: error });
      return result;
    }
    return candidateRecord;
  }

  function close() { if (lock) lock.release(); lock = null; closed = true; }
  return { publicationRoot, acquireLock, readPublicationChain, getLatestPublication, readCurrentPointer, repairPointerIfStale, publishCandidateRecord, close };
}

module.exports = { createPublicationAuthority };
