'use strict';

const { connectSupervision, POLICY } = require('../local-ci/delivery-supervision');

// Private fixed coordinator child: command output never enters terminal JSON.
function installWorker(channel = process, dependencies = {}) {
  const controller = new AbortController();
  let started = false, requestId, terminal = false, poisoned = false, supervision;
  const send = (type, fields = {}, callback) => {
    if (!channel.connected) return controller.abort();
    channel.send({ version: 1, requestId, type, ...fields }, callback || (() => {}));
  };
  const abort = () => {
    controller.abort();
    if (started && !terminal) send('cancelling');
  };
  const disconnect = () => {
    controller.abort();
    // IPC loss is loss of the foreground owner. Ordinary descendants share our
    // detached group; hook coordinators receive TERM and cancel their snapshots.
    if (channel !== process) return;
    try {
      const { identity } = require('../local-ci/delivery-supervision');
      if (identity(process.pid).group === process.pid) {
        process.kill(-process.pid, 'SIGTERM');
        setTimeout(() => { try { process.kill(-process.pid, 'SIGKILL'); } catch (_) { /* Already gone. */ } }, POLICY.termMs);
      }
    } catch (_) { /* Parent supervisor must retain unknown cleanup if unconfirmed. */ }
  };
  const fail = () => { poisoned = true; abort(); };
  const finish = (value, diagnostic = false) => {
    if (terminal) return;
    terminal = true;
    if (controller.signal.aborted || supervision?.signal.aborted || poisoned) value = diagnostic
      ? { ...value, ok: false, success: false, error: value.error || 'PREFLIGHT_CANCELLED' } : { ok: false };
    supervision?.close();
    channel.exitCode = value.ok ? 0 : 1;
    send('result', { value }, () => { if (channel.connected) channel.disconnect(); });
    channel.removeListener('message', receive);
    channel.removeListener('SIGTERM', abort); channel.removeListener('SIGINT', abort);
    channel.removeListener('disconnect', disconnect);
  };
  async function receive(message) {
    const frameLimit = message?.type === 'start' && message.action === 'source' && message.method === 'pr' ? 8 * 1024 * 1024 : 65536;
    if (!message || Buffer.byteLength(JSON.stringify(message)) > frameLimit || message.version !== 1 || typeof message.requestId !== 'string'
        || !/^[a-f0-9]{32}$/.test(message.requestId)) return fail();
    if (started) {
      if (message.requestId === requestId && message.type === 'cancel'
          && Object.keys(message).sort().join(',') === 'requestId,type,version' && !controller.signal.aborted) return abort();
      return fail();
    }
    if (message.type !== 'start' || Object.keys(message).sort().join(',') !== 'action,control,method,options,requestId,type,version'
        || !['validate', 'preflight', 'source'].includes(message.action) || !message.options || typeof message.options !== 'object'
        || (['validate', 'preflight'].includes(message.action) && message.method !== null)
        || (message.action === 'source' && !['inspect', 'push', 'pr', 'merge', 'status', 'reconcile'].includes(message.method))) return fail();
    let validAssertions;
    if (Object.hasOwn(message.options, 'reviewAssertions')) {
      try {
        const { normalizeReviewAssertions } = require('./review-assertions');
        validAssertions = normalizeReviewAssertions(message.options.reviewAssertions);
      } catch (_) {
        return fail();
      }
    }
    started = true; requestId = message.requestId;
    clearTimeout(startup);
    try {
      supervision = await (dependencies.connectSupervision || connectSupervision)(message.control, { signal: controller.signal });
      send('ready');
      const began = performance.now();
      send('progress', { phase: 'running', elapsedMs: 0 });
      const value = await supervision.run(async () => {
        if (validAssertions?.designReviewed === true) {
          process.env.DESIGN_REVIEWED = '1';
        } else {
          delete process.env.DESIGN_REVIEWED;
        }
        if (message.action === 'preflight') {
          const runDeliveryPreflight = dependencies.runDeliveryPreflight || require('../local-ci/delivery-preflight').runDeliveryPreflight;
          const { reviewAssertions: _, ...preflightOptions } = message.options;
          const result = await runDeliveryPreflight({ ...preflightOptions, signal: supervision.signal });
          return { ok: result.success === true, success: result.success, fullRun: result.fullRun,
            receiptPublished: result.receiptPublished, authority: result.authority,
            selectedCoverageOnly: result.selectedCoverageOnly, timings: result.timings,
            ...(result.error ? { error: result.error } : {}) };
        }
        if (message.action === 'validate') {
          const ensureFullGate = dependencies.ensureFullGate || require('../local-ci/full-gate').ensureFullGate;
          const { reviewAssertions: _, ...validateOptions } = message.options;
          const result = await ensureFullGate({ ...validateOptions, signal: supervision.signal });
          const diagnostics = require('./cli-results').coordinatorDiagnostics({ ...result,
            coordinatorStatus: result.success === true ? 'passed' : 'failed' });
          return result.success === true ? { ok: true, reused: result.reused === true,
            candidateTree: result.candidateTree, fingerprint: result.fingerprint, runId: result.runId, ...diagnostics }
            : { ok: false, ...diagnostics };
        }
        const { cwd, stateDir, reviewAssertions: _, ...inputs } = message.options;
        const factory = dependencies.createSourceDelivery || require('./source-operations').createSourceDelivery;
        return factory({ cwd, stateDir, signal: supervision.signal, control: message.control, requestId,
          ...(validAssertions ? { reviewAssertions: validAssertions } : {}) })[message.method](inputs);
      });
      if (!controller.signal.aborted) send('progress', { phase: 'finalizing', elapsedMs: Math.floor(performance.now() - began) });
      finish(value, message.action === 'preflight');
    } catch (_) { finish({ ok: false, ...(message.action === 'validate' ? { coordinatorStatus: 'failed' } : {}) }); }
  }
  const startup = setTimeout(() => { fail(); channel.exitCode = 1; if (channel.connected) channel.disconnect(); }, POLICY.startupMs);
  channel.on('message', receive); channel.on('disconnect', disconnect);
  channel.on('SIGINT', abort); channel.on('SIGTERM', abort);
  return { abort };
}

if (require.main === module) installWorker();
module.exports = { installWorker };
