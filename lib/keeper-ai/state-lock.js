'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { withAnchoredDirs, assertProcFdPath } = require('../resident-care-anchor');
const { withFileMutationLockSync } = require('../fs-mutation-lock');

const OFFLINE_GATE = '.keeper-ai-offline.lock';
const STATE_LOCK = '.keeper-ai-state.lock';
const capabilities = new WeakMap();
const fail = code => Object.assign(new Error(code), { code, status: 503 });

function createKeeperStateLock({ notesDir, fs = nodeFs, path = nodePath, crypto = nodeCrypto }) {
  function anchored(create, work) {
    return withAnchoredDirs(fs, path, notesDir, ['auth'], create, ctx => {
      if (!ctx) throw fail('STATE_PATH_UNSAFE');
      const stat = fs.fstatSync(ctx.dirFd);
      if (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw fail('STATE_PATH_UNSAFE');
      return work(ctx);
    }, 'KEEPER_AI');
  }
  function entry(ctx) {
    try { return fs.lstatSync(`/proc/self/fd/${ctx.dirFd}/${OFFLINE_GATE}`); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  function checkOwned(ctx, capability, work = () => undefined) {
    const record = capability && capabilities.get(capability);
    if (!record || !record.active || record.notesDir !== notesDir) throw fail('STATE_OFFLINE_LOCKED');
    const stat = entry(ctx);
    if (!stat || stat.dev !== record.dev || stat.ino !== record.ino || !stat.isDirectory() ||
        stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw fail('STATE_PATH_UNSAFE');
    let gateFd, ownerFd;
    try {
      gateFd = fs.openSync(`/proc/self/fd/${ctx.dirFd}/${OFFLINE_GATE}`,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const opened = fs.fstatSync(gateFd);
      if (opened.dev !== record.dev || opened.ino !== record.ino) throw fail('STATE_PATH_UNSAFE');
      assertProcFdPath(fs, gateFd, path.join(notesDir, 'auth', OFFLINE_GATE), 'KEEPER_AI');
      ownerFd = fs.openSync(`/proc/self/fd/${gateFd}/owner.json`,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const owner = fs.fstatSync(ownerFd);
      if (!owner.isFile() || owner.nlink !== 1 || owner.uid !== process.getuid() ||
          (owner.mode & 0o777) !== 0o600 || owner.size > 4096) throw fail('STATE_PATH_UNSAFE');
      let metadata;
      try { metadata = JSON.parse(fs.readFileSync(ownerFd, 'utf8')); } catch (_) { throw fail('STATE_PATH_UNSAFE'); }
      if (!metadata || metadata.version !== 1 || metadata.pid !== process.pid || metadata.token !== record.token ||
          Object.keys(metadata).some(key => !['version', 'pid', 'token'].includes(key))) throw fail('STATE_PATH_UNSAFE');
      ctx.recheck();
      return work(gateFd, record);
    } finally {
      if (ownerFd !== undefined) fs.closeSync(ownerFd);
      if (gateFd !== undefined) fs.closeSync(gateFd);
    }
  }
  function admission(ctx, capability) {
    if (capability !== undefined && capability !== null) return checkOwned(ctx, capability);
    if (entry(ctx)) throw fail('STATE_OFFLINE_LOCKED');
  }
  function withOnlineTransaction(work, { offlineCapability = null } = {}) {
    return anchored(true, ctx => {
      admission(ctx, offlineCapability);
      try {
        return withFileMutationLockSync(`/proc/self/fd/${ctx.dirFd}/${STATE_LOCK}`, () => {
          ctx.recheck();
          admission(ctx, offlineCapability);
          const result = work();
          if (result && typeof result.then === 'function') throw fail('STATE_PATH_UNSAFE');
          ctx.recheck();
          return result;
        }, { fsImpl: fs, startupRecovery: true, isOwnerAlive: () => true });
      } catch (error) {
        if (error.code === 'FILE_LOCK_BUSY') throw fail('STATE_MUTATION_CONFLICT');
        throw error;
      }
    });
  }
  function acquire() {
    return anchored(true, ctx => {
      const target = `/proc/self/fd/${ctx.dirFd}/${OFFLINE_GATE}`;
      try { fs.mkdirSync(target, { mode: 0o700 }); }
      catch (error) { if (error.code === 'EEXIST') throw fail('STATE_OFFLINE_LOCKED'); throw error; }
      // After mkdir, failures deliberately retain the gate for exclusive manual review.
      // Never infer ownership of a replacement entry and never recursively clean it.
      let gateFd, ownerFd;
      try {
        gateFd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(gateFd);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw fail('STATE_PATH_UNSAFE');
        const token = crypto.randomUUID();
        ownerFd = fs.openSync(`/proc/self/fd/${gateFd}/owner.json`,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        const data = Buffer.from(JSON.stringify({ version: 1, pid: process.pid, token }));
        let offset = 0;
        while (offset < data.length) {
          const written = fs.writeSync(ownerFd, data, offset, data.length - offset);
          if (!Number.isSafeInteger(written) || written <= 0) throw fail('STATE_WRITE_FAILED');
          offset += written;
        }
        fs.fsyncSync(ownerFd);
        fs.fsyncSync(gateFd);
        fs.fsyncSync(ctx.dirFd);
        ctx.recheck();
        assertProcFdPath(fs, gateFd, path.join(notesDir, 'auth', OFFLINE_GATE), 'KEEPER_AI');
        const capability = Object.freeze({});
        capabilities.set(capability, { notesDir, token, dev: stat.dev, ino: stat.ino, active: true });
        checkOwned(ctx, capability);
        return capability;
      } finally {
        if (ownerFd !== undefined) fs.closeSync(ownerFd);
        if (gateFd !== undefined) fs.closeSync(gateFd);
      }
    });
  }
  function release(capability) {
    return anchored(false, ctx => checkOwned(ctx, capability, (gateFd, record) => {
      const names = fs.readdirSync(`/proc/self/fd/${gateFd}`);
      if (names.length !== 1 || names[0] !== 'owner.json') throw fail('STATE_PATH_UNSAFE');
      fs.unlinkSync(`/proc/self/fd/${gateFd}/owner.json`);
      fs.fsyncSync(gateFd);
      ctx.recheck();
      assertProcFdPath(fs, gateFd, path.join(notesDir, 'auth', OFFLINE_GATE), 'KEEPER_AI');
      const current = entry(ctx);
      if (!current || current.dev !== record.dev || current.ino !== record.ino) throw fail('STATE_PATH_UNSAFE');
      fs.rmdirSync(`/proc/self/fd/${ctx.dirFd}/${OFFLINE_GATE}`);
      record.active = false;
      capabilities.delete(capability);
      fs.fsyncSync(ctx.dirFd);
      ctx.recheck();
    }));
  }
  function withOfflineGate(work) {
    const capability = acquire();
    let asynchronous = false;
    try {
      const result = work(capability);
      if (result && typeof result.then === 'function') {
        asynchronous = true;
        return Promise.resolve(result).finally(() => release(capability));
      }
      return result;
    } finally { if (!asynchronous) release(capability); }
  }
  function withOfflineAuthority(capability, work) {
    return anchored(false, ctx => {
      checkOwned(ctx, capability);
      const result = work(ctx);
      if (result && typeof result.then === 'function') throw fail('STATE_PATH_UNSAFE');
      checkOwned(ctx, capability);
      return result;
    });
  }
  return { withOnlineTransaction, withOfflineGate, withOfflineAuthority };
}

module.exports = { createKeeperStateLock };
