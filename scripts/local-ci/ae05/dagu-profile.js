'use strict';

const { PIN, validateBinary, safeArgument } = require('../ae02/profile');

// These templates have no dependency on either the AE02 or AE03 profile stores.
function templates(directory, { port, capacity, bridgeAddress, workerEntry, username, password }) {
  const dir = safeArgument(directory);
  safeArgument(bridgeAddress);
  safeArgument(workerEntry);
  if (!workerEntry.endsWith('/scripts/local-ci/ae05/cli.js') ||
      Buffer.byteLength(bridgeAddress) > 100 ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      ![1, 2].includes(capacity) ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(username || '') ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(password || '')) {
    throw new Error('AE05_PROFILE_SCHEMA');
  }
  const q = JSON.stringify;
  const paths = [['dags_dir', 'dags'], ['data_dir', 'data'], ['log_dir', 'logs'],
    ['base_config', 'base.yaml'], ['proc_dir', 'proc'], ['queue_dir', 'queue']];
  return {
    base: '{}\n',
    config: `host: 127.0.0.1\nport: ${port}\ncheck_updates: false\nallow_web_upgrade: false\n` +
      'cors_allowed_origins: []\nterminal:\n  enabled: false\npaths:\n' +
      paths.map(([key, name]) => `  ${key}: ${q(`${dir}/${name}`)}\n`).join('') +
      `auth:\n  mode: basic\n  basic:\n    username: ${q(username)}\n    password: ${q(password)}\n` +
      'permissions:\n  write_dags: false\n  run_dags: false\n' +
      `queues:\n  enabled: true\n  config:\n    - name: ae-pilot\n      max_concurrency: ${capacity}\n`,
    workflow: 'name: ci-all\nqueue: ae-pilot\nmax_clean_up_time_sec: 180\nsteps:\n  - id: worker\n' +
      `    run: ${q(`/usr/bin/node ${workerEntry} dagu-worker ${bridgeAddress}`)}\n`,
  };
}

module.exports = { templates, PIN, validateBinary };
