'use strict';

const fs = require('fs');
const path = require('path');
const { createRoutesBackupFixtures } = require('../routes-backup-demo-fixtures');

describe('legacy restore completion persistence boundary', () => {
  test('failed terminal bookkeeping remains interrupted and retains its owned lock', async () => {
    const fixture = createRoutesBackupFixtures('restore-completion-final-coverage');
    const originalWrite = fs.writeFileSync;
    let injected = false;
    try {
      fixture.resetFixtures();
      const archive = await fixture.archiveFor({ files: [],
        terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }] });
      const { client, router } = fixture.mountedBackup();
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'legacy.zip');
      expect(upload.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`);
      expect(preview.status).toBe(200);
      jest.spyOn(fs, 'writeFileSync').mockImplementation(function (file, data, options) {
        if (typeof data === 'string' && /"status"\s*:\s*"applied"/.test(data)) {
          injected = true;
          throw Object.assign(new Error('terminal bookkeeping I/O failure'), { code: 'EIO' });
        }
        return originalWrite.call(this, file, data, options);
      });
      const apply = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256 });
      expect(injected).toBe(true);
      expect(apply.status).toBe(500);
      expect(apply.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(router.restoreJobs.get(upload.body.id).status).toBe('interrupted');
      expect(router.restoreLockState.activeJobId).toBe(upload.body.id);
      expect(fs.existsSync(path.join(router.restoreStagingDir, 'restore.lock'))).toBe(true);
      expect(fs.readFileSync(path.join(fixture.notesDir, 'terrariums.json'), 'utf8')).toContain('restored');
    } finally {
      if (jest.isMockFunction(fs.writeFileSync)) fs.writeFileSync.mockRestore();
      fixture.cleanTestDir();
    }
  });
});
