'use strict';

const { execFile } = require('node:child_process');
const { ID, buildDaguLabels } = require('./state');

const DAGU_LABEL = /^[a-z0-9][a-z0-9_.-]{0,62}=[a-z0-9][a-z0-9_./-]{0,119}$/;

function createQueueTransport({ store, profile, execute = execFile } = {}) {
  const selected = { binary: profile.binary, dir: profile.dir, config: profile.config, workflow: profile.workflow };
  const allowed = {
    submitting: ['submitting'],
    cancelled: ['cancelled', 'stale-base'],
    claimed: ['preparing-toolset', 'running']
  };

  function requestFor(id, phase) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('GAIA_QUEUE_ID_INVALID');
    const req = store.getRequest(id);
    if (!req || (phase !== null && !allowed[phase]?.includes(req.phase))) throw new Error('GAIA_QUEUE_TRANSPORT_PHASE');
    return req;
  }

  async function invoke(action, id, phase, { labels = [] } = {}) {
    requestFor(id, phase);
    const cleanLabels = labels.filter(Boolean);
    if (cleanLabels.length > 4 || !cleanLabels.every(item => typeof item === 'string' && DAGU_LABEL.test(item))) {
      throw new Error('GAIA_QUEUE_LABEL_INVALID');
    }
    const args = action === 'dequeue'
      ? ['dequeue', '--config', selected.config, '--context', 'local', `--dag-run=ci-all:${id}`, 'ae-pilot']
      : [action, '--config', selected.config, '--context', 'local', `--run-id=${id}`,
        ...(action === 'enqueue' && cleanLabels.length ? [`--labels=${cleanLabels.join(',')}`] : []),
        selected.workflow];
    return new Promise(resolve => {
      try {
        execute(selected.binary, args, { cwd: selected.dir,
          env: { HOME: selected.dir, PATH: '/usr/bin:/bin', LANG: 'C', DAGU_HOME: selected.dir },
          timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 16384, windowsHide: true },
        error => resolve({ ok: !error }));
      } catch (_) { resolve({ ok: false }); }
    });
  }

  return {
    async submit(id) {
      const req = requestFor(id, 'submitting');
      const labels = buildDaguLabels({ label: req.label });
      const submitted = await invoke('enqueue', id, 'submitting', { labels });
      return submitted.ok ? invoke('status', id, 'submitting') : submitted;
    },
    status: id => invoke('status', id, null),
    dequeue: id => invoke('dequeue', id, 'cancelled'),
    stop: id => invoke('stop', id, 'claimed')
  };
}

module.exports = { createQueueTransport };
