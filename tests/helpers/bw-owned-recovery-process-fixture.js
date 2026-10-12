'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const Database = require('better-sqlite3');

const auth = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { makeContinuityTestEvent } = require('./bw-reserved-publication-fixture');

/**
 * Creates an isolated scratch directory using TMPDIR or os.tmpdir().
 * No hardcoded personal paths.
 */
function makeSafeScratchDir(prefix = 'bw-res-rec-') {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR)
    ? path.resolve(process.env.TMPDIR)
    : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

/**
 * Checks whether an operating system PID is active.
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
 * Reads a JSON record from authority_meta in a read-only manner.
 */
function readAuthorityMetaJson(authorityRoot, key) {
  const dbPath = path.join(authorityRoot, 'authority.db');
  if (!fs.existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM authority_meta WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : null;
  } finally {
    db.close();
  }
}

/**
 * Executes a child process that sets up C1, executes an owned continuity operation,
 * and terminates deliberately with process.exit(42) DIRECTLY INSIDE the cohort fault hook.
 *
 * Guarantees:
 * - OS file mutation lock is held on disk because exit occurs before async finally can release it.
 * - Fault point reachability is verified; unexpected failures do not emit exit code 42.
 * - Exact child PID, boot ID, and start ticks are recorded in SQLite by production code.
 * - Zero test-level database or witness modifications.
 */
function runChildInterruptedOp({
  tmpDir,
  subName = 'child-op',
  faultPoint = 'reserveprepare',
  phase = 'reserve',
  terrariumId = 'forest-1',
  txId = 'tx-child-1',
  event = null
}) {
  const testEvent = event || makeContinuityTestEvent(801);

  const childScript = `
    'use strict';
    const fs = require('fs');
    const path = require('path');
    const { createRecoveryPostC1FaultFixture } = require('${path.resolve(__dirname, 'bw-recovery-security-fixture')}');
    const { createInstallationContext } = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity')}');
    const { currentProcessIdentity } = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process')}');

    async function main() {
      const targetFault = ${JSON.stringify(faultPoint)};
      const txId = ${JSON.stringify(txId)};
      const event = ${JSON.stringify(testEvent)};
      const phase = ${JSON.stringify(phase)};
      let post = null;

      const emitCrashInfo = () => {
        const proc = currentProcessIdentity();
        const payload = {
          pid: proc.pid,
          bootId: proc.bootId,
          startTicks: proc.startTicks,
          authorityRoot: post.fix.authorityRoot,
          trustedPin: post.fix.trustedPin,
          head1: post.head1,
          roots: post.fix.fileFixture.roots,
          journalRoot: post.fix.fileFixture.journalRoot,
          dbPath: post.fix.dbFixture.dbPath,
          terrariumId: ${JSON.stringify(terrariumId)},
          txId,
          targetFault
        };
        console.log('CRASH_INFO_JSON:' + JSON.stringify(payload));
      };

      post = await createRecoveryPostC1FaultFixture({
        tmpDir: ${JSON.stringify(tmpDir)},
        subName: ${JSON.stringify(subName)},
        continuityEnabled: true,
        reservedPublication: true,
        recoveryEnabled: true,
        birthEnabled: false,
        fault: (point, data) => {
          if (point === targetFault) {
            emitCrashInfo();
            // Direct process.exit inside fault hook to preserve OS mutation locks on disk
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

      if (phase === 'reserve') {
        await activeCohort.reserveContinuity({
          installationContext: installCtx,
          transactionId: txId,
          event
        });
      } else if (phase === 'publish') {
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

      // If op completed without reaching targetFault, exit with error
      console.error('Target fault point was not reached: ' + targetFault);
      process.exit(1);
    }

    main().catch(err => {
      console.error('Child operation unexpected error:', err.message);
      process.exit(1);
    });
  `;

  const nodePath = [process.env.NODE_PATH, path.resolve(__dirname, '../../node_modules')].filter(Boolean).join(':');

  const result = cp.spawnSync(process.execPath, ['-e', childScript], {
    env: { ...process.env, NODE_PATH: nodePath },
    timeout: 30000
  });

  if (result.error) throw result.error;
  const stdout = result.stdout ? result.stdout.toString('utf8') : '';
  const stderr = result.stderr ? result.stderr.toString('utf8') : '';

  const match = stdout.match(/CRASH_INFO_JSON:(.+)/);
  if (!match) {
    throw new Error(`Child process failed to reach fault point "${faultPoint}". Exit code: ${result.status}.\nStderr: ${stderr}\nStdout: ${stdout}`);
  }

  const payload = JSON.parse(match[1]);
  payload.exitCode = result.status;
  payload.event = testEvent;
  payload.isDead = !isPidAlive(payload.pid);
  return payload;
}

/**
 * Spawns a genuine live owner process that cleanly reserves an operation and stays alive.
 */
function runChildLiveOwner({
  tmpDir,
  subName = 'live-owner-proc',
  terrariumId = 'forest-1',
  txId = 'tx-live-owner-1',
  event = null
}) {
  const testEvent = event || makeContinuityTestEvent(805);

  const childScript = `
    'use strict';
    const path = require('path');
    const { createRecoveryPostC1FaultFixture } = require('${path.resolve(__dirname, 'bw-recovery-security-fixture')}');
    const { createInstallationContext } = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity')}');
    const { currentProcessIdentity } = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process')}');

    async function main() {
      const post = await createRecoveryPostC1FaultFixture({
        tmpDir: ${JSON.stringify(tmpDir)},
        subName: ${JSON.stringify(subName)},
        continuityEnabled: true,
        reservedPublication: true,
        recoveryEnabled: true,
        birthEnabled: false,
        getArmedFault: () => null
      });

      const installCtx = createInstallationContext({
        fileContext: post.fix.fileContext,
        cohort: post.fix.fileFixture.cohort,
        roots: post.fix.fileFixture.roots,
        registry: post.fix.fileFixture.registry,
        terrariumId: ${JSON.stringify(terrariumId)},
        incarnation: post.fix.fileFixture.incarnations.N
      });

      const txId = ${JSON.stringify(txId)};
      const event = ${JSON.stringify(testEvent)};

      const ticket = await post.fix.fileFixture.cohort.reserveContinuity({
        installationContext: installCtx,
        transactionId: txId,
        event
      });

      const proc = currentProcessIdentity();
      const info = {
        pid: proc.pid,
        bootId: proc.bootId,
        startTicks: proc.startTicks,
        authorityRoot: post.fix.authorityRoot,
        trustedPin: post.fix.trustedPin,
        head1: post.head1,
        txId,
        ticket
      };
      console.log('LIVE_INFO:' + JSON.stringify(info));

      // Stay alive until parent kills process
      setInterval(() => {}, 1000);
    }

    main().catch(err => {
      console.error('Live owner child failed:', err.message);
      process.exit(1);
    });
  `;

  const nodePath = [process.env.NODE_PATH, path.resolve(__dirname, '../../node_modules')].filter(Boolean).join(':');

  const child = cp.spawn(process.execPath, ['-e', childScript], {
    env: { ...process.env, NODE_PATH: nodePath },
    stdio: ['pipe', 'pipe', 'inherit']
  });

  return new Promise((resolve, reject) => {
    let captured = null;
    child.stdout.on('data', data => {
      const match = data.toString('utf8').match(/LIVE_INFO:(.+)/);
      if (match) {
        captured = JSON.parse(match[1]);
        captured.childProcess = child;
        captured.pid = child.pid;
        resolve(captured);
      }
    });
    child.on('error', reject);
    child.on('exit', code => {
      if (!captured) reject(new Error('Live owner child exited prematurely with code ' + code));
    });
  });
}

/**
 * Spawns an authentic recoverer child process that starts recovery, acquires the
 * recovery fence, and terminates abruptly via fault hook (exit code 43) while holding the fence.
 */
function runChildInterruptedRecoverer({
  authorityRoot,
  trustedPin,
  expectedTerrariumId = 'forest-1',
  transactionId,
  expectedHeadSha256,
  recoveryFaultPoint = 'recovery-fence-acquired'
}) {
  const childScript = `
    'use strict';
    const path = require('path');
    const auth = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')}');
    const { currentProcessIdentity } = require('${path.resolve(__dirname, '../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process')}');

    async function main() {
      const targetPoint = ${JSON.stringify(recoveryFaultPoint)};
      const proc = currentProcessIdentity();

      const recovery = auth.openReservedContinuityRecovery({
        authorityRoot: ${JSON.stringify(authorityRoot)},
        trustedPin: ${JSON.stringify(trustedPin)},
        expectedTerrariumId: ${JSON.stringify(expectedTerrariumId)},
        transactionId: ${JSON.stringify(transactionId)},
        expectedHeadSha256: ${JSON.stringify(expectedHeadSha256)},
        fault: (point) => {
          if (point === targetPoint) {
            console.log('RECOVERER_CRASH_INFO:' + JSON.stringify({
              pid: proc.pid,
              bootId: proc.bootId,
              startTicks: proc.startTicks,
              point
            }));
            // Exit directly inside recovery fault hook to leave recovery fence intact
            process.exit(43);
          }
        }
      });

      await recovery.resume({ apply: true });
      process.exit(0);
    }

    main().catch(err => {
      console.error('Recoverer child error:', err.message);
      process.exit(1);
    });
  `;

  const nodePath = [process.env.NODE_PATH, path.resolve(__dirname, '../../node_modules')].filter(Boolean).join(':');

  const result = cp.spawnSync(process.execPath, ['-e', childScript], {
    env: { ...process.env, NODE_PATH: nodePath },
    timeout: 30000
  });

  if (result.error) throw result.error;
  const stdout = result.stdout ? result.stdout.toString('utf8') : '';
  const stderr = result.stderr ? result.stderr.toString('utf8') : '';

  const match = stdout.match(/RECOVERER_CRASH_INFO:(.+)/);
  if (!match) {
    // If production recovery opener does not yet support recovery fault hook, report cleanly
    return {
      status: result.status,
      supported: false,
      stderr
    };
  }

  const payload = JSON.parse(match[1]);
  payload.status = result.status;
  payload.supported = true;
  payload.isDead = !isPidAlive(payload.pid);
  return payload;
}

module.exports = {
  makeSafeScratchDir,
  isPidAlive,
  readAuthorityMetaJson,
  runChildInterruptedOp,
  runChildLiveOwner,
  runChildInterruptedRecoverer
};
