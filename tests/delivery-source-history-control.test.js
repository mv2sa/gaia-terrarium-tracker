'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeExclusivePrivateFile } = require('../scripts/delivery/admin-store-private');
const { createSourceRetentionTestRepository, verifySourceRetentionTestRepository } =
  require('./helpers/source-retention-test-repository');
const control = require('../scripts/delivery/source-history-control');

describe('source history control', () => {
  let handle;
  beforeEach(() => { handle = createSourceRetentionTestRepository(); });
  afterEach(() => { handle.cleanup(); });

  test('brands isolated repository and refuses fake handles and legacy writer state', () => {
    expect(verifySourceRetentionTestRepository(handle)).toBe(handle.common);
    expect(() => verifySourceRetentionTestRepository({ ...handle })).toThrow();
    fs.mkdirSync(path.join(handle.common, 'delivery-source-v1'), { mode: 0o700 });
    expect(() => control.initializeSourceHistoryControl(handle)).toThrow();
  });

  test('initializes distinct namespace cursors and persists independent exact allocations', () => {
    const meta = control.initializeSourceHistoryControl(handle);
    expect(meta.retentionDays).toBe(90);
    expect(meta.prefixes.request).not.toBe(meta.prefixes.operation);
    const request = control.proposeSourceHistoryId(handle.common, 'request');
    const operation = control.proposeSourceHistoryId(handle.common, 'operation');
    expect(request).not.toBe(operation);
    expect(control.consumeSourceHistoryId(handle.common, 'request', request)).toBe(true);
    expect(control.consumeSourceHistoryId(handle.common, 'operation', operation)).toBe(true);
    expect(() => control.consumeSourceHistoryId(handle.common, 'request', request)).toThrow();
    expect(control.proposeSourceHistoryId(handle.common, 'request')).not.toBe(request);
    expect(control.proposeSourceHistoryId(handle.common, 'operation')).not.toBe(operation);
  });

  test('legacy read is null and absent-state reads do not create storage', () => {
    expect(control.assertSourceHistoryIdle(handle.common)).toBeNull();
    expect(control.proposeSourceHistoryId(handle.common, 'request')).toBeNull();
    expect(control.consumeSourceHistoryId(handle.common, 'request', '0123456789abcdef0123456789abcdef')).toBe(false);
    expect(control.readSourceHistoryGenerationFloor(handle.common, 'a'.repeat(64))).toBe(0);
    expect(fs.existsSync(path.join(handle.common, control.SOURCE_HISTORY_ROOT))).toBe(false);
  });

  test('raw pending documents and caller hashes cannot advance generation floor', () => {
    control.initializeSourceHistoryControl(handle);
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    const bytes = JSON.stringify({ version: 2, action: 'archive', requestId: 'd'.repeat(32), scopeId: 'a'.repeat(64) });
    writeExclusivePrivateFile(path.join(root, control.SOURCE_HISTORY_PENDING), bytes);
    expect(() => control.assertSourceHistoryIdle(handle.common)).toThrow();
    expect(() => control.advanceSourceHistoryGenerationFloor(handle, 'a'.repeat(64), 1,
      crypto.createHash('sha256').update(bytes).digest('hex'))).toThrow();
    expect(() => control.readSourceHistoryGenerationFloor(handle.common, 'a'.repeat(64))).toThrow();
  });

  test('a blocked transaction remains fail-closed after its pending marker disappears', () => {
    control.initializeSourceHistoryControl(handle);
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    writeExclusivePrivateFile(path.join(root, control.SOURCE_HISTORY_PENDING), JSON.stringify({
      version: 2, action: 'archive', requestId: 'd'.repeat(32), scopeId: 'a'.repeat(64)
    }));
    fs.writeFileSync(path.join(root, 'transaction.json'), JSON.stringify({
      version: 2, phase: 'blocked', action: 'archive', requestId: 'd'.repeat(32), intentDigest: 'c'.repeat(64)
    }));
    fs.unlinkSync(path.join(root, control.SOURCE_HISTORY_PENDING));
    expect(() => control.assertSourceHistoryIdle(handle.common)).toThrow();
    expect(() => control.proposeSourceHistoryId(handle.common, 'request')).toThrow();
    expect(() => control.readSourceHistoryGenerationFloor(handle.common, 'a'.repeat(64))).toThrow();
  });

  test('adoption anchor mutation and detached history root fail closed', () => {
    control.initializeSourceHistoryControl(handle);
    const anchor = path.join(handle.common, control.SOURCE_HISTORY_ADOPTION);
    const original = fs.readFileSync(anchor);
    fs.writeFileSync(anchor, Buffer.from('{}'), { mode: 0o600 });
    expect(() => control.assertSourceHistoryIdle(handle.common)).toThrow();
    fs.writeFileSync(anchor, original, { mode: 0o600 });
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    fs.renameSync(root, `${root}.detached`);
    expect(() => control.assertSourceHistoryIdle(handle.common)).toThrow();
  });

  test('refuses completion published behind a fence during a concurrent read', () => {
    control.initializeSourceHistoryControl(handle);
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    const checkpoint = path.join(root, 'transaction.json');
    let crossed = false;
    const io = new Proxy(fs, { get(target, key) {
      if (key === 'lstatSync') return (file, ...args) => {
        if (!crossed && file === checkpoint) {
          crossed = true;
          writeExclusivePrivateFile(path.join(root, 'completion-fence.json'), '{}');
          fs.writeFileSync(checkpoint, JSON.stringify({ version: 2, phase: 'completed', action: 'archive',
            requestId: 'd'.repeat(32), intentDigest: 'b'.repeat(64), completionDigest: 'c'.repeat(64), resultDigest: 'c'.repeat(64) }));
        }
        return fs.lstatSync(file, ...args);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => control.assertSourceHistoryIdle(handle.common, io)).toThrow();
    expect(crossed).toBe(true);
  });

  test('257th scope is refused read-only before a transaction intent', () => {
    control.initializeSourceHistoryControl(handle);
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    const floors = Array.from({ length: 256 }, (_, i) => ({
      scopeId: i.toString(16).padStart(64, '0'), generation: 1
    }));
    fs.writeFileSync(path.join(root, 'generation-floors.json'), JSON.stringify({ version: 2, floors }), { mode: 0o600 });
    const before = fs.readFileSync(path.join(root, 'generation-floors.json'));
    expect(() => control.preflightSourceHistoryGenerationFloor(handle, 'f'.repeat(64), 1)).toThrow();
    expect(fs.readFileSync(path.join(root, 'generation-floors.json'))).toEqual(before);
    expect(fs.existsSync(path.join(root, control.SOURCE_HISTORY_PENDING))).toBe(false);
  });

  test('mutations require the coordinator-minted capability', () => {
    control.initializeSourceHistoryControl(handle);
    for (const cap of [undefined, {}, Object.freeze({})]) {
      expect(() => control.beginSourceHistoryTransaction(handle, cap)).toThrow();
      expect(() => control.completeSourceHistoryTransaction(handle, cap, 'b'.repeat(64))).toThrow();
      expect(() => control.advanceSourceHistoryGenerationFloor(handle, 'a'.repeat(64), 1,
        'c'.repeat(64), cap)).toThrow();
    }
  });

  test('initialized state has a durable idle transaction and adoption anchor', () => {
    control.initializeSourceHistoryControl(handle);
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'transaction.json'), 'utf8'))).toEqual({ version: 2, phase: 'idle' });
    expect(fs.existsSync(path.join(handle.common, control.SOURCE_HISTORY_ADOPTION))).toBe(true);
    expect(fs.statSync(path.join(handle.common, 'delivery-source-v1', 'operations')).mode & 0o777).toBe(0o700);
  });

  test('malformed metadata fails closed', () => {
    control.initializeSourceHistoryControl(handle);
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    fs.writeFileSync(path.join(root, 'control.json'), '{}');
    expect(() => control.assertSourceHistoryIdle(handle.common)).toThrow();
  });

  test('generation floor is monotone during pending and survives pending removal', () => {
    control.initializeSourceHistoryControl(handle);
    const root = path.join(handle.common, control.SOURCE_HISTORY_ROOT);
    const scope = 'b'.repeat(64);
    expect(control.preflightSourceHistoryGenerationFloor(handle, scope, 3)).toEqual({ floor: 3, catalog: [] });
    expect(control.readSourceHistoryGenerationFloor(handle.common, scope)).toBe(0);
  });

  test('separate counter files preserve interleaved writes', () => {
    control.initializeSourceHistoryControl(handle);
    const requestId = control.proposeSourceHistoryId(handle.common, 'request');
    const operationId = control.proposeSourceHistoryId(handle.common, 'operation');
    let interleaved = false;
    const io = new Proxy(fs, { get(target, key) {
      if (key === 'renameSync') return (from, to) => {
        if (!interleaved && to.endsWith('request-counter.json')) {
          interleaved = true;
          control.consumeSourceHistoryId(handle.common, 'operation', operationId);
        }
        return fs.renameSync(from, to);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    control.consumeSourceHistoryId(handle.common, 'request', requestId, io);
    expect(interleaved).toBe(true);
    expect(control.proposeSourceHistoryId(handle.common, 'request')).not.toBe(requestId);
    expect(control.proposeSourceHistoryId(handle.common, 'operation')).not.toBe(operationId);
  });

  test('same-kind raw interleaving cannot replace a newer cursor', () => {
    control.initializeSourceHistoryControl(handle);
    const common = handle.common;
    const first = control.proposeSourceHistoryId(common, 'request');
    let competingAttempted = false, competingRejected = false;
    const io = new Proxy(fs, { get(target, key) {
      if (key === 'renameSync') return (from, to) => {
        if (!competingRejected && to.endsWith('request-counter.json')) {
          competingAttempted = true;
          try { control.consumeSourceHistoryId(common, 'request', first); }
          catch (_) { competingRejected = true; }
        }
        return fs.renameSync(from, to);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(control.consumeSourceHistoryId(common, 'request', first, io)).toBe(true);
    expect(competingAttempted).toBe(true);
    expect(competingRejected).toBe(true);
    const second = control.proposeSourceHistoryId(common, 'request');
    expect(second).not.toBe(first);
    expect(() => control.consumeSourceHistoryId(common, 'request', first)).toThrow();
    expect(control.consumeSourceHistoryId(common, 'request', second)).toBe(true);
    expect(control.proposeSourceHistoryId(common, 'request')).not.toBe(second);
  });

  test('uncertain cursor persistence retains its owned lock and refuses another proposal', () => {
    control.initializeSourceHistoryControl(handle);
    const common = handle.common, request = control.proposeSourceHistoryId(common, 'request');
    const io = new Proxy(fs, { get(target, key) {
      if (key === 'renameSync') return (from, to) => {
        if (to.endsWith('request-counter.json')) throw new Error('simulated uncertain persistence');
        return fs.renameSync(from, to);
      };
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(() => control.consumeSourceHistoryId(common, 'request', request, io)).toThrow();
    expect(fs.existsSync(path.join(common, control.SOURCE_HISTORY_ROOT, 'request-counter.lock'))).toBe(true);
    expect(() => control.proposeSourceHistoryId(common, 'request')).toThrow();
    expect(() => control.consumeSourceHistoryId(common, 'request', request)).toThrow();
  });
});
