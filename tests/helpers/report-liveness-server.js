'use strict';

const { fork } = require('node:child_process');
const os = require('node:os');
const { createLivenessHarness: createLocalHarness } = require('./report-v10-liveness-fixture');

// The measured HTTP event loop must not share the test client's huge JSON parses,
// fixture generation, assertion work or GC. This is a test-owned application
// process, not a monitoring session or an alternate production implementation.
async function createIsolatedLivenessHarness(options) {
  if (options.useRealExecutor === false) return createLocalHarness(options);
  const child = fork(__filename, [], {
    env: { PATH: '/usr/bin:/bin', TZ: 'Etc/UTC', NODE_ENV: 'test', TMPDIR: process.env.TMPDIR || os.tmpdir() },
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  let resolveExit;
  const exited = new Promise(resolve => { resolveExit = resolve; });
  child.once('exit', (code, signal) => resolveExit({ code, signal }));
  const traces = [];
  const ready = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Isolated liveness server exited before readiness.')));
    child.on('message', message => {
      if (message.type === 'trace') traces.push(message.event);
      if (message.type === 'ready') resolve(message.data);
      if (message.type === 'error') reject(new Error('Isolated liveness server setup failed.'));
    });
    child.send({ type: 'start', options });
  });
  const tracking = {
    get forkCount() { return traces.filter(trace => trace.type === 'fork').length; },
    get childPids() { return traces.filter(trace => trace.type === 'fork').map(trace => trace.pid); },
    get lastWorkerModule() { return traces.filter(trace => trace.type === 'fork').at(-1)?.modulePath; },
    get exits() { return traces.filter(trace => trace.type === 'exit'); },
    get memoryEntries() { return traces.filter(trace => trace.type === 'memory').map(trace => trace.memory); },
    get progressEntries() { return traces.filter(trace => trace.type === 'checkpoint').map(trace => trace.checkpoint); }
  };
  return {
    ...ready, tracking,
    async cleanup() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.send({ type: 'stop' });
      const deadline = setTimeout(() => child.kill('SIGKILL'), 10000);
      try {
        const result = await exited;
        if (result.code !== 0) throw new Error('Isolated liveness server did not cleanly exit.');
      } finally { clearTimeout(deadline); }
    }
  };
}

function runIsolatedServer(target = process) {
  let harness;
  target.on('message', async message => {
    if (message.type === 'start') {
      try {
        harness = await createLocalHarness({ ...message.options, onTrace: event => target.send({ type: 'trace', event }) });
        const { root, notesDir, baseURL, asOf, asOfMs, rowsSeeded, terrariumId, referenceId, priorSlotInfo } = harness;
        target.send({ type: 'ready', data: { root, notesDir, baseURL, asOf, asOfMs, rowsSeeded, terrariumId, referenceId, priorSlotInfo, serverPid: target.pid } });
      } catch (_) {
        target.send({ type: 'error' }, () => target.exit(1));
      }
    } else if (message.type === 'stop') {
      await harness.cleanup();
      target.disconnect();
      target.exit(0);
    }
  });
}

if (require.main === module) runIsolatedServer();
module.exports = { createIsolatedLivenessHarness };
