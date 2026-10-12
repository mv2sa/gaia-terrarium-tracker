'use strict';
const { AUTHORITY_FORMAT, AUTHORITY_VERSION, RESERVATIONS_FORMAT, RESERVATIONS_VERSION } = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFilePublisher } = require('../tools/blue-whale/bw-c20-durable-admission/file-store');
const { readExactBounded } = require('../tools/blue-whale/bw-c20-durable-admission/file-jsonl');
const {
  BlockedStateError,
  IntegrityViolationError,
  SecretExcludedError,
  SealFailedError,
  TruncatedSourceError,
  FilePublisherError,
  SymlinkRejectedError
} = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

describe('BW-C20 Durable File Lane Negative Regressions and Contract Hardening', () => {
  let tmpRoot;
  let journalRoot;
  let roots;
  let incarnations;
  let registry;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-negative-test-'));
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

    incarnations = { N: 'inc-n-neg', T: 'inc-t-neg', R: 'inc-r-neg' };
    registry = {
      version: 1,
      terrariums: [{ id: 'terra-1', name: 'Terrarium One' }]
    };
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('CALLBACK REGRESSION 1: wrong intended bytes written by native callback throws BlockedStateError', async () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const configPath = path.join(roots.N, 'terra-1', 'config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });

    const expected = Buffer.from(JSON.stringify({ temp: 25.0 }), 'utf8');
    const wrong = Buffer.from(JSON.stringify({ temp: 99.9 }), 'utf8');

    const intent = {
      operationId: 'op-wrong-callback',
      writerId: 'native-config',
      root: 'N',
      path: 'terra-1/config.json',
      category: 'config',
      operation: 'replace',
      beforeVersion: '0',
      afterVersion: '1',
      expectedBytes: expected,
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent);

    // Native callback writes wrong bytes
    await expect(publisher.commit(intent.operationId, () => {
      fs.writeFileSync(configPath, wrong, { mode: 0o600 });
    })).rejects.toThrow(BlockedStateError);

    // Cursor does NOT advance
    expect(publisher.cursor().sequence).toBe('0');
    // Intent remains in journal
    expect(fs.existsSync(path.join(journalRoot, 'intents', `${intent.operationId}.json`))).toBe(true);

    publisher.close();
  });

  test('CALLBACK REGRESSION 2: no-op native callback (no write) throws BlockedStateError', async () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const carePath = path.join(roots.N, 'terra-1', 'care', 'resident-weights.jsonl');
    fs.mkdirSync(path.dirname(carePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(carePath, Buffer.from('{"initial":true}\n'), { mode: 0o600 });

    const intent = {
      operationId: 'op-noop-callback',
      writerId: 'native-care',
      root: 'N',
      path: 'terra-1/care/resident-weights.jsonl',
      category: 'care',
      operation: 'append',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: Buffer.from('{"appended":true}\n'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent);

    // Native callback does nothing
    await expect(publisher.commit(intent.operationId, () => {})).rejects.toThrow(BlockedStateError);
    expect(publisher.cursor().sequence).toBe('0');

    publisher.close();
  });

  test('CALLBACK REGRESSION 3: delete callback leaves file existing throws BlockedStateError', async () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const targetPath = path.join(roots.N, 'terra-1', 'unclassified.txt');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(targetPath, 'to be deleted\n', { mode: 0o600 });

    const intent = {
      operationId: 'op-delete-failed',
      writerId: 'enhanced-unclassified',
      root: 'N',
      path: 'terra-1/unclassified.txt',
      category: 'safe-unclassified',
      operation: 'delete',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: Buffer.alloc(0),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent);

    // Callback fails to delete the file
    await expect(publisher.commit(intent.operationId, () => {})).rejects.toThrow(BlockedStateError);
    expect(publisher.cursor().sequence).toBe('0');
    expect(fs.existsSync(targetPath)).toBe(true);

    publisher.close();
  });

  test('CALLBACK REGRESSION 4: append extra bytes beyond expectedSize throws BlockedStateError', async () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const carePath = path.join(roots.N, 'terra-1', 'care', 'resident-weights.jsonl');
    fs.mkdirSync(path.dirname(carePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(carePath, Buffer.from('{"line":1}\n'), { mode: 0o600 });

    const expected = Buffer.from('{"line":2}\n');
    const intent = {
      operationId: 'op-extra-bytes',
      writerId: 'native-care',
      root: 'N',
      path: 'terra-1/care/resident-weights.jsonl',
      category: 'care',
      operation: 'append',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: expected,
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent);

    // Callback writes expected PLUS extra torn bytes
    await expect(publisher.commit(intent.operationId, () => {
      fs.appendFileSync(carePath, Buffer.concat([expected, Buffer.from('EXTRA_BYTES')]));
    })).rejects.toThrow(BlockedStateError);

    expect(publisher.cursor().sequence).toBe('0');
    publisher.close();
  });

  test('PUBLICATIONS LOG: torn/bad publication log with blank line or malformed JSON fails closed', async () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const configPath = path.join(roots.N, 'terra-1', 'config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });

    const intent = {
      operationId: 'op-valid-step',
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
    publisher.close();

    const pubLog = path.join(journalRoot, 'publications', 'publications.jsonl');

    // Case 1: Corrupt JSON line in log
    fs.appendFileSync(pubLog, '{ broken json line\n');
    expect(() => {
      createFilePublisher({ journalRoot, roots, incarnations, registry });
    }).toThrow(IntegrityViolationError);

    // Restore clean log then add unexpected blank line
    const cleanPub = fs.readFileSync(pubLog, 'utf8').split('\n')[0] + '\n';
    fs.writeFileSync(pubLog, cleanPub + '\n' + cleanPub); // blank line in middle
    expect(() => {
      createFilePublisher({ journalRoot, roots, incarnations, registry });
    }).toThrow(IntegrityViolationError);
  });

  test('PRIVATE STATE: missing or corrupt private JSONL state on reopen fails closed', async () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const carePath = path.join(roots.N, 'terra-1', 'care', 'resident-weights.jsonl');
    fs.mkdirSync(path.dirname(carePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(carePath, Buffer.alloc(0), { mode: 0o600 });

    const intent = {
      operationId: 'op-care-persist',
      writerId: 'native-care',
      root: 'N',
      path: 'terra-1/care/resident-weights.jsonl',
      category: 'care',
      operation: 'append',
      beforeVersion: '0',
      afterVersion: '1',
      expectedBytes: Buffer.from('{"weight":45}\n'),
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    publisher.prepare(intent);
    await publisher.commit(intent.operationId, () => {
      fs.writeFileSync(carePath, intent.expectedBytes, { mode: 0o600 });
    });
    publisher.close();

    // Delete private state file
    const stateDir = path.join(journalRoot, 'state');
    const stateFiles = fs.readdirSync(stateDir);
    expect(stateFiles.length).toBeGreaterThan(0);
    fs.unlinkSync(path.join(stateDir, stateFiles[0]));

    // Reopening without private state must FAIL CLOSED, never silent reset!
    expect(() => {
      createFilePublisher({ journalRoot, roots, incarnations, registry });
    }).toThrow(IntegrityViolationError);
  });

  test('GROWTH HISTORY: routine append reads ONLY new bytes, not historical prefix', async () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const carePath = path.join(roots.N, 'terra-1', 'care', 'resident-weights.jsonl');
    fs.mkdirSync(path.dirname(carePath), { recursive: true, mode: 0o700 });

    // Seed 20 KiB historical prefix
    const historicalPrefix = Buffer.alloc(20480, 0x30); // 20 KiB
    fs.writeFileSync(carePath, historicalPrefix, { mode: 0o600 });

    const seedIntent = {
      operationId: 'op-seed-history',
      writerId: 'native-care',
      root: 'N',
      path: 'terra-1/care/resident-weights.jsonl',
      category: 'care',
      operation: 'append',
      beforeVersion: '0',
      afterVersion: '1',
      expectedBytes: historicalPrefix,
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };
    // Re-truncate for seed commit via publisher
    fs.writeFileSync(carePath, Buffer.alloc(0), { mode: 0o600 });
    publisher.prepare(seedIntent);
    await publisher.commit(seedIntent.operationId, () => {
      fs.writeFileSync(carePath, historicalPrefix, { mode: 0o600 });
    });

    // Routine append of only 64 bytes
    const deltaBytes = Buffer.from('{"date":"2026-10-01","resident":"res-1","weight_g":55.0,"keeper":"m"}\n');
    const appendIntent = {
      operationId: 'op-growth-check',
      writerId: 'native-care',
      root: 'N',
      path: 'terra-1/care/resident-weights.jsonl',
      category: 'care',
      operation: 'append',
      beforeVersion: '1',
      afterVersion: '2',
      expectedBytes: deltaBytes,
      basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
    };

    publisher.prepare(appendIntent);
    await publisher.commit(appendIntent.operationId, () => {
      fs.appendFileSync(carePath, deltaBytes, { mode: 0o600 });
    });

    const snap = publisher.accounting.snapshot();
    // Real read bytes for routine append was strictly the 70 deltaBytes, not the 20 KiB historical prefix!
    // Exact postimage verification and projection each read the new range once.
    expect(snap.realReadBytes).toBe(2 * (historicalPrefix.length + deltaBytes.length));

    publisher.close();
  });

  test('SECURITY: support.log is excluded BEFORE opening any source file', () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });

    expect(() => {
      publisher.prepare({
        operationId: 'op-support-log-test',
        writerId: 'enhanced-unclassified',
        root: 'N',
        path: 'terra-1/support.log',
        category: 'safe-unclassified',
        operation: 'replace',
        beforeVersion: '0',
        afterVersion: '1',
        expectedBytes: Buffer.from('log data\n'),
        basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
      });
    }).toThrow(SecretExcludedError);

    publisher.close();
  });

  test('SECURITY: invalid operationId and traversal paths rejected', () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });

    // Invalid operationId containing ../ or slashes
    expect(() => {
      publisher.prepare({
        operationId: '../escape-id',
        writerId: 'native-config',
        root: 'N',
        path: 'terra-1/config.json',
        category: 'config',
        operation: 'replace',
        beforeVersion: '0',
        afterVersion: '1',
        expectedBytes: Buffer.from('{}'),
        basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
      });
    }).toThrow(FilePublisherError);

    // Path traversal in path
    expect(() => {
      publisher.prepare({
        operationId: 'op-valid-id',
        writerId: 'native-config',
        root: 'N',
        path: 'terra-1/../../evil.json',
        category: 'config',
        operation: 'replace',
        beforeVersion: '0',
        afterVersion: '1',
        expectedBytes: Buffer.from('{}'),
        basis: { scope: 'terrarium', terrariumId: 'terra-1', registryVersion: 1, contextEpoch: '2026-10-01' }
      });
    }).toThrow(FilePublisherError);

    publisher.close();
  });

  test('SEAL & CONTINUITY: non-empty continuity reservations or malformed reservations file blocks seal', () => {
    const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry });
    const contDir = path.join(roots.N, 'keeper-continuity');
    fs.mkdirSync(contDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(contDir, 'events.json'), JSON.stringify({ format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: [] }), { mode: 0o600 });
    const resPath = path.join(contDir, 'reservations.json');

    // Case 1: reservations.json with uncommitted reservations
    fs.writeFileSync(resPath, JSON.stringify([{ event_id: 'ev-1', actor: 'test' }]), { mode: 0o600 });
    expect(() => publisher.assertSealable()).toThrow(SealFailedError);

    // Case 2: corrupt reservations.json
    fs.writeFileSync(resPath, '{ not json', { mode: 0o600 });
    expect(() => publisher.assertSealable()).toThrow(SealFailedError);

    // Clean empty reservations passes
    fs.writeFileSync(resPath, JSON.stringify({ format: RESERVATIONS_FORMAT, version: RESERVATIONS_VERSION, reservations: [] }), { mode: 0o600 });
    expect(publisher.assertSealable()).toBe(true);

    // Case 3: pending baseline regeneration marker blocks
    const marker = path.join(roots.N, 'terra-1', 'enclosure_baseline.txt.regeneration-required');
    fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, 'regeneration needed\n', { mode: 0o600 });
    expect(() => publisher.assertSealable()).toThrow(SealFailedError);

    fs.unlinkSync(marker);
    expect(publisher.assertSealable()).toBe(true);

    publisher.close();
  });

  test('BOUNDED READ: readExactBounded throws TruncatedSourceError on short read', () => {
    const testFile = path.join(tmpRoot, 'short.bin');
    fs.writeFileSync(testFile, Buffer.from('12345'), { mode: 0o600 });

    const fd = fs.openSync(testFile, 'r');
    try {
      const buf = Buffer.alloc(10);
      expect(() => {
        readExactBounded({
          fd,
          buffer: buf,
          offset: 0,
          length: 10,
          position: 0
        });
      }).toThrow(TruncatedSourceError);
    } finally {
      fs.closeSync(fd);
    }
  });
});
