'use strict';

const { git, observeCommittedCandidate } = require('../candidate-inputs');
const { bootId } = require('../gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../command-manifest');
const { observeNative, classifyNative } = require('./native-evidence');
const { superviseGate } = require('./supervise');
const { checkReadiness, waitForReadiness } = require('./readiness');
const { gateLaunch, verifyNpmContext } = require('./gate-launch');

const PIN_KEYS = Object.freeze(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint']);

const result = (outcome, cleanup) => ({ outcome, cleanup, nativeRunId: null });
const unstarted = signal => result(signal?.aborted ? 'aborted' : 'refused', 'not-started');
const unknown = () => result('unknown', 'unknown');
const yieldSignals = () => new Promise(resolve => setImmediate(resolve));

function readCandidate(cwd) {
  return observeCommittedCandidate({ cwd, env: {} });
}

function readLocalBase(cwd) {
  return git(cwd, ['rev-parse', '--verify', 'origin/master^{commit}'], { noLazyFetch: true }).trim();
}

function projectPin(candidate) {
  return Object.fromEntries(PIN_KEYS.map(key => [key, candidate[key]]));
}

function matchesPin(observed, expected) {
  return PIN_KEYS.every(key => typeof expected?.[key] === 'string' && observed?.[key] === expected[key]);
}

async function executeGate({ launch, cwd, grant, signal, before, scratchParent, deps }) {
  const child = await deps.supervise({ cwd, scratchParent, npm: launch.npm, env: launch.env, signal, runtimeMs: grant.runtimeMs });
  let current = null;
  try { current = deps.readCandidate(cwd); } catch (_) { /* A failed final capture cannot certify identity. */ }
  await yieldSignals();
  const after = deps.observeNative({ cwd });
  return deps.classify({
    before, after, pin: grant.candidate, current,
    child: { startedAt: child.startedAt, exitedAt: child.exitedAt, exitCode: child.code, signal: child.signal,
      settled: child.closed, groupGone: child.groupGone, timedOut: child.timedOut === true,
      aborted: child.stopped === true || signal?.aborted === true },
    commands: ALL_STAGE_COMMANDS.map(commandIdentity), now: deps.now(), boot: deps.boot()
  });
}

const native = Object.freeze({ readCandidate, readLocalBase, observeNative, classify: classifyNative, supervise: superviseGate,
  check: checkReadiness, wait: waitForReadiness, launch: gateLaunch, verifyNpmContext, boot: bootId, now: Date.now });

function checkGrant({ grant, profile }, deps = native) {
  const { workerCheckout: cwd, scratchParent } = profile;
  if (deps.now() >= grant.expiresAt) return false;
  const candidate = deps.readCandidate(cwd);
  if (!matchesPin(candidate, grant.candidate) || !deps.observeNative({ cwd }).pristine ||
      !deps.check({ cwd, scratchParent, candidate })) return false;
  deps.verifyNpmContext(cwd, candidate);
  return deps.now() < grant.expiresAt;
}

async function runPilot({ grant, profile, requestStart, waitForStart, claim, signal, eligibleState = () => true }, deps = native) {
  const { workerCheckout: cwd, scratchParent } = profile;
  const eligible = () => !signal?.aborted && deps.now() < grant.expiresAt;
  const queued = () => eligible() && eligibleState();
  let launch, attempted = false, qualified = false, verdict = unstarted(signal);
  try {
    if (!queued()) return verdict;
    const start = deps.readCandidate(cwd);
    if (!matchesPin(start, grant.candidate) || !deps.observeNative({ cwd }).pristine) return verdict;
    if (!await deps.wait({ cwd, scratchParent, candidate: start, eligible: queued, signal })) return unstarted(signal);
    const candidate = deps.readCandidate(cwd);
    if (!matchesPin(candidate, grant.candidate) ||
        !deps.check({ cwd, scratchParent, candidate }) || !queued()) return verdict;
    const { nonce } = requestStart();
    if (!await waitForStart(nonce) || !eligible() || deps.readLocalBase(cwd) !== grant.candidate.comparisonBase) {
      return unstarted(signal);
    }
    const before = deps.observeNative({ cwd });
    if (!before.pristine || !deps.check({ cwd, scratchParent, candidate })) return unstarted(signal);
    launch = deps.launch({ cwd, scratchParent, candidate });
    await yieldSignals();
    // The final claim checks cancellation under the same lock as proof writes.
    if (eligible() && await claim(nonce)) {
      qualified = true;
      if (eligible()) {
        attempted = true;
        verdict = await executeGate({ launch, cwd, grant, signal, before, scratchParent, deps });
      } else verdict = unstarted(signal);
    }
  } catch (_) {
    verdict = attempted || qualified ? unknown() : unstarted(signal);
  }
  // Native or supervisor uncertainty preserves the launcher files as private
  // evidence. No branch of the adapter deletes native state, locks or scratch.
  if (launch && (!attempted || verdict.cleanup === 'confirmed')) {
    try { launch.cleanup(); } catch (_) { return unknown(); }
  }
  return signal?.aborted && verdict.outcome === 'passed' ? { ...verdict, outcome: 'aborted' } : verdict;
}

module.exports = { runPilot, checkGrant, readCandidate, projectPin };
