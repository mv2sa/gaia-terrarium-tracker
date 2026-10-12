'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createPilotFileCohort } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  writePreparedIntent,
  appendPublicationRecord,
  buildPublicationRecord,
  sha256
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const { withObservationLock } = require('../lib/observation-lock');

describe('BW-C20 Subprocess Process Interruption and Crash Recovery Proof', () => {
  let tmpRoot;
  let fixture;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-pilot-proc-test-'));
    fs.chmodSync(tmpRoot, 0o700);

    fixture = createPilotFileFixture({
      root: tmpRoot,
      terrariumId: 'forest-1',
      historyRows: 2
    });
  });

  afterEach(() => {
    if (fixture) {
      fixture.cleanup();
    }
  });

  test('SUBPROCESS CRASH 1: PREPARE before write interrupted by SIGKILL -> recover yields ABORTED, source untouched', async () => {
    fixture.cohort.close();
    const obsFilePath = path.join(fixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
    const initialContent = fs.readFileSync(obsFilePath);
    const opId = 'proc-crash-prepare-001';

    const childScript = `
      const fs = require('fs');
      const path = require('path');
      const { createPilotFileCohort } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort'))});
      const cohort = createPilotFileCohort({
        root: ${JSON.stringify(tmpRoot)},
        terrariumId: 'forest-1',
        roots: ${JSON.stringify(fixture.roots)},
        journalRoot: ${JSON.stringify(fixture.journalRoot)},
        registry: ${JSON.stringify(fixture.registry)},
        incarnations: ${JSON.stringify(fixture.incarnations)},
        fault: (point) => {
          if (point === 'before-publish' || point === 'before-native') {
            process.kill(process.pid, 'SIGKILL');
          }
        }
      });
      cohort.appendObservation({
        transactionId: ${JSON.stringify(opId)},
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T15:00:00.000Z', resident_sighted: true, notes: 'Interrupted before write' }
      }).catch(() => {});
    `;

    const res = spawnSync(process.execPath, ['-e', childScript]);
    expect(res.signal).toBe('SIGKILL');

    // Prepared intent exists in journal
    const intentPath = path.join(fixture.journalRoot, 'intents', `${opId}.json`);
    expect(fs.existsSync(intentPath)).toBe(true);

    // Source file was untouched
    expect(fs.readFileSync(obsFilePath).equals(initialContent)).toBe(true);

    // Reopen cohort and recover
    const cohort = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    const recoverResults = await cohort.recover();
    expect(recoverResults.length).toBe(1);
    expect(recoverResults[0].status).toBe('ABORTED');
    expect(recoverResults[0].resolution).toBe('exact-preimage-unchanged');

    // Intent is unlinked
    expect(fs.existsSync(intentPath)).toBe(false);

    // Source file remains untouched
    expect(fs.readFileSync(obsFilePath).equals(initialContent)).toBe(true);
    cohort.close();
  });

  test('SUBPROCESS CRASH 2: Partial corrupt append interrupted by SIGKILL -> recover yields BLOCKED, no truncation, no blind retry', async () => {
    fixture.cohort.close();
    const obsFilePath = path.join(fixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
    const initialContent = fs.readFileSync(obsFilePath);
    const opId = 'proc-crash-partial-append-002';

    const expectedRecord = Buffer.from(JSON.stringify({
      timestamp: '2026-10-01T15:10:00.000Z',
      resident_sighted: true,
      notes: 'Full expected record'
    }) + '\n');

    // Write prepared intent
    writePreparedIntent(path.join(fixture.journalRoot, 'intents'), opId, {
      transactionId: opId,
      kind: 'observation_append',
      state: 'PREPARED',
      root: 'N',
      path: 'forest-1/observations/2026-10-01-observations.jsonl',
      expectedStart: initialContent.length,
      expectedEnd: initialContent.length + expectedRecord.length,
      expectedBytesHash: sha256(expectedRecord),
      sourceIncarnation: fixture.incarnations.N,
      basis: {
        terrariumId: 'forest-1',
        contextEpoch: fixture.registry.contexts['forest-1'],
        retainedBoundary: initialContent.length
      }
    });

    // Write partial corrupt fragment (e.g. 10 corrupt bytes) then die with SIGKILL
    const childScript = `
      const fs = require('fs');
      fs.appendFileSync(${JSON.stringify(obsFilePath)}, Buffer.from('{"partial_'));
      process.kill(process.pid, 'SIGKILL');
    `;

    const res = spawnSync(process.execPath, ['-e', childScript]);
    expect(res.signal).toBe('SIGKILL');

    const intentPath = path.join(fixture.journalRoot, 'intents', `${opId}.json`);
    expect(fs.existsSync(intentPath)).toBe(true);

    // Reopen cohort and recover: must BLOCK!
    const cohort = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    const recoverResults = await cohort.recover();
    expect(recoverResults.length).toBe(1);
    expect(recoverResults[0].status).toBe('BLOCKED');
    expect(recoverResults[0].reason).toBe('conflicting-or-partial-state');

    // Source bytes were NOT truncated, residue preserved
    const contentAfter = fs.readFileSync(obsFilePath);
    expect(contentAfter.length).toBe(initialContent.length + 10);
    expect(contentAfter.subarray(0, initialContent.length).equals(initialContent)).toBe(true);
    cohort.close();
  });

  test('SUBPROCESS CRASH 3: Flush completed before COMMITTED interrupted by SIGKILL -> recover finalizes to COMMITTED', async () => {
    fixture.cohort.close();
    const obsFilePath = path.join(fixture.roots.N, 'forest-1', 'observations', '2026-10-01-observations.jsonl');
    const opId = 'proc-crash-flushed-003';

    // Child completes native flush, then kills itself at 'after-flush-before-committed'
    const childScript = `
      const fs = require('fs');
      const path = require('path');
      const { createPilotFileCohort } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort'))});
      const cohort = createPilotFileCohort({
        root: ${JSON.stringify(tmpRoot)},
        terrariumId: 'forest-1',
        roots: ${JSON.stringify(fixture.roots)},
        journalRoot: ${JSON.stringify(fixture.journalRoot)},
        registry: ${JSON.stringify(fixture.registry)},
        incarnations: ${JSON.stringify(fixture.incarnations)},
        fault: (point) => {
          if (point === 'after-flush-before-committed') {
            process.kill(process.pid, 'SIGKILL');
          }
        }
      });
      cohort.appendObservation({
        transactionId: ${JSON.stringify(opId)},
        terrariumId: 'forest-1',
        record: { timestamp: '2026-10-01T15:20:00.000Z', resident_sighted: true, notes: 'Flushed before commit' }
      }).catch(() => {});
    `;

    const res = spawnSync(process.execPath, ['-e', childScript]);
    expect(res.signal).toBe('SIGKILL');

    // Intent is still in journal
    const intentPath = path.join(fixture.journalRoot, 'intents', `${opId}.json`);
    expect(fs.existsSync(intentPath)).toBe(true);

    // Parent reopens cohort and recovers: detects exact flushed postimage under same nativeLock
    const cohort = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    const recoverResults = await cohort.recover();
    expect(recoverResults.length).toBe(1);
    expect(recoverResults[0].status).toBe('COMMITTED');
    expect(recoverResults[0].resolution).toBe('exact-postimage-finalized');
    expect(recoverResults[0].publication.transactionId).toBe(opId);

    // Intent is unlinked
    expect(fs.existsSync(intentPath)).toBe(false);

    // Cursor is advanced to sequence 1
    expect(cohort.cursor().sequence).toBe('1');
    cohort.close();
  });

  test('SUBPROCESS CRASH 4: COMMITTED before checkpoint interrupted by SIGKILL -> recover uses record retained bytes without source mutation', async () => {
    fixture.cohort.close();
    const opId = 'proc-crash-committed-004';
    const relPath = 'forest-1/observations/2026-10-01-observations.jsonl';
    const fullPath = path.join(fixture.roots.N, relPath);
    const record = {
      timestamp: '2026-10-01T15:30:00.000Z',
      resident_sighted: true,
      notes: 'Committed entry before checkpoint'
    };
    const script = `
      const { createPilotFileCohort } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort'))});
      const cohort = createPilotFileCohort({
        root: ${JSON.stringify(tmpRoot)}, roots: ${JSON.stringify(fixture.roots)},
        journalRoot: ${JSON.stringify(fixture.journalRoot)}, registry: ${JSON.stringify(fixture.registry)},
        incarnations: ${JSON.stringify(fixture.incarnations)},
        fault: point => { if (point === 'after-committed-before-checkpoint') process.kill(process.pid, 'SIGKILL'); }
      });
      cohort.appendObservation({ transactionId: ${JSON.stringify(opId)}, terrariumId: 'forest-1',
        record: ${JSON.stringify(record)} }).catch(() => {});
    `;
    expect(spawnSync(process.execPath, ['-e', script]).signal).toBe('SIGKILL');

    const intentPath = path.join(fixture.journalRoot, 'intents', `${opId}.json`);
    expect(fs.existsSync(intentPath)).toBe(true);

    const contentBeforeRecover = fs.readFileSync(fullPath);

    // Reopen cohort and recover
    const cohort = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    const recoverResults = await cohort.recover();
    expect(recoverResults.length).toBe(1);
    expect(recoverResults[0].status).toBe('COMMITTED');
    expect(recoverResults[0].resolution).toBe('already-committed-before-checkpoint');

    // Intent was cleaned up
    expect(fs.existsSync(intentPath)).toBe(false);

    // Source was NOT mutated or rewritten during recover
    expect(fs.readFileSync(fullPath).equals(contentBeforeRecover)).toBe(true);
    expect(cohort.cursor().sequence).toBe('1');
    cohort.close();
  });

  test('COMPETING PROCESS LOCK: Competing native observation lock holder causes timeout/busy refusal without corruption', async () => {
    const obsDir = path.join(fixture.roots.N, 'forest-1', 'observations');
    const fileName = '2026-10-01-observations.jsonl';

    // Acquire REAL native observation lock in a holder
    let holderReleased = false;
    let holderResolve;
    const holderBlocker = new Promise(resolve => { holderResolve = resolve; });

    const lockPromise = withObservationLock(obsDir, fileName, async () => {
      await holderBlocker;
      holderReleased = true;
    });

    // Wait a brief moment to ensure holder acquired the lock
    await new Promise(r => setTimeout(r, 50));

    // Concurrent append attempt on cohort with short timeout must fail with busy/timeout
    await expect(fixture.cohort.appendObservation({
      transactionId: 'tx-competing-lock-attempt',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T16:00:00.000Z', resident_sighted: true },
      lockOptions: { timeoutMs: 150, retryBaseMs: 10, retryMaxMs: 30 }
    })).rejects.toThrow();

    // Release holder
    holderResolve();
    await lockPromise;
    expect(holderReleased).toBe(true);

    // After holder releases, normal append succeeds cleanly
    const postReleaseTx = await fixture.cohort.appendObservation({
      transactionId: 'tx-post-competing-success',
      terrariumId: 'forest-1',
      record: { timestamp: '2026-10-01T16:01:00.000Z', resident_sighted: true, notes: 'After competitor released' }
    });
    expect(postReleaseTx.status).toBe('COMMITTED');
  });

  test('MALFORMED INTENT RESIDUE: Unknown or unparseable intents preserved on disk and fail closed as BLOCKED', async () => {
    fixture.cohort.close();
    const intentsDir = path.join(fixture.journalRoot, 'intents');
    const corruptFile = path.join(intentsDir, 'corrupt-residue-001.json');
    fs.writeFileSync(corruptFile, Buffer.from('{"corrupt": invalid_json_bytes_without_closing_brace'), { mode: 0o600 });

    const cohort = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    const recoverResults = await cohort.recover();
    expect(recoverResults.length).toBe(1);
    expect(recoverResults[0].status).toBe('BLOCKED');
    expect(recoverResults[0].reason).toBe('corrupt-intent-residue');

    // Bad file MUST be preserved, never deleted
    expect(fs.existsSync(corruptFile)).toBe(true);
    cohort.close();
  });

  test('INVALID INTENT PREFLIGHT: Path traversal or unverified root shape fails closed before lock or source reads', async () => {
    fixture.cohort.close();
    const intentsDir = path.join(fixture.journalRoot, 'intents');
    const traversalIntent = {
      transactionId: 'traversal-attack-001',
      kind: 'observation_append',
      state: 'PREPARED',
      root: 'N',
      path: '../../etc/passwd',
      sourceIncarnation: fixture.incarnations.N,
      basis: { terrariumId: 'forest-1' }
    };
    const traversalFile = path.join(intentsDir, 'traversal-attack-001.json');
    fs.writeFileSync(traversalFile, JSON.stringify(traversalIntent), { mode: 0o600 });

    const cohort = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    const recoverResults = await cohort.recover();
    expect(recoverResults.length).toBe(1);
    expect(recoverResults[0].status).toBe('BLOCKED');
    expect(recoverResults[0].reason).toBe('invalid-intent-shape-or-path');

    // Bad file MUST be preserved
    expect(fs.existsSync(traversalFile)).toBe(true);
    cohort.close();
  });

  test('COMPETING RECOVERERS: Dead token reclaimed by first recoverer, second contender blocked and cannot unlink live lock', async () => {
    fixture.cohort.close();
    const lockFile = path.join(fixture.journalRoot, '.publisher.lock');

    // Simulate an old lock held by a dead process (pid 999999999)
    const deadToken = '00000000-0000-4000-8000-deadbeef0001';
    fs.writeFileSync(lockFile, JSON.stringify({
      version: 1,
      pid: 999999999,
      startTicks: '12345',
      token: deadToken
    }) + '\n', { mode: 0o600 });

    // First recoverer reclaims the dead owner lock
    const recoverer1 = createPilotFileCohort({
      root: tmpRoot,
      terrariumId: 'forest-1',
      roots: fixture.roots,
      journalRoot: fixture.journalRoot,
      registry: fixture.registry,
      incarnations: fixture.incarnations
    });

    expect(recoverer1.cursor().sequence).toBe('0');

    // Lock file now exists and is owned by recoverer1 (live process)
    expect(fs.existsSync(lockFile)).toBe(true);
    const liveOwner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    expect(liveOwner.pid).toBe(process.pid);

    // Second contender tries to open while recoverer1 is live: must fail closed and NOT steal or unlink lock
    expect(() => {
      createPilotFileCohort({
        root: tmpRoot,
        terrariumId: 'forest-1',
        roots: fixture.roots,
        journalRoot: fixture.journalRoot,
        registry: fixture.registry,
        incarnations: fixture.incarnations
      });
    }).toThrow();

    // Verify live owner lock was NOT unlinked or overwritten by second contender
    expect(fs.existsSync(lockFile)).toBe(true);
    const postContentionOwner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    expect(postContentionOwner.token).toBe(liveOwner.token);

    recoverer1.close();
  });
});
