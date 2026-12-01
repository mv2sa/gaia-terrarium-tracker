'use strict';

const { createRestoreLifecycleAdapter, baselineWriteTerrariumIds } = require('../lib/restore-lifecycle-adapter');

test('restore guard runs under sorted locks, blocks callbacks, and releases locks', async () => {
  const held = new Set();
  const guard = jest.fn(ids => {
    expect([...held]).toEqual(['a', 'babylon']);
    expect(ids).toEqual(['a', 'babylon']);
    throw Object.assign(new Error('stop first'), { code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED', status: 409 });
  });
  const adapter = createRestoreLifecycleAdapter({
    fs: {}, lifecycleService: { assertRepairClearLocked: jest.fn() },
    getTerrariumPaths: id => ({ baselineJsonFile: id }),
    loadRegistry: () => ({ terrariums: [{ id: 'babylon' }, { id: 'a' }] }),
    getRegistryTerrariums: r => r.terrariums, assertSmartPlugRestoreAllowed: guard,
    lock: async (name, fn) => { const id = name.split('.')[0]; held.add(id); try { return await fn(); } finally { held.delete(id); } }
  });
  const callback = jest.fn();
  await expect(adapter.withRestoreLocks({ terrariumIds: ['babylon', 'a'] }, callback)).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED' });
  expect(callback).not.toHaveBeenCalled();
  expect(held.size).toBe(0);
  await adapter.preflightRestore({ terrariumIds: ['babylon', 'a'] });
  expect(guard).toHaveBeenCalledTimes(1);
});

test.each([
  { terrariumIds: ['babylon'], incomingTerrariums: [{ id: 'babylon', role: 'reference' }] },
  { terrariumIds: [], incomingTerrariums: [] }
])('guards baseline destinations even when lifecycle authority is absent or reference (%j)', async options => {
  const held = new Set();
  const lifecycle = { assertRepairClearLocked: jest.fn() };
  const guard = jest.fn(ids => {
    expect(ids).toContain('babylon');
    expect(held.has('babylon')).toBe(true);
    throw Object.assign(new Error('stop'), { code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED' });
  });
  const adapter = createRestoreLifecycleAdapter({
    fs: {}, lifecycleService: lifecycle, getTerrariumPathsStrict: id => ({ baselineJsonFile: id }),
    loadRegistry: () => ({ terrariums: [] }), getRegistryTerrariums: r => r.terrariums,
    assertSmartPlugRestoreAllowed: guard,
    lock: async (name, fn) => { const id = name.split('.')[0]; held.add(id); try { return await fn(); } finally { held.delete(id); } }
  });
  const writes = [{ path: 'notes/babylon/enclosure_baseline.json' }, { path: 'notes/other/photo.jpg' }];
  const callback = jest.fn();
  await expect(adapter.withRestoreLocks({ ...options, baselineWriteIds: baselineWriteTerrariumIds(writes) }, callback))
    .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED' });
  expect(lifecycle.assertRepairClearLocked).not.toHaveBeenCalled();
  expect(callback).not.toHaveBeenCalled();
  expect(held.size).toBe(0);
});

test('other enclosure remains restorable and incoming target is protected even outside planned registry', async () => {
  const guard = jest.fn(ids => { if (ids.includes('babylon')) throw Object.assign(new Error('stop'), { code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED' }); });
  const adapter = createRestoreLifecycleAdapter({
    fs: {}, lifecycleService: { assertRepairClearLocked: jest.fn() },
    getTerrariumPaths: id => ({ baselineJsonFile: id }), loadRegistry: () => ({ terrariums: [] }),
    getRegistryTerrariums: r => r.terrariums, assertSmartPlugRestoreAllowed: guard,
    lock: async (name, fn) => fn()
  });
  const callback = jest.fn();
  await adapter.withRestoreLocks({ terrariumIds: ['other'], incomingTerrariums: [{ id: 'other' }] }, callback);
  expect(callback).toHaveBeenCalledTimes(1);
  await expect(adapter.withRestoreLocks({ terrariumIds: ['babylon'], incomingTerrariums: [{ id: 'babylon' }], expectedRegistry: { terrariums: [] } }, callback)).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED' });
  expect(callback).toHaveBeenCalledTimes(1);
});
