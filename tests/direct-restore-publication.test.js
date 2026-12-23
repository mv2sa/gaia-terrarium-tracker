'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createOccupancyAuthority } = require('../lib/occupancy-authority');
const { fs, path, notesDir, archiveFor, mountedBackup, resetFixtures, cleanTestDir, loadRegistry } =
  createRoutesBackupFixtures('direct-restore-publication');

beforeEach(resetFixtures);
afterAll(cleanTestDir);

const entry = { id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false };
const config = { path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') };
const target = path.join(notesDir, 'fern', 'config.json');
const detail = 'private storage detail';

async function apply(client, files) {
  const archive = await archiveFor({ terrariums: [entry], files });
  const body = { archiveBase64: archive.buffer.toString('base64'), mode: 'additive' };
  const preview = await client.post('/api/backup/restore/dry-run').send(body).expect(200);
  return client.post('/api/backup/restore/apply').send({ ...body, care_preimage_token: preview.body.care_preimage_token });
}

test('missing authority publisher refuses before any file, intent or mutation callback', async () => {
  const { client, router } = mountedBackup({ crypto: require('node:crypto'), evergreenCutover: { baseline_migration: true } });
  router.onRestoreMutation = jest.fn();
  const baseline = createOccupancyAuthority({ baseline: { residents: [] }, installationTimezone: 'Etc/UTC' });
  const response = await apply(client, [config, { path: 'notes/fern/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(baseline)) }]);
  expect(router.onRestoreMutation).not.toHaveBeenCalled();
  expect(fs.existsSync(path.dirname(target))).toBe(false);
  expect(response.status).toBe(500);
  expect(response.body).toMatchObject({ code: 'RESTORE_APPLY_FAILED', partial_apply: false, files_written: [] });
});

test('a registry-only commit followed by a finalization error is partial', async () => {
  const { client, deps } = mountedBackup({ crypto: require('node:crypto'), lifecycleRestoreHooks: {
    markRestorePublicationCompleted() { throw new Error(detail); }
  } });
  const response = await apply(client, []);
  expect(loadRegistry().terrariums.map(item => item.id)).toContain('fern');
  expect(response.status).toBe(503);
  expect(response.body).toMatchObject({ code: 'RESTORE_APPLY_INTERRUPTED', partial_apply: true });
  expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
});

for (const written of [false, true]) {
  test.each(['REGISTRY_CAS_MISMATCH', 'REGISTRY_PUBLICATION_PENDING', 'CAMERA_PREFIX_CONFLICT'])(
    `direct %s reports actual publication progress (file written: ${written})`, async code => {
      const validation = code === 'CAMERA_PREFIX_CONFLICT';
      const cameraConfigurationValidation = jest.fn().mockReturnValueOnce(null).mockReturnValue({ body: { error: detail, code } });
      const mutateRegistryDurably = jest.fn(async mutate => {
        if (validation) return mutate(loadRegistry());
        throw Object.assign(new Error(detail), { code });
      });
      const { client, deps } = mountedBackup({ crypto: require('node:crypto'), cameraConfigurationValidation, mutateRegistryDurably });
      const response = await apply(client, written ? [config] : []);
      const conflict = code === 'REGISTRY_CAS_MISMATCH';
      const partial = written || code === 'REGISTRY_PUBLICATION_PENDING';
      expect(mutateRegistryDurably).toHaveBeenCalledTimes(1);
      expect(cameraConfigurationValidation).toHaveBeenCalledTimes(validation ? 2 : 1);
      expect(response.status).toBe(conflict ? 409 : partial ? 503 : 500);
      expect(response.body.code).toBe(validation ? (written ? 'RESTORE_APPLY_INTERRUPTED' : 'RESTORE_APPLY_FAILED') : code);
      expect(response.body.partial_apply === true).toBe(partial);
      expect(fs.existsSync(target) && fs.readFileSync(target)).toEqual(written && config.buffer);
      expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
    });

  test(`ordinary file failure preserves previous writes and redacts the error (file written: ${written})`, async () => {
    const writeFileAtomic = jest.fn((file, bytes) => {
      if (file.endsWith('second.json')) throw new Error(detail);
      fs.writeFileSync(file, bytes);
    });
    const { client, deps } = mountedBackup({ crypto: require('node:crypto'), writeFileAtomic });
    const response = await apply(client, [...(written ? [config] : []), { path: 'notes/fern/second.json', buffer: Buffer.from('{}') }]);
    expect(writeFileAtomic).toHaveBeenCalledTimes(written ? 2 : 1);
    expect(fs.existsSync(target) && fs.readFileSync(target)).toEqual(written && config.buffer);
    expect(response.status).toBe(written ? 503 : 500);
    expect(response.body.partial_apply === true).toBe(written);
    expect(JSON.stringify([response.body, deps.logger.error.mock.calls])).not.toContain(detail);
  });
}
