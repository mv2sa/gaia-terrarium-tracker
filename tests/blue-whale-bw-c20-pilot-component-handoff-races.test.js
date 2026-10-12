'use strict';

// BW-C20 pilot component handoff race/lock regression lane.
//
// Test-only. Re-derives genuine fixtures with the existing public `runPhase1`
// worker helper, then drives `bootstrapColdComponent`, the public stage/verify
// surfaces, native mutation locks, and `commitComponentHandoff` through their
// real public names. No production module is modified.
//
// Covered races:
//   A  unwitnessed/hand-edited source mutation after C2 verify is refused before
//      publication and signs no new head (raw append, missing checkpoint, profile fold).
//   B  a held REAL native observation lock keeps the session unquiescent so release,
//      close, and commit all refuse; unlock completes the pending append.
//   C  the real N baseline mutation-lock drives the profile busy refusal.
//   D  native recovery is refused after a session is released and never auto-heals.
//   E  a previous sealed C1 raw-prefix corruption is refused by the handoff lineage check.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { runPhase1 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker');
const { bootstrapColdComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
const {
  releaseComponentSession,
  commitComponentHandoff
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { stageComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const { verifyComponentDelta } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { withObservationLock } = require('../lib/observation-lock');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { BlockedStateError } = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

jest.setTimeout(60000);

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const OBS_FILE = '2026-10-01-observations.jsonl';

describe('BW-C20 pilot component handoff races and native lock quiescence', () => {
  let tmpDir;
  let baseConfig;
  let heldLocks;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-handoff-races-'));
    fs.chmodSync(tmpDir, 0o700);
    baseConfig = {
      authorityRoot: path.join(tmpDir, 'authority'),
      dbDir: path.join(tmpDir, 'db'),
      filesRoot: path.join(tmpDir, 'files'),
      stagingRoot: path.join(tmpDir, 'staging'),
      terrariumId: 'forest-1'
    };
    heldLocks = [];
  });

  afterEach(async () => {
    for (const entry of heldLocks) {
      try {
        if (!entry.released) {
          entry.released = true;
          entry.release();
        }
      } catch (_) { /* best effort unlock */ }
    }
    await Promise.allSettled(heldLocks.map(entry => entry.holder));
    heldLocks = [];
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function phase1() {
    return runPhase1(baseConfig);
  }

  function bootstrap(p1) {
    return bootstrapColdComponent({
      authorityRoot: baseConfig.authorityRoot,
      trustedPin: p1.trustedPin,
      expectedTerrariumId: baseConfig.terrariumId
    });
  }

  function ensureStageDir(name) {
    const dir = path.join(tmpDir, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    return dir;
  }

  function stageAndVerifyIdleC2(b, name) {
    const stagingRoot = ensureStageDir(name);
    const candidate = stageComponentDelta({
      dbContext: b.dbContext,
      fileContext: b.fileContext,
      source: b.source,
      parentVerifiedCut: b.base,
      ownedStagingRoot: stagingRoot
    });
    const verified = verifyComponentDelta({ candidate, parentVerifiedCut: b.base, stagingRoot });
    return { candidate, verified, stagingRoot };
  }

  function obsPath() {
    return path.join(baseConfig.filesRoot, 'N', baseConfig.terrariumId, 'observations', OBS_FILE);
  }

  function obsDir() {
    return path.join(baseConfig.filesRoot, 'N', baseConfig.terrariumId, 'observations');
  }

  function stateDir() {
    return path.join(baseConfig.filesRoot, 'pilot-journal', 'state');
  }

  function firstStateFile() {
    const dir = stateDir();
    return path.join(dir, fs.readdirSync(dir)[0]);
  }

  function profilePath(residentId) {
    return path.join(baseConfig.filesRoot, 'R', baseConfig.terrariumId, `${residentId}.json`);
  }

  function archivedResidentId() {
    const dir = path.join(baseConfig.filesRoot, 'R', baseConfig.terrariumId);
    return fs.readdirSync(dir).find(name => name.endsWith('.json')).replace(/\.json$/, '');
  }

  async function waitFor(predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  function holdNativeLock(acquire) {
    let releaseHold;
    const gate = new Promise(resolve => { releaseHold = resolve; });
    let acquiredResolve;
    const acquired = new Promise(resolve => { acquiredResolve = resolve; });
    const holder = acquire(async () => {
      acquiredResolve();
      await gate;
    });
    const entry = {
      holder,
      released: false,
      release: () => {
        entry.released = true;
        releaseHold();
      }
    };
    heldLocks.push(entry);
    return acquired;
  }

  test('A1: commit refuses an unwitnessed raw append after C2 verify and signs no new head', async () => {
    const p1 = await phase1();
    const b = bootstrap(p1);
    try {
      const { verified, stagingRoot } = stageAndVerifyIdleC2(b, 'stage-a1');
      const headBefore = b.authority.readHead();
      const dbCursorBefore = b.source.dbLedger.cursor();
      const fileCursorBefore = b.source.fileCohort.cursor();
      const rawBefore = fs.readFileSync(obsPath());

      fs.appendFileSync(obsPath(), '{"unregistered":true}\n', { mode: 0o600 });
      const rawAfterAppend = fs.readFileSync(obsPath());
      expect(rawAfterAppend.length).toBeGreaterThan(rawBefore.length);

      expect(() => commitComponentHandoff({
        authority: b.authority,
        enrollment: b.enrollment,
        verifiedCut: verified,
        source: b.source,
        stagingRoot,
        expectedHead: b.state.headSha256,
        session: b.session
      })).toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));

      const headAfter = b.authority.readHead();
      expect(headAfter.headSha256).toBe(headBefore.headSha256);
      expect(headAfter.ordinal).toBe(headBefore.ordinal);
      expect(b.source.dbLedger.cursor()).toEqual(dbCursorBefore);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);

      // Source bytes preserved: original prefix intact, appended bytes not reverted.
      const rawFinal = fs.readFileSync(obsPath());
      expect(rawFinal.subarray(0, rawBefore.length).equals(rawBefore)).toBe(true);
      expect(rawFinal.length).toBe(rawAfterAppend.length);
    } finally {
      b.close();
    }
  });

  test('A2: commit refuses a missing private checkpoint after C2 verify before publication', async () => {
    const p1 = await phase1();
    const b = bootstrap(p1);
    try {
      const { verified, stagingRoot } = stageAndVerifyIdleC2(b, 'stage-a2');
      const headBefore = b.authority.readHead();
      const dbCursorBefore = b.source.dbLedger.cursor();
      const fileCursorBefore = b.source.fileCohort.cursor();

      const checkpoint = firstStateFile();
      const checkpointBytes = fs.readFileSync(checkpoint);
      fs.unlinkSync(checkpoint);

      expect(() => commitComponentHandoff({
        authority: b.authority,
        enrollment: b.enrollment,
        verifiedCut: verified,
        source: b.source,
        stagingRoot,
        expectedHead: b.state.headSha256,
        session: b.session
      })).toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));

      const headAfter = b.authority.readHead();
      expect(headAfter.headSha256).toBe(headBefore.headSha256);
      expect(headAfter.ordinal).toBe(headBefore.ordinal);
      expect(b.source.dbLedger.cursor()).toEqual(dbCursorBefore);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
      // Fail closed: the deleted checkpoint is not silently recreated/auto-healed.
      expect(fs.existsSync(checkpoint)).toBe(false);
      expect(checkpointBytes.length).toBeGreaterThan(0);
    } finally {
      b.close();
    }
  });

  test('A3: commit refuses a same-size profile content mismatch after C2 verify via the file fold', async () => {
    const p1 = await phase1();
    const b = bootstrap(p1);
    try {
      const { verified, stagingRoot } = stageAndVerifyIdleC2(b, 'stage-a3');
      const headBefore = b.authority.readHead();
      const dbCursorBefore = b.source.dbLedger.cursor();
      const fileCursorBefore = b.source.fileCohort.cursor();

      const residentId = archivedResidentId();
      const target = profilePath(residentId);
      const original = fs.readFileSync(target, 'utf8');
      const mutated = original.replace('Deterministic', 'deterministic');
      expect(Buffer.byteLength(mutated)).toBe(Buffer.byteLength(original));
      expect(mutated).not.toBe(original);
      fs.writeFileSync(target, mutated, { mode: 0o600 });

      expect(() => commitComponentHandoff({
        authority: b.authority,
        enrollment: b.enrollment,
        verifiedCut: verified,
        source: b.source,
        stagingRoot,
        expectedHead: b.state.headSha256,
        session: b.session
      })).toThrow(/Invalid initial profile seed/);

      const headAfter = b.authority.readHead();
      expect(headAfter.headSha256).toBe(headBefore.headSha256);
      expect(headAfter.ordinal).toBe(headBefore.ordinal);
      expect(b.source.dbLedger.cursor()).toEqual(dbCursorBefore);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
      expect(fs.readFileSync(target, 'utf8')).toBe(mutated);
    } finally {
      b.close();
    }
  });

  test('B: release, close, and commit refuse while a native observation lock is held; unlock completes the pending append', async () => {
    const p1 = await phase1();
    const b = bootstrap(p1);
    const bootstrapApi = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
    expect(bootstrapApi.releaseSourceGuard).toBeUndefined();
    const guard = bootstrapApi.getAuthenticatedBindingForCohort(b.source.fileCohort);
    expect(() => bootstrap(p1)).toThrow();
    expect(bootstrapApi.getAuthenticatedBindingForCohort(b.source.fileCohort)).toBe(guard);
    const rawBefore = fs.readFileSync(obsPath());

    const acquired = holdNativeLock(
      fn => withObservationLock(obsDir(), OBS_FILE, fn)
    );
    await acquired;

    const pendingAppend = b.source.fileCohort.appendObservation({
      transactionId: 'tx-race-append',
      terrariumId: baseConfig.terrariumId,
      record: { timestamp: '2026-10-01T13:00:00Z', note: 'race' }
    });
    pendingAppend.catch(() => {});

    await waitFor(() => !b.source.fileCohort.isQuiescent());
    expect(b.source.fileCohort.isQuiescent()).toBe(false);
    const headWhileWaiting = b.authority.readHead();
    const dbCursorWhileWaiting = b.source.dbLedger.cursor();
    const fileCursorWhileWaiting = b.source.fileCohort.cursor();

    expect(() => releaseComponentSession({ authority: b.authority, session: b.session }))
      .toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));
    expect(() => b.close())
      .toThrow(expect.objectContaining({ code: 'BLOCKED_STATE' }));
    expect(() => commitComponentHandoff({
      authority: b.authority,
      enrollment: b.enrollment,
      verifiedCut: b.base,
      source: b.source,
      stagingRoot: path.join(tmpDir, 'unused'),
      expectedHead: b.state.headSha256,
      session: b.session
    })).toThrow(expect.objectContaining({ code: 'SOURCE_BUSY' }));

    // Still refused and still held: the refusal never force-cleared the real lock,
    // the head and cursors never moved, and the raw bytes were never truncated.
    expect(b.source.fileCohort.isQuiescent()).toBe(false);
    expect(b.source.fileCohort.isOpen()).toBe(true);
    expect(b.authority.readHead().headSha256).toBe(headWhileWaiting.headSha256);
    expect(b.source.dbLedger.cursor()).toEqual(dbCursorWhileWaiting);
    expect(b.source.fileCohort.cursor()).toEqual(fileCursorWhileWaiting);
    expect(fs.readFileSync(obsPath()).equals(rawBefore)).toBe(true);

    heldLocks[0].release();
    await heldLocks[0].holder;
    const result = await pendingAppend;
    expect(result.sequence).toBeDefined();

    const rawAfterAppend = fs.readFileSync(obsPath());
    expect(rawAfterAppend.length).toBeGreaterThan(rawBefore.length);
    expect(rawAfterAppend.subarray(0, rawBefore.length).equals(rawBefore)).toBe(true);

    // After releasing the session the same append path refuses stale before mutating.
    releaseComponentSession({ authority: b.authority, session: b.session });
    const beforeStale = fs.readFileSync(obsPath());
    await expect(b.source.fileCohort.appendObservation({
      transactionId: 'tx-race-stale',
      terrariumId: baseConfig.terrariumId,
      record: { timestamp: '2026-10-01T14:00:00Z', note: 'stale' }
    })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
    expect(fs.readFileSync(obsPath()).equals(beforeStale)).toBe(true);

    b.close();
  });

  test('C: profile put against the real N baseline mutation-lock rejects FILE_LOCK_BUSY and unlocks cleanly', async () => {
    const p1 = await phase1();
    const b = bootstrap(p1);
    try {
      const lockFile = path.join(baseConfig.filesRoot, 'N', baseConfig.terrariumId, 'enclosure_baseline.json.mutation-lock');
      const acquired = holdNativeLock(fn => withFileMutationLock(lockFile, fn));
      await acquired;
      // The real lock is created under N, not an invented path under R.
      expect(fs.existsSync(lockFile)).toBe(true);
      expect(fs.existsSync(path.join(baseConfig.filesRoot, 'R', baseConfig.terrariumId, 'enclosure_baseline.json.mutation-lock'))).toBe(false);

      const residentId = archivedResidentId();
      const target = profilePath(residentId);
      const before = fs.readFileSync(target, 'utf8');
      const revision = JSON.parse(before).revision;
      const contextEpoch = b.source.fileCohort.contextEvidence.contextEpoch;
      const fileCursorBefore = b.source.fileCohort.cursor();

      const busyPut = b.source.fileCohort.putProfile({
        transactionId: 'tx-profile-busy',
        terrariumId: baseConfig.terrariumId,
        residentId,
        contextEpoch,
        expectedRevision: revision,
        profile: { story: 'busy', highlights: [] }
      });
      busyPut.catch(() => {});
      await expect(busyPut).rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
      expect(fs.readFileSync(target, 'utf8')).toBe(before);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
      // The failed op is cleaned up, so the cohort is quiescent again without unlocking.
      await waitFor(() => b.source.fileCohort.isQuiescent());

      heldLocks[0].release();
      await heldLocks[0].holder;
      expect(fs.existsSync(lockFile)).toBe(false);

      const put = await b.source.fileCohort.putProfile({
        transactionId: 'tx-profile-ok',
        terrariumId: baseConfig.terrariumId,
        residentId,
        contextEpoch,
        expectedRevision: revision,
        profile: { story: 'unlocked', highlights: [] }
      });
      expect(put.profile.revision).not.toBe(revision);
    } finally {
      b.close();
    }
  });

  test('D: native recovery after session release refuses and preserves pending intents and history', async () => {
    const p1 = await phase1();
    const b = bootstrap(p1);
    try {
      releaseComponentSession({ authority: b.authority, session: b.session });

      const intentsDir = path.join(baseConfig.filesRoot, 'pilot-journal', 'intents');
      fs.mkdirSync(intentsDir, { recursive: true, mode: 0o700 });
      const intentPath = path.join(intentsDir, 'PREPARE-handoff-race.json');
      const intentBytes = JSON.stringify({ phase: 'PREPARE', transactionId: 'tx-pending' });
      fs.writeFileSync(intentPath, intentBytes, { mode: 0o600 });

      const pubsLog = path.join(baseConfig.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
      const pubsBefore = fs.readFileSync(pubsLog);
      const checkpoint = firstStateFile();
      const checkpointBefore = fs.readFileSync(checkpoint);
      const dbCursorBefore = b.source.dbLedger.cursor();
      const fileCursorBefore = b.source.fileCohort.cursor();

      await expect(b.source.fileCohort.recover()).rejects.toBeInstanceOf(BlockedStateError);

      expect(fs.readFileSync(intentPath, 'utf8')).toBe(intentBytes);
      expect(fs.readFileSync(pubsLog).equals(pubsBefore)).toBe(true);
      expect(fs.readFileSync(checkpoint).equals(checkpointBefore)).toBe(true);
      expect(b.source.dbLedger.cursor()).toEqual(dbCursorBefore);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
    } finally {
      b.close();
    }
  });

  test('E: previous sealed C1 raw-prefix corruption is refused at handoff after a witnessed append and C2 verify', async () => {
    const p1 = await phase1();
    const b = bootstrap(p1);
    try {
      // Corrupt one byte inside the already-sealed C1 observation prefix, then repair the
      // private checkpoint so every structural invariant still holds at the same size.
      const state = JSON.parse(fs.readFileSync(firstStateFile(), 'utf8'));
      const raw = Buffer.from(fs.readFileSync(obsPath()));
      const flipAt = Math.floor(raw.length / 2);
      raw[flipAt] = raw[flipAt] ^ 0x01;
      fs.writeFileSync(obsPath(), raw, { mode: 0o600 });
      const repaired = {
        ...state,
        rawSegments: state.rawSegments.map(seg => ({ ...seg, hash: sha256Hex(raw.subarray(seg.from, seg.to)) })),
        lastByte: raw.length ? raw[raw.length - 1] : null
      };
      fs.writeFileSync(firstStateFile(), JSON.stringify(repaired, null, 2), { mode: 0o600 });

      // A legitimate witnessed append under the active session still succeeds.
      await b.source.fileCohort.appendObservation({
        transactionId: 'tx-witnessed-append',
        terrariumId: baseConfig.terrariumId,
        record: { timestamp: '2026-10-01T15:00:00Z', note: 'witnessed' }
      });

      const { verified, stagingRoot } = stageAndVerifyIdleC2(b, 'stage-e');
      const headBefore = b.authority.readHead();
      const dbCursorBefore = b.source.dbLedger.cursor();
      const fileCursorBefore = b.source.fileCohort.cursor();
      const corruptedBytes = fs.readFileSync(obsPath());

      expect(() => commitComponentHandoff({
        authority: b.authority,
        enrollment: b.enrollment,
        verifiedCut: verified,
        source: b.source,
        stagingRoot,
        expectedHead: b.state.headSha256,
        session: b.session
      })).toThrow(/Original observation raw prefix changed/);

      const headAfter = b.authority.readHead();
      expect(headAfter.headSha256).toBe(headBefore.headSha256);
      expect(headAfter.ordinal).toBe(headBefore.ordinal);
      expect(b.source.dbLedger.cursor()).toEqual(dbCursorBefore);
      expect(b.source.fileCohort.cursor()).toEqual(fileCursorBefore);
      expect(fs.readFileSync(obsPath()).equals(corruptedBytes)).toBe(true);
    } finally {
      b.close();
    }
  });
});
