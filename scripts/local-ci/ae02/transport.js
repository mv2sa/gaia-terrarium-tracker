'use strict';

const { execFile } = require('node:child_process');
const { loadProfile } = require('./profile');

const ID = /^[0-9a-f]{32}$/;

function createTransport({ store, load = loadProfile, execute = execFile } = {}) {
  async function invoke(profile, action, id) {
    if (!ID.test(id)) throw new Error('AE02_INVALID_ID');
    const args = action === 'dequeue'
      ? ['dequeue', '--config', profile.config, '--context', 'local', `--dag-run=probe:${id}`, 'ae-pilot']
      : [action, '--config', profile.config, '--context', 'local', `--run-id=${id}`, profile.workflow];
    return new Promise(resolve => {
      try {
        execute(profile.binary, args, {
          cwd: profile.dir, env: { HOME: profile.dir, PATH: '/usr/bin:/bin', LANG: 'C', DAGU_HOME: profile.dir },
          timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 16384, windowsHide: true,
        }, error => resolve({ ok: !error, code: error ? 'AE02_TRANSPORT_UNKNOWN' : 'AE02_TRANSPORT_OK' }));
      } catch (_) { resolve({ ok: false, code: 'AE02_TRANSPORT_UNKNOWN' }); }
    });
  }
  return {
    prepareSubmit() {
      const profile = load(store);
      return async id => {
        const result = await invoke(profile, 'enqueue', id);
        return result.ok ? invoke(profile, 'status', id) : result;
      };
    },
    dequeue: id => invoke(load(store), 'dequeue', id),
  };
}

module.exports = { createTransport, ID };
