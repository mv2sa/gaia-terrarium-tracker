'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFeedbackService } = require('../lib/services/feedback');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-evergreen-mutations-'));
const tPaths = { notesDir: root, baselineJsonFile: path.join(root, 'baseline.json') };
beforeEach(() => fs.mkdirSync(root, { recursive: true }));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('pending feedback recovery nests occupancy before transaction recovery', async () => {
  const order = [];
  const store = { pendingFeedbackTransactions: () => [{ expectedEpoch: 'epoch', eventId: 'interrupted' }],
    recover: jest.fn(async () => { order.push('recover'); return { recovered: true }; }) };
  const commit = jest.fn(async ({ commit }) => { order.push('epoch-start'); const value = await commit(); order.push('epoch-end'); return { committed: true, value }; });
  const service = createFeedbackService({ fs, evergreenCutover: { resident_context_runtime: true }, feedbackTransactionStore: store, commitResidentContextEpoch: commit });
  expect(await service.recoverPendingFeedbackTransactions(tPaths)).toEqual([{ recovered: true }]);
  expect(order).toEqual(['epoch-start', 'recover', 'epoch-end']);
  expect(commit).toHaveBeenCalledWith({ baselineJsonFile: tPaths.baselineJsonFile, expectedEpoch: 'epoch', commit: expect.any(Function) });
  expect(store.recover).toHaveBeenCalledWith(root, 'interrupted');
});

test('epoch rejection preserves historical observation and calibration bytes', async () => {
  const observationFile = path.join(root, '2026-07-10-observations.jsonl');
  const feedbackFile = path.join(root, 'feedback.jsonl');
  const bytes = '\n{malformed\n{"image":"old.jpg","resident_confirmed":true,"extension":{"keep":1}}\n';
  fs.writeFileSync(observationFile, bytes); fs.writeFileSync(feedbackFile, 'historical calibration\n');
  const recover = jest.fn();
  const service = createFeedbackService({ fs, evergreenCutover: { resident_context_runtime: true },
    feedbackTransactionStore: { pendingFeedbackTransactions: () => [{ expectedEpoch: 'old', eventId: 'pending' }], recover },
    commitResidentContextEpoch: async () => ({ committed: false, reason: 'epoch_mismatch' }) });
  await expect(service.recoverPendingFeedbackTransactions(tPaths)).rejects.toMatchObject({ code: 'FEEDBACK_RECOVERY_EPOCH_CONFLICT', eventId: 'pending' });
  expect(recover).not.toHaveBeenCalled();
  expect(fs.readFileSync(observationFile, 'utf8')).toBe(bytes);
  expect(fs.readFileSync(feedbackFile, 'utf8')).toBe('historical calibration\n');
});

test.each(['FEEDBACK_EVENT_CONFLICT', 'FEEDBACK_CAS_CONFLICT', 'FEEDBACK_CALIBRATION_CONFLICT'])('recovery propagates durable %s failures without processing later transactions', async code => {
  const recover = jest.fn(async () => { throw Object.assign(new Error('interrupted transaction'), { code }); });
  const service = createFeedbackService({ fs, evergreenCutover: { resident_context_runtime: true },
    feedbackTransactionStore: { pendingFeedbackTransactions: () => [{ expectedEpoch: 'e', eventId: 'first' }, { expectedEpoch: 'e', eventId: 'second' }], recover },
    commitResidentContextEpoch: async ({ commit }) => ({ committed: true, value: await commit() }) });
  await expect(service.recoverPendingFeedbackTransactions(tPaths)).rejects.toMatchObject({ code });
  expect(recover).toHaveBeenCalledTimes(1);
});

test('disabled recovery never reads transactions; enabled default store handles an empty history', async () => {
  const pendingFeedbackTransactions = jest.fn();
  expect(await createFeedbackService({ fs, feedbackTransactionStore: { pendingFeedbackTransactions } }).recoverPendingFeedbackTransactions(tPaths)).toEqual([]);
  expect(pendingFeedbackTransactions).not.toHaveBeenCalled();
  expect(await createFeedbackService({ fs, evergreenCutover: { resident_context_runtime: true } }).recoverPendingFeedbackTransactions(tPaths)).toEqual([]);
});
