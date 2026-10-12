'use strict';

// BW-C20:F late auth-outbox phase fixture (TEST-ONLY).
//
// Owns a small CLI that drives the REAL native auth factory in a child process with a
// caller-supplied fault point, AND passes the SAME callback into the real continuity
// bootstrap so the shared continuity runtime file faults actually fire (the shared
// worker's `auth-p2-crash` phase hardcodes a single point and never forwards the
// callback into `bootstrapContinuityComponent`). It also owns a fresh-recoverer CLI
// that opens the MAIN auth recovery with a fault callback.
//
// It only READS production modules. It never edits auth production, witnesses, fences,
// authority JSON or schema, and never fabricates protected state. No raw secret is
// printed: only the fault point and the child PID.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const WORKER = path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');

const CRASH_TARGET_ID = '00000000-0000-4000-8000-0000000000a3';
const CRASH_OPERATION_ID = '00000000-0000-4000-8000-0000000000b2';

// Late positive windows AFTER the authority save (witnessed finalization) plus the
// shared continuity runtime file faults.
const LATE_COORDINATOR_POINTS = Object.freeze([
  'after_authority_save',
  'after_audit_publish',
  'after_continuity_publication',
  'after_continuity_publish'
]);
const SHARED_CONTINUITY_POINTS = Object.freeze([
  'publishprepare',
  'nativeafter_continuity_authority_write',
  'reservationclear',
  'anchor',
  'publicpub',
  'checkpoint',
  'pendingclear',
  'after-pending-clear'
]);

const AUTH_META_KEYS = Object.freeze([
  'auth-outbox-pending-v1',
  'auth-outbox-completions-v1',
  'auth-current-allocation-v1',
  'auth-ownership-fence-v1',
  'continuity-reserved-pending-v1',
  'continuity-reserved-ticket-v1',
  'continuity-reserved-completions-v1',
  'continuity-current-v1'
]);

function workerEnv() {
  return {
    PATH: process.env.PATH,
    NODE_PATH: process.env.NODE_PATH,
    TMPDIR: process.env.TMPDIR,
    BW_C20_TEST_ENGINE_DIR: process.env.BW_C20_TEST_ENGINE_DIR || ''
  };
}

function parseLastJson(stdout) {
  const lines = String(stdout || '').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch (_) { /* keep scanning */ }
  }
  return null;
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Runs a named production worker phase (e.g. the real P1 native demotion + C1 settle).
function runWorkerPhase(root, phase, config, expectedStatus = 0) {
  const input = path.join(root, `${phase}-input.json`);
  fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
  const res = cp.spawnSync(process.execPath, [WORKER, phase, input], {
    cwd: root, encoding: 'utf8', timeout: 240000, env: workerEnv()
  });
  if (res.status !== expectedStatus) {
    throw new Error(`${phase} expected exit ${expectedStatus}, got ${res.status}: ${res.stderr}`);
  }
  return parseLastJson(res.stdout) || {};
}

// Spawns this helper as a child that bootstraps C1 and drives a native demotion whose
// fault callback exits at `point` (optionally the Nth occurrence of that point).
function spawnAuthCrash(root, config, point, { nth = null } = {}) {
  const input = path.join(root, `auth-crash-${point}-${nth || 'any'}.json`);
  fs.writeFileSync(input, JSON.stringify({ ...config, point, nth }), { mode: 0o600 });
  return cp.spawnSync(process.execPath, [__filename, 'auth-crash', input], {
    cwd: root, encoding: 'utf8', timeout: 240000, env: workerEnv()
  });
}

// Spawns this helper as a child that opens the MAIN auth recovery and exits at
// `recoveryPoint` (exit 43), exercising the real recovery fence. `recoveryAction`
// selects the real operation: 'resume' (default) or 'seal' (resume then seal).
function spawnAuthRecover(root, config, recoveryPoint, opts = {}) {
  const input = path.join(root, `auth-recover-${recoveryPoint}-${opts.recoveryAction || 'resume'}.json`);
  fs.writeFileSync(input, JSON.stringify({ ...config, recoveryPoint, ...opts }), { mode: 0o600 });
  return cp.spawnSync(process.execPath, [__filename, 'auth-recover', input], {
    cwd: root, encoding: 'utf8', timeout: 240000, env: workerEnv()
  });
}



// Read-only protected-authority allowlist: current allocation, pending, completions,
// head and witness identities. Never returns password/session/raw auth state.
function snapshotAuthMeta(authorityRoot) {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    const out = {};
    for (const key of AUTH_META_KEYS) {
      const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
      out[key] = row ? row.value : null;
    }
    const head = db.prepare('SELECT head_sha256, ordinal, cut_sha256 FROM authority_head WHERE id=1').get();
    out.__head = head || null;
    return out;
  } finally {
    db.close();
  }
}

function reportCrash(point, exitCode) {
  const { currentProcessIdentity } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');
  const proc = currentProcessIdentity();
  process.stdout.write(JSON.stringify({ status: 'CRASHED', exitCode, pid: proc.pid, point }) + '\n');
  process.exit(exitCode);
}

function reportHeld(point) {
  const { currentProcessIdentity } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');
  const proc = currentProcessIdentity();
  process.stdout.write(JSON.stringify({ status: 'HELD', point, pid: proc.pid }) + '\n');
}

// Blocks synchronously (bounded) so the live child keeps its owner fence while the
// parent recovers; the parent kills it after asserting the live-owner refusal.
function blockBounded(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { Atomics.wait(shared, 0, 0, 100); } catch (_) { break; }
  }
}

function makeCountingFault(config, exitCode) {
  const counts = {};
  return point => {
    counts[point] = (counts[point] || 0) + 1;
    if (point !== config.point) return;
    if (config.nth && counts[point] !== config.nth) return;
    if (config.mode === 'hold') { reportHeld(point); blockBounded(config.holdMs || 20000); return; }
    reportCrash(point, exitCode);
  };
}

// Spawns a LIVE child that holds its owner fence at `point` until killed by the parent.
function spawnAuthHold(root, config, point, { holdMs = 20000 } = {}) {
  const input = path.join(root, `auth-hold-${point}.json`);
  fs.writeFileSync(input, JSON.stringify({ ...config, point, mode: 'hold', holdMs }), { mode: 0o600 });
  return cp.spawn(process.execPath, [__filename, 'auth-hold', input], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: workerEnv()
  });
}

async function runAuthCrashChild(config) {
  const { bootstrapContinuityComponent } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
  const { createPilotAuthService } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-factory');
  const orch = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-orchestration');
  const { loadState } = require('../../lib/local-auth-store');

  // The SAME callback is forwarded into the continuity bootstrap (so the shared
  // continuity runtime file faults fire) and into the auth factory.
  const fault = makeCountingFault(config, 42);
  const bootstrap = await bootstrapContinuityComponent({
    authorityRoot: config.authorityRoot,
    trustedPin: config.trustedPin,
    expectedTerrariumId: config.terrariumId,
    fault
  });
  try {
    const authDir = orch.authDirFor(config);
    const authService = createPilotAuthService({
      authDir,
      authority: bootstrap.authority,
      cohort: bootstrap.source.fileCohort,
      enrollment: bootstrap.enrollment,
      fileContext: bootstrap.fileContext,
      installationContext: bootstrap.installationContext,
      scratchRoot: path.resolve(config.filesRoot),
      crashInjector: fault
    });
    await authService.ready();
    const live = loadState(path.join(authDir, 'local-auth.json'));
    await authService.demoteOwner(orch.authMutationInput(orch.CRASH_OPERATION_ID, live.authorityRevision, orch.CRASH_TARGET_ID));
  } finally {
    try { bootstrap.close(); } catch (_) { /* child is exiting */ }
  }
}

async function runAuthRecoverChild(config) {
  const { openAuthOutboxRecovery } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-recovery');
  const fault = point => {
    if (point !== config.recoveryPoint) return;
    if (config.mode === 'hold') { reportHeld(point); blockBounded(config.holdMs || 20000); return; }
    reportCrash(point, 43);
  };
  const recovery = openAuthOutboxRecovery({
    authDir: config.authDir,
    authorityRoot: config.authorityRoot,
    expectedHeadSha256: config.c1HeadSha256 || config.expectedHeadSha256,
    expectedTerrariumId: config.terrariumId,
    operationId: config.operationId || CRASH_OPERATION_ID,
    trustedPin: config.trustedPin,
    fault
  });
  try {
    await recovery.resume({ apply: true });
    if (config.recoveryAction === 'seal') {
      await recovery.seal({ apply: true, ownedStagingRoot: config.ownedStagingRoot || path.join(config.stagingRoot, 'cut-2') });
    }
    process.stdout.write(JSON.stringify({ status: 'NO_CRASH', point: config.recoveryPoint }) + '\n');
  } finally {
    try { recovery.close(); } catch (_) { /* child is exiting */ }
  }
}

module.exports = {
  CRASH_TARGET_ID,
  CRASH_OPERATION_ID,
  LATE_COORDINATOR_POINTS,
  SHARED_CONTINUITY_POINTS,
  isPidAlive,
  parseLastJson,
  runWorkerPhase,
  snapshotAuthMeta,
  spawnAuthCrash,
  spawnAuthHold,
  spawnAuthRecover
};

if (require.main === module) {
  const [, , phase, inputFile] = process.argv;
  const config = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
  const run = (phase === 'auth-crash' || phase === 'auth-hold') ? runAuthCrashChild
    : phase === 'auth-recover' ? runAuthRecoverChild : null;
  if (!run) {
    process.stderr.write(`Unknown auth phase: ${phase}\n`);
    process.exit(1);
  }
  run(config)
    .then(() => {
      process.stdout.write(JSON.stringify({ status: 'NO_CRASH', point: config.point || config.recoveryPoint }) + '\n');
      process.exit(0);
    })
    .catch(error => {
      process.stderr.write(String(error.stack || error.message) + '\n');
      process.exit(1);
    });
}
