'use strict';

const { withFileMutationLock } = require('./fs-mutation-lock');
const { fsyncDirectory } = require('./atomic-write');
const crypto = require('crypto');
const path = require('path');
const nodeFs = require('fs');
const { resolveResidentContextAt, validateOccupancyAuthority } = require('./occupancy-authority');
const REGENERATION_NOTICE = 'Baseline Markdown must be regenerated from authoritative JSON.\n';

function readVersionedAuthority(baselineJsonFile, readFile) {
  let value;
  try {
    const content = readFile(baselineJsonFile, 'utf8');
    value = JSON.parse(content);
  } catch (error) {
    return { authority: null, result: { outcome: 'unavailable', reason: 'authority_unavailable', error } };
  }
  const validation = validateOccupancyAuthority(value);
  if (!validation.valid) return { authority: null, result: { outcome: 'unavailable', reason: 'malformed_authority' } };
  return { authority: value };
}

function snapshotResidentContext({ baselineJsonFile, timestamp, fs: fsImpl = nodeFs, readFile = fsImpl.readFileSync, resolver = resolveResidentContextAt }) {
  const loaded = readVersionedAuthority(baselineJsonFile, readFile);
  if (loaded.result) return loaded.result;
  return resolver(loaded.authority, timestamp);
}

async function commitIfResidentContextEpoch({ baselineJsonFile, expectedEpoch, commit, fs: fsImpl = nodeFs, readFile = fsImpl.readFileSync, lock = withFileMutationLock }) {
  const lockDir = `${baselineJsonFile}.mutation-lock`;
  try {
    return await lock(lockDir, async () => {
      const loaded = readVersionedAuthority(baselineJsonFile, readFile);
      if (loaded.result) return { committed: false, reason: loaded.result.reason };
      if (typeof expectedEpoch !== 'string' || loaded.authority.context_epoch !== expectedEpoch) {
        return { committed: false, reason: 'epoch_mismatch' };
      }
      const value = await commit();
      return { committed: true, value };
    });
  } catch (error) {
    if (error && error.code === 'FILE_LOCK_BUSY') return { committed: false, reason: 'lock_busy' };
    if (error && error.code === 'BASELINE_EPOCH_CONFLICT') return { committed: false, reason: 'epoch_mismatch' };
    throw error;
  }
}

function synchronousOwnerLock(lockDir, fn, { fs, nowMs = Date.now, staleMs = 10 * 60 * 1000, token = crypto.randomBytes(24).toString('hex') }) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(lockDir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const ownerFile = path.join(lockDir, 'owner.json');
    let expired = false;
    try {
      const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
      expired = Number.isFinite(Date.parse(owner.leaseUntil)) && Date.parse(owner.leaseUntil) <= nowMs();
    } catch (_) {
      expired = nowMs() - fs.statSync(lockDir).mtimeMs > staleMs;
    }
    if (!expired) throw Object.assign(new Error('Baseline mutation lock is held.'), { code: 'FILE_LOCK_BUSY' });
    const tombstone = `${lockDir}.stale-${token}`;
    try { fs.renameSync(lockDir, tombstone); } catch (_) { throw Object.assign(new Error('Baseline mutation lock is held.'), { code: 'FILE_LOCK_BUSY' }); }
    let staleOwner;
    try { staleOwner = JSON.parse(fs.readFileSync(path.join(tombstone, 'owner.json'), 'utf8')); } catch (_) { staleOwner = null; }
    const staleLease = staleOwner ? Date.parse(staleOwner.leaseUntil) : NaN;
    const stillExpired = Number.isFinite(staleLease) ? staleLease <= nowMs() : nowMs() - fs.statSync(tombstone).mtimeMs > staleMs;
    if (!stillExpired) {
      try { fs.renameSync(tombstone, lockDir); } catch (_) {}
      throw Object.assign(new Error('Baseline mutation lock is held.'), { code: 'FILE_LOCK_BUSY' });
    }
    fs.rmSync(tombstone, { recursive: true });
    try { fs.mkdirSync(lockDir, { mode: 0o700 }); } catch (_) { throw Object.assign(new Error('Baseline mutation lock is held.'), { code: 'FILE_LOCK_BUSY' }); }
  }
  const ownerFile = path.join(lockDir, 'owner.json');
  try {
    fs.writeFileSync(ownerFile, JSON.stringify({ token, leaseUntil: new Date(nowMs() + staleMs).toISOString() }), { mode: 0o600 });
  } catch (error) {
    try { fs.rmSync(lockDir, { recursive: true }); } catch (_) {}
    throw error;
  }
  try {
    return fn(token);
  } finally {
    let owner;
    try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch (_) {}
    if (owner?.token === token) {
      const tombstone = `${lockDir}.releasing-${token}`;
      let detached = false;
      try { fs.renameSync(lockDir, tombstone); detached = true; } catch (_) {}
      if (detached) {
        let moved;
        try { moved = JSON.parse(fs.readFileSync(path.join(tombstone, 'owner.json'), 'utf8')); } catch (_) {}
        if (moved?.token === token) {
          try { fs.rmSync(tombstone, { recursive: true }); } catch (_) {}
        }
        else try { fs.renameSync(tombstone, lockDir); } catch (_) {}
      }
    }
  }
}

function createEpochCas({ readEpoch, write, lockDir, lock = withFileMutationLock }) {
  return {
    snapshot() { return readEpoch(); },
    async validateAndWrite(epoch, value) {
      return lock(lockDir, async () => {
        if (readEpoch() !== epoch) return { written: false, reason: 'epoch_mismatch' };
        await write(value);
        return { written: true };
      });
    }
  };
}

function createDurableAtomicWriter({ fs, processId = process.pid, nowMs = Date.now, randomBytes = crypto.randomBytes }) {
  return function writeDurably(file, content) {
    const temporary = `${file}.${processId}.${nowMs()}.${randomBytes(8).toString('hex')}.tmp`;
    let replacementVisible = false;
    try {
      const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
      const descriptor = fs.openSync(temporary, flags, 0o600);
      try {
        fs.writeFileSync(descriptor, content, 'utf8');
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      fs.renameSync(temporary, file);
      replacementVisible = true;
      fsyncDirectory(fs, path.dirname(file));
    } catch (error) {
      if (replacementVisible) error.replacementVisible = true;
      try { fs.unlinkSync(temporary); } catch (_) {}
      throw error;
    }
  };
}

function createAtomicBaselinePersistence({ fs, mkdirSync = fs.mkdirSync, lock, writeDurably = createDurableAtomicWriter({ fs }), syncDirectory = directory => fsyncDirectory(fs, directory) }) {
  return function persist({ jsonFile, markdownFile, baseline, jsonContent, markdown, legacyMarkdownOnly = false, beforeWrite, lockHeld = false, expectedJson }) {
    const lockDir = `${jsonFile}.mutation-lock`;
    mkdirSync(require('path').dirname(jsonFile), { recursive: true });
    const persist = () => {
      if (expectedJson !== undefined) {
        let current;
        const expectsBuffer = Buffer.isBuffer(expectedJson); const expectsSnapshot = expectedJson && typeof expectedJson === 'object' && !expectsBuffer;
        try { current = fs.readFileSync(jsonFile, (expectsBuffer || expectsSnapshot) ? undefined : 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; current = null; }
        const matches = expectsBuffer ? Buffer.isBuffer(current) && current.equals(expectedJson)
          : expectsSnapshot ? (expectedJson.exists ? Buffer.isBuffer(current) && crypto.createHash('sha256').update(current).digest('hex') === expectedJson.sha256 : current === null)
            : current === expectedJson;
        if (!matches) throw Object.assign(new Error('Baseline changed during mutation.'), { code: 'BASELINE_EPOCH_CONFLICT' });
      }
      if (legacyMarkdownOnly) {
        if (beforeWrite) beforeWrite({ jsonExists: fs.existsSync(jsonFile) });
        writeDurably(markdownFile, markdown);
        try { fs.unlinkSync(`${markdownFile}.regeneration-required`); syncDirectory(path.dirname(markdownFile)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        return baseline;
      }
      if (beforeWrite) beforeWrite({ jsonExists: fs.existsSync(jsonFile) });
      const regenerationMarker = `${markdownFile}.regeneration-required`;
      writeDurably(regenerationMarker, REGENERATION_NOTICE);
      if (jsonContent === null && markdown === undefined) return baseline;
      // JSON is authoritative. Markdown is deliberately written second and can always be
      // regenerated from JSON after a derived-write failure.
      try {
        if (jsonContent !== undefined && jsonContent !== null) writeDurably(jsonFile, jsonContent);
        else writeDurably(jsonFile, JSON.stringify(baseline, null, 2));
      } catch (error) {
        if (error.replacementVisible === true) error.authoritativeCommitted = true;
        throw error;
      }
      if (markdown === undefined) return baseline;
      try {
        writeDurably(markdownFile, markdown);
        try {
          fs.unlinkSync(regenerationMarker);
          syncDirectory(path.dirname(regenerationMarker));
        } catch (unlinkError) { if (unlinkError.code !== 'ENOENT') throw unlinkError; }
      } catch (error) {
        try { fs.unlinkSync(markdownFile); } catch (unlinkError) { if (unlinkError.code !== 'ENOENT') error.derivedCleanupFailed = true; }
        error.authoritativeCommitted = true;
        error.code = error.code || 'BASELINE_DERIVED_WRITE_FAILED';
        throw error;
      }
      return baseline;
    };
    if (lockHeld) return persist();
    return lock ? lock(lockDir, persist) : synchronousOwnerLock(lockDir, persist, { fs });
  };
}

module.exports = {
  REGENERATION_NOTICE,
  createEpochCas, createAtomicBaselinePersistence, createDurableAtomicWriter, synchronousOwnerLock,
  snapshotResidentContext, commitIfResidentContextEpoch
};
