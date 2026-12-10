'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { trustedDirectory } = require('../../delivery/admin-store-private');

const PIN = 'b8524bf3e428d87f265da9303038d4de3b3ad544223e905cf49025d4a5b2ddbc';
const PREVIOUS_PIN = 'd8e319e15d3afde8bc7759a19192aba924ff3e23203fc29ce61f92f505fdf9bc';
const BINARY_LIMIT = 256 * 1024 * 1024;

function safeArgument(value) {
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9_./-]+$/.test(value) ||
      path.normalize(value) !== value) throw new Error('AE02_PROFILE_PATH');
  return value;
}

function validateSchema(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
      Object.keys(profile).sort().join(',') !== 'binary,password,port,sha256,username,workerCheckout' ||
      profile.sha256 !== PIN || !Number.isInteger(profile.port) || profile.port < 1024 || profile.port > 65535 ||
      typeof profile.username !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(profile.username) ||
      typeof profile.password !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(profile.password)) {
    throw new Error('AE02_PROFILE_SCHEMA');
  }
  safeArgument(profile.binary);
  safeArgument(profile.workerCheckout);
}

function templates(directory, profile) {
  const dir = safeArgument(directory);
  validateSchema(profile);
  const q = JSON.stringify;
  const command = `/usr/bin/node ${profile.workerCheckout}/scripts/local-ci/ae02/cli.js probe-run`;
  const paths = [['dags_dir', 'dags'], ['data_dir', 'data'], ['log_dir', 'logs'],
    ['base_config', 'base.yaml'], ['proc_dir', 'proc'], ['queue_dir', 'queue']];
  return {
    base: '{}\n',
    config: `host: 127.0.0.1\nport: ${profile.port}\ncheck_updates: false\nallow_web_upgrade: false\n` +
      'cors_allowed_origins: []\nterminal:\n  enabled: false\npaths:\n' +
      paths.map(([key, name]) => `  ${key}: ${q(`${dir}/${name}`)}\n`).join('') +
      `auth:\n  mode: basic\n  basic:\n    username: ${q(profile.username)}\n    password: ${q(profile.password)}\n` +
      'permissions:\n  write_dags: false\n  run_dags: false\n' +
      'queues:\n  enabled: true\n  config:\n    - name: ae-pilot\n      max_concurrency: 1\n',
    workflow: `name: probe\nqueue: ae-pilot\nsteps:\n  - id: probe\n    run: ${q(command)}\n`,
  };
}

function checkEntry(filename, directory = false, privateEntry = true) {
  const st = fs.lstatSync(filename);
  if (st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile()) ||
      (!directory && st.nlink !== 1) ||
      (st.uid !== process.getuid() && (privateEntry || st.uid !== 0)) ||
      (st.mode & (privateEntry ? 0o077 : 0o022))) throw new Error('AE02_PROFILE_UNSAFE');
  return st;
}

function openChecked(filename, limit, privateEntry = true) {
  const st = checkEntry(filename, false, privateEntry);
  if (st.size > limit) throw new Error('AE02_PROFILE_SIZE');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const actual = fs.fstatSync(fd);
  if (actual.dev !== st.dev || actual.ino !== st.ino || actual.size !== st.size ||
      actual.nlink !== 1 || actual.uid !== st.uid || actual.mode !== st.mode) {
    fs.closeSync(fd);
    throw new Error('AE02_PROFILE_UNSAFE');
  }
  return { fd, actual };
}

function readChecked(filename, limit, privateEntry = true) {
  const { fd, actual } = openChecked(filename, limit, privateEntry);
  try {
    const hash = crypto.createHash('sha256');
    const chunks = privateEntry ? [] : null;
    const buffer = Buffer.allocUnsafe(Math.min(limit + 1, 64 * 1024));
    let total = 0, count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) {
      total += count;
      if (total > limit) throw new Error('AE02_PROFILE_SIZE');
      hash.update(buffer.subarray(0, count));
      if (chunks) chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
    const end = fs.fstatSync(fd);
    if (total !== actual.size || end.size !== actual.size || end.mtimeMs !== actual.mtimeMs ||
        end.ctimeMs !== actual.ctimeMs || end.nlink !== 1) throw new Error('AE02_PROFILE_UNSAFE');
    return chunks ? Buffer.concat(chunks).toString('utf8') : hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function validateBinary(binary) {
  safeArgument(binary);
  let current = '/';
  for (const part of binary.split('/').filter(Boolean)) {
    current = path.join(current, part);
    checkEntry(current, current !== binary, false);
  }
  const st = checkEntry(binary, false, false);
  if (!(st.mode & 0o111)) throw new Error('AE02_BINARY_UNSAFE');
  if (readChecked(binary, BINARY_LIMIT, false) !== PIN) throw new Error('AE02_BINARY_DIGEST');
}

function loadProfile(store, { createStore, verifyBinary = validateBinary } = {}) {
  if (!store.directory || !path.isAbsolute(store.directory)) throw new Error('AE02_STORE_DIRECTORY');
  const dir = path.join(store.directory, 'profile');
  checkEntry(store.directory, true);
  checkEntry(dir, true);
  const profile = JSON.parse(readChecked(path.join(dir, 'profile.json'), 4096));
  validateSchema(profile);
  try {
    if (trustedDirectory(profile.workerCheckout).uid !== process.getuid()) throw new Error('unsafe owner');
  } catch (_) { throw new Error('AE02_WORKER_PATH'); }
  const factory = createStore || require('./store').createAdmissionStore;
  const workerStore = factory({ cwd: profile.workerCheckout });
  if (workerStore.directory !== store.directory) throw new Error('AE02_WORKER_SCOPE');
  for (const part of ['', 'scripts', 'scripts/local-ci', 'scripts/local-ci/ae02']) {
    checkEntry(path.join(profile.workerCheckout, part), true, false);
  }
  checkEntry(path.join(profile.workerCheckout, 'scripts/local-ci/ae02/cli.js'), false, false);
  verifyBinary(profile.binary);
  const expected = templates(dir, profile);
  const config = path.join(dir, 'config.yaml');
  const workflow = path.join(dir, 'dags', 'probe.yaml');
  for (const subdir of ['dags', 'data', 'logs', 'proc', 'queue']) checkEntry(path.join(dir, subdir), true);
  if (readChecked(config, 16384) !== expected.config ||
      readChecked(path.join(dir, 'base.yaml'), 4096) !== expected.base ||
      readChecked(workflow, 16384) !== expected.workflow) throw new Error('AE02_PROFILE_TEMPLATE');
  return { binary: profile.binary, dir, config, workflow };
}

module.exports = { loadProfile, templates, PIN, PREVIOUS_PIN, checkEntry, readChecked, validateBinary, safeArgument };
