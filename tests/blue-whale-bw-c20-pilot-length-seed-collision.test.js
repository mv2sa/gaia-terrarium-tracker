'use strict';

// Red regression witnesses for the unclaimed UUID collision between genuine
// pre-enrollment native weight/length seed events and later cross-family writes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createEnrolledLengthFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-fixtures');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { provisionFixtureAuthority } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { generateInitialCareLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { generateInitialLengthLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');
const { getSeedProvenance } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const { createCostProfileService } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');

const TID = 'length-seed-collision';
const id = suffix => `00000000-0000-4000-8000-00000000${suffix}`;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const collisionRefusal = expect.objectContaining({
  code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT'
});

describe('BW-C20 seed-time mixed-care operation-id collision regression', () => {
  let root;
  let fixture;

  afterEach(() => {
    try { fixture?.cleanup(); } catch (_) {}
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    fixture = null;
    root = null;
  });

  function contextEpoch(sourceFixture) {
    return sourceFixture.fileFixture.registry.contexts[sourceFixture.terrariumId];
  }

  function ledgerPaths(sourceFixture) {
    return { weight: sourceFixture.weightPath, length: sourceFixture.lengthPath };
  }

  function custodySnapshot(sourceFixture, cohort, authority) {
    const paths = ledgerPaths(sourceFixture);
    const store = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-history')
      .createCareHistoryStore({ root: path.join(sourceFixture.authorityRoot, 'care-history') });
    const histories = {};
    for (const [family, file] of Object.entries(paths)) {
      const scopeKey = `${sourceFixture.terrariumId}__${sha256(Buffer.from(file, 'utf8'))}`;
      const history = store.readAll({ scopeKey });
      histories[family] = {
        suffixCount: history.suffixes.length,
        reconstructed: Buffer.concat([history.initial.bytes, ...history.suffixes.map(row => row.bytes)])
      };
    }
    return {
      raw: { weight: fs.readFileSync(paths.weight), length: fs.readFileSync(paths.length) },
      histories, current: cohort.careCustody()?.current ?? null,
      pending: cohort.careCustody()?.pending ?? null,
      cursor: cohort.cursor(), head: authority.readHead()
    };
  }

  function expectSnapshotUnchanged(before, after) {
    expect(after.raw).toEqual(before.raw);
    expect(after.histories.weight).toEqual(before.histories.weight);
    expect(after.histories.length).toEqual(before.histories.length);
    expect(after.current).toEqual(before.current);
    expect(after.pending).toEqual(before.pending);
    expect(after.cursor).toEqual(before.cursor);
    expect(after.head).toEqual(before.head);
  }

  function snapshotTree(directory) {
    const result = {};
    const walk = (current, relative = '') => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        const full = path.join(current, entry.name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) result[rel] = { symlink: fs.readlinkSync(full) };
        else if (entry.isDirectory()) { result[`${rel}/`] = 'directory'; walk(full, rel); }
        else if (entry.isFile()) result[rel] = fs.readFileSync(full);
        else result[rel] = `other:${stat.mode}`;
      }
    };
    walk(directory);
    return result;
  }

  function publicMutationSnapshot(sourceFixture, cohort, authority) {
    const pubs = path.join(sourceFixture.fileFixture.journalRoot, 'publications', 'publications.jsonl');
    const intents = path.join(sourceFixture.fileFixture.journalRoot, 'intents');
    return {
      custody: custodySnapshot(sourceFixture, cohort, authority),
      nFiles: snapshotTree(sourceFixture.fileFixture.roots.N),
      rFiles: snapshotTree(sourceFixture.fileFixture.roots.R),
      publications: fs.readFileSync(pubs),
      intents: snapshotTree(intents)
    };
  }

  function expectPublicMutationUnchanged(before, after) {
    expectSnapshotUnchanged(before.custody, after.custody);
    expect(after.nFiles).toEqual(before.nFiles);
    expect(after.rFiles).toEqual(before.rFiles);
    expect(after.publications).toEqual(before.publications);
    expect(after.intents).toEqual(before.intents);
  }

  test.each([
    ['weight seed UUID reused by length workflow', 'length_record', 'c801'],
    ['length seed UUID reused by weight workflow', 'weight_record', 'c802']
  ])('%s refuses without source, history, cursor, custody, or head changes', async (_label, workflow, seedSuffix) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-seed-collision-'));
    fs.chmodSync(root, 0o700);
    fixture = await createEnrolledLengthFixture({ scratchRoot: root, terrariumId: TID });
    const cohort = fixture.source.fileCohort;
    const before = custodySnapshot(fixture, cohort, fixture.authority);
    const reused = id(seedSuffix);
    const request = workflow === 'length_record'
      ? { workflow, terrariumId: TID, residentId: fixture.residentActive, recordId: null,
        body: { operation_id: reused, context_epoch: contextEpoch(fixture), measurement_type: 'total',
          measurement_label: null, source_value: '5.0', source_unit: 'cm', measured_date: '2026-10-02' } }
      : { workflow, terrariumId: TID, residentId: fixture.residentActive, recordId: null,
        body: { operation_id: reused, context_epoch: contextEpoch(fixture), source_value: '525',
          source_unit: 'g', measured_date: '2026-10-02' } };
    await expect(cohort.appendCare(request)).rejects.toMatchObject(collisionRefusal);
    expectSnapshotUnchanged(before, custodySnapshot(fixture, cohort, fixture.authority));
  });

  test.each([
    ['weight seed UUID reused by length workflow after cold rebind', 'length_record', 'c801'],
    ['length seed UUID reused by weight workflow after cold rebind', 'weight_record', 'c802']
  ])('%s is checked against retained original-family events', async (_label, workflow, seedSuffix) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-seed-cold-collision-'));
    fs.chmodSync(root, 0o700);
    fixture = await createEnrolledLengthFixture({ scratchRoot: root, terrariumId: TID });
    const cohort = fixture.source.fileCohort;
    const epoch = contextEpoch(fixture);
    await cohort.appendCare({ workflow: 'weight_record', terrariumId: TID, residentId: fixture.residentActive,
      recordId: null, body: { operation_id: id('c810'), context_epoch: epoch,
        source_value: '530', source_unit: 'g', measured_date: '2026-10-02' } });
    const cutRoot = path.join(root, 'seed-collision-c1');
    const candidate = await cohort.stageCareDelta({ dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      source: fixture.source, parentVerifiedCut: null, ownedStagingRoot: cutRoot,
      verifiedSeed: fixture.seedRef, authority: fixture.authority });
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: cutRoot });
    await cohort.commitCareHandoff({ authority: fixture.authority, enrollment: fixture.enrollment, verifiedCut,
      source: fixture.source, stagingRoot: cutRoot, expectedHead: null });
    cohort.close();

    let cold;
    try {
      cold = await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
        .bootstrapCareComponent({ authorityRoot: fixture.authorityRoot, trustedPin: fixture.trustedPin,
          expectedTerrariumId: TID });
      const targetRequest = workflow === 'length_record'
        ? { workflow, terrariumId: TID, residentId: fixture.residentActive, recordId: null,
          body: { operation_id: id(seedSuffix), context_epoch: cold.fileContext.registry.contexts[TID],
            measurement_type: 'svl', measurement_label: null, source_value: '122', source_unit: 'mm',
            measured_date: '2026-10-03' } }
        : { workflow, terrariumId: TID, residentId: fixture.residentActive, recordId: null,
          body: { operation_id: id(seedSuffix), context_epoch: cold.fileContext.registry.contexts[TID],
            source_value: '535', source_unit: 'g', measured_date: '2026-10-03' } };
      const before = custodySnapshot(fixture, cold.source.fileCohort, cold.authority);
      await expect(cold.source.fileCohort.appendCare(targetRequest)).rejects.toMatchObject(collisionRefusal);
      expectSnapshotUnchanged(before, custodySnapshot(fixture, cold.source.fileCohort, cold.authority));
    } finally { cold?.close(); }
  });

  test.each([
    ['weight', 'c801', 'observation'],
    ['weight', 'c801', 'profile_put'],
    ['weight', 'c801', 'profile_delete'],
    ['length', 'c802', 'observation'],
    ['length', 'c802', 'profile_put'],
    ['length', 'c802', 'profile_delete']
  ])('%s seed UUID reused by %s is refused before N/R or publication effects', async (family, seedSuffix, action) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-seed-nr-collision-'));
    fs.chmodSync(root, 0o700);
    fixture = await createEnrolledLengthFixture({ scratchRoot: root, terrariumId: TID });
    const cohort = fixture.source.fileCohort;
    const transactionId = id(seedSuffix);
    const epoch = contextEpoch(fixture);
    let invoke;
    if (action === 'observation') {
      invoke = () => cohort.appendObservation({ transactionId, terrariumId: TID, record: {
        timestamp: '2026-10-02T12:00:00.000Z', resident_sighted: true,
        resident_notes: `Seed collision observation from ${family}`
      } });
    } else {
      const profileReader = createCostProfileService({ roots: fixture.fileFixture.roots, terrariumId: TID });
      const residentId = fixture.residentArchived;
      const profile = await profileReader.get({ terrariumId: TID, residentId });
      expect(profile).toBeTruthy();
      expect(profile.revision).toEqual(expect.any(String));
      const args = { transactionId, terrariumId: TID, residentId, contextEpoch: epoch,
        expectedRevision: profile.revision };
      invoke = action === 'profile_put'
        ? () => cohort.putProfile({ ...args, profile: { story: `Seed collision profile from ${family}`, highlights: [] } })
        : () => cohort.deleteProfile(args);
    }
    const before = publicMutationSnapshot(fixture, cohort, fixture.authority);
    await expect(invoke()).rejects.toMatchObject(collisionRefusal);
    expectPublicMutationUnchanged(before, publicMutationSnapshot(fixture, cohort, fixture.authority));
  });

  test('genuine initial weight and length event IDs replay within their own ledgers before and after cold rebind', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-seed-own-replay-'));
    fs.chmodSync(root, 0o700);
    fixture = await createEnrolledLengthFixture({ scratchRoot: root, terrariumId: TID });
    const cohort = fixture.source.fileCohort;
    const epoch = contextEpoch(fixture);
    const initialRequests = [
      { workflow: 'weight_record', terrariumId: TID, residentId: fixture.residentActive, recordId: null,
        body: { operation_id: id('c801'), context_epoch: epoch, source_value: '512', source_unit: 'g',
          measured_date: '2026-10-01', note: 'Generated initial weight' } },
      { workflow: 'length_record', terrariumId: TID, residentId: fixture.residentActive, recordId: null,
        body: { operation_id: id('c802'), context_epoch: epoch, measurement_type: 'svl',
          measurement_label: null, source_value: '120.50', source_unit: 'mm', measured_date: '2026-10-01',
          note: 'Generated initial length' } }
    ];
    const before = custodySnapshot(fixture, cohort, fixture.authority);
    for (const request of initialRequests) {
      expect(await cohort.appendCare(request)).toMatchObject({ status: 'REPLAYED', replayed: true });
    }
    expectSnapshotUnchanged(before, custodySnapshot(fixture, cohort, fixture.authority));

    const cutRoot = path.join(root, 'same-ledger-replay-c1');
    const candidate = await cohort.stageCareDelta({ dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      source: fixture.source, parentVerifiedCut: null, ownedStagingRoot: cutRoot,
      verifiedSeed: fixture.seedRef, authority: fixture.authority });
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: cutRoot });
    const head = await cohort.commitCareHandoff({ authority: fixture.authority, enrollment: fixture.enrollment,
      verifiedCut, source: fixture.source, stagingRoot: cutRoot, expectedHead: null });
    cohort.close();

    let cold;
    try {
      cold = await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
        .bootstrapCareComponent({ authorityRoot: fixture.authorityRoot, trustedPin: fixture.trustedPin,
          expectedTerrariumId: TID });
      expect(cold.authority.readHead().headSha256).toBe(head.headSha256);
      const coldRequests = initialRequests.map(request => ({ ...request,
        body: { ...request.body, context_epoch: cold.fileContext.registry.contexts[TID] }
      }));
      const beforeColdReplay = custodySnapshot(fixture, cold.source.fileCohort, cold.authority);
      for (const request of coldRequests) {
        expect(await cold.source.fileCohort.appendCare(request)).toMatchObject({ status: 'REPLAYED', replayed: true });
      }
      expectSnapshotUnchanged(beforeColdReplay,
        custodySnapshot(fixture, cold.source.fileCohort, cold.authority));
    } finally { cold?.close(); }
  });

  test('two genuine native seed histories may not enroll with one shared operation UUID', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-seed-enrollment-collision-'));
    fs.chmodSync(root, 0o700);
    const authorityRoot = path.join(root, 'authority');
    const { authority } = provisionFixtureAuthority({ authorityRoot });
    const dbFixture = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), scale: 4, terrariumId: TID });
    const fileFixture = createPilotFileFixture({ root: path.join(root, 'files'), terrariumId: TID,
      historyRows: 3, careEnabled: true, lengthEnabled: true });
    const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };
    const dbContext = mintPilotDbContext({ ledger: dbFixture.ledger, dbPath: dbFixture.dbPath,
      epoch: dbFixture.epoch, registry: dbFixture.registry });
    const fileContext = mintPilotFileContext({ cohort: fileFixture.cohort, roots: fileFixture.roots,
      registry: fileFixture.registry, journalRoot: fileFixture.journalRoot, incarnations: fileFixture.incarnations });
    const context_epoch = fileFixture.registry.contexts[TID];
    const sharedId = id('c801');
    await generateInitialCareLedger({ roots: fileFixture.roots, terrariumId: TID,
      residentId: fileFixture.residentActive, events: [{ operation_id: sharedId, context_epoch,
        source_value: '512', source_unit: 'g', measured_date: '2026-10-01' }] });
    await generateInitialLengthLedger({ roots: fileFixture.roots, terrariumId: TID,
      residentId: fileFixture.residentActive, events: [{ operation_id: sharedId, context_epoch,
        measurement_type: 'svl', measurement_label: null, source_value: '120', source_unit: 'mm',
        measured_date: '2026-10-01' }] });
    const paths = {
      weight: path.join(fileFixture.roots.N, TID, 'care', 'resident-weights.jsonl'),
      length: path.join(fileFixture.roots.N, TID, 'care', 'resident-lengths.jsonl')
    };
    const rawBefore = { weight: fs.readFileSync(paths.weight), length: fs.readFileSync(paths.length) };
    const cursorBefore = fileFixture.cohort.cursor();
    const allocationDir = path.join(authorityRoot, 'allocations');
    const allocationsBefore = fs.existsSync(allocationDir) ? fs.readdirSync(allocationDir).sort() : [];
    const seedRoot = path.join(root, 'seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    const { seedRef } = await fileFixture.cohort.captureCareSeed({ db: dbFixture.db, dbContext, fileContext,
      source, stagingRoot: seedRoot });
    const seedIds = getSeedProvenance(seedRef).projections.filter(file => file.category === 'care')
      .map(file => JSON.parse(Buffer.from(file.bytes, 'base64').toString('utf8').trim()).record_id);
    expect(seedIds).toEqual([sharedId, sharedId]);

    fixture = {
      cleanup() {
        try { fileFixture.cleanup(); } catch (_) {}
        try { dbFixture.close(); } catch (_) {}
        try { authority.close(); } catch (_) {}
      }
    };
    await expect(fileFixture.cohort.enrollCareSources({ authority, dbContext, fileContext, seedRef, source }))
      .rejects.toMatchObject(collisionRefusal);
    expect(fs.readFileSync(paths.weight)).toEqual(rawBefore.weight);
    expect(fs.readFileSync(paths.length)).toEqual(rawBefore.length);
    expect(fileFixture.cohort.cursor()).toEqual(cursorBefore);
    expect(authority.readHead()).toBeNull();
    expect(fs.existsSync(path.join(authorityRoot, 'care-history'))).toBe(false);
    const allocationsAfter = fs.existsSync(allocationDir) ? fs.readdirSync(allocationDir).sort() : [];
    expect(allocationsAfter).toEqual(allocationsBefore);
    expect(fs.lstatSync(paths.weight).nlink).toBe(1);
    expect(fs.lstatSync(paths.length).nlink).toBe(1);
    const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
    try { expect(db.prepare('SELECT COUNT(*) AS count FROM authority_enrollments').get().count).toBe(0); }
    finally { db.close(); }
  });
});
