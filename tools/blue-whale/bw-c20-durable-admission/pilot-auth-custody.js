'use strict';

const path = require('path');
const crypto = require('crypto');
const { canonicalJson } = require('./db-projection');
const { parseStrict } = require('./core-artifacts');
const { currentProcessIdentity, isKnownDeadOwner } = require('./pilot-component-authority-process');
const { read, fail, validateAuthCustody, assertNativeAuthOperation } = require('./pilot-auth-validation');
const { verifyAuthAllocationWitness } = require('./pilot-auth-source-binding');
const AUTH_PENDING_KEY = 'auth-outbox-pending-v1', AUTH_CURRENT_KEY = 'auth-current-allocation-v1';
const AUTH_COMPLETIONS_KEY = 'auth-outbox-completions-v1', AUTH_FENCE_KEY = 'auth-ownership-fence-v1';

function computeRequestFingerprint(input) {
  return crypto.createHash('sha256').update(canonicalJson({ action: input.action,
    actorId: input.actorId || input.actorUserId, actorLabel: input.actorLabel,
    authorityRevision: input.authorityRevision, sessionId: input.sessionId,
    subjectLabel: input.subjectLabel, targetId: input.targetId || input.targetUserId })).digest('hex');
}
function assertDisjointAuthPaths(file, roots, stagingRoot) {
  const dir = path.dirname(path.resolve(file));
  for (const root of [...Object.values(roots), ...(stagingRoot ? [stagingRoot] : [])]) {
    const other = path.resolve(root);
    if (dir === other || dir.startsWith(other + path.sep) || other.startsWith(dir + path.sep)) {
      fail('SOURCE_TOPOLOGY_VIOLATION', 'Private auth and source/staging topology must be disjoint');
    }
  }
}
function put(db, key, value) {
  db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, canonicalJson(value));
}
function createAuthCustody(inst, enrollment, enrollmentSha256, { recovery = false } = {}) {
  validateAuthCustody(inst, enrollment, { allowPending: recovery });
  const original = read(inst.db, AUTH_PENDING_KEY);
  if (recovery && original && !isKnownDeadOwner(original.ownerProcess)) fail('REFUSED_AUTH_OWNER_ALIVE', 'Original auth owner is live or unverifiable');
  const owner = currentProcessIdentity();
  const fence = { token: crypto.randomUUID(), pid: owner.pid, owner_boot_id: owner.bootId,
    owner_start_ticks: owner.startTicks, authorityId: inst.authorityId, enrollmentSha256,
    authSourceDigest: enrollment.authSourceDigest, head: inst.db.prepare('SELECT head_sha256 FROM authority_head WHERE id=1').get()?.head_sha256 || null };
  inst.db.transaction(() => {
    const prior = read(inst.db, AUTH_FENCE_KEY);
    if (prior && !isKnownDeadOwner(prior)) fail('AUTH_OWNERSHIP_BUSY', 'Auth ownership is live or unverifiable');
    put(inst.db, AUTH_FENCE_KEY, fence);
  }).immediate();
  let closed = false;
  const check = () => {
    if (closed || canonicalJson(read(inst.db, AUTH_FENCE_KEY)) !== canonicalJson(fence)) fail('REFUSED_AUTH_FENCE', 'Exact auth ownership scope is required');
    const head = inst.db.prepare('SELECT head_sha256 FROM authority_head WHERE id=1').get()?.head_sha256 || null;
    if (head !== fence.head) fail('REFUSED_AUTH_FENCE', 'Auth ownership head changed');
  };
  return Object.freeze({
    check,
    fence,
    read: key => { check(); return read(inst.db, key); },
    put: (key, value) => { check(); put(inst.db, key, value); },
    transaction: work => { check(); return inst.db.transaction(work).immediate(); },
    validate: () => { check(); return validateAuthCustody(inst, enrollment, { allowPending: true }); },
    complete(result) {
      check();
      const { current, pending, state } = validateAuthCustody(inst, enrollment, { allowPending: true });
      if (!pending || result.status !== 200 || result.phase !== 'complete') fail('REFUSED_AUTH_PHASE', 'Native completion is required');
      assertNativeAuthOperation(pending, state, { requireComplete: true, requireOutbox: false });
      const receipt = read(inst.db, 'continuity-reserved-completions-v1')?.find(item => item.transactionId === pending.transactionId);
      if (!receipt?.recoveryPlan || canonicalJson(receipt.event) !== canonicalJson(pending.fiveFieldEvent)) fail('REFUSED_AUTH_PUBLICATION', 'Exact protected continuity completion is required');
      require('./pilot-reserved-completion').verifyReservedCompletion(inst, enrollment, receipt.recoveryPlan);
      const completion = { ...pending, phase: 'COMPLETE', current, result, publication: receipt.publication,
        continuityPlan: receipt.recoveryPlan };
      inst.db.transaction(() => {
        const all = read(inst.db, AUTH_COMPLETIONS_KEY);
        if (all.some(item => item.operationId === pending.operationId)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Duplicate protected completion');
        put(inst.db, AUTH_COMPLETIONS_KEY, [...all, completion]);
        inst.db.prepare('DELETE FROM authority_meta WHERE key=?').run(AUTH_PENDING_KEY);
      }).immediate();
      return completion;
    },
    release() {
      if (closed) return;
      if (canonicalJson(read(inst.db, AUTH_FENCE_KEY)) !== canonicalJson(fence)) fail('REFUSED_AUTH_FENCE', 'Auth cleanup token changed');
      inst.db.transaction(() => {
        if (read(inst.db, AUTH_FENCE_KEY)?.token === fence.token) inst.db.prepare('DELETE FROM authority_meta WHERE key=?').run(AUTH_FENCE_KEY);
      }).immediate();
      closed = true;
    }
  });
}

function scanCanariesInPayloads(value, canaries = []) {
  const filtered = canaries.filter(item => typeof item === 'string' && item.length >= 6);
  const seen = new Set();
  function visit(node, depth = 0) {
    if (depth > 20) throw new Error('Privacy scan exceeds bounded decoding depth');
    if (Buffer.isBuffer(node)) { visit(node.toString('latin1'), depth + 1); visit(node.toString('utf8'), depth + 1); return; }
    if (typeof node === 'string') {
      if (filtered.some(canary => node.includes(canary))) throw new Error('Privacy violation: Canary found in portable payload');
      if (seen.has(node)) return; seen.add(node);
      let parsed;
      try { parsed = JSON.parse(node); } catch (_) { /* not JSON */ }
      if (parsed && typeof parsed === 'object') visit(parsed, depth + 1);
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(node) && node.length >= 16 && node.length % 4 === 0) {
        const bytes = Buffer.from(node, 'base64');
        if (bytes.toString('base64') === node) visit(bytes, depth + 1);
      }
    } else if (Array.isArray(node)) node.forEach(item => visit(item, depth + 1));
    else if (node && typeof node === 'object') Object.values(node).forEach(item => visit(item, depth + 1));
  }
  visit(value);
}

module.exports = { AUTH_PENDING_KEY, AUTH_CURRENT_KEY, AUTH_COMPLETIONS_KEY, AUTH_FENCE_KEY,
  computeRequestFingerprint, assertDisjointAuthPaths, createAuthCustody, scanCanariesInPayloads,
  verifyAuthAllocationWitness };
