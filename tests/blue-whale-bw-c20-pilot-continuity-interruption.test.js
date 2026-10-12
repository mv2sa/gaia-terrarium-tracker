'use strict';

// BW-C20:F continuity interruption and durable admission.
//
// Bounded, independent evidence for the interruption contract of the native
// continuity adapter (docs/features/blue-whale-bw-c20-continuity-adapter.md):
//   * interruption after a genuine source mutation keeps the protected pending
//     operation and refuses cold bootstrap even after a raw source preimage restore;
//   * an absent logical authority is recorded as absence, never fabricated, and a
//     separately created canonical empty authority is present with a retained hardlink;
//   * a protected NOOP operation identity is durable across a real process boundary;
//   * a public foreign operation registry cannot mint tokens for the main registry.
//
// Every positive path uses the canonical public fixture/API surface. Private
// authority maps are never touched; protected rows are only read back for
// assertions in the fixture.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const {
  createPilotDbFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  createPilotFileFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  mintPilotDbContext,
  mintPilotFileContext
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  provisionFixtureAuthority,
  readAuthenticatedComponentState,
  acquireComponentSession,
  rebindComponentEnrollment,
  advanceNativeContinuityCustody,
  enrollComponentSources,
  commitComponentHandoff
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  captureTrustedSeed
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const {
  stageComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const cadence = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  assertContinuityCadence
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  bootstrapColdComponent
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
const {
  createInstallationContext,
  continuityAuthorityPath,
  getNativeContinuityOperationProof
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const {
  admitAuthorityAllocationScope
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  openAuthorityDatabase
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');
const {
  createContinuityOperationRegistry
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity-operation');
const {
  getActiveContinuityOperation
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const {
  emptyAuthority,
  serializeDocument
} = require('../lib/keeper-continuity-schema');
const {
  DOMAIN_ENROLLMENT,
  loadPrivateKey,
  signFramedAttestation,
  computeAttestationSha256
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-crypto');
const {
  readPrivateFile
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');

const TID = 'forest-1';
const CHILD = path.resolve(
  __dirname,
  '../tools/blue-whale/bw-c20-durable-admission/pilot-continuity-test-child.js'
);

function event(id, overrides = {}) {
  return {
    event_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    timestamp: '2026-10-01T09:03:00.000Z',
    transition: 'owner_promoted',
    actor_label: 'fixture_owner',
    subject_label: `fixture_keeper_${id}`,
    ...overrides
  };
}

function readAuthorityMeta(root) {
  const { db } = openAuthorityDatabase(path.join(root, 'authority'));
  try {
    const rows = Object.fromEntries(
      db.prepare('SELECT key, value FROM authority_meta').all().map(row => [row.key, row.value])
    );
    return {
      rows,
      pending: rows['continuity-pending-v1'] ? JSON.parse(rows['continuity-pending-v1']) : null,
      current: rows['continuity-current-v1'] ? JSON.parse(rows['continuity-current-v1']) : null
    };
  } finally {
    db.close();
  }
}

async function buildRaw({ presentEmpty = false, fault = () => {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-interruption-'));
  fs.chmodSync(root, 0o700);
  const authorityRoot = path.join(root, 'authority');
  const db = createPilotDbFixture({ scratchRoot: path.join(root, 'db'), scale: 4, terrariumId: TID });
  const files = createPilotFileFixture({
    root: path.join(root, 'files'),
    terrariumId: TID,
    historyRows: 3,
    continuityEnabled: true,
    fault
  });
  const eventsPath = continuityAuthorityPath(files.roots);
  if (presentEmpty) fs.writeFileSync(eventsPath, serializeDocument(emptyAuthority()), { mode: 0o600 });

  const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });
  const source = { dbLedger: db.ledger, fileCohort: files.cohort };
  const dbContext = mintPilotDbContext({
    ledger: db.ledger, dbPath: db.dbPath, epoch: db.epoch, registry: db.registry
  });
  const fileContext = mintPilotFileContext({
    cohort: files.cohort, roots: files.roots, registry: files.registry,
    journalRoot: files.journalRoot, incarnations: files.incarnations
  });

  function cleanup() {
    try { files.cohort.close(); } catch (_) {}
    try { db.close(); } catch (_) {}
    try { authority.close(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  }

  return {
    root, authorityRoot, db, files, authority, trustedPin, dbContext, fileContext,
    source, eventsPath, cleanup
  };
}

async function buildGenuine(options = {}) {
  const f = await buildRaw(options);
  const capture = await cadence.captureContinuitySeed({
    db: f.db.db, dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
    stagingRoot: path.join(f.root, 'seed')
  });
  const enrollment = await cadence.enrollContinuitySources({
    authority: f.authority, dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
    seedRef: capture.seedRef
  });
  const scope = admitAuthorityAllocationScope({ authority: f.authority, enrollmentOrState: enrollment });
  return { ...f, capture, enrollment, scope };
}

function installationContext(f) {
  return createInstallationContext({
    fileContext: f.fileContext,
    cohort: f.files.cohort,
    roots: f.files.roots,
    registry: f.files.registry,
    terrariumId: TID,
    incarnation: f.files.incarnations.N
  });
}

async function sealFirstCut(f) {
  const stagingRoot = path.join(f.root, 'cut-1');
  const candidate = await cadence.stageContinuityDelta({
    dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
    verifiedSeed: f.capture.seedRef, ownedStagingRoot: stagingRoot
  });
  const verifiedCut = verifyComponentDelta({ candidate, stagingRoot });
  const head = await cadence.commitContinuityHandoff({
    authority: f.authority, enrollment: f.enrollment, verifiedCut, source: f.source,
    stagingRoot, expectedHead: null
  });
  return { head, verifiedCut, stagingRoot };
}

// A genuine sealed head supersedes the genesis continuity owner, so a post-seal
// native merge requires the exact session fence rebound through public APIs.
function openPostSealSession(f) {
  const state = readAuthenticatedComponentState({ authority: f.authority, expectedTerrariumId: TID });
  const scope = admitAuthorityAllocationScope({ authority: f.authority, enrollmentOrState: state, session: null });
  const session = acquireComponentSession({ authority: f.authority, state });
  rebindComponentEnrollment({
    authority: f.authority, state, session, dbContext: f.dbContext, fileContext: f.fileContext,
    seedRef: f.capture.seedRef, source: f.source
  });
  return { state, session, scope };
}

function runChild(root, phase, config) {
  const configFile = path.join(root, `config-${phase}.json`);
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  return spawnSync(process.execPath, [CHILD, phase, configFile], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120000,
    env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR }
  });
}

// Test-only negative fixture: re-sign the stored enrollment payload with the
// fixture authority's own key after removing the explicit cohort contract, so
// the row is a genuinely signed "old" enrollment that predates enabledCohorts.
// No production code is modified; the private key stays in the fixture root and
// is never logged.
function forgeLegacySignedEnrollment(authorityRoot, terrariumId) {
  const privateKey = loadPrivateKey(readPrivateFile(path.join(authorityRoot, 'private_key.pem'), 'utf8'));
  const store = new Database(path.join(authorityRoot, 'authority.db'));
  try {
    const row = store.prepare(
      'SELECT signed_enrollment_json FROM authority_enrollments WHERE terrarium_id = ?'
    ).get(terrariumId);
    const envelope = JSON.parse(row.signed_enrollment_json);
    delete envelope.payload.enabledCohorts;
    envelope.signature = signFramedAttestation({
      privateKey, domain: DOMAIN_ENROLLMENT, payload: envelope.payload
    });
    const enrollmentSha256 = computeAttestationSha256(DOMAIN_ENROLLMENT, envelope.payload);
    store.prepare(
      'UPDATE authority_enrollments SET signed_enrollment_json = ?, enrollment_sha256 = ? WHERE terrarium_id = ?'
    ).run(JSON.stringify(envelope), enrollmentSha256, terrariumId);
  } finally {
    store.close();
  }
}

describe('BW-C20:F continuity interruption and durable admission', () => {
  test('after-flush interruption keeps protected pending and cold bootstrap refuses even after a raw preimage restore', async () => {
    let fired = false;
    const f = await buildGenuine({
      fault: (point, info) => {
        if (point === 'after-flush-before-committed' && info && info.transactionId === 'interrupt-c2' && !fired) {
          fired = true;
          throw new Error('injected-after-flush');
        }
      }
    });
    try {
      const context = installationContext(f);
      const first = await f.files.cohort.mergeContinuity({
        installationContext: context, transactionId: 'genesis-c1', events: [event(601)]
      });
      expect(first.status).toBe('COMMITTED');
      await sealFirstCut(f);

      const preimageBytes = fs.readFileSync(f.eventsPath);
      const post = openPostSealSession(f);
      try {
        const ev2 = event(602);
        await expect(f.files.cohort.mergeContinuity({
          installationContext: context, transactionId: 'interrupt-c2', events: [ev2]
        })).rejects.toThrow(/injected-after-flush/);

        // The genuine source mutation is on disk, but the source cursor did not advance
        // and the durable PREPARE intent is retained.
        expect(f.files.cohort.cursor().sequence).toBe('1');
        expect(JSON.parse(fs.readFileSync(f.eventsPath, 'utf8')).events.map(e => e.event_id))
          .toContain(ev2.event_id);
        expect(fs.readdirSync(path.join(f.files.journalRoot, 'intents'))).toContain('interrupt-c2.json');
      } finally {
        post.scope.release();
      }

      // Close the original process/cohort before the cold reopen attempt.
      f.files.cohort.close();
      f.db.close();
      f.authority.close();

      const protectedBefore = readAuthorityMeta(f.root);
      expect(protectedBefore.pending).toBeTruthy();
      expect(protectedBefore.pending.operationId).toBe('interrupt-c2');
      expect(protectedBefore.current.present).toBe(true);
      expect(protectedBefore.current.version).toBe('1');

      // The interrupted source (unknown post-flush JSON) is not a verified receipt:
      // the protected pending operation refuses a cold reopen before any capture.
      await expect(cadence.bootstrapContinuityComponent({
        authorityRoot: f.authorityRoot, trustedPin: f.trustedPin, expectedTerrariumId: TID
      })).rejects.toThrow(/pending/i);

      // Raw fixture restore of the exact preimage bytes plus intent removal.
      const restoreTmp = path.join(f.root, 'restore-events.json');
      fs.writeFileSync(restoreTmp, preimageBytes, { mode: 0o600 });
      fs.renameSync(restoreTmp, f.eventsPath);
      fs.unlinkSync(path.join(f.files.journalRoot, 'intents', 'interrupt-c2.json'));
      expect(fs.readFileSync(f.eventsPath).equals(preimageBytes)).toBe(true);

      await expect(cadence.bootstrapContinuityComponent({
        authorityRoot: f.authorityRoot, trustedPin: f.trustedPin, expectedTerrariumId: TID
      })).rejects.toThrow(/pending/i);

      // No authority CURRENT/PENDING rollback happened while refusing.
      const protectedAfter = readAuthorityMeta(f.root);
      expect(protectedAfter.pending).toEqual(protectedBefore.pending);
      expect(protectedAfter.current).toEqual(protectedBefore.current);
    } finally {
      f.cleanup();
    }
  });

  test.each([
    { label: 'absent', presentEmpty: false, present: false },
    { label: 'present-empty', presentEmpty: true, present: true }
  ])('genuine continuity enrollment records $label authority without a faked presence flag', async ({ presentEmpty, present }) => {
    const f = await buildGenuine({ presentEmpty });
    try {
      const meta = readAuthorityMeta(f.root);
      expect(meta.current.present).toBe(present);
      expect(meta.current.present).toBe(fs.existsSync(f.eventsPath));
      expect(meta.pending).toBeNull();
      if (presentEmpty) {
        expect(fs.lstatSync(f.eventsPath, { bigint: true }).nlink).toBe(2n);
        expect(fs.lstatSync(meta.current.allocation.linkPath, { bigint: true }).nlink).toBe(2n);
      } else {
        // Absence is physical absence, never a fabricated events file or portable payload.
        expect(fs.existsSync(f.eventsPath)).toBe(false);
        expect(meta.current.allocation).toBeNull();
        expect(fs.readdirSync(path.dirname(f.eventsPath))).toEqual([]);
      }
    } finally {
      f.cleanup();
    }
  });

  test('a NOOP merge of no events on an absent authority stays absent at cursor 0 and seals an idle first cut', async () => {
    const f = await buildGenuine();
    try {
      const context = installationContext(f);
      const noop = await f.files.cohort.mergeContinuity({
        installationContext: context, transactionId: 'noop-empty', events: []
      });
      expect(noop.status).toBe('NOOP');
      expect(noop.added).toBe(0);
      expect(f.files.cohort.cursor().sequence).toBe('0');
      expect(fs.existsSync(f.eventsPath)).toBe(false);

      const meta = readAuthorityMeta(f.root);
      expect(meta.current.present).toBe(false);
      expect(meta.pending).toBeNull();
      expect(meta.rows['continuity-noop:noop-empty']).toBeTruthy();

      const { head } = await sealFirstCut(f);
      expect(head.ordinal).toBe('1');
      const sealed = readAuthorityMeta(f.root);
      expect(sealed.current.present).toBe(false);
      expect(fs.existsSync(f.eventsPath)).toBe(false);

      // Ordinary synchronous bootstrap cannot process a continuity enrollment.
      expect(() => bootstrapColdComponent({
        authorityRoot: f.authorityRoot, trustedPin: f.trustedPin, expectedTerrariumId: TID
      })).toThrow(/Continuity-enabled enrollment requires bootstrapContinuityComponent/);
    } finally {
      f.cleanup();
    }
  });

  test('a protected NOOP operation identity survives a real process boundary', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-interruption-proc-'));
    fs.chmodSync(root, 0o700);
    const config = {
      authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'),
      filesRoot: path.join(root, 'files'),
      stagingRoot: path.join(root, 'staging'),
      terrariumId: TID
    };
    try {
      const p1 = runChild(root, 'p1', config);
      expect(p1.status).toBe(0);
      const first = JSON.parse(p1.stdout.trim().split('\n').pop());
      expect(first.eventsExists).toBe(true);
      expect(first.trustedPin).toBeDefined();
      // The original committed source version keeps its retained allocation hardlink.
      expect(first.sourceAllocationLinks).toBe(2);

      config.trustedPin = first.trustedPin;
      config.c1Event = first.c1Event;
      const p2 = runChild(root, 'p2', config);
      expect(p2.status).toBe(0);
      const second = JSON.parse(p2.stdout.trim().split('\n').pop());

      // Same NOOP input replays the durable NOOP receipt in a fresh process.
      expect(second.sameReplayStatus).toBe('NOOP');
      expect(second.sameReplayReplayed).toBe(true);
      expect(second.sameReplaySequence).toBe('1');

      // Different input on the NOOP id, and any reuse of the committed id, are refused.
      expect(second.differentRefused).toBe(true);
      expect(second.differentMessage).toMatch(/NOOP|conflict/i);
      expect(second.committedRefused).toBe(true);
      expect(second.committedMessage).toMatch(/conflict/i);

      // The refused attempts leave source, cursor, intents and custody untouched.
      expect(second.cursorUnchanged).toBe(true);
      expect(second.bytesUnchanged).toBe(true);
      expect(second.intentsUnchanged).toBe(true);
      expect(second.custodyUnchanged).toBe(true);
      // The sealed head remains the exact same point across the process boundary.
      expect(second.headSha256).toBe(first.headSha256);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a public foreign operation registry cannot mint main registry tokens', async () => {
    const foreign = createContinuityOperationRegistry();
    let foreignToken = null;
    const issued = await foreign.execute(
      { cohort: {}, transactionId: 'foreign-op', events: [] },
      operation => { foreignToken = operation; return 'issued'; }
    );
    expect(issued).toBe('issued');
    expect(foreignToken).toBeDefined();

    expect(() => getActiveContinuityOperation(foreignToken)).toThrow(/genuine cohort|not issued/i);
    expect(() => advanceNativeContinuityCustody(foreignToken)).toThrow();
    expect(() => getNativeContinuityOperationProof(foreignToken)).toThrow();
    expect(() => getActiveContinuityOperation({ kind: 'native-continuity-operation' })).toThrow();

    // The foreign registry is independent and its own token is ephemeral; the main
    // registry is never reachable or injectable from it.
    expect(() => foreign.lookup({ kind: 'native-continuity-operation' })).toThrow();
    expect(() => foreign.lookup(foreignToken)).toThrow();
  });

  test('an old signed enrollment lacking enabledCohorts is refused by both bootstrap entry points', async () => {
    const f = await buildGenuine();
    try {
      await sealFirstCut(f);
      f.files.cohort.close();
      f.db.close();
      f.authority.close();

      forgeLegacySignedEnrollment(f.authorityRoot, TID);

      expect(() => bootstrapColdComponent({
        authorityRoot: f.authorityRoot, trustedPin: f.trustedPin, expectedTerrariumId: TID
      })).toThrow(expect.objectContaining({
        code: 'SOURCE_CONTRACT_MISMATCH',
        message: expect.stringMatching(/lacks the explicit cohort contract/)
      }));

      await expect(cadence.bootstrapContinuityComponent({
        authorityRoot: f.authorityRoot, trustedPin: f.trustedPin, expectedTerrariumId: TID
      })).rejects.toMatchObject({
        code: 'SOURCE_CONTRACT_MISMATCH',
        message: expect.stringMatching(/lacks the explicit cohort contract/)
      });
    } finally {
      f.cleanup();
    }
  });

  test('a protected pending operation blocks merge, handoff and cold bootstrap without touching source, cursor or intents', async () => {
    let fired = false;
    const f = await buildGenuine({
      fault: (point, info) => {
        if (point === 'after-flush-before-committed' && info && info.transactionId === 'interrupt-c3' && !fired) {
          fired = true;
          throw new Error('injected-after-flush');
        }
      }
    });
    try {
      const context = installationContext(f);
      await f.files.cohort.mergeContinuity({
        installationContext: context, transactionId: 'genesis-c1', events: [event(701)]
      });
      const sealed = await sealFirstCut(f);
      const post = openPostSealSession(f);
      try {
        await expect(f.files.cohort.mergeContinuity({
          installationContext: context, transactionId: 'interrupt-c3', events: [event(702)]
        })).rejects.toThrow(/injected-after-flush/);

        // The protected pending row is authority-bound.
        expect(readAuthorityMeta(f.root).pending.operationId).toBe('interrupt-c3');

        const bytesAfterFault = fs.readFileSync(f.eventsPath);
        const cursorAfterFault = f.files.cohort.cursor();
        const intentsAfterFault = fs.readdirSync(path.join(f.files.journalRoot, 'intents')).sort();

        // 1) Another native merge refuses while the protected operation is pending.
        await expect(f.files.cohort.mergeContinuity({
          installationContext: context, transactionId: 'after-pending', events: [event(703)]
        })).rejects.toThrow(/pending/i);

        // 2) A continuity handoff refuses.
        await expect(cadence.commitContinuityHandoff({
          authority: f.authority,
          enrollment: f.enrollment,
          verifiedCut: sealed.verifiedCut,
          source: f.source,
          stagingRoot: sealed.stagingRoot,
          expectedHead: sealed.head.headSha256,
          session: post.session
        })).rejects.toThrow(/pending/i);

        // 3) A cold continuity bootstrap refuses.
        await expect(cadence.bootstrapContinuityComponent({
          authorityRoot: f.authorityRoot, trustedPin: f.trustedPin, expectedTerrariumId: TID
        })).rejects.toThrow(/pending/i);

        // Every refusal left source bytes, cursor and intents untouched.
        expect(fs.readFileSync(f.eventsPath).equals(bytesAfterFault)).toBe(true);
        expect(f.files.cohort.cursor()).toEqual(cursorAfterFault);
        expect(fs.readdirSync(path.join(f.files.journalRoot, 'intents')).sort()).toEqual(intentsAfterFault);
      } finally {
        post.scope.release();
      }
    } finally {
      f.cleanup();
    }
  });

  test('capture, enroll, stage and commit refuse a missing or forged continuity cadence', async () => {
    const f = await buildGenuine();
    try {
      const forged = Object.freeze({ kind: 'pilot-continuity-cadence' });
      const seedStaging = path.join(f.root, 'seed-cadence');
      expect(() => captureTrustedSeed({
        db: f.db.db, dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
        stagingRoot: seedStaging, continuity: undefined
      })).toThrow(/installation-lock cadence/);
      expect(() => captureTrustedSeed({
        db: f.db.db, dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
        stagingRoot: seedStaging, continuity: forged
      })).toThrow(/installation-lock cadence/);
      expect(() => enrollComponentSources({
        authority: f.authority, dbContext: f.dbContext, fileContext: f.fileContext,
        seedRef: f.capture.seedRef, source: f.source, continuity: forged
      })).toThrow(/installation-lock cadence/);
      expect(() => stageComponentDelta({
        dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
        verifiedSeed: f.capture.seedRef, ownedStagingRoot: path.join(f.root, 'cut-cadence'),
        continuity: forged
      })).toThrow(/installation-lock cadence/);
      expect(() => commitComponentHandoff({
        authority: f.authority, enrollment: f.enrollment, continuity: forged
      })).toThrow(/installation-lock cadence/);
      expect(() => assertContinuityCadence(forged, f.fileContext.roots))
        .toThrow(/installation-lock cadence/);
    } finally {
      f.cleanup();
    }
  });

  test('a genuine but stale continuity cadence is refused by a later operation', async () => {
    const f = await buildRaw();
    try {
      const seedModule = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
      const original = seedModule.captureTrustedSeed;
      const foreignRoots = { ...f.files.roots, N: path.join(f.root, 'foreign-N') };
      let captured = null;
      let foreignSourceError = null;
      const spy = jest.spyOn(seedModule, 'captureTrustedSeed').mockImplementation(args => {
        captured = args.continuity;
        try {
          assertContinuityCadence(args.continuity, foreignRoots);
        } catch (err) {
          foreignSourceError = err.message;
        }
        return original(args);
      });
      try {
        await cadence.captureContinuitySeed({
          db: f.db.db, dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
          stagingRoot: path.join(f.root, 'seed')
        });
      } finally {
        spy.mockRestore();
      }

      // While active the cadence is bound to its own source and rejects a foreign one.
      expect(captured).toBeTruthy();
      expect(foreignSourceError).toMatch(/another source/);
      // After the locked operation the capability is stale (no longer active).
      expect(() => assertContinuityCadence(captured, f.fileContext.roots))
        .toThrow(/installation-lock cadence/);
      // A later genuine operation refuses the stale capability.
      expect(() => captureTrustedSeed({
        db: f.db.db, dbContext: f.dbContext, fileContext: f.fileContext, source: f.source,
        stagingRoot: path.join(f.root, 'seed-2'), continuity: captured
      })).toThrow(/installation-lock cadence/);
    } finally {
      f.cleanup();
    }
  });
});
