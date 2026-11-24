'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { fork } = require('child_process');
const { verifySourceRetentionTestRepository } = require('../../scripts/delivery/source-history-isolation');
const { waitForChildClose, waitForChildMessage } = require('./delivery-waits');

const ID = /^[a-f0-9]{32}$/;
const script = path.resolve(__filename);
const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C', TMPDIR: os.tmpdir() };

function fixtureIdentity(cwd, common) {
  if (common !== path.join(cwd, '.git') || fs.realpathSync(cwd) !== cwd || fs.realpathSync(common) !== common) {
    throw new Error('Invalid fixture launch identity.');
  }
  const root = fs.lstatSync(cwd), git = fs.lstatSync(common), uid = process.getuid();
  if (!root.isDirectory() || !git.isDirectory() || root.uid !== uid || git.uid !== uid ||
      (root.mode & 0o077) !== 0 || (git.mode & 0o077) !== 0) throw new Error('Invalid fixture launch identity.');
  return { uid, root: [root.dev, root.ino], git: [git.dev, git.ino] };
}

function sameFixtureIdentity(expected, cwd, common) {
  try {
    return equal(fixtureIdentity(cwd, common), expected);
  } catch (_) { return false; }
}

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function issueLaunchTicket(cwd, common, role, identity = fixtureIdentity(cwd, common)) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const name = `.native-fixture-launch-${nonce}.json`;
  const value = { version: 1, cwd, common, ...identity, issuerPid: process.pid, role, nonce };
  const bytes = JSON.stringify(value);
  const file = path.join(common, name);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0), 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  catch (error) { fs.closeSync(fd); try { fs.unlinkSync(file); } catch (_) {} throw error; }
  fs.closeSync(fd);
  const stat = fs.lstatSync(file);
  return { message: { kind: 'native-fixture-ticket-v1', name, role }, file, bytes,
    ticketIdentity: [stat.dev, stat.ino], cwd, common, identity };
}

function cleanupLaunchTicket(ticket) {
  try {
    const stat = fs.lstatSync(ticket.file);
    if (stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 &&
        equal([stat.dev, stat.ino], ticket.ticketIdentity) && fs.readFileSync(ticket.file, 'utf8') === ticket.bytes) {
      fs.unlinkSync(ticket.file);
    }
  } catch (_) {}
}

function consumeLaunchTicket(message, cwd, common, role) {
  try {
    if (!message || message.kind !== 'native-fixture-ticket-v1' || message.role !== role ||
        typeof message.name !== 'string' || !/^\.native-fixture-launch-[a-f0-9]{64}\.json$/.test(message.name) ||
        path.basename(message.name) !== message.name) return false;
    const identity = fixtureIdentity(cwd, common), file = path.join(common, message.name);
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.uid !== identity.uid || before.nlink !== 1 || (before.mode & 0o077) !== 0) return false;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    let bytes;
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile() || opened.nlink !== 1 ||
          opened.uid !== identity.uid || (opened.mode & 0o077) !== 0) return false;
      bytes = fs.readFileSync(fd, 'utf8');
      const after = fs.lstatSync(file);
      if (after.dev !== before.dev || after.ino !== before.ino) return false;
    } finally { fs.closeSync(fd); }
    const ticket = JSON.parse(bytes);
    if (bytes !== JSON.stringify(ticket) || !equal(Object.keys(ticket).sort(),
      ['version', 'cwd', 'common', 'uid', 'root', 'git', 'issuerPid', 'role', 'nonce'].sort()) ||
        ticket.version !== 1 || ticket.cwd !== cwd || ticket.common !== common || ticket.uid !== process.getuid() ||
        ticket.issuerPid !== process.ppid || ticket.role !== role || !/^[a-f0-9]{64}$/.test(ticket.nonce) ||
        !equal({ uid: ticket.uid, root: ticket.root, git: ticket.git }, identity)) return false;
    const current = fs.lstatSync(file);
    if (current.dev !== before.dev || current.ino !== before.ino) return false;
    fs.unlinkSync(file);
    if (!equal(fixtureIdentity(cwd, common), identity)) return false;
    return ticket;
  } catch (_) { return false; }
}

function receiveLaunchTicket(role, cwd, common, timeoutMs = 5000) {
  if (!process.connected) return Promise.reject(new Error('Legacy fixture ticket unavailable.'));
  return new Promise((resolve, reject) => {
    const settle = (error, ticket) => {
      deadline.removeEventListener('abort', onDeadline);
      process.removeListener('message', onMessage);
      process.removeListener('disconnect', onDisconnect);
      if (error) reject(error); else resolve(ticket);
    };
    const deadline = AbortSignal.timeout(timeoutMs);
    const onDeadline = () => settle(new Error('Legacy fixture ticket deadline.'));
    const onDisconnect = () => settle(new Error('Legacy fixture ticket unavailable.'));
    const onMessage = message => {
      if (message?.kind !== 'native-fixture-ticket-v1') return;
      const ticket = consumeLaunchTicket(message, cwd, common, role);
      if (!ticket) return onDisconnect();
      settle(null, ticket);
    };
    deadline.addEventListener('abort', onDeadline, { once: true });
    process.on('message', onMessage);
    process.once('disconnect', onDisconnect);
  });
}
function scoped(repository, cwd) {
  const common = verifySourceRetentionTestRepository(repository, cwd);
  if (common !== repository.common) throw new Error('Fixture common directory changed.');
  return { cwd, common };
}

async function subprocess(mode, repository, cwd, method) {
  const { common } = scoped(repository, cwd);
  const ticket = mode === 'legacy-operation' ?
    issueLaunchTicket(cwd, common, 'legacy-operation') : null;
  let child, closed;
  try {
    child = fork(script, [mode, cwd, common, method || ''], { cwd, env, execArgv: [],
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    closed = waitForChildClose(child, { timeoutMs: 45000 });
    const message = waitForChildMessage(child, { timeoutMs: 45000, closedValue: null });
    if (ticket) child.send(ticket.message, error => { if (error && child.exitCode === null) child.kill('SIGTERM'); });
    const [result, end] = await Promise.all([message, closed]);
    if (end.code !== 0 || end.signal !== null || result?.ok !== true) {
      throw new Error(result?.error || 'Native history fixture did not settle cleanly.');
    }
    return result.value;
  } catch (error) {
    if (child && child.exitCode === null && child.signalCode === null) {
      const settled = waitForChildClose(child);
      child.kill('SIGTERM');
      await settled;
    }
    throw error;
  } finally { if (ticket) cleanupLaunchTicket(ticket); }
}

function recordedHistoryUnbound(repository, cwd = repository?.cwd) {
  scoped(repository, cwd);
  return subprocess('unbound', repository, cwd);
}

function recordedHistoryOperation(repository, method, cwd = repository?.cwd) {
  if (!['push', 'pr', 'merge'].includes(method)) throw new Error('Unsupported fixture operation.');
  scoped(repository, cwd);
  return subprocess('operation', repository, cwd, method);
}

function recordedLegacyHistoryOperation(repository, method, cwd = repository?.cwd) {
  if (!['push', 'pr', 'merge'].includes(method)) throw new Error('Unsupported fixture operation.');
  scoped(repository, cwd);
  return subprocess('legacy-operation', repository, cwd, method);
}

async function childUnbound(cwd, common) {
  const { createSupervision } = require('../../scripts/local-ci/delivery-supervision');
  const { createSourceSupervisionEvidence } = require('../../scripts/delivery/source-supervision-evidence');
  const admissionApi = require('../../scripts/delivery/source-supervision-admission');
  const requestId = admissionApi.proposeSourceSupervisionRequestId(cwd);
  if (!requestId) throw new Error('Expected enabled source history control.');
  const admission = admissionApi.acquireSourceSupervisionAdmission(cwd, 'source', requestId);
  admissionApi.claimSourceHistoryRequest(admission, cwd);
  let worker, recorder, supervision, publishedId, workerClosed;
  try {
    recorder = createSourceSupervisionEvidence({ cwd, requestId });
    supervision = await createSupervision({ requestId, rootPid: () => worker?.pid, onObservation(record) {
      if (record.type === 'registered' && record.sequence === 1) {
        publishedId = record.requestId;
        return admissionApi.registerSourceSupervision(admission, cwd, () => recorder.onObservation(record));
      }
      return recorder.onObservation(record);
    } });
    worker = fork(script, ['worker', cwd, common], { cwd, env, execArgv: [], detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    workerClosed = waitForChildClose(worker);
    workerClosed.catch(() => {});
    const registered = waitForChildMessage(worker);
    worker.send(supervision.control);
    if ((await registered).registered !== true) throw new Error('Fixture worker did not register.');
    const observed = await supervision.terminate();
    if (observed.cleanup !== 'confirmed') throw new Error('Native fixture group did not settle.');
    admission.release();
    if (publishedId !== requestId) throw new Error('Native publication ID did not match its admission.');
    return { requestId: publishedId, operationId: null, result: { ok: true, cleanup: observed.cleanup } };
  } finally {
    if (supervision) await supervision.close();
    if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill('SIGTERM');
    if (workerClosed) await workerClosed;
  }
}

async function childOperation(cwd, common, method, workerMode = 'worker-operation', controllerTicket) {
  const { operation } = require('../../scripts/delivery/cli-process');
  let requestId;
  const fixtureFork = (_script, args, setup) => {
    const child = fork(script, [workerMode, cwd, common], { ...setup, env });
    if (workerMode === 'legacy-worker-operation') {
      child.once('spawn', () => {
        try {
          const { uid, root, git } = controllerTicket;
          const identity = { uid, root, git };
          if (!sameFixtureIdentity(identity, cwd, common)) throw new Error('Legacy fixture identity changed.');
          const ticket = issueLaunchTicket(cwd, common, 'legacy-worker-operation', identity);
          child.once('exit', () => cleanupLaunchTicket(ticket));
          child.send(ticket.message, error => {
            if (error) { cleanupLaunchTicket(ticket); if (child.exitCode === null) child.kill('SIGTERM'); }
          });
        } catch (_) { child.kill('SIGTERM'); }
      });
    }
    return child;
  };
  const result = await operation('source', { cwd }, method, {
    fork: fixtureFork,
    onObservation(record) { if (record.type === 'registered') requestId = record.requestId; }
  });
  if (result?.ok !== true || !ID.test(result.operationId || '') || !ID.test(requestId || '')) {
    throw new Error(`Fixture operation failed: ${JSON.stringify(result)}`);
  }
  return { requestId, operationId: result.operationId, result };
}

function installOperationWorker(common) {
  const { installWorker } = require('../../scripts/delivery/cli-worker');
  const { createSourceJournal } = require('../../scripts/delivery/source-journal');
  const { currentSupervision } = require('../../scripts/local-ci/delivery-supervision');
  const fs = require('fs');
  const pin = { repo: 'fixture/history', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'fixture',
    base: 'main', baseOid: 'c'.repeat(40) };
  const accepted = { runId: 'native-fixture', fingerprint: 'native-fixture', candidateTree: pin.tree,
    comparisonBase: pin.baseOid };
  installWorker(process, { createSourceDelivery: deps => Object.fromEntries(['push', 'pr', 'merge'].map(kind =>
    [kind, async () => {
      const cwd = process.cwd();
      const journal = createSourceJournal({ cwd, commonDir: common });
      const tx = journal.begin(kind, pin, kind === 'push' ? null : 41, deps.requestId, accepted);
      await currentSupervision().bindOperation(tx.operationId);
      tx.intent();
      fs.writeFileSync(path.join(cwd, `native-fixture-${tx.operationId}`), tx.operationId, { flag: 'wx', mode: 0o600 });
      tx.verification();
      tx.finish('verified');
      if (tx.close().lockState !== 'released') throw new Error('Fixture reservation was not released.');
      return { ok: true, operationId: tx.operationId, ...(kind === 'push' ? { pushed: true } :
        { number: 41, ...(kind === 'pr' ? { created: true } : { merged: true }) }) };
    }])) });
}

if (require.main === module) {
  const [mode, cwd, common, method] = process.argv.slice(2);
  const { sourceSupervisionCommon } = require('../../scripts/delivery/source-supervision-admission');
  const { assertSourceHistoryIdle } = require('../../scripts/delivery/source-history-control');
  const legacyMode = mode === 'legacy-operation' || mode === 'legacy-worker-operation';
  const history = legacyMode ? null : assertSourceHistoryIdle(common);
  if (!['worker', 'worker-operation', 'legacy-operation', 'legacy-worker-operation', 'unbound', 'operation'].includes(mode) ||
      cwd !== process.cwd() || sourceSupervisionCommon(cwd) !== common ||
      (legacyMode ? history !== null : !history) ||
      (legacyMode && (fs.existsSync(path.join(common, 'delivery-source-history-v2')) ||
        fs.existsSync(path.join(common, 'delivery-source-history-v2-adoption.json'))))) {
    throw new Error('Invalid isolated source-history subprocess.');
  }
  const legacyTask = (role, run) => receiveLaunchTicket(role, cwd, common).then(ticket => {
    if (!equal(fixtureIdentity(cwd, common), { uid: ticket.uid, root: ticket.root, git: ticket.git }) ||
        fs.existsSync(path.join(common, 'delivery-source-history-v2')) ||
        fs.existsSync(path.join(common, 'delivery-source-history-v2-adoption.json'))) {
      throw new Error('Legacy fixture ticket unavailable.');
    }
    return run(ticket);
  });
  if (mode === 'worker') {
    process.once('message', control => require('../../scripts/local-ci/delivery-supervision')
      .connectSupervision(control).then(() => process.send({ registered: true }))
      .catch(() => { process.exitCode = 1; }));
  } else if (mode === 'worker-operation' || mode === 'legacy-worker-operation') {
    if (mode === 'legacy-worker-operation') {
      const queued = [];
      const queueStart = message => { if (message?.type === 'start') queued.push(message); };
      process.on('message', queueStart);
      legacyTask('legacy-worker-operation', () => {
        installOperationWorker(common);
        process.removeListener('message', queueStart);
        if (queued.length !== 1) throw new Error('Legacy fixture worker start unavailable.');
        process.emit('message', queued[0]);
      }).catch(() => { process.exitCode = 1; if (process.connected) process.disconnect(); });
    } else installOperationWorker(common);
  } else {
    const run = ticket => mode === 'unbound' ? childUnbound(cwd, common) :
      childOperation(cwd, common, method, mode === 'legacy-operation' ? 'legacy-worker-operation' : 'worker-operation', ticket);
    const task = mode === 'legacy-operation' ? legacyTask('legacy-operation', run) : run();
    task.then(value => { if (process.connected) process.send({ ok: true, value }, () => process.disconnect()); })
      .catch(error => {
        process.exitCode = 1;
        if (process.connected) process.send({ ok: false, error: error.message }, () => process.disconnect());
      });
  }
}

module.exports = { recordedHistoryUnbound, recordedHistoryOperation, recordedLegacyHistoryOperation };
