'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateRestoreParticipant } = require('../registry-publication');

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const bindingKeys = ['jobId', 'archiveSha256', 'mode', 'lockToken', 'planSha256'];
const fail = () => Object.assign(new Error('Registry restore proof is invalid or unavailable.'), { code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const validUuid = id => typeof id === 'string' && id.length === 36 && UUID.test(id);
const validHash = value => typeof value === 'string' && value.length === 64 && HASH.test(value);

function validateRegistryRestoreBinding(binding) {
  if (!exact(binding, bindingKeys) || !validUuid(binding.jobId) || !validHash(binding.archiveSha256) ||
      !['additive', 'overwrite'].includes(binding.mode) || typeof binding.lockToken !== 'string' ||
      binding.lockToken.length !== 48 || !/^[a-f0-9]{48}$/.test(binding.lockToken) ||
      !validHash(binding.planSha256)) throw fail();
  return binding;
}

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) throw fail();
  return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
const hash = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');

function registryPlanSha256(plan) {
  if (!plan || !Array.isArray(plan.repairIds) || !plan.expected || !plan.target || !plan.topLevel ||
      !plan.topLevel.default_terrarium || !plan.topLevel.target?.default_terrarium) throw fail();
  const ids = [...plan.repairIds].sort();
  if (new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !ID.test(id)) ||
      !exact(plan.expected, ids) || !exact(plan.target, ids)) throw fail();
  return hash({ repairIds: ids, expected: plan.expected, target: plan.target,
    topLevel: { default_terrarium: plan.topLevel.default_terrarium,
      target: { default_terrarium: plan.topLevel.target.default_terrarium } } });
}

function registryRepairIntentSha256(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      typeof record.publication_completed !== 'boolean') throw fail();
  const { publication_completed: _publicationCompleted, ...immutable } = record;
  return hash(immutable);
}

function registryRepairSetSha256(intents) {
  if (!Array.isArray(intents) || intents.some(item => !exact(item, ['terrariumId', 'intentSha256']) ||
      typeof item.terrariumId !== 'string' || !ID.test(item.terrariumId) || !validHash(item.intentSha256))) throw fail();
  const sorted = [...intents].sort((a, b) => a.terrariumId < b.terrariumId ? -1 : a.terrariumId > b.terrariumId ? 1 : 0);
  if (new Set(sorted.map(item => item.terrariumId)).size !== sorted.length) throw fail();
  return hash(sorted);
}

function createRegistryRestoreReceiptStore({ stagingDir, notesDir, fsImpl = fs }) {
  const outside = (a, b) => { const relative = path.relative(a, b); return relative !== '' && (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)); };
  function openRoot() {
    if (!path.isAbsolute(stagingDir) || path.resolve(stagingDir) !== stagingDir ||
        !path.isAbsolute(notesDir) || path.resolve(notesDir) !== notesDir || fsImpl.realpathSync(notesDir) !== notesDir ||
        !outside(stagingDir, notesDir) || !outside(notesDir, stagingDir)) throw fail();
    const stat = fsImpl.lstatSync(stagingDir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.mode & 0o7777) !== 0o700 || fsImpl.realpathSync(stagingDir) !== stagingDir) throw fail();
    const fd = fsImpl.openSync(stagingDir, fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY | fsImpl.constants.O_NOFOLLOW);
    try {
      const actual = fsImpl.fstatSync(fd);
      if (!actual.isDirectory() || actual.dev !== stat.dev || actual.ino !== stat.ino) throw fail();
      return fd;
    } catch (error) { fsImpl.closeSync(fd); throw error; }
  }
  function verifyRoot(fd) {
    const actual = fsImpl.fstatSync(fd), current = fsImpl.lstatSync(stagingDir);
    if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== process.getuid() ||
        (current.mode & 0o7777) !== 0o700 || fsImpl.realpathSync(stagingDir) !== stagingDir ||
        actual.dev !== current.dev || actual.ino !== current.ino) throw fail();
  }
  const receiptName = id => {
    if (!validUuid(id)) throw fail();
    return `restore-job-${id}.registry-receipt.json`;
  };
  const tempPrefix = id => `.registry-receipt-${id}-`;
  const at = (fd, name) => `/proc/self/fd/${fd}/${name}`;
  function receiptAlias(rootFd, jobId, stat) {
    const prefix = tempPrefix(jobId);
    let alias = null;
    const dir = fsImpl.opendirSync(`/proc/self/fd/${rootFd}`);
    try {
      let entry;
      while ((entry = dir.readSync()) !== null) {
        const name = entry.name;
        if (!name.startsWith(prefix) || !/^[a-f0-9]{48}\.tmp$/.test(name.slice(prefix.length))) continue;
        let candidate;
        try { candidate = fsImpl.lstatSync(at(rootFd, name)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (candidate.dev === stat.dev && candidate.ino === stat.ino && candidate.isFile() &&
            candidate.uid === process.getuid() && (candidate.mode & 0o7777) === 0o600 && candidate.nlink === 2) {
          if (alias) throw fail();
          alias = name;
        }
      }
    } finally { dir.closeSync(); }
    if (!alias) throw fail();
    return alias;
  }
  function readAt(rootFd, jobId) {
    const target = `/proc/self/fd/${rootFd}/${receiptName(jobId)}`;
    let fd;
    try { fd = fsImpl.openSync(target, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_NONBLOCK); }
    catch (error) { if (error.code === 'ENOENT') return null; throw fail(); }
    try {
      const stat = fsImpl.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || ![1, 2].includes(stat.nlink) ||
          (stat.mode & 0o7777) !== 0o600 || stat.size <= 0 || stat.size > 4096) throw fail();
      const alias = stat.nlink === 2 ? receiptAlias(rootFd, jobId, stat) : null;
      const buffer = Buffer.alloc(stat.size + 1);
      let size = 0, count;
      while (size < buffer.length && (count = fsImpl.readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += count;
      const bytes = buffer.subarray(0, size);
      if (bytes.length !== stat.size || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) throw fail();
      let value;
      try { value = JSON.parse(bytes.toString('utf8')); validateRestoreParticipant(value); } catch (_) { throw fail(); }
      if (value.jobId !== jobId) throw fail();
      const after = fsImpl.fstatSync(fd);
      const current = fsImpl.lstatSync(target);
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.nlink !== stat.nlink ||
          after.size !== stat.size || current.dev !== stat.dev || current.ino !== stat.ino ||
          current.nlink !== stat.nlink) throw fail();
      return { value, alias, dev: stat.dev, ino: stat.ino };
    } finally { fsImpl.closeSync(fd); }
  }
  function readReceipt(jobId) {
    receiptName(jobId);
    const fd = openRoot();
    try { const result = readAt(fd, jobId); verifyRoot(fd); return result && !result.alias ? result.value : null; } finally { fsImpl.closeSync(fd); }
  }
  function finishReceipt(rootFd, participant) {
    const existing = readAt(rootFd, participant.jobId);
    if (!existing || canonical(existing.value) !== canonical(participant)) throw fail();
    const target = at(rootFd, receiptName(participant.jobId));
    const fd = fsImpl.openSync(target, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_NONBLOCK);
    try {
      const stat = fsImpl.fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 ||
          stat.dev !== existing.dev || stat.ino !== existing.ino || stat.nlink !== (existing.alias ? 2 : 1)) throw fail();
      fsImpl.fsyncSync(fd);
      if (existing.alias) {
        const alias = at(rootFd, existing.alias);
        const aliasStat = fsImpl.lstatSync(alias);
        if (!aliasStat.isFile() || aliasStat.dev !== stat.dev || aliasStat.ino !== stat.ino || aliasStat.nlink !== 2) throw fail();
        verifyRoot(rootFd);
        fsImpl.unlinkSync(alias);
      }
      const sealed = readAt(rootFd, participant.jobId);
      if (!sealed || sealed.alias || sealed.dev !== stat.dev || sealed.ino !== stat.ino ||
          canonical(sealed.value) !== canonical(participant)) throw fail();
      verifyRoot(rootFd);
      fsImpl.fsyncSync(rootFd);
    } finally { fsImpl.closeSync(fd); }
  }
  function sealReceipt(participant) {
    validateRestoreParticipant(participant);
    const name = receiptName(participant.jobId);
    const rootFd = openRoot();
    let temporary;
    const target = `/proc/self/fd/${rootFd}/${name}`;
    let tempOwned = false, tempIdentity;
    try {
      temporary = at(rootFd, `${tempPrefix(participant.jobId)}${crypto.randomBytes(24).toString('hex')}.tmp`);
      const prior = readAt(rootFd, participant.jobId);
      if (prior) {
        finishReceipt(rootFd, participant);
        return;
      }
      const fd = fsImpl.openSync(temporary, fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW, 0o600);
      tempOwned = true;
      try {
        const stat = fsImpl.fstatSync(fd);
        tempIdentity = { dev: stat.dev, ino: stat.ino };
        fsImpl.fchmodSync(fd, 0o600);
        fsImpl.writeFileSync(fd, JSON.stringify(participant));
        fsImpl.fsyncSync(fd);
      } finally { fsImpl.closeSync(fd); }
      verifyRoot(rootFd);
      try { fsImpl.linkSync(temporary, target); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        finishReceipt(rootFd, participant);
        return;
      }
      tempOwned = false;
      finishReceipt(rootFd, participant);
    } finally {
      try {
        if (tempOwned && tempIdentity) {
          try {
            const stat = fsImpl.lstatSync(temporary);
            if (stat.isFile() && stat.dev === tempIdentity.dev && stat.ino === tempIdentity.ino) fsImpl.unlinkSync(temporary);
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      } finally { fsImpl.closeSync(rootFd); }
    }
  }
  return { readReceipt, sealReceipt };
}

module.exports = { validateRegistryRestoreBinding, registryPlanSha256, registryRepairIntentSha256,
  registryRepairSetSha256, createRegistryRestoreReceiptStore };
