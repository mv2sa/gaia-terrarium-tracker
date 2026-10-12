'use strict';

const { recoverFeedbackBeforeStartup } = require('../lib/feedback-startup-recovery');

test('disabled startup performs no registry or recovery IO', async () => {
  const loadRegistry = jest.fn(); const recover = jest.fn();
  await expect(recoverFeedbackBeforeStartup({ capabilities: {}, loadRegistry, recoverPendingFeedbackTransactions: recover })).resolves.toEqual([]);
  expect(loadRegistry).not.toHaveBeenCalled(); expect(recover).not.toHaveBeenCalled();
});

test('enabled startup strictly loads and sequentially recovers arbitrary terrariums', async () => {
  const order = []; const recover = jest.fn(async paths => { order.push(paths.id); return paths.id; });
  await expect(recoverFeedbackBeforeStartup({ capabilities: { resident_context_runtime: true }, loadRegistry: jest.fn(options => { expect(options).toEqual({ strict: true }); return { terrariums: [{ id: 'a' }, { id: 'b' }] }; }), getRegistryTerrariums: value => value.terrariums, getTerrariumPaths: id => ({ id }), recoverPendingFeedbackTransactions: recover })).resolves.toEqual(['a', 'b']);
  expect(order).toEqual(['a', 'b']);
});

test('strict registry and recovery failures stop startup', async () => {
  const error = new Error('corrupt');
  await expect(recoverFeedbackBeforeStartup({ capabilities: { resident_context_runtime: true }, loadRegistry: () => { throw error; } })).rejects.toBe(error);
});
