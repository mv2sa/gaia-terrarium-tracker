'use strict';

const { createCli } = require('../scripts/local-ci/ae02/cli');

const id = 'b'.repeat(32);
function fixture(initial = 'submitting') {
  let phase = initial;
  const events = [];
  const store = {
    status: jest.fn(async () => ({ version: 1, capacity: 1, requests: [{ id, phase }] })),
    reserve: jest.fn(async () => { events.push('reserve'); }),
    confirm: jest.fn(async () => { events.push('confirm'); phase = 'queued'; }),
    cancel: jest.fn(async () => { events.push('cancel'); if (phase !== 'running') phase = 'cancelled'; }),
    noteDequeue: jest.fn(async (value, confirmed) => { events.push(`note:${value}:${confirmed}`); }),
    expire: jest.fn(),
  };
  const output = [];
  const transport = {
    enqueue: jest.fn(async () => { events.push('enqueue'); return { ok: true }; }),
    dequeue: jest.fn(async () => { events.push('dequeue'); return { ok: false }; }),
  };
  transport.prepareSubmit = jest.fn(() => { events.push('prepare'); return transport.enqueue; });
  const cli = createCli({ store, transport, makeId: () => id, stdout: { write: s => output.push(s) }, stderr: { write() {} } });
  return { cli, store, transport, events, output };
}

test('durable reserve precedes exactly one enqueue and confirmation', async () => {
  const f = fixture();
  expect(await f.cli.main(['submit'])).toBe(0);
  expect(f.events).toEqual(['prepare', 'reserve', 'enqueue', 'confirm']);
  expect(JSON.parse(f.output[0])).toMatchObject({ authority: false, receiptPublished: false });
});

test('ambiguous enqueue retains submitting without retry or confirmation', async () => {
  const f = fixture();
  f.transport.enqueue.mockResolvedValue({ ok: false });
  expect(await f.cli.main(['submit', '--wait'])).toBe(1);
  expect(f.transport.enqueue).toHaveBeenCalledTimes(1);
  expect(f.store.confirm).not.toHaveBeenCalled();
  expect(JSON.parse(f.output[0])).toMatchObject({ id, outcome: 'unknown' });
});

test('invalid profile prevents reservation and any child execution', async () => {
  const f = fixture();
  f.transport.prepareSubmit.mockImplementation(() => { throw new Error('AE02_PROFILE_UNSAFE'); });
  await expect(f.cli.main(['submit'])).rejects.toThrow('AE02_PROFILE_UNSAFE');
  expect(f.store.reserve).not.toHaveBeenCalled();
  expect(f.transport.enqueue).not.toHaveBeenCalled();
  expect(f.transport.dequeue).not.toHaveBeenCalled();
});

test('cancel is recorded before scoped dequeue and uncertainty recorded', async () => {
  const f = fixture('queued');
  await f.cli.main(['cancel', id]);
  expect(f.events).toEqual(['cancel', 'dequeue', `note:${id}:false`]);
  expect(f.transport.dequeue).toHaveBeenCalledWith(id);
});

test('running cancellation never dequeues; wait attaches by exact id', async () => {
  const f = fixture('running');
  expect(await f.cli.main(['cancel', id])).toBe(1);
  expect(f.transport.dequeue).not.toHaveBeenCalled();
  const done = fixture('completed');
  await done.cli.main(['wait', id]);
  expect(done.store.status).toHaveBeenCalledWith(id);
  expect(done.transport.enqueue).not.toHaveBeenCalled();
  await expect(done.cli.main(['wait', '../bad'])).rejects.toThrow('AE02_INVALID_ID');
});

test('probe-run returns failure unless durable phase is completed', async () => {
  const f = fixture('failed');
  const output = [];
  const runProbe = jest.fn();
  const cli = createCli({ store: f.store, transport: f.transport, runProbe,
    stdout: { write: s => output.push(s) } });
  expect(await cli.main(['probe-run'], { DAG_RUN_ID: id })).toBe(1);
  expect(runProbe).toHaveBeenCalledWith({ store: f.store, id });
  expect(JSON.parse(output[0])).toEqual({ id, phase: 'failed', authority: false, receiptPublished: false });
});

test('duplicate worker cannot claim success for historical completion', async () => {
  const f = fixture('completed');
  const runProbe = jest.fn().mockResolvedValueOnce({ performed: false }).mockResolvedValueOnce({ performed: true });
  const cli = createCli({ store: f.store, transport: f.transport, runProbe, stdout: { write() {} } });
  expect(await cli.main(['probe-run'], { DAG_RUN_ID: id })).toBe(1);
  expect(await cli.main(['probe-run'], { DAG_RUN_ID: id })).toBe(0);
});

test.each([100, '1970-01-01T00:00:00.100Z'])('wait expires queued numeric or ISO deadline %s', async deadlineAt => {
  let phase = 'queued';
  const store = {
    status: jest.fn(async () => ({ requests: [{ id, phase, deadlineAt }] })),
    expire: jest.fn(async () => { phase = 'expired'; }),
  };
  const cli = createCli({ store, now: () => 200, sleep: async () => {},
    stdout: { write() {} }, stderr: { write() {} } });
  expect(await cli.main(['wait', id])).toBe(1);
  expect(store.expire).toHaveBeenCalledWith(id);
});

test('refused confirmation returns nonzero', async () => {
  const f = fixture();
  f.store.confirm.mockImplementation(async () => {
    f.store.status.mockResolvedValue({ requests: [{ id, phase: 'refused' }] });
  });
  expect(await f.cli.main(['submit'])).toBe(1);
});
