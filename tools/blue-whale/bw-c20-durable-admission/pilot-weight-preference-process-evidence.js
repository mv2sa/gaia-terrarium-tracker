'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { canonicalJson } = require('./db-projection');

const V11_IDLE_RECEIPT_FORMAT = 'bw-c20-v11-p3-idle-receipt';
const V11_IDLE_RECEIPT_FIELDS = Object.freeze([
  'format', 'version', 'isIdle', 'committedC3', 'setterCalls', 'processIdentity',
  'authorityCursor', 'fileCursor', 'c2CutSha256', 'c2HeadSha256', 'candidateOrdinal',
  'candidateCutSha256', 'currentHeadSha256', 'currentHeadCutSha256', 'weightUnitPreferenceTip'
]);

function directorySnapshot(root) {
  const entries = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), stat = fs.lstatSync(file, { bigint: true });
      entries.push({ relative: path.relative(root, file), dev: String(stat.dev), ino: String(stat.ino),
        nlink: String(stat.nlink), uid: String(stat.uid), mode: String(stat.mode), size: String(stat.size),
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
        linkTarget: stat.isSymbolicLink() ? fs.readlinkSync(file) : null,
        bytes: entry.isFile() ? fs.readFileSync(file) : null });
      if (entry.isDirectory()) visit(file);
    }
  };
  visit(root);
  return entries.sort((left, right) => left.relative.localeCompare(right.relative));
}

function sourceSnapshot(config) {
  const dbEntries = fs.existsSync(config.dbDir)
    ? directorySnapshot(config.dbDir).filter(entry => entry.relative !== 'sensor-authority.db-shm')
    : [];
  const files = ['N', 'T', 'R', 'pilot-journal'].map(name => {
    const dir = path.join(config.filesRoot, name);
    return fs.existsSync(dir) ? directorySnapshot(dir) : [];
  });
  return [dbEntries, ...files];
}

function authorityHistorySnapshot(config) {
  return ['care-history', 'care-weight-preference-history', 'care-weight-preference-checkpoints',
    'allocations', 'retained'].map(name => {
    const root = path.join(config.authorityRoot, name);
    return fs.existsSync(root) ? directorySnapshot(root) : null;
  });
}

function completeProcessSnapshot(config) {
  const optional = root => fs.existsSync(root) ? directorySnapshot(root) : null;
  return { sources: sourceSnapshot(config), authority: authorityTreeSnapshot(config),
    authorityHistory: authorityHistorySnapshot(config), head: authorityHeadSnapshot(config),
    preference: preferenceStateSnapshot(config), intents: intentSnapshot(config),
    sourceCache: directorySnapshot(config.sourceCacheRoot), control: optional(config.controlRoot),
    staging: optional(config.stagingRoot) };
}

function authorityTreeSnapshot(config) {
  // SQLite's -shm file is a volatile reader/writer index (not authority state);
  // its bytes can change on a read-only connection while the durable DB/WAL remain exact.
  return directorySnapshot(config.authorityRoot).filter(entry => entry.relative !== 'authority.db-shm');
}

function authorityHeadSnapshot(config) {
  const db = new Database(path.join(config.authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    return { head: db.prepare('SELECT signed_head_json,head_sha256,cut_sha256,ordinal FROM authority_head WHERE id=1').get(),
      enrollment: db.prepare('SELECT allocation_record_json,roots_json,db_path,db_dev,db_ino,journal_root FROM authority_enrollments WHERE terrarium_id=?')
        .get(config.terrariumId),
      protectedMeta: db.prepare('SELECT key,value FROM authority_meta ORDER BY key').all(),
      fences: db.prepare('SELECT id, terrarium_id FROM authority_fences ORDER BY terrarium_id').all(),
      cuts: db.prepare('SELECT * FROM authority_cuts ORDER BY ordinal').all(),
      retained: db.prepare('SELECT * FROM authority_objects ORDER BY sha256').all() };
  } finally { db.close(); }
}

function intentSnapshot(config) {
  const directory = path.join(config.filesRoot, 'pilot-journal', 'intents');
  return fs.readdirSync(directory).sort().map(name => [name, fs.readFileSync(path.join(directory, name))]);
}

function preferenceFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name), stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unexpected v11 preference residue: ${file}`);
    return { name, bytes: fs.readFileSync(file), dev: String(stat.dev), ino: String(stat.ino),
      nlink: String(stat.nlink), mode: String(stat.mode & 0o777n) };
  });
}

function preferenceStateSnapshot(config) {
  const db = new Database(path.join(config.authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  let scopeKey, authority;
  try {
    const allocation = JSON.parse(db.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?')
      .get(config.terrariumId).allocation_record_json);
    scopeKey = allocation.weightPreferenceGenesis.scopeKey;
    const currentKey = `care-weight-preference-current-v1:${scopeKey}`;
    const prefix = `care-weight-preference-version-v1:${scopeKey}:`;
    const rows = db.prepare('SELECT key,value FROM authority_meta').all();
    authority = { current: rows.find(row => row.key === currentKey)?.value || null,
      catalogue: rows.filter(row => row.key.startsWith(prefix))
        .sort((left, right) => BigInt(left.key.slice(prefix.length)) < BigInt(right.key.slice(prefix.length)) ? -1 : 1)
        .map(row => ({ key: row.key, value: row.value })),
      pending: rows.find(row => row.key === 'care-custody-pending-v1')?.value || null,
      head: db.prepare('SELECT head_sha256,ordinal,cut_sha256 FROM authority_head WHERE id=1').get() || null };
  } finally { db.close(); }
  const relative = `${config.terrariumId}/care/resident-weight-preferences.json`;
  const preferencePath = path.join(config.filesRoot, 'N', relative), preferenceStat = fs.lstatSync(preferencePath, { bigint: true });
  const ledgerPath = path.join(config.filesRoot, 'N', config.terrariumId, 'care', 'resident-weights.jsonl');
  const tempRoot = path.dirname(preferencePath);
  const temps = fs.readdirSync(tempRoot).filter(name =>
    /^resident-weight-preferences\.json\.\d+\.\d+\.[0-9a-f]{16}\.tmp$/.test(name)).sort().map(name => {
    const file = path.join(tempRoot, name), stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unexpected v11 preference temp: ${file}`);
    return { name, bytes: fs.readFileSync(file), dev: String(stat.dev), ino: String(stat.ino),
      nlink: String(stat.nlink), mode: String(stat.mode & 0o777n) };
  });
  return { scopeKey, authority,
    preference: { bytes: fs.readFileSync(preferencePath), dev: String(preferenceStat.dev), ino: String(preferenceStat.ino),
      nlink: String(preferenceStat.nlink), mode: String(preferenceStat.mode & 0o777n) },
    history: preferenceFiles(path.join(config.authorityRoot, 'care-weight-preference-history', scopeKey, 'versions')),
    anchors: preferenceFiles(path.join(config.authorityRoot, 'allocations', 'weight-preference', scopeKey)),
    checkpoints: preferenceFiles(path.join(config.authorityRoot, 'care-weight-preference-checkpoints', scopeKey)),
    intents: preferenceFiles(path.join(config.filesRoot, 'pilot-journal', 'intents')), temps,
    publications: fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl')),
    weight: fs.readFileSync(ledgerPath) };
}

function assertV11PreferenceResidue(before, after, point, operationId, residentId) {
  const nextVersion = String(BigInt(JSON.parse(before.authority.current).preferenceVersion) + 1n);
  const phases = { after_reservation: 'RESERVED', before_intent: 'RESERVED', after_intent: 'INTENT',
    after_temp_created: 'TEMP_CREATED', after_prepared: 'PREPARED', short_write: 'PREPARED',
    before_temp_sync: 'PREPARED', after_temp_sync: 'PREPARED', before_temp_close: 'TEMP_SYNCED',
    after_temp_close: 'TEMP_SYNCED', before_rename: 'TEMP_SYNCED', after_rename: 'TEMP_SYNCED',
    before_parent_sync: 'RENAMED', after_parent_sync: 'RENAMED', after_retained_anchor: 'NATIVE_DURABLE',
    after_h_object: 'NATIVE_DURABLE', after_h_manifest: 'NATIVE_DURABLE', after_catalogue: 'CATALOGUED',
    after_publication: 'CATALOGUED', after_checkpoint: 'CATALOGUED', after_current: 'PUBLISHED',
    after_intent_cleanup: 'CURRENT_COMMITTED' };
  const pending = after.authority.pending ? JSON.parse(after.authority.pending) : null;
  const prepared = pending?.prepared?.bytesBase64 ? Buffer.from(pending.prepared.bytesBase64, 'base64') : null;
  if (point === 'before_reservation' || point === 'complete_preseal') assert.equal(pending, null);
  else assert.equal(pending?.phase, phases[point]);
  if (['after_current', 'after_intent_cleanup'].includes(point)) {
    assert.equal(JSON.parse(after.authority.current).preferenceVersion, nextVersion);
  } else if (point === 'complete_preseal') assert.equal(JSON.parse(after.authority.current).preferenceVersion, '6');
  else assert.equal(after.authority.current, before.authority.current);
  const replaced = ['after_rename', 'before_parent_sync', 'after_parent_sync', 'after_retained_anchor',
    'after_h_object', 'after_h_manifest', 'after_catalogue', 'after_publication', 'after_checkpoint',
    'after_current', 'after_intent_cleanup', 'complete_preseal'].includes(point);
  assert.equal(after.preference.bytes.equals(before.preference.bytes), !replaced);
  if (replaced) {
    const beforeDoc = JSON.parse(before.preference.bytes.toString('utf8'));
    const afterDoc = JSON.parse(after.preference.bytes.toString('utf8'));
    const unit = point === 'complete_preseal' ? 'g' : 'oz';
    assert.equal(afterDoc.residents[residentId].unit, unit);
    for (const resident of Object.keys(beforeDoc.residents).filter(id => id !== residentId)) {
      assert.deepEqual(afterDoc.residents[resident], beforeDoc.residents[resident]);
    }
  }
  const hasTemp = ['after_temp_created', 'after_prepared', 'short_write', 'before_temp_sync', 'after_temp_sync',
    'before_temp_close', 'after_temp_close', 'before_rename'].includes(point);
  assert.equal(after.temps.length, hasTemp ? 1 : 0);
  if (['after_temp_created', 'after_prepared'].includes(point)) assert.equal(after.temps[0].bytes.length, 0);
  if (point === 'short_write') {
    assert.ok(prepared && after.temps[0].bytes.length > 0 && after.temps[0].bytes.length < prepared.length);
    assert.deepEqual(after.temps[0].bytes, prepared.subarray(0, after.temps[0].bytes.length));
  }
  if (['before_temp_sync', 'after_temp_sync', 'before_temp_close', 'after_temp_close', 'before_rename'].includes(point)) {
    assert.ok(prepared); assert.deepEqual(after.temps[0].bytes, prepared);
  }
  const intent = after.intents.find(file => file.name === `${operationId}.json`);
  if (['before_reservation', 'after_reservation', 'before_intent', 'after_intent_cleanup', 'complete_preseal'].includes(point)) {
    assert.equal(intent, undefined);
  } else assert.ok(intent);
  for (const previous of before.history) {
    const current = after.history.find(item => item.name === previous.name);
    assert.ok(current); assert.deepEqual(current.bytes, previous.bytes);
    for (const field of ['dev', 'ino', 'nlink', 'mode']) assert.equal(current[field], previous[field]);
  }
  const previousVersion = JSON.parse(before.authority.current).preferenceVersion;
  for (const previous of before.anchors) {
    const current = after.anchors.find(item => item.name === previous.name);
    assert.ok(current); assert.deepEqual(current.bytes, previous.bytes);
    for (const field of ['dev', 'ino', 'mode']) assert.equal(current[field], previous[field]);
    if (!replaced || previous.name !== `${previousVersion}.allocation`) assert.equal(current.nlink, previous.nlink);
  }
  for (const previous of before.checkpoints) assert.deepEqual(after.checkpoints.find(item => item.name === previous.name), previous);
  for (const previous of before.authority.catalogue) assert.ok(after.authority.catalogue.some(row => canonicalJson(row) === canonicalJson(previous)));
  assert.deepEqual(after.authority.head, before.authority.head);
  assert.deepEqual(after.publications.subarray(0, before.publications.length), before.publications);
  assert.deepEqual(after.weight.subarray(0, before.weight.length), before.weight);
}

function captureP3IdleReceipt({ bootstrap, candidate, config, preferenceProcessCounters } = {}) {
  if (!candidate || candidate.ordinal !== '3' || candidate.authority?.fragment !== null || candidate.files?.fragment !== null ||
      preferenceProcessCounters?.setterCalls !== 0) throw new Error('v11 P3 requires an idle uncommitted C3 and zero preference setters');
  const componentAuthority = require('./pilot-component-authority');
  const proof = componentAuthority.readAuthenticatedProof({ authority: bootstrap.authority,
    expectedTerrariumId: config.terrariumId });
  const signedHead = proof.signedHead?.payload;
  const head = bootstrap.authority.readHead();
  if (proof.signedEnrollment?.payload?.contractVersion !== 11 ||
      proof.signedEnrollment.payload.weightPreferenceEnabled !== true || !signedHead?.weightUnitPreferenceTip ||
      head?.headSha256 !== config.expectedHeadSha256 || head.cutSha256 !== config.expectedBaseSha256 ||
      signedHead.cutSha256 !== config.expectedBaseSha256 || signedHead.ordinal !== '2' ||
      canonicalJson(candidate.authority.through) !== canonicalJson(signedHead.authorityThrough) ||
      canonicalJson(candidate.files.through) !== canonicalJson(signedHead.filesThrough)) {
    throw new Error('v11 P3 idle proof differs from the signed current C2 weight head');
  }
  const preferenceRecords = require('./pilot-care-preference-records');
  const weightScope = preferenceRecords.weightScopeKey({ authorityId: proof.authorityId,
    terrariumId: config.terrariumId });
  preferenceRecords.validateWeightCurrent(signedHead.weightUnitPreferenceTip, weightScope);
  const sourcePreference = componentAuthority.readWeightPreferenceEvidence({ authority: bootstrap.authority,
    enrollmentOrState: bootstrap.enrollment,
    filePath: path.join(bootstrap.state.roots.N, config.terrariumId, 'care', 'resident-weight-preferences.json') });
  if (sourcePreference.preferenceVersion !== signedHead.weightUnitPreferenceTip.preferenceVersion) {
    throw new Error('v11 P3 protected weight CURRENT differs from the signed head tip');
  }
  const processIdentity = require('./pilot-component-authority-process').currentProcessIdentity();
  return Object.freeze({
    phase3ProcessIdentity: processIdentity,
    phase3IdleCandidate: candidate,
    phase3IdleReceipt: Object.freeze({
      format: V11_IDLE_RECEIPT_FORMAT, version: 1, isIdle: true, committedC3: false,
      setterCalls: preferenceProcessCounters.setterCalls, processIdentity,
      authorityCursor: signedHead.authorityThrough, fileCursor: signedHead.filesThrough,
      c2CutSha256: signedHead.cutSha256, c2HeadSha256: proof.currentHead.headSha256,
      candidateOrdinal: candidate.ordinal, candidateCutSha256: candidate.sha256,
      currentHeadSha256: proof.currentHead.headSha256, currentHeadCutSha256: proof.currentHead.cutSha256,
      weightUnitPreferenceTip: signedHead.weightUnitPreferenceTip
    })
  });
}

async function executeCompanionPendingProbes({ config, first, point, operationId } = {}) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Companion probes are test-only');
  const processFaults = require('./pilot-length-preference-process-faults');
  const nativeIo = require('./pilot-length-preference-native-io');
  const componentAuthority = require('./pilot-component-authority');
  const { verifyComponentDelta } = require('./pilot-component-verify');

  const bootstrap = await componentAuthority.bootstrapCareComponent({
    authorityRoot: config.authorityRoot,
    trustedPin: first.trustedPin,
    expectedTerrariumId: config.terrariumId
  });
  const cohort = bootstrap.source.fileCohort;
  const residentId = `resident-${config.terrariumId}-active`;
  const contextEpoch = cohort.contextEvidence.contextEpoch;
  const authority = bootstrap.authority;

  const stagingCut2 = path.join(config.stagingRoot, 'cut-2-companion');
  fs.mkdirSync(stagingCut2, { recursive: true, mode: 0o700 });
  const candidate2 = await cohort.stageCareDelta({
    dbContext: bootstrap.dbContext,
    fileContext: bootstrap.fileContext,
    source: bootstrap.source,
    parentVerifiedCut: bootstrap.base,
    ownedStagingRoot: stagingCut2,
    session: bootstrap.session,
    authority
  });
  const verifiedCut2 = verifyComponentDelta({
    candidate: candidate2,
    parentVerifiedCut: bootstrap.base,
    stagingRoot: stagingCut2,
    weightPreferenceEnabled: true
  });

  let faultWitness = null;
  const inject = actual => {
    faultWitness = actual;
    throw Object.assign(new Error('COMPANION_THROW'), { code: 'COMPANION_THROW' });
  };
  processFaults.arm(point, inject);
  if (nativeIo.FAULT_POINTS.includes(point)) {
    nativeIo.setNativePreferenceIoTestFault({ point, onCrash: inject });
  }

  let thrown = null;
  try {
    await cohort.replaceWeightUnitPreference({
      workflow: 'weight_unit_preference',
      operationId: operationId || crypto.randomUUID(),
      terrariumId: config.terrariumId,
      residentId,
      body: { context_epoch: contextEpoch, unit: 'oz' }
    });
  } catch (err) {
    thrown = err;
  }
  const wrappedHistoryFault = ['after_h_object', 'after_h_manifest'].includes(point) &&
    thrown?.code === 'CARE_PREFERENCE_HISTORY_REFUSED' && thrown.reason === 'IMMUTABLE_PARENT_SYNC_FAILED';
  if (faultWitness !== point || !thrown || (thrown.code !== 'COMPANION_THROW' && !wrappedHistoryFault)) {
    bootstrap.close();
    throw new Error(`Companion throw did not trip at ${point}: ${thrown?.message || 'succeeded'}`);
  }
  assert.equal(cohort.isQuiescent(), true);

  function takeSnapshot() {
    return {
      sources: sourceSnapshot(config),
      authority: authorityTreeSnapshot(config),
      authorityHistory: authorityHistorySnapshot(config),
      head: authorityHeadSnapshot(config),
      preference: preferenceStateSnapshot(config),
      intents: intentSnapshot(config),
      sourceCache: directorySnapshot(config.sourceCacheRoot),
      control: fs.existsSync(config.controlRoot) ? directorySnapshot(config.controlRoot) : null,
      staging: directorySnapshot(config.stagingRoot)
    };
  }
  const postThrowSnapshot = takeSnapshot();

  const probeOps = [
    ['preference-writer', async () => {
      await cohort.replaceWeightUnitPreference({
        workflow: 'weight_unit_preference',
        operationId: crypto.randomUUID(),
        terrariumId: config.terrariumId,
        residentId,
        body: { context_epoch: contextEpoch, unit: 'lb' }
      });
    }],
    ['sealed-read', async () => {
      componentAuthority.readWeightPreferenceEvidence({
        authority,
        enrollmentOrState: bootstrap.state,
        filePath: path.join(bootstrap.state.roots.N, config.terrariumId, 'care', 'resident-weight-preferences.json')
      });
    }],
    ['bound-bridge', async () => {
      await cohort.stageCareDelta({
        dbContext: bootstrap.dbContext,
        fileContext: bootstrap.fileContext,
        source: bootstrap.source,
        parentVerifiedCut: bootstrap.base,
        ownedStagingRoot: stagingCut2,
        session: bootstrap.session,
        authority
      });
    }],
    ['cold-bootstrap', async () => {
      await componentAuthority.bootstrapCareComponent({
        authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin,
        expectedTerrariumId: config.terrariumId
      });
    }],
    ['handoff', async () => {
      await cohort.commitCareHandoff({
        authority,
        enrollment: bootstrap.enrollment,
        source: bootstrap.source,
        verifiedCut: verifiedCut2,
        stagingRoot: stagingCut2,
        expectedHead: bootstrap.state.headSha256,
        session: bootstrap.session
      });
    }]
  ];

  const probeRecords = [];
  for (let cycle = 0; cycle < 2; cycle += 1) {
    for (const [opName, probeFn] of probeOps) {
      let probeError = null;
      try {
        await probeFn();
      } catch (err) {
        probeError = err;
      }
      const isSealed = opName === 'sealed-read';
      const expectedCode = isSealed ? 'CARE_AUTHORITY_REFUSED' : 'CARE_CUSTODY_REFUSED';
      if (!probeError || probeError.code !== expectedCode || probeError.reason !== 'PENDING_UNCERTAIN_APPEND') {
        throw new Error(`Probe ${opName} cycle ${cycle} did not refuse PENDING_UNCERTAIN_APPEND: ${probeError?.message}`);
      }
      const treeAfter = takeSnapshot();
      assert.deepEqual(treeAfter, postThrowSnapshot);
      probeRecords.push({
          operation: opName,
          repetition: cycle + 1,
          code: probeError.code,
          reason: probeError.reason,
          snapshotAfterProbe: treeAfter,
          treeMatchesPostThrow: true
      });
    }
  }

  bootstrap.close();
  return {
    point,
    thrownCode: thrown.code,
    faultWitness,
    postThrowSnapshot,
    phase: JSON.parse(postThrowSnapshot.preference.authority.pending).phase,
    probes: probeRecords
  };
}

module.exports = Object.freeze({ V11_IDLE_RECEIPT_FORMAT, V11_IDLE_RECEIPT_FIELDS, sourceSnapshot,
  directorySnapshot, completeProcessSnapshot,
  authorityHistorySnapshot, authorityTreeSnapshot, authorityHeadSnapshot, intentSnapshot, preferenceStateSnapshot,
  assertV11PreferenceResidue, captureP3IdleReceipt, executeCompanionPendingProbes });
