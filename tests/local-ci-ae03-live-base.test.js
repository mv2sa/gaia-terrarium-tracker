'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { confirmLiveBase, waitForLiveBase } = require('../scripts/local-ci/ae03/live-base');
const { createCli } = require('../scripts/local-ci/ae03/cli');

const sha = 'a'.repeat(40);
const input = { nonce: 'challenge', comparisonBase: sha, readyAt: 100 };
const good = { ref: 'refs/heads/master', object: { type: 'commit', sha } };

test('only the exact coordinator subcommand invokes the live-base reader, never a worker context', async () => {
  const id = 'b'.repeat(32);
  const confirmBase = jest.fn(async () => ({ start: 'live-base-confirmed' }));
  const write = jest.fn();
  const cli = createCli({ confirmBase, stdout: { write } });
  await expect(cli.main(['confirm-start', id, sha])).rejects.toThrow('AE03_USAGE');
  await expect(cli.main(['confirm-start', id], { DAG_RUN_ID: id })).rejects.toThrow('AE03_USAGE');
  expect(confirmBase).not.toHaveBeenCalled();
  await expect(cli.main(['confirm-start', id])).resolves.toBe(0);
  expect(confirmBase).toHaveBeenCalledTimes(1);
  expect(confirmBase).toHaveBeenCalledWith(id);
  expect(JSON.parse(write.mock.calls[0][0])).toEqual({ start: 'live-base-confirmed' });
});

function setup(response = good, overrides = {}) {
  const store = { startInput: jest.fn(() => input), confirmStart: jest.fn(() => true) };
  const remote = jest.fn(async () => response);
  const createReadonlyRemote = jest.fn(() => remote);
  return { store, remote, createReadonlyRemote,
    run: () => confirmLiveBase({ store, id: 'id', cwd: '/checkout' },
      { createReadonlyRemote, now: () => 200, monotonic: () => 10, ...overrides }) };
}

describe('coordinator live base proof', () => {
  test('binds the fixed repository and endpoint and confirms only the challenged base', async () => {
    const t = setup();
    await expect(t.run()).resolves.toBe(true);
    expect(t.createReadonlyRemote).toHaveBeenCalledWith({
      cwd: '/checkout', repository: 'mv2sa/gaia-terrarium-tracker', allowHistorical: true, signal: expect.any(AbortSignal)
    });
    expect(t.remote).toHaveBeenCalledWith({ endpoint: 'repos/mv2sa/gaia-terrarium-tracker/git/ref/heads/master' });
    expect(t.store.confirmStart).toHaveBeenCalledWith('id', { nonce: input.nonce, comparisonBase: sha, observedAt: 200 });
  });

  test('rejects moved live base as stale', async () => {
    const t = setup({ ...good, object: { ...good.object, sha: 'b'.repeat(40) } });
    await expect(t.run()).rejects.toMatchObject({ code: 'AE03_LIVE_BASE_STALE' });
    expect(t.store.confirmStart).not.toHaveBeenCalled();
  });

  test.each([null, {}, { ...good, ref: 'refs/heads/other' },
    { ...good, object: { type: 'tag', sha } }, { ...good, object: { type: 'commit', sha: 'bad' } }])(
    'rejects malformed response %#', async response => {
      const t = setup(response);
      await expect(t.run()).rejects.toMatchObject({ code: 'AE03_LIVE_BASE_UNAVAILABLE' });
      expect(t.store.confirmStart).not.toHaveBeenCalled();
    });

  test('rejects remote errors and expired completion even if timeout callback was delayed', async () => {
    const error = setup();
    error.remote.mockRejectedValue(new Error('offline'));
    await expect(error.run()).rejects.toMatchObject({ code: 'AE03_LIVE_BASE_UNAVAILABLE' });
    const clock = jest.fn().mockReturnValueOnce(0).mockReturnValueOnce(15000);
    const expired = setup(good, { monotonic: clock });
    await expect(expired.run()).rejects.toMatchObject({ code: 'AE03_LIVE_BASE_UNAVAILABLE' });
    expect(expired.store.confirmStart).not.toHaveBeenCalled();
  });

  test('rejects missing challenge and failed confirmation safely', async () => {
    const t = setup();
    t.store.startInput.mockReturnValue(null);
    await expect(t.run()).rejects.toMatchObject({ code: 'AE03_LIVE_BASE_UNAVAILABLE' });
    expect(t.remote).not.toHaveBeenCalled();
    const failed = setup();
    failed.store.confirmStart.mockImplementation(() => { throw new Error('expired'); });
    await expect(failed.run()).rejects.toMatchObject({ code: 'AE03_LIVE_BASE_UNAVAILABLE' });
  });
});

describe('worker event watcher', () => {
  let directory;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ae03-watch-')); });
  afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

  test('observes state change without polling', async () => {
    let status = 'waiting';
    const store = { directory, startStatus: jest.fn(() => status) };
    const result = waitForLiveBase({ store, id: 'id', nonce: 'n', deadlineAt: Date.now() + 5000 });
    status = 'confirmed';
    fs.writeFileSync(path.join(directory, 'state.json'), 'confirmed');
    await expect(result).resolves.toBe(true);
    expect(store.startStatus).toHaveBeenCalledWith('id', 'n');
  });

  test('ignores temporary-file events and observes the published state record', async () => {
    const startStatus = jest.fn(() => 'waiting');
    const watcher = { on: jest.fn(), close: jest.fn() };
    let notify;
    const watch = (_directory, callback) => { notify = callback; return watcher; };
    const result = waitForLiveBase({ store: { directory, startStatus }, id: 'id', nonce: 'n',
      deadlineAt: Date.now() + 5000 }, { watch });
    expect(startStatus).toHaveBeenCalledTimes(1);
    notify('rename', 'state.json.tmp');
    expect(startStatus).toHaveBeenCalledTimes(1);
    startStatus.mockReturnValue('confirmed');
    notify('rename', 'state.json');
    await expect(result).resolves.toBe(true);
    expect(watcher.close).toHaveBeenCalledTimes(1);
  });

  test.each(['confirmed', 'refused', 'unknown'])('checks initial %s state after subscribing', async status => {
    const store = { directory, startStatus: () => status };
    await expect(waitForLiveBase({ store, id: 'id', nonce: 'n', deadlineAt: Date.now() + 5000 }))
      .resolves.toBe(status === 'confirmed');
  });

  test('fails closed on abort, expired deadline, missing directory and status error', async () => {
    const controller = new AbortController();
    controller.abort();
    const store = { directory, startStatus: () => { throw new Error('bad'); } };
    await expect(waitForLiveBase({ store, signal: controller.signal, deadlineAt: Date.now() + 5000 })).resolves.toBe(false);
    await expect(waitForLiveBase({ store, deadlineAt: Date.now() - 1 })).resolves.toBe(false);
    await expect(waitForLiveBase({ store: { ...store, directory: '/missing/ae03' }, deadlineAt: Date.now() + 5000 })).resolves.toBe(false);
    await expect(waitForLiveBase({ store, deadlineAt: Date.now() + 5000 })).resolves.toBe(false);
  });

  test('fails closed when aborted while waiting', async () => {
    const controller = new AbortController();
    const result = waitForLiveBase({ store: { directory, startStatus: () => 'waiting' },
      deadlineAt: Date.now() + 5000, signal: controller.signal });
    controller.abort();
    await expect(result).resolves.toBe(false);
  });
});
