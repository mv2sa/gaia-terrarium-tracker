'use strict';

// BW-C20 Phase 2A care integrity: immutable raw history chain, pending/uncertain
// refusal with preserved residue, and allocation-pair refusals. Faults are
// injected at real native boundary points through a test-only seam; no authority
// receipt, owner or witness is fabricated.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEnrolledCareFixture, historyStoreFor, scopeKeyFor, careBody, UUID, sha256Hex } = require('./helpers/bw-c20-care-fixtures');
const { setCareTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createDurableAtomicWriter } = require('../lib/occupancy-persistence');

const REF = id => expect.objectContaining({ code: id });

describe('BW-C20 Phase 2A care integrity', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-integrity-'));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createEnrolledCareFixture({ scratchRoot, terrariumId: 'forest-1' });
  });

  afterEach(() => {
    setCareTestFault(null);
    if (fixture) fixture.cleanup();
  });

  function ctx() {
    return fixture.fileFixture.registry.contexts[fixture.terrariumId];
  }

  function scopeKey() {
    return scopeKeyFor(fixture.terrariumId, fixture.ledgerPath);
  }

  async function append(n, { date = '2026-10-02' } = {}) {
    return fixture.source.fileCohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(n), contextEpoch: ctx(), date })
    });
  }

  test('immutable initial + suffix objects chain into the exact current ledger', async () => {
    const store = historyStoreFor(fixture);
    await append(201, { date: '2026-10-02' });
    await append(202, { date: '2026-10-03' });
    const chain = store.verifyChain({ scopeKey: scopeKey() });
    expect(chain.suffixCount).toBe(2);
    const history = store.readAll({ scopeKey: scopeKey() });
    const reconstructed = Buffer.concat([history.initial.bytes, ...history.suffixes.map(s => s.bytes)]);
    expect(reconstructed.equals(fs.readFileSync(fixture.ledgerPath))).toBe(true);
    // Cumulative chain: each suffix predecessor is the previous cumulative hash.
    expect(history.suffixes[0].manifest.predecessorHash).toBe(history.initial.manifest.chainHash);
    expect(history.suffixes[1].manifest.predecessorHash).toBe(history.suffixes[0].manifest.chainHash);
    expect(chain.fullHash).toBe(history.suffixes[1].manifest.chainHash);
    expect(chain.fullHash).toBe(sha256Hex(fs.readFileSync(fixture.ledgerPath)));
  });

  test('a tampered immutable suffix object is detected and never reseeded', async () => {
    const store = historyStoreFor(fixture);
    await append(203, { date: '2026-10-02' });
    const suffix = path.join(fixture.authorityRoot, 'care-history', scopeKey(), 'suffix-000000.bin');
    const bytes = fs.readFileSync(suffix);
    fs.writeFileSync(suffix, Buffer.concat([bytes, Buffer.from('x')]), { mode: 0o600 });
    expect(() => store.verifyChain({ scopeKey: scopeKey() })).toThrow(REF('CARE_HISTORY_REFUSED'));
  });

  test('a missing immutable initial object cannot be reseeded from the current source', async () => {
    const store = historyStoreFor(fixture);
    const initial = path.join(fixture.authorityRoot, 'care-history', scopeKey(), 'initial.bin');
    fs.unlinkSync(initial);
    const current = fs.readFileSync(fixture.ledgerPath);
    expect(() => store.ensureInitial({ scopeKey: scopeKey(), bytes: current, context: {} }))
      .toThrow(REF('CARE_HISTORY_REFUSED'));
  });

  test('replay writes no immutable suffix and no custody mutation', async () => {
    const store = historyStoreFor(fixture);
    const request = {
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(204), contextEpoch: ctx(), date: '2026-10-02' })
    };
    await fixture.source.fileCohort.appendCare(request);
    const suffixesAfterFirst = store.countSuffixes(scopeKey());
    await fixture.source.fileCohort.appendCare(request);
    expect(store.countSuffixes(scopeKey())).toBe(suffixesAfterFirst);
  });

  test.each([
    ['after_prepared', 0],
    ['after_file_sync', null],
    ['after_parent_sync', null]
  ])('an injected %s fault leaves pending custody, preserved residue, and refuses further appends', async (point) => {
    const cohort = fixture.source.fileCohort;
    const store = historyStoreFor(fixture);
    const before = fs.readFileSync(fixture.ledgerPath);

    setCareTestFault(p => { if (p === point) throw new Error(`injected ${point}`); });
    await expect(append(210, { date: '2026-10-04' })).rejects.toThrow(/injected/);
    setCareTestFault(null);

    const after = fs.readFileSync(fixture.ledgerPath);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    if (point === 'after_prepared') expect(after.length).toBe(before.length);
    expect(store.countSuffixes(scopeKey())).toBe(1);

    const custody = cohort.careCustody();
    expect(custody.pending.phase).toBe('PREPARED');

    // The prepared care intent blocks any further append (explicit recovery needed).
    await expect(append(211, { date: '2026-10-05' })).rejects.toMatchObject({
      code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), after)).toBe(0);
  });

  test('a missing care source refuses as a source-pair refusal with unchanged residue', async () => {
    const before = fs.readFileSync(fixture.ledgerPath);
    const moved = `${fixture.ledgerPath}.moved`;
    fs.renameSync(fixture.ledgerPath, moved);
    try {
      await expect(append(220, { date: '2026-10-06' })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'SOURCE_MISSING' });
    } finally {
      fs.renameSync(moved, fixture.ledgerPath);
    }
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), before)).toBe(0);
  });

  test('a third hardlink to the care inode refuses as a source-pair refusal', async () => {
    const third = `${fixture.ledgerPath}.third`;
    fs.linkSync(fixture.ledgerPath, third);
    try {
      await expect(append(221, { date: '2026-10-06' })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'SOURCE_PAIR_UNSAFE' });
    } finally {
      fs.unlinkSync(third);
    }
  });

  test('replacing the retained allocation name refuses as a source-pair refusal', async () => {
    const allocations = path.join(fixture.authorityRoot, 'allocations');
    const retained = fs.readdirSync(allocations).find(name => name.includes('-care-'));
    expect(retained).toBeTruthy();
    const retainedPath = path.join(allocations, retained);
    fs.unlinkSync(retainedPath);
    fs.writeFileSync(retainedPath, Buffer.from('replacement\n'), { mode: 0o600 });
    await expect(append(222, { date: '2026-10-06' })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'SOURCE_PAIR_UNSAFE' });
  });

  test('the persisted current custody record is a NATIVE_COMMITTED state', async () => {
    await append(230, { date: '2026-10-02' });
    const custody = fixture.source.fileCohort.careCustody();
    expect(custody.pending).toBeNull();
    expect(custody.current.phase).toBe('NATIVE_COMMITTED');
    expect(custody.current.bytesWritten).toBeGreaterThan(0);
  });

  test('F6: a genuine pending lifecycle journal refuses care without auto-repair or source/history/publication effects', async () => {
    const baselineJsonFile = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json');
    const baselineFile = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.txt');
    const baselineBefore = fs.readFileSync(baselineJsonFile);
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    const pubPath = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const pubsBefore = fs.existsSync(pubPath) ? fs.readFileSync(pubPath) : Buffer.alloc(0);
    const historyBefore = historyStoreFor(fixture).readAll({ scopeKey: scopeKey() });
    const originalHistory = Buffer.concat([historyBefore.initial.bytes, ...historyBefore.suffixes.map(s => s.bytes)]);
    const durableWriter = createDurableAtomicWriter({ fs });
    const lifecycle = createResidentLifecycleService({
      fs,
      now: () => new Date('2026-10-11T12:00:00.000Z'),
      generateBaselineMarkdown: () => '# generated fixture\n',
      writer(file, value) {
        if (file === baselineJsonFile) throw new Error('injected baseline commit boundary');
        return durableWriter(file, value);
      }
    });
    const baseline = JSON.parse(baselineBefore.toString('utf8'));
    const paths = {
      terrariumId: fixture.terrariumId,
      terrarium: { id: fixture.terrariumId },
      baselineJsonFile,
      baselineFile,
      restoreStagingDir: path.join(path.dirname(fixture.fileFixture.roots.N), 'backup-restore-staging')
    };

    await expect(lifecycle.operate({
      tPaths: paths,
      operation: 'archive',
      body: {
        operation_id: UUID(701), expected_context_epoch: baseline.context_epoch,
        resident_id: fixture.residentActive, reason: 'rehomed'
      }
    })).rejects.toThrow('injected baseline commit boundary');
    expect(lifecycle.hasPendingRepair(paths)).toBe(true);
    const lifecycleDir = `${baselineJsonFile}.lifecycle-journals`;
    const journalPath = path.join(lifecycleDir, `${UUID(701)}.json`);
    const journalBefore = fs.readFileSync(journalPath);

    await expect(fixture.source.fileCohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(702), contextEpoch: ctx(), date: '2026-10-02' })
    })).rejects.toMatchObject({ code: 'WEIGHT_CARE_REPAIR_PENDING' });

    expect(Buffer.compare(fs.readFileSync(baselineJsonFile), baselineBefore)).toBe(0);
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), sourceBefore)).toBe(0);
    expect(Buffer.compare(fs.readFileSync(journalPath), journalBefore)).toBe(0);
    expect(fs.existsSync(pubPath) ? fs.readFileSync(pubPath) : Buffer.alloc(0)).toEqual(pubsBefore);
    const historyAfter = historyStoreFor(fixture).readAll({ scopeKey: scopeKey() });
    expect(Buffer.concat([historyAfter.initial.bytes, ...historyAfter.suffixes.map(s => s.bytes)])).toEqual(originalHistory);
  });

  test.each([
    ['restore-repair journal', ({ paths }) => {
      const lifecycle = createResidentLifecycleService({ fs });
      const targetBytes = fs.readFileSync(paths.baselineJsonFile);
      lifecycle.prepareRestoreRepairLocked(paths, {
        targetBytes, expectedRegistry: null, targetRegistry: null
      });
    }, 'WEIGHT_CARE_REPAIR_PENDING'],
    ['regeneration marker', ({ paths }) => fs.writeFileSync(`${paths.baselineFile}.regeneration-required`, 'native marker\n', { mode: 0o600 }), 'WEIGHT_CARE_REGENERATION_PENDING'],
    ['global restore lock', ({ paths }) => {
      fs.mkdirSync(paths.restoreStagingDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(paths.restoreStagingDir, 'restore.lock'), JSON.stringify({ jobId: 'fixture-pending' }), { mode: 0o600 });
    }, 'WEIGHT_RESTORE_BLOCKED'],
    ['malformed authority', ({ paths }) => fs.writeFileSync(paths.baselineJsonFile, '{bad json\n', { mode: 0o600 }), 'LIFECYCLE_AUTHORITY_UNAVAILABLE']
  ])('F6: %s state refuses without changing its marker', async (_label, setup, expectedCode) => {
    const baselineJsonFile = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json');
    const baselineFile = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.txt');
    const paths = {
      terrariumId: fixture.terrariumId, baselineJsonFile, baselineFile,
      restoreStagingDir: path.join(path.dirname(fixture.fileFixture.roots.N), 'backup-restore-staging')
    };
    setup({ paths });
    const markerPath = expectedCode === 'WEIGHT_CARE_REPAIR_PENDING'
      ? path.join(`${baselineJsonFile}.restore-repair-journals`, `${fixture.terrariumId}.json`)
        : expectedCode === 'WEIGHT_CARE_REGENERATION_PENDING' ? `${baselineFile}.regeneration-required`
          : expectedCode === 'WEIGHT_CARE_RESTORE_LOCKED' ? path.join(paths.restoreStagingDir, 'restore.lock') : baselineJsonFile;
    const markerBefore = fs.readFileSync(markerPath);
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    const pubPath = path.join(fixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const pubsBefore = fs.existsSync(pubPath) ? fs.readFileSync(pubPath) : Buffer.alloc(0);
    await expect(fixture.source.fileCohort.appendCare({
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(710), contextEpoch: ctx(), date: '2026-10-02' })
    })).rejects.toMatchObject({ code: expectedCode });
    expect(Buffer.compare(fs.readFileSync(markerPath), markerBefore)).toBe(0);
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), sourceBefore)).toBe(0);
    expect(fs.existsSync(pubPath) ? fs.readFileSync(pubPath) : Buffer.alloc(0)).toEqual(pubsBefore);
  });
});
