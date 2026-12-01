'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTerrariumsService } = require('../lib/services/terrariums');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');

test.each([true, false])('bound enclosure deletion is fenced with preserveData=%s', async preserveData => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plug-delete-'));
  const folder = path.join(root, 'bound');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'enclosure_baseline.json'), 'baseline');
  let registry = { default_terrarium: 'bound', terrariums: [{ id: 'bound' }, { id: 'other' }] };
  const mutate = jest.fn(fn => { registry = fn(registry); return registry; });
  const guard = jest.fn(async id => {
    expect(id).toBe('bound');
    expect(fs.existsSync(path.join(folder, 'enclosure_baseline.json.mutation-lock', 'owner.json'))).toBe(true);
    await expect(withFileMutationLock(path.join(folder, 'enclosure_baseline.json.mutation-lock'), () => {}))
      .rejects.toMatchObject({ code: 'FILE_LOCK_BUSY' });
    throw Object.assign(new Error('private'), { code: 'SMART_PLUG_SYNC_ACTIVE' });
  });
  const service = createTerrariumsService({
    fs, path, notesDir: root, loadRegistry: () => registry, getRegistryTerrariums: value => value.terrariums,
    getTerrariumPaths: id => ({ terrariumId: id, baselineJsonFile: path.join(root, id, 'enclosure_baseline.json') }),
    mutateRegistryDurablySync: mutate, isReferenceZone: () => false,
    getTerrariumTimelapseOutputDir: id => path.join(root, 'timelapse', id),
    renderStates: new Map(), assertTerrariumDeletionAllowed: guard, logger: { error: jest.fn() }
  });
  try {
    const result = await service.deleteTerrarium('bound', { preserveData });
    expect(result).toMatchObject({ status: 409, body: { code: 'SMART_PLUG_SYNC_ACTIVE' } });
    expect(result.body.error).toMatch(/Stop.*verify/i);
    expect(mutate).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(folder, 'enclosure_baseline.json'), 'utf8')).toBe('baseline');
    expect(fs.existsSync(path.join(folder, 'enclosure_baseline.json.mutation-lock'))).toBe(false);
    expect((await service.deleteTerrarium('missing', {})).status).toBe(404);
    expect(guard).toHaveBeenCalledTimes(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an unrelated enclosure can be removed while guard is clear', async () => {
  let registry = { default_terrarium: 'bound', terrariums: [{ id: 'bound' }, { id: 'other' }] };
  const guard = jest.fn();
  const service = createTerrariumsService({
    fs, path, notesDir: '/unused', loadRegistry: () => registry, getRegistryTerrariums: value => value.terrariums,
    getTerrariumPaths: id => ({ terrariumId: id, baselineJsonFile: `/unused/${id}/enclosure_baseline.json` }),
    withBaselineMutationLock: async (lock, fn) => { expect(lock).toBe('/unused/other/enclosure_baseline.json.mutation-lock'); return fn(); },
    mutateRegistryDurablySync: fn => { registry = fn(registry); return registry; }, isReferenceZone: () => false,
    getTerrariumTimelapseOutputDir: () => '/unused/output', renderStates: new Map(),
    assertTerrariumDeletionAllowed: guard, logger: { error: jest.fn() }
  });
  expect((await service.deleteTerrarium('other', { preserveData: true })).body.removed).toBe('other');
  expect(guard).toHaveBeenCalledWith('other');
});
