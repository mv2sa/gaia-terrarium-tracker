'use strict';

const crypto = require('node:crypto');
const { bootId } = require('../gate-receipt');
const { safeArgument } = require('../ae02/profile');

const LEGACY_ID = /^[a-f0-9]{32}$/;
const READABLE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,50}-[a-f0-9]{12}$/;
const ID = /^(?:[a-f0-9]{32}|[A-Za-z0-9][A-Za-z0-9_-]{0,50}-[a-f0-9]{12})$/;
const PR_NUMBER = /^[1-9]\d{0,6}$/;
const LABEL_PATTERN = /^[A-Za-z0-9._:/-]{1,120}$/;
const SHA40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const HEX40_64 = /^[a-f0-9]{40,64}$/;
const KINDS = Object.freeze(['validate', 'toolset-prepare', 'prepare-and-validate']);
const BASE_MODES = Object.freeze(['live-master', 'pinned-base']);
const PHASES = Object.freeze(['submitting', 'queued', 'preparing-toolset', 'running', 'completed', 'failed',
  'stale-base', 'cancelled', 'aborted', 'aborted-crashed', 'expired', 'refused', 'fenced-reboot', 'unknown']);
const TERMINAL = new Set(['completed', 'failed', 'stale-base', 'cancelled', 'aborted', 'aborted-crashed',
  'expired', 'refused', 'fenced-reboot', 'unknown']);
const ACTIVE_EXEC = new Set(['preparing-toolset', 'running']);
const CANDIDATE_PIN_KEYS = Object.freeze(['head', 'candidateTree', 'comparisonBase', 'sourceDigest',
  'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint']);
const SOURCE_PIN_KEYS = Object.freeze(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest']);
const DEFAULT_MAX_WAIT_MS = 6 * 60 * 60 * 1000, MIN_MAX_WAIT_MS = 15 * 60 * 1000, MAX_MAX_WAIT_MS = 12 * 60 * 60 * 1000;
const DEFAULT_RUNTIME_MS = 150 * 60 * 1000, MIN_RUNTIME_MS = 60 * 60 * 1000, MAX_RUNTIME_MS = 240 * 60 * 1000;
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000, LIMIT = 512, STATE_MAX_BYTES = 1024 * 1024;
const MAX_PATH_LEN = 512, PER_PENDING_HEADROOM_BYTES = 2048, BASE_RESERVE_HEADROOM_BYTES = 16 * 1024;
const BOOT = /^[a-zA-Z0-9-]{1,80}$/;
const REASON = /^[A-Za-z0-9_.:-]{1,80}$/;
const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...expected].sort().join(',');
const integer = value => Number.isSafeInteger(value) && value >= 0;
const optionalTime = value => value === null || integer(value);
const text = (value, regex) => typeof value === 'string' && regex.test(value);
const argument = value => { try { safeArgument(value); return true; } catch (_) { return false; } };
const nullable = (value, validator) => value === null || validator(value);

function fail(code) {
  const error = new Error(`GAIA_QUEUE_${code}`);
  error.code = `GAIA_QUEUE_${code}`;
  throw error;
}
function now() {
  return { boot: bootId(), monotonic: Math.floor(Number(process.hrtime.bigint() / 1000000n)), wall: Date.now() };
}
function sample(clock) {
  let time;
  try { time = clock(); } catch (_) { fail('CLOCK_UNAVAILABLE'); }
  if (!time || !text(time.boot, BOOT) || !integer(time.monotonic) || !integer(time.wall)) fail('CLOCK_UNAVAILABLE');
  return time;
}
function validatePin(pin, fields) {
  if (!keys(pin, fields) || !fields.every(key => text(pin[key], HEX40_64)) ||
      !text(pin.head, SHA40) || !text(pin.comparisonBase, SHA40)) fail('STATE_INVALID');
}
function validateSourcePin(pin) { validatePin(pin, SOURCE_PIN_KEYS); }
function validateCandidatePin(pin) { validatePin(pin, CANDIDATE_PIN_KEYS); }
function validTool(tool) {
  return tool === null || (keys(tool, ['path', 'sha256']) && argument(tool.path) &&
    tool.path.length <= MAX_PATH_LEN && text(tool.sha256, HEX64));
}
function validateToolsetSpec(spec) {
  if (spec === null) return;
  if (!keys(spec, ['nodeDistribution', 'nodeDistributionSha256', 'shellcheck', 'hadolint']) ||
      !argument(spec.nodeDistribution) || spec.nodeDistribution.length > MAX_PATH_LEN || !text(spec.nodeDistributionSha256, HEX64) ||
      !validTool(spec.shellcheck) || !validTool(spec.hadolint)) fail('STATE_INVALID');
}
function validateWorkerIdentity(worker) {
  if (worker === null) return;
  if (!keys(worker, ['pid', 'pgid', 'startTicks', 'bootId']) ||
      !integer(worker.pid) || worker.pid < 2 || !integer(worker.pgid) || worker.pgid < 2 ||
      !text(worker.startTicks, /^(?:0|[1-9]\d{0,19})$/) || !text(worker.bootId, BOOT)) fail('STATE_INVALID');
}
function validateResult(result) {
  if (result === null) return;
  if (!keys(result, ['outcome', 'nativeRunId', 'reused', 'cleanup', 'deliveryAuthoritative',
    'liveBaseMatchedAtEnd', 'observedRemoteMaster', 'toolsetPrepared', 'toolsetPartial', 'drift']) ||
      !['passed', 'failed', 'stale-base', 'cancelled', 'aborted', 'expired', 'refused', 'unknown'].includes(result.outcome) ||
      !nullable(result.nativeRunId, value => text(value, /^[A-Za-z0-9_-]{1,128}$/)) ||
      typeof result.reused !== 'boolean' || !['confirmed', 'not-started', 'reboot-cleared', 'unknown'].includes(result.cleanup) ||
      typeof result.deliveryAuthoritative !== 'boolean' || ![null, true, false, 'unknown'].includes(result.liveBaseMatchedAtEnd) ||
      !nullable(result.observedRemoteMaster, value => text(value, SHA40)) ||
      typeof result.toolsetPrepared !== 'boolean' || typeof result.toolsetPartial !== 'boolean' ||
      !Array.isArray(result.drift) || result.drift.length > 16 ||
      !result.drift.every(value => typeof value === 'string' && value.length <= 128)) fail('STATE_INVALID');
}
function validateBlocked(blocked) {
  if (blocked === null) return;
  if (!keys(blocked, ['requestId', 'reason', 'sinceAt', 'worker', 'checkout']) ||
      !text(blocked.requestId, ID) || !text(blocked.reason, REASON) ||
      !integer(blocked.sinceAt) || !argument(blocked.checkout)) fail('STATE_INVALID');
  validateWorkerIdentity(blocked.worker);
}
function validateTerminalResult(r) {
  if (!TERMINAL.has(r.phase)) {
    if (r.result !== null) fail('STATE_INVALID');
    return;
  }
  if (r.result === null) fail('STATE_INVALID');
  const outcomes = { completed: 'passed', failed: 'failed', 'stale-base': 'stale-base', cancelled: 'cancelled',
    expired: 'expired', refused: 'refused', aborted: 'aborted', 'aborted-crashed': 'aborted',
    'fenced-reboot': 'aborted', unknown: 'unknown' };
  if (r.result.outcome !== outcomes[r.phase] ||
      (r.phase === 'completed' && (!r.consumed || r.result.cleanup !== 'confirmed' ||
        (r.kind !== 'toolset-prepare' && r.result.nativeRunId === null)))) fail('STATE_INVALID');
}
function validateRequest(r, nextSeq) {
  if (!keys(r, ['id', 'sequence', 'kind', 'checkout', 'label', 'baseMode', 'expectedBase', 'force',
    'designReviewed', 'toolset', 'sourcePin', 'candidatePin', 'phase', 'consumed', 'createdAt',
    'createdMono', 'deadlineAt', 'deadlineMono', 'runtimeMs', 'boot', 'claimedAt', 'worker',
    'stopRequestedAt', 'dequeue', 'terminalAt', 'reason', 'result']) ||
      !text(r.id, ID) || !integer(r.sequence) || r.sequence < 1 || r.sequence >= nextSeq ||
      !KINDS.includes(r.kind) || !argument(r.checkout) || r.checkout.length > MAX_PATH_LEN ||
      !nullable(r.label, value => text(value, LABEL_PATTERN)) ||
      !BASE_MODES.includes(r.baseMode) || !text(r.expectedBase, SHA40) ||
      typeof r.force !== 'boolean' || typeof r.designReviewed !== 'boolean' || !PHASES.includes(r.phase) ||
      typeof r.consumed !== 'boolean' || ![r.createdAt, r.createdMono, r.deadlineAt, r.deadlineMono, r.runtimeMs].every(integer) ||
      r.runtimeMs < MIN_RUNTIME_MS || r.runtimeMs > MAX_RUNTIME_MS || !text(r.boot, BOOT) ||
      ![r.claimedAt, r.stopRequestedAt, r.terminalAt].every(optionalTime) ||
      ![null, 'pending', 'confirmed', 'unknown'].includes(r.dequeue) ||
      !nullable(r.reason, value => text(value, REASON)) ||
      TERMINAL.has(r.phase) !== (r.terminalAt !== null) ||
      (ACTIVE_EXEC.has(r.phase) && (!r.consumed || r.worker === null))) fail('STATE_INVALID');
  validateToolsetSpec(r.toolset);
  validateSourcePin(r.sourcePin);
  if (r.sourcePin.comparisonBase !== r.expectedBase) fail('STATE_INVALID');
  if (r.kind === 'validate' && r.candidatePin === null) fail('STATE_INVALID');
  if (r.candidatePin !== null) {
    validateCandidatePin(r.candidatePin);
    if (r.candidatePin.comparisonBase !== r.expectedBase || r.candidatePin.head !== r.sourcePin.head ||
        r.candidatePin.candidateTree !== r.sourcePin.candidateTree) fail('STATE_INVALID');
  }
  validateWorkerIdentity(r.worker);
  validateResult(r.result);
  validateTerminalResult(r);
}
function validateState(state, time, { allowDifferentBoot = false } = {}) {
  if (!keys(state, ['version', 'boot', 'monotonic', 'wall', 'next', 'scope', 'blocked', 'requests']) ||
      state.version !== 1 || !text(state.boot, BOOT) || !integer(state.monotonic) || !integer(state.wall) ||
      !integer(state.next) || state.next < 1 || !keys(state.scope, ['device', 'inode']) ||
      !integer(state.scope.device) || !integer(state.scope.inode) || state.scope.inode < 1 ||
      !Array.isArray(state.requests) || state.requests.length > LIMIT) fail('STATE_INVALID');
  if ((!allowDifferentBoot && state.boot !== time.boot) ||
      (state.boot === time.boot && time.monotonic < state.monotonic)) fail('CLOCK_CHANGED');
  validateBlocked(state.blocked);
  let previous = 0, active = 0;
  const ids = new Set();
  for (const request of state.requests) {
    validateRequest(request, state.next);
    if (request.sequence <= previous || ids.has(request.id)) fail('STATE_INVALID');
    previous = request.sequence;
    ids.add(request.id);
    if (ACTIVE_EXEC.has(request.phase)) active++;
  }
  if (active > 1) fail('STATE_INVALID');
}
function fenceReboot(state, time) {
  if (state.boot === time.boot) return { changed: false, fencedIds: [], hadActiveRun: false };
  const fencedIds = [];
  let hadActiveRun = false;
  for (const r of state.requests) {
    if (TERMINAL.has(r.phase)) continue;
    if (ACTIVE_EXEC.has(r.phase)) hadActiveRun = true;
    fencedIds.push(r.id);
    r.phase = 'fenced-reboot'; r.terminalAt = time.wall; r.reason = 'host-reboot';
    r.result = { outcome: 'aborted', nativeRunId: null, reused: false, cleanup: 'reboot-cleared',
      deliveryAuthoritative: false, liveBaseMatchedAtEnd: null, observedRemoteMaster: null,
      toolsetPrepared: false, toolsetPartial: false, drift: [] };
  }
  state.boot = time.boot; state.monotonic = time.monotonic; state.wall = time.wall;
  return { changed: true, fencedIds, hadActiveRun };
}
function prune(state, time) {
  state.requests = state.requests.filter(r => !TERMINAL.has(r.phase) || state.blocked?.requestId === r.id ||
    time.wall < r.terminalAt || time.wall - r.terminalAt < RETAIN_MS);
}
function projection(state, id) {
  const pending = state.requests.filter(r => !TERMINAL.has(r.phase));
  const queued = pending.filter(r => ['submitting', 'queued'].includes(r.phase));
  const requests = state.requests.filter(r => !id || r.id === id).map(r => {
    const ahead = pending.filter(item => item.sequence < r.sequence).map(item => ({
      id: item.id, kind: item.kind, label: item.label, phase: item.phase, baseMode: item.baseMode
    }));
    return { ...r, queuePosition: ACTIVE_EXEC.has(r.phase) ? 0 : queued.includes(r) ? queued.indexOf(r) + 1 : null,
      aheadCount: ahead.length, ahead };
  });
  const activeRecord = pending.find(r => ACTIVE_EXEC.has(r.phase)) || null;
  const active = activeRecord ? {
    id: activeRecord.id, sequence: activeRecord.sequence, kind: activeRecord.kind,
    label: activeRecord.label, phase: activeRecord.phase, baseMode: activeRecord.baseMode,
    claimedAt: activeRecord.claimedAt, checkout: activeRecord.checkout
  } : null;
  return { version: 1, capacity: 1, boot: state.boot,
    queueHealth: state.blocked ? 'blocked-on-unsettled-run' : 'healthy', blocked: state.blocked,
    active, requests };
}

function extractPrNumber(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^pr[-_]?([1-9]\d{0,6})(?:$|[-_./:])/i);
  return match ? Number(match[1]) : null;
}
function sanitizeBranchLabel(branch) {
  if (typeof branch !== 'string') return null;
  const trimmed = branch.trim();
  if (!trimmed || trimmed === 'HEAD') return null;
  const cleaned = trimmed.replace(/[^A-Za-z0-9._:/-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120).replace(/-+$/g, '');
  return cleaned && LABEL_PATTERN.test(cleaned) ? cleaned : null;
}
function sanitizeRunSlug(value, maxLen = 51) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
  const bounded = cleaned.slice(0, maxLen).replace(/[-_]+$/g, '');
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(bounded) ? bounded : '';
}
function composeLabel({ pr = null, label = null, branch = null } = {}) {
  const validPr = Number.isSafeInteger(pr) && pr >= 1 && pr <= 9999999 ? pr : null;
  const explicit = typeof label === 'string' && LABEL_PATTERN.test(label) ? label : null;
  const cleanBranch = sanitizeBranchLabel(branch);
  const base = explicit || (validPr && cleanBranch && !['master', 'main'].includes(cleanBranch) ? cleanBranch : null);
  if (validPr) {
    if (!base) return `pr${validPr}`;
    if (extractPrNumber(base) === validPr) return base;
    return `pr${validPr}-${base}`.slice(0, 120).replace(/-+$/g, '');
  }
  return explicit || cleanBranch;
}
function buildRequestId({ pr = null, label = null, branch = null, randomBytes = crypto.randomBytes } = {}) {
  const effectiveLabel = composeLabel({ pr, label, branch });
  const slug = sanitizeRunSlug(effectiveLabel, 51);
  if (!slug) return randomBytes(16).toString('hex');
  const id = `${slug}-${randomBytes(6).toString('hex')}`;
  if (!ID.test(id)) fail('ID_INVALID');
  return id;
}
function buildDaguLabels({ pr = null, label = null } = {}) {
  const labels = [];
  const resolvedPr = (Number.isSafeInteger(pr) && pr >= 1 && pr <= 9999999 ? pr : null) ?? extractPrNumber(label);
  if (resolvedPr !== null) labels.push(`pr=${resolvedPr}`);
  if (typeof label === 'string') {
    const value = label.toLowerCase().replace(/[^a-z0-9_./-]+/g, '-').replace(/-+/g, '-')
      .replace(/^[^a-z0-9]+|[-_./]+$/g, '').slice(0, 120).replace(/[-_./]+$/g, '');
    if (/^[a-z0-9][a-z0-9_./-]{0,119}$/.test(value)) labels.push(`label=${value}`);
  }
  return labels;
}

module.exports = { ID, LEGACY_ID, READABLE_ID, PR_NUMBER, LABEL_PATTERN, SHA40, HEX64, HEX40_64, KINDS, BASE_MODES,
  PHASES, TERMINAL, ACTIVE_EXEC, CANDIDATE_PIN_KEYS, SOURCE_PIN_KEYS, DEFAULT_MAX_WAIT_MS, MIN_MAX_WAIT_MS,
  MAX_MAX_WAIT_MS, DEFAULT_RUNTIME_MS, MIN_RUNTIME_MS, MAX_RUNTIME_MS, RETAIN_MS, LIMIT, STATE_MAX_BYTES,
  MAX_PATH_LEN, PER_PENDING_HEADROOM_BYTES, BASE_RESERVE_HEADROOM_BYTES, fail, now, sample,
  extractPrNumber, sanitizeRunSlug, composeLabel, buildRequestId, buildDaguLabels,
  validateSourcePin, validateCandidatePin, validateToolsetSpec, validateWorkerIdentity, validateResult,
  validateBlocked, validateRequest, validateState, fenceReboot, prune, projection };
