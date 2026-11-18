'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { trustedDirectory, readPrivateRegularFile, writeExclusivePrivateFile } = require('./admin-store-private');
const { sourceRequestIdentity } = require('./source-request-identity');
const { git } = require('../local-ci/candidate-inputs');
const { identity } = require('../local-ci/delivery-supervision');
const { bootId } = require('../local-ci/gate-receipt');
const { registeredEvidenceKinds, PROJECT_CLOSEOUT_V2_CLASS } = require('./source-acceptance');

const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const keys = value => value && !Array.isArray(value) && typeof value === 'object' &&
  Object.keys(value).sort().join(',') === 'evidenceId,kind,requestId,requestIdentity,scope,version';
function locatorContext(cwd, file) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file || fs.realpathSync(cwd) !== cwd) throw new Error('Unsafe locator path.');
  if (git(cwd, ['rev-parse', '--show-toplevel']).trim() !== cwd) throw new Error('Locator requires the checkout root.');
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  if (path.resolve(common) !== common) throw new Error('Unsafe repository scope.');
  const inodes = new Map();
  const { dev, ino } = trustedDirectory(common, { inodeMap: inodes });
  trustedDirectory(path.dirname(file), { privateMode: true, inodeMap: inodes });
  for (const root of [cwd, common]) {
    const relative = path.relative(root, file);
    if (relative === '' || !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && relative !== '..') {
      throw new Error('Locator must be outside repository storage.');
    }
  }
  const scope = crypto.createHash('sha256').update(JSON.stringify({ common, dev, ino })).digest('hex');
  return { common, scope, inodes };
}

function liveProcess(expected, boot) {
  if (!expected || Object.keys(expected).sort().join(',') !== 'bootId,pgid,pid,start' ||
      expected.bootId !== boot || !/^[1-9][0-9]*$/.test(expected.start || '')) return null;
  const process = identity(expected.pid);
  return process.start === expected.start && process.group === expected.pgid &&
    !['Z', 'X', 'x'].includes(process.state) ? process : null;
}

// Positive observation only. A missing, dead, substituted or unbound owner is not termination proof.
function observingLiveRequest({ common, inodes }, requestId, operation) {
  try {
    const root = path.join(common, 'delivery-supervision-v1'), directory = path.join(root, requestId);
    const rootStat = trustedDirectory(root, { privateMode: true, inodeMap: inodes });
    const requestStat = trustedDirectory(directory, { privateMode: true, inodeMap: inodes });
    const file = path.join(directory, 'registry.json');
    const read = () => readPrivateRegularFile(file, { maxBytes: 4096, inodeMap: inodes }).text;
    const bytes = read(), registry = JSON.parse(bytes), boot = bootId();
    if (Object.keys(registry).sort().join(',') !== 'owner,registryId,requestId,storageIdentity,supervisor,version' ||
        registry.version !== 1 || registry.requestId !== requestId || !ID.test(registry.registryId || '') ||
        JSON.stringify(registry.storageIdentity) !== JSON.stringify({ device: requestStat.dev, inode: requestStat.ino,
          rootDevice: rootStat.dev, rootInode: rootStat.ino })) return false;
    const worker = liveProcess(registry.owner, boot), supervisor = liveProcess(registry.supervisor, boot);
    if (!worker || !supervisor || worker.group !== worker.pid || worker.parent !== supervisor.pid) return false;
    if (operation && (operation.owner.pid !== worker.pid || operation.owner.boot !== boot ||
        operation.owner.ticks !== worker.start || operation.coordinationState !== 'current')) return false;
    if (operation) {
      const { text } = readPrivateRegularFile(path.join(directory, 'binding.json'), { maxBytes: 4096, inodeMap: inodes });
      const binding = JSON.parse(text);
      if (binding.version !== 1 || binding.requestId !== requestId || binding.registryId !== registry.registryId ||
          binding.operationId !== operation.operationId || binding.journalBinding !== operation.bindingDigest ||
          binding.registryDigest !== crypto.createHash('sha256').update(bytes).digest('hex') ||
          JSON.stringify(binding.owner) !== JSON.stringify(operation.owner)) return false;
    }
    return read() === bytes && bootId() === boot;
  } catch (_) { return false; }
}

const pushIdentity = (pin, requestId) => sourceRequestIdentity({ kind: 'push', pin, number: null, method: 'PUSH',
  destination: `${pin.repo}:refs/heads/${pin.branch}`, requestId });
function locatorSchema(record) {
  if (!keys(record) || record.version !== 1 || record.kind !== 'push' || !HASH.test(record.scope || '') ||
      !ID.test(record.requestId || '') || !HASH.test(record.requestIdentity || '') || !HASH.test(record.evidenceId || '')) {
    throw new Error('Invalid locator.');
  }
  return record;
}
function retainPushLocator({ cwd, file, requestId, pin, evidenceId }) {
  if (!ID.test(requestId || '') || !HASH.test(evidenceId || '') || !pin ||
      !['repo', 'head', 'tree', 'branch', 'base', 'baseOid'].every(key => typeof pin[key] === 'string')) {
    throw new Error('Invalid locator inputs.');
  }
  const context = locatorContext(cwd, file);
  const kinds = registeredEvidenceKinds({ cwd, evidenceId, commonDir: context.common });
  if (!kinds.v2 || kinds.v1 || kinds.reservationV2) throw new Error('Locator requires registered project-closeout-v2 evidence.');
  const record = { version: 1, kind: 'push', scope: context.scope, requestId,
    requestIdentity: pushIdentity(pin, requestId), evidenceId };
  writeExclusivePrivateFile(file, JSON.stringify(record), { maxBytes: 4096, inodeMap: context.inodes });
  return { requestId, requestIdentity: record.requestIdentity };
}
function observePushLocator({ cwd, file }) {
  let requestId = null;
  try {
    const context = locatorContext(cwd, file);
    const { text } = readPrivateRegularFile(file, { maxBytes: 4096, inodeMap: context.inodes });
    const parsed = locatorSchema(JSON.parse(text));
    if (parsed.scope !== context.scope || JSON.stringify(parsed) !== text) throw new Error('Scope or encoding mismatch.');
    requestId = parsed.requestId;
    const records = require('./source-journal').createSourceJournal({ cwd, commonDir: context.common }).status();
    const matches = records.filter(record => record.requestIdentity === parsed.requestIdentity);
    if (matches.length === 0) return unallocated(requestId, observingLiveRequest(context, requestId));
    if (matches.length !== 1) return unallocated(requestId);
    const record = matches[0];
    if (record.kind !== 'push' || parsed.requestIdentity !== pushIdentity(record.pin, requestId) ||
        record.acceptanceIdentity.policy !== PROJECT_CLOSEOUT_V2_CLASS ||
        record.acceptanceIdentity.receiptId !== parsed.evidenceId) return unallocated(requestId);
    const phases = record.phases.map(p => p.phase);
    const hasIntent = phases.includes('intent');
    const confirmed = phases.includes('terminal') && (record.outcome === 'verified' && hasIntent &&
      phases.includes('verification') || record.outcome === 'rejected' && !hasIntent && record.cleanupState === 'released');
    const running = record.outcome === null && observingLiveRequest(context, requestId, record);
    return { ok: true, readOnly: true, authority: false, releaseHandoffBlocked: true,
      resume: { requestId, operationId: record.operationId, state: confirmed ? 'confirmed' : running ? 'running' : 'unknown',
        hasIntent, outcome: confirmed ? record.outcome : hasIntent && !running ? 'unknown' : null,
        cleanupState: record.cleanupState, coordinationState: record.coordinationState } };
  } catch (_) {
    return unallocated(requestId);
  }
}
function unallocated(requestId, running = false) {
  return { ok: true, readOnly: true, authority: false, releaseHandoffBlocked: true,
    resume: { requestId, operationId: null, state: running ? 'running' : 'unknown',
      hasIntent: null, outcome: null, cleanupState: 'unknown', coordinationState: 'uncertain' } };
}
module.exports = { retainPushLocator, observePushLocator };
