'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const Database = require('better-sqlite3');

const auth = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { createPilotDbFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { seedTerrariumFixtureData } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { createPilotFileCohort, createCostCounters } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const { mintPilotDbContext, mintPilotFileContext } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { admitAuthorityAllocationScope } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const { currentProcessIdentity } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');

const { makeSafeScratchDir, isPidAlive, captureAuthorityMetaSnapshot } = require('./bw-recovery-security-fixture');

const CONTINUITY = 'continuity-current-v1';
const PENDING = 'continuity-reserved-pending-v1';
const TICKET = 'continuity-reserved-ticket-v1';

const TOOLS = '../../tools/blue-whale/bw-c20-durable-admission';
const NODE_PATH = [process.env.NODE_PATH, path.resolve(__dirname, '../../node_modules')].filter(Boolean).join(':');

const INITIAL_EVENTS = [
  { event_id: '00000000-0000-4000-8000-000000000101', timestamp: '2026-10-01T09:00:00.000Z', transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: 'keeper_c1' },
  { event_id: '00000000-0000-4000-8000-000000000102', timestamp: '2026-10-01T09:01:00.000Z', transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: 'keeper_c1b' }
];

function makeScratchDir(prefix = 'bw-env-') {
  return makeSafeScratchDir(prefix);
}

function readMetaJson(authorityRoot, key) {
  const dbPath = path.join(authorityRoot, 'authority.db');
  if (!fs.existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try { const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key); return row ? JSON.parse(row.value) : null; }
  finally { db.close(); }
}

function readEnrollmentContract(authorityRoot) {
  const dbPath = path.join(authorityRoot, 'authority.db');
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT signed_enrollment_json FROM authority_enrollments LIMIT 1').get();
    return row ? JSON.parse(row.signed_enrollment_json).payload : null;
  } finally { db.close(); }
}

/**
 * Creates a genuinely enrolled allocation fixture, selecting birth wrappers when
 * birthEnabled so an observation_birth + recovery v5 enrollment is possible.
 */
async function createEnvelopeEnrolledFixture({
  tmpDir,
  subName = 'env',
  terrariumId = 'forest-1',
  historyRows = 5,
  continuityEnabled = true,
  reservedPublication = true,
  recoveryEnabled = true,
  birthEnabled = false,
  fault = () => {}
} = {}) {
  const authorityRoot = path.join(tmpDir, `auth-${subName}`);
  const filesRoot = path.join(tmpDir, `files-${subName}`);
  const dbRoot = path.join(tmpDir, `db-${subName}`);
  const seedRoot = path.join(tmpDir, `seed-${subName}`);

  const dbFixture = createPilotDbFixture({ scratchRoot: dbRoot, scale: 8, terrariumId });

  fs.mkdirSync(filesRoot, { recursive: true, mode: 0o700 });
  const roots = { N: path.join(filesRoot, 'N'), T: path.join(filesRoot, 'T'), R: path.join(filesRoot, 'R') };
  for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true, mode: 0o700 });
  if (continuityEnabled) fs.mkdirSync(path.join(roots.N, 'keeper-continuity'), { mode: 0o700 });
  const journalRoot = path.join(filesRoot, 'pilot-journal');
  fs.mkdirSync(journalRoot, { recursive: true, mode: 0o700 });

  const registry = {
    version: 1,
    terrariums: [{ id: terrariumId, name: `Generated ${terrariumId}`, has_camera: false, has_sensors: false }],
    contexts: {}
  };
  seedTerrariumFixtureData({ roots, terrariumId, registry, historyRows });

  const incarnations = { N: 'inc-n-pilot-1', T: 'inc-t-pilot-1', R: 'inc-r-pilot-1' };
  const costTracker = createCostCounters();
  const cohort = createPilotFileCohort({
    root: filesRoot, terrariumId, historyRows, fault, roots, journalRoot, registry, incarnations, costTracker,
    continuityEnabled: Boolean(continuityEnabled), birthEnabled: Boolean(birthEnabled),
    reservedPublication: Boolean(reservedPublication), recoveryEnabled: Boolean(recoveryEnabled)
  });

  const fileFixture = {
    root: filesRoot, journalRoot, roots, registry, incarnations, cohort, costs: costTracker,
    cleanup: () => { try { cohort.close(); } catch (_) {} if (fs.existsSync(filesRoot)) fs.rmSync(filesRoot, { recursive: true, force: true }); }
  };

  const dbContext = mintPilotDbContext({ ledger: dbFixture.ledger, dbPath: dbFixture.dbPath, epoch: dbFixture.epoch, registry: dbFixture.registry });
  const fileContext = mintPilotFileContext({ cohort: fileFixture.cohort, roots: fileFixture.roots, registry: fileFixture.registry, journalRoot: fileFixture.journalRoot, incarnations: fileFixture.incarnations });
  const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };

  const prov = auth.provisionFixtureAuthority({ authorityRoot });
  const authority = prov.authority;
  const trustedPin = prov.trustedPin;

  const captureSeed = birthEnabled
    ? require(`${TOOLS}/pilot-component-bootstrap-birth`).captureBirthSeed
    : require(`${TOOLS}/pilot-component-bootstrap-continuity`).captureContinuitySeed;
  const enrollSources = birthEnabled
    ? require(`${TOOLS}/pilot-component-bootstrap-birth`).enrollBirthSources
    : require(`${TOOLS}/pilot-component-bootstrap-continuity`).enrollContinuitySources;

  const seedArgs = { db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot };
  if (!birthEnabled) seedArgs.authority = authority;
  const { seedRef } = await captureSeed(seedArgs);
  const enrollment = await enrollSources({ authority, dbContext, fileContext, seedRef, source });
  const allocScopeHandle = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });

  return {
    authorityRoot, dbFixture, fileFixture, dbContext, fileContext, source, prov, authority, trustedPin,
    seedRef, enrollment, allocScopeHandle,
    cleanup: () => {
      try { allocScopeHandle.release(); } catch (_) {}
      try { fileFixture.cleanup(); } catch (_) {}
      try { dbFixture.close(); } catch (_) {}
      try { authority.close(); } catch (_) {}
    }
  };
}

/**
 * Creates a genuinely enrolled fixture whose C1 is sealed with a NONEMPTY native
 * continuity events document, then opens the post-C1 session. Runs in-process.
 */
async function setupNonEmptyC1({
  tmpDir,
  subName = 'env',
  terrariumId = 'forest-1',
  birthEnabled = false,
  initialEventCount = 2,
  fault = () => {}
} = {}) {
  const fix = await createEnvelopeEnrolledFixture({
    tmpDir, subName, terrariumId, birthEnabled, recoveryEnabled: true, reservedPublication: true, continuityEnabled: true, fault
  });

  const { createInstallationContext } = require(`${TOOLS}/pilot-file-continuity`);
  const installCtx = createInstallationContext({
    fileContext: fix.fileContext, cohort: fix.fileFixture.cohort, roots: fix.fileFixture.roots,
    registry: fix.fileFixture.registry, terrariumId, incarnation: fix.fileFixture.incarnations.N
  });

  if (initialEventCount === 2) {
    await fix.fileFixture.cohort.mergeContinuity({
      installationContext: installCtx, transactionId: `tx-c1-merge-${subName}`, events: INITIAL_EVENTS.map(e => ({ ...e }))
    });
  } else {
    const t = await fix.fileFixture.cohort.reserveContinuity({
      installationContext: installCtx, transactionId: `tx-c1-res-${subName}`, event: { ...INITIAL_EVENTS[0] }
    });
    await fix.fileFixture.cohort.publishReservedContinuity({ installationContext: installCtx, ticket: t });
  }

  const stageDelta = birthEnabled
    ? require(`${TOOLS}/pilot-component-bootstrap-birth`).stageBirthDelta
    : require(`${TOOLS}/pilot-component-bootstrap-continuity`).stageContinuityDelta;
  const commitHandoff = birthEnabled
    ? require(`${TOOLS}/pilot-component-bootstrap-birth`).commitBirthHandoff
    : require(`${TOOLS}/pilot-component-bootstrap-continuity`).commitContinuityHandoff;
  const { verifyComponentDelta } = require(`${TOOLS}/pilot-component-verify`);

  const cut1 = path.join(tmpDir, `cut1-${subName}`);
  const candidate1 = await stageDelta({ dbContext: fix.dbContext, fileContext: fix.fileContext, source: fix.source,
    parentVerifiedCut: null, ownedStagingRoot: cut1, verifiedSeed: fix.seedRef, authority: fix.authority });
  const verifiedCut1 = verifyComponentDelta({ candidate: candidate1, parentVerifiedCut: null, stagingRoot: cut1 });
  const head1 = await commitHandoff({ authority: fix.authority, enrollment: fix.enrollment, verifiedCut: verifiedCut1,
    source: fix.source, stagingRoot: cut1, expectedHead: null });

  const state1 = auth.readAuthenticatedComponentState({ authority: fix.authority, expectedTerrariumId: terrariumId });
  const session1 = auth.acquireComponentSession({ authority: fix.authority, state: state1 });
  const reboundEnrollment = auth.rebindComponentEnrollment({ authority: fix.authority, session: session1, state: state1,
    dbContext: fix.dbContext, fileContext: fix.fileContext, seedRef: fix.seedRef, source: fix.source });

  return { fix, installCtx, head1, state1, session1, reboundEnrollment, verifiedCut1, cut1 };
}

function spawnNode(args, { timeout = 30000 } = {}) {
  return cp.spawnSync(process.execPath, [__filename, ...args], {
    env: { ...process.env, NODE_PATH }, timeout
  });
}

/**
 * Owner child scenario: builds a nonempty C1, runs an owned v5 operation, and
 * terminates with process.exit(42) INSIDE the cohort fault hook (locks held).
 */
async function runOwnerScenario(config) {
  const {
    tmpDir, subName, terrariumId, birthEnabled, initialEventCount,
    phase, faultPoint, txId, event, appendObservationFirst, observationTxId
  } = config;
  const proc = currentProcessIdentity();
  let scenario = null;

  const emit = () => {
    const fix = scenario.fix;
    console.log('ENVELOPE_INFO:' + JSON.stringify({
      pid: proc.pid, bootId: proc.bootId, startTicks: proc.startTicks,
      authorityRoot: fix.authorityRoot, trustedPin: fix.trustedPin, head1: scenario.head1,
      roots: fix.fileFixture.roots, journalRoot: fix.fileFixture.journalRoot, dbPath: fix.dbFixture.dbPath,
      terrariumId, txId, c1Current: readMetaJson(fix.authorityRoot, CONTINUITY)
    }));
  };

  scenario = await setupNonEmptyC1({
    tmpDir, subName, terrariumId, birthEnabled, initialEventCount,
    fault: (point) => { if (point === faultPoint) { emit(); process.exit(42); } }
  });

  const cohort = scenario.fix.fileFixture.cohort;
  const installCtx = scenario.installCtx;
  if (appendObservationFirst) {
    await cohort.appendObservation({
      transactionId: observationTxId, terrariumId,
      record: { timestamp: '2026-10-01T10:30:00.000Z', resident_sighted: true, resident_notes: 'legitimate native extra' }
    });
  }
  if (phase === 'reserve') {
    await cohort.reserveContinuity({ installationContext: installCtx, transactionId: txId, event });
  } else {
    const ticket = await cohort.reserveContinuity({ installationContext: installCtx, transactionId: txId, event });
    await cohort.publishReservedContinuity({ installationContext: installCtx, ticket });
  }
  console.error('Target fault point was not reached: ' + faultPoint);
  process.exit(1);
}

/**
 * Recoverer child scenario: opens authentic recovery and runs resume/seal with a
 * fault hook, exiting 43 inside the recovery fault (fence held).
 */
async function runRecovererScenario(config) {
  const {
    authorityRoot, trustedPin, expectedTerrariumId, transactionId,
    expectedHeadSha256, ownedStagingRoot, resumeFirst, seal, recoveryFaultPoint
  } = config;
  const proc = currentProcessIdentity();
  const recovery = auth.openReservedContinuityRecovery({
    authorityRoot, trustedPin, expectedTerrariumId, transactionId, expectedHeadSha256,
    fault: (point) => {
      if (point === recoveryFaultPoint) {
        console.log('RECOVERER_INFO:' + JSON.stringify({ pid: proc.pid, point }));
        process.exit(43);
      }
    }
  });
  if (resumeFirst) await recovery.resume({ apply: true });
  if (seal) await recovery.seal({ ownedStagingRoot, apply: true });
  console.log('RECOVERER_INFO:' + JSON.stringify({ pid: proc.pid, point: 'none' }));
  process.exit(0);
}

/**
 * Spawns the owner child via this helper's own CLI entrypoint.
 */
function runEnvelopeChild({
  tmpDir,
  subName = 'env-child',
  terrariumId = 'forest-1',
  birthEnabled = false,
  initialEventCount = 2,
  phase = 'publish',
  faultPoint = 'publishprepare',
  txId = 'tx-env-1',
  event = null,
  appendObservationFirst = false,
  observationTxId = 'tx-legit-obs-1'
} = {}) {
  const testEvent = event || { event_id: '00000000-0000-4000-8000-000000000301', timestamp: '2026-10-02T10:00:00.000Z', transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: 'keeper_env' };
  const config = { tmpDir, subName, terrariumId, birthEnabled, initialEventCount, phase, faultPoint, txId, event: testEvent, appendObservationFirst, observationTxId };
  const result = spawnNode(['owner', JSON.stringify(config)]);
  const stdout = result.stdout ? result.stdout.toString('utf8') : '';
  const stderr = result.stderr ? result.stderr.toString('utf8') : '';
  const match = stdout.match(/ENVELOPE_INFO:(.+)/);
  if (!match) {
    throw new Error(`Child failed to reach fault point "${faultPoint}". Exit ${result.status}.\nStderr: ${stderr}\nStdout: ${stdout}`);
  }
  const payload = JSON.parse(match[1]);
  payload.exitCode = result.status;
  payload.isDead = !isPidAlive(payload.pid);
  return payload;
}

/**
 * Spawns the authentic recoverer child via this helper's own CLI entrypoint.
 */
function runEnvelopeRecoverer({
  authorityRoot,
  trustedPin,
  expectedTerrariumId = 'forest-1',
  transactionId,
  expectedHeadSha256,
  ownedStagingRoot,
  resumeFirst = true,
  seal = true,
  recoveryFaultPoint = 'recovery-after-seal'
} = {}) {
  const config = { authorityRoot, trustedPin, expectedTerrariumId, transactionId, expectedHeadSha256, ownedStagingRoot, resumeFirst, seal, recoveryFaultPoint };
  const result = spawnNode(['recoverer', JSON.stringify(config)]);
  const stdout = result.stdout ? result.stdout.toString('utf8') : '';
  const stderr = result.stderr ? result.stderr.toString('utf8') : '';
  const match = stdout.match(/RECOVERER_INFO:(.+)/);
  const payload = match ? JSON.parse(match[1]) : { point: null };
  payload.status = result.status;
  payload.supported = Boolean(match);
  payload.stderr = stderr;
  return payload;
}

module.exports = {
  makeScratchDir,
  isPidAlive,
  captureAuthorityMetaSnapshot,
  readMetaJson,
  readEnrollmentContract,
  runEnvelopeChild,
  runEnvelopeRecoverer,
  CONTINUITY,
  PENDING,
  TICKET
};

if (require.main === module) {
  const mode = process.argv[2];
  let config = {};
  try { config = JSON.parse(process.argv[3] || '{}'); }
  catch (err) { console.error('Invalid helper config JSON'); process.exit(1); }
  const handler = mode === 'owner' ? runOwnerScenario : (mode === 'recoverer' ? runRecovererScenario : null);
  if (!handler) { console.error('Unknown helper mode: ' + mode); process.exit(1); }
  handler(config).catch(err => { console.error('Helper child failed:', err.message); process.exit(1); });
}
