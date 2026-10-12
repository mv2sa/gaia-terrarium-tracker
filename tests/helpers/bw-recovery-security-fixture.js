'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const Database = require('better-sqlite3');

const auth = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { createPilotDbFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  createPilotFileFixture,
  seedTerrariumFixtureData
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  createPilotFileCohort,
  createCostCounters
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const {
  mintPilotDbContext,
  mintPilotFileContext
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  captureContinuitySeed,
  enrollContinuitySources,
  stageContinuityDelta,
  commitContinuityHandoff
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  verifyComponentDelta
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  admitAuthorityAllocationScope
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const {
  createInstallationContext
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const {
  makeContinuityTestEvent
} = require('./bw-reserved-publication-fixture');

/**
 * Creates an isolated scratch directory under process.env.TMPDIR or os.tmpdir().
 * Never uses hardcoded personal paths.
 */
function makeSafeScratchDir(prefix = 'bw-rec-sec-') {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR)
    ? path.resolve(process.env.TMPDIR)
    : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

/**
 * Checks whether an operating system process PID is currently alive.
 */
function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

/**
 * Strict allowlisted keys for authority_meta table snapshots.
 * Never queries or returns private keys, credentials, or arbitrary unapproved metadata.
 */
const ALLOWED_META_KEYS = Object.freeze([
  'continuity-reserved-pending-v1',
  'continuity-reserved-ticket-v1',
  'continuity-reservation-state-v1',
  'continuity-reserved-completions-v1',
  'continuity-reserved-witness-v1',
  'continuity-recovery-fence-v1',
  'continuity-current-v1',
  'continuity-spec-metadata-v1'
]);

/**
 * Captures an allowlisted snapshot of authority_meta table from authority.db.
 */
function captureAuthorityMetaSnapshot(authorityRoot) {
  const dbPath = path.join(authorityRoot, 'authority.db');
  if (!fs.existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const placeholders = ALLOWED_META_KEYS.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT key, value FROM authority_meta WHERE key IN (${placeholders}) ORDER BY key ASC`
    ).all(...ALLOWED_META_KEYS);

    const result = {};
    for (const key of ALLOWED_META_KEYS) {
      result[key] = undefined;
    }
    for (const row of rows) {
      try {
        result[row.key] = JSON.parse(row.value);
      } catch (_) {
        result[row.key] = row.value;
      }
    }
    return result;
  } finally {
    db.close();
  }
}

/**
 * Captures filesystem state for continuity authority, reservations, and journal.
 */
function captureFilesystemSnapshot({ roots, journalRoot }) {
  const snapshot = {
    eventsExists: false,
    eventsContent: null,
    sidecarExists: false,
    sidecarContent: null,
    intents: [],
    publicationsExists: false,
    publicationsContent: null,
    tipExists: false,
    tipContent: null
  };

  if (roots && roots.N) {
    const eventsPath = path.join(roots.N, 'keeper-continuity', 'events.json');
    if (fs.existsSync(eventsPath)) {
      snapshot.eventsExists = true;
      snapshot.eventsContent = fs.readFileSync(eventsPath, 'utf8');
    }
    const sidecarPath = path.join(roots.N, 'keeper-continuity', 'reservations.json');
    if (fs.existsSync(sidecarPath)) {
      snapshot.sidecarExists = true;
      snapshot.sidecarContent = fs.readFileSync(sidecarPath, 'utf8');
    }
  }

  if (journalRoot) {
    const intentsDir = path.join(journalRoot, 'intents');
    if (fs.existsSync(intentsDir)) {
      const files = fs.readdirSync(intentsDir).sort();
      snapshot.intents = files.map(file => ({
        file,
        content: fs.readFileSync(path.join(intentsDir, file), 'utf8')
      }));
    }
    const pubsPath = path.join(journalRoot, 'publications', 'publications.jsonl');
    if (fs.existsSync(pubsPath)) {
      snapshot.publicationsExists = true;
      snapshot.publicationsContent = fs.readFileSync(pubsPath, 'utf8');
    }
    const tipPath = path.join(journalRoot, 'publications', 'publication-tip.json');
    if (fs.existsSync(tipPath)) {
      snapshot.tipExists = true;
      snapshot.tipContent = fs.readFileSync(tipPath, 'utf8');
    }
  }

  return snapshot;
}

/**
 * Standalone genuine fixture enrollment factory.
 * Explicitly wires recoveryEnabled: Boolean(recoveryEnabled) through public cohort and context factories.
 */
async function createRecoveryEnrolledAllocationFixture({
  tmpDir,
  subName = 'rec-alloc',
  terrariumId = 'forest-1',
  historyRows = 5,
  continuityEnabled = true,
  reservedPublication = true,
  recoveryEnabled = true,
  birthEnabled = false,
  fault = () => {}
} = {}) {
  const authorityRoot = path.join(tmpDir, subName ? `auth-${subName}` : 'authority');
  const filesRoot = path.join(tmpDir, subName ? `files-${subName}` : 'files');
  const dbRoot = path.join(tmpDir, subName ? `db-${subName}` : 'db');
  const seedRoot = path.join(tmpDir, subName ? `seed-${subName}` : 'seed-c1');

  const dbFixture = createPilotDbFixture({
    scratchRoot: dbRoot,
    scale: 8,
    terrariumId
  });

  fs.mkdirSync(filesRoot, { recursive: true, mode: 0o700 });
  const roots = {
    N: path.join(filesRoot, 'N'),
    T: path.join(filesRoot, 'T'),
    R: path.join(filesRoot, 'R')
  };
  for (const r of Object.values(roots)) {
    fs.mkdirSync(r, { recursive: true, mode: 0o700 });
  }
  if (continuityEnabled) fs.mkdirSync(path.join(roots.N, 'keeper-continuity'), { mode: 0o700 });
  const journalRoot = path.join(filesRoot, 'pilot-journal');
  fs.mkdirSync(journalRoot, { recursive: true, mode: 0o700 });

  const registry = {
    version: 1,
    terrariums: [{ id: terrariumId, name: `Generated ${terrariumId}`, has_camera: false, has_sensors: false }],
    contexts: {}
  };

  seedTerrariumFixtureData({
    roots,
    terrariumId,
    registry,
    historyRows
  });

  const incarnations = { N: 'inc-n-pilot-1', T: 'inc-t-pilot-1', R: 'inc-r-pilot-1' };
  const costTracker = createCostCounters();

  const cohort = createPilotFileCohort({
    root: filesRoot,
    terrariumId,
    historyRows,
    fault,
    roots,
    journalRoot,
    registry,
    incarnations,
    costTracker,
    continuityEnabled: Boolean(continuityEnabled),
    birthEnabled: Boolean(birthEnabled),
    reservedPublication: Boolean(reservedPublication),
    recoveryEnabled: Boolean(recoveryEnabled)
  });

  const fileFixture = {
    root: filesRoot,
    journalRoot,
    roots,
    registry,
    incarnations,
    cohort,
    costs: costTracker,
    cleanup: () => {
      try { cohort.close(); } catch (_) {}
      if (fs.existsSync(filesRoot)) {
        fs.rmSync(filesRoot, { recursive: true, force: true });
      }
    }
  };

  const dbContext = mintPilotDbContext({
    ledger: dbFixture.ledger,
    dbPath: dbFixture.dbPath,
    epoch: dbFixture.epoch,
    registry: dbFixture.registry
  });

  const fileContext = mintPilotFileContext({
    cohort: fileFixture.cohort,
    roots: fileFixture.roots,
    registry: fileFixture.registry,
    journalRoot: fileFixture.journalRoot,
    incarnations: fileFixture.incarnations
  });

  const source = {
    dbLedger: dbFixture.ledger,
    fileCohort: fileFixture.cohort
  };

  const prov = auth.provisionFixtureAuthority({ authorityRoot });
  const authority = prov.authority;
  const trustedPin = prov.trustedPin;

  const { seedRef } = await captureContinuitySeed({
    authority,
    enrollment: null,
    db: dbFixture.db,
    dbContext,
    fileContext,
    source,
    stagingRoot: seedRoot
  });

  const enrollment = await enrollContinuitySources({
    authority,
    dbContext,
    fileContext,
    seedRef,
    source
  });

  const allocScopeHandle = admitAuthorityAllocationScope({
    authority,
    enrollmentOrState: enrollment
  });

  function cleanup() {
    if (allocScopeHandle) {
      try { allocScopeHandle.release(); } catch (_) {}
    }
    if (fileFixture) {
      try { fileFixture.cleanup(); } catch (_) {}
    }
    if (dbFixture) {
      try { dbFixture.close(); } catch (_) {}
    }
    if (authority) {
      try { authority.close(); } catch (_) {}
    }
  }

  return {
    authorityRoot,
    dbFixture,
    fileFixture,
    dbContext,
    fileContext,
    source,
    prov,
    authority,
    trustedPin,
    seedRef,
    enrollment,
    allocScopeHandle,
    cleanup
  };
}

/**
 * Creates genuine Post-C1 fixture with explicit recoveryEnabled setting.
 */
async function createRecoveryPostC1FaultFixture({
  tmpDir,
  subName,
  continuityEnabled = true,
  reservedPublication = true,
  recoveryEnabled = true,
  birthEnabled = false,
  fault = null,
  getArmedFault = () => null
} = {}) {
  const fix = await createRecoveryEnrolledAllocationFixture({
    tmpDir,
    subName,
    birthEnabled,
    continuityEnabled,
    reservedPublication,
    recoveryEnabled,
    historyRows: 5,
    fault: (point, data) => {
      if (typeof fault === 'function') {
        fault(point, data);
      }
      const armed = getArmedFault();
      if (armed && armed === point) {
        throw new Error(`INJECTED_FAULT_${point}`);
      }
    }
  });

  const cut1Staging = path.join(tmpDir, `staging-cut1-${subName}`);
  const candidate1 = await stageContinuityDelta({
    dbContext: fix.dbContext,
    fileContext: fix.fileContext,
    source: fix.source,
    parentVerifiedCut: null,
    ownedStagingRoot: cut1Staging,
    verifiedSeed: fix.seedRef,
    authority: fix.authority
  });

  const verifiedCut1 = verifyComponentDelta({
    candidate: candidate1,
    parentVerifiedCut: null,
    stagingRoot: cut1Staging
  });

  const head1 = await commitContinuityHandoff({
    authority: fix.authority,
    enrollment: fix.enrollment,
    verifiedCut: verifiedCut1,
    source: fix.source,
    stagingRoot: cut1Staging,
    expectedHead: null
  });

  const state1 = auth.readAuthenticatedComponentState({
    authority: fix.authority,
    expectedTerrariumId: 'forest-1'
  });

  const session1 = auth.acquireComponentSession({
    authority: fix.authority,
    state: state1
  });

  const reboundEnrollment = auth.rebindComponentEnrollment({
    authority: fix.authority,
    session: session1,
    state: state1,
    dbContext: fix.dbContext,
    fileContext: fix.fileContext,
    seedRef: fix.seedRef,
    source: fix.source
  });

  const cut2PreStaging = path.join(tmpDir, `staging-cut2-idle-${subName}`);
  const candidate2 = await stageContinuityDelta({
    dbContext: fix.dbContext,
    fileContext: fix.fileContext,
    source: fix.source,
    parentVerifiedCut: verifiedCut1,
    ownedStagingRoot: cut2PreStaging,
    session: session1,
    authority: fix.authority
  });

  const verifiedCut2 = verifyComponentDelta({
    candidate: candidate2,
    parentVerifiedCut: verifiedCut1,
    stagingRoot: cut2PreStaging
  });

  function cleanup() {
    try {
      auth.releaseComponentSession({ authority: fix.authority, session: session1 });
    } catch (_) {}
    fix.cleanup();
  }

  return {
    fix,
    head1,
    state1,
    session1,
    reboundEnrollment,
    verifiedCut1,
    verifiedCut2,
    cut2PreStaging,
    cleanup
  };
}

/**
 * Creates genuine Post-C2 fixture where C2 has been committed via proper handoff.
 * No SQL updates or artificial database edits.
 */
async function createRecoveryPostC2Fixture({
  tmpDir,
  subName = 'post-c2-gen',
  continuityEnabled = true,
  reservedPublication = true,
  recoveryEnabled = true
} = {}) {
  const post = await createRecoveryPostC1FaultFixture({
    tmpDir,
    subName,
    continuityEnabled,
    reservedPublication,
    recoveryEnabled,
    getArmedFault: () => null
  });

  const head2 = await commitContinuityHandoff({
    authority: post.fix.authority,
    enrollment: post.reboundEnrollment,
    verifiedCut: post.verifiedCut2,
    source: post.fix.source,
    stagingRoot: post.cut2PreStaging,
    expectedHead: post.head1.headSha256,
    session: post.session1
  });

  return {
    post,
    head1: post.head1,
    head2,
    authorityRoot: post.fix.authorityRoot,
    trustedPin: post.fix.trustedPin,
    cleanup: () => post.cleanup()
  };
}

/**
 * Executes a genuine child Node.js process that sets up C1, executes an owned
 * reservation operation, and terminates deliberately at the EXACT fault point.
 *
 * Requirements:
 * - process.exit(42) occurs DIRECTLY inside the fault hook to preserve OS file mutation locks.
 * - Fault point reachability is strictly verified; unexpected errors exit with code 1.
 * - No test-level edits to SQLite, fences, boot IDs, or PIDs.
 * - Clean allowlisted output with no keys, secrets, or personal paths.
 */
function runChildProcessCrash({
  scratchDir,
  subName = 'child-crash',
  faultPoint = 'reserveprepare',
  phase = 'reserve',
  terrariumId = 'forest-1',
  txId = 'tx-child-1',
  contractRecoveryOptIn = true
}) {
  const childScript = `
    'use strict';
    const fs = require('fs');
    const path = require('path');
    const { createRecoveryPostC1FaultFixture } = require('${path.resolve(__dirname, 'bw-recovery-security-fixture')}');
    const { makeContinuityTestEvent } = require('${path.resolve(__dirname, 'bw-reserved-publication-fixture')}');
    const { createInstallationContext } = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity')}');
    const { currentProcessIdentity } = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process')}');

    async function main() {
      const targetFaultPoint = ${JSON.stringify(faultPoint)};
      let post = null;

      const txId = ${JSON.stringify(txId)};
      const event = makeContinuityTestEvent(7001);
      const proc = currentProcessIdentity();

      const emitCrashInfo = () => {
        const payload = {
          pid: proc.pid,
          bootId: proc.bootId,
          startTicks: proc.startTicks,
          authorityRoot: post.fix.authorityRoot,
          trustedPin: post.fix.trustedPin,
          head1: post.head1,
          roots: post.fix.fileFixture.roots,
          journalRoot: post.fix.fileFixture.journalRoot,
          terrariumId: ${JSON.stringify(terrariumId)},
          txId
        };
        console.log('CRASH_INFO_JSON:' + JSON.stringify(payload));
      };

      post = await createRecoveryPostC1FaultFixture({
        tmpDir: ${JSON.stringify(scratchDir)},
        subName: ${JSON.stringify(subName)},
        continuityEnabled: true,
        reservedPublication: true,
        recoveryEnabled: ${JSON.stringify(Boolean(contractRecoveryOptIn))},
        birthEnabled: false,
        fault: (point, data) => {
          if (point === targetFaultPoint) {
            emitCrashInfo();
            // Exit directly INSIDE the fault hook to leave OS mutation locks held
            process.exit(42);
          }
        }
      });

      const installCtx = createInstallationContext({
        fileContext: post.fix.fileContext,
        cohort: post.fix.fileFixture.cohort,
        roots: post.fix.fileFixture.roots,
        registry: post.fix.fileFixture.registry,
        terrariumId: ${JSON.stringify(terrariumId)},
        incarnation: post.fix.fileFixture.incarnations.N
      });

      const activeCohort = post.fix.fileFixture.cohort;

      if (${JSON.stringify(phase)} === 'reserve') {
        await activeCohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event
        });
      } else if (${JSON.stringify(phase)} === 'publish') {
        const ticket = await activeCohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event
        });
        await activeCohort.publishReservedContinuity({
          installationContext: installCtx,
          ticket
        });
      }

      process.exit(0);
    }

    main().catch(err => {
      console.error('Child operation unexpected error:', err.message);
      process.exit(1);
    });
  `;

  const nodePath = [process.env.NODE_PATH, path.resolve(__dirname, '../../node_modules')].filter(Boolean).join(':');

  const result = cp.spawnSync(process.execPath, ['-e', childScript], {
    env: {
      ...process.env,
      NODE_PATH: nodePath
    },
    timeout: 30000
  });

  if (result.error) {
    throw result.error;
  }

  const stdout = result.stdout ? result.stdout.toString('utf8') : '';
  const stderr = result.stderr ? result.stderr.toString('utf8') : '';

  const match = stdout.match(/CRASH_INFO_JSON:(.+)/);
  if (!match) {
    throw new Error(
      `Child process failed to reach fault point "${faultPoint}". Exit code: ${result.status}.\nStderr: ${stderr}\nStdout: ${stdout}`
    );
  }

  const payload = JSON.parse(match[1]);
  payload.exitCode = result.status;
  payload.isDead = !isPidAlive(payload.pid);

  return payload;
}

module.exports = {
  makeSafeScratchDir,
  isPidAlive,
  captureAuthorityMetaSnapshot,
  captureFilesystemSnapshot,
  createRecoveryEnrolledAllocationFixture,
  createRecoveryPostC1FaultFixture,
  createRecoveryPostC2Fixture,
  runChildProcessCrash
};
