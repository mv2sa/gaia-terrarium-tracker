import {
  attemptIsUnresolved,
  destinationAttemptMatchesBinding,
  destinationAttemptRequestBinding
} from './destinations-view.js';

const MAX_KNOWN_ATTEMPTS = 129;

export function rememberDestinationAttempt(knownAttempts, attempt, binding = null, protectedIds = []) {
  const known = knownAttempts.get(attempt.attempt_id);
  if (known && !destinationAttemptMatchesBinding(attempt, known.binding)) {
    throw new Error('The server returned changed immutable bindings for a known attempt. Keep the last trusted details.');
  }
  if (binding && !destinationAttemptMatchesBinding(attempt, binding)) {
    throw new Error('The server returned a delivery for different source or destination bindings. Keep the current attempt for reconciliation.');
  }
  const originalBinding = known?.binding || binding || destinationAttemptRequestBinding(attempt);
  const next = new Map(knownAttempts);
  next.delete(attempt.attempt_id);
  next.set(attempt.attempt_id, { binding: originalBinding, attempt });
  const protectedAttemptIds = new Set([...protectedIds, attempt.attempt_id]);
  while (next.size > MAX_KNOWN_ATTEMPTS) {
    const oldest = [...next.keys()].find(id => !protectedAttemptIds.has(id));
    if (!oldest) break;
    next.delete(oldest);
  }
  return next;
}

export function mergeDestinationCatalogAttempts({ incoming, knownAttempts, currentAttempt, remoteAttempts, requestBinding }) {
  let nextCurrentAttempt = currentAttempt;
  let nextKnownAttempts = new Map(knownAttempts);
  const nextRemoteAttempts = new Map();

  if (currentAttempt) {
    const currentKnown = knownAttempts.get(currentAttempt.attempt_id);
    nextKnownAttempts = rememberDestinationAttempt(nextKnownAttempts, currentAttempt, currentKnown?.binding,
      [currentAttempt.attempt_id]);
  }

  const previousRemote = new Map(remoteAttempts.map(attempt => [attempt.attempt_id, attempt]));
  for (const attempt of incoming) {
    const known = knownAttempts.get(attempt.attempt_id);
    const isCurrent = nextCurrentAttempt?.attempt_id === attempt.attempt_id;
    const previous = known?.attempt || (isCurrent ? nextCurrentAttempt : previousRemote.get(attempt.attempt_id));
    const previousBinding = known?.binding || (previous ? destinationAttemptRequestBinding(previous) : null);
    const localRequestMatches = Boolean(requestBinding && requestBinding.idempotency_key === attempt.idempotency_key);
    const expectedBindings = [previousBinding, localRequestMatches ? requestBinding : null].filter(Boolean);
    if (expectedBindings.some(binding => !destinationAttemptMatchesBinding(attempt, binding))) {
      throw new Error('A refreshed delivery changed its original source, destination, configuration, risk acknowledgement, or request key. The last trusted details remain; no changed request was accepted.');
    }

    const binding = previousBinding || (localRequestMatches ? requestBinding : destinationAttemptRequestBinding(attempt));
    nextKnownAttempts = rememberDestinationAttempt(nextKnownAttempts, attempt, binding,
      [nextCurrentAttempt?.attempt_id].filter(Boolean));
    const adoptsLocalRequest = localRequestMatches && (!nextCurrentAttempt || !attemptIsUnresolved(nextCurrentAttempt));
    if (isCurrent || adoptsLocalRequest) nextCurrentAttempt = attempt;
    else if (attemptIsUnresolved(attempt)) nextRemoteAttempts.set(attempt.attempt_id, attempt);
  }

  return {
    currentAttempt: nextCurrentAttempt,
    remoteAttempts: [...nextRemoteAttempts.values()],
    knownAttempts: nextKnownAttempts
  };
}

export function trustedDestinationAttemptBinding({ attemptId, candidate = null, knownAttempts, currentAttempt, remoteAttempts }) {
  const known = knownAttempts.get(attemptId);
  const stored = known?.attempt || (currentAttempt?.attempt_id === attemptId ? currentAttempt
    : remoteAttempts.find(attempt => attempt.attempt_id === attemptId));
  if (!stored) return null;
  const binding = known?.binding || destinationAttemptRequestBinding(stored);
  if (!destinationAttemptMatchesBinding(stored, binding)
      || (candidate && !destinationAttemptMatchesBinding(candidate, binding))) return null;
  return { attempt: stored, binding };
}

export function destinationAttemptCancellationAllowed({ attempt, knownAttempts, currentAttempt, remoteAttempts,
  requestBinding, allowed, busy, cancelBusy }) {
  const trusted = attempt ? trustedDestinationAttemptBinding({ attemptId: attempt.attempt_id, candidate: attempt,
    knownAttempts, currentAttempt, remoteAttempts }) : null;
  return Boolean(attempt?.cancel_available && trusted?.attempt.cancel_available && allowed && !busy && !cancelBusy
    && (!requestBinding || destinationAttemptMatchesBinding(trusted.attempt, requestBinding))
    && (!currentAttempt || currentAttempt.attempt_id === attempt.attempt_id || !attemptIsUnresolved(currentAttempt)));
}

export function updateDestinationAttempt({ attempt, attemptId, binding, promoteToCurrent = false,
  currentAttempt, remoteAttempts, knownAttempts, requestBinding }) {
  if (attempt.attempt_id !== attemptId) throw new Error('The server returned a different delivery attempt.');
  const known = knownAttempts.get(attemptId);
  const previous = known?.attempt || (currentAttempt?.attempt_id === attemptId ? currentAttempt
    : remoteAttempts.find(item => item.attempt_id === attemptId));
  if (!previous) throw new Error('No previously validated attempt exists for this status update. Refresh the Owner destination catalog.');
  const originalBinding = known?.binding || destinationAttemptRequestBinding(previous);
  const localBindingApplies = requestBinding && requestBinding.idempotency_key === originalBinding.idempotency_key;
  if ((binding && !destinationAttemptMatchesBinding(previous, binding))
      || (localBindingApplies && !destinationAttemptMatchesBinding(previous, requestBinding))
      || !destinationAttemptMatchesBinding(attempt, originalBinding)) {
    throw new Error('The server returned different source or destination bindings (immutable source, destination, configuration, risk acknowledgement, or request key). Keep the last trusted attempt.');
  }
  const promote = promoteToCurrent || currentAttempt?.attempt_id === attemptId;
  const nextRemoteAttempts = remoteAttempts.filter(item => item.attempt_id !== attemptId);
  if (!promote) nextRemoteAttempts.push(attempt);
  return {
    attempt,
    binding: originalBinding,
    currentAttempt: promote ? attempt : currentAttempt,
    remoteAttempts: nextRemoteAttempts,
    knownAttempts: rememberDestinationAttempt(knownAttempts, attempt, originalBinding,
      [currentAttempt?.attempt_id, ...nextRemoteAttempts.map(item => item.attempt_id)].filter(Boolean)),
    promote
  };
}
