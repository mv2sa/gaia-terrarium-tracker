'use strict';

const crypto = require('crypto');
const {
  IntegrationContractError,
  BarrierTimeoutError
} = require('./contracts');

function createBarrier({
  registeredWriters = [],
  budgetMs = 5000,
  maxAttempts = 10,
  clock = Date.now
} = {}) {
  const allowedSet = new Set(Array.isArray(registeredWriters) ? registeredWriters : [...registeredWriters]);
  const activeLeases = new Map();
  let isDraining = false;
  let currentToken = null;
  let drainWaiters = [];

  function enter(writerId) {
    if (typeof writerId !== 'string' || !writerId.trim()) {
      throw new IntegrationContractError('INVALID_WRITER_ID', 'Writer ID must be a non-empty string');
    }
    if (allowedSet.size > 0 && !allowedSet.has(writerId)) {
      throw new IntegrationContractError(
        'UNREGISTERED_WRITER',
        `Writer "${writerId}" is not in registered writers allowlist`,
        { writerId, allowed: [...allowedSet] }
      );
    }
    if (isDraining) {
      throw new IntegrationContractError(
        'BARRIER_DRAINING',
        `Cannot enter barrier: barrier is draining for seal; new leases rejected`,
        { writerId }
      );
    }

    const leaseId = `lease-${crypto.randomUUID()}`;
    const lease = {
      leaseId,
      writerId,
      acquiredAt: clock()
    };
    activeLeases.set(leaseId, lease);
    return lease;
  }

  function validateLease(arg1, arg2) {
    let lease;
    let expectedWriterId = null;

    if (typeof arg1 === 'string') {
      expectedWriterId = arg1;
      lease = arg2;
    } else {
      lease = arg1;
      expectedWriterId = typeof arg2 === 'string' ? arg2 : null;
    }

    if (!lease || typeof lease !== 'object' || !lease.leaseId) {
      throw new IntegrationContractError('INVALID_LEASE', 'Lease must be a non-null object with leaseId');
    }
    const active = activeLeases.get(lease.leaseId);
    if (!active) {
      throw new IntegrationContractError(
        'EXPIRED_OR_UNKNOWN_LEASE',
        `Lease "${lease.leaseId}" is not an active lease in this barrier`,
        { leaseId: lease.leaseId }
      );
    }
    if (expectedWriterId && active.writerId !== expectedWriterId) {
      throw new IntegrationContractError(
        'LEASE_WRITER_MISMATCH',
        `Lease writer mismatch: expected "${expectedWriterId}", got "${active.writerId}"`,
        { expectedWriterId, actualWriterId: active.writerId }
      );
    }
    return true;
  }

  function release(lease) {
    if (!lease || typeof lease !== 'object' || !lease.leaseId) {
      return;
    }
    activeLeases.delete(lease.leaseId);
    if (activeLeases.size === 0 && drainWaiters.length > 0) {
      const waiters = [...drainWaiters];
      drainWaiters = [];
      for (const waiter of waiters) {
        waiter();
      }
    }
  }

  async function drain() {
    if (isDraining || currentToken !== null) {
      throw new IntegrationContractError(
        'OVERLAPPING_DRAIN_REJECTED',
        'Cannot start overlapping drain while barrier is already draining or held under active token'
      );
    }

    isDraining = true;

    if (activeLeases.size === 0) {
      const token = {
        tokenId: `token-${crypto.randomUUID()}`,
        drainedAt: clock(),
        activeCount: 0
      };
      currentToken = token;
      return token;
    }

    const intervalMs = Math.max(10, Math.floor(budgetMs / maxAttempts));
    let attempts = 0;

    return new Promise((resolve, reject) => {
      let timer = null;
      let settled = false;

      const waiterFn = () => {
        if (settled) return;
        if (activeLeases.size === 0) {
          settled = true;
          if (timer) clearTimeout(timer);
          const token = {
            tokenId: `token-${crypto.randomUUID()}`,
            drainedAt: clock(),
            activeCount: 0
          };
          currentToken = token;
          return resolve(token);
        }
      };

      const checkDrain = () => {
        if (settled) return;

        if (activeLeases.size === 0) {
          settled = true;
          if (timer) clearTimeout(timer);
          const token = {
            tokenId: `token-${crypto.randomUUID()}`,
            drainedAt: clock(),
            activeCount: 0
          };
          currentToken = token;
          return resolve(token);
        }

        attempts++;
        if (attempts >= maxAttempts) {
          settled = true;
          if (timer) clearTimeout(timer);
          isDraining = false;
          // Crucial: remove waiter from drainWaiters so subsequent releases do NOT fire or set currentToken!
          drainWaiters = drainWaiters.filter(w => w !== waiterFn);
          return reject(
            new BarrierTimeoutError(
              `Barrier drain timed out after ${attempts} attempts (${budgetMs} ms): ${activeLeases.size} leases remain active`,
              { activeLeases: [...activeLeases.values()], attempts, budgetMs }
            )
          );
        }

        timer = setTimeout(checkDrain, intervalMs);
      };

      drainWaiters.push(waiterFn);
      timer = setTimeout(checkDrain, intervalMs);
    });
  }

  function reopen(token) {
    if (!token || typeof token !== 'object' || !token.tokenId) {
      throw new IntegrationContractError('INVALID_BARRIER_TOKEN', 'BarrierToken required to reopen barrier');
    }
    if (!currentToken || currentToken.tokenId !== token.tokenId) {
      throw new IntegrationContractError(
        'BARRIER_TOKEN_MISMATCH',
        `Cannot reopen barrier with invalid or stale token: ${token.tokenId}`,
        { providedTokenId: token.tokenId, currentTokenId: currentToken ? currentToken.tokenId : null }
      );
    }

    isDraining = false;
    currentToken = null;
  }

  function status() {
    return {
      isDraining,
      hasToken: currentToken !== null,
      activeLeaseCount: activeLeases.size,
      activeLeases: [...activeLeases.values()]
    };
  }

  return {
    enter,
    validateLease,
    release,
    drain,
    reopen,
    status
  };
}

module.exports = {
  createBarrier
};
