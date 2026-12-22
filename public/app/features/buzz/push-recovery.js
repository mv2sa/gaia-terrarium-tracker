import { pushAccessDenied, readPushStatus } from './push-status.js';

export function bindingAbsent(data, target) {
  return (data.subscriptionCount === 0 && data.endpointHashes.length === 0) ||
    (target && data.endpointHashes.length === data.subscriptionCount && !data.endpointHashes.includes(target));
}

// The server has one pending change per account. Warnings outlive that change:
// several browser bindings can still need attention after successive failures.
export function createPushRecovery(requestPush) {
  const rollbacks = new Map();
  const removals = new Map();
  const adoptions = new Map();
  const outstanding = new Map();

  function warnUnverified({ id, hash }, removed) {
    if (!rollbacks.has(id)) rollbacks.set(id, new Map());
    rollbacks.get(id).set(hash, removed);
  }

  // A server-only revocation can proceed without a browser lock. Reserve its
  // place before dispatch so a late failure cannot replace a newer ticket.
  function beginChange(id, hash, notices = removals) {
    const previous = outstanding.get(id);
    const change = { inFlight: true };
    outstanding.set(id, change);
    return {
      refused(failure) {
        change.inFlight = false;
        if (outstanding.get(id) !== change) return;
        // Failed preparation did not supersede the earlier request, whose
        // interrupted reply can arrive on either side of this refusal.
        if (!pushAccessDenied(failure) && !failure?.ticket && (previous?.inFlight || previous?.ticket)) outstanding.set(id, previous);
        else outstanding.delete(id);
      },
      received(ticket) {
        change.inFlight = false;
        change.ticket = ticket;
        if (notices) {
          if (!notices.has(id)) notices.set(id, new Set());
          notices.get(id).add(hash);
        }
        if (!ticket && outstanding.get(id) === change) outstanding.delete(id);
      }
    };
  }

  // Called only after checking access inside the lock (or during the original
  // revocation). A fresh admission can recover an interrupted settlement;
  // ordinary polls under the same decision remain plain status reads.
  async function read(id, generation, decision) {
    const change = outstanding.get(id);
    const ticket = change?.ticket;
    const settle = ticket && generation !== undefined && (change.generation !== generation || change.decision !== decision);
    if (settle) {
      change.generation = generation;
      change.decision = decision;
    }
    const observed = await readPushStatus(settle ? () => requestPush('', { settle: ticket }) : requestPush);
    // An ordinary poll can also establish denial. Retire only the ticket
    // present when this read began, preserving the warning and newer work.
    if (observed.denied && ticket && change.ticket === ticket) {
      change.ticket = undefined;
      if (outstanding.get(id) === change) outstanding.delete(id);
    }
    return settle && observed.mode !== 'current' ? { ...observed, data: null } : observed;
  }

  function verified(id, data, enrolledHash) {
    if (outstanding.get(id)?.ticket) outstanding.delete(id);
    for (const notices of [rollbacks, removals, adoptions]) {
      const targets = notices.get(id);
      if (!targets) continue;
      for (const target of targets.keys()) {
        if (bindingAbsent(data, target) || (target && target === enrolledHash)) targets.delete(target);
      }
      if (!targets.size) notices.delete(id);
    }
  }

  function confirmedAdoption(id, hash) {
    const targets = adoptions.get(id);
    if (targets?.delete(hash) && !targets.size) adoptions.delete(id);
  }

  function rollbackNotice(id, localSubscribed) {
    const attempts = rollbacks.get(id);
    if (!attempts) return '';
    if ([...attempts.values()].includes(false)) {
      return 'This browser could not confirm removal. Alerts may still arrive. Check Web Push or use Remove all my browsers to stop alerts for this account.';
    }
    if (localSubscribed) return 'A saved entry may remain from an earlier enrollment.';
    return 'This browser stopped the unverified subscription. Turn on Web Push again to retry. A saved entry may remain.';
  }

  function removalNotice(id) {
    const targets = removals.get(id);
    if (!targets) return '';
    return targets.has(null)
      ? 'Gaia could not confirm removal of every browser. Some may still receive alerts.'
      : 'Gaia could not confirm removal of a browser. It may still receive alerts.';
  }

  function notice(id, localSubscribed) {
    const adopted = adoptions.has(id) && 'Gaia could not confirm enrollment. Alerts may still arrive.';
    return [rollbackNotice(id, localSubscribed), adopted, removalNotice(id)].filter(Boolean).join(' ');
  }

  // Retiring the reservation also fences late replies: received() can still
  // warn the original account but never reinstalls a removed reservation.
  return { warnUnverified, beginRemoval: beginChange, read, verified, confirmedAdoption, notice,
    deny: id => outstanding.delete(id),
    beginEnrollment: (id, hash, reused) => beginChange(id, hash, reused ? adoptions : null) };
}
