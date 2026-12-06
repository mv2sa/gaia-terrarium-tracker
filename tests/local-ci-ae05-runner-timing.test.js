'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setImmediate: immediate } = require('node:timers/promises');
const { validateExecutionTiming, monotonicMs } = require('../scripts/local-ci/ae05/snapshot-timing');
const { evaluateTrials } = require('../scripts/local-ci/ae05/trial-evidence');

async function observeAfter(at) {
  const signal = AbortSignal.timeout(1000);
  while (monotonicMs() <= at) await immediate(undefined, { signal });
  return monotonicMs();
}

test('runner frame binds real execution times rather than delayed parent continuation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae05-runner-timing-'));
  const cwd = path.join(root, 'snapshot'), scripts = path.join(cwd, 'scripts/local-ci');
  try {
    fs.mkdirSync(path.join(scripts, 'ae05'), { recursive: true });
    fs.copyFileSync(require.resolve('../scripts/local-ci/snapshot-runner'), path.join(scripts, 'snapshot-runner.js'));
    fs.copyFileSync(require.resolve('../scripts/local-ci/ae05/snapshot-timing'), path.join(scripts, 'ae05/snapshot-timing.js'));
    const modules = {
      'command-manifest': "exports.STAGE_ORDER=[]; exports.ALL_STAGE_COMMANDS=[{id:'one'}]; exports.commandIdentity=c=>c.id;",
      'lane-runner': `
        const { monotonicMs } = require('./ae05/snapshot-timing');
        const { setImmediate } = require('node:timers/promises');
        exports.laneTmpDir = () => '';
        exports.runLanes = async () => {
          const started = monotonicMs();
          while (monotonicMs() <= started) await setImmediate();
          return { results: [], wallTimeMs: 0 };
        };
      `,
      'scratch-env': "exports.prepareScratch=()=>{}; exports.cleanVisionBasetemp=()=>{}; exports.buildCommandEnv=()=>({}); exports.tmpScratchDir=()=>'';",
      preflight: 'exports.runTier1Checks=()=>({ok:true});',
      'gate-evidence': 'exports.browserEvidenceCapture=()=>()=>{};'
    };
    for (const [name, source] of Object.entries(modules)) fs.writeFileSync(path.join(scripts, `${name}.js`), source);
    const binding = path.join(root, 'python-source.json');
    fs.writeFileSync(binding, JSON.stringify({ version: 1, root: cwd }));
    const lower = monotonicMs();
    const child = spawn(process.execPath, [path.join(scripts, 'snapshot-runner.js'), 'run'], {
      cwd, env: { PATH: '/usr/bin:/bin', HOME: root, EX02_PYTHON_SNAPSHOT: binding },
      stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'], timeout: 3500
    });
    let output = '';
    child.stdio[3].on('data', data => { output += data; });
    child.stdio[4].end('admitted ae05\n');
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject); child.once('close', resolve);
    });
    let releaseContinuation;
    const continuationGate = new Promise(resolve => { releaseContinuation = resolve; });
    const parentContinuation = closed.then(async code => {
      await continuationGate;
      return { code, endAt: monotonicMs() };
    });
    expect(await closed).toBe(0);
    const { executionTiming } = JSON.parse(output);
    expect(validateExecutionTiming(executionTiming, lower, monotonicMs())).toEqual(executionTiming);
    expect(executionTiming.startAt).toBeLessThan(executionTiming.executionEndAt);
    // Model a peer-start event and the withheld continuation as separate
    // scheduled events on the real monotonic clock, after the runner frame.
    const laterSlotStart = await observeAfter(executionTiming.executionEndAt);
    await observeAfter(laterSlotStart);
    releaseContinuation();
    const delivery = await parentContinuation;
    expect(delivery.code).toBe(0);
    const delayedCallbackEnd = delivery.endAt;
    expect(laterSlotStart).toBeGreaterThan(executionTiming.executionEndAt);
    expect(delayedCallbackEnd).toBeGreaterThan(laterSlotStart);
    const start = executionTiming.startAt;
    const span = (delayedCallbackEnd - start + 10) * 2;
    const trials = Array.from({ length: 3 }, (_, n) => {
      const arm = (slot, kind, startAt, executionEndAt, settledAt) => ({
        candidate: `candidate${slot}`, runner: 'runner1', boot: 'boot1', slot,
        manifest: 'manifest1', nativeRunId: `run${n}${kind}${slot}`, comparisonBase: 'base',
        outcome: 'passed', retry: false, reused: false, processSettled: true,
        leaseSettled: true, scratchSettled: true, pressureCovered: true, resourceBreach: false,
        readyAt: start, startAt, executionEndAt, settledAt
      });
      return { comparisonBase: 'base',
        serial: [arm(1, 's', start, start + span, start + span),
          arm(2, 's', start + span, start + 2 * span, start + 2 * span)],
        paired: [arm(1, 'p', start, delayedCallbackEnd, delayedCallbackEnd + 2),
          arm(2, 'p', laterSlotStart, delayedCallbackEnd + 1, delayedCallbackEnd + 2)] };
    });
    expect(evaluateTrials(trials)).toEqual({ accepted: true });
    trials[0].paired[0].executionEndAt = executionTiming.executionEndAt;
    expect(evaluateTrials(trials)).toEqual({ accepted: false });
    expect(() => validateExecutionTiming({ ...executionTiming, extra: 1 }, lower, monotonicMs())).toThrow();
    expect(() => validateExecutionTiming({ startAt: lower - 1, executionEndAt: lower }, lower, monotonicMs())).toThrow();
    expect(() => validateExecutionTiming({ startAt: lower, executionEndAt: Number.MAX_SAFE_INTEGER }, lower, monotonicMs())).toThrow();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
