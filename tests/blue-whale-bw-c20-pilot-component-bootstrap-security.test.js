'use strict';

// BW-C20 pilot component bootstrap security: authenticated-continuation custody,
// stale lease refusals, and same-size private checkpoint tamper resistance.
//
// This is a test-only lane. It deliberately re-derives genuine fixtures with the
// existing public `runPhase1` worker helper, then exercises `bootstrapColdComponent`
// and the public stage/verify/authority surfaces. No production module is modified.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const {
  bootstrapColdComponent,
  getAuthenticatedSourceBinding
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
const {
  releaseComponentSession,
  commitComponentHandoff
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { stageComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { runPhase1 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker');
const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { captureTrustedSeed } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');

const REF = (id) => expect.objectContaining({ code: id });
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

describe('BW-C20 pilot component bootstrap security refusals', () => {
  let tmpDir;
  let baseConfig;
  let p1;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-bootstrap-security-'));
    fs.chmodSync(tmpDir, 0o700);
    baseConfig = {
      authorityRoot: path.join(tmpDir, 'authority'),
      dbDir: path.join(tmpDir, 'db'),
      filesRoot: path.join(tmpDir, 'files'),
      stagingRoot: path.join(tmpDir, 'staging'),
      terrariumId: 'forest-1'
    };
    p1 = null;
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function phase1() {
    p1 = await runPhase1(baseConfig);
    return p1;
  }

  function bootstrap() {
    return bootstrapColdComponent({
      authorityRoot: baseConfig.authorityRoot,
      trustedPin: p1.trustedPin,
      expectedTerrariumId: baseConfig.terrariumId
    });
  }

  function freshGeneratedFixture(scratchRoot, terrariumId) {
    const dbFixture = createPilotDbFixture({ scratchRoot: path.join(scratchRoot, 'db'), scale: 4, terrariumId });
    const fileFixture = createPilotFileFixture({ root: path.join(scratchRoot, 'files'), historyRows: 3, terrariumId });
    const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };
    const dbContext = mintPilotDbContext({
      ledger: source.dbLedger, dbPath: dbFixture.dbPath, epoch: dbFixture.epoch, registry: dbFixture.registry
    });
    const fileContext = mintPilotFileContext({
      cohort: source.fileCohort, roots: fileFixture.roots, journalRoot: fileFixture.journalRoot,
      incarnations: fileFixture.incarnations, registry: fileFixture.registry
    });
    const seedRoot = path.join(scratchRoot, 'seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    const seed = captureTrustedSeed({ db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot }).seedRef;
    return {
      source, dbContext, fileContext, seed,
      cleanup() { dbFixture.close(); fileFixture.cleanup(); }
    };
  }

  function ensureStagingDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
  }

  function requestDigest(seed) {
    return crypto.createHash('sha256').update(String(seed)).digest('hex');
  }

  test('authenticated continuation cannot omit its current parent, creates no staging, and leaves cursors intact', async () => {
    await phase1();
    const b = bootstrap();
    try {
      const dbCursorBefore = b.source.dbLedger.cursor();
      const fileCursorBefore = b.source.fileCohort.cursor();
      const omittedStaging = path.join(tmpDir, 'stage-omitted-parent');

      expect(() => stageComponentDelta({
        dbContext: b.dbContext,
        fileContext: b.fileContext,
        source: b.source,
        parentVerifiedCut: null,
        ownedStagingRoot: omittedStaging,
        verifiedSeed: b.seedRef
      })).toThrow(/cannot omit its current parent/);

      expect(fs.existsSync(omittedStaging)).toBe(false);
      expect(b.source.dbLedger.cursor()).toEqual(dbCursorBefore);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
    } finally {
      b.close();
    }
  });

  test('legacy generated genuine root cut still works with the parent omitted', () => {
    const fixture = freshGeneratedFixture(path.join(tmpDir, 'fresh'), 'canopy-9');
    try {
      const staging = ensureStagingDir(path.join(tmpDir, 'fresh-cut-1'));
      const candidate = stageComponentDelta({
        dbContext: fixture.dbContext,
        fileContext: fixture.fileContext,
        source: fixture.source,
        parentVerifiedCut: null,
        ownedStagingRoot: staging,
        verifiedSeed: fixture.seed
      });
      const verified = verifyComponentDelta({ candidate, stagingRoot: staging });
      expect(verified.sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      fixture.cleanup();
    }
  });

  test('copied seed capability is rejected for a root cut', () => {
    const fixture = freshGeneratedFixture(path.join(tmpDir, 'fresh-seed'), 'canopy-9');
    try {
      const staging = ensureStagingDir(path.join(tmpDir, 'fresh-cut-copied-seed'));
      expect(() => stageComponentDelta({
        dbContext: fixture.dbContext,
        fileContext: fixture.fileContext,
        source: fixture.source,
        parentVerifiedCut: null,
        ownedStagingRoot: staging,
        verifiedSeed: { ...fixture.seed }
      })).toThrow(REF('FORGED_SEED_CAPABILITY'));
    } finally {
      fixture.cleanup();
    }
  });

  test('cold continuation uses guarded authority/session references when explicit ones are omitted', async () => {
    await phase1();
    const b = bootstrap();
    try {
      const staging = ensureStagingDir(path.join(tmpDir, 'stage-cold-parent'));
      const candidate = stageComponentDelta({
        dbContext: b.dbContext,
        fileContext: b.fileContext,
        source: b.source,
        parentVerifiedCut: b.base,
        ownedStagingRoot: staging
      });
      const verified = verifyComponentDelta({ candidate, parentVerifiedCut: b.base, stagingRoot: staging });
      expect(verified.sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      b.close();
    }
  });

  test('copied parent capability, copied context, and mismatched seed are rejected by authenticated continuation', async () => {
    await phase1();
    const b = bootstrap();
    try {
      const copiedParentStaging = ensureStagingDir(path.join(tmpDir, 'stage-copied-parent'));
      expect(() => stageComponentDelta({
        dbContext: b.dbContext,
        fileContext: b.fileContext,
        source: b.source,
        parentVerifiedCut: JSON.parse(JSON.stringify(b.base)),
        ownedStagingRoot: copiedParentStaging
      })).toThrow(REF('FORGED_PARENT_PROVENANCE'));

      const copiedContextStaging = ensureStagingDir(path.join(tmpDir, 'stage-copied-context'));
      expect(() => stageComponentDelta({
        dbContext: JSON.parse(JSON.stringify(b.dbContext)),
        fileContext: b.fileContext,
        source: b.source,
        parentVerifiedCut: b.base,
        ownedStagingRoot: copiedContextStaging
      })).toThrow(REF('UNSUPPORTED_NATIVE_SOURCE'));

      const mismatchedSeedStaging = ensureStagingDir(path.join(tmpDir, 'stage-mismatched-seed'));
      expect(() => stageComponentDelta({
        dbContext: b.dbContext,
        fileContext: b.fileContext,
        source: b.source,
        parentVerifiedCut: b.base,
        ownedStagingRoot: mismatchedSeedStaging,
        verifiedSeed: { ...b.base.seed, sha256: 'f'.repeat(64) }
      })).toThrow(REF('SEED_COMMITMENT_MISMATCH'));
    } finally {
      b.close();
    }
  });

  test('historical parent is rejected once the current head advances past it', async () => {
    await phase1();
    const b = bootstrap();
    try {
      const c2Staging = ensureStagingDir(path.join(tmpDir, 'stage-c2'));
      const candidate2 = stageComponentDelta({
        dbContext: b.dbContext,
        fileContext: b.fileContext,
        source: b.source,
        parentVerifiedCut: b.base,
        ownedStagingRoot: c2Staging,
        session: b.session,
        authority: b.authority
      });
      const verified2 = verifyComponentDelta({ candidate: candidate2, parentVerifiedCut: b.base, stagingRoot: c2Staging });
      const head2 = commitComponentHandoff({
        authority: b.authority,
        enrollment: b.enrollment,
        verifiedCut: verified2,
        source: b.source,
        stagingRoot: c2Staging,
        expectedHead: b.state.headSha256,
        session: b.session
      });
      expect(head2.headSha256).not.toBe(b.state.headSha256);

      const historicalStaging = path.join(tmpDir, 'stage-historical-parent');
      expect(() => stageComponentDelta({
        dbContext: b.dbContext,
        fileContext: b.fileContext,
        source: b.source,
        parentVerifiedCut: b.base,
        ownedStagingRoot: historicalStaging,
        session: b.session,
        authority: b.authority
      })).toThrow(REF('STALE_SESSION_FENCE'));
      expect(fs.existsSync(historicalStaging)).toBe(false);
    } finally {
      b.close();
    }
  });

  test('stale session after release rejects native ledger, cohort append, and profile put before mutation', async () => {
    await phase1();
    const b = bootstrap();
    try {
      expect(releaseComponentSession({ authority: b.authority, session: b.session })).toBe(true);

      const dbCursorBefore = b.source.dbLedger.cursor();
      const fileCursorBefore = b.source.fileCohort.cursor();

      // Native ledger transaction must reject before the callback body runs.
      let callbackRan = false;
      expect(() => b.source.dbLedger.transact({
        transactionId: 'tx-after-release',
        writerId: 'sensor-authority',
        requestDigest: requestDigest('after-release')
      }, () => { callbackRan = true; })).toThrow(REF('STALE_SESSION_FENCE'));
      expect(callbackRan).toBe(false);

      // Cohort append to the original allocated observation file must reject before bytes.
      const obsPath = path.join(baseConfig.filesRoot, 'N', baseConfig.terrariumId, 'observations', '2026-10-01-observations.jsonl');
      const obsBytesBefore = fs.readFileSync(obsPath);
      await expect(b.source.fileCohort.appendObservation({
        transactionId: 'tx-obs-after-release',
        terrariumId: baseConfig.terrariumId,
        record: { timestamp: '2026-10-01T12:00:00Z', note: 'stale' }
      })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
      expect(Buffer.compare(fs.readFileSync(obsPath), obsBytesBefore)).toBe(0);

      // Profile put must reject before any durable file write.
      const profileDir = path.join(baseConfig.filesRoot, 'R', baseConfig.terrariumId);
      const residentFile = fs.readdirSync(profileDir).find(f => f.endsWith('.json'));
      const residentId = residentFile.replace(/\.json$/, '');
      const profilePath = path.join(profileDir, residentFile);
      const profileBefore = fs.readFileSync(profilePath);
      await expect(b.source.fileCohort.putProfile({
        transactionId: 'tx-profile-after-release',
        terrariumId: baseConfig.terrariumId,
        residentId,
        contextEpoch: b.source.fileCohort.contextEvidence.contextEpoch,
        expectedRevision: JSON.parse(profileBefore.toString('utf8')).revision,
        profile: { story: 'stale write', highlights: [] }
      })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
      expect(Buffer.compare(fs.readFileSync(profilePath), profileBefore)).toBe(0);

      expect(b.source.dbLedger.cursor()).toEqual(dbCursorBefore);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
    } finally {
      b.close();
    }
  });

  test('already-seeded observation boundary rejects an externally pre-created next-day file before mutation', async () => {
    await phase1();
    const b = bootstrap();
    try {
      const obsDir = path.join(baseConfig.filesRoot, 'N', baseConfig.terrariumId, 'observations');
      const nextDayName = '2026-10-02-observations.jsonl';
      const nextDayPath = path.join(obsDir, nextDayName);
      const externalBytes = Buffer.from('{"external":"pre-existing"}\n', 'utf8');
      fs.writeFileSync(nextDayPath, externalBytes, { mode: 0o600 });

      const fileCursorBefore = b.source.fileCohort.cursor();
      await expect(b.source.fileCohort.appendObservation({
        transactionId: 'tx-next-day',
        terrariumId: baseConfig.terrariumId,
        record: { timestamp: '2026-10-02T09:00:00Z', note: 'unallocated' }
      })).rejects.toMatchObject({ code: 'UNENROLLED_ALLOCATION_FILE' });

      expect(Buffer.compare(fs.readFileSync(nextDayPath), externalBytes)).toBe(0);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
    } finally {
      b.close();
    }
  });

  test('guarded source binding compares capability instances by reference, not serialized state', async () => {
    await phase1();
    const b = bootstrap();
    const foreign = createPilotDbFixture({
      scratchRoot: path.join(tmpDir, 'foreign-db'), scale: 2, terrariumId: baseConfig.terrariumId
    });
    try {
      const bindingA = getAuthenticatedSourceBinding(b.source);
      const bindingB = getAuthenticatedSourceBinding(b.source);
      expect(bindingA).toBe(bindingB);
      expect(bindingA.authority).toBe(b.authority);
      expect(bindingA.session).toBe(b.session);
      expect(bindingA.source.dbLedger).toBe(b.source.dbLedger);
      expect(bindingA.source.fileCohort).toBe(b.source.fileCohort);

      expect(() => getAuthenticatedSourceBinding({
        dbLedger: foreign.ledger,
        fileCohort: b.source.fileCohort
      })).toThrow(REF('BLOCKED_STATE'));
    } finally {
      foreign.close();
      b.close();
    }
  });

  describe('same-cursor private observation checkpoint tamper', () => {
    const sameSize = (transform, label) => ({ label, transform, preserveSize: true });
    const cases = [
      sameSize(t => t.replace(/"dev": "(\d+)"/, (m, d) => `"dev": "${'1'.repeat(d.length)}"`), 'sourceIdentity dev relabel'),
      sameSize(t => t.replace(/"ino": "(\d+)"/, (m, d) => `"ino": "${'2'.repeat(d.length)}"`), 'sourceIdentity ino relabel'),
      sameSize(t => t.replace(/"root": "N"/, '"root": "T"'), 'checkpoint root relabel'),
      sameSize(t => t.replace('2026-10-01-observations.jsonl', '2026-10-03-observations.jsonl'), 'checkpoint path relabel'),
      sameSize(t => t.replace(/"hash": "[0-9a-f]{64}"/, `"hash": "${'a'.repeat(64)}"`), 'rawSegments hash edit'),
      sameSize(t => t.replace(/"lastByte": 10/, '"lastByte": 11'), 'lastByte edit'),
      { label: 'rawCarryHex length mismatch', preserveSize: false, transform: t => t.replace(/"rawCarryHex": ""/, '"rawCarryHex": "ab"') },
      { label: 'completedLfOffset end-of-file mismatch', preserveSize: false, transform: t => t.replace(/"completedLfOffset": 686/, '"completedLfOffset": 100') }
    ];

    test.each(cases)('$label is refused and preserved', async ({ transform, preserveSize }) => {
      await phase1();
      const stateDir = path.join(baseConfig.filesRoot, 'pilot-journal', 'state');
      const stateFile = path.join(stateDir, fs.readdirSync(stateDir)[0]);
      const beforeText = fs.readFileSync(stateFile, 'utf8');
      const beforeState = JSON.parse(beforeText);
      const rawObservationPath = path.join(baseConfig.filesRoot, 'N', beforeState.path);
      const rawBytesBefore = fs.readFileSync(rawObservationPath);

      const tamperedText = transform(beforeText);
      if (preserveSize) {
        expect(tamperedText.length).toBe(beforeText.length);
      }
      expect(tamperedText).not.toBe(beforeText);
      fs.writeFileSync(stateFile, tamperedText, { mode: 0o600 });
      const tamperedBytes = fs.readFileSync(stateFile);

      expect(() => bootstrapColdComponent({
        authorityRoot: baseConfig.authorityRoot,
        trustedPin: p1.trustedPin,
        expectedTerrariumId: baseConfig.terrariumId
      })).toThrow(REF('BLOCKED_STATE'));

      // Fail closed without auto-healing: tampered checkpoint and raw source bytes are untouched.
      expect(Buffer.compare(fs.readFileSync(stateFile), tamperedBytes)).toBe(0);
      expect(Buffer.compare(fs.readFileSync(rawObservationPath), rawBytesBefore)).toBe(0);
    });

    test('a same-size self-consistent raw+checkpoint rewrite is caught by the signed file-state seal', async () => {
      await phase1();
      const stateDir = path.join(baseConfig.filesRoot, 'pilot-journal', 'state');
      const stateFile = path.join(stateDir, fs.readdirSync(stateDir)[0]);
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const rawPath = path.join(baseConfig.filesRoot, 'N', state.path);
      const raw = Buffer.from(fs.readFileSync(rawPath));
      const sizeBefore = raw.length;

      // Flip one byte inside the completed prefix, then rebuild the checkpoint's raw-prefix
      // proofs so every structural invariant still holds at exactly the same cursor and size.
      const flipAt = Math.floor(raw.length / 2);
      raw[flipAt] = raw[flipAt] ^ 0x01;
      fs.writeFileSync(rawPath, raw, { mode: 0o600 });
      const rewritten = { ...state, rawSegments: state.rawSegments.map(seg => ({
        ...seg, hash: sha256Hex(raw.subarray(seg.from, seg.to))
      })), lastByte: raw.length ? raw[raw.length - 1] : null };
      fs.writeFileSync(stateFile, JSON.stringify(rewritten, null, 2), { mode: 0o600 });
      const rawTampered = fs.readFileSync(rawPath);
      const stateTampered = fs.readFileSync(stateFile);

      expect(raw.length).toBe(sizeBefore);
      expect(() => bootstrapColdComponent({
        authorityRoot: baseConfig.authorityRoot,
        trustedPin: p1.trustedPin,
        expectedTerrariumId: baseConfig.terrariumId
      })).toThrow(REF('SOURCE_UNSEALED'));

      expect(Buffer.compare(fs.readFileSync(rawPath), rawTampered)).toBe(0);
      expect(Buffer.compare(fs.readFileSync(stateFile), stateTampered)).toBe(0);
    });
  });

  test('contradictory persisted incarnation with unchanged epoch refuses bootstrap and is not healed', async () => {
    await phase1();
    const dbPath = path.join(baseConfig.dbDir, 'sensor-authority.db');
    const epochBefore = new Database(dbPath, { fileMustExist: true });
    const epoch = epochBefore.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get().value;
    epochBefore.close();

    const tamperDb = new Database(dbPath, { fileMustExist: true });
    let tamperError = null;
    try {
      tamperDb.function('_bw_check_write', (table, op) => 1);
      tamperDb.prepare("UPDATE _bw_meta SET value = 'tampered-incarnation' WHERE key = 'incarnation'").run();
      tamperDb.function('_bw_check_write', (table, op) => 0);
    } catch (err) {
      tamperError = err;
    } finally {
      tamperDb.close();
    }
    expect(tamperError).toBeNull();

    expect(() => bootstrapColdComponent({
      authorityRoot: baseConfig.authorityRoot,
      trustedPin: p1.trustedPin,
      expectedTerrariumId: baseConfig.terrariumId
    })).toThrow(/epoch\/incarnation mismatch/);

    const verifyDb = new Database(dbPath, { fileMustExist: true });
    try {
      expect(verifyDb.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get().value).toBe(epoch);
      expect(verifyDb.prepare("SELECT value FROM _bw_meta WHERE key='incarnation'").get().value).toBe('tampered-incarnation');
    } finally {
      verifyDb.close();
    }
  });
});
