'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { readPrivateRegularFile, trustedDirectory, writeExclusivePrivateFile } = require('../../delivery/admin-store-private');
const { createTransport } = require('../ae03/transport');
const { templates, validateBinary } = require('./dagu-profile');
const { checkEntry } = require('../ae02/profile');
const { digest } = require('../candidate-inputs');

const parts = ['dags', 'data', 'logs', 'proc', 'queue'];

function profileFor(plan, workerEntry, auth) {
  return templates(plan.profileDirectory, {
    port: plan.profilePort, capacity: plan.capacity,
    bridgeAddress: path.join(plan.socketDirectory, 'admit.sock'), workerEntry, ...auth,
  });
}

function filesFrom(profile) {
  return [['config.yaml', profile.config], ['base.yaml', profile.base], ['dags/ci-all.yaml', profile.workflow]];
}

function prepareProfile(plan, workerEntry) {
  validateBinary(plan.dagu);
  if (fs.readdirSync(plan.profileDirectory).length || fs.readdirSync(plan.socketDirectory).length) {
    throw new Error('AE05_PROFILE_NOT_PRISTINE');
  }
  const auth = { username: randomBytes(18).toString('hex'), password: randomBytes(24).toString('hex') };
  const profile = profileFor(plan, workerEntry, auth);
  for (const name of parts) fs.mkdirSync(path.join(plan.profileDirectory, name), { mode: 0o700 });
  writeExclusivePrivateFile(path.join(plan.profileDirectory, 'auth.json'), JSON.stringify({
    ...auth, grantDigest: digest(JSON.stringify(plan))
  }));
  for (const [name, bytes] of filesFrom(profile)) writeExclusivePrivateFile(path.join(plan.profileDirectory, name), bytes);
}

function loadProfile(plan, workerEntry) {
  validateBinary(plan.dagu);
  const { profileDirectory: directory } = plan;
  const auth = JSON.parse(readPrivateRegularFile(path.join(directory, 'auth.json'), { maxBytes: 1024 }).text);
  if (!auth || Object.keys(auth).sort().join(',') !== 'grantDigest,password,username' ||
      auth.grantDigest !== digest(JSON.stringify(plan))) throw new Error('AE05_PROFILE_AUTH');
  const expected = filesFrom(profileFor(plan, workerEntry, { username: auth.username, password: auth.password }));
  for (const name of parts) trustedDirectory(path.join(directory, name), { privateMode: true });
  for (const [name, bytes] of expected) {
    if (readPrivateRegularFile(path.join(directory, name), { maxBytes: 4096 }).text !== bytes) throw new Error('AE05_PROFILE_CHANGED');
  }
  const dags = fs.readdirSync(path.join(directory, 'dags')).sort().join(',');
  if (dags !== 'ci-all.yaml' && dags !== 'ci-all.yaml,wiki') throw new Error('AE05_PROFILE_CHANGED');
  if (dags.endsWith(',wiki')) {
    const wiki = path.join(directory, 'dags', 'wiki');
    checkEntry(wiki, true, false);
    if (fs.readdirSync(wiki).length) throw new Error('AE05_PROFILE_CHANGED');
  }
  const config = path.join(directory, 'config.yaml');
  const workflow = path.join(directory, 'dags', 'ci-all.yaml');
  const bridgeAddress = path.join(plan.socketDirectory, 'admit.sock');
  const consumed = path.join(directory, 'consumed.json');
  if (fs.existsSync(consumed)) throw new Error('AE05_PROFILE_ALREADY_USED');
  function consume() {
    writeExclusivePrivateFile(consumed, JSON.stringify({ boot: plan.boot, grantDigest: auth.grantDigest }));
  }
  function status(id) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('AE05_DAGU_ID');
    const transport = createTransport({ store: { transportProfile: () => ({ binary: plan.dagu, dir: directory, config, workflow }) } });
    return transport.status(id).then(result => result.ok);
  }
  return { bridgeAddress, status, consume };
}

module.exports = { prepareProfile, loadProfile };
