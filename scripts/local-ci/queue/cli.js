'use strict';

const path = require('node:path');
const { ID, LEGACY_ID, PR_NUMBER, LABEL_PATTERN, SHA40, KINDS, BASE_MODES, TERMINAL, composeLabel, buildRequestId } = require('./state');

const HELP = 'Usage: queue <help|profile-init|profile-verify|profile-migrate|readable-ids-enable|submit|status|wait|cancel|stop|reconcile|worker> [options]\n' +
  'Budget >= 180s timeout for submit on prepared toolsets. Do not run git fetch origin while a run is active.\n';
const definitions = {
  'profile-init': { binary: 'value', 'service-checkout': 'value', 'scratch-parent': 'value', port: 'port', 'tailscale-port': 'port', json: 'bool' },
  'profile-verify': { json: 'bool' },
  'profile-migrate': { apply: 'bool', json: 'bool' },
  'readable-ids-enable': { apply: 'bool', json: 'bool' },
  submit: { cwd: 'value', kind: 'kind', 'prepare-toolset': 'bool', 'toolset-only': 'bool',
    'node-distribution': 'value', shellcheck: 'value', hadolint: 'value', 'base-mode': 'base',
    'expected-base': 'sha', 'allow-reuse': 'bool', 'design-reviewed': 'bool', label: 'label', pr: 'pr',
    'max-wait-min': 'wait', 'runtime-min': 'runtime', 'allow-offline-enqueue': 'bool', json: 'bool' },
  status: { 'check-base': 'bool', json: 'bool' },
  wait: { 'no-cancel-on-stale-base': 'bool', 'poll-sec': 'poll', 'check-base-sec': 'positive', 'timeout-min': 'positive', json: 'bool' },
  cancel: { json: 'bool' }, stop: { json: 'bool' },
  reconcile: { apply: 'bool', 'quarantine-lease': 'bool', 'confirm-no-prep-descendants': 'bool', json: 'bool' }, worker: {}, help: {}
};
const camel = name => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const invalid = () => { throw new Error('GAIA_QUEUE_USAGE'); };

function parseValue(type, value) {
  if (!value || value.startsWith('--')) invalid();
  if (type === 'kind' && !KINDS.includes(value)) invalid();
  if (type === 'base' && !BASE_MODES.includes(value)) invalid();
  if (type === 'sha' && !SHA40.test(value)) invalid();
  if (type === 'label' && !LABEL_PATTERN.test(value)) invalid();
  if (type === 'pr') {
    if (!PR_NUMBER.test(value)) invalid();
    return Number(value);
  }
  const ranges = { port: [1024, 65535], wait: [15, 720], runtime: [60, 240], poll: [1, 300], positive: [1, 525600] };
  if (ranges[type]) {
    if (!/^\d+$/.test(value)) invalid();
    const number = Number(value), [min, max] = ranges[type];
    if (!Number.isSafeInteger(number) || number < min || number > max) invalid();
    return number;
  }
  return value;
}

function parseArgs(args) {
  const [first, ...rest] = args, command = first === '--help' || first === undefined ? 'help' : first;
  const schema = definitions[command];
  if (!schema || (first === undefined && rest.length)) invalid();
  const options = {}, positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) { positionals.push(arg); continue; }
    const name = arg.slice(2), type = schema[name], key = camel(name);
    if (!type || Object.hasOwn(options, key)) invalid();
    options[key] = type === 'bool' ? true : parseValue(type, rest[++i]);
  }
  const max = ['status', 'reconcile', 'wait', 'cancel', 'stop'].includes(command) ? 1 : 0;
  if (positionals.length > max || (['wait', 'cancel', 'stop'].includes(command) && positionals.length !== 1)) invalid();
  if (positionals.length && !ID.test(positionals[0])) invalid();
  if (command === 'profile-init' && (!options.binary || !options.serviceCheckout || !options.scratchParent)) invalid();
  if (command === 'submit') {
    if ([options.kind !== undefined, !!options.prepareToolset, !!options.toolsetOnly].filter(Boolean).length > 1) invalid();
    options.kind = options.kind || (options.prepareToolset ? 'prepare-and-validate' : options.toolsetOnly ? 'toolset-prepare' : 'validate');
    options.baseMode ||= 'live-master';
  }
  return { command, options, id: positionals[0] };
}

function createCli(deps = {}) {
  const { store, stdout = process.stdout, signals = process, now = Date.now,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), heartbeatMs = 300000 } = deps;
  const write = value => stdout.write(`${JSON.stringify(value)}\n`);
  const profile = () => deps.loadProfile(store);
  const transport = async () => deps.transport || deps.createQueueTransport({ store, profile: await profile() });
  const attempt = async action => { try { return await action(); } catch (_) { return { ok: false }; } };

  async function submit(o) {
    const p = await profile();
    if (!o.allowOfflineEnqueue && !(await deps.probeDaemon({ port: p.port }))) throw new Error('GAIA_QUEUE_DAEMON_UNREACHABLE');
    const checkout = o.cwd || process.cwd(), kind = o.kind, baseMode = o.baseMode;
    const toolset = { nodeDistribution: o.nodeDistribution, shellcheck: o.shellcheck, hadolint: o.hadolint };
    const inspected = await deps.inspectCandidateForSubmit({ checkout, kind, baseMode, expectedBase: o.expectedBase,
      designReviewed: !!o.designReviewed, toolset, serviceCheckout: p.serviceCheckout, commonDir: store.commonDir });
    const label = composeLabel({ pr: o.pr ?? null, label: o.label ?? null, branch: inspected.branch ?? null });
    const readable = typeof deps.serviceCheckoutSupportsReadableId === 'function'
      ? deps.serviceCheckoutSupportsReadableId(p.serviceCheckout) : true;
    const candidateId = deps.randomId ? deps.randomId({ pr: o.pr ?? null, label, branch: inspected.branch ?? null, readable })
      : buildRequestId({ label: readable ? label : null });
    const fallbackId = LEGACY_ID.test(candidateId) ? null : buildRequestId({ label: null });
    const reserved = await store.reserve({ id: candidateId, ...(fallbackId ? { fallbackId } : {}),
      kind, checkout: inspected.checkout, label, baseMode,
      expectedBase: inspected.expectedBase, force: !o.allowReuse, designReviewed: !!o.designReviewed,
      toolset: inspected.toolset, sourcePin: inspected.sourcePin, candidatePin: inspected.candidatePin,
      maxWaitMs: (o.maxWaitMin || 360) * 60000, runtimeMs: (o.runtimeMin || 150) * 60000 });
    const id = reserved?.requests?.[0]?.id || candidateId;
    const result = await attempt(async () => (await transport()).submit(id));
    if (!result?.ok) { write({ ok: false, id, phase: 'submitting', outcome: 'unknown', code: 'GAIA_QUEUE_SUBMIT_UNCERTAIN' }); return 1; }
    const view = await store.confirm(id);
    write({ ok: true, id, ...view }); return 0;
  }

  async function status(id, o) {
    const view = await store.status(id);
    if (deps.inspectAdmission) {
      try { view.admission = await deps.inspectAdmission(); } catch (_) { view.admission = { status: 'unknown' }; }
    }
    try { const p = await profile(); view.daemonReachable = await deps.probeDaemon({ port: p.port }); } catch (_) { /* uninitialized */ }
    if (o.checkBase) {
      const p = await profile();
      const remote = await attempt(() => deps.readRemoteMaster({ cwd: process.cwd(), serviceCheckout: p.serviceCheckout }));
      view.remoteMaster = { ok: !!remote.ok, sha: remote.ok ? remote.sha : null };
      for (const r of view.requests) r.baseFresh = remote.ok ? remote.sha === r.expectedBase : 'unknown';
    }
    write(view); return 0;
  }

  async function dequeue(id, reason, observedRemoteMaster) {
    await store.cancel(id, { reason, ...(observedRemoteMaster ? { observedRemoteMaster } : {}) });
    const result = await attempt(async () => (await transport()).dequeue(id));
    const state = result?.ok ? 'confirmed' : 'unknown';
    await store.noteDequeue(id, state);
    return state;
  }

  async function wait(id, o) {
    const p = o.noCancelOnStaleBase ? null : await profile();
    let interrupted = false, wake;
    const interruptedPromise = new Promise(resolve => { wake = resolve; });
    const abort = () => { interrupted = true; wake(); };
    signals.on('SIGINT', abort); signals.on('SIGTERM', abort);
    try {
      const start = now();
      let nextHeartbeat = start + heartbeatMs, nextBase = start, timeout;
      for (;;) {
        const view = await store.status(id), req = view.requests[0], time = now();
        if (!req) throw new Error('GAIA_QUEUE_REQUEST_NOT_FOUND');
        if (TERMINAL.has(req.phase)) {
          write(view);
          return req.phase === 'completed' && req.result?.outcome === 'passed' && req.result?.cleanup === 'confirmed' ? 0 : 1;
        }
        if (interrupted) { write(view); return 1; }
        timeout ??= start + (o.timeoutMin ? o.timeoutMin * 60000 : Math.max(1800000, Math.max(0, req.deadlineAt - start) + req.runtimeMs));
        if (time >= timeout) { write({ ok: false, id, code: 'GAIA_QUEUE_WAIT_TIMEOUT', status: view }); return 1; }
        if (!o.noCancelOnStaleBase && req.phase === 'queued' && req.baseMode === 'live-master' && time >= nextBase) {
          nextBase = time + (o.checkBaseSec || 120) * 1000;
          const remote = await attempt(() => deps.readRemoteMaster({ cwd: req.checkout, serviceCheckout: p.serviceCheckout }));
          if (remote.ok && remote.sha !== req.expectedBase) {
            try { await dequeue(id, 'stale-base', remote.sha); write(await store.status(id)); return 1; }
            catch (error) { if (error?.code !== 'GAIA_QUEUE_INVALID_TRANSITION') throw error; }
          }
        }
        if (time >= nextHeartbeat) { write({ ok: true, id, heartbeat: true, status: view }); nextHeartbeat = time + heartbeatMs; }
        await Promise.race([sleep(Math.min((o.pollSec || 30) * 1000, timeout - time)), interruptedPromise]);
      }
    } finally { signals.removeListener('SIGINT', abort); signals.removeListener('SIGTERM', abort); }
  }

  async function worker(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('GAIA_QUEUE_ID_INVALID');
    const p = await profile(), controller = new AbortController(), abort = () => controller.abort();
    signals.on('SIGINT', abort); signals.on('SIGTERM', abort);
    try { return (await deps.runWorker({ id, store, profile: p, signal: controller.signal, log: deps.log })).exitCode; }
    finally { signals.removeListener('SIGINT', abort); signals.removeListener('SIGTERM', abort); }
  }

  async function main(args, env = {}) {
    const { command, options: o, id } = parseArgs(args);
    if (command === 'help') { stdout.write(HELP); return 0; }
    if (command === 'profile-init') {
      const p = await deps.initProfile({ store, binary: o.binary, serviceCheckout: o.serviceCheckout,
        scratchParent: o.scratchParent, port: o.port, tailscalePort: o.tailscalePort });
      const { profileDir, config, workflow, port, tailscalePort, identity, systemdUnit, tailscaleServeCommand } = p;
      write({ profileDir, config, workflow, port, tailscalePort, identity, systemdUnit, tailscaleServeCommand }); return 0;
    }
    if (command === 'profile-verify') {
      const p = await profile(), daemonReachable = await deps.probeDaemon({ port: p.port });
      write({ ok: true, dir: p.dir, port: p.port, authMode: p.authMode, serviceCheckout: p.serviceCheckout, scratchParent: p.scratchParent, identity: p.identity, daemonReachable }); return 0;
    }
    if (command === 'profile-migrate') {
      const result = await deps.migrateProfile({ store, apply: !!o.apply, probeDaemon: deps.probeDaemon });
      const allowed = ['ok', 'dryRun', 'alreadyMigrated', 'migrated', 'resumable', 'canMigrate',
        'cleanedLegacyPassword', 'legacyPasswordPresent', 'fromAuthMode', 'toAuthMode', 'profileDir',
        'config', 'port', 'identity', 'daemonReachable', 'processesClear', 'pendingRuns', 'activeRun',
        'blocked', 'usersExists', 'serviceCheckoutReady', 'passwordTooLong', 'pinUpgrade', 'fromSha256', 'toSha256'];
      const view = Object.fromEntries(allowed.filter(k => result[k] !== undefined).map(k => [k, result[k]]));
      write(view);
      return result.ok ? 0 : 1;
    }
    if (command === 'readable-ids-enable') {
      const result = deps.enableReadableIds({
        store, profile: await profile(), apply: !!o.apply,
        supportsReadableId: deps.serviceCheckoutSupportsReadableId
      });
      write(result); return result.ok ? 0 : 1;
    }
    if (command === 'submit') return submit(o);
    if (command === 'status') return status(id, o);
    if (command === 'wait') return wait(id, o);
    if (command === 'worker') return worker(env.DAG_RUN_ID);
    if (command === 'cancel') { const result = await dequeue(id, 'cancelled'); write(await store.status(id)); return result === 'confirmed' ? 0 : 1; }
    if (command === 'stop') {
      await store.requestStop(id);
      const result = await attempt(async () => (await transport()).stop(id));
      const after = await store.status(id), req = after.requests?.[0];
      const settled = Boolean(req && TERMINAL.has(req.phase) && req.stopRequestedAt !== null && req.result?.cleanup === 'confirmed');
      const stopTransport = result?.ok ? 'requested' : settled ? 'already-settled' : 'unknown';
      write({ ...after, stopTransport }); return result?.ok || settled ? 0 : 1;
    }
    const result = await deps.reconcileQueue({ store, requestId: id, apply: !!o.apply,
      quarantineLease: !!o.quarantineLease, confirmNoPrepDescendants: !!o.confirmNoPrepDescendants });
    write(result); return result.ok ? 0 : 1;
  }
  return { main };
}

async function entry() {
  try {
    const { createQueueStore } = require('./store');
    const p = require('./profile');
    const w = require('./worker');
    const argv = process.argv.slice(2);
    const cwdFlag = argv[0] === 'submit' ? argv.indexOf('--cwd') : -1;
    const cwd = argv[0] === 'worker' ? path.resolve(__dirname, '../../..')
      : (cwdFlag > 0 && argv[cwdFlag + 1] && !argv[cwdFlag + 1].startsWith('--') ? argv[cwdFlag + 1] : process.cwd());
    const store = createQueueStore({ cwd });
    const inspectAdmission = require('../resource-readiness').inspectHeavyRunAdmission;
    process.exitCode = await createCli({ store, ...p, ...w, inspectAdmission }).main(process.argv.slice(2), process.env);
  } catch (error) {
    const code = /^GAIA_QUEUE_[A-Z_]{1,60}$/.test(error?.message || '') ? error.message : 'GAIA_QUEUE_ERROR';
    process.stderr.write(`${JSON.stringify({ ok: false, code })}\n`); process.exitCode = 1;
  }
}
if (require.main === module) entry();
module.exports = { createCli, parseArgs, HELP };
