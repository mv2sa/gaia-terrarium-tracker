'use strict';

const { execFile } = require('node:child_process');
const { ID } = require('./state');

function createTransport({ store, execute = execFile } = {}) {
  async function invoke(action, id) {
    if (!ID.test(id)) throw new Error('AE03_INVALID_ID');
    const phase = action === 'dequeue' ? 'cancelled' : action === 'stop' ? 'claimed' : 'submitting';
    const profile = store.transportProfile(id, phase);
    const args = action === 'dequeue'
      ? ['dequeue', '--config', profile.config, '--context', 'local', `--dag-run=ci-all:${id}`, 'ae-pilot']
      : [action, '--config', profile.config, '--context', 'local', `--run-id=${id}`, profile.workflow];
    return new Promise(resolve => {
      try {
        execute(profile.binary, args, { cwd: profile.dir,
          env: { HOME: profile.dir, PATH: '/usr/bin:/bin', LANG: 'C', DAGU_HOME: profile.dir },
          timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 16384, windowsHide: true },
        error => resolve({ ok: !error }));
      } catch (_) { resolve({ ok: false }); }
    });
  }
  return {
    async submit(id) {
      const submitted = await invoke('enqueue', id);
      return submitted.ok ? invoke('status', id) : submitted;
    },
    status: id => invoke('status', id),
    dequeue: id => invoke('dequeue', id),
    stop: id => invoke('stop', id),
  };
}
module.exports = { createTransport };
