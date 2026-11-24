'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork, execFileSync } = require('child_process');
const { operation, sourceFactory } = require('../scripts/delivery/cli-process');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { verifySourceTermination } = require('../scripts/delivery/source-supervision-evidence');
const { acquireSourceSupervisionAdmission } = require('../scripts/delivery/source-supervision-admission');
const { waitForJsonFile } = require('./helpers/delivery-waits');
const modulePath = name => JSON.stringify(path.resolve(__dirname, '../scripts', name));
const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) };
const accepted = { runId: 'run-1', fingerprint: 'fingerprint-1', candidateTree: pin.tree, comparisonBase: pin.baseOid };
let root, child;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-supervisor-integration-'));
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  fs.chmodSync(path.join(root, '.git'), 0o700);
});
afterEach(() => {
  if (child) { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { /* Reaped. */ } }
  fs.rmSync(root, { recursive: true, force: true });
  child = undefined;
});
function fixtureFork() {
  const worker = path.join(root, 'worker.js');
  fs.writeFileSync(worker, `
    const fs = require('fs'), path = require('path');
    const { installWorker } = require(${modulePath('delivery/cli-worker')});
    const { createSourceJournal } = require(${modulePath('delivery/source-journal')});
    const { currentSupervision } = require(${modulePath('local-ci/delivery-supervision')});
    installWorker(process, { createSourceDelivery: deps => ({
      status: async () => ({ok:true, operations:[]}),
      pr: async ({body}) => {
        if (Buffer.byteLength(body) !== 1024 * 1024) throw new Error('Private fixture input differs');
        return {ok:true, created:false, number:7};
      },
      push: async () => {
        const journal = createSourceJournal({cwd:deps.cwd, ...(deps.stateDir ? {stateDir:deps.stateDir} : {})});
        const handle = journal.begin('push', ${JSON.stringify(pin)}, undefined, deps.requestId, ${JSON.stringify(accepted)});
        await currentSupervision().bindOperation(handle.operationId);
        const bindingPath = path.join(deps.cwd, '.git/delivery-supervision-v1', deps.requestId, 'binding.json');
        const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
        if (binding.operationId !== handle.operationId || binding.owner.pid !== process.pid) throw new Error('Binding absent');
        handle.intent();
        fs.writeFileSync('effect-marker', JSON.stringify({operationId:handle.operationId, requestId:deps.requestId}));
        if (!deps.signal.aborted) await new Promise(resolve => deps.signal.addEventListener('abort', resolve, {once:true}));
        return {ok:false, operationId:handle.operationId, outcome:'unknown'};
      }
    }) });
  `);
  return (_module, args, options) => { child = fork(worker, args, options); return child; };
}
test.each([false, true])('production default recorder binds before effect and retains cancellation identity with independent sealed proof; external=%s', async external => {
  const controller = new AbortController(), stateDir = external ? path.join(root, 'external-state') : undefined;
  const pending = operation('source', { cwd: root, signal: controller.signal, ...(stateDir ? { stateDir } : {}) }, 'push', {
    fork: fixtureFork(), runtimeMs: 15000
  });
  const { operationId, requestId } = await waitForJsonFile(path.join(root, 'effect-marker'));
  const dir = path.join(root, '.git/delivery-supervision-v1', requestId);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'binding.json'), 'utf8')).operationId).toBe(operationId);
  controller.abort();
  expect(await pending).toEqual({ ok: false, cleanup: 'confirmed', operationId, outcome: 'unknown' });
  expect(fs.existsSync(path.join(dir, 'seal.json'))).toBe(true);
  const journal = createSourceJournal({ cwd: root, ...(stateDir ? { stateDir } : {}) });
  const operationRecord = journal.read(operationId), before = JSON.stringify(operationRecord);
  expect(verifySourceTermination({ cwd: root, ...(stateDir ? { stateDir } : {}), operation: operationRecord }))
    .toMatchObject({ operationId, ownerState: 'terminated', registryComplete: true, groupsChecked: true });
  expect(JSON.stringify(journal.read(operationId))).toBe(before);
}, 20000);

test('real read-only status directly reads source records without a worker or evidence root', async () => {
  const forbidden = jest.fn(() => { throw new Error('No child or socket permitted.'); });
  const result = await sourceFactory({ cwd: root }, { fork: forbidden, createSupervision: forbidden,
    createSourceSupervisionEvidence: forbidden }).status({});
  expect(result).toMatchObject({ ok: true, operations: [], readOnly: true, authority: false });
  expect(result.capacity).toEqual({ state: 'known', native: { limit: 272, live: 0, pending: 0 },
    journal: { limit: 256, operations: 0, pending: 0, observations: 0, recoveryIntents: 0 } });
  expect(forbidden).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(root, '.git/delivery-supervision-v1'))).toBe(false);
  expect(fs.existsSync(path.join(root, '.git/delivery-supervision-admission-v1'))).toBe(false);
});

test('a real worker exit before native registration leaves no writer marker or native record', async () => {
  const script = path.join(root, 'unregistered-worker.js');
  fs.writeFileSync(script, 'process.once("message", () => { process.exitCode = 1; process.disconnect(); });\n');
  const forkBeforeRegistration = (_file, args, setup) => { child = fork(script, args, setup); return child; };
  expect(await operation('source', { cwd: root }, 'push', { fork: forkBeforeRegistration }))
    .toMatchObject({ ok: false, cleanup: 'confirmed' });
  expect(fs.existsSync(path.join(root, '.git/delivery-supervision-v1'))).toBe(false);
  expect(fs.readdirSync(path.join(root, '.git/delivery-supervision-admission-v1/writers'))).toEqual([]);
  const maintenance = acquireSourceSupervisionAdmission(root, 'maintenance');
  maintenance.release();
}, 20000);

test('supervisor setup refusal never forks and releases its unused writer reservation', async () => {
  const forkBeforeRegistration = jest.fn();
  const setup = jest.fn(async () => { throw new Error('fixture socket setup unavailable'); });
  expect(await operation('source', { cwd: root }, 'push', { fork: forkBeforeRegistration, createSupervision: setup }))
    .toMatchObject({ ok: false, cleanup: 'unstarted', error: { code: 'SUPERVISION_ADMISSION_REFUSED' } });
  expect(setup).toHaveBeenCalledTimes(1);
  expect(forkBeforeRegistration).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(root, '.git/delivery-supervision-v1'))).toBe(false);
  expect(fs.readdirSync(path.join(root, '.git/delivery-supervision-admission-v1/writers'))).toEqual([]);
  const maintenance = acquireSourceSupervisionAdmission(root, 'maintenance');
  maintenance.release();
}, 20000);

test('actual PR IPC accepts a one-MiB private body with worst-case sixfold JSON escaping', async () => {
  const body = '\u0001'.repeat(1024 * 1024);
  expect(Buffer.byteLength(JSON.stringify({ body }))).toBeGreaterThan(6 * 1024 * 1024);
  expect(await operation('source', { cwd: root, title: 'Private fixture', body }, 'pr', { fork: fixtureFork() }))
    .toEqual({ ok: true, created: false, number: 7 });
}, 20000);
