'use strict';

// Independent auth-outbox security-canary fixture (TEST-ONLY).
//
// This helper owns a small CLI that drives the REAL native auth factory in a
// child process with a caller-supplied crashInjector point. It exists because
// the shared worker's `auth-p2-crash` phase hardcodes a single point
// (`after_authority_save`); the invariant canaries need to crash at the exact
// native coordinator points (`after_continuity_reservation`,
// `after_pending_save`, `after_authority_save`, and the planned
// `auth-native-save-before-witness` repository hook).
//
// It only READS production modules. It never edits auth production, witnesses,
// fences or authority JSON. No fixture-protected direct `saveState` is used:
// the actor session established by the P1 native demotion must still be live.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const WORKER = path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');

const CRASH_TARGET_ID = '00000000-0000-4000-8000-0000000000a3';
const CRASH_OPERATION_ID = '00000000-0000-4000-8000-0000000000b2';

function workerEnv() {
  return {
    PATH: process.env.PATH,
    NODE_PATH: process.env.NODE_PATH,
    TMPDIR: process.env.TMPDIR,
    BW_C20_TEST_ENGINE_DIR: process.env.BW_C20_TEST_ENGINE_DIR || ''
  };
}

// Runs a named worker phase (e.g. the real P1 native demotion + C1 settle).
function runWorkerPhase(root, phase, config, expectedStatus = 0) {
  const input = path.join(root, `${phase}-input.json`);
  fs.writeFileSync(input, JSON.stringify(config), { mode: 0o600 });
  const res = cp.spawnSync(process.execPath, [WORKER, phase, input], {
    cwd: root, encoding: 'utf8', timeout: 240000, env: workerEnv()
  });
  if (res.status !== expectedStatus) {
    throw new Error(`${phase} expected exit ${expectedStatus}, got ${res.status}: ${res.stderr}`);
  }
  const lines = (res.stdout || '').trim().split('\n').filter(Boolean);
  return lines.length ? JSON.parse(lines[lines.length - 1]) : {};
}

// Spawns this helper as a child that bootstraps C1, mints a fresh real auth
// service and drives a native demotion whose crashInjector calls process.exit(42)
// exactly at `point`. Returns the raw spawnSync result (never throws on exit).
function spawnP2Crash(root, config, point) {
  const input = path.join(root, `p2-crash-${point}.json`);
  fs.writeFileSync(input, JSON.stringify({ ...config, point }), { mode: 0o600 });
  return cp.spawnSync(process.execPath, [__filename, 'p2-crash-invariants', input], {
    cwd: root, encoding: 'utf8', timeout: 240000, env: workerEnv()
  });
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function parseLastJson(stdout) {
  const lines = String(stdout || '').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch (_) { /* keep scanning */ }
  }
  return null;
}

// Specific auth/refusal dispositions only: generic phase/checkpoint/busy errors
// must never count as a qualified refusal.
function isSpecificAuthRefusal(error) {
  if (!error || typeof error.code !== 'string') return false;
  if (/BUSY|LOCKED|CHECKPOINT|SEQUENCE_GAP|PHASE_MISMATCH/.test(error.code)) return false;
  return /REFUSED_|AUTH|UNWITNESSED|ALLOCATION|SOURCE|PRECOMMIT/i.test(error.code);
}

// The private protected-authority allowlist that must not advance on a refused
// envelope. The dead-owner ownership fence is deliberately excluded: reclaiming a
// dead owner's fence is authenticated operational state, not semantic residue.
const SEMANTIC_META_KEYS = Object.freeze([
  'auth-outbox-pending-v1',
  'auth-outbox-ticket-v1',
  'auth-outbox-completions-v1',
  'auth-current-allocation-v1',
  'continuity-reserved-pending-v1',
  'continuity-reserved-ticket-v1',
  'continuity-reserved-completions-v1',
  'continuity-current-v1',
  'continuity-reserved-witness-v1',
  'continuity-reserved-sidecar-witness-v1'
]);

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

function dirInventory(directory) {
  if (!directory || !fs.existsSync(directory)) return null;
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { bigint: true });
    const bytes = fs.readFileSync(file);
    return { name, ino: String(stat.ino), size: Number(stat.size),
      sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  });
}

function readAuthorityMetaAllowlist(authorityRoot, keys = SEMANTIC_META_KEYS) {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    const out = {};
    for (const key of keys) {
      const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
      out[key] = row ? row.value : null;
    }
    return out;
  } finally {
    db.close();
  }
}

function readAuthorityHead(authorityRoot) {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT head_sha256, ordinal, cut_sha256, signed_head_json FROM authority_head WHERE id=1').get();
    return row || null;
  } finally {
    db.close();
  }
}

// Read-only semantic residue: source bytes/inode, continuity events bytes/inode,
// publication log bytes + tip checkpoint, private protected-authority meta,
// signed component head, and the retained allocation-file inventory + hashes.
function snapshotSemanticResidue({ authDir, filesRoot, authorityRoot }) {
  return {
    authSource: fileIdentity(path.join(authDir, 'local-auth.json')),
    reservations: fileIdentity(path.join(filesRoot, 'N', 'keeper-continuity', 'reservations.json')),
    events: fileIdentity(path.join(filesRoot, 'N', 'keeper-continuity', 'events.json')),
    pubLog: fileIdentity(path.join(filesRoot, 'pilot-journal', 'publications', 'publications.jsonl')),
    pubTip: fileIdentity(path.join(filesRoot, 'pilot-journal', 'publications', 'publication-tip.json')),
    pubState: dirInventory(path.join(filesRoot, 'pilot-journal', 'state')),
    intents: dirInventory(path.join(filesRoot, 'pilot-journal', 'intents')),
    allocations: dirInventory(path.join(authorityRoot, 'allocations')),
    protectedMeta: readAuthorityMetaAllowlist(authorityRoot),
    head: readAuthorityHead(authorityRoot)
  };
}

function diffResidue(before, after) {
  const changed = {};
  for (const key of Object.keys(before)) {
    const b = before[key];
    const a = after[key];
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    if (Array.isArray(b) && Array.isArray(a)) {
      const beforeByName = new Map(b.map(entry => [entry.name, entry]));
      const afterByName = new Map(a.map(entry => [entry.name, entry]));
      const added = [...afterByName.keys()].filter(name => !beforeByName.has(name));
      const removed = [...beforeByName.keys()].filter(name => !afterByName.has(name));
      const mutated = [...beforeByName.keys()].filter(name => {
        const other = afterByName.get(name);
        return other && (other.ino !== beforeByName.get(name).ino || other.sha256 !== beforeByName.get(name).sha256);
      });
      changed[key] = { added, removed, mutated };
    } else if (b && typeof b === 'object' && 'ino' in b && a && typeof a === 'object' && 'ino' in a) {
      changed[key] = { ino: `${b.ino}->${a.ino}`, size: `${b.size}->${a.size}`, sha: `${String(b.sha256).slice(0, 8)}->${String(a.sha256).slice(0, 8)}` };
    } else {
      changed[key] = { before: JSON.stringify(b).slice(0, 160), after: JSON.stringify(a).slice(0, 160) };
    }
  }
  return changed;
}

async function runP2CrashChild(config) {
  const { bootstrapContinuityComponent } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
  const { createPilotAuthService } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-factory');
  const orch = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-auth-orchestration');
  const { loadState } = require('../../lib/local-auth-store');
  const { currentProcessIdentity } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');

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
  CRASH_OPERATION_ID,
  CRASH_TARGET_ID,
  diffResidue,
  fileIdentity,
  isPidAlive,
  isSpecificAuthRefusal,
  parseLastJson,
  readAuthorityMetaAllowlist,
  runWorkerPhase,
  snapshotSemanticResidue,
  spawnP2Crash
};

if (require.main === module) {
  const [, , phase, inputFile] = process.argv;
  if (phase !== 'p2-crash-invariants') {
    process.stderr.write(`Unknown invariants phase: ${phase}\n`);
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
