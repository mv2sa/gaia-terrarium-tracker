'use strict';

const path = require('path');
const os = require('os');
function childEnvironment() { return { PATH: '/usr/bin:/bin', HOME: os.homedir(), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }; }
function setup(options) {
  const { spawnSync } = require('child_process');
  const args = ['-c', 'umask 077; exec "$@"', 'delivery-setup', process.execPath,
    path.resolve(__dirname, '../local-ci/toolset-prepare.js')];
  for (const flag of ['node-distribution', 'shellcheck', 'hadolint']) if (options[flag]) args.push(`--${flag}`, options[flag]);
  const result = spawnSync('/bin/sh', args, { cwd: options.cwd, env: childEnvironment(), stdio: 'ignore', shell: false });
  return { ok: result.status === 0 && !result.signal && !result.error };
}
function operation(action, options, method) {
  const { fork } = require('child_process');
  return new Promise(resolve => {
    let result, child;
    try {
      child = fork(path.join(__dirname, 'cli-worker.js'), [], { cwd: options.cwd, env: childEnvironment(),
        execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      child.on('message', message => { if (result !== undefined) result = null; else result = message; });
      child.on('error', () => resolve({ ok: false }));
      child.on('close', (code, signal) => resolve(!signal &&
        ((code === 0 && result?.ok === true) || (code === 1 && result?.ok === false)) ? result : { ok: false }));
      child.send({ action, options, method });
    } catch (_) { if (child) child.kill(); resolve({ ok: false }); }
  });
}
function validate(options) { return operation('validate', options); }
function sourceFactory({ cwd }) {
  return Object.fromEntries(['inspect', 'push', 'pr', 'merge'].map(method => [method, options => operation('source', { cwd, ...options }, method)]));
}
module.exports = { setup, validate, sourceFactory };
