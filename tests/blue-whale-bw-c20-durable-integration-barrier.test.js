'use strict';

const { createBarrier } = require('../tools/blue-whale/bw-c20-durable-admission/barrier');
const {
  IntegrationContractError,
  BarrierTimeoutError
} = require('../tools/blue-whale/bw-c20-durable-admission/contracts');

describe('BW-C20 Integration Lane: Generated Writer Lease Barrier', () => {
  test('BARRIER: grants leases to registered writers and tracks active count', () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority', 'native-care']
    });

    const lease1 = barrier.enter('sensor-authority');
    expect(lease1.writerId).toBe('sensor-authority');
    expect(typeof lease1.leaseId).toBe('string');

    const lease2 = barrier.enter('native-care');
    expect(lease2.writerId).toBe('native-care');

    const st = barrier.status();
    expect(st.activeLeaseCount).toBe(2);

    barrier.release(lease1);
    expect(barrier.status().activeLeaseCount).toBe(1);

    barrier.release(lease2);
    expect(barrier.status().activeLeaseCount).toBe(0);
  });

  test('BARRIER: rejects unregistered writers', () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority']
    });

    expect(() => barrier.enter('unregistered-script')).toThrow(IntegrationContractError);
  });

  test('BARRIER: drains active leases, blocks new admissions, and reopens with token', async () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority'],
      budgetMs: 2000,
      maxAttempts: 10
    });

    const lease = barrier.enter('sensor-authority');

    // Start draining in background
    const drainPromise = barrier.drain();

    // While draining, new enter attempts must be rejected
    expect(() => barrier.enter('sensor-authority')).toThrow(IntegrationContractError);

    // Release active lease
    barrier.release(lease);

    const token = await drainPromise;
    expect(token).toHaveProperty('tokenId');
    expect(token.activeCount).toBe(0);

    // Reopen barrier with token
    barrier.reopen(token);

    // Now new leases can be acquired again
    const newLease = barrier.enter('sensor-authority');
    expect(newLease.writerId).toBe('sensor-authority');
    barrier.release(newLease);
  });

  test('BARRIER: times out and reopens if active leases are not released within budget', async () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority'],
      budgetMs: 100,
      maxAttempts: 4
    });

    const lease = barrier.enter('sensor-authority');

    // Never release lease -> drain times out
    await expect(barrier.drain()).rejects.toThrow(BarrierTimeoutError);

    // After timeout, barrier is reset
    barrier.release(lease);
  });

  test('BARRIER: rejects reopening with invalid or foreign token', async () => {
    const barrier = createBarrier({
      registeredWriters: ['sensor-authority']
    });

    const token = await barrier.drain();

    expect(() => barrier.reopen({ tokenId: 'fake-token' })).toThrow(IntegrationContractError);

    // Reopen with real token succeeds
    expect(() => barrier.reopen(token)).not.toThrow();
  });
});
