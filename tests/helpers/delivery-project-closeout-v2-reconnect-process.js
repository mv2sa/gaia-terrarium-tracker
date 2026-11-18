'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFileSync, fork } = require('child_process');
const { preparePrivateHook, posixQuote } = require('../../scripts/delivery/source-hook');
const { makeEvidenceBoundCapture } = require('./delivery-project-closeout-v2');
const { sourceEnvironment } = require('../../scripts/delivery/source-command');
const supervision = require('../../scripts/local-ci/delivery-supervision');
const { registerGroupsSynchronously } = require('./delivery-project-closeout-v2-isolation-child');

const hookPath = require.resolve('../../scripts/delivery/delivery-hook-entry');
const prePushPath = require.resolve('../../scripts/local-ci/pre-push');
const helperPath = require.resolve('./delivery-project-closeout-v2');
const bareEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };

function boundBarrierSocket(socket) {
  socket.setTimeout(20000, () => socket.destroy(new Error('Fixture barrier deadline.')));
  return socket;
}

function barrier(config, phase) {
  if (config.cut !== phase) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const socket = boundBarrierSocket(net.createConnection(config.socket));
    let response = '';
    socket.once('connect', () => socket.write(`${JSON.stringify({ phase })}\n`));
    socket.on('data', chunk => {
      response += chunk;
      if (!response.includes('\n')) return;
      socket.destroy();
      if (response === 'release\n') resolve();
      else reject(new Error('Fixture drops response at requested cut.'));
    });
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('Fixture barrier closed.')));
  });
}

function sourceDependencies(config) {
  const { cwd, evidence, bare, log, home } = config;
  const read = args => execFileSync('/usr/bin/git', args, { cwd, env: bareEnv, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }).trim();
  let first = true;
  const github = 'https://github.com/owner/repo.git';
  return {
    env: { ...bareEnv, HOME: home },
    captureCandidateImpl: makeEvidenceBoundCapture(cwd, evidence),
    ensureFullGateImpl() {
      fs.appendFileSync(log, 'unexpected-full-gate\n');
      throw new Error('Application validation is forbidden in the closeout fixture.');
    },
    readOnlyReceiptStoreImpl() {
      fs.appendFileSync(log, 'unexpected-full-receipt\n');
      throw new Error('Full acceptance is forbidden in the closeout fixture.');
    },
    execFileSyncImpl(binary, args, options) {
      if (binary === '/usr/bin/git' && args.join(' ') === 'remote get-url --push --all origin') return github;
      return execFileSync(binary, args, options);
    },
    async remote({ endpoint, method = 'GET' }) {
      if (method !== 'GET') throw new Error('Unexpected non-GET API request.');
      if (first) { first = false; await barrier(config, 'before-intent'); }
      if (endpoint === 'user') return { login: 'fixture-operator' };
      if (endpoint === 'repos/owner/repo') return { owner: { login: 'fixture-operator' }, permissions: { admin: true } };
      const prefix = 'repos/owner/repo/git/ref/heads/';
      if (!endpoint.startsWith(prefix)) throw new Error('Unexpected API fixture request.');
      const branch = decodeURIComponent(endpoint.slice(prefix.length));
      if (!/^[a-z-]+$/.test(branch)) throw new Error('Unexpected fixture ref.');
      const observed = read(['ls-remote', '--refs', bare, `refs/heads/${branch}`]);
      if (!observed) throw Object.assign(new Error('Absent fixture ref.'), { status: 404 });
      return { object: { sha: observed.split('\t')[0] } };
    },
    preparePrivateHookImpl(options) {
      const hook = preparePrivateHook(options);
      const inline = `const fs=require('fs'); const {runDeliveryHookEntry}=require(${JSON.stringify(hookPath)});` +
        `const {runPrePush}=require(${JSON.stringify(prePushPath)});` +
        `const {makeEvidenceBoundCapture}=require(${JSON.stringify(helperPath)});` +
        'const [descriptorPath, name, url]=process.argv.slice(1);' +
        `const capture=makeEvidenceBoundCapture(process.cwd(),${JSON.stringify(evidence)});` +
        'runDeliveryHookEntry({descriptorPath,argv:[name,url],input:fs.readFileSync(0,"utf8"),' +
        `repositoryImpl(value){if(value!==${JSON.stringify(`file://${bare}`)})throw new Error('Wrong bare transport');return 'owner/repo';},` +
        `runPrePushImpl:options=>runPrePush({...options,captureCandidateImpl:capture,ensureFullGateImpl:()=>{fs.appendFileSync(${JSON.stringify(log)},'unexpected-hook-full-gate\\n');throw Error('Unexpected full gate');}})` +
        '}).catch(()=>{process.exitCode=1;});';
      const launcher = `#!/bin/sh\nset -e\nunset NODE_OPTIONS NODE_PATH\nexec ${posixQuote(process.execPath)} -e ${posixQuote(inline)} ${posixQuote(hook.descriptorPath)} "$@"\n`;
      fs.writeFileSync(path.join(hook.hooksPath, 'pre-push'), launcher, { mode: 0o700 });
      return hook;
    }
  };
}

function sourceFactoryFor(cwd, config) {
  const create = require(path.join(cwd, 'scripts/delivery/source-operations')).createSourceDelivery;
  return options => create({ ...options, ...sourceDependencies(config), commandImpl: {
    async git(args) {
      const last = args.at(-1), pushing = args[2] === 'push';
      if (pushing && (!args.includes('--no-force') || !args.includes('--no-mirror') ||
          !/^[a-f0-9]{40}:refs\/heads\/(?:original-closeout|successor-closeout|confirmed-closeout)$/.test(last))) {
        throw new Error('Unapproved fixture mutation.');
      }
      if (!pushing && args[0] !== 'ls-remote') throw new Error('Unexpected fixture Git operation.');
      const mapped = pushing ? args : args.map(value => value === 'origin' ? config.bare : value);
      const written = execFileSync('/usr/bin/git', mapped, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...bareEnv, ...sourceEnvironment({ home: config.home, control: pushing ? options.control : undefined }) },
        timeout: 30000 }).trim();
      if (pushing) {
        fs.appendFileSync(config.log, `${last}\n`);
        await barrier(config, 'after-effect');
      }
      return written;
    }
  } });
}

async function main(mode, file, args) {
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const cwd = config.cwd;
  if (mode === 'worker') {
    require(path.join(cwd, 'scripts/delivery/cli-worker')).installWorker(process,
      { createSourceDelivery: sourceFactoryFor(cwd, config) });
    return;
  }
  const { runDelivery } = require(path.join(cwd, 'scripts/delivery/cli'));
  const { sourceFactory } = require(path.join(cwd, 'scripts/delivery/cli-process'));
  const outer = supervision.bridgeFromEnvironment();
  const registered = new Map();
  function onObservation(record) {
    if (record.type !== 'registered') return;
    if (!supervision.isSupervisionObservation(record) || record.supervisor.pid !== process.pid) {
      throw new Error('Untrusted fixture supervision observation.');
    }
    const fresh = record.groups.filter(group => {
      if (registered.has(group.pid) && registered.get(group.pid) !== group.start) throw new Error('Fixture group changed.');
      return !registered.has(group.pid);
    });
    registerGroupsSynchronously(fresh, outer);
    fresh.forEach(group => registered.set(group.pid, group.start));
  }
  const createSourceDelivery = mode === 'plan' ? sourceFactoryFor(config.cwd, config) : options => sourceFactory(options, {
    // Both clients use this exact module instance for the native brand checked above.
    createSupervision: supervision.createSupervision,
    createSourceSupervisionEvidence: require('../../scripts/delivery/source-supervision-evidence').createSourceSupervisionEvidence,
    onObservation,
    fork: (_entry, _, opts) => fork(__filename, ['worker', file], { ...opts,
      env: { ...opts.env, NODE_PATH: config.dependencies } })
  });
  const output = await runDelivery(args, { createSourceDelivery });
  process.stdout.on('error', () => {}); // The fixture intentionally drops its foreground stdout client.
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = output.exitCode;
}

const args = process.argv.slice(4);
if (require.main === module) main(process.argv[2], process.argv[3], args).catch(() => { process.exitCode = 1; });
