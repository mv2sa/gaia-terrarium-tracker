'use strict';

const path = require('node:path');
const { readPrivateRegularFile } = require('../../delivery/admin-store-private');
const { ID, validateGrant, validateResult } = require('./state');
const { createTransport } = require('./transport');

function createCli({ store, transport, runPilot, preflight, confirmBase, waitForBase, stdout = process.stdout, signals = process,
  now = Date.now, monotonic = () => Number(process.hrtime.bigint() / 1000000n),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), waitMs = 45000 } = {}) {
  const write = value => stdout.write(`${JSON.stringify(value)}\n`);
  const validId = id => {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('AE03_INVALID_ID');
    return id;
  };
  async function main(args, env = {}) {
    const [command, ...rest] = args;
    if (command === 'status' && rest.length === 1) {
      write(await store.status(validId(rest[0]))); return 0;
    }
    if (command === 'confirm-start' && rest.length === 1 && env.DAG_RUN_ID === undefined) {
      write(await confirmBase(validId(rest[0]))); return 0;
    }
    if (command === 'submit' && rest.length === 1) {
      const file = rest[0];
      if (!path.isAbsolute(file) || path.resolve(file) !== file) throw new Error('AE03_GRANT_PATH');
      const grant = JSON.parse(readPrivateRegularFile(file, { maxBytes: 8192 }).text);
      validateGrant(grant);
      const profile = await store.profile();
      const identity = profile.identity;
      if (await preflight({ grant, profile }) !== true) throw new Error('AE03_PREFLIGHT_REFUSED');
      await store.reserve(grant, identity);
      let result;
      try { result = await transport.submit(grant.id); } catch (_) { result = { ok: false }; }
      if (!result.ok) { write({ id: grant.id, phase: 'submitting', outcome: 'unknown' }); return 1; }
      try { await store.confirm(grant.id); } catch (_) {
        write({ id: grant.id, outcome: 'unknown', code: 'AE03_CONFIRM_UNKNOWN' }); return 1;
      }
      write(await store.status(grant.id)); return 0;
    }
    if (command === 'cancel' && rest.length === 1) {
      const id = validId(rest[0]);
      const cancelled = await store.cancel(id);
      let result;
      try { result = await transport.dequeue(id); } catch (_) { result = { ok: false }; }
      const confirmed = result.ok === true && !cancelled.submissionUncertain;
      await store.noteDequeue(id, confirmed);
      write(await store.status(id)); return confirmed ? 0 : 1;
    }
    if (command === 'stop' && rest.length === 1) {
      const id = validId(rest[0]);
      await store.stop(id);
      let result;
      try { result = await transport.stop(id); } catch (_) { result = { ok: false }; }
      write({ ...(await store.status(id)), stopTransport: result.ok ? 'requested' : 'unknown' });
      return result.ok ? 0 : 1;
    }
    if (command === 'worker' && rest.length === 0) {
      const id = validId(env.DAG_RUN_ID);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signals.on('SIGINT', abort); signals.on('SIGTERM', abort);
      let claimed = false, attempted = false, startNonce;
      try {
        const until = monotonic() + waitMs;
        for (;;) {
          const state = await store.status(id);
          if (controller.signal.aborted || now() >= state.expiresAt || monotonic() >= until) {
            write(state); return 1;
          }
          if (state.phase === 'queued') break;
          if (state.phase !== 'submitting') { write(state); return 1; }
          await sleep(Math.min(250, Math.max(0, until - monotonic()), Math.max(0, state.expiresAt - now())));
        }
        if (controller.signal.aborted) return 1;
        const { grant, profile } = await store.workerInput(id);
        const claim = async nonce => {
          if (attempted || controller.signal.aborted) return false;
          attempted = true;
          claimed = await store.claim(id, nonce);
          return claimed;
        };
        let result;
        try {
          const eligibleState = () => {
            try { return store.status(id).phase === 'queued'; } catch (_) { return false; }
          };
          const requestStart = () => {
            const start = store.requestStart(id);
            startNonce = start.nonce;
            write(store.status(id));
            return start;
          };
          const waitForStart = nonce => waitForBase({ store, id, nonce, deadlineAt: grant.expiresAt, signal: controller.signal });
          result = await runPilot({ grant, profile, requestStart, waitForStart, claim, signal: controller.signal, eligibleState });
          validateResult(result);
        } catch (_) { result = { outcome: 'unknown', nativeRunId: null, cleanup: 'unknown' }; }
        if (!claimed && result.outcome === 'passed') result = { outcome: 'unknown', nativeRunId: null, cleanup: 'unknown' };
        const finished = await store.finish(id, result, claimed, startNonce);
        const status = await store.status(id);
        write(status);
        return claimed && finished && status.result?.outcome === 'passed' && status.result.cleanup === 'confirmed' ? 0 : 1;
      } finally {
        signals.removeListener('SIGINT', abort); signals.removeListener('SIGTERM', abort);
      }
    }
    throw new Error('AE03_USAGE');
  }
  return { main };
}

async function entry() {
  try {
    const { createPilotStore } = require('./store');
    const cwd = process.argv[2] === 'worker' ? path.resolve(__dirname, '../../..') : process.cwd();
    const store = createPilotStore({ cwd });
    const transport = createTransport({ store });
    const runPilot = options => require('./runner').runPilot(options);
    const preflight = options => require('./runner').checkGrant(options);
    const confirmBase = id => require('./live-base').confirmLiveBase({ store, id, cwd });
    const waitForBase = options => require('./live-base').waitForLiveBase(options);
    process.exitCode = await createCli({ store, transport, runPilot, preflight, confirmBase, waitForBase }).main(process.argv.slice(2), process.env);
  } catch (error) {
    const code = /^AE03_[A-Z_]{1,40}$/.test(error?.message || '') ? error.message : 'AE03_ERROR';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}
if (require.main === module) entry();
module.exports = { createCli };
