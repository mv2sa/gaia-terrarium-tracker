'use strict';

const {
  createReviewContextStore,
  estimateContextBytes,
  estimateStringBytes,
  IDLE_TIMEOUT_MS,
  HARD_LIFETIME_MS
} = require('../lib/keeper-ai/review-context-store');
const { ERROR_CODES } = require('../lib/keeper-ai/constants');

describe('Keeper AI review context store', () => {
  let currentTime;
  const mockClock = () => currentTime;

  beforeEach(() => {
    currentTime = 1000000;
  });

  function createTestContext(store, overrides = {}) {
    const evidenceMap = new Map();
    evidenceMap.set('ev_targets_1', { id: 'ev_targets_1', label: 'Day temp', value: '26C', section: 'Targets' });

    return store.createContext({
      terrariumId: 'primary',
      savedAt: '2026-10-15T10:00:00Z',
      snapshotId: 'snap12345678',
      accountId: 'user-1',
      restoreEpoch: 1,
      keyRevision: 'rev-1',
      model: 'gemini-2.5-flash',
      preparedQuestion: 'Is the temperature appropriate?',
      manifest: { scope_name: 'Primary' },
      evidenceMap,
      projectionText: '=== SNAPSHOT ===',
      ...overrides
    });
  }

  test('creates, retrieves, and deletes context', () => {
    const store = createReviewContextStore({ clock: mockClock });
    const { reviewId, expiresAt, context } = createTestContext(store);

    expect(reviewId).toBeDefined();
    expect(expiresAt).toBe(new Date(currentTime + HARD_LIFETIME_MS).toISOString());
    expect(context.review_id).toBe(reviewId);
    expect(context.account_id).toBe('user-1');

    const retrieved = store.getContext(reviewId);
    expect(retrieved).toBe(context);

    const deleted = store.deleteContext(reviewId);
    expect(deleted).toBe(true);
    expect(store.getContext(reviewId)).toBeNull();
  });

  test('expires context on 30 minute idle timeout', () => {
    const store = createReviewContextStore({ clock: mockClock });
    const { reviewId } = createTestContext(store);

    // Advance by 29 minutes -> still valid
    currentTime += 29 * 60 * 1000;
    expect(store.getContext(reviewId)).not.toBeNull();

    // Context last_active_at was refreshed. Advance another 31 minutes -> idle expired
    currentTime += 31 * 60 * 1000;
    expect(store.getContext(reviewId)).toBeNull();
  });

  test('expires context on 2 hour hard TTL even if kept active', () => {
    const store = createReviewContextStore({ clock: mockClock });
    const { reviewId } = createTestContext(store);

    // Keep active every 20 minutes for 2 hours
    for (let i = 0; i < 5; i++) {
      currentTime += 20 * 60 * 1000;
      expect(store.getContext(reviewId)).not.toBeNull();
    }

    // Now advance past the 120 minutes hard TTL from creation
    currentTime += 25 * 60 * 1000;
    expect(store.getContext(reviewId)).toBeNull();
  });

  test('enforces max active contexts capacity', () => {
    const store = createReviewContextStore({ clock: mockClock, maxContexts: 2 });
    createTestContext(store, { accountId: 'u1' });
    createTestContext(store, { accountId: 'u2' });

    expect(store.size()).toBe(2);

    let thrown;
    try {
      createTestContext(store, { accountId: 'u3' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown.code).toBe(ERROR_CODES.CAPACITY_EXCEEDED);
    expect(thrown.status).toBe(503);
  });

  test('enforces max bytes capacity', () => {
    const store = createReviewContextStore({ clock: mockClock, maxBytes: 5000 });
    createTestContext(store, { projectionText: 'x'.repeat(800) });

    let thrown;
    try {
      createTestContext(store, { projectionText: 'y'.repeat(1500) });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown.code).toBe(ERROR_CODES.CAPACITY_EXCEEDED);
  });

  test('revokeAll removes all contexts immediately', () => {
    const store = createReviewContextStore({ clock: mockClock });
    const { reviewId: r1 } = createTestContext(store);
    const { reviewId: r2 } = createTestContext(store);

    expect(store.size()).toBe(2);
    store.revokeAll();
    expect(store.size()).toBe(0);
    expect(store.getContext(r1)).toBeNull();
    expect(store.getContext(r2)).toBeNull();
  });

  test('updateContextBytes recalculates size correctly', () => {
    const store = createReviewContextStore({ clock: mockClock });
    const { context } = createTestContext(store);

    const initialBytes = context.bytes;
    context.history.push({ role: 'user', text: 'a very long question '.repeat(20) });
    store.updateContextBytes(context);
    expect(context.bytes).toBeGreaterThan(initialBytes);
  });

  test('exercises default clock, non-refresh getContext, and estimateContextBytes branches', () => {
    // Default constructor
    const defaultStore = createReviewContextStore();
    expect(defaultStore).toBeDefined();
    defaultStore.sweepExpired();

    // estimateContextBytes with non-map evidence and non-array history
    const b1 = estimateContextBytes({ projection_text: 'a', prepared_question: 'b', evidence_map: null, history: null });
    expect(b1).toBeGreaterThan(1024);

    // getContext with refresh: false
    const store = createReviewContextStore({ clock: mockClock });
    const { reviewId, context } = createTestContext(store);
    const activeBefore = context.last_active_at;
    currentTime += 1000;
    const retrieved = store.getContext(reviewId, { refresh: false });
    expect(retrieved.last_active_at).toBe(activeBefore);

    // totalBytes with ctx.bytes = 0
    context.bytes = 0;
    expect(store.totalBytes()).toBeGreaterThan(0);

    // estimateStringBytes non-string
    expect(estimateStringBytes(12345)).toBe(0);

    // createContext defaults for workspaceKey and restoreEpoch
    const resDefault = store.createContext({
      terrariumId: 't1',
      savedAt: '2026-10-15',
      snapshotId: 's1',
      accountId: 'u1',
      keyRevision: 'r1',
      model: 'm1',
      preparedQuestion: 'q',
      manifest: {},
      evidenceMap: new Map(),
      projectionText: 'p'
    });
    expect(resDefault.context.workspace_key).toBeNull();
    expect(resDefault.context.restore_epoch).toBe(0);
  });

  test('unreferenced timer removes context automatically without subsequent getContext calls', () => {
    jest.useFakeTimers();
    try {
      const store = createReviewContextStore({ clock: () => Date.now() });
      const { reviewId } = createTestContext(store);

      expect(store.size()).toBe(1);

      // Fast-forward fake timers by 31 minutes without calling getContext
      jest.advanceTimersByTime(31 * 60 * 1000);

      // Context is automatically removed from memory by the timer!
      expect(store.size()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
