'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { createFilePublisher, ZERO_DIGEST } = require('../tools/blue-whale/bw-c20-durable-admission/file-store');
const { createFileFixtureFactory } = require('../tools/blue-whale/bw-c20-durable-admission/file-fixtures');
const { SealFailedError } = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

describe('BW-C20 Subprocess Process Interruption and Crash Recovery Proof', () => {
  let tmpRoot;
  let journalRoot;
  let roots;
  let incarnations;
  let registry;
  let fixture;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-proc-test-'));
    fs.chmodSync(tmpRoot, 0o700);

    fixture = createFileFixtureFactory({
      root: tmpRoot,
      scale: 8,
      terrariumIds: ['terra-1']
    });

    journalRoot = fixture.journalRoot;
    roots = fixture.roots;
    incarnations = fixture.incarnations;
    registry = fixture.registry;
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('SUBPROCESS CRASH 1: PREPARE before write interrupted by SIGKILL -> reconcile yields ABORTED and leaves source untouched', async () => {
    fixture.publisher.close();
    const initialConfig = fs.readFileSync(path.join(roots.N, 'terra-1', 'config.json'));
    const operationId = 'proc-crash-prepare-1';

    // Child script prepares the intent, then immediately kills itself with SIGKILL before doing any write
    const childScript = `
      const fs = require('fs');
      const { createFilePublisher } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/file-store'))});
      const publisher = createFilePublisher({
        journalRoot: ${JSON.stringify(journalRoot)},
        roots: ${JSON.stringify(roots)},
        incarnations: ${JSON.stringify(incarnations)},
        registry: ${JSON.stringify(registry)}
      });
      publisher.prepare({
        operationId: ${JSON.stringify(operationId)},
        writerId: 'native-config',
        root: 'N',
        path: 'terra-1/config.json',
        category: 'config',
        operation: 'replace',
        beforeVersion: '1',
        afterVersion: '2',
        expectedBytes: Buffer.from(JSON.stringify({ targetTemperature: 30.0 })),
        basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
      });
      // Terminate immediately with SIGKILL
      process.kill(process.pid, 'SIGKILL');
    `;

    const res = spawnSync(process.execPath, ['-e', childScript]);
    expect(res.signal).toBe('SIGKILL');

    // Intent exists in journal
    const intentPath = path.join(journalRoot, 'intents', `${operationId}.json`);
    expect(fs.existsSync(intentPath)).toBe(true);

    // Source file was untouched
    const currentConfig = fs.readFileSync(path.join(roots.N, 'terra-1', 'config.json'));
    expect(currentConfig.equals(initialConfig)).toBe(true);

    // Parent acquires publisher and reconciles the prepared intent
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const reconcileResult = await publisher.reconcilePrepared(operationId);
    expect(reconcileResult.status).toBe('ABORTED');
    expect(reconcileResult.resolution).toBe('exact-preimage-unchanged');

    // Intent is unlinked from journal
    expect(fs.existsSync(intentPath)).toBe(false);

    // Source file remains untouched
    expect(fs.readFileSync(path.join(roots.N, 'terra-1', 'config.json')).equals(initialConfig)).toBe(true);

    // System remains sealable
    expect(publisher.assertSealable()).toBe(true);
    publisher.close();
  });

  test('SUBPROCESS CRASH 2: Partial append interrupted by SIGKILL -> reconcile yields BLOCKED, no truncation, no blind retry', async () => {
    fixture.publisher.close();
    const careFilePath = path.join(roots.N, 'terra-1', 'care', 'resident-weights.jsonl');
    const initialCareContent = fs.readFileSync(careFilePath);
    const operationId = 'proc-crash-partial-append-1';

    // Child script prepares append intent, writes partial corrupt fragment, then dies
    const childScript = `
      const fs = require('fs');
      const { createFilePublisher } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/file-store'))});
      const publisher = createFilePublisher({
        journalRoot: ${JSON.stringify(journalRoot)},
        roots: ${JSON.stringify(roots)},
        incarnations: ${JSON.stringify(incarnations)},
        registry: ${JSON.stringify(registry)}
      });
      const expectedRecord = Buffer.from(JSON.stringify({ date: '2026-10-09', weight_g: 48.0 }) + '\\n');
      publisher.prepare({
        operationId: ${JSON.stringify(operationId)},
        writerId: 'native-care',
        root: 'N',
        path: 'terra-1/care/resident-weights.jsonl',
        category: 'care',
        operation: 'append',
        beforeVersion: '1',
        afterVersion: '2',
        expectedBytes: expectedRecord,
        basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
      });
      // Write partial 7 bytes
      fs.appendFileSync(${JSON.stringify(careFilePath)}, Buffer.from('{"date":'));
      // Crash before fsync or commit
      process.kill(process.pid, 'SIGKILL');
    `;

    const res = spawnSync(process.execPath, ['-e', childScript]);
    expect(res.signal).toBe('SIGKILL');

    // Intent is in journal
    const intentPath = path.join(journalRoot, 'intents', `${operationId}.json`);
    expect(fs.existsSync(intentPath)).toBe(true);

    // Parent acquires publisher and reconciles: must BLOCK!
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const reconcileResult = await publisher.reconcilePrepared(operationId);
    expect(reconcileResult.status).toBe('BLOCKED');
    expect(reconcileResult.reason).toBe('conflicting-or-partial-state');

    // Verify source file was NOT truncated and partial fragment was NOT deleted blindly
    const currentCareContent = fs.readFileSync(careFilePath);
    expect(currentCareContent.length).toBe(initialCareContent.length + 8);
    expect(currentCareContent.subarray(0, initialCareContent.length).equals(initialCareContent)).toBe(true);

    // assertSealable must fail closed while blocked
    expect(() => publisher.assertSealable()).toThrow(SealFailedError);

    // Resolution and replay: restore clean file, remove blocked intent, and replay cleanly
    fs.unlinkSync(intentPath);
    fs.truncateSync(careFilePath, initialCareContent.length);

    // Replay with exact same intent succeeds
    const replayIntent = {
      operationId: 'proc-replay-append-1',
      writerId: 'native-care',
      root: 'N',
      path: 'terra-1/care/resident-weights.jsonl',
      category: 'care',
      operation: 'append',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: Buffer.from(JSON.stringify({ date: '2026-10-09', weight_g: 48.0 }) + '\n'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(replayIntent);
    const pub = await publisher.commit(replayIntent.operationId, () => {
      fs.appendFileSync(careFilePath, replayIntent.expectedBytes, { mode: 0o600 });
    });
    expect(pub.sequence).toBe('1');
    expect(publisher.cursor().sequence).toBe('1');
    expect(publisher.assertSealable()).toBe(true);
    publisher.close();
  });

  test('SUBPROCESS CRASH 3: Native durability before COMMITTED -> reconcile finalizes to COMMITTED', async () => {
    fixture.publisher.close();
    const configPath = path.join(roots.N, 'terra-1', 'config.json');
    const operationId = 'proc-crash-postimage-1';
    const newConfigBytes = Buffer.from(JSON.stringify({ targetTemperature: 29.5 }), 'utf8');

    // Child script prepares, writes full postimage and fsyncs, then dies with SIGKILL before commit()
    const childScript = `
      const fs = require('fs');
      const { createFilePublisher } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/file-store'))});
      const publisher = createFilePublisher({
        journalRoot: ${JSON.stringify(journalRoot)},
        roots: ${JSON.stringify(roots)},
        incarnations: ${JSON.stringify(incarnations)},
        registry: ${JSON.stringify(registry)}
      });
      publisher.prepare({
        operationId: ${JSON.stringify(operationId)},
        writerId: 'native-config',
        root: 'N',
        path: 'terra-1/config.json',
        category: 'config',
        operation: 'replace',
        beforeVersion: '1',
        afterVersion: '2',
        expectedBytes: Buffer.from(${JSON.stringify(newConfigBytes.toString('hex'))}, 'hex'),
        basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
      });
      // Native write completed and fsynced
      const target = ${JSON.stringify(configPath)};
      fs.writeFileSync(target, Buffer.from(${JSON.stringify(newConfigBytes.toString('hex'))}, 'hex'), { mode: 0o600 });
      const fd = fs.openSync(target, 'r');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      // Killed with SIGKILL before commit record written
      process.kill(process.pid, 'SIGKILL');
    `;

    const res = spawnSync(process.execPath, ['-e', childScript]);
    expect(res.signal).toBe('SIGKILL');

    // Intent is still in journal
    const intentPath = path.join(journalRoot, 'intents', `${operationId}.json`);
    expect(fs.existsSync(intentPath)).toBe(true);

    // Parent acquires publisher and reconciles: detects exact postimage, finalizes to COMMITTED
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const reconcileResult = await publisher.reconcilePrepared(operationId);
    expect(reconcileResult.status).toBe('COMMITTED');
    expect(reconcileResult.resolution).toBe('exact-postimage-finalized');
    expect(reconcileResult.publication.operationId).toBe(operationId);
    expect(reconcileResult.publication.sequence).toBe('1');

    // Intent is removed from intents directory
    expect(fs.existsSync(intentPath)).toBe(false);

    // Cursor is advanced to sequence 1
    const cur = publisher.cursor();
    expect(cur.sequence).toBe('1');
    expect(cur.digest).toBe(reconcileResult.publication.digest);

    // Sealable succeeds
    expect(publisher.assertSealable()).toBe(true);
    publisher.close();
  });
});
