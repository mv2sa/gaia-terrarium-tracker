'use strict';

const { now, sample, ID } = require('../ae02/state');
const { validateHostView } = require('./host-binding');
const CANDIDATE = ['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'];
const phases = ['submitting', 'queued', 'claimed', 'cancelled', 'finished'];
function validateGrant(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g) ||
      Object.keys(g).sort().join(',') !== 'candidate,expiresAt,id,queueItem,runtimeMs' ||
      typeof g.id !== 'string' || !ID.test(g.id) || typeof g.queueItem !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(g.queueItem) ||
      !g.candidate || typeof g.candidate !== 'object' || Array.isArray(g.candidate) ||
      Object.keys(g.candidate).sort().join(',') !== [...CANDIDATE].sort().join(',') ||
      !CANDIDATE.every(k => typeof g.candidate[k] === 'string' && /^[a-f0-9]{40,64}$/.test(g.candidate[k])) ||
      !Number.isSafeInteger(g.expiresAt) || !Number.isSafeInteger(g.runtimeMs) ||
      g.runtimeMs < 60 * 60 * 1000 || g.runtimeMs > 24 * 60 * 60 * 1000) throw new Error('AE03_GRANT_INVALID');
}
function validate(s, time) {
  if (!s || Object.keys(s).sort().join(',') !==
      'boot,dequeue,grant,hostView,monotonic,phase,profileIdentity,result,start,stopAt,version,wall' ||
      s.version !== 1 || !phases.includes(s.phase) || !/^[a-f0-9]{64}$/.test(s.profileIdentity) ||
      ![null, 'pending', 'confirmed', 'unknown'].includes(s.dequeue) ||
      !(s.stopAt === null || Number.isSafeInteger(s.stopAt)) ||
      !Number.isSafeInteger(s.monotonic) || !Number.isSafeInteger(s.wall)) throw new Error('AE03_STATE_INVALID');
  validateGrant(s.grant);
  validateHostView(s.hostView);
  if (s.start !== null) {
    const start = s.start;
    if (!start || Object.keys(start).sort().join(',') !== 'deadlineMono,nonce,proof,readyAt,readyMono' ||
        typeof start.nonce !== 'string' || !ID.test(start.nonce) ||
        !Number.isSafeInteger(start.readyAt) || start.readyAt < 0 ||
        !Number.isSafeInteger(start.readyMono) || start.readyMono < 0 ||
        !Number.isSafeInteger(start.deadlineMono) || start.deadlineMono <= start.readyMono ||
        start.readyAt >= s.grant.expiresAt) throw new Error('AE03_STATE_INVALID');
    if (start.proof !== null && (!start.proof ||
        Object.keys(start.proof).sort().join(',') !== 'observedAt,observedMono' ||
        !Number.isSafeInteger(start.proof.observedAt) || start.proof.observedAt <= start.readyAt ||
        !Number.isSafeInteger(start.proof.observedMono) || start.proof.observedMono < start.readyMono)) {
      throw new Error('AE03_STATE_INVALID');
    }
  }
  if (s.boot !== time.boot || time.monotonic < s.monotonic ||
      Math.abs((time.wall - s.wall) - (time.monotonic - s.monotonic)) > 5000) throw new Error('AE03_CLOCK_CHANGED');
  if (s.result !== null) validateResult(s.result);
  if ((s.phase === 'finished') !== (s.result !== null) ||
      (s.phase === 'cancelled') !== (s.dequeue !== null) ||
      (s.phase === 'claimed' && !s.start?.proof)) throw new Error('AE03_STATE_INVALID');
}
function validateResult(r) {
  if (!r || Object.keys(r).sort().join(',') !== 'cleanup,nativeRunId,outcome' ||
      !['passed', 'failed', 'refused', 'aborted', 'unknown'].includes(r.outcome) ||
      !['confirmed', 'unknown', 'not-started'].includes(r.cleanup) ||
      !(r.nativeRunId === null || (typeof r.nativeRunId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(r.nativeRunId)))) {
    throw new Error('AE03_RESULT_INVALID');
  }
}
function view(s) {
  return { id: s.grant.id, phase: s.phase, expiresAt: s.grant.expiresAt,
    queueItem: s.grant.queueItem, candidateTree: s.grant.candidate.candidateTree,
    comparisonBase: s.grant.candidate.comparisonBase,
    start: s.start === null ? null : s.start.proof === null ? 'awaiting-live-base' : 'live-base-confirmed',
    observedAt: s.start?.proof?.observedAt ?? null,
    nativeReceiptMatched: s.result?.outcome === 'passed' && s.result.cleanup === 'confirmed',
    stopRequested: s.stopAt !== null, dequeue: s.dequeue, result: s.result,
    authority: false };
}
module.exports = { now, sample, ID, validateGrant, validateResult, validate, view };
