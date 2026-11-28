'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { trustedDirectory } = require('../../delivery/admin-store-private');
const { PIN, checkEntry, readChecked, validateBinary, safeArgument } = require('../ae02/profile');

function schema(p) {
  if (!p || Object.keys(p).sort().join(',') !==
      'binary,password,port,scratchParent,sha256,username,workerCheckout' ||
      p.sha256 !== PIN || !Number.isInteger(p.port) || p.port < 1024 || p.port > 65535 ||
      typeof p.username !== 'string' || typeof p.password !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(p.username) || !/^[A-Za-z0-9_-]{16,128}$/.test(p.password)) {
    throw new Error('AE03_PROFILE_SCHEMA');
  }
  for (const value of [p.binary, p.workerCheckout, p.scratchParent]) safeArgument(value);
}

function templates(directory, p) {
  safeArgument(directory); schema(p);
  const q = JSON.stringify;
  const paths = [['dags_dir', 'dags'], ['data_dir', 'data'], ['log_dir', 'logs'],
    ['base_config', 'base.yaml'], ['proc_dir', 'proc'], ['queue_dir', 'queue']];
  return {
    base: '{}\n',
    config: `host: 127.0.0.1\nport: ${p.port}\ncheck_updates: false\nallow_web_upgrade: false\n` +
      'cors_allowed_origins: []\nterminal:\n  enabled: false\npaths:\n' +
      paths.map(([key, name]) => `  ${key}: ${q(`${directory}/${name}`)}\n`).join('') +
      `auth:\n  mode: basic\n  basic:\n    username: ${q(p.username)}\n    password: ${q(p.password)}\n` +
      'permissions:\n  write_dags: false\n  run_dags: false\n' +
      'queues:\n  enabled: true\n  config:\n    - name: ae-pilot\n      max_concurrency: 1\n',
    workflow: `name: ci-all\nqueue: ae-pilot\nmax_clean_up_time_sec: 180\nsteps:\n` +
      `  - id: ci_all\n    run: ${q(`/usr/bin/node ${p.workerCheckout}/scripts/local-ci/ae03/cli.js worker`)}\n`,
  };
}

function loadProfile(store, { verifyBinary = validateBinary, createStore } = {}) {
  const dir = path.join(store.directory, 'profile');
  checkEntry(store.directory, true); checkEntry(dir, true);
  const raw = readChecked(path.join(dir, 'profile.json'), 4096);
  const p = JSON.parse(raw); schema(p);
  const identities = [];
  for (const value of [p.workerCheckout, p.scratchParent]) {
    const st = trustedDirectory(value);
    if (st.uid !== process.getuid()) throw new Error('AE03_PROFILE_PATH');
    identities.push([st.dev, st.ino]);
  }
  const factory = createStore || require('./store').createPilotStore;
  if (factory({ cwd: p.workerCheckout }).directory !== store.directory) throw new Error('AE03_PROFILE_SCOPE');
  for (const part of ['', 'scripts', 'scripts/local-ci', 'scripts/local-ci/ae03']) {
    if (checkEntry(path.join(p.workerCheckout, part), true, false).uid !== process.getuid()) {
      throw new Error('AE03_PROFILE_OWNER');
    }
  }
  checkEntry(path.join(p.workerCheckout, 'scripts/local-ci/ae03/cli.js'), false, false);
  verifyBinary(p.binary);
  const expected = templates(dir, p);
  for (const subdir of ['dags', 'data', 'logs', 'proc', 'queue']) {
    const st = checkEntry(path.join(dir, subdir), true);
    identities.push([st.dev, st.ino]);
  }
  const dags = path.join(dir, 'dags');
  const entries = fs.readdirSync(dags).sort().join(',');
  if (entries === 'ci-all.yaml,wiki') {
    // Stock Dagu creates this internal directory on startup, even in read-only mode.
    const wiki = path.join(dags, 'wiki');
    checkEntry(wiki, true, false);
    if (fs.readdirSync(wiki).length !== 0) throw new Error('AE03_PROFILE_TEMPLATE');
  } else if (entries !== 'ci-all.yaml') {
    throw new Error('AE03_PROFILE_TEMPLATE');
  }
  const config = path.join(dir, 'config.yaml'), workflow = path.join(dir, 'dags', 'ci-all.yaml');
  if (readChecked(config, 16384) !== expected.config ||
      readChecked(path.join(dir, 'base.yaml'), 4096) !== expected.base ||
      readChecked(workflow, 16384) !== expected.workflow) throw new Error('AE03_PROFILE_TEMPLATE');
  for (const filename of [dir, path.join(dir, 'profile.json'), config, path.join(dir, 'base.yaml'), workflow,
    path.join(p.workerCheckout, 'scripts/local-ci/ae03/cli.js')]) {
    const st = fs.lstatSync(filename);
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  const identity = crypto.createHash('sha256').update(JSON.stringify({ raw, expected, identities })).digest('hex');
  return { ...p, dir, config, workflow, identity };
}

module.exports = { loadProfile, templates };
