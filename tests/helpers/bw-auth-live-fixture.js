'use strict';

// BW-C20:F live native auth fixture (TEST-ONLY).
//
// Builds a genuine continuity + reserved + auth-outbox v6 source whose canonical native auth
// store is GENERATED before the signed enrollment, so its path, directory identity, retained
// initial allocation and auth version are bound into the signed enrollment by the real
// `captureAuthSourceBinding`/`enrollContinuitySources` factories. It reuses the real source
// factories only: no fake authority DB setters, no raw instance exports and no caller booleans.
//
// The helper is self-contained (parent-independent): it never edits auth production, witnesses,
// fences or authority JSON, and it only READS protected authority meta for assertions.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const { createPilotDbFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotFileFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const { provisionFixtureAuthority } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { admitAuthorityAllocationScope } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const {
  captureContinuitySeed,
  enrollContinuitySources
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const { createInstallationContext } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const { captureAuthSourceBinding } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-source-binding');
const { createPilotAuthService } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-factory');
const { scanCanariesInPayloads } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-custody');
const { emptyState, createPasswordRecord, saveState, loadState } = require('../../lib/local-auth-store');

const WORKER = path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const RETAINED_SOURCE_PRELOAD = require.resolve('./bw-c20-v11-retained-source-preload');

// Mirrors the production worker's canonical owner set (native-actor / native-target / crash target).
const ACTOR_ID = '00000000-0000-4000-8000-0000000000a1';
const TARGET_ID = '00000000-0000-4000-8000-0000000000a2';
const CRASH_TARGET_ID = '00000000-0000-4000-8000-0000000000a3';
const ACTOR_PASSWORD = 'native-owner-actor-pass-1';
const CRASH_OPERATION_ID = '00000000-0000-4000-8000-0000000000b2';

function workerEnv() {
  return {
    PATH: process.env.PATH,
    NODE_PATH: process.env.NODE_PATH,
    TMPDIR: process.env.TMPDIR,
    BW_C20_TEST_ENGINE_DIR: process.env.BW_C20_TEST_ENGINE_DIR || ''
  };
}

// Builds the canonical settled native auth state: empty operations/outboxes, live owner session.
function buildNativeAuthState({ users, authorityRevision = 1, sessionId = null, sessionUserId = null }) {
  return {
    ...emptyState(),
    authorityRevision,
    sessions: sessionId
      ? [{ expiresAt: '2099-01-01T00:00:00.000Z', id: sessionId, userId: sessionUserId }]
      : [],
    users: users.map(user => ({
      disabled: false,
      id: user.id,
      password: createPasswordRecord(user.password),
      removed: false,
      revocation_pending: false,
      role: user.role || 'owner',
      username: user.username
    }))
  };
}

// Creates a genuine continuity + reserved + auth-outbox v6 source fixture with its native auth
// store generated and captured before the signed enrollment.
async function createPilotAuthFixture({
  tmpDir,
  terrariumId = 'forest-1',
  historyRows = 5,
  subName = null,
  authDirName = 'private-auth',
  authVersion = 1,
  users,
  sessionId = null,
  sessionUserId = null,
  fault = () => {}
} = {}) {
  if (!tmpDir || typeof tmpDir !== 'string') throw new TypeError('tmpDir is required');
  if (!Array.isArray(users) || users.length === 0) throw new TypeError('users must be a non-empty array');

  const authorityRoot = path.join(tmpDir, subName ? `authority-${subName}` : 'authority');
  const filesRoot = path.join(tmpDir, subName ? `files-${subName}` : 'files');
  const dbRoot = path.join(tmpDir, subName ? `db-${subName}` : 'db');
  const seedRoot = path.join(tmpDir, subName ? `seed-${subName}` : 'seed-c1');

  const dbFixture = createPilotDbFixture({ scratchRoot: dbRoot, scale: 8, terrariumId });
  const fileFixture = createPilotFileFixture({
    root: filesRoot,
    terrariumId,
    historyRows,
    continuityEnabled: true,
    reservedPublication: true,
    authOutboxEnabled: true,
    fault
  });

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
  const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };

  const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });

  // Native auth store GENERATED before the signed enrollment. Private, disjoint 0700 directory.
  const authDir = path.join(tmpDir, authDirName);
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  const authFilePath = path.join(authDir, 'local-auth.json');
  const nativeState = buildNativeAuthState({ users, authorityRevision: authVersion, sessionId, sessionUserId });
  saveState(authFilePath, nativeState);

  const { seedRef } = await captureContinuitySeed({
    db: dbFixture.db,
    dbContext,
    fileContext,
    source,
    stagingRoot: seedRoot
  });

  // Genuine public capture: the signed enrollment binds the captured path/dir/file allocation.
  const authSource = captureAuthSourceBinding({ authDir, authFilePath, authVersion });

  const enrollment = await enrollContinuitySources({
    authority,
    dbContext,
    fileContext,
    seedRef,
    source,
    authSource
  });

  const allocScopeHandle = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });
  const installationContext = createInstallationContext({
    fileContext,
    cohort: fileFixture.cohort,
    roots: fileFixture.roots,
    registry: fileFixture.registry,
    terrariumId,
    incarnation: fileFixture.incarnations.N
  });

  function createAuthService(extra = {}) {
    return createPilotAuthService({
      authDir,
      authority,
      cohort: fileFixture.cohort,
      enrollment,
      fileContext,
      installationContext,
      scratchRoot: path.resolve(filesRoot),
      ...extra
    });
  }

  // Releases the native file/db fixtures so a cold reopen can re-acquire their locks. Idempotent.
  function releaseNative() {
    const errors = [];
    try { allocScopeHandle.release(); } catch (error) { errors.push(error); }
    try { fileFixture.cohort.close(); } catch (error) { errors.push(error); }
    try { dbFixture.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw errors[0];
  }

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    const errors = [];
    try { releaseNative(); } catch (error) { errors.push(error); }
    try { fileFixture.cleanup(); } catch (error) { errors.push(error); }
    try { authority.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw errors[0];
  }

  return {
    authorityRoot,
    filesRoot,
    authDir,
    authFilePath,
    dbFixture,
    fileFixture,
    dbContext,
    fileContext,
    source,
    authority,
    trustedPin,
    seedRef,
    enrollment,
    allocScopeHandle,
    installationContext,
    nativeState,
    createAuthService,
    releaseNative,
    cleanup
  };
}

function fileIdentity(file) {
  if (!file || !fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file, { bigint: true });
  const bytes = fs.readFileSync(file);
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: Number(stat.size),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex')
  };
}

// Read-only protected authority meta (never writes protected custody).
function readAuthorityMeta(authorityRoot, keys) {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    const out = {};
    for (const key of keys) {
      const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
      out[key] = row ? row.value : null;
    }
    return out;
  } finally { db.close(); }
}

// Reads the signed enrollment payload from the protected authority rows (read-only).
function readSignedEnrollmentPayload(authorityRoot, terrariumId) {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT signed_enrollment_json FROM authority_enrollments WHERE terrarium_id=?').get(terrariumId);
    if (!row) return null;
    return JSON.parse(row.signed_enrollment_json).payload;
  } finally { db.close(); }
}

// Reads every declared candidate new_object from the REAL staging path, verifies its bytes against
// the declared ObjectRef and scans BOTH the raw buffer and the parsed JSON for canaries. This is
// the genuine payload scan (nested/base64 payloads included), not a candidate-object-only scan.
function scanStagedCandidate({ stagingRoot, candidate, canaries }) {
  if (!candidate || !Array.isArray(candidate.new_objects)) throw new TypeError('candidate.new_objects required');
  let scanned = 0;
  for (const obj of candidate.new_objects) {
    const file = path.join(stagingRoot, obj.rel_path);
    const bytes = fs.readFileSync(file);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== obj.size || sha256 !== obj.sha256) {
      throw new Error(`Staged object ${obj.rel_path} differs from its declared ObjectRef`);
    }
    scanCanariesInPayloads(bytes, canaries);
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); }
    catch (_) { /* non-JSON object is still covered by the buffer scan */ }
    if (parsed && typeof parsed === 'object') scanCanariesInPayloads(parsed, canaries);
    scanned += 1;
  }
  return scanned;
}

// Runs a named worker phase (e.g. the real P1 native demotion + C1 settle).
function runWorkerPhase(root, phase, config, expectedStatus = 0, { retainedSourceView = false } = {}) {
  const input = path.join(root, `${phase}-input.json`);
  fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
  const args = retainedSourceView ? ['--require', RETAINED_SOURCE_PRELOAD, WORKER, phase, input]
    : [WORKER, phase, input];
  const res = cp.spawnSync(process.execPath, args, {
    cwd: root, encoding: 'utf8', timeout: 240000, env: workerEnv()
  });
  if (res.status !== expectedStatus) {
    throw new Error(`${phase} expected exit ${expectedStatus}, got ${res.status}: ${res.stderr}`);
  }
  const lines = (res.stdout || '').trim().split('\n').filter(Boolean);
  return lines.length ? JSON.parse(lines[lines.length - 1]) : {};
}

function parseLastJson(stdout) {
  const lines = String(stdout || '').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch (_) { /* keep scanning */ }
  }
  return null;
}

// Spawns this helper as a child that bootstraps C1, mints a fresh real auth service and drives a
// native demotion whose crashInjector calls process.exit(42) EXACTLY at `point` (e.g.
// 'auth-native-save-before-witness'). Returns the raw spawnSync result (never throws on exit).
function spawnP2Crash(root, config, point, { retainedSourceView = false } = {}) {
  const input = path.join(root, `p2-crash-${point}.json`);
  fs.writeFileSync(input, JSON.stringify({ ...config, point }), { mode: 0o600 });
  const args = retainedSourceView
    ? ['--require', RETAINED_SOURCE_PRELOAD, __filename, 'p2-crash-live', input]
    : [__filename, 'p2-crash-live', input];
  return cp.spawnSync(process.execPath, args, {
    cwd: root, encoding: 'utf8', timeout: 240000, env: workerEnv()
  });
}

async function runP2CrashChild(config) {
  const { bootstrapContinuityComponent } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
  const { currentProcessIdentity } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');
  const orch = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-orchestration');

  const fault = point => {
    if (point === config.point) {
      const proc = currentProcessIdentity();
      process.stdout.write(JSON.stringify({ status: 'CRASHED', exitCode: 42, pid: proc.pid, point }) + '\n');
      process.exit(42);
    }
  };

  const bootstrap = await bootstrapContinuityComponent({
    authorityRoot: config.authorityRoot,
    trustedPin: config.trustedPin,
    expectedTerrariumId: config.terrariumId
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
    // No fixture-protected direct saveState: the P1 actor session must still be live.
    await authService.demoteOwner(orch.authMutationInput(orch.CRASH_OPERATION_ID, live.authorityRevision, orch.CRASH_TARGET_ID));
  } finally {
    try { bootstrap.close(); } catch (_) { /* child is exiting */ }
  }
}

module.exports = {
  ACTOR_ID,
  ACTOR_PASSWORD,
  CRASH_OPERATION_ID,
  CRASH_TARGET_ID,
  TARGET_ID,
  createPilotAuthFixture,
  fileIdentity,
  parseLastJson,
  readAuthorityMeta,
  readSignedEnrollmentPayload,
  runWorkerPhase,
  scanStagedCandidate,
  spawnP2Crash
};

if (require.main === module) {
  const [, , phase, inputFile] = process.argv;
  if (phase !== 'p2-crash-live') {
    process.stderr.write(`Unknown live fixture phase: ${phase}\n`);
    process.exit(1);
  }
  const config = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
  runP2CrashChild(config)
    .then(() => {
      process.stdout.write(JSON.stringify({ status: 'NO_CRASH', point: config.point }) + '\n');
      process.exit(0);
    })
    .catch(error => {
      process.stderr.write(String(error.stack || error.message) + '\n');
      process.exit(1);
    });
}
