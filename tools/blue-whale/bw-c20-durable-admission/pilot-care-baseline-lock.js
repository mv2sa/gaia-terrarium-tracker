'use strict';

// Internal care-only retry around the native baseline lock. Tokens and owner
// identity are created here, never supplied by consumer arguments. Unknown
// owner/tombstone state refuses without cleanup; lease expiry alone cannot
// authorize reclamation of a live or unverifiable owner.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { privateDirectory, readPrivateJson } = require('./pilot-file-security');
const { currentProcessIdentity, isKnownDeadOwner } = require('./pilot-component-authority-process');

const BUSY = Symbol('CARE_BASELINE_BUSY');

function refusal(reason, target) {
  const error = new Error(`Care baseline lock refused: ${reason}`);
  error.code = 'CARE_BASELINE_LOCK_REFUSED';
  error.reason = reason;
  error.path = target;
  return error;
}

async function withCareBaselineLock(lockPath, operation, beforeAcquire = null) {
  const canonical = path.resolve(lockPath);
  if (canonical !== lockPath) throw refusal('BASELINE_PATH_NOT_CANONICAL', lockPath);
  const identity = currentProcessIdentity();
  const token = crypto.randomBytes(24).toString('hex');
  const ownerPayload = { pid: identity.pid, start_ticks: identity.startTicks, boot_id: identity.bootId };
  const deadline = Date.now() + 5000;
  let delayMs = 10;

  while (true) {
    if (beforeAcquire) beforeAcquire();
    let existing;
    try { existing = fs.lstatSync(canonical); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (existing) {
      privateDirectory(canonical);
      const owner = readPrivateJson(path.join(canonical, 'owner.json'));
      if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.token !== 'string' ||
          !owner.token || typeof owner.start_ticks !== 'string' || !/^\d+$/.test(owner.start_ticks) ||
          (owner.boot_id !== undefined && !/^[0-9a-f-]{36}$/.test(owner.boot_id))) {
        throw refusal('BASELINE_OWNER_UNVERIFIABLE', canonical);
      }
    }
    let siblings = [];
    try { siblings = fs.readdirSync(path.dirname(canonical)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (siblings.some(name => name.startsWith(`${path.basename(canonical)}.releasing-`))) {
      throw refusal('BASELINE_LOCK_TOMBSTONE_PRESENT', canonical);
    }

    try {
      if (beforeAcquire) beforeAcquire();
      return await withFileMutationLock(canonical, () => operation({ token, ownerPayload }), {
        fsImpl: fs,
        token,
        ownerPayload,
        isOwnerAlive: prior => !isKnownDeadOwner({
          pid: prior.pid,
          owner_start_ticks: prior.start_ticks,
          owner_boot_id: prior.boot_id
        }),
        busyError: () => {
          const error = new Error('Care baseline mutation lock is busy');
          error[BUSY] = true;
          return error;
        }
      });
    } catch (error) {
      if (!error[BUSY]) throw error;
      if (Date.now() >= deadline) throw refusal('BASELINE_LOCK_BUSY', canonical);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      delayMs = Math.min(50, delayMs * 2);
    }
  }
}

async function withCareContinuityBaselineLock(lockPath, operation, beforeAcquire = null) {
  const canonical = path.resolve(lockPath);
  if (canonical !== lockPath) throw refusal('BASELINE_PATH_NOT_CANONICAL', lockPath);
  if (typeof operation !== 'function') throw refusal('BASELINE_OPERATION_INVALID', canonical);
  if (beforeAcquire) beforeAcquire();
  const lock = require('./pilot-care-continuity-lock').createCareContinuityLock();
  return lock.withLock(canonical, async () => {
    if (beforeAcquire) beforeAcquire();
    privateDirectory(canonical);
    const owner = readPrivateJson(path.join(canonical, 'owner.json'));
    const identity = currentProcessIdentity();
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid !== identity.pid ||
        owner.start_ticks !== identity.startTicks || owner.boot_id !== identity.bootId ||
        typeof owner.token !== 'string' || !owner.token) {
      throw refusal('BASELINE_OWNER_IDENTITY_MISMATCH', canonical);
    }
    return operation({ token: owner.token, ownerPayload: {
      pid: owner.pid, start_ticks: owner.start_ticks, boot_id: owner.boot_id
    } });
  });
}

async function withCareBaselineAuthorityLock(lockPath, operation, beforeAcquire = null) {
  try { return await withCareBaselineLock(lockPath, operation, beforeAcquire); }
  catch (error) {
    if (error.code !== 'CARE_BASELINE_LOCK_REFUSED') throw error;
    throw Object.assign(new Error(`CARE_AUTHORITY: ${error.reason} (${error.path || lockPath})`), {
      code: 'CARE_AUTHORITY_REFUSED', reason: error.reason
    });
  }
}

module.exports = { withCareBaselineLock, withCareContinuityBaselineLock, withCareBaselineAuthorityLock };
