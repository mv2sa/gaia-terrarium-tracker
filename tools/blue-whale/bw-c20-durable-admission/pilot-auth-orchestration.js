'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { createPilotDbFixture } = require('./pilot-db-fixtures');
const { createPilotFileFixture } = require('./pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');
const { provisionFixtureAuthority } = require('./pilot-component-authority');
const { admitAuthorityAllocationScope } = require('./pilot-file-security');
const { captureContinuitySeed, enrollContinuitySources, stageContinuityDelta,
  commitContinuityHandoff, bootstrapContinuityComponent } = require('./pilot-component-bootstrap-continuity');
const { verifyComponentDelta } = require('./pilot-component-verify');
const { createInstallationContext } = require('./pilot-file-continuity');
const { createPilotAuthService } = require('./pilot-auth-factory');
const { openAuthOutboxRecovery } = require('./pilot-auth-recovery');
const { captureAuthSourceBinding } = require('./pilot-auth-source-binding');
const { loadState, saveState, emptyState, createPasswordRecord } = require('../../../lib/local-auth-store');

const ACTOR_ID = '00000000-0000-4000-8000-0000000000a1';
const TARGET_ID = '00000000-0000-4000-8000-0000000000a2';
const CRASH_TARGET_ID = '00000000-0000-4000-8000-0000000000a3';
const ACTOR_PASSWORD = 'native-owner-actor-pass-1';
const TARGET_PASSWORD = 'native-owner-target-pass-1';
const CRASH_TARGET_PASSWORD = 'native-owner-crash-target-pass-1';
const SESSION_ID = 'native-owner-actor-session';
const OPERATION_ID = '00000000-0000-4000-8000-0000000000b1';
const CRASH_OPERATION_ID = '00000000-0000-4000-8000-0000000000b2';

function authDirFor(config) {
  if (config.authDir) return path.resolve(config.authDir);
  return path.join(path.dirname(path.resolve(config.filesRoot)), 'private-auth');
}

function seedAuthState(authFilePath) {
  saveState(authFilePath, {
    ...emptyState(),
    authorityRevision: 1,
    sessions: [{ expiresAt: '2099-01-01T00:00:00.000Z', id: SESSION_ID, userId: ACTOR_ID }],
    users: [
      { disabled: false, id: ACTOR_ID, password: createPasswordRecord(ACTOR_PASSWORD), removed: false,
        revocation_pending: false, role: 'owner', username: 'native-actor' },
      { disabled: false, id: TARGET_ID, password: createPasswordRecord(TARGET_PASSWORD), removed: false,
        revocation_pending: false, role: 'owner', username: 'native-target' },
      { disabled: false, id: CRASH_TARGET_ID, password: createPasswordRecord(CRASH_TARGET_PASSWORD), removed: false,
        revocation_pending: false, role: 'owner', username: 'native-crash-target' }
    ]
  });
}

function authMutationInput(operationId = OPERATION_ID, authorityRevision = 1, targetUserId = TARGET_ID) {
  return {
    action: 'demote_owner',
    actorLabel: 'Native Actor',
    actorPassword: ACTOR_PASSWORD,
    actorUserId: ACTOR_ID,
    authorityRevision,
    operationId,
    sessionId: SESSION_ID,
    subjectLabel: 'Native Target',
    targetUserId
  };
}

async function runAuthPhase1(config) {
  const authorityRoot = path.resolve(config.authorityRoot);
  const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });

  const dbFixture = createPilotDbFixture({ scratchRoot: config.dbDir, scale: 8, terrariumId: config.terrariumId });
  const fileFixture = createPilotFileFixture({
    root: config.filesRoot, terrariumId: config.terrariumId, historyRows: 5,
    continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true
  });

  const dbContext = mintPilotDbContext({ ledger: dbFixture.ledger, dbPath: dbFixture.dbPath, epoch: dbFixture.epoch, registry: dbFixture.registry });
  const fileContext = mintPilotFileContext({ cohort: fileFixture.cohort, roots: fileFixture.roots, registry: fileFixture.registry,
    journalRoot: fileFixture.journalRoot, incarnations: fileFixture.incarnations });

  const stagingRoot = path.resolve(config.stagingRoot);
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const seedStaging = path.join(stagingRoot, 'seed-c1');
  const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };

  const { seedRef } = await captureContinuitySeed({ db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedStaging });

  // Native auth initial state is generated BEFORE signed enrollment, so its canonical path,
  // directory identity, retained initial allocation/bytes/hash and auth version are bound into the
  // signed enrollment and re-validated by every ordinary consumer.
  const authDir = authDirFor(config);
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const authFilePath = path.join(authDir, 'local-auth.json');
  seedAuthState(authFilePath);
  const authSource = captureAuthSourceBinding({ authDir, authFilePath, authVersion: 1 });

  const enrollment = await enrollContinuitySources({ authority, dbContext, fileContext, seedRef, source, authSource });

  const allocScope = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });
  try {
    const installationContext = createInstallationContext({
      fileContext, cohort: fileFixture.cohort, roots: fileFixture.roots, registry: fileFixture.registry,
      terrariumId: config.terrariumId, incarnation: fileFixture.incarnations.N
    });

    const authService = createPilotAuthService({
      authDir, authority, cohort: fileFixture.cohort, enrollment, fileContext, installationContext,
      scratchRoot: path.resolve(config.filesRoot), crashInjector: config.crashInjector
    });
    await authService.ready();
    const result = await authService.demoteOwner(authMutationInput());
    if (result.status !== 200 || result.phase !== 'complete') {
      throw new Error(`Native auth demotion did not complete: ${JSON.stringify(result)}`);
    }
    await authService.close();

    const stagingCut1 = path.join(stagingRoot, 'cut-1');
    const candidate1 = await stageContinuityDelta({ dbContext, fileContext, source, parentVerifiedCut: null,
      ownedStagingRoot: stagingCut1, verifiedSeed: seedRef });
    const verifiedCut1 = verifyComponentDelta({ candidate: candidate1, parentVerifiedCut: null, stagingRoot: stagingCut1 });
    const head1 = await commitContinuityHandoff({ authority, enrollment, verifiedCut: verifiedCut1, source,
      stagingRoot: stagingCut1, expectedHead: null });

    dbFixture.close();
    fileFixture.cohort.close();
    authority.close();
    return { trustedPin, authDir, c1CutSha256: verifiedCut1.sha256, c1HeadSha256: head1.headSha256, seedSha256: seedRef.sha256 };
  } finally {
    allocScope.release();
  }
}

async function runAuthPhase2Crash(config) {
  const fault = point => {
    if (point === 'after_authority_save') {
      const proc = require('./pilot-component-authority-process').currentProcessIdentity();
      process.stdout.write(JSON.stringify({ status: 'CRASHED', exitCode: 42, pid: proc.pid, isDead: true, point }) + '\n');
      process.exit(42);
    }
  };
  const bootstrap = await bootstrapContinuityComponent({
    authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
  });
  try {
    const authDir = authDirFor(config);
    const authService = createPilotAuthService({
      authDir, authority: bootstrap.authority, cohort: bootstrap.source.fileCohort,
      enrollment: bootstrap.enrollment, fileContext: bootstrap.fileContext,
      installationContext: bootstrap.installationContext, scratchRoot: path.resolve(config.filesRoot),
      crashInjector: fault
    });
    await authService.ready();
    // P1's demotion revoked sessions for its TARGET, never for the actor: the P1 actor session must
    // still be live. No fixture-protected direct session write is authorized after C1.
    const liveState = loadState(path.join(authDir, 'local-auth.json'));
    await authService.demoteOwner(authMutationInput(CRASH_OPERATION_ID, liveState.authorityRevision, CRASH_TARGET_ID));
    throw new Error('Auth crash phase did not terminate at its native fault point');
  } finally {
    try { bootstrap.close(); } catch (_) {}
  }
}

async function runAuthPhase2(config) {
  // If the owned auth operation is already pending (e.g. the caller drove the crash), do not spawn
  // a duplicate crash child; recover that exact operation instead.
  const pendingExists = (() => {
    try {
      const Database = require('better-sqlite3');
      const db = new Database(path.join(path.resolve(config.authorityRoot), 'authority.db'), { readonly: true, fileMustExist: true });
      try {
        const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get('auth-outbox-pending-v1');
        if (!row) return false;
        const pending = JSON.parse(row.value);
        return pending && pending.operationId === CRASH_OPERATION_ID;
      } finally { db.close(); }
    } catch (_) { return false; }
  })();

  if (!pendingExists) {
    const crashInputFile = path.join(path.resolve(config.authorityRoot), '..', 'auth-crash-input.json');
    fs.writeFileSync(crashInputFile, JSON.stringify(config), { mode: 0o600 });
    const crashChild = cp.spawnSync(process.execPath, [__filename.replace('pilot-auth-orchestration.js', 'pilot-component-bootstrap-worker.js'),
      'auth-p2-crash', crashInputFile], {
      cwd: path.resolve(config.authorityRoot, '..'),
      encoding: 'utf8',
      timeout: 120000,
      env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR,
        BW_C20_TEST_ENGINE_DIR: config.toolsDir || process.env.BW_C20_TEST_ENGINE_DIR || '' }
    });
    if (crashChild.status !== 42) {
      throw new Error(`Auth crash child failed to exit at its native fault point: exit ${crashChild.status}. Stderr: ${crashChild.stderr}`);
    }
  }

  const authDir = authDirFor(config);
  const recovery = openAuthOutboxRecovery({
    authDir, authorityRoot: config.authorityRoot, expectedHeadSha256: config.c1HeadSha256 || config.expectedHeadSha256,
    expectedTerrariumId: config.terrariumId, operationId: CRASH_OPERATION_ID, trustedPin: config.trustedPin
  });
  let sealResult;
  try {
    const preview = recovery.preview();
    if (!preview.actionable || preview.phase !== 'AUTHORITY_FINALIZED') {
      throw new Error(`Unexpected auth recovery preview: phase ${preview.phase}, actionable ${preview.actionable}`);
    }
    const resumed = await recovery.resume({ apply: true });
    if (resumed.status !== 'COMPLETE') throw new Error('Auth recovery resume failed to reach COMPLETE');
    sealResult = await recovery.seal({ ownedStagingRoot: path.join(path.resolve(config.stagingRoot), 'cut-2'), apply: true });
    if (sealResult.ordinal !== '2') throw new Error('Auth recovery seal did not produce C2');
  } finally {
    recovery.close();
  }

  const c2 = await bootstrapContinuityComponent({
    authorityRoot: config.authorityRoot, expectedTerrariumId: config.terrariumId, trustedPin: config.trustedPin
  });
  return { c2, sealResult };
}

module.exports = {
  ACTOR_ID,
  CRASH_OPERATION_ID,
  CRASH_TARGET_ID,
  OPERATION_ID,
  SESSION_ID,
  TARGET_ID,
  authDirFor,
  authMutationInput,
  runAuthPhase1,
  runAuthPhase2,
  runAuthPhase2Crash,
  seedAuthState
};
