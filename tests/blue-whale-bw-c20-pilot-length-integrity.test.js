'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEnrolledCareFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-fixtures');
const { createEnrolledLengthFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-fixtures');
const { createCareHistoryStore } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-history');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { setCareTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createDurableAtomicWriter } = require('../lib/occupancy-persistence');

const UUID = value => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const REF = reason => expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason });

describe('BW-C20 tools v8 mixed native care custody', () => {
  let scratchRoot;
  let fixture;

  async function createV8Fixture() {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-length-integrity-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createEnrolledLengthFixture({ scratchRoot, terrariumId: 'length-mixed' });
    return fixture;
  }

  function epoch(fx = fixture) {
    const terrariumId = fx.terrariumId || fx.state?.terrariumId;
    return (fx.fileFixture?.registry || fx.fileContext?.registry).contexts[terrariumId];
  }

  function terrariumId(fx = fixture) { return fx.terrariumId || fx.state?.terrariumId; }

  function weightRequest(fx, operationId, date = '2026-10-02', value = '520') {
    return {
      workflow: 'weight_record', terrariumId: terrariumId(fx), residentId: fx.residentActive || fixture?.residentActive,
      recordId: null,
      body: { operation_id: UUID(operationId), context_epoch: epoch(fx), source_value: value,
        source_unit: 'g', measured_date: date }
    };
  }

  function lengthRequest(fx, operationId, date = '2026-10-02', value = '120.5', extra = {}) {
    return {
      workflow: 'length_record', terrariumId: terrariumId(fx), residentId: fx.residentActive || fixture?.residentActive,
      recordId: null,
      body: { operation_id: UUID(operationId), context_epoch: epoch(fx), measurement_type: 'svl',
        measurement_label: null, source_value: value, source_unit: 'mm', measured_date: date, ...extra }
    };
  }

  function raw(fx = fixture) {
    return { weight: fs.readFileSync(fx.weightPath), length: fs.readFileSync(fx.lengthPath) };
  }

  function cursor(fx = fixture) { return fx.source.fileCohort.cursor(); }

  afterEach(() => {
    setCareTestFault(null);
    if (fixture) fixture.cleanup();
    else if (scratchRoot && fs.existsSync(scratchRoot)) fs.rmSync(scratchRoot, { recursive: true, force: true });
    fixture = null;
    scratchRoot = null;
  });

  test('signed v8 enrollment binds nonempty genuine native seeds and exact two-link allocations for both ledgers', async () => {
    const fx = await createV8Fixture();
    expect(computeSourceContractBindings({ careEnabled: true, lengthEnabled: true })).toMatchObject({
      contractVersion: 8,
      writerEnvelope: 'native-research-component-observation-profile-care-weight-length-v8',
      enabledCohorts: ['observation_append', 'profile_put', 'profile_delete', 'care_append', 'care_length_append'],
      careWorkflows: ['weight_record', 'length_record']
    });
    const projections = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed')
      .getSeedProvenance(fx.seedRef).projections.filter(item => item.category === 'care');
    expect(projections.map(item => item.path).sort()).toEqual([
      `${fx.terrariumId}/care/resident-lengths.jsonl`,
      `${fx.terrariumId}/care/resident-weights.jsonl`
    ]);
    for (const [family, file] of [['weight', fx.weightPath], ['length', fx.lengthPath]]) {
      const bytes = fs.readFileSync(file);
      expect(bytes.length).toBeGreaterThan(0);
      const native = JSON.parse(bytes.toString('utf8').trim().split('\n')[0]);
      expect(native.version).toBe(family === 'length' ? 1 : 2);
      const stat = fs.lstatSync(file);
      expect(stat.nlink).toBe(2);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(projections.find(item => item.path.endsWith(`resident-${family === 'weight' ? 'weights' : 'lengths'}.jsonl`))
        .bytes).toBe(bytes.toString('base64'));
    }
  });

  test('actual native length append/correction/replay and weight writes share one cursor but keep per-ledger history/current', async () => {
    const fx = await createV8Fixture();
    const cohort = fx.source.fileCohort;
    const initial = raw(fx);
    const w = weightRequest(fx, 901, '2026-10-02');
    const l = lengthRequest(fx, 902, '2026-10-02', '5.25', {
      measurement_type: 'total', source_unit: 'cm'
    });
    await cohort.appendCare(w);
    await cohort.appendCare(l);
    const correctedRequest = lengthRequest(fx, 903, '2026-10-02', '2.0', {
      measurement_type: 'other', measurement_label: 'Tail', source_unit: 'in'
    });
    correctedRequest.recordId = UUID(902);
    const corrected = await cohort.appendCare(correctedRequest);
    expect(corrected.record).toMatchObject({ record_id: UUID(903), corrects: UUID(902), series_key: 'other:Tail' });

    const after = raw(fx);
    expect(after.weight.subarray(0, initial.weight.length).equals(initial.weight)).toBe(true);
    expect(after.length.subarray(0, initial.length.length).equals(initial.length)).toBe(true);
    expect(JSON.parse(after.weight.subarray(initial.weight.length).toString('utf8').trim()).type).toBe('resident_weight');
    const lengthRows = after.length.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    expect(lengthRows.slice(-2).map(row => row.type)).toEqual(['resident_length', 'resident_length']);
    expect(lengthRows.at(-1)).toMatchObject({ version: 1, source_unit: 'in', millimetres: '50.8', actor: { kind: 'local', label: 'generated-pilot' } });

    const bytesBeforeReplay = raw(fx);
    const cursorBeforeReplay = cursor(fx);
    const replay = await cohort.appendCare(correctedRequest);
    expect(replay).toMatchObject({ status: 'REPLAYED', replayed: true });
    expect(raw(fx)).toEqual(bytesBeforeReplay);
    expect(cursor(fx)).toEqual(cursorBeforeReplay);

    const custody = cohort.careCustody();
    expect(Object.keys(custody.current).sort()).toEqual(['length', 'weight']);
    expect(custody.current.weight.operationId).toBe(UUID(901));
    expect(custody.current.length.operationId).toBe(UUID(903));
    const store = createCareHistoryStore({ root: path.join(fx.authorityRoot, 'care-history') });
    for (const file of [fx.weightPath, fx.lengthPath]) {
      const scopeKey = `${fx.terrariumId}__${require('crypto').createHash('sha256').update(file).digest('hex')}`;
      const history = store.readAll({ scopeKey });
      const source = file === fx.weightPath ? after.weight : after.length;
      expect(Buffer.concat([history.initial.bytes, ...history.suffixes.map(row => row.bytes)])).toEqual(source);
    }
    expect(cohort.cursor().sequence).toBe('3');
    expect(cohort.costs.nativeLength).toBeTruthy();
    expect(cohort.costs.careCustody.ledgers.length.hashes.bytes).toBeGreaterThan(0);
  });

  test('operation UUID collisions refuse in either family direction without touching either ledger or shared cursor', async () => {
    const fx = await createV8Fixture();
    const cohort = fx.source.fileCohort;
    const before = raw(fx);
    const start = cursor(fx);
    await cohort.appendCare(lengthRequest(fx, 910));
    const afterLength = raw(fx);
    const afterLengthCursor = cursor(fx);
    await expect(cohort.appendCare(weightRequest(fx, 910))).rejects.toMatchObject({
      code: 'BLOCKED_STATE', details: { reason: 'CARE_OPERATION_ID_CONFLICT' }
    });
    expect(raw(fx)).toEqual(afterLength);
    expect(cursor(fx)).toEqual(afterLengthCursor);

    await cohort.appendCare(weightRequest(fx, 911));
    const afterWeight = raw(fx);
    const afterWeightCursor = cursor(fx);
    await expect(cohort.appendCare(lengthRequest(fx, 911))).rejects.toMatchObject({
      code: 'BLOCKED_STATE', details: { reason: 'CARE_OPERATION_ID_CONFLICT' }
    });
    expect(raw(fx)).toEqual(afterWeight);
    expect(cursor(fx)).toEqual(afterWeightCursor);
    expect(afterLength.weight.equals(before.weight)).toBe(true);
    expect(afterWeight.length.equals(afterLength.length)).toBe(true);
    expect(start.sequence).toBe('0');
  });

  test('one prepared native length intent blocks weight before write, and source-ahead length blocks both-family publication', async () => {
    const fx = await createV8Fixture();
    const cohort = fx.source.fileCohort;
    const before = raw(fx);
    const initialCursor = cursor(fx);
    setCareTestFault(point => { if (point === 'after_prepared') throw new Error('length prepared boundary'); });
    await expect(cohort.appendCare(lengthRequest(fx, 920))).rejects.toThrow('length prepared boundary');
    setCareTestFault(null);
    expect(raw(fx)).toEqual(before);
    expect(cursor(fx)).toEqual(initialCursor);
    expect(cohort.careCustody().pending.phase).toBe('PREPARED');
    await expect(cohort.appendCare(weightRequest(fx, 921))).rejects.toMatchObject({
      code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
    expect(raw(fx)).toEqual(before);
    expect(cursor(fx)).toEqual(initialCursor);

    fx.cleanup();
    fixture = null;
    scratchRoot = null;
    const reverse = await createV8Fixture();
    const reverseCohort = reverse.source.fileCohort;
    const reverseBefore = raw(reverse);
    const reverseCursor = cursor(reverse);
    setCareTestFault(point => { if (point === 'after_prepared') throw new Error('weight prepared boundary'); });
    await expect(reverseCohort.appendCare(weightRequest(reverse, 922))).rejects.toThrow('weight prepared boundary');
    setCareTestFault(null);
    expect(reverseCohort.careCustody().pending.phase).toBe('PREPARED');
    await expect(reverseCohort.appendCare(lengthRequest(reverse, 923))).rejects.toMatchObject({
      code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
    expect(raw(reverse)).toEqual(reverseBefore);
    expect(cursor(reverse)).toEqual(reverseCursor);

  });

  test('unpublished source-ahead bytes in length refuse before a weight append and preserve both source identities', async () => {
    const fx = await createV8Fixture();
    const cohort = fx.source.fileCohort;
    await cohort.appendCare(lengthRequest(fx, 925));
    const cursorBefore = cursor(fx);
    const weightBefore = fs.readFileSync(fx.weightPath);
    fs.appendFileSync(fx.lengthPath, Buffer.from('{"foreign":"ahead"}\n'));
    const lengthAfterTamper = fs.readFileSync(fx.lengthPath);
    await expect(cohort.appendCare(weightRequest(fx, 926))).rejects.toMatchObject(REF('HISTORY_SOURCE_SIZE_MISMATCH'));
    expect(fs.readFileSync(fx.weightPath)).toEqual(weightBefore);
    expect(fs.readFileSync(fx.lengthPath)).toEqual(lengthAfterTamper);
    expect(cursor(fx)).toEqual(cursorBefore);
  });

  test('length checkpoint rollback is typed and source-pair missing/replaced/third-link failures preserve both ledgers', async () => {
    const fx = await createV8Fixture();
    const cohort = fx.source.fileCohort;
    await cohort.appendCare(lengthRequest(fx, 930));
    const before = raw(fx);
    const cursorBefore = cursor(fx);
    const headBefore = fx.authority.readHead();
    const pubsPath = path.join(fx.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const pubsBefore = fs.readFileSync(pubsPath);
    const output = path.join(scratchRoot, 'tampered-checkpoint-stage');
    const rel = `${fx.terrariumId}/care/resident-lengths.jsonl`;
    const checkpoint = path.join(fx.fileFixture.journalRoot, 'state', `N_${Buffer.from(rel).toString('hex')}.json`);
    const state = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
    state.publicationDigest = 'f'.repeat(64);
    fs.writeFileSync(checkpoint, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    await expect(cohort.appendCare(weightRequest(fx, 931))).rejects.toMatchObject(REF('LENGTH_CHECKPOINT_MISMATCH'));
    await expect(cohort.stageCareDelta({
      dbContext: fx.dbContext, fileContext: fx.fileContext, source: fx.source,
      parentVerifiedCut: null, ownedStagingRoot: output, verifiedSeed: fx.seedRef, authority: fx.authority
    })).rejects.toMatchObject(REF('LENGTH_CHECKPOINT_MISMATCH'));
    expect(raw(fx)).toEqual(before);
    expect(cursor(fx)).toEqual(cursorBefore);
    expect(fx.authority.readHead()).toEqual(headBefore);
    expect(fs.readFileSync(pubsPath)).toEqual(pubsBefore);
    expect(fs.existsSync(output)).toBe(false);
  });

  test('pending baseline repair refuses length with a length code and weight with its preserved v7 code', async () => {
    const fx = await createV8Fixture();
    const baselineJsonFile = path.join(fx.fileFixture.roots.N, fx.terrariumId, 'enclosure_baseline.json');
    const baselineFile = path.join(fx.fileFixture.roots.N, fx.terrariumId, 'enclosure_baseline.txt');
    const restoreStagingDir = path.join(path.dirname(fx.fileFixture.roots.N), 'backup-restore-staging');
    const paths = { terrariumId: fx.terrariumId, terrarium: { id: fx.terrariumId }, baselineJsonFile,
      baselineFile, restoreStagingDir };
    const baselineBytes = fs.readFileSync(baselineJsonFile);
    const baseline = JSON.parse(baselineBytes.toString('utf8'));
    const sourceBefore = raw(fx);
    const cursorBefore = cursor(fx);
    const pubsPath = path.join(fx.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const pubsBefore = fs.existsSync(pubsPath) ? fs.readFileSync(pubsPath) : Buffer.alloc(0);
    const durableWriter = createDurableAtomicWriter({ fs });
    const lifecycle = createResidentLifecycleService({
      fs,
      now: () => new Date('2026-10-11T12:00:00.000Z'),
      generateBaselineMarkdown: () => '# generated baseline\n',
      writer(file, bytes) {
        if (file === baselineJsonFile) throw new Error('injected pending length baseline repair');
        return durableWriter(file, bytes);
      }
    });
    const operationId = UUID(970);
    await expect(lifecycle.operate({
      tPaths: paths, operation: 'archive',
      body: { operation_id: operationId, expected_context_epoch: baseline.context_epoch,
        resident_id: fx.residentActive, reason: 'rehomed' }
    })).rejects.toThrow('injected pending length baseline repair');
    const journalPath = path.join(`${baselineJsonFile}.lifecycle-journals`, `${operationId}.json`);
    const journalBefore = fs.readFileSync(journalPath);

    await expect(fx.source.fileCohort.appendCare(lengthRequest(fx, 971)))
      .rejects.toMatchObject({ code: 'LENGTH_CARE_REPAIR_PENDING' });
    await expect(fx.source.fileCohort.appendCare(weightRequest(fx, 972)))
      .rejects.toMatchObject({ code: 'WEIGHT_CARE_REPAIR_PENDING' });
    expect(fs.readFileSync(baselineJsonFile)).toEqual(baselineBytes);
    expect(fs.readFileSync(journalPath)).toEqual(journalBefore);
    expect(raw(fx)).toEqual(sourceBefore);
    expect(cursor(fx)).toEqual(cursorBefore);
    expect(fs.existsSync(pubsPath) ? fs.readFileSync(pubsPath) : Buffer.alloc(0)).toEqual(pubsBefore);
  });

  test('length regeneration marker and unknown terrarium refuse precisely without either-ledger effects', async () => {
    const fx = await createV8Fixture();
    const baselineFile = path.join(fx.fileFixture.roots.N, fx.terrariumId, 'enclosure_baseline.txt');
    const marker = `${baselineFile}.regeneration-required`;
    const markerBytes = Buffer.from('generated pending marker\n');
    fs.writeFileSync(marker, markerBytes, { mode: 0o600 });
    const before = raw(fx);
    const cursorBefore = cursor(fx);
    await expect(fx.source.fileCohort.appendCare(lengthRequest(fx, 980)))
      .rejects.toMatchObject({ code: 'LENGTH_CARE_REGENERATION_PENDING' });
    expect(fs.readFileSync(marker)).toEqual(markerBytes);
    expect(raw(fx)).toEqual(before);
    expect(cursor(fx)).toEqual(cursorBefore);

    const unknown = lengthRequest(fx, 981);
    unknown.terrariumId = 'explicit-unknown-length-habitat';
    await expect(fx.source.fileCohort.appendCare(unknown)).rejects.toMatchObject({ code: 'UNKNOWN_TERRARIUM' });
    expect(fs.existsSync(path.join(fx.fileFixture.roots.N, unknown.terrariumId, 'care', 'resident-lengths.jsonl'))).toBe(false);
    expect(raw(fx)).toEqual(before);
    expect(cursor(fx)).toEqual(cursorBefore);
  });

  test.each(['missing', 'replacement', 'third link'])('length %s refuses before native append and leaves the weight ledger unchanged', async mode => {
    const fx = await createV8Fixture();
    const before = raw(fx);
    const cursorBefore = cursor(fx);
    const moved = `${fx.lengthPath}.original`;
    const replacement = `${fx.lengthPath}.replacement`;
    let third = null;
    if (mode === 'missing') fs.renameSync(fx.lengthPath, moved);
    if (mode === 'replacement') {
      fs.renameSync(fx.lengthPath, moved);
      fs.writeFileSync(fx.lengthPath, before.length, { mode: 0o600 });
    }
    if (mode === 'third link') {
      third = `${fx.lengthPath}.third`;
      fs.linkSync(fx.lengthPath, third);
    }
    try {
      const expected = mode === 'missing' ? 'SOURCE_MISSING' : 'SOURCE_PAIR_UNSAFE';
      await expect(fx.source.fileCohort.appendCare(weightRequest(fx, 940))).rejects.toMatchObject(REF(expected));
      expect(fs.readFileSync(fx.weightPath)).toEqual(before.weight);
      expect(cursor(fx)).toEqual(cursorBefore);
    } finally {
      if (third && fs.existsSync(third)) fs.unlinkSync(third);
      if (mode === 'replacement' && fs.existsSync(fx.lengthPath)) fs.unlinkSync(fx.lengthPath);
      if (fs.existsSync(moved)) fs.renameSync(moved, fx.lengthPath);
      if (fs.existsSync(replacement)) fs.unlinkSync(replacement);
    }
  });

  test('genuine C1 handoff, pinned cold C2 mixed mutation, and idle cold bootstrap preserve both native families', async () => {
    const fx = await createV8Fixture();
    const authorityModule = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const cohort = fx.source.fileCohort;
    await cohort.appendCare(weightRequest(fx, 951));
    await cohort.appendCare(lengthRequest(fx, 952));
    const c1StageRoot = path.join(scratchRoot, 'v8-c1');
    const c1Candidate = await cohort.stageCareDelta({
      dbContext: fx.dbContext, fileContext: fx.fileContext, source: fx.source,
      parentVerifiedCut: null, ownedStagingRoot: c1StageRoot, verifiedSeed: fx.seedRef, authority: fx.authority
    });
    const c1 = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate: c1Candidate, parentVerifiedCut: null, stagingRoot: c1StageRoot });
    const seedProvenance = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed')
      .getSeedProvenance(fx.seedRef);
    const seedData = require('../tools/blue-whale/bw-c20-durable-admission/core-artifacts').parseStrict(
      fs.readFileSync(path.join(seedProvenance.stagingRoot, fx.seedRef.rel_path))
    );
    const bridged = await cohort.bridgeCareCut({
      authority: fx.authority, source: fx.source, dbContext: fx.dbContext, fileContext: fx.fileContext,
      verifiedCut: c1, candidate: c1Candidate, seedData, seedRef: fx.seedRef,
      controlRoot: path.join(scratchRoot, 'v8-bridge')
    });
    expect(bridged.controlView.sourceFileCursor.sequence).toBe('2');
    const c1Head = await cohort.commitCareHandoff({
      authority: fx.authority, enrollment: fx.enrollment, verifiedCut: c1,
      source: fx.source, stagingRoot: c1StageRoot, expectedHead: null
    });
    const signedV8 = authorityModule.readAuthenticatedProof({ authority: fx.authority, expectedTerrariumId: fx.terrariumId })
      .signedEnrollment.payload;
    expect(signedV8).toMatchObject({ contractVersion: 8, careWorkflows: ['weight_record', 'length_record'] });
    expect(cohort.cursor().sequence).toBe('2');
    cohort.close();

    const cold1 = await authorityModule.bootstrapCareComponent({
      authorityRoot: fx.authorityRoot, trustedPin: fx.trustedPin, expectedTerrariumId: fx.terrariumId
    });
    expect(cold1.authority.readHead().headSha256).toBe(c1Head.headSha256);
    expect(cold1.source.fileCohort.careCustody().current).toMatchObject({
      weight: { operationId: UUID(951) }, length: { operationId: UUID(952) }
    });
    await cold1.source.fileCohort.appendCare(weightRequest(cold1, 953, '2026-10-03'));
    await cold1.source.fileCohort.appendCare(lengthRequest(cold1, 954, '2026-10-03', '6.25', {
      measurement_type: 'total', source_unit: 'cm'
    }));
    const c2StageRoot = path.join(scratchRoot, 'v8-c2');
    const c2Candidate = await cold1.source.fileCohort.stageCareDelta({
      dbContext: cold1.dbContext, fileContext: cold1.fileContext, source: cold1.source,
      parentVerifiedCut: cold1.base, ownedStagingRoot: c2StageRoot, verifiedSeed: cold1.seedRef,
      authority: cold1.authority
    });
    const c2 = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate: c2Candidate, parentVerifiedCut: cold1.base, stagingRoot: c2StageRoot });
    const c2Head = await cold1.source.fileCohort.commitCareHandoff({
      authority: cold1.authority, enrollment: cold1.enrollment, verifiedCut: c2,
      source: cold1.source, session: cold1.session, stagingRoot: c2StageRoot,
      expectedHead: cold1.authority.readHead()
    });
    expect(c2Head.headSha256).not.toBe(c1Head.headSha256);
    cold1.close();

    const idle = await authorityModule.bootstrapCareComponent({
      authorityRoot: fx.authorityRoot, trustedPin: fx.trustedPin, expectedTerrariumId: fx.terrariumId
    });
    expect(idle.authority.readHead().headSha256).toBe(c2Head.headSha256);
    expect(idle.source.fileCohort.cursor().sequence).toBe('4');
    const custody = idle.source.fileCohort.careCustody();
    expect(custody.current.weight.operationId).toBe(UUID(953));
    expect(custody.current.length.operationId).toBe(UUID(954));
    expect(idle.careCustodyCosts.lockEvents.sourceTransactionsActive).toBe(0);
    expect(idle.careCustodyCosts.lockEvents.authorityTransactionsActive).toBe(0);
    idle.close();
  });

  test('signed v7 remains weight-only and unsupported care combinations refuse before source effects', async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-length-v7-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createEnrolledCareFixture({ scratchRoot, terrariumId: 'length-v7' });
    const stageRoot = path.join(scratchRoot, 'v7-proof-stage');
    const candidate = await fixture.source.fileCohort.stageCareDelta({
      dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
      parentVerifiedCut: null, ownedStagingRoot: stageRoot, verifiedSeed: fixture.seedRef, authority: fixture.authority
    });
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: stageRoot });
    await fixture.source.fileCohort.commitCareHandoff({
      authority: fixture.authority, enrollment: fixture.enrollment, verifiedCut,
      source: fixture.source, stagingRoot: stageRoot, expectedHead: null
    });
    const payload = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .readAuthenticatedProof({ authority: fixture.authority, expectedTerrariumId: fixture.terrariumId })
      .signedEnrollment.payload;
    expect(payload.contractVersion).toBe(7);
    expect(payload.enabledCohorts).not.toContain('care_length_append');
    const before = fs.readFileSync(fixture.ledgerPath);
    await expect(fixture.source.fileCohort.appendCare(lengthRequest(fixture, 961)))
      .rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'WORKFLOW_UNSUPPORTED' });
    expect(fs.readFileSync(fixture.ledgerPath)).toEqual(before);
    for (const option of ['continuityEnabled', 'birthEnabled', 'reservedPublication', 'recoveryEnabled', 'authOutboxEnabled']) {
      expect(() => computeSourceContractBindings({ careEnabled: true, lengthEnabled: true, [option]: true }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    }
  });
});
