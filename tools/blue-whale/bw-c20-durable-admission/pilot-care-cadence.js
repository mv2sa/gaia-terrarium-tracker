'use strict';

// Private care baseline cadence. Every capability, lifecycle map and custody decision is supplied
// by the owning care authority closure; this factory exposes no state or caller-held lock token.

function createCareCadenceOps(deps) {
  const {
    fs, path, privateDirectory, readPrivateJson, currentProcessIdentity, refusal, custodyRefusal,
    assertAuthorityInstance, assertCurrentComponentSession, getBinding, assertSourcePair,
    lifecycleWeakMap, setCadencePin, readMetaPending, assertHistoryMatchesCurrent,
    withBaselineMutationCadence, withInstallationMutationCadence, assertCohortTicket
  } = deps || {};
  for (const [name, value] of Object.entries({
    fs, path, privateDirectory, readPrivateJson, currentProcessIdentity, refusal, custodyRefusal,
    assertAuthorityInstance, getBinding, assertSourcePair,
    setCadencePin, readMetaPending, assertHistoryMatchesCurrent, withBaselineMutationCadence,
    withInstallationMutationCadence, assertCohortTicket
  })) {
    if (name === 'fs' || name === 'path') continue;
    if (typeof value !== 'function') throw new TypeError(`Care cadence requires private ${name}`);
  }
  if (!fs || typeof fs.lstatSync !== 'function' || !path || typeof path.resolve !== 'function' ||
      !lifecycleWeakMap || typeof lifecycleWeakMap.get !== 'function' || typeof lifecycleWeakMap.set !== 'function') {
    throw new TypeError('Care cadence requires the private filesystem, path and lifecycle registry');
  }

  function pinLock(lockDir) {
    const canonicalPath = path.resolve(lockDir);
    if (canonicalPath !== lockDir) throw refusal('CADENCE_PATH_NOT_CANONICAL', lockDir);
    let dirStat;
    try {
      privateDirectory(canonicalPath);
      dirStat = fs.lstatSync(canonicalPath, { bigint: true });
    } catch (_) { throw refusal('CADENCE_LOCK_MISSING_OR_UNSAFE', canonicalPath); }
    let owner;
    try { owner = readPrivateJson(path.join(canonicalPath, 'owner.json')); }
    catch (_) { throw refusal('CADENCE_OWNER_UNREADABLE', canonicalPath); }
    const processIdentity = currentProcessIdentity();
    if (!owner || typeof owner.token !== 'string' || !owner.token || owner.pid !== process.pid ||
        owner.start_ticks !== processIdentity.startTicks || (owner.boot_id && owner.boot_id !== processIdentity.bootId)) {
      throw refusal('CADENCE_OWNER_INVALID', canonicalPath);
    }
    return Object.freeze({
      path: canonicalPath, dev: String(dirStat.dev), ino: String(dirStat.ino),
      token: owner.token, pid: owner.pid, start_ticks: owner.start_ticks, boot_id: owner.boot_id || null
    });
  }

  function assertCadencePin(binding) {
    const state = lifecycleWeakMap.get(binding.cadenceOwner || binding) || {};
    const pin = state.cadencePin;
    if (!pin) throw refusal('CADENCE_NOT_HELD');
    let dirStat;
    const canonicalPath = path.resolve(binding.baselineLockPath);
    if (canonicalPath !== binding.baselineLockPath || pin.path !== canonicalPath) throw refusal('CADENCE_PATH_NOT_CANONICAL');
    try {
      privateDirectory(canonicalPath);
      dirStat = fs.lstatSync(canonicalPath, { bigint: true });
    } catch (_) { throw refusal('CADENCE_LOCK_REPLACED'); }
    if (String(dirStat.dev) !== pin.dev || String(dirStat.ino) !== pin.ino) throw refusal('CADENCE_LOCK_REPLACED');
    let owner;
    try { owner = readPrivateJson(path.join(canonicalPath, 'owner.json')); }
    catch (_) { throw refusal('CADENCE_TOKEN_MISSING'); }
    const processIdentity = currentProcessIdentity();
    if (!owner || owner.token !== pin.token || owner.pid !== pin.pid || owner.start_ticks !== pin.start_ticks ||
        (owner.boot_id || null) !== pin.boot_id || processIdentity.startTicks !== pin.start_ticks ||
        (pin.boot_id && processIdentity.bootId !== pin.boot_id)) {
      throw refusal('CADENCE_TOKEN_CHANGED');
    }
    return true;
  }

  function assertGenesisOwnerCurrent(binding) {
    if (binding.session) {
      assertCurrentComponentSession({ authority: binding.authority, session: binding.session, source: binding.source });
      return true;
    }
    const inst = assertAuthorityInstance(binding.authority);
    if (binding.authority.readHead() !== null || inst.db.prepare('SELECT 1 FROM authority_fences LIMIT 1').get()) {
      throw Object.assign(new Error('Genesis care custody was superseded by a sealed head or session'), {
        code: 'STALE_SESSION_FENCE'
      });
    }
    return true;
  }

  function withCareCadence(cohort, fn, beforeAcquire = null, ticket = null, ticketKind = 'writer') {
    const binding = getBinding(cohort);
    const assertV11Ticket = () => {
      if (binding.weightPreferenceEnabled) {
        require('./pilot-care-authority-bindings').assertV11BaselineTicket(
          binding, ticket, ticketKind, refusal, assertCohortTicket
        );
      }
    };
    assertV11Ticket();
    const beforeBaselineAcquire = () => {
      assertV11Ticket();
      if (beforeAcquire) beforeAcquire();
    };
    const acquireBaseline = installationCadence => withBaselineMutationCadence(binding.baselineLockPath, async () => {
      assertV11Ticket();
      assertSourcePair(cohort, binding.source, binding.authority, 'baseline');
      const pin = pinLock(binding.baselineLockPath);
      setCadencePin(binding, pin);
      try {
        assertGenesisOwnerCurrent(binding);
        assertV11Ticket();
        return await fn(pin, installationCadence);
      } finally {
        setCadencePin(binding, null);
      }
    }, beforeBaselineAcquire, binding);
    return binding.careContinuityEnabled
      ? withInstallationMutationCadence(binding, ticket, ticketKind, acquireBaseline, beforeBaselineAcquire)
      : acquireBaseline(null);
  }

  function assertPendingBeforeBaseline(cohort) {
    const binding = getBinding(cohort);
    const pending = readMetaPending(binding.inst);
    if (pending) throw custodyRefusal('PENDING_UNCERTAIN_APPEND', pending.operationId);
    assertGenesisOwnerCurrent(binding);
    return true;
  }

  function withReadCadence(cohort, assertTicket, operation, beforeAcquire = null, ticket = null) {
    if (typeof assertTicket !== 'function' || typeof operation !== 'function') {
      throw new TypeError('Care read cadence requires private ticket and operation closures');
    }
    const binding = getBinding(cohort);
    assertTicket();
    assertPendingBeforeBaseline(cohort);
    return withCareCadence(cohort, async (pin, installationCadence) => {
      assertTicket();
      assertHistoryMatchesCurrent(binding);
      if (binding.session) assertCurrentComponentSession({ authority: binding.authority, session: binding.session, source: binding.source });
      const assertCurrent = () => {
        assertTicket();
        assertCadencePin(binding);
        assertPendingBeforeBaseline(cohort);
        assertHistoryMatchesCurrent(binding);
        if (binding.session) assertCurrentComponentSession({ authority: binding.authority, session: binding.session, source: binding.source });
      };
      return operation(Object.freeze({ assertCurrent, baselinePin: pin, baselinePath: binding.baselineLockPath,
        continuity: installationCadence }));
    }, beforeAcquire, ticket, 'read');
  }

  return Object.freeze({ pinLock, assertCadencePin, assertGenesisOwnerCurrent, withCareCadence,
    assertPendingBeforeBaseline, withReadCadence });
}

module.exports = { createCareCadenceOps };
