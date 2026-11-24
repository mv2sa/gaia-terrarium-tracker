'use strict';

const { DEFAULT_SOURCE_HISTORY_DAYS, historyExpiry, nextSourceHistoryId, claimSourceHistoryId,
  nextSourceHistoryGeneration, isOrdinarySourceHistoryAcceptance } = require('../scripts/delivery/source-history-policy');

describe('source history policy', () => {
  const day = 86400000;

  test('expires exactly at configured retention threshold', () => {
    expect(DEFAULT_SOURCE_HISTORY_DAYS).toBe(90);
    expect(historyExpiry({ settledAtMs: 1000 }, 1000 + 90 * day - 1).state).toBe('retained');
    expect(historyExpiry({ settledAtMs: 1000 }, 1000 + 90 * day)).toEqual({
      state: 'due', expiresAtMs: 1000 + 90 * day
    });
    expect(historyExpiry({ settledAtMs: 1000 }, 1000 + 2 * day, 2).state).toBe('due');
  });

  test('uses verified adoption time only when settlement is absent', () => {
    expect(historyExpiry({ settledAtMs: null, adoptedAtMs: 10 }, 10).state).toBe('retained');
    expect(historyExpiry({}, 10).state).toBe('unknown');
    expect(historyExpiry({ settledAtMs: 10, adoptedAtMs: 11 }, 10 + 90 * day).state).toBe('due');
    expect(historyExpiry({ settledAtMs: 11, adoptedAtMs: 10 }, 20).state).toBe('unknown');
  });

  test('fails closed for malformed, future, and overflowing dates or durations', () => {
    for (const args of [
      [null, 10], [{ settledAtMs: -1 }, 10], [{ settledAtMs: 11 }, 10], [{ settledAtMs: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER],
      [{ settledAtMs: 1, adoptedAtMs: 11 }, 10],
      [{ settledAtMs: 1 }, 10, 0], [{ settledAtMs: 1 }, 10, 3651], [{ settledAtMs: 1 }, 10, 1.5]
    ]) expect(historyExpiry(...args)).toEqual({ state: 'unknown', expiresAtMs: null });
  });

  test('allocates and claims an exact non-replayable namespaced ID', () => {
    const first = nextSourceHistoryId({ prefix: '0123456789abcdef', highWater: '0000000000000000' });
    expect(first.id).toBe('0123456789abcdef0000000000000001');
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.cursor)).toBe(true);
    expect(claimSourceHistoryId({ prefix: '0123456789abcdef', highWater: '0000000000000000' }, first.id)).toEqual(first.cursor);
    expect(() => claimSourceHistoryId(first.cursor, first.id)).toThrow('Invalid source history ID claim.');
    expect(() => claimSourceHistoryId(first.cursor, 'ffffffffffffffff0000000000000002')).toThrow('Invalid source history ID claim.');
  });

  test('rejects malformed cursors and namespace exhaustion', () => {
    for (const cursor of [
      { prefix: '0123456789ABCDEF', highWater: '0000000000000000' },
      { prefix: '0123456789abcdef', highWater: 'ffffffffffffffff' },
      { prefix: '0123456789abcdef', highWater: '0000000000000000', extra: true }
    ]) expect(() => nextSourceHistoryId(cursor)).toThrow();
  });

  test('generations exceed archived scope and require matching explicit predecessor', () => {
    expect(nextSourceHistoryGeneration({ liveMaximum: 2, archivedFloor: 8 })).toBe(9);
    expect(nextSourceHistoryGeneration({ liveMaximum: 8, archivedFloor: 3, predecessorGeneration: 8 })).toBe(9);
    expect(() => nextSourceHistoryGeneration({ liveMaximum: 2, archivedFloor: 8, predecessorGeneration: 7 })).toThrow();
    expect(() => nextSourceHistoryGeneration({ liveMaximum: Number.MAX_SAFE_INTEGER, archivedFloor: 0 })).toThrow();
    expect(() => nextSourceHistoryGeneration({ liveMaximum: -1, archivedFloor: 0 })).toThrow();
  });

  test('ordinary acceptance is exact own-data shape and rejects receipt or policy evidence', () => {
    const ordinary = { candidateTree: 'tree', comparisonBase: 'base', fingerprint: 'fingerprint', runId: 'run' };
    expect(isOrdinarySourceHistoryAcceptance(ordinary)).toBe(true);
    for (const value of [
      { ...ordinary, receiptId: 'receipt' },
      { ...ordinary, policy: 'admin' },
      { ...ordinary, extra: 'value' },
      { candidateTree: '', comparisonBase: 'base', fingerprint: 'fingerprint', runId: 'run' },
      Object.assign(Object.create(null), ordinary),
      Object.defineProperty({ ...ordinary }, 'receiptId', { enumerable: false, value: 'receipt' })
    ]) expect(isOrdinarySourceHistoryAcceptance(value)).toBe(false);
    const accessor = { ...ordinary };
    Object.defineProperty(accessor, 'runId', { enumerable: true, get: () => 'run' });
    expect(isOrdinarySourceHistoryAcceptance(accessor)).toBe(false);
    expect(isOrdinarySourceHistoryAcceptance(new Proxy(ordinary, { ownKeys() { throw new Error('trap'); } }))).toBe(false);
  });
});
