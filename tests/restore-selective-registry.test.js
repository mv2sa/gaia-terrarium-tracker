'use strict';

const { createZipBuffer } = require('../lib/archive-helper');
const { readSelectiveArchivedRegistry } = require('../lib/restore-selective-registry');

describe('strict selective registry binding', () => {
  const summary = { id: 'alpha', name: 'Alpha', role: 'animal', has_camera: true, has_sensors: true };
  const manifest = { default_terrarium: 'alpha', terrariums: [summary], files: [{ path: 'notes/terrariums.json' }] };
  const archive = async registry => (await createZipBuffer([{ name: 'notes/terrariums.json', content: JSON.stringify(registry) }])).buffer;

  test('returns the complete source entry without injecting defaulted summary fields', async () => {
    const entry = { id: 'alpha', name: 'Alpha', theme: 'tropical', custom: { number: 123, note: 'Mentions beta in keeper prose' } };
    const bytes = await archive({ default_terrarium: 'alpha', terrariums: [entry] });
    const value = await readSelectiveArchivedRegistry(bytes, manifest);
    expect(value.terrariums).toEqual([entry]);
    expect(Object.hasOwn(value.terrariums[0], 'role')).toBe(false);
    expect(Object.hasOwn(value.terrariums[0], 'has_camera')).toBe(false);
  });

  test('preserves absent default and source name defaults without mutating the source', async () => {
    const entry = { id: 'alpha', role: 'reference', has_camera: false, has_sensors: false };
    const adjusted = { ...manifest, default_terrarium: null, terrariums: [{ ...entry, name: 'alpha' }] };
    const value = await readSelectiveArchivedRegistry(await archive({ terrariums: [entry] }), adjusted, {});
    expect(value).toEqual({ terrariums: [entry] });
  });

  test.each([
    null, [], {}, { terrariums: {} },
    { default_terrarium: 'beta', terrariums: [{ id: 'alpha' }] },
    { default_terrarium: 'alpha', terrariums: [null] },
    { default_terrarium: 'alpha', terrariums: [[]] },
    { default_terrarium: 'alpha', terrariums: [{ id: 'beta' }] },
    { default_terrarium: 'alpha', terrariums: [{ id: 'alpha' }, { id: 'alpha' }] },
    { default_terrarium: 'alpha', terrariums: [] },
    { default_terrarium: 'alpha', terrariums: [{ id: 'alpha', name: 'Different' }] }
  ])('rejects inconsistent archived registry %j', async registry => {
    await expect(readSelectiveArchivedRegistry(await archive(registry), manifest)).rejects.toMatchObject({ code: 'RESTORE_REGISTRY_CONFLICT', status: 409 });
  });

  test('rejects a missing registry rather than falling back to a manifest summary', async () => {
    await expect(readSelectiveArchivedRegistry(Buffer.from('not a zip'), { ...manifest, files: [] })).rejects.toMatchObject({ code: 'RESTORE_REGISTRY_CONFLICT' });
  });

  test('rejects a precision-changing source numeric value without exposing it in the error', async () => {
    const raw = '{"default_terrarium":"alpha","terrariums":[{"id":"alpha","name":"Alpha","counter":9007199254740993}]}';
    const bytes = (await createZipBuffer([{ name: 'notes/terrariums.json', content: raw }])).buffer;
    await expect(readSelectiveArchivedRegistry(bytes, manifest)).rejects.toMatchObject({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' });
  });
});
