'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createObservationLogStore } = require('../lib/observation-log-store');
const { createFeedbackTransactionStore } = require('../lib/feedback-transaction-store');

const roots = [];
function root() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-tx-')); roots.push(dir); return dir; }
function sha(line) { return crypto.createHash('sha256').update(Buffer.from(line)).digest('hex'); }
function fixture(failAt) {
  const dir = root(); const store = createObservationLogStore({ fs, path });
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: store, failAt });
  return { dir, tx };
}
function input(line, overrides = {}) {
  const replacement = { image: 'a.jpg', value: 2, feedback_event_id: 'event-1' };
  return {
    eventId: 'event-1', payload: { feedback: 'confirm' }, expectedEpoch: 'epoch-1', targets: [{ identity: path.normalize('a.jpg'), count: 1 }],
    observations: { '2026-01-01-observations.jsonl': [{ line_index: 0, before_sha256: sha(line), replacement }] },
    calibration: { fileName: 'feedback.jsonl', records: [{ record_id: 'record-1', event_id: 'event-1', resident_id: 'gaia' }] },
    ...overrides
  };
}
afterAll(() => roots.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

test('commits duplicate plans across sorted files and preserves unrelated bytes', async () => {
  const { dir, tx } = fixture(); const a = JSON.stringify({ image: 'a.jpg', value: 1 }); const b = JSON.stringify({ image: 'b.jpg', value: 1 });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${a}\nmalformed\n\n${a}\n`);
  fs.writeFileSync(path.join(dir, '2026-01-02-observations.jsonl'), `${b}\r\n`);
  const command = input(a, { observations: {
    '2026-01-02-observations.jsonl': [{ line_index: 0, before_sha256: sha(`${b}\r`), replacement: { image: 'b.jpg', feedback_event_id: 'event-1' } }],
    '2026-01-01-observations.jsonl': [0, 3].map(line_index => ({ line_index, before_sha256: sha(a), replacement: { image: 'a.jpg', feedback_event_id: 'event-1', line_index } }))
  }, targets: [{ identity: path.normalize('a.jpg'), count: 2 }, { identity: path.normalize('b.jpg'), count: 1 }] });
  await expect(tx.commit(dir, command)).resolves.toMatchObject({ committed: true, eventId: 'event-1' });
  const first = fs.readFileSync(path.join(dir, '2026-01-01-observations.jsonl'), 'utf8');
  expect(first).toContain('malformed\n\n'); expect((first.match(/"feedback_event_id":"event-1"/g) || [])).toHaveLength(2);
  expect(fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8')).toContain('"record_id":"record-1"');
  expect(fs.existsSync(tx.markerPath(dir, 'event-1'))).toBe(false);
  expect(fs.existsSync(tx.receiptPath(dir, 'event-1'))).toBe(true);
});

test.each(['after-marker', 'after-observation:2026-01-01-observations.jsonl', 'before-calibration', 'after-calibration-rename', 'before-marker-removal'])('recovers exactly once after %s', async failAt => {
  let fail = true; const { dir, tx } = fixture(point => fail && point === failAt); const line = JSON.stringify({ image: 'a.jpg', value: 1 });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING', eventId: 'event-1' });
  expect(fs.existsSync(tx.markerPath(dir, 'event-1'))).toBe(true); fail = false;
  await expect(tx.recover(dir, 'event-1')).resolves.toMatchObject({ committed: true });
  await expect(tx.recover(dir, 'event-1')).resolves.toEqual({ committed: true, already: true });
  const calibration = fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8');
  expect((calibration.match(/"record_id":"record-1"/g) || [])).toHaveLength(1);
});

test('same event is idempotent, payload conflict is rejected, and successor is preserved', async () => {
  let fail = true; const { dir, tx } = fixture(point => fail && point === 'before-calibration'); const line = JSON.stringify({ image: 'a.jpg', value: 1 }); const command = input(line);
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(tx.commit(dir, command)).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${JSON.stringify({ image: 'a.jpg', value: 3, feedback_event_id: 'event-1', successor: true })}\n`);
  fail = false; await tx.commit(dir, command);
  expect(fs.readFileSync(path.join(dir, '2026-01-01-observations.jsonl'), 'utf8')).toContain('"successor":true');
  await expect(tx.commit(dir, { ...command, payload: { feedback: 'different' } })).rejects.toMatchObject({ code: 'FEEDBACK_EVENT_CONFLICT' });
});

test('rejects a symlinked feedback transaction directory without writing outside the terrarium', async () => {
  const dir = root(); const outside = root(); fs.symlinkSync(outside, path.join(dir, '.feedback-transactions'));
  const line = JSON.stringify({ image: 'a.jpg' }); fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_STORAGE_INSECURE' });
  expect(fs.readdirSync(outside)).toEqual([]);
});

test('rejects a symlinked ancestor before transaction IO', async () => {
  const parent = root(); const real = path.join(parent, 'real'); fs.mkdirSync(path.join(real, 'terrarium'), { recursive: true });
  const alias = path.join(parent, 'alias'); fs.symlinkSync(real, alias);
  const dir = path.join(alias, 'terrarium'); const line = JSON.stringify({ image: 'a.jpg' }); fs.writeFileSync(path.join(real, 'terrarium', '2026-01-01-observations.jsonl'), `${line}\n`);
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_STORAGE_INSECURE' });
  expect(fs.existsSync(path.join(real, 'terrarium', '.feedback-transactions'))).toBe(false);
});

test.each([
  ['event mismatch', marker => { marker.eventId = 'other-event'; }],
  ['observation escape', marker => { marker.plans[0].fileName = '../outside.jsonl'; }],
  ['calibration escape', marker => { marker.calibration.fileName = '../outside.jsonl'; }]
])('recovery rejects untrusted marker %s before writes', async (_label, corrupt) => {
  const { dir, tx } = fixture(); const line = JSON.stringify({ image: 'a.jpg' }); fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  let fail = true; const pendingTx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }), failAt: point => fail && point === 'after-marker' });
  await expect(pendingTx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  const markerFile = pendingTx.markerPath(dir, 'event-1'); const marker = JSON.parse(fs.readFileSync(markerFile)); corrupt(marker); fs.writeFileSync(markerFile, JSON.stringify(marker)); fail = false;
  await expect(tx.recover(dir, 'event-1')).rejects.toMatchObject({ code: 'FEEDBACK_TRANSACTION_INVALID' });
  expect(fs.readFileSync(path.join(dir, '2026-01-01-observations.jsonl'), 'utf8')).toBe(`${line}\n`);
  expect(fs.existsSync(path.join(path.dirname(dir), 'outside.jsonl'))).toBe(false);
});

test('durably creates and fsyncs the transaction root before acquiring its lock', async () => {
  const dir = root(); const line = JSON.stringify({ image: 'a.jpg' }); fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const calls = []; const transactionRoot = path.join(dir, '.feedback-transactions');
  const lock = jest.fn(async (lockDir, fn) => {
    expect(lockDir).toBe(path.join(transactionRoot, 'transaction.lock'));
    expect(fs.lstatSync(transactionRoot).isDirectory()).toBe(true);
    calls.push('lock'); return fn();
  });
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }), withFileMutationLock: lock });
  await tx.commit(dir, input(line));
  expect(calls).toEqual(['lock']);
});

test('CAS and calibration conflicts retain the marker for operator-visible recovery', async () => {
  const { dir, tx } = fixture(); const line = JSON.stringify({ image: 'a.jpg', value: 1 });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${JSON.stringify({ image: 'concurrent' })}\n`);
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  expect(fs.existsSync(tx.markerPath(dir, 'event-1'))).toBe(true);
});

test('a concurrently added duplicate aborts before the first planned write', async () => {
  const { dir, tx } = fixture(); const line = JSON.stringify({ image: 'a.jpg', value: 1 });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n${line}\n`);
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  expect(fs.readFileSync(path.join(dir, '2026-01-01-observations.jsonl'), 'utf8')).toBe(`${line}\n${line}\n`);
});

test('rejects malformed commands and calibration never enters observation lock names', async () => {
  const dir = root(); const locked = [];
  const observationLogStore = { withObservationFilesLocked: async (_dir, names, fn) => { locked.push(...names); return fn(); } };
  const tx = createFeedbackTransactionStore({ fs, observationLogStore });
  await expect(tx.commit(dir, { eventId: '../bad', payload: {} })).rejects.toMatchObject({ code: 'FEEDBACK_TRANSACTION_INVALID' });
  const line = JSON.stringify({ image: 'a.jpg' }); fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await tx.commit(dir, input(line)); expect(locked).toEqual(['2026-01-01-observations.jsonl']);
});

test('lists and recovers pending transaction markers, while receipts are idempotent', async () => {
  let fail = true;
  const { dir, tx } = fixture(point => fail && point === 'after-marker');
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  expect(tx.pendingFeedbackTransactions(dir)).toHaveLength(1);
  fail = false;
  await expect(tx.recoverPendingFeedbackTransactions(dir)).resolves.toEqual([{ committed: true, eventId: 'event-1' }]);
  expect(tx.pendingFeedbackTransactions(dir)).toEqual([]);
  await expect(tx.commit(dir, input(line))).resolves.toEqual({ committed: true, already: true, eventId: 'event-1' });
});

test('surfaces marker-write failures and cleans temporary marker files', async () => {
  const dir = root();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const broken = Object.create(fs);
  broken.writeSync = jest.fn(() => { throw new Error('write failed'); });
  const tx = createFeedbackTransactionStore({ fs: broken, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(tx.commit(dir, input(line))).rejects.toThrow('write failed');
  expect(fs.readdirSync(path.join(dir, '.feedback-transactions'))).toEqual([]);
});

test('reports a pending commit when marker is visible but directory sync fails', async () => {
  const dir = root();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const broken = Object.create(fs);
  const originalOpen = fs.openSync.bind(fs);
  broken.openSync = jest.fn((file, flags, ...rest) => {
    if (flags === 'r' && path.basename(file) === '.feedback-transactions') throw new Error('directory sync failed');
    return originalOpen(file, flags, ...rest);
  });
  const tx = createFeedbackTransactionStore({ fs: broken, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  expect(fs.existsSync(tx.markerPath(dir, 'event-1'))).toBe(true);
});

test('covers public API validation and empty-root recovery paths', async () => {
  const dir = root();
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(tx.recoverPendingFeedbackTransactions(dir)).resolves.toEqual([]);
  expect(tx.pendingFeedbackTransactions(dir)).toEqual([]);
  await expect(tx.recover(dir, 'missing-event')).resolves.toEqual({ committed: true, already: true });
  await expect(tx.commit(dir, null)).rejects.toThrow('Payload is required.');
  await expect(tx.commit(dir, { eventId: 'event-1', payload: [], payloadId: 'bad' })).rejects.toThrow('Payload is required.');
  const base = { eventId: 'event-1', payload: { ok: true } };
  await expect(tx.commit(dir, { ...base, payloadId: 'bad' })).rejects.toThrow('Payload ID does not match payload.');
  await expect(tx.commit(dir, { ...base, observations: { 'nested/file.jsonl': {} } })).rejects.toThrow('Invalid observation filename.');
  await expect(tx.commit(dir, { ...base, observations: { 'x-observations.jsonl': {} } })).rejects.toThrow('Invalid observation CAS plan.');
  await expect(tx.commit(dir, { ...base, observations: { 'x-observations.jsonl': { line_index: 0, before_sha256: '', replacement: {} } } })).rejects.toThrow('Observation replacement must contain');
  await expect(tx.commit(dir, { ...base, targets: [{ identity: '', count: 1 }] })).rejects.toThrow('Invalid feedback target invariant.');
  await expect(tx.commit(dir, { ...base, expectedEpoch: '../bad' })).rejects.toThrow('Invalid expectedEpoch.');
  await expect(tx.commit(dir, { ...base, observationDir: '../bad' })).rejects.toThrow('Invalid observation directory.');
  await expect(tx.commit(dir, { ...base, calibration: { fileName: 'wrong', records: [] } })).rejects.toThrow('Invalid calibration publication.');
});

test('accepts a dot observation directory and omits optional publication fields', async () => {
  const { dir, tx } = fixture();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const command = input(line, { observationDir: '.', calibration: undefined, targets: undefined, expectedEpoch: undefined });
  await expect(tx.commit(dir, command)).resolves.toMatchObject({ committed: true });
});

test('rejects a successor CAS conflict and missing observation line during recovery', async () => {
  const { dir, tx } = fixture();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${JSON.stringify({ image: 'other.jpg' })}\n`);
  await expect(tx.commit(dir, input(line))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), '');
  await expect(tx.recover(dir, 'event-1')).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING', cause: expect.objectContaining({ code: 'FEEDBACK_CAS_CONFLICT' }) });
});

test('retains a marker for a direct successor CAS conflict', async () => {
  const { dir, tx } = fixture();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${JSON.stringify({ image: 'other.jpg' })}\n`);
  await expect(tx.commit(dir, input(line, { targets: [] }))).rejects.toMatchObject({
    code: 'FEEDBACK_COMMIT_PENDING',
    cause: expect.objectContaining({ code: 'FEEDBACK_CAS_CONFLICT', message: 'Observation CAS successor conflict.' })
  });
});

test('uses idempotent recovery when only a receipt remains', async () => {
  const { dir, tx } = fixture();
  fs.mkdirSync(path.join(dir, '.feedback-transactions'));
  fs.writeFileSync(tx.receiptPath(dir, 'event-1'), JSON.stringify({ eventId: 'event-1' }));
  await expect(tx.recover(dir, 'event-1')).resolves.toEqual({ committed: true, already: true });
});

test('commits a transaction with default optional collections', async () => {
  const dir = root();
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(tx.commit(dir, { eventId: 'defaults', payload: { ok: true } })).resolves.toEqual({ committed: true, eventId: 'defaults' });
});

test('rejects malformed marker structures and calibration records during recovery', async () => {
  const { dir, tx } = fixture();
  fs.mkdirSync(path.join(dir, '.feedback-transactions'));
  const marker = { version: 2, eventId: 'bad', payload: {}, payloadId: 'bad', plans: {}, targets: [], expectedEpoch: null };
  fs.writeFileSync(tx.markerPath(dir, 'bad'), JSON.stringify(marker));
  await expect(tx.recover(dir, 'bad')).rejects.toThrow('Payload ID does not match payload.');
  const valid = input(JSON.stringify({ image: 'a.jpg' }), { observations: {}, targets: [], calibration: undefined });
  fs.writeFileSync(tx.markerPath(dir, 'event-1'), JSON.stringify({ version: 2, eventId: 'event-1', payload: valid.payload, payloadId: require('crypto').createHash('sha256').update(Buffer.from(JSON.stringify(valid.payload))).digest('hex'), plans: [], targets: [], expectedEpoch: null, calibration: { fileName: 'feedback.jsonl', records: [{ event_id: 'wrong', record_id: 'r' }] } }));
  await expect(tx.recover(dir, 'event-1')).rejects.toThrow('Invalid calibration event.');
});

test('rejects missing dependencies and unsafe storage paths through the public factory', () => {
  expect(() => createFeedbackTransactionStore()).toThrow('observationLogStore is required');
  const dir = root();
  const file = path.join(dir, 'not-a-directory'); fs.writeFileSync(file, 'x');
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }) });
  expect(() => tx.pendingFeedbackTransactions(file)).toThrow('Feedback path component is unsafe.');
  expect(() => tx.pendingFeedbackTransactions(path.join(dir, 'missing'))).toThrow('Feedback path is unavailable:');
});

test('rejects invalid marker versions, plans, targets, and epochs before applying them', async () => {
  const { dir, tx } = fixture();
  fs.mkdirSync(path.join(dir, '.feedback-transactions'));
  const payload = { ok: true }; const payloadId = sha(JSON.stringify(payload));
  const marker = value => ({ version: 2, eventId: 'marker', payload, payloadId, expectedEpoch: null, plans: [], targets: [], ...value });
  const cases = [
    ['version', { version: 1 }, 'Invalid feedback transaction marker.'],
    ['plans', { plans: {} }, 'Invalid observation plans.'],
    ['targets', { targets: {} }, 'Invalid feedback targets.'],
    ['epoch', { expectedEpoch: '../bad' }, 'Invalid expectedEpoch.'],
    ['directory', { observationDir: '../bad' }, 'Invalid observation directory.']
  ];
  for (const [name, change, message] of cases) {
    const file = tx.markerPath(dir, `marker-${name}`);
    fs.writeFileSync(file, JSON.stringify(marker({ eventId: `marker-${name}`, ...change })));
    await expect(tx.recover(dir, `marker-${name}`)).rejects.toThrow(message);
  }
});

test('covers calibration conflicts, missing CAS lines, and target inventory changes', async () => {
  const { dir, tx } = fixture();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const command = input(line, { targets: [], calibration: { fileName: 'feedback.jsonl', records: [{ record_id: 'r', event_id: 'event-1' }] } });
  fs.writeFileSync(path.join(dir, 'feedback.jsonl'), JSON.stringify({ record_id: 'r', event_id: 'event-1', changed: true }) + '\n');
  await expect(tx.commit(dir, command)).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING', cause: expect.objectContaining({ code: 'FEEDBACK_CALIBRATION_CONFLICT' }) });
  fs.rmSync(path.join(dir, '.feedback-transactions'), { recursive: true });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(tx.commit(dir, input(line, { observations: { '2026-01-01-observations.jsonl': { line_index: 4, before_sha256: sha(line), replacement: { image: 'a.jpg', feedback_event_id: 'event-1' } } }, targets: [] }))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
});

test('rejects changed target inventory before applying observations', async () => {
  const { dir, tx } = fixture();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(tx.commit(dir, input(line, { targets: [{ identity: path.normalize('a.jpg'), count: 2 }] }))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING', cause: expect.objectContaining({ code: 'FEEDBACK_CAS_CONFLICT' }) });
});

test('exercises marker write-all, short writes, and temporary cleanup', async () => {
  const dir = root();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const partial = Object.create(fs); let writes = 0;
  partial.writeSync = jest.fn((fd, data, offset, length, position) => {
    writes += 1; return writes === 1 ? Math.max(1, Math.floor(length / 2)) : length;
  });
  const tx = createFeedbackTransactionStore({ fs: partial, observationLogStore: createObservationLogStore({ fs, path }), failAt: 'after-marker' });
  await expect(tx.commit(dir, input(line, { targets: [], calibration: undefined }))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING' });
  expect(partial.writeSync).toHaveBeenCalled();

  const short = Object.create(fs);
  short.writeSync = jest.fn(() => 0);
  const failing = createFeedbackTransactionStore({ fs: short, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(failing.commit(root(), { eventId: 'short', payload: { ok: true } })).rejects.toThrow('Short write while writing feedback marker.');
});

test('covers calibration separator and existing-identical records', async () => {
  const { dir, tx } = fixture();
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const record = { record_id: 'r', event_id: 'event-1' };
  fs.writeFileSync(path.join(dir, 'feedback.jsonl'), JSON.stringify(record));
  await expect(tx.commit(dir, input(line, { targets: [], calibration: { fileName: 'feedback.jsonl', records: [record] } }))).resolves.toMatchObject({ committed: true });
  expect(fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8')).toBe(JSON.stringify(record));
});

test('retains pending markers when verification or inventory checks fail', async () => {
  const line = JSON.stringify({ image: 'a.jpg' });
  let tamper = false;
  const first = fixture(point => {
    if (point === 'after-observation:2026-01-01-observations.jsonl') tamper = true;
    if (tamper && point === 'before-calibration') fs.writeFileSync(path.join(first.dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  });
  fs.writeFileSync(path.join(first.dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(first.tx.commit(first.dir, input(line, { targets: [], calibration: undefined }))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING', cause: expect.objectContaining({ code: 'FEEDBACK_CAS_CONFLICT' }) });

  const dir = root(); const lockStore = { withObservationFilesLocked: async (observationDir, _files, fn) => { fs.writeFileSync(path.join(observationDir, '2026-01-02-observations.jsonl'), 'x\n'); return fn(); } };
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: lockStore });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(tx.commit(dir, input(line, { targets: [], calibration: undefined }))).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING', cause: expect.objectContaining({ code: 'FEEDBACK_CAS_CONFLICT' }) });
});

test('covers calibration verification failure, receipt conflicts, malformed markers, and pending filtering', async () => {
  const { dir, tx } = fixture();
  fs.mkdirSync(path.join(dir, '.feedback-transactions'));
  const payload = { ok: true }; const payloadId = sha(JSON.stringify(payload));
  fs.writeFileSync(tx.markerPath(dir, 'broken'), '{not-json');
  await expect(tx.recover(dir, 'broken')).rejects.toThrow(SyntaxError);
  await expect(() => tx.pendingFeedbackTransactions(dir)).toThrow(SyntaxError);
  fs.rmSync(tx.markerPath(dir, 'broken'));
  fs.writeFileSync(path.join(dir, 'feedback.jsonl'), '');
  fs.writeFileSync(tx.markerPath(dir, 'cal'), JSON.stringify({ version: 2, eventId: 'cal', payload, payloadId, plans: [], targets: [], expectedEpoch: null, calibration: { fileName: 'feedback.jsonl', records: [{ record_id: 'r', event_id: 'cal' }] } }));
  const unreadable = Object.create(fs);
  unreadable.readFileSync = jest.fn((file, ...args) => String(file).endsWith('feedback.jsonl') ? Buffer.alloc(0) : fs.readFileSync(file, ...args));
  const verifyTx = createFeedbackTransactionStore({ fs: unreadable, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(verifyTx.recover(dir, 'cal')).rejects.toMatchObject({ code: 'FEEDBACK_COMMIT_PENDING', cause: expect.objectContaining({ code: 'FEEDBACK_CALIBRATION_CONFLICT' }) });
  fs.writeFileSync(tx.receiptPath(dir, 'receipt'), JSON.stringify({ payloadId, payload }));
  await expect(tx.commit(dir, { eventId: 'receipt', payload })).resolves.toEqual({ committed: true, already: true, eventId: 'receipt' });
  await expect(tx.commit(dir, { eventId: 'receipt', payload: { other: true } })).rejects.toMatchObject({ code: 'FEEDBACK_EVENT_CONFLICT' });
  fs.writeFileSync(path.join(dir, '.feedback-transactions', 'ignore.done.json'), '{}');
  fs.writeFileSync(path.join(dir, '.feedback-transactions', 'ignore.txt'), '{}');
  expect(tx.pendingFeedbackTransactions(dir)).toHaveLength(1);
});

test('covers optional marker and calibration parsing branches plus receipt marker conflict', async () => {
  const { dir, tx } = fixture();
  const payload = { ok: true }; const payloadId = sha(JSON.stringify(payload));
  fs.mkdirSync(path.join(dir, '.feedback-transactions'));
  const marker = { version: 2, eventId: 'optional', payload, payloadId, expectedEpoch: null, plans: [], targets: [], observationDir: '.', calibration: undefined };
  fs.writeFileSync(tx.markerPath(dir, 'optional'), JSON.stringify(marker));
  await expect(tx.recover(dir, 'optional')).resolves.toMatchObject({ committed: true });
  fs.writeFileSync(tx.markerPath(dir, 'different'), JSON.stringify({ ...marker, eventId: 'different', payload: { changed: true }, payloadId: sha(JSON.stringify({ changed: true })) }));
  await expect(tx.commit(dir, { eventId: 'different', payload })).rejects.toMatchObject({ code: 'FEEDBACK_EVENT_CONFLICT' });
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  await expect(tx.commit(dir, { eventId: 'new', payload, observations: { '2026-01-01-observations.jsonl': { line_index: 0, before_sha256: sha(line), replacement: { feedback_event_id: 'new' } } }, targets: [], calibration: { fileName: 'feedback.jsonl', records: [{ record_id: 'new-record', event_id: 'new' }] } })).resolves.toMatchObject({ committed: true });
  expect(fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8')).toContain('new-record');
});

test('surfaces non-ENOENT filesystem failures through public APIs', async () => {
  const dir = root(); const broken = Object.create(fs);
  broken.lstatSync = jest.fn(() => { const error = new Error('EIO'); error.code = 'EIO'; throw error; });
  const tx = createFeedbackTransactionStore({ fs: broken, observationLogStore: createObservationLogStore({ fs, path }) });
  expect(() => tx.pendingFeedbackTransactions(dir)).toThrow('EIO');
  const line = JSON.stringify({ image: 'a.jpg' }); fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const readBroken = Object.create(fs); readBroken.readFileSync = jest.fn((file, ...args) => { if (String(file).endsWith('2026-01-01-observations.jsonl')) { const error = new Error('bytes EIO'); error.code = 'EIO'; throw error; } return fs.readFileSync(file, ...args); });
  const readTx = createFeedbackTransactionStore({ fs: readBroken, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(readTx.commit(dir, input(line, { targets: [], calibration: undefined }))).rejects.toMatchObject({ cause: expect.objectContaining({ message: 'bytes EIO' }) });
});

test('rejects an unsafe transaction root immediately after creating it', async () => {
  const dir = root(); const wrapped = Object.create(fs); const target = path.join(dir, '.feedback-transactions');
  wrapped.lstatSync = jest.fn(file => file === target && fs.existsSync(target)
    ? { isSymbolicLink: () => true, isDirectory: () => false }
    : fs.lstatSync(file));
  const tx = createFeedbackTransactionStore({ fs: wrapped, observationLogStore: createObservationLogStore({ fs, path }) });
  await expect(tx.commit(dir, { eventId: 'unsafe-created-root', payload: { ok: true } }))
    .rejects.toMatchObject({ code: 'FEEDBACK_STORAGE_INSECURE' });
});

test('covers marker flag fallbacks and calibration append separators', async () => {
  const dir = root(); const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  const fallback = Object.create(fs); Object.defineProperty(fallback, 'constants', { value: {} });
  const tx = createFeedbackTransactionStore({ fs: fallback, observationLogStore: createObservationLogStore({ fs, path }), failAt: 'after-marker' });
  await expect(tx.commit(dir, input(line, { targets: [], calibration: undefined }))).rejects.toMatchObject({ code: 'ENOENT' });
  const dir2 = root(); const tx2 = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }) }); // exercise a non-newline calibration body
  const line2 = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir2, '2026-01-01-observations.jsonl'), `${line2}\n`);
  fs.writeFileSync(path.join(dir2, 'feedback.jsonl'), JSON.stringify({ old: true }));
  await expect(tx2.commit(dir2, input(line2, { targets: [], calibration: { fileName: 'feedback.jsonl', records: [{ record_id: 'separator', event_id: 'event-1' }, { record_id: 'separator-2', event_id: 'event-1' }] } }))).resolves.toMatchObject({ committed: true });
  expect(fs.readFileSync(path.join(dir2, 'feedback.jsonl'), 'utf8')).toContain('\n{"record_id":"separator"');
});


test('covers absent roots, calibration row scanning, and target count scanning', async () => {
  const dir = root();
  const tx = createFeedbackTransactionStore({ fs, observationLogStore: createObservationLogStore({ fs, path }) });
  expect(tx.pendingFeedbackTransactions(dir)).toEqual([]);
  const line = JSON.stringify({ image: 'a.jpg' });
  fs.writeFileSync(path.join(dir, '2026-01-01-observations.jsonl'), `${line}\n`);
  fs.writeFileSync(path.join(dir, 'feedback.jsonl'), `malformed\n${JSON.stringify({ record_id: 'old', event_id: 'old' })}\n`);
  await expect(tx.commit(dir, input(line, { targets: [{ identity: path.normalize('a.jpg'), count: 1 }], calibration: { fileName: 'feedback.jsonl', records: [{ record_id: 'scanned', event_id: 'event-1' }] } }))).resolves.toMatchObject({ committed: true });
  expect(fs.readFileSync(path.join(dir, 'feedback.jsonl'), 'utf8')).toContain('scanned');
  expect(() => tx.pendingFeedbackTransactions(path.join(dir, 'missing-root'))).toThrow('Feedback path is unavailable');
});
