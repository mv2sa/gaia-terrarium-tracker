'use strict';
const { AUTHORITY_FORMAT, AUTHORITY_VERSION } = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFilePublisher, ZERO_DIGEST } = require('../tools/blue-whale/bw-c20-durable-admission/file-store');
const {
  IntentNotFoundError,
  SealFailedError,
  IncarnationMismatchError,
  IntegrityViolationError,
  InvalidRangeError
} = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

describe('BW-C20 File Publisher Core Store, Reconciliation, Cursors, and Seal Contract', () => {
  let tmpRoot;
  let journalRoot;
  let roots;
  let incarnations;
  let registry;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-store-test-'));
    fs.chmodSync(tmpRoot, 0o700);

    journalRoot = path.join(tmpRoot, 'journal');
    roots = {
      N: path.join(tmpRoot, 'roots', 'N'),
      T: path.join(tmpRoot, 'roots', 'T'),
      R: path.join(tmpRoot, 'roots', 'R')
    };
    fs.mkdirSync(roots.N, { recursive: true, mode: 0o700 });
    fs.mkdirSync(roots.T, { recursive: true, mode: 0o700 });
    fs.mkdirSync(roots.R, { recursive: true, mode: 0o700 });
    incarnations = { N: 'inc-n-test', T: 'inc-t-test', R: 'inc-r-test' };
    registry = {
      version: 1,
      terrariums: [
        { id: 'terra-1', name: 'Terrarium One' },
        { id: 'terra-2', name: 'Terrarium Two' }
      ]
    };
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('LIFECYCLE: PREPARE -> native write -> durable COMMIT produces valid publication wire record and advances cursor', async () => {
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    // Initial cursor
    const initialCursor = publisher.cursor();
    expect(initialCursor.sequence).toBe('0');
    expect(initialCursor.digest).toBe(ZERO_DIGEST);
    expect(initialCursor.rootIncarnations).toEqual(incarnations);

    const intent = {
      operationId: 'op-init-config',
      writerId: 'native-config',
      root: 'N',
      path: 'terra-1/config.json',
      category: 'config',
      operation: 'replace',
      beforeVersion: '0',
      afterVersion: '1',
      expectedBytes: Buffer.from(JSON.stringify({ targetTemperature: 25.0 }), 'utf8'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };

    const prepResult = publisher.prepare(intent);
    expect(prepResult.status).toBe('PREPARED');
    expect(prepResult.intentId).toBe(intent.operationId);

    // Intent is persisted in journal
    const intentFilePath = path.join(journalRoot, 'intents', `${intent.operationId}.json`);
    expect(fs.existsSync(intentFilePath)).toBe(true);

    // Commit native write
    const fullPath = path.join(roots.N, 'terra-1', 'config.json');
    fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });

    const pub = await publisher.commit(intent.operationId, () => {
      fs.writeFileSync(fullPath, intent.expectedBytes, { mode: 0o600 });
    });

    expect(pub.sequence).toBe('1');
    expect(pub.operationId).toBe(intent.operationId);
    expect(pub.writerId).toBe('native-config');
    expect(pub.parentDigest).toBe(ZERO_DIGEST);
    expect(pub.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(pub.payloads.length).toBe(1);
    expect(pub.payloads[0].role).toBe('postimage');

    // Intent removed from intents directory upon commit
    expect(fs.existsSync(intentFilePath)).toBe(false);

    // Cursor advanced
    const cur1 = publisher.cursor();
    expect(cur1.sequence).toBe('1');
    expect(cur1.digest).toBe(pub.digest);

    // Retained payload is readable and matches
    const retainedBuf = publisher.retainedPayload(pub);
    expect(retainedBuf.equals(intent.expectedBytes)).toBe(true);
  });

  test('REOPEN: recovers sequence, cursor, and publications from journal without reseeding', async () => {
    const publisher1 = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const configPath = path.join(roots.N, 'terra-1', 'config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });

    for (let i = 1; i <= 3; i++) {
      const intent = {
        operationId: `op-step-${i}`,
        writerId: 'native-config',
        root: 'N',
        path: 'terra-1/config.json',
        category: 'config',
        operation: 'replace',
        beforeVersion: String(i - 1),
        afterVersion: String(i),
        expectedBytes: Buffer.from(JSON.stringify({ step: i }), 'utf8'),
        basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
      };
      publisher1.prepare(intent);
      await publisher1.commit(intent.operationId, () => {
        fs.writeFileSync(configPath, intent.expectedBytes, { mode: 0o600 });
      });
    }

    const cursor1 = publisher1.cursor();
    expect(cursor1.sequence).toBe('3');

    publisher1.close();

    // Reopen second publisher instance from same journalRoot
    const publisher2 = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const cursor2 = publisher2.cursor();
    expect(cursor2.sequence).toBe('3');
    expect(cursor2.digest).toBe(cursor1.digest);

    // readRange across all 3 steps
    const initialCursor = { sequence: '0', digest: ZERO_DIGEST, rootIncarnations: incarnations };
    const range = publisher2.readRange({ after: initialCursor, through: cursor2 });
    expect(range.length).toBe(3);
    expect(range[0].sequence).toBe('1');
    expect(range[1].sequence).toBe('2');
    expect(range[2].sequence).toBe('3');
    expect(range[1].parentDigest).toBe(range[0].digest);
    expect(range[2].parentDigest).toBe(range[1].digest);
  });

  test('RECONCILE: exact unchanged preimage => ABORTED, exact intended postimage => COMMITTED', async () => {
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const configPath = path.join(roots.N, 'terra-1', 'config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const initialContent = Buffer.from('{"version":1}', 'utf8');
    fs.writeFileSync(configPath, initialContent, { mode: 0o600 });

    // Case 1: Preimage unchanged -> ABORTED
    const intent1 = {
      operationId: 'op-abort-case',
      writerId: 'native-config',
      root: 'N',
      path: 'terra-1/config.json',
      category: 'config',
      operation: 'replace',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: Buffer.from('{"version":2}', 'utf8'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent1);
    // File remains in initialContent state (exact unchanged preimage)
    const resAbort = await publisher.reconcilePrepared(intent1.operationId);
    expect(resAbort.status).toBe('ABORTED');
    expect(resAbort.resolution).toBe('exact-preimage-unchanged');
    expect(fs.readFileSync(configPath).equals(initialContent)).toBe(true);

    // Case 2: Postimage completed -> finalized to COMMITTED
    const intent2 = {
      operationId: 'op-commit-case',
      writerId: 'native-config',
      root: 'N',
      path: 'terra-1/config.json',
      category: 'config',
      operation: 'replace',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: Buffer.from('{"version":2}', 'utf8'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent2);
    // Native write executed on disk
    fs.writeFileSync(configPath, intent2.expectedBytes, { mode: 0o600 });
    const resCommit = await publisher.reconcilePrepared(intent2.operationId);
    expect(resCommit.status).toBe('COMMITTED');
    expect(resCommit.resolution).toBe('exact-postimage-finalized');
    expect(resCommit.publication.sequence).toBe('1');
    expect(publisher.cursor().sequence).toBe('1');
  });

  test('RECONCILE: conflicting/partial state blocks without blind retry, truncation, or residue deletion', async () => {
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const carePath = path.join(roots.N, 'terra-1', 'care', 'resident-weights.jsonl');
    fs.mkdirSync(path.dirname(carePath), { recursive: true, mode: 0o700 });
    const line1 = Buffer.from('{"resident":"res-1","weight_g":45.0}\n');
    fs.writeFileSync(carePath, line1, { mode: 0o600 });

    const intent = {
      operationId: 'op-partial-append',
      writerId: 'native-care',
      root: 'N',
      path: 'terra-1/care/resident-weights.jsonl',
      category: 'care',
      operation: 'append',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: Buffer.from('{"resident":"res-1","weight_g":46.0}\n'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };

    publisher.prepare(intent);

    // Simulate crash after partial write of only 6 bytes: '{"resi'
    const partialFragment = Buffer.from('{"resi');
    fs.appendFileSync(carePath, partialFragment);

    const resBlock = await publisher.reconcilePrepared(intent.operationId);
    expect(resBlock.status).toBe('BLOCKED');
    expect(resBlock.reason).toBe('conflicting-or-partial-state');

    // The partial bytes were NOT deleted, JSONL was NOT truncated, no blind retry
    const bytesAfterBlock = fs.readFileSync(carePath);
    expect(bytesAfterBlock.equals(Buffer.concat([line1, partialFragment]))).toBe(true);

    // assertSealable fails while intent is in blocked/unresolved state
    expect(() => publisher.assertSealable()).toThrow(SealFailedError);
  });

  test('READRANGE: fails closed on gaps, conflicts, unknown incarnations, or corrupt digests', async () => {
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const configPath = path.join(roots.N, 'terra-1', 'config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });

    const intent = {
      operationId: 'op-step-1',
      writerId: 'native-config',
      root: 'N',
      path: 'terra-1/config.json',
      category: 'config',
      operation: 'replace',
      beforeVersion: '0',
      afterVersion: '1',
      expectedBytes: Buffer.from('{"v":1}'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent);
    await publisher.commit(intent.operationId, () => {
      fs.writeFileSync(configPath, intent.expectedBytes, { mode: 0o600 });
    });

    const cur1 = publisher.cursor();

    // 1. Incarnation mismatch
    expect(() => {
      publisher.readRange({
        after: { sequence: '0', digest: ZERO_DIGEST, rootIncarnations: { ...incarnations, N: 'wrong-inc' } },
        through: cur1
      });
    }).toThrow(IncarnationMismatchError);

    // 2. Inverted range (after > through)
    expect(() => {
      publisher.readRange({
        after: cur1,
        through: { sequence: '0', digest: ZERO_DIGEST, rootIncarnations: incarnations }
      });
    }).toThrow(InvalidRangeError);

    // 3. Forged or mismatched after digest
    expect(() => {
      publisher.readRange({
        after: { sequence: '0', digest: 'f'.repeat(64), rootIncarnations: incarnations },
        through: cur1
      });
    }).toThrow(IntegrityViolationError);
  });

  test('SEALABLE: detects pending native journals and continuity reservations', () => {
    const publisher = createFilePublisher({
      journalRoot,
      roots,
      incarnations,
      registry
    });

    const contRoot = path.join(roots.N, 'keeper-continuity');
    fs.mkdirSync(contRoot, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(contRoot, 'events.json'), JSON.stringify({ format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: [] }), { mode: 0o600 });
    // Clean state with required continuity authority is sealable
    expect(publisher.assertSealable()).toBe(true);

    // Native journal exists: terrariums.json.publication-journal in N
    const journalPath = path.join(roots.N, 'terrariums.json.publication-journal');
    fs.writeFileSync(journalPath, '{"pending":true}\n');
    expect(() => publisher.assertSealable()).toThrow(SealFailedError);
    fs.unlinkSync(journalPath);

    // Pending continuity reservations
    const contDir = path.join(roots.N, 'keeper-continuity');
    fs.mkdirSync(contDir, { recursive: true, mode: 0o700 });
    const resPath = path.join(contDir, 'reservations.json');
    fs.writeFileSync(resPath, JSON.stringify({ reservations: [{ reservation_id: 'res-1', status: 'pending' }] }));
    expect(() => publisher.assertSealable()).toThrow(SealFailedError);
    fs.unlinkSync(resPath);

    // Once cleaned up, sealable succeeds
    expect(publisher.assertSealable()).toBe(true);
  });
});
