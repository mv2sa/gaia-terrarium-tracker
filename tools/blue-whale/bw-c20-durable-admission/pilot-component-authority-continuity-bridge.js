'use strict';

const { parseStrict } = require('./core-artifacts');
const { canonicalJson } = require('./db-projection');
const { getActiveContinuityOperation } = require('./pilot-file-cohort');
const path = require('path');

function createContinuityAuthorityBridge({ assertAuthority, assertSession }) {
  const owners = new WeakMap();
  const sourcePaths = new Map();
  const installations = new Map();
  function bind(cohort, owner) {
    owners.set(cohort, owner);
    const binding = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort);
    sourcePaths.set(path.resolve(binding.journalRoot), owner);
    installations.set(path.resolve(binding.roots.N), owner);
  }
  function ownership(operation) {
    const active = getActiveContinuityOperation(operation);
    const owner = owners.get(active.cohort);
    if (!owner) {
      const binding = require('./pilot-file-cohort').getEnrolledPilotCohort(active.cohort);
      if (sourcePaths.has(path.resolve(binding.journalRoot)) || installations.has(path.resolve(binding.roots.N))) throw new Error('Unregistered continuity cohort cannot borrow protected installation custody');
      return null;
    }
    const inst = assertAuthority(owner.authority);
    require('./pilot-component-authority').validateSourceAllocations({ authority: owner.authority, enrollmentOrState: owner.enrollment });
    if (owner.session) assertSession(owner);
    else if (owner.authority.readHead() !== null || inst.db.prepare('SELECT 1 FROM authority_fences LIMIT 1').get()) {
      throw Object.assign(new Error('Genesis continuity custody was superseded by a sealed head or session'), { code: 'STALE_SESSION_FENCE' });
    }
    return { inst, owner, active };
  }
  function assertPreimage(operation) {
    const owned = ownership(operation);
    if (owned) require('./pilot-component-authority-continuity').validateContinuityCustody(owned.inst);
  }
  function advance(operation) {
    const owned = ownership(operation);
    if (!owned) return;
    const proof = require('./pilot-file-continuity').getNativeContinuityOperationProof(operation);
    const handlers = require('./pilot-component-authority-continuity');
    if (proof.phase === 'PREPARE') handlers.beginContinuityCustody(owned.inst, proof);
    else if (proof.phase === 'NATIVE_COMMITTED') handlers.completeContinuityCustody(owned.inst, proof);
    else if (proof.phase === 'CHECKPOINTED') handlers.finishContinuityCustody(owned.inst, proof);
    else throw new Error('Unknown native continuity authority phase');
  }
  function readNoop(operation, requestDigest) {
    const owned = ownership(operation);
    if (!owned) return null;
    const row = owned.inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(`continuity-noop:${owned.active.transactionId}`);
    if (!row) return null;
    const record = parseStrict(Buffer.from(row.value));
    if (record.requestDigest !== requestDigest) throw new Error('Protected continuity NOOP identity conflict');
    return record.result;
  }
  function validateNoopReceipts(cohort, records) {
    const owner = owners.get(cohort);
    if (!owner) throw new Error('Source NOOP receipts have no protected authority owner');
    const inst = assertAuthority(owner.authority);
    for (const record of records) {
      const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(`continuity-noop:${record.transactionId}`);
      const expected = row && parseStrict(Buffer.from(row.value));
      if (!expected || expected.requestDigest !== record.requestDigest || canonicalJson(expected.result) !== canonicalJson(record.result)) {
        throw new Error('Source NOOP receipt lacks matching protected completion evidence');
      }
    }
  }
  function recordNoop(operation) {
    const owned = ownership(operation);
    if (!owned) return;
    const proof = require('./pilot-file-continuity').getNativeContinuityOperationProof(operation);
    if (proof.phase !== 'NOOP') throw new Error('Native continuity NOOP was not proven');
    owned.inst.db.transaction(() => {
      owned.inst.db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?)')
        .run(`continuity-noop:${proof.transactionId}`, canonicalJson({ requestDigest: proof.requestDigest, result: proof.result }));
    }).immediate();
  }
  function assertOperationIdAvailable(cohort, transactionId) {
    const owner = owners.get(cohort);
    if (!owner) return;
    const inst = assertAuthority(owner.authority);
    if (inst.db.prepare('SELECT 1 FROM authority_meta WHERE key=?').get(`continuity-noop:${transactionId}`)) {
      throw new Error('Transaction identity is reserved by a continuity NOOP');
    }
  }
  return Object.freeze({
    bind,
    assertPreimage,
    advance,
    readNoop,
    recordNoop,
    assertOperationIdAvailable,
    validateNoopReceipts
  });
}

module.exports = { createContinuityAuthorityBridge };
