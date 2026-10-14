'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalJson } = require('./db-projection');

function refusal(reason, cause) {
  const error = new Error(`CARE_AUTHORITY: ${reason}`);
  error.code = 'CARE_AUTHORITY_REFUSED';
  error.reason = reason;
  if (cause) error.cause = cause;
  throw error;
}

function scopeKey(terrariumId, ledgerPath) {
  const digest = crypto.createHash('sha256').update(Buffer.from(ledgerPath, 'utf8')).digest('hex');
  return `${terrariumId}__${digest}`;
}

function assertColdNativeLocksAbsent(roots, terrariumId) {
  const expected = [
    path.join(roots.N, 'keeper-continuity', 'events.json.mutation-lock'),
    path.join(roots.N, terrariumId, 'enclosure_baseline.json.mutation-lock')
  ];
  for (const lockPath of expected) {
    const parent = path.dirname(lockPath), base = path.basename(lockPath);
    let parentStat;
    try { parentStat = fs.lstatSync(parent, { bigint: true }); }
    catch (error) { refusal('COLD_NATIVE_LOCK_PARENT_UNSAFE', error); }
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || parentStat.uid !== BigInt(process.getuid()) ||
        (parentStat.mode & 0o077n) !== 0n || path.resolve(parent) !== parent || fs.realpathSync(parent) !== parent) {
      refusal('COLD_NATIVE_LOCK_PARENT_UNSAFE');
    }
    let names;
    try { names = fs.readdirSync(parent); } catch (error) { refusal('COLD_NATIVE_LOCK_PARENT_UNSAFE', error); }
    if (names.some(name => name.startsWith(`${base}.releasing-`))) refusal('COLD_NATIVE_LOCK_TOMBSTONE_PRESENT');
    try {
      fs.lstatSync(lockPath, { bigint: true });
      refusal('COLD_NATIVE_LOCK_PRESENT');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function assertCareHistorySource({ store, authority, authorityDb, state, allocation, terrariumId, family, filename, epoch }) {
  const relativePath = `${terrariumId}/care/${filename}`;
  const sourcePath = path.join(state.roots.N, relativePath);
  if (!allocation || allocation.relPath !== relativePath || path.resolve(allocation.sourcePath) !== path.resolve(sourcePath)) {
    refusal('COLD_CARE_ALLOCATION_SCOPE_MISMATCH');
  }
  if (require('./pilot-component-authority').assertAuthenticatedAllocationFile({ authority, enrollmentOrState: state, filePath: sourcePath })
      ?.authenticated !== true) refusal('COLD_CARE_ALLOCATION_UNAUTHENTICATED');
  let history;
  try { history = store.verifyChain({ scopeKey: scopeKey(terrariumId, sourcePath) }); }
  catch (error) { refusal('COLD_CARE_HISTORY_MISMATCH', error); }
  if (!history) refusal('COLD_CARE_HISTORY_MISSING');
  const all = store.readAll({ scopeKey: scopeKey(terrariumId, sourcePath) });
  if (all?.initial?.manifest?.context?.terrariumId !== terrariumId ||
      all.initial.manifest.context.path !== sourcePath || all.initial.manifest.context.epoch !== epoch) {
    refusal('COLD_CARE_HISTORY_CONTEXT_MISMATCH');
  }
  const currentKey = require('./pilot-care-append-custody').currentKeyFor(family);
  const row = authorityDb.prepare('SELECT value FROM authority_meta WHERE key=?').get(currentKey);
  const current = row ? JSON.parse(row.value) : null;
  const expectedSuffixes = current ? current.suffixIndex + 1 : 0;
  if (history.suffixCount !== expectedSuffixes || current && current.tipHash !== history.fullHash) {
    refusal('COLD_CARE_HISTORY_TIP_MISMATCH');
  }
  let sourceBytes;
  try { sourceBytes = require('./pilot-component-bootstrap-care').readEnrolledCareBytes({ ledgerPath: sourcePath }); }
  catch (error) { refusal('COLD_CARE_SOURCE_UNSAFE', error); }
  const stat = fs.lstatSync(sourcePath, { bigint: true });
  if (String(stat.dev) !== allocation.dev || String(stat.ino) !== allocation.ino ||
      sourceBytes.length !== history.totalSize || !sourceBytes.equals(history.bytes)) {
    refusal('COLD_CARE_SOURCE_AHEAD_OF_HISTORY');
  }
  return { family, chain: history, bytes: sourceBytes };
}

function assertCareContinuityPreopenSource({ authority, state } = {}) {
  const authorityModule = require('./pilot-component-authority');
  const proof = authorityModule.readAuthenticatedProof({ authority, expectedTerrariumId: state?.terrariumId });
  const payload = proof?.signedEnrollment?.payload;
  if (!require('./pilot-care-continuity-contract').isCareContinuityEnrollment(payload)) {
    refusal('COLD_CARE_CONTINUITY_CONTRACT_MISMATCH');
  }
  const head = proof.signedHead?.payload;
  const currentHead = authority.readHead();
  if (!head || currentHead?.headSha256 !== state.headSha256 || currentHead.cutSha256 !== state.cutSha256 ||
      proof.currentHead?.headSha256 !== state.headSha256 || head.cutSha256 !== state.cutSha256) {
    refusal('COLD_AUTHORITY_HEAD_CHANGED');
  }
  if (canonicalJson(state.roots) !== canonicalJson(payload.roots)) refusal('COLD_SIGNED_ROOT_SCOPE_MISMATCH');
  const allocationScope = require('./pilot-file-security').admitAuthorityAllocationScope({
    authority, enrollmentOrState: state
  });
  let authorityDb;
  try {
    const db = require('./pilot-schema').openPilotDatabase({ dbPath: payload.dbPath, readonly: true });
    try {
      db.pragma('synchronous = FULL');
      const ledger = require('./pilot-ledger').createPilotLedger({
        db, epoch: payload.epoch, writers: payload.allowedWriters
      });
      const cursor = ledger.cursor();
      if (cursor.sequence !== head.authorityThrough?.sequence || cursor.digest !== head.authorityThrough?.digest ||
          cursor.epoch !== payload.epoch || cursor.schemaDigest !== payload.schemaDigest || cursor.specDigest !== payload.specDigest) {
        refusal('COLD_DATABASE_SOURCE_AHEAD_OF_HEAD');
      }
    } finally { db.close(); }

    const journalRoot = payload.journalRoot;
    const pubsDir = path.join(journalRoot, 'publications');
    const stateDir = path.join(journalRoot, 'state');
    const parsedLog = require('./pilot-file-journal').parsePilotPublicationsLogStrict(
      path.join(pubsDir, 'publications.jsonl')
    );
    if (parsedLog.lastSequence !== head.filesThrough?.sequence || parsedLog.lastDigest !== head.filesThrough?.digest) {
      refusal('COLD_FILE_SOURCE_AHEAD_OF_HEAD');
    }
    require('./pilot-file-checkpoints').validateHistoryCheckpoint(pubsDir, stateDir, parsedLog);
    const latestCandidate = proof.candidateChain?.at(-1) || null;
    require('./pilot-component-bootstrap-verify').validateExactLatestHistoryAndCheckpoints({
      pubsDir, stateDir, parsedLog, latestCandidate, careEnabled: true, lengthEnabled: true,
      lengthPreferenceEnabled: true
    });
    require('./pilot-component-bootstrap-verify').validateRawObservationsOnDisk({
      roots: state.roots, stateDir, parsedLog, latestCandidate, authority, enrollmentOrState: state,
      continuityEnabled: true, careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true
    });

    const historyRoot = path.join(authority.authorityRoot, 'care-history');
    const historyStat = fs.lstatSync(historyRoot, { bigint: true });
    if (!historyStat.isDirectory() || historyStat.isSymbolicLink() || historyStat.uid !== BigInt(process.getuid()) ||
        (historyStat.mode & 0o777n) !== 0o700n) refusal('COLD_CARE_HISTORY_ROOT_UNSAFE');
    const store = require('./pilot-care-history').createCareHistoryStore({ root: historyRoot });
    const Database = require('better-sqlite3');
    authorityDb = new Database(path.join(authority.authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
    let allocationRecord;
    const row = authorityDb.prepare('SELECT signed_enrollment_json,allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
      .get(payload.terrariumId);
    if (!row || row.signed_enrollment_json !== require('./db-projection').canonicalJson(proof.signedEnrollment)) {
      refusal('COLD_ENROLLMENT_ROW_CHANGED');
    }
    allocationRecord = JSON.parse(row.allocation_record_json);
    const crypto = require('./pilot-component-authority-crypto');
    if (crypto.computeAttestationSha256(crypto.DOMAIN_ENROLLMENT, allocationRecord) !== payload.allocationCommitmentSha256) {
      refusal('COLD_ALLOCATION_COMMITMENT_MISMATCH');
    }
    const careAllocations = allocationRecord.care;
    const weight = assertCareHistorySource({ store, authority, authorityDb, state, allocation: careAllocations
      .find(item => item.relPath === `${payload.terrariumId}/care/resident-weights.jsonl`),
      terrariumId: payload.terrariumId, family: 'weight', filename: 'resident-weights.jsonl', epoch: payload.epoch });
    const length = assertCareHistorySource({ store, authority, authorityDb, state, allocation: careAllocations
      .find(item => item.relPath === `${payload.terrariumId}/care/resident-lengths.jsonl`),
    terrariumId: payload.terrariumId, family: 'length', filename: 'resident-lengths.jsonl', epoch: payload.epoch });
    require('./pilot-care-operation-ids').assertDistinctSeedIds({ weight: weight.bytes, length: length.bytes });
    assertColdNativeLocksAbsent(payload.roots, payload.terrariumId);
  } catch (error) {
    if (error.code === 'CARE_AUTHORITY_REFUSED') throw error;
    refusal('COLD_SIGNED_SOURCE_PREFLIGHT_FAILED', error);
  } finally {
    try { authorityDb?.close(); } catch (_) {}
    allocationScope.release();
  }
  return true;
}

module.exports = { assertCareContinuityPreopenSource };
