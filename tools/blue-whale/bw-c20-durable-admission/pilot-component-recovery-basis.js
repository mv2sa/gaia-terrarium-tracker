'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { parseStrict } = require('./core-artifacts');
const { canonicalJson } = require('./db-projection');
const { loadPublicKey, DOMAIN_HANDOFF, verifyFramedAttestation, computeAttestationSha256 } = require('./pilot-component-authority-crypto');
const { validateAuthenticatedRows, verifyCandidateChain } = require('./pilot-component-authority-proof');
const { validateSourceAllocationRecord, checkRegularPrivateFile, checkDirectoryIdentity } = require('./pilot-source-allocation');
const { assertStrictAncestors } = require('./pilot-file-security');
const { validateAuthoritySchema } = require('./pilot-component-authority-schema');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function meta(db, key) {
  const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
  return row ? parseStrict(Buffer.from(row.value)) : null;
}

// This reader never issues an authority capability or enables a source writer.
function readRecoveryBasis({ authorityRoot, trustedPin, expectedTerrariumId, transactionId, expectedHeadSha256 }) {
  const resolved = path.resolve(authorityRoot);
  if (trustedPin?.format !== 'bw-c20-authority-pin-v1' || trustedPin.authorityRoot !== resolved) throw new Error('Independent recovery pin/root mismatch');
  assertStrictAncestors(resolved);
  checkDirectoryIdentity(resolved);
  const publicKey = loadPublicKey(trustedPin.publicKeyPem);
  if (hash(trustedPin.publicKeyPem) !== trustedPin.publicKeySha256 ||
      hash(publicKey.export({ type: 'spki', format: 'der' })) !== trustedPin.keyId) throw new Error('Independent recovery public key mismatch');
  const dbPath = path.join(resolved, 'authority.db');
  checkRegularPrivateFile(dbPath, 1);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    validateAuthoritySchema(db);
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('Recovery authority integrity failure');
    const identities = Object.fromEntries(db.prepare("SELECT key,value FROM authority_meta WHERE key IN ('authority_id','key_id','public_key_sha256','public_key_pem')").all().map(row => [row.key, row.value]));
    if (identities.authority_id !== trustedPin.authorityId || identities.key_id !== trustedPin.keyId ||
        identities.public_key_sha256 !== trustedPin.publicKeySha256 || identities.public_key_pem !== trustedPin.publicKeyPem) throw new Error('Recovery authority pin mismatch');
    const enrollRow = db.prepare('SELECT * FROM authority_enrollments WHERE terrarium_id=?').get(expectedTerrariumId);
    if (!enrollRow) throw new Error('Terrarium ID mismatch in recovery enrollment');
    if (!/^[0-9a-f]{64}$/.test(expectedHeadSha256)) throw new Error('Head mismatch: valid expected C1 hash required');
    const headRow = db.prepare('SELECT * FROM authority_head WHERE id=1').get();
    if (!headRow || headRow.terrarium_id !== expectedTerrariumId) throw new Error('Head mismatch: recovery needs a sealed predecessor');
    const allocationRecord = parseStrict(Buffer.from(enrollRow.allocation_record_json));
    const inst = { db, publicKey, authorityRoot: resolved, authorityId: trustedPin.authorityId, keyId: trustedPin.keyId };
    const { enrollment, head } = validateAuthenticatedRows({ inst, headRow, enrollRow, allocationRecord });
    require('./pilot-component-authority-contract').assertSourceContractBindings(enrollment);
    if (![5, 6].includes(enrollment.contractVersion) || !enrollment.enabledCohorts.includes('continuity_reserved_publish')) throw new Error('Recovery not enabled: contract version 5 or 6 is required');
    validateSourceAllocationRecord({ allocationRecord });
    const chain = verifyCandidateChain({ inst, headRow });
    const c1 = chain[0];
    const c1Row = db.prepare('SELECT * FROM authority_cuts WHERE cut_sha256=?').get(c1.sha256);
    const envelope = parseStrict(Buffer.from(c1Row.signed_handoff_json));
    if (!verifyFramedAttestation({ publicKey, domain: DOMAIN_HANDOFF, payload: envelope.payload, signatureHex: envelope.signature }) ||
        computeAttestationSha256(DOMAIN_HANDOFF, envelope.payload) !== expectedHeadSha256 || c1.ordinal !== '1') throw new Error('Head mismatch: authenticated predecessor differs');
    const pending = meta(db, 'continuity-reserved-pending-v1');
    const ticket = meta(db, 'continuity-reserved-ticket-v1');
    const completions = meta(db, 'continuity-reserved-completions-v1');
    if (!Array.isArray(completions)) throw new Error('Missing protected recovery completion inventory');
    const completion = completions.find(entry => entry.transactionId === transactionId);
    const active = [pending, ticket].find(entry => entry?.transactionId === transactionId) || null;
    const plan = active || completion?.recoveryPlan || null;
    const sealed = headRow.head_sha256 !== expectedHeadSha256;
    if (sealed && (chain.length !== 2 || head.parentCutSha256 !== c1.sha256 ||
        !completion?.recoveryPlan || completion.recoveryPlan.head !== expectedHeadSha256 ||
        head.filesThrough?.sequence !== completion.publication.sequence || head.filesThrough?.digest !== completion.publication.digest ||
        head.authorityThrough?.digest !== envelope.payload.authorityThrough.digest ||
        head.authorityThrough?.sequence !== envelope.payload.authorityThrough.sequence)) throw new Error('Head mismatch: successor is not this operation\'s exact owned C2');
    if (plan && (plan.head !== expectedHeadSha256 || plan.enrollmentSha256 !== enrollRow.enrollment_sha256 ||
        plan.epoch !== enrollment.epoch || canonicalJson(plan.roots) !== canonicalJson(enrollment.roots) ||
        plan.journalRoot !== enrollment.journalRoot)) throw new Error('Protected recovery operation binding mismatch');
    if (plan) {
      require('../../../lib/keeper-continuity-schema').validateEvent(plan.event, 'protected recovery event');
      const scope = require('./pilot-file-continuity').installationScopeSha256({ roots: enrollment.roots,
        terrariumId: enrollment.terrariumId, incarnation: enrollment.rootIncarnations.N });
      const requestDigest = hash(canonicalJson({ kind: 'continuity-reserved-operation-v1', installationScopeSha256: scope, event: plan.event }));
      if (plan.installationScopeSha256 !== scope || plan.requestDigest !== requestDigest ||
          canonicalJson(plan.dbFloor) !== canonicalJson(envelope.payload.authorityThrough) ||
          plan.fileFloor?.sequence !== envelope.payload.filesThrough.sequence || plan.fileFloor?.digest !== envelope.payload.filesThrough.digest ||
          !/^[0-9a-f]{64}$/.test(plan.databaseStateHash || '')) throw new Error('Protected recovery plan does not match authenticated C1 floors');
    }
    return { resolved, dbPath, enrollment, enrollRow, allocationRecord, headRow, head, c1,
      c1Head: envelope.payload, pending, ticket, completion, plan, sealed,
      fingerprint: hash(canonicalJson({ enrollment: enrollRow.signed_enrollment_json, allocationRecord,
        head: headRow.signed_head_json, plan })) };
  } finally { db.close(); }
}

module.exports = { readRecoveryBasis, meta };
