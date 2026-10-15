'use strict';

// BW-C20 Phase 2A care authority regressions for the independent security review:
// F1 private-authority exposure, F2 history/source binding (foreign line, missing
// suffix, orphan suffix, handoff gate), F3 seed-bound initial history, F5 real
// lock-cadence pin. Every refusal is checked with unchanged source and history.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createEnrolledCareFixture, historyStoreFor, scopeKeyFor, careBody, UUID } = require('./helpers/bw-c20-care-fixtures');
const { createCareOperationRegistry } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care-operation');
const { createCareAuthorityProtocol } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-authority-protocol');
const { setCareTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');

const REF = id => expect.objectContaining({ code: id });

describe('BW-C20 Phase 2A care authority regressions', () => {
  let scratchRoot;
  let fixture;

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-authority-'));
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

  test('F1: the authority module exposes no binding/key/db/issuer surface', () => {
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    expect(authority.getCareProtocol).toBeUndefined();
    expect(typeof authority.executeCareAppend).toBe('function');
    expect(typeof authority.readCareCustody).toBe('function');
    expect(typeof authority.assertCareSettled).toBe('function');
    // No care export yields a binding/DB/key/allocation.
    const view = authority.readCareCustody(fixture.source.fileCohort);
    for (const record of [view.current, view.pending]) {
      if (record) {
        for (const forbidden of ['binding', 'inst', 'db', 'privateKey', 'allocation', 'enrollment', 'cap', 'cohort']) {
          expect(record[forbidden]).toBeUndefined();
        }
      }
    }
    const operation = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care-operation');
    expect(Object.keys(operation)).toEqual(['createCareOperationRegistry']);
  });

  test('F1: a foreign capability is refused by the registry and by a rebuilt protocol', () => {
    const registry = createCareOperationRegistry();
    expect(() => registry.lookup({})).toThrow(REF('FORGED_CARE_OPERATION_CAPABILITY'));
    expect(() => registry.lookup({ format: 'bw-c20-care-operation', version: 1 }))
      .toThrow(REF('FORGED_CARE_OPERATION_CAPABILITY'));

    const stubThrow = () => { throw Object.assign(new Error('unreachable'), { code: 'UNREACHABLE' }); };
    const rejectingTicketValidator = jest.fn(() => {
      throw Object.assign(new Error('deliberately rejecting ticket validator must not be called'), { code: 'UNREACHABLE_TICKET' });
    });
    const forged = createCareAuthorityProtocol({
      assertAuthorityInstance: stubThrow, assertEnrollmentCap: stubThrow,
      getPrivateAllocationRecord: stubThrow, operations: createCareOperationRegistry(),
      assertCohortTicket: rejectingTicketValidator
    });
    expect(() => forged.assertOperationBoundary({}, 'open')).toThrow(REF('FORGED_CARE_OPERATION_CAPABILITY'));
    expect(rejectingTicketValidator).not.toHaveBeenCalled();
  });

  test('F2 C: a foreign line appended to the source refuses before effects, residue unchanged', async () => {
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    const suffixesBefore = historyStoreFor(fixture).countSuffixes(scopeKey());
    fs.appendFileSync(fixture.ledgerPath, '{"foreign":"line"}\n');
    const tampered = fs.readFileSync(fixture.ledgerPath);
    await expect(append(301)).rejects.toMatchObject(REF('CARE_AUTHORITY_REFUSED'));
    // No further suffix was written and the tampered source is preserved verbatim.
    expect(historyStoreFor(fixture).countSuffixes(scopeKey())).toBe(suffixesBefore);
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), tampered)).toBe(0);
    expect(sourceBefore.length).toBeLessThan(tampered.length);
  });

  test('F2 D: a deleted trailing suffix refuses as missing history', async () => {
    await append(302, { date: '2026-10-02' });
    const dir = path.join(fixture.authorityRoot, 'care-history', scopeKey());
    fs.unlinkSync(path.join(dir, 'suffix-000000.bin'));
    fs.unlinkSync(path.join(dir, 'suffix-000000.manifest.json'));
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    await expect(append(303, { date: '2026-10-03' })).rejects.toMatchObject(REF('CARE_AUTHORITY_REFUSED'));
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), sourceBefore)).toBe(0);
  });

  test('F2 E: an orphan suffix beyond CURRENT refuses as orphan history', async () => {
    const store = historyStoreFor(fixture);
    const initial = fs.readFileSync(fixture.ledgerPath);
    const initialChain = store.readAll({ scopeKey: scopeKey() }).initial.manifest.chainHash;
    store.appendSuffix({
      scopeKey: scopeKey(), predecessorHash: initialChain, priorBytes: initial,
      suffixBytes: Buffer.from('{"orphan":1}\n')
    });
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    await expect(append(304, { date: '2026-10-02' })).rejects.toMatchObject(REF('CARE_AUTHORITY_REFUSED'));
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), sourceBefore)).toBe(0);
  });

  test('F2 handoff gate refuses a source-ahead history mismatch without effects', async () => {
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const cohort = fixture.source.fileCohort;
    expect(authority.assertCareSettled(cohort)).toBe(true);
    fs.appendFileSync(fixture.ledgerPath, '{"ahead":"line"}\n');
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    const suffixesBefore = historyStoreFor(fixture).countSuffixes(scopeKey());
    expect(() => authority.assertCareSettled(cohort)).toThrow(REF('CARE_AUTHORITY_REFUSED'));
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), sourceBefore)).toBe(0);
    expect(historyStoreFor(fixture).countSuffixes(scopeKey())).toBe(suffixesBefore);
  });

  test('F3: a source changed between seed capture and enrollment refuses enrollment', async () => {
    const root = path.join(scratchRoot, 'f3');
    await expect(createEnrolledCareFixture({
      scratchRoot: root, terrariumId: 'forest-1',
      beforeEnroll: ({ ledgerPath }) => { fs.appendFileSync(ledgerPath, '{"post-seed":"line"}\n'); }
    })).rejects.toMatchObject({ code: 'CARE_SOURCE_AHEAD_OF_SEED' });
    // No authority history was bound for the refused enrollment.
    expect(fs.existsSync(path.join(root, 'authority', 'care-history'))).toBe(false);
  });

  test('F5: a lock owner token changed mid-operation refuses the append', async () => {
    const cohort = fixture.source.fileCohort;
    const lockDir = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json.mutation-lock');
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    setCareTestFault(point => {
      if (point === 'before_prepare') {
        const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
        owner.token = 'forged-token';
        fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(owner));
      }
    });
    await expect(append(305)).rejects.toMatchObject(REF('CARE_AUTHORITY_REFUSED'));
    setCareTestFault(null);
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), sourceBefore)).toBe(0);
  });

  test('F5: a replaced lock directory mid-operation refuses the append', async () => {
    const cohort = fixture.source.fileCohort;
    const lockDir = path.join(fixture.fileFixture.roots.N, fixture.terrariumId, 'enclosure_baseline.json.mutation-lock');
    const sourceBefore = fs.readFileSync(fixture.ledgerPath);
    setCareTestFault(point => {
      if (point === 'before_prepare') {
        fs.rmSync(lockDir, { recursive: true, force: true });
        fs.mkdirSync(lockDir, { mode: 0o700 });
        fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ token: 'other', pid: 1 }));
      }
    });
    await expect(append(306)).rejects.toMatchObject(REF('CARE_AUTHORITY_REFUSED'));
    setCareTestFault(null);
    expect(Buffer.compare(fs.readFileSync(fixture.ledgerPath), sourceBefore)).toBe(0);
  });

  function careReq(n, date = '2026-10-02') {
    return {
      workflow: 'weight_record', terrariumId: fixture.terrariumId, residentId: fixture.residentActive,
      recordId: null, body: careBody({ operationId: UUID(n), contextEpoch: ctx(), date })
    };
  }

  test('N1: a caller-supplied journal and a direct authority call refuse before any native effect', async () => {
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const fx = fixture;
    const before = fs.readFileSync(fx.ledgerPath).length;
    const forged = {
      onPrepared: () => {},
      publish: () => ({ kind: 'care_append', sequence: '999', digest: 'f'.repeat(64), sourceRange: { to: '1' } })
    };
    // The third argument is not a public parameter: a caller-supplied journal is
    // ignored and the append refuses before any native effect.
    await expect(authority.executeCareAppend(fx.source.fileCohort, careReq(601), { journal: forged }))
      .rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_JOURNAL_UNREGISTERED' });
    // A direct call with no cohort-armed channel refuses before any native effect.
    await expect(authority.executeCareAppend(fx.source.fileCohort, careReq(602)))
      .rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_JOURNAL_UNREGISTERED' });

    expect(fs.readFileSync(fx.ledgerPath).length).toBe(before);
    expect(fx.source.fileCohort.careCustody()).toEqual({ current: null, pending: null });
    // No permanent block: the next genuine append still settles.
    const genuine = await fx.source.fileCohort.appendCare(careReq(603));
    expect(genuine.status).toBe('NATIVE_COMMITTED');
  });

  test('N1: a deleted last care publication while CURRENT references it refuses handoff and cold', async () => {
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const fx = fixture;
    const settled = await fx.source.fileCohort.appendCare(careReq(604));
    expect(settled.status).toBe('NATIVE_COMMITTED');
    expect(authority.assertCareSettled(fx.source.fileCohort)).toBe(true);

    // Delete the last (only) care publication line while CURRENT references it.
    const pubsPath = path.join(fx.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const lines = fs.readFileSync(pubsPath, 'utf8').trim().split('\n').filter(Boolean);
    const remaining = lines.filter(l => JSON.parse(l).kind !== 'care_append');
    fs.writeFileSync(pubsPath, remaining.length ? remaining.join('\n') + '\n' : '', { mode: 0o600 });

    expect(() => authority.assertCareSettled(fx.source.fileCohort))
      .toThrow(/Publication history rolled back or changed behind its durable tip|CARE_/);

    // Exercise cold rejection on a genuine sealed component (this fixture is an
    // enrollment-only unit and has no committed head for cold bootstrap).
    const coldRoot = path.join(scratchRoot, 'cold-publication-rollback');
    fs.mkdirSync(coldRoot, { mode: 0o700 });
    const worker = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
    const config = {
      care: true, terrariumId: 'forest-1', authorityRoot: path.join(coldRoot, 'authority'),
      dbDir: path.join(coldRoot, 'db'), filesRoot: path.join(coldRoot, 'files'),
      stagingRoot: path.join(coldRoot, 'staging'), controlRoot: path.join(coldRoot, 'control'),
      comparisonRoot: path.join(coldRoot, 'comparison'), simulated: true
    };
    const p1Config = path.join(coldRoot, 'p1.json');
    fs.writeFileSync(p1Config, JSON.stringify(config), { mode: 0o600 });
    const p1 = spawnSync(process.execPath, [worker, 'p1', p1Config], {
      cwd: coldRoot, encoding: 'utf8', timeout: 120000,
      env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR }
    });
    expect(p1.status).toBe(0);
    config.trustedPin = JSON.parse(p1.stdout.trim().split('\n').pop()).trustedPin;
    const coldPubsPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
    const coldLines = fs.readFileSync(coldPubsPath, 'utf8').trim().split('\n').filter(Boolean);
    const coldRemaining = coldLines.filter(l => JSON.parse(l).kind !== 'care_append');
    fs.writeFileSync(coldPubsPath, coldRemaining.join('\n') + '\n', { mode: 0o600 });

    const inspectFile = path.join(coldRoot, 'care-publication-rollback.json');
    fs.writeFileSync(inspectFile, JSON.stringify({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: config.terrariumId
    }), { mode: 0o600 });
    const cold = spawnSync(process.execPath, [worker, 'care-inspect', inspectFile], {
      cwd: coldRoot, encoding: 'utf8', timeout: 120000,
      env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR }
    });
    expect(cold.status).toBe(0);
    const coldState = JSON.parse(cold.stdout.trim().split('\n').pop());
    expect(coldState).toMatchObject({
      blockedCode: 'CARE_AUTHORITY_REFUSED',
      blockedReason: 'PUBLICATION_TIP_LOG_MISMATCH'
    });
  });

  test('N2: the public rebind export is gone and an unbound/source-ahead cohort refuses', () => {
    const authority = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    expect(authority.rebindCareCustody).toBeUndefined();
    expect(authority.bootstrapCareCustody).toBeUndefined();

    // An unbound care-enabled cohort refuses at the handoff gate.
    const raw = createPilotFileFixture({ root: path.join(scratchRoot, 'raw2'), terrariumId: 'forest-1', historyRows: 0, careEnabled: true });
    try {
      expect(() => authority.assertCareSettled(raw.cohort)).toThrow(REF('CARE_AUTHORITY_REFUSED'));
    } finally {
      raw.cleanup();
    }

    // Source-ahead on the bound cohort refuses without effects.
    const fx = fixture;
    fs.appendFileSync(fx.ledgerPath, '{"ahead":"line"}\n');
    const sourceBefore = fs.readFileSync(fx.ledgerPath);
    expect(() => authority.assertCareSettled(fx.source.fileCohort)).toThrow(REF('CARE_AUTHORITY_REFUSED'));
    expect(Buffer.compare(fs.readFileSync(fx.ledgerPath), sourceBefore)).toBe(0);
  });

  test('stage and authenticated capture refuse a source-ahead care ledger before output effects', async () => {
    const fx = fixture;
    fs.appendFileSync(fx.ledgerPath, '{"foreign":"stage-capture"}\n');
    const sourceBefore = fs.readFileSync(fx.ledgerPath);
    const stageRoot = path.join(scratchRoot, 'stage-care-ahead');
    const captureRoot = path.join(scratchRoot, 'capture-care-ahead');

    await expect(fx.source.fileCohort.stageCareDelta({
      dbContext: fx.dbContext, fileContext: fx.fileContext, source: fx.source,
      parentVerifiedCut: null, ownedStagingRoot: stageRoot, verifiedSeed: fx.seedRef
    })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED' });
    expect(fs.existsSync(stageRoot)).toBe(false);

    await expect(fx.source.fileCohort.captureCareSeed({
      db: fx.dbFixture.db, dbContext: fx.dbContext, fileContext: fx.fileContext,
      source: fx.source, stagingRoot: captureRoot
    })).rejects.toMatchObject({ code: 'CARE_AUTHORITY_REFUSED' });
    expect(fs.existsSync(captureRoot)).toBe(false);
    expect(Buffer.compare(fs.readFileSync(fx.ledgerPath), sourceBefore)).toBe(0);
  });
});
