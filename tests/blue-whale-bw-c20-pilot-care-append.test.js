'use strict';

// BW-C20 Phase 2A native care append: the observable weight_record path through
// the genuine enrolled cohort API. Every append drives the ACTUAL native weight
// service and native anchor through the operation-local care FS adapter under the
// real baseline mutation lock; replay/correction/conflict use the real native
// semantics. No owner, witness, receipt or native writer is fabricated.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEnrolledCareFixture, historyStoreFor, scopeKeyFor, careBody, UUID, sha256Hex } = require('./helpers/bw-c20-care-fixtures');
const { getSeedProvenance } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');

const REF = id => expect.objectContaining({ code: id });

describe('BW-C20 Phase 2A native care append', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-append-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createEnrolledCareFixture({ scratchRoot, terrariumId: 'forest-1' });
  });

  afterEach(() => {
    if (fixture) fixture.cleanup();
  });

  function ctx() {
    return fixture.fileFixture.registry.contexts[fixture.terrariumId];
  }

  test('generates the native ledger BEFORE enrollment and enrolls its exact seed bytes', () => {
    expect(fs.existsSync(fixture.ledgerPath)).toBe(true);
    const initial = fs.readFileSync(fixture.ledgerPath);
    expect(initial.length).toBeGreaterThan(0);
    expect(initial[initial.length - 1]).toBe(0x0a);

    // The seed captured the native ledger as a care projection before enrollment.
    const provenance = getSeedProvenance(fixture.seedRef);
    const careProjection = provenance.projections.find(p => p.category === 'care');
    expect(careProjection).toBeTruthy();
    expect(careProjection.root).toBe('N');
    expect(careProjection.path).toBe(`${fixture.terrariumId}/care/resident-weights.jsonl`);
    expect(careProjection.projection.from).toBe('0');
    expect(careProjection.projection.supersedesEof).toBeNull();
    expect(Buffer.from(careProjection.bytes, 'base64').equals(initial)).toBe(true);

    // Immutable initial history was captured from the seed bytes outside the
    // mutable roots.
    const scopeKey = scopeKeyFor(fixture.terrariumId, fixture.ledgerPath);
    const store = historyStoreFor(fixture);
    const history = store.readAll({ scopeKey });
    expect(history.initial.bytes.equals(initial)).toBe(true);
    expect(history.initial.manifest.bytesHash).toBe(sha256Hex(initial));
    expect(history.suffixes.length).toBe(0);
    expect(fs.existsSync(path.join(fixture.authorityRoot, 'care-history'))).toBe(true);
  });

  test('native weight_record append reaches NATIVE_COMMITTED with exact immutable suffix history', async () => {
    const cohort = fixture.source.fileCohort;
    const before = fs.readFileSync(fixture.ledgerPath);
    const opId = UUID(101);
    const result = await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: opId, contextEpoch: ctx(), value: '525', date: '2026-10-02' })
    });

    expect(result.status).toBe('NATIVE_COMMITTED');
    expect(result.replayed).toBe(false);
    expect(result.custody.phase).toBe('NATIVE_COMMITTED');
    expect(result.custody.tipHash).toMatch(/^[0-9a-f]{64}$/);
    // F4: NATIVE_COMMITTED is now the durable cohort-publication state.
    expect(result.custody.publicationSequence).toBe('1');
    expect(result.custody.publicationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(cohort.cursor().sequence).toBe('1');
    expect(cohort.cursor().digest).toBe(result.custody.publicationDigest);

    const after = fs.readFileSync(fixture.ledgerPath);
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);

    const appended = after.subarray(before.length);
    expect(appended[appended.length - 1]).toBe(0x0a);
    const event = JSON.parse(appended.toString('utf8').trim());
    expect(event).toMatchObject({
      version: 2, type: 'resident_weight', record_id: opId,
      terrarium_id: fixture.terrariumId, resident_id: fixture.residentActive, corrects: null
    });
    expect(event.context_epoch).toBe(ctx());
    expect(event.actor).toEqual({ kind: 'local', label: 'generated-pilot' });

    const custodyState = cohort.careCustody();
    expect(custodyState.pending).toBeNull();
    expect(custodyState.current.phase).toBe('NATIVE_COMMITTED');
    expect(custodyState.current.operationId).toBe(opId);
  });

  test('native-care per-operation meter accounts full-ledger reads/hashes separately from suffix writes', async () => {
    const cohort = fixture.source.fileCohort;
    const initialBytes = fs.readFileSync(fixture.ledgerPath).length;
    const first = await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(121), contextEpoch: ctx(), date: '2026-10-02' })
    });
    const firstEventBytes = fs.readFileSync(fixture.ledgerPath).length - initialBytes;
    const firstMeter = cohort.costCounters.nativeCare;
    expect(firstMeter).toBeTruthy();
    expect(firstMeter.ledgerReadBytes).toBeGreaterThanOrEqual(initialBytes);
    expect(firstMeter.ledgerHashBytes).toBeGreaterThanOrEqual(initialBytes);
    expect(firstMeter.readSyncBytes).toBe(firstMeter.ledgerReadBytes);
    expect(firstMeter.nativeBufferBytes).toBe(firstEventBytes);
    expect(firstMeter.writeSyncBytes).toBe(firstEventBytes);
    expect(firstMeter.writeBytes).toBe(firstEventBytes);
    expect(firstMeter.fileFsyncCount).toBe(1);
    expect(firstMeter.parentFsyncCount).toBe(1);
    expect(firstMeter.postNativeReadBytes).toBeGreaterThanOrEqual(initialBytes + firstEventBytes);
    expect(first.custody.publicationSequence).toBe('1');

    const beforeReplay = fs.readFileSync(fixture.ledgerPath).length;
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(121), contextEpoch: ctx(), date: '2026-10-02' })
    });
    const replayMeter = cohort.costCounters.nativeCare;
    expect(fs.readFileSync(fixture.ledgerPath).length).toBe(beforeReplay);
    expect(replayMeter.ledgerReadBytes).toBeGreaterThanOrEqual(beforeReplay);
    expect(replayMeter.ledgerHashBytes).toBeGreaterThanOrEqual(beforeReplay);
    expect(replayMeter.readSyncBytes).toBe(replayMeter.ledgerReadBytes);
    expect(replayMeter.nativeBufferBytes).toBe(0);
    expect(replayMeter.writeSyncBytes).toBe(0);
    expect(replayMeter.writeBytes).toBe(0);
    expect(replayMeter.fileFsyncCount).toBe(0);
    expect(replayMeter.parentFsyncCount).toBe(0);

    const beforeCorrection = fs.readFileSync(fixture.ledgerPath).length;
    const correction = await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: UUID(121), body: careBody({ operationId: UUID(122), contextEpoch: ctx(), date: '2026-10-02', value: '521' })
    });
    const correctedSize = fs.readFileSync(fixture.ledgerPath).length;
    const correctionMeter = cohort.costCounters.nativeCare;
    expect(correction.status).toBe('NATIVE_COMMITTED');
    expect(correctionMeter.ledgerReadBytes).toBeGreaterThanOrEqual(beforeCorrection);
    expect(correctionMeter.ledgerHashBytes).toBeGreaterThanOrEqual(beforeCorrection);
    expect(correctionMeter.nativeBufferBytes).toBe(correctedSize - beforeCorrection);
    expect(correctionMeter.writeBytes).toBe(correctedSize - beforeCorrection);
    expect(correctionMeter.fileFsyncCount).toBe(1);
    expect(correctionMeter.parentFsyncCount).toBe(1);
  });

  test('the sanitized custody view exposes only phase/operationId/bytes', async () => {
    const cohort = fixture.source.fileCohort;
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(120), contextEpoch: ctx(), date: '2026-10-02' })
    });
    const view = cohort.careCustody();
    expect(Object.keys(view).sort()).toEqual(['current', 'pending']);
    expect(Object.keys(view.current).sort()).toEqual(['bytesWritten', 'operationId', 'phase']);
  });

  test('replay invokes the native record and returns replayed with ZERO new effects', async () => {
    const cohort = fixture.source.fileCohort;
    const opId = UUID(102);
    const request = {
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: opId, contextEpoch: ctx(), value: '530', date: '2026-10-03' })
    };
    const first = await cohort.appendCare(request);
    expect(first.status).toBe('NATIVE_COMMITTED');
    const afterFirst = fs.readFileSync(fixture.ledgerPath);
    const custodyAfterFirst = JSON.stringify(cohort.careCustody());

    const replay = await cohort.appendCare(request);
    expect(replay.status).toBe('REPLAYED');
    expect(replay.replayed).toBe(true);
    expect(replay.custody).toBeUndefined();
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), afterFirst)).toBe(0);
    expect(JSON.stringify(cohort.careCustody())).toBe(custodyAfterFirst);
  });

  test('correction validates the real prior native record and appends', async () => {
    const cohort = fixture.source.fileCohort;
    const opId = UUID(103);
    const corrId = UUID(104);
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: opId, contextEpoch: ctx(), value: '540', date: '2026-10-04' })
    });
    const before = fs.readFileSync(fixture.ledgerPath);
    const corr = await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: opId, body: careBody({ operationId: corrId, contextEpoch: ctx(), value: '541', date: '2026-10-04' })
    });
    expect(corr.status).toBe('NATIVE_COMMITTED');
    const after = fs.readFileSync(fixture.ledgerPath);
    const event = JSON.parse(after.subarray(before.length).toString('utf8').trim());
    expect(event.record_id).toBe(corrId);
    expect(event.corrects).toBe(opId);
  });

  test('a correction referencing an unknown prior record refuses', async () => {
    const cohort = fixture.source.fileCohort;
    const before = fs.readFileSync(fixture.ledgerPath);
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: UUID(999), body: careBody({ operationId: UUID(105), contextEpoch: ctx(), date: '2026-10-05' })
    })).rejects.toMatchObject(REF('WEIGHT_CORRECTION_CONFLICT'));
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), before)).toBe(0);
  });

  test('a conflicting operation_id with different content refuses with unchanged residue', async () => {
    const cohort = fixture.source.fileCohort;
    const opId = UUID(106);
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: opId, contextEpoch: ctx(), value: '550', date: '2026-10-06' })
    });
    const before = fs.readFileSync(fixture.ledgerPath);
    const custodyBefore = JSON.stringify(cohort.careCustody());
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: opId, contextEpoch: ctx(), value: '551', date: '2026-10-06' })
    })).rejects.toMatchObject(REF('WEIGHT_OPERATION_CONFLICT'));
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), before)).toBe(0);
    expect(JSON.stringify(cohort.careCustody())).toBe(custodyBefore);
  });

  test('same-day second measurement refuses as a native date conflict', async () => {
    const cohort = fixture.source.fileCohort;
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(107), contextEpoch: ctx(), date: '2026-10-07' })
    });
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(108), contextEpoch: ctx(), date: '2026-10-07' })
    })).rejects.toMatchObject(REF('WEIGHT_DATE_CONFLICT'));
  });

  test('epoch mismatch and unsupported workflow refuse before effects', async () => {
    const cohort = fixture.source.fileCohort;
    const before = fs.readFileSync(fixture.ledgerPath);
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(109), contextEpoch: 'f'.repeat(64), date: '2026-10-08' })
    })).rejects.toMatchObject(REF('WEIGHT_EPOCH_CONFLICT'));
    await expect(cohort.appendCare({
      workflow: 'weight_length', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(110), contextEpoch: ctx(), date: '2026-10-08' })
    })).rejects.toMatchObject(REF('CARE_AUTHORITY_REFUSED'));
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), before)).toBe(0);
  });

  test('arbitrary explicit unknown terrarium and unknown resident refuse', async () => {
    const cohort = fixture.source.fileCohort;
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: 'unknown-forest-999', residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(111), contextEpoch: ctx(), date: '2026-10-09' })
    })).rejects.toMatchObject({ code: 'UNKNOWN_TERRARIUM' });
    await expect(cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: 'resident-absent-xyz',
      recordId: null, body: careBody({ operationId: UUID(112), contextEpoch: ctx(), date: '2026-10-09' })
    })).rejects.toMatchObject(REF('WEIGHT_RESIDENT_NOT_FOUND'));
  });

  test('a care-enabled but unenrolled cohort cannot mint care authority', async () => {
    const raw = createPilotFileFixture({ root: path.join(scratchRoot, 'raw'), terrariumId: 'forest-1', historyRows: 0, careEnabled: true });
    try {
      expect(raw.cohort.careCustody()).toBeNull();
      await expect(raw.cohort.appendCare({
        workflow: 'weight_record', terrariumId: 'forest-1', residentId: raw.residentActive,
        recordId: null, body: careBody({ operationId: UUID(113), contextEpoch: '0'.repeat(64), date: '2026-10-09' })
      })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED' });
    } finally {
      raw.cleanup();
    }
  });

  test('a default (care-disabled) cohort still refuses care exactly as before', () => {
    const plain = createPilotFileFixture({ root: path.join(scratchRoot, 'plain'), terrariumId: 'forest-1', historyRows: 0 });
    try {
      expect(plain.cohort.contextEvidence.supportedPositiveCohorts).toEqual(['observation_append', 'profile_put', 'profile_delete']);
      expect(plain.cohort.contextEvidence.blockedFileWorkflows).toContain('care');
      expect(() => plain.cohort.appendCare()).toThrow('Workflow "care" is blocked');
    } finally {
      plain.cleanup();
    }
  });

  test('supports an arbitrary explicit terrarium identifier with no closed list', async () => {
    const other = await createEnrolledCareFixture({ scratchRoot: path.join(scratchRoot, 'other'), terrariumId: 'canopy-9' });
    try {
      const epoch = other.fileFixture.registry.contexts['canopy-9'];
      const res = await other.source.fileCohort.appendCare({
        workflow: 'weight_record', terrariumId: 'canopy-9', residentId: other.residentActive,
        recordId: null, body: careBody({ operationId: UUID(115), contextEpoch: epoch, date: '2026-10-02' })
      });
      expect(res.status).toBe('NATIVE_COMMITTED');
      expect(res.record.terrarium_id).toBe('canopy-9');
      expect(fs.readFileSync(other.ledgerPath).length).toBeGreaterThan(0);
    } finally {
      other.cleanup();
    }
  });

  test('the real baseline mutation lock is released after a completed append', async () => {
    const cohort = fixture.source.fileCohort;
    const lockDir = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json.mutation-lock');
    await cohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(114), contextEpoch: ctx(), date: '2026-10-10' })
    });
    expect(fs.existsSync(lockDir)).toBe(false);
  });
});
