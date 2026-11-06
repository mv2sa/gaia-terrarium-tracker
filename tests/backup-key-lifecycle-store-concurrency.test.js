'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  makeDatabaseConstructor,
  createStoreFixture,
  prepareActiveStore,
  request,
  register,
  uuid
} = require('./helpers/backup-key-lifecycle-store-fixtures');
const {
  createJsonLineReader,
  createChildMonitor,
  nextChildMessage,
  settleOwnedChild,
  CHILD_COMPLETION_TIMEOUT_MS
} = require('./helpers/backup-key-lifecycle-store-concurrency');

const fixtures = [];

function fixture() {
  const created = createStoreFixture();
  fixtures.push(created);
  return created;
}

function childEnvironment() {
  const allowed = ['C07C_NATIVE_BINDING', 'C07C_FIXTURE_ROOT', 'TMPDIR', 'LANG', 'LC_ALL'];
  return Object.fromEntries(allowed.filter(name => typeof process.env[name] === 'string')
    .map(name => [name, process.env[name]]));
}

function releaseWorkerInput(worker) {
  const input = worker.stdin;
  if (!input || input.destroyed || input.writableEnded) return false;
  try { input.end(Buffer.from([1])); return true; }
  catch (_) { return false; }
}

afterEach(() => {
  for (const created of fixtures.splice(0)) {
    try { created.store.close(); }
    catch (error) {
      if (error.code !== 'C07C_UNSETTLED') throw error;
    }
  }
}, 30000);

test('separate SQLite writer commits a real journal while public reads retain and finish the original disjoint intent', async () => {
  const created = fixture();
  const active = prepareActiveStore(created);
  const priorView = created.store.read();
  const originalRequest = request('CREATE_CANDIDATE', active.state.revision,
    { keyId: uuid(102) }, uuid(61001));
  const originalClaim = created.store.claim({ expectedStoreRevision: active.storeRevision,
    request: originalRequest });
  let publicEffects = 0;
  if (originalClaim.changed) publicEffects++;
  expect(publicEffects).toBe(1);

  const leaseRequest = request('LEASE_DECRYPT', active.state.revision,
    { keyId: uuid(101) }, uuid(61002));
  const worker = spawn(process.execPath, [path.join(__dirname, 'helpers',
    'backup-key-lifecycle-store-concurrency-worker.js'), created.notesDir, created.storeRoot,
    created.modelId, JSON.stringify({ expectedStoreRevision: originalClaim.head.storeRevision,
      request: leaseRequest })], { env: childEnvironment(), stdio: ['pipe', 'pipe', 'ignore'] });
  const monitor = createChildMonitor(worker);
  let messages;
  let failure;
  try {
    messages = createJsonLineReader(worker.stdout);
    const waiting = await nextChildMessage(messages, monitor);
    expect(waiting).toEqual({ type: 'commit-ready', journalPresent: true });
    const journal = `${created.databasePath}-journal`;
    expect(require('node:fs').lstatSync(journal).isFile()).toBe(true);
    const duringWrite = created.store.read();
    expect(duringWrite.head.storeRevision).toBe(originalClaim.head.storeRevision);
    expect(duringWrite.operations.map(operation => operation.opId).sort())
      .toEqual([...priorView.operations.map(operation => operation.opId), originalRequest.opId].sort());

    releaseWorkerInput(worker);
    const committed = await nextChildMessage(messages, monitor);
    expect(committed).toEqual({ type: 'claim-complete', changed: true,
      storeRevision: originalClaim.head.storeRevision + 1 });
    expect(await monitor.waitForExit({ timeoutMs: CHILD_COMPLETION_TIMEOUT_MS })).toBe(0);
    expect(monitor.isClosed).toBe(true);
    expect(monitor.closeRecord).toEqual({ code: 0, signal: null });
    expect(require('node:fs').existsSync(journal)).toBe(false);

    const latest = created.store.read();
    expect(latest.operations.map(operation => operation.opId).sort())
      .toEqual([...priorView.operations.map(operation => operation.opId), leaseRequest.opId,
        originalRequest.opId].sort());
    expect(latest.operations.find(operation => operation.opId === leaseRequest.opId).phase).toBe('INTENT');
    const candidateState = register(active.model, active.state, 2);
    const completed = created.store.finish({ expectedStoreRevision: latest.head.storeRevision,
      request: originalRequest, snapshot: active.model.projectPublic(candidateState).snapshot });
    expect(completed.operation.phase).toBe('DONE');
    expect(completed.head.modelRevision).toBe(candidateState.revision);
    expect(publicEffects).toBe(1);
  } catch (error) {
    failure = error;
  } finally {
    try { await settleOwnedChild(monitor, { releaseInput: () => releaseWorkerInput(worker) }); }
    catch (cleanupError) {
      failure = failure ? new AggregateError([failure, cleanupError], 'worker failure and unconfirmed cleanup')
        : cleanupError;
    }
    if (messages) messages.dispose();
    monitor.dispose();
  }
  if (failure) throw failure;
}, 30000);
