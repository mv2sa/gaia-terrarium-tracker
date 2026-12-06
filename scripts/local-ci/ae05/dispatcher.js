'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { identity, groupAlive } = require('../delivery-supervision');
const { readPrivateRegularFile } = require('../../delivery/admin-store-private');
const { assertDispatcherHost } = require('./host-custody');

// Bind the trusted operator's separately started stock dispatcher before
// acquiring the lease. A dashboard status is not a liveness observation.
function bindDispatcher(plan) {
  const recorded = JSON.parse(readPrivateRegularFile(path.join(plan.inputDirectory, 'dispatcher.json'), { maxBytes: 2048 }).text);
  if (!recorded || Object.keys(recorded).sort().join(',') !== 'boot,pid,start' ||
      recorded.boot !== plan.boot || !Number.isSafeInteger(recorded.pid) || recorded.pid < 2 ||
      typeof recorded.start !== 'string' || !/^[1-9]\d*$/.test(recorded.start)) throw new Error('AE05_DAGU_OWNER_UNKNOWN');
  const found = identity(recorded.pid);
  const processPath = `/proc/${recorded.pid}`;
  const binary = fs.realpathSync(path.join(processPath, 'exe'));
  const args = fs.readFileSync(path.join(processPath, 'cmdline'), 'utf8').split('\0');
  const config = path.join(plan.profileDirectory, 'config.yaml');
  if (found.start !== recorded.start || found.group !== found.pid || fs.statSync(processPath).uid !== process.getuid() ||
      binary !== plan.dagu || args.join('\0') !== [binary, 'start-all', '--config', config, '--context', 'local', ''].join('\0')) {
    throw new Error('AE05_DAGU_OWNER_UNKNOWN');
  }
  const dispatcher = { ...found, boot: recorded.boot };
  assertDispatcherHost(dispatcher, plan.hostView, plan.boot);
  return dispatcher;
}

function dispatcherSettled(owner) {
  try {
    const found = identity(owner.pid);
    if (found.start !== owner.start || !['Z', 'X'].includes(found.state)) return false;
  } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes(error?.code)) return false;
  }
  try { return !groupAlive(owner.group); } catch (_) { return false; }
}

module.exports = { bindDispatcher, dispatcherSettled };
