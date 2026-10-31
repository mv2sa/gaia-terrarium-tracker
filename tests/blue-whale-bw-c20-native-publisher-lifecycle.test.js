'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const file = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/native-qualification-process.js');

// Evaluate the actual public helper with in-memory process/store boundaries.
// No native publisher, care data, database, or production injection seam is used.
function harness() {
  const children = [];
  const state = { missingProof: false };
  const closeDatabase = jest.fn();
  const open = jest.fn(() => ({ close: closeDatabase, prepare: sql => ({ get: (...args) => {
    if (sql.includes('FROM sensor_generations')) return { producer_id: 'producer', generation_id: 'generation' };
    if (sql.includes('MAX(sequence)')) return { maximum: 1 };
    return state.missingProof ? undefined : { sequence: args[2] };
  } }) }));
  const fork = jest.fn(() => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null; child.signalCode = null;
    child.send = jest.fn();
    child.kill = jest.fn(signal => {
      child.signalCode = signal;
      child.emit('exit', null, signal);
      child.emit('close', null, signal);
      return true;
    });
    children.push(child);
    return child;
  });
  const module = { exports: {} };
  const dependencies = {
    fs: { realpathSync: value => value }, path,
    child_process: { fork, spawnSync: jest.fn() },
    'better-sqlite3': class Database {},
    '../../../lib/sensor-authority-store-v10': { openSensorAuthorityRequestV10: open }
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, __dirname: path.dirname(file), setTimeout, clearTimeout,
    process: { execPath: '/fixture/node', env: {} },
    require: name => {
      if (!Object.hasOwn(dependencies, name)) throw new Error('Unexpected dependency');
      return dependencies[name];
    }
  }, { filename: file });
  const outcome = module.exports.exerciseNativeProcessConcurrency({ dbPath: '/fixture/authority.sqlite' })
    .then(value => ({ value }), error => ({ error }));
  async function ready() {
    for (const child of children) child.emit('message', { type: 'ready' });
    await Promise.resolve(); await Promise.resolve();
    for (const child of children) expect(child.send).toHaveBeenCalledWith({ type: 'run' });
  }
  function exit(child, code = 0, signal = null) {
    child.exitCode = code; child.signalCode = signal;
    child.emit('exit', code, signal);
  }
  return { children, state, open, closeDatabase, outcome, ready, exit };
}

describe('native publisher terminal lifecycle', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    try { expect(jest.getTimerCount()).toBe(0); }
    finally { jest.useRealTimers(); }
  });
  test('accepts ready → exit(0) → buffered committed → close(0), then reopens to prove identities', async () => {
    const h = harness();
    await h.ready();
    for (const child of h.children) h.exit(child);
    expect(h.open).toHaveBeenCalledTimes(1);
    for (const child of h.children) {
      child.emit('message', { type: 'committed' });
      child.emit('close', 0, null);
    }
    expect(await h.outcome).toMatchObject({ value: { status: 'PASSED', committedSequences: [11, 12] } });
    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.closeDatabase).toHaveBeenCalledTimes(2);
    for (const child of h.children) expect(child.kill).not.toHaveBeenCalled();
  });
  test('missing committed at close is refused, never inferred from exit zero', async () => {
    const h = harness(); await h.ready();
    for (const child of h.children) { h.exit(child); child.emit('close', 0, null); }
    expect((await h.outcome).error.message).toContain('Native publisher failed (0)');
    expect(h.open).toHaveBeenCalledTimes(1);
  });
  test('missing ready is refused even if committed was observed', async () => {
    const h = harness();
    for (const child of h.children) {
      child.emit('message', { type: 'committed' }); h.exit(child); child.emit('close', 0, null);
    }
    expect((await h.outcome).error.message).toContain('Native publisher failed (0)');
    for (const child of h.children) expect(child.send).not.toHaveBeenCalled();
  });
  test('nonzero close refuses after draining stderr emitted after exit', async () => {
    const h = harness(); await h.ready();
    for (const child of h.children) {
      child.emit('message', { type: 'committed' }); h.exit(child, 2);
      child.stderr.emit('data', Buffer.from('late diagnostic'));
      child.emit('close', 2, null);
    }
    expect((await h.outcome).error.message).toContain('Native publisher failed (2): late diagnostic');
    expect(h.open).toHaveBeenCalledTimes(1);
  });
  test('signal termination refuses despite committed IPC', async () => {
    const h = harness(); await h.ready();
    for (const child of h.children) {
      child.emit('message', { type: 'committed' }); h.exit(child, null, 'SIGTERM');
      child.emit('close', null, 'SIGTERM');
    }
    expect((await h.outcome).error.message).toContain('Native publisher failed (SIGTERM)');
  });
  test('process error rejects readiness and cleans up the sibling', async () => {
    const h = harness();
    h.children[0].emit('error', new Error('fixture launch error'));
    expect((await h.outcome).error.message).toBe('fixture launch error');
    expect(h.children[1].kill).toHaveBeenCalledWith('SIGKILL');
  });
  test('bounded deadline kills pending publishers and refuses', async () => {
    const h = harness();
    jest.advanceTimersByTime(15000);
    expect((await h.outcome).error.message).toContain('bounded readiness/commit deadline');
    for (const child of h.children) expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });
  test('successful terminal IPC never substitutes for reopened database proof', async () => {
    const h = harness(); h.state.missingProof = true; await h.ready();
    for (const child of h.children) {
      child.emit('message', { type: 'committed' }); h.exit(child); child.emit('close', 0, null);
    }
    expect((await h.outcome).error.message).toContain('missing after reopen');
    expect(h.closeDatabase).toHaveBeenCalledTimes(2);
  });
});
