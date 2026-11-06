'use strict';

const { serializeRestoreJobForRoute, decorateAppliedResult } = require('../../lib/restore-job/serialization');

module.exports = function registerSelectiveRegistryEdgeTests({ createZipBuffer, readSelectiveArchivedRegistry }) {
  describe('restore-selective-registry edge coverage', () => {
    const validManifest = {
      default_terrarium: 'habitat',
      terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: true, has_sensors: true }],
      files: [{ path: 'notes/terrariums.json' }]
    };

    test('line 32: throws RESTORE_REGISTRY_CONFLICT if manifest files omit notes/terrariums.json', async () => {
      const manifestWithoutRegistry = { ...validManifest, files: [] };
      await expect(readSelectiveArchivedRegistry(Buffer.from(''), manifestWithoutRegistry)).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT',
        status: 409
      });
    });

    test('line 13: throws RESTORE_REGISTRY_CONFLICT if registry is not an object or terrariums is not an array', async () => {
      for (const invalid of ['"just string"', '[]', '{"terrariums":"not-an-array"}']) {
        const zip = await createZipBuffer([{ name: 'notes/terrariums.json', buffer: Buffer.from(invalid) }]);
        await expect(readSelectiveArchivedRegistry(zip.buffer, validManifest)).rejects.toMatchObject({
          code: 'RESTORE_REGISTRY_CONFLICT',
          status: 409
        });
      }
    });

    test('line 14: throws RESTORE_REGISTRY_CONFLICT if default_terrarium mismatches manifest', async () => {
      const zip = await createZipBuffer([{
        name: 'notes/terrariums.json',
        buffer: Buffer.from(JSON.stringify({ default_terrarium: 'other', terrariums: [] }))
      }]);
      await expect(readSelectiveArchivedRegistry(zip.buffer, validManifest)).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT',
        status: 409
      });
    });

    test('line 18: throws RESTORE_REGISTRY_CONFLICT on non-object, duplicate, or unknown terrarium entry', async () => {
      const zip1 = await createZipBuffer([{
        name: 'notes/terrariums.json',
        buffer: Buffer.from(JSON.stringify({ default_terrarium: 'habitat', terrariums: ['not-an-object'] }))
      }]);
      await expect(readSelectiveArchivedRegistry(zip1.buffer, validManifest)).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT', status: 409
      });

      const zip2 = await createZipBuffer([{
        name: 'notes/terrariums.json',
        buffer: Buffer.from(JSON.stringify({
          default_terrarium: 'habitat', terrariums: [{ id: 'habitat' }, { id: 'habitat' }]
        }))
      }]);
      await expect(readSelectiveArchivedRegistry(zip2.buffer, validManifest)).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT', status: 409
      });

      const zip3 = await createZipBuffer([{
        name: 'notes/terrariums.json',
        buffer: Buffer.from(JSON.stringify({
          default_terrarium: 'habitat', terrariums: [{ id: 'unknown_terrarium' }]
        }))
      }]);
      await expect(readSelectiveArchivedRegistry(zip3.buffer, validManifest)).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT', status: 409
      });
    });

    test('line 25: throws RESTORE_REGISTRY_CONFLICT on name/role/capability mismatch', async () => {
      const zip = await createZipBuffer([{
        name: 'notes/terrariums.json',
        buffer: Buffer.from(JSON.stringify({
          default_terrarium: 'habitat',
          terrariums: [{ id: 'habitat', name: 'Different Name', role: 'animal', has_camera: true, has_sensors: true }]
        }))
      }]);
      await expect(readSelectiveArchivedRegistry(zip.buffer, validManifest)).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT', status: 409
      });
    });

    test('line 27: throws RESTORE_REGISTRY_CONFLICT when seen enclosures count mismatches summaries count', async () => {
      const multiManifest = {
        default_terrarium: 'habitat',
        terrariums: [
          { id: 'habitat', name: 'Habitat', role: 'animal', has_camera: true, has_sensors: true },
          { id: 'second', name: 'Second', role: 'animal', has_camera: true, has_sensors: true }
        ],
        files: [{ path: 'notes/terrariums.json' }]
      };
      const zip = await createZipBuffer([{
        name: 'notes/terrariums.json',
        buffer: Buffer.from(JSON.stringify({
          default_terrarium: 'habitat',
          terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: true, has_sensors: true }]
        }))
      }]);
      await expect(readSelectiveArchivedRegistry(zip.buffer, multiManifest)).rejects.toMatchObject({
        code: 'RESTORE_REGISTRY_CONFLICT', status: 409
      });
    });
  });

  describe('serialization edge coverage', () => {
    test('lines 11 & 9: encrypted jobs report passphrase state and cleanup warning', () => {
      expect(serializeRestoreJobForRoute({ id: 'preview', status: 'previewed', encryption: true }))
        .toMatchObject({ encrypted: true, requires_passphrase: true });
      for (const status of ['applied', 'aborted']) {
        const job = { id: status, status, encryption: true };
        if (status === 'aborted') job.encryptedCleanupPending = { code: 'ENCRYPTED_CLEANUP_FAILED' };
        const serialized = serializeRestoreJobForRoute(job);
        expect(serialized).toMatchObject({ encrypted: true, requires_passphrase: false });
        if (status === 'aborted') {
          expect(serialized.cleanup_warning).toEqual({ code: 'ENCRYPTED_CLEANUP_FAILED' });
        }
      }
    });

    test('line 36: applied result adds authority metadata only for selective jobs', () => {
      const body = { ok: true, count: 1 };
      expect(decorateAppliedResult({ id: 'plain' }, body)).toBe(body);
      const decorated = decorateAppliedResult({
        selectivePlan: { manifest: { selection: {}, categories: [], omissions: [], exclusions_summary: {} } },
        sensorAuthorityResult: { status: 'dormant', dla_root: '0'.repeat(64) }
      }, body);
      expect(decorated).toMatchObject({
        ok: true, archive_scope: 'selective', sensor_authority: { status: 'dormant', dla_root: '0'.repeat(64) }
      });
    });
  });
};
