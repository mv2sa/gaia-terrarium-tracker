'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { createTransport, ID } = require('./transport');

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'expired', 'refused']);
const LIMIT = 125 * 60 * 1000;
const HELP = 'Usage: node scripts/local-ci/ae02/cli.js help|status [ID] [--json]|submit [--wait]|wait ID|cancel ID|probe-run\n';

function validId(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('AE02_INVALID_ID');
  return id;
}

function createCli({ store, transport, runProbe, stdout = process.stdout, stderr = process.stderr,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  makeId = () => crypto.randomBytes(16).toString('hex'), waitLimit = LIMIT } = {}) {
  const write = value => stdout.write(`${JSON.stringify(value)}\n`);
  async function status(id) {
    const value = await store.status(id);
    return { ...value, authority: false, receiptPublished: false };
  }
  async function request(id) {
    const state = await status(id);
    const item = state.requests.find(entry => entry.id === id);
    if (!item) throw new Error('AE02_NOT_FOUND');
    return item;
  }
  async function wait(id) {
    validId(id);
    const until = now() + waitLimit;
    let heartbeat = 0;
    const timedOut = Symbol('timeout');
    async function bounded(operation) {
      const remaining = until - now();
      if (remaining <= 0) return timedOut;
      let timer;
      return Promise.race([
        Promise.resolve().then(operation),
        new Promise(resolve => { timer = setTimeout(() => resolve(timedOut), remaining); }),
      ]).finally(() => clearTimeout(timer));
    }
    const timeout = () => {
      write({ id, outcome: 'unknown', code: 'AE02_WAIT_TIMEOUT', authority: false, receiptPublished: false });
      return 1;
    };
    for (;;) {
      const state = await bounded(() => status(id));
      if (state === timedOut) return timeout();
      const item = state.requests.find(entry => entry.id === id);
      if (!item) throw new Error('AE02_NOT_FOUND');
      if (TERMINAL.has(item.phase)) { write(state); return item.phase === 'completed' ? 0 : 1; }
      const deadline = typeof item.deadlineAt === 'number' ? item.deadlineAt : Date.parse(item.deadlineAt);
      if (item.phase === 'queued' && Number.isFinite(deadline) && now() >= deadline) {
        if (await bounded(() => store.expire(id)) === timedOut) return timeout();
      }
      if (now() >= heartbeat) { stderr.write(`AE02 waiting ${id}\n`); heartbeat = now() + 300000; }
      await sleep(Math.min(1000, Math.max(0, until - now())));
    }
  }
  async function main(args, env = {}) {
    const [command, ...rest] = args;
    if (command === 'help' && !rest.length) { stdout.write(HELP); return 0; }
    if (command === 'status' && rest.length <= 2 && rest.filter(x => x === '--json').length <= 1) {
      const positional = rest.filter(x => x !== '--json');
      if (positional.length > 1) throw new Error('AE02_USAGE');
      if (positional.length) validId(positional[0]);
      write(await status(positional[0])); return 0;
    }
    if (command === 'submit' && (rest.length === 0 || (rest.length === 1 && rest[0] === '--wait'))) {
      const id = validId(makeId());
      const enqueue = await transport.prepareSubmit();
      await store.reserve(id);
      const reserved = await request(id);
      if (reserved.phase !== 'submitting') { write(await status(id)); return 1; }
      let result;
      try { result = await enqueue(id); } catch (_) { result = { ok: false }; }
      if (!result.ok) { write({ id, outcome: 'unknown', code: 'AE02_ENQUEUE_UNKNOWN', authority: false, receiptPublished: false }); return 1; }
      let confirmed;
      try { await store.confirm(id); confirmed = await request(id); } catch (_) {
        write({ id, outcome: 'unknown', code: 'AE02_CONFIRM_UNKNOWN', authority: false, receiptPublished: false }); return 1;
      }
      if (confirmed.phase === 'submitting') { write({ id, outcome: 'unknown', code: 'AE02_CONFIRM_UNKNOWN', authority: false, receiptPublished: false }); return 1; }
      if (['failed', 'cancelled', 'expired', 'refused'].includes(confirmed.phase)) { write(await status(id)); return 1; }
      if (rest.length) return wait(id);
      write(await status(id)); return 0;
    }
    if (command === 'wait' && rest.length === 1) return wait(validId(rest[0]));
    if (command === 'cancel' && rest.length === 1) {
      const id = validId(rest[0]);
      const before = await request(id);
      await store.cancel(id);
      const after = await request(id);
      if (before.phase !== 'running' && !TERMINAL.has(before.phase) && after.phase === 'cancelled') {
        let result;
        try { result = await transport.dequeue(id); } catch (_) { result = { ok: false }; }
        try { await store.noteDequeue(id, Boolean(result.ok)); } catch (_) {
          write({ id, outcome: 'unknown', code: 'AE02_DEQUEUE_UNKNOWN', authority: false, receiptPublished: false }); return 1;
        }
        if (!result.ok) {
          write({ ...(await status(id)), outcome: 'unknown', code: 'AE02_DEQUEUE_UNKNOWN' }); return 1;
        }
      }
      const final = await status(id);
      const item = final.requests.find(entry => entry.id === id);
      write(final);
      return item && item.phase === 'cancelled' && item.dequeue === 'confirmed' ? 0 : 1;
    }
    if (command === 'probe-run' && !rest.length) {
      const id = validId(env.DAG_RUN_ID);
      const result = await runProbe({ store, id });
      const item = await request(id);
      write({ id, phase: item.phase, authority: false, receiptPublished: false });
      return result && result.performed === true && item.phase === 'completed' ? 0 : 1;
    }
    throw new Error('AE02_USAGE');
  }
  return { main, wait };
}

async function entry() {
  try {
    const args = process.argv.slice(2);
    if (args[0] === 'help' && args.length === 1) { process.stdout.write(HELP); return; }
    const { createAdmissionStore } = require('./store');
    const cwd = args[0] === 'probe-run' ? path.resolve(__dirname, '../../..') : process.cwd();
    const store = await createAdmissionStore({ cwd });
    const transport = createTransport({ store });
    const runProbe = async options => require('./probe').runProbe(options);
    process.exitCode = await createCli({ store, transport, runProbe }).main(args, process.env);
  } catch (error) {
    const storeCode = /^[A-Z_]+$/.test(error.code || '') && error.message === `AE-02 admission refused: ${error.code}.`;
    const code = storeCode ? `AE02_${error.code}` : /^AE02_[A-Z_]+$/.test(error.message) ? error.message : 'AE02_ERROR';
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) entry();
module.exports = { createCli, validId };
