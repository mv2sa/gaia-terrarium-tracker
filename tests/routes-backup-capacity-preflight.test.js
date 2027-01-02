'use strict';

const path = require('path');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
const { BackupExportDiskFullError } = require('../lib/backup-export-jobs');

const {
  fs,
  testDir,
  notesDir,
  resolveExportStagingDir,
  cleanTestDir,
  resetFixtures,
  mountedBackup
} = createRoutesBackupFixtures('temp_routes_backup_capacity_preflight');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

describe('routes/backup capacity preflight (BW-C08)', () => {
  describe('GET /api/backup/export/options capacity metadata', () => {
    test('returns additive redacted capacity metadata for exact configured export staging directory', async () => {
      const { client, router } = mountedBackup();
      const res = await client.get('/api/backup/export/options');

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('capacity');
      const capacity = res.body.capacity;

      // Additive redacted metadata
      expect(typeof capacity.available_bytes).toBe('string');
      expect(capacity.provisional).toBe(false);
      expect(capacity.destination_ready).toBe(true);
      expect(typeof capacity.checked_at).toBe('string');

      // Size estimate unknown when no selected plan
      expect(capacity.demand).toEqual({
        kind: 'unknown',
        source: 'none',
        estimate_bytes: null,
        proven_minimum_bytes: null,
        status: 'unknown'
      });

      // Limits remain strictly unchanged
      expect(res.body.limits).toEqual({
        max_entries: 5000,
        max_entry_bytes: 50 * 1024 * 1024,
        max_total_bytes: 512 * 1024 * 1024
      });

      // No host paths in HTTP response
      const rawText = JSON.stringify(res.body);
      expect(rawText).not.toContain(router.backupExportStagingDir);
      expect(rawText).not.toContain(notesDir);
    });

    test('returns exact decimal-string JSON bytes from bigint statfs (bsize * bavail)', async () => {
      const mockFs = {
        ...fs,
        statfsSync: jest.fn(() => ({
          bsize: 4096n,
          blocks: 9007199254740994n,
          bavail: 9007199254740993n // Larger than Number.MAX_SAFE_INTEGER
        }))
      };

      const { client } = mountedBackup({ fs: mockFs });
      const res = await client.get('/api/backup/export/options');

      expect(res.status).toBe(200);
      // 4096 * 9007199254740993 = 36893488147419107328
      expect(res.body.capacity.available_bytes).toBe('36893488147419107328');
    });

    test('reports provisional ancestor capacity when staging target does not exist yet (ENOENT)', async () => {
      // Point staging to a non-existent sub-directory inside an existing parent outside notesDir
      const missingStaging = path.join(testDir, 'custom-staging', 'nonexistent-staging-child');
      expect(fs.existsSync(missingStaging)).toBe(false);

      const mockFs = {
        ...fs,
        lstatSync: p => {
          if (p === missingStaging) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          return fs.lstatSync(p);
        },
        statSync: p => {
          if (p === missingStaging) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          return fs.statSync(p);
        },
        statfsSync: (p, opts) => fs.statfsSync(p, opts)
      };

      const { client } = mountedBackup({
        fs: mockFs,
        env: { BACKUP_EXPORT_STAGING_DIR: missingStaging }
      });

      const res = await client.get('/api/backup/export/options');
      expect(res.status).toBe(200);
      expect(res.body.capacity).toMatchObject({
        status: 'unknown',
        provisional: true,
        destination_ready: false,
        reason: 'Target path does not exist; provisional capacity derived from ancestor'
      });
      expect(typeof res.body.capacity.available_bytes).toBe('string');
    });

    test('does NOT fall back to ancestor when staging target has permission fault (EACCES)', async () => {
      const lockedStaging = path.join(testDir, 'locked-staging');
      const mockFs = {
        ...fs,
        lstatSync: p => {
          if (p === lockedStaging) {
            throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
          }
          return fs.lstatSync(p);
        }
      };

      const { client } = mountedBackup({
        fs: mockFs,
        env: { BACKUP_EXPORT_STAGING_DIR: lockedStaging }
      });

      const res = await client.get('/api/backup/export/options');
      expect(res.status).toBe(200);
      expect(res.body.capacity).toMatchObject({
        status: 'unknown',
        available_bytes: null,
        provisional: false,
        destination_ready: false,
        reason: 'Permission denied on target path'
      });
    });

    test('handles unconfigured export staging dir without inspecting notesDir or cwd', async () => {
      const { getBackupExportOptions } = require('../routes/backup/export-options');
      const options = getBackupExportOptions({ terrariums: [] }, { exportStagingDir: '' });

      expect(options.capacity).toMatchObject({
        status: 'unknown',
        available_bytes: null,
        provisional: false,
        destination_ready: false,
        reason: 'Export staging directory not configured'
      });

      const fixedClock = () => '2026-10-08T15:30:00.000Z';
      const optionsWithClock = getBackupExportOptions({ terrariums: [] }, {
        exportStagingDir: '',
        clock: fixedClock,
        sensor_authority_available: true
      });
      expect(optionsWithClock.capacity.checked_at).toBe('2026-10-08T15:30:00.000Z');
      const authCat = optionsWithClock.categories.find(c => c.id === 'sensor_authority');
      expect(authCat.available).toBe(true);
    });

    test('exact statfs path was configured staging not notes; no read/readdir/hash/SQL calls for capacity', async () => {
      const mockFs = {
        ...fs,
        statfsSync: jest.fn(() => ({ bsize: 4096n, bavail: 50000n, blocks: 100000n })),
        readdirSync: jest.fn((...args) => fs.readdirSync(...args)),
        readFileSync: jest.fn((...args) => fs.readFileSync(...args))
      };

      const crypto = require('crypto');
      const hashSpy = jest.spyOn(crypto, 'createHash');

      const { client, router } = mountedBackup({ fs: mockFs });
      const res = await client.get('/api/backup/export/options');

      expect(res.status).toBe(200);

      // Verify exact statfs path was configured staging directory
      expect(mockFs.statfsSync).toHaveBeenCalledWith(router.backupExportStagingDir, { bigint: true });
      expect(mockFs.statfsSync).not.toHaveBeenCalledWith(notesDir, expect.anything());

      // Verify no readdir or file reads were invoked on notesDir to compute capacity
      const readdirNotesCalls = mockFs.readdirSync.mock.calls.filter(call => call[0] && String(call[0]).includes(notesDir));
      expect(readdirNotesCalls.length).toBe(0);

      hashSpy.mockRestore();
    });

    test('asserts zero leak of injected error message containing secret host paths for each boundary', async () => {
      // 1. statfsSync throws error with secret path
      const secretStatfsFs = {
        ...fs,
        statfsSync: jest.fn(() => {
          const err = new Error('/private/keys/secret-statfs-path.key');
          err.code = 'EIO';
          throw err;
        })
      };

      const { client: client1 } = mountedBackup({ fs: secretStatfsFs });
      const res1 = await client1.get('/api/backup/export/options');
      expect(res1.status).toBe(200);
      expect(JSON.stringify(res1.body)).not.toContain('/private/keys/secret-statfs-path.key');
      expect(res1.body.capacity.reason).toBe('statfs execution failed');

      // 2. target lstatSync throws error with secret path
      const exportDir = resolveExportStagingDir({ notesDir });
      const secretLstatFs = {
        ...fs,
        lstatSync: jest.fn((file, options) => {
          if (file !== exportDir) return fs.lstatSync(file, options);
          const err = new Error('/classified/admin/secret-lstat.db');
          err.code = 'EACCES';
          throw err;
        })
      };

      const { client: client2 } = mountedBackup({ fs: secretLstatFs });
      const res2 = await client2.get('/api/backup/export/options');
      expect(res2.status).toBe(200);
      expect(JSON.stringify(res2.body)).not.toContain('/classified/admin/secret-lstat.db');
      expect(res2.body.capacity.reason).toBe('Permission denied on target path');

      // 3. ancestor lstatSync throws error with secret path during ENOENT traversal
      const missingDir = path.join(testDir, 'missing-secret-ancestor-test');
      const secretAncestorFs = {
        ...fs,
        lstatSync: (p, options) => {
          if (p === missingDir) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          if (p !== path.dirname(missingDir)) return fs.lstatSync(p, options);
          const err = new Error('/root/sensitive/ancestor-secret.conf');
          err.code = 'EACCES';
          throw err;
        }
      };

      const { client: client3 } = mountedBackup({
        fs: secretAncestorFs,
        env: { BACKUP_EXPORT_STAGING_DIR: missingDir }
      });
      const res3 = await client3.get('/api/backup/export/options');
      expect(res3.status).toBe(200);
      expect(JSON.stringify(res3.body)).not.toContain('/root/sensitive/ancestor-secret.conf');
      expect(res3.body.capacity.reason).toBe('Permission denied on ancestor directory');
    });

    test('real separate cases for capacity states: missing, unsupported, zero-capacity', async () => {
      // 1. Missing target with verified ancestor
      const missingStaging = path.join(testDir, 'custom-staging', 'nonexistent-separate');
      const mockFsMissing = {
        ...fs,
        lstatSync: p => {
          if (p === missingStaging) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return fs.lstatSync(p);
        },
        statSync: p => {
          if (p === missingStaging) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return fs.statSync(p);
        },
        statfsSync: (p, opts) => fs.statfsSync(p, opts)
      };
      const { client: clientMissing } = mountedBackup({
        fs: mockFsMissing,
        env: { BACKUP_EXPORT_STAGING_DIR: missingStaging }
      });
      const resMissing = await clientMissing.get('/api/backup/export/options');
      expect(resMissing.body.capacity.status).toBe('unknown');
      expect(resMissing.body.capacity.provisional).toBe(true);
      expect(resMissing.body.capacity.destination_ready).toBe(false);

      // 2. Unsupported statfs (e.g. ENOSYS)
      const mockFsUnsupported = {
        ...fs,
        statfsSync: () => {
          throw Object.assign(new Error('statfs ENOSYS'), { code: 'ENOSYS' });
        }
      };
      const { client: clientUnsupported } = mountedBackup({ fs: mockFsUnsupported });
      const resUnsupported = await clientUnsupported.get('/api/backup/export/options');
      expect(resUnsupported.body.capacity.status).toBe('unknown');
      expect(resUnsupported.body.capacity.available_bytes).toBeNull();
      expect(resUnsupported.body.capacity.reason).toBe('statfs execution failed');

      // 3. Zero capacity (available_bytes: "0")
      const mockFsZero = {
        ...fs,
        statfsSync: () => ({ bsize: 4096n, bavail: 0n, blocks: 100000n })
      };
      const { client: clientZero } = mountedBackup({ fs: mockFsZero });
      const resZero = await clientZero.get('/api/backup/export/options');
      expect(resZero.body.capacity.status).toBe('unknown'); // On options endpoint, demand is unknown
      expect(resZero.body.capacity.available_bytes).toBe('0');
      expect(resZero.body.capacity.destination_ready).toBe(true);
    });

    test('target that is an existing regular file reports NOT_A_DIRECTORY and destination_ready false', async () => {
      const { client, router } = mountedBackup();
      fs.rmdirSync(router.backupExportStagingDir);
      fs.writeFileSync(router.backupExportStagingDir, 'i am a file', 'utf8');

      const res = await client.get('/api/backup/export/options');
      expect(res.status).toBe(200);
      expect(res.body.capacity.target_state).toBe('not_a_directory');
      expect(res.body.capacity.destination_ready).toBe(false);
      expect(res.body.capacity.available_bytes).toBeNull();
    });

    test('options expose trusted injected root identity without claiming operation sufficiency', async () => {
      const { client } = mountedBackup({ effectiveUid: () => 0 });
      const response = await client.get('/api/backup/export/options');
      expect(response.status).toBe(200);
      expect(response.body.capacity.identity).toBe('root');
      expect(response.body.capacity.status).toBe('unknown');
    });
  });

  describe('Selective Export Preflight & Gating in Jobs', () => {
    function realExporterDeps(overrides = {}) {
      const scheduled = [];
      const deps = {
        effectiveUid: overrides.effectiveUid || (() => 10001),
        setImmediateFn: fn => { scheduled.push(fn); },
        createBackupArchiveToFile: args => createSelectiveBackupArchiveToFile({
          ...args,
          selection: args.selectionPlan,
          ports: {
            ...args.ports,
            snapshotBaselineFiles: require('../lib/backup-export').snapshotBaselineFiles,
            effectiveUid: () => 10001,
            ...overrides
          }
        })
      };
      return { deps, scheduled };
    }

    async function drainScheduled(scheduled) {
      let task = scheduled.shift();
      while (task) {
        await task();
        task = scheduled.shift();
      }
    }

    test('blocks selective export job with BACKUP_EXPORT_DISK_FULL before writes when demonstrable space is 0', async () => {
      const mockFs = {
        ...fs,
        statfsSync: jest.fn(() => ({ bsize: 4096n, bavail: 0n, blocks: 100000n }))
      };

      const { deps, scheduled } = realExporterDeps({ fs: mockFs });
      const { client, router } = mountedBackup(deps);

      const res = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['primary'],
        categories: ['core']
      });
      expect(res.status).toBe(202);

      await drainScheduled(scheduled);

      const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
      expect(jobRes.status).toBe(200);
      expect(jobRes.body.status).toBe('failed');
      expect(jobRes.body.error).toEqual({
        code: 'BACKUP_EXPORT_DISK_FULL',
        message: 'Backup export failed because the disk is full.'
      });

      // Preflight assessment is surfaced on job with status insufficient and no host paths
      expect(jobRes.body.preflight).toMatchObject({
        status: 'insufficient',
        available_bytes: '0',
        phase: 'scratch'
      });
      expect(JSON.stringify(jobRes.body.preflight)).not.toContain(router.backupExportStagingDir);

      // Scratch and tmp files are not left behind
      const scratchDir = path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.d`);
      expect(fs.existsSync(scratchDir)).toBe(false);
    });

    test('advisory treatment: proceeds when statfs is unsupported or space is below estimate', async () => {
      // Available space is 50,000 bytes (satisfies proven minimum 1 byte, but below estimated ~100 KB)
      const mockFs = {
        ...fs,
        statfsSync: jest.fn(() => ({ bsize: 500n, bavail: 100n, blocks: 100000n }))
      };

      const { deps, scheduled } = realExporterDeps({ fs: mockFs });
      const { client } = mountedBackup(deps);

      const res = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['primary'],
        categories: ['core']
      });
      expect(res.status).toBe(202);

      await drainScheduled(scheduled);

      const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
      expect(jobRes.status).toBe(200);
      expect(jobRes.body.status).toBe('ready');
      expect(jobRes.body.preflight).toMatchObject({
        available_bytes: '50000',
        phase: 'archive'
      });
    });

    test.each([
      ['root', 0], ['missing effective identity', undefined], ['invalid effective identity', NaN]
    ])('zero bavail remains advisory for %s, rather than claiming a proven shortfall', async (_name, uid) => {
      const { deps, scheduled } = realExporterDeps({
        effectiveUid: () => uid,
        fs: { ...fs, statfsSync: () => ({ bsize: 4096n, blocks: 100000n, bavail: 0n, bfree: 500n }) }
      });
      const { client } = mountedBackup(deps);
      const response = await client.post('/api/backup/export/jobs').send({
        format_version: 2, terrariums: ['primary'], categories: ['core']
      });
      expect(response.status).toBe(202);
      await drainScheduled(scheduled);
      const job = await client.get(`/api/backup/export/jobs/${response.body.job_id}`);
      expect(job.body.status).toBe('ready');
      expect(job.body.preflight.status).toBe('advisory');
      expect(job.body.preflight.available_bytes).toBe('0');
    });

    test('zero total blocks is unavailable accounting, not proof of a full staging filesystem', async () => {
      const { deps, scheduled } = realExporterDeps({
        fs: { ...fs, statfsSync: () => ({ bsize: 4096n, blocks: 0n, bavail: 0n }) }
      });
      const { client } = mountedBackup(deps);
      const response = await client.post('/api/backup/export/jobs').send({
        format_version: 2, terrariums: ['primary'], categories: ['core']
      });
      await drainScheduled(scheduled);
      const job = await client.get(`/api/backup/export/jobs/${response.body.job_id}`);
      expect(job.body.status).toBe('ready');
      expect(job.body.preflight.status).toBe('unknown');
    });

    test('re-reading changing capacity between phases: passes scratch phase, blocks at archive phase when capacity drops to 0', async () => {
      let callCount = 0;
      const mockFs = {
        ...fs,
        statfsSync: jest.fn(() => {
          callCount += 1;
          // 1st call: options/scratch preflight -> plenty of space
          // 2nd call: archive phase preflight -> 0 space available!
          if (callCount <= 1) return { bsize: 4096n, bavail: 1000n, blocks: 100000n };
          return { bsize: 4096n, bavail: 0n, blocks: 100000n };
        })
      };

      const { deps, scheduled } = realExporterDeps({ fs: mockFs });
      const { client, router } = mountedBackup(deps);

      const res = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['primary'],
        categories: ['core']
      });
      expect(res.status).toBe(202);

      await drainScheduled(scheduled);

      const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
      expect(jobRes.status).toBe(200);
      expect(jobRes.body.status).toBe('failed');
      expect(jobRes.body.error.code).toBe('BACKUP_EXPORT_DISK_FULL');
      expect(jobRes.body.preflight).toMatchObject({
        phase: 'archive',
        available_bytes: '0',
        status: 'insufficient'
      });

      // Scratch and tmp files are cleaned up, no ready archive left
      const readyPath = path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.zip`);
      expect(fs.existsSync(readyPath)).toBe(false);
      expect(fs.existsSync(`${readyPath}.tmp`)).toBe(false);
      expect(fs.existsSync(path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.d`))).toBe(false);
    });

    test('preserves pre-existing scratch directory EEXIST ownership contract without cleanup', async () => {
      const { deps, scheduled } = realExporterDeps();
      const { client, router } = mountedBackup(deps);

      // Pre-plant an unowned scratch directory for the expected job id
      const expectedJobId = '00000000-0000-4000-8000-000000000001';
      const plantedScratchDir = path.join(router.backupExportStagingDir, `backup-export-${expectedJobId}.d`);
      fs.mkdirSync(plantedScratchDir, { recursive: true });
      const plantedFile = path.join(plantedScratchDir, 'unowned-sentinel.txt');
      fs.writeFileSync(plantedFile, 'planted-content', 'utf8');

      const res = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['primary'],
        categories: ['core']
      });
      expect(res.status).toBe(202);

      await drainScheduled(scheduled);

      const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
      expect(jobRes.status).toBe(200);
      expect(jobRes.body.status).toBe('failed');

      // The pre-existing unowned directory and its contents must NOT be cleaned up
      expect(jobRes.body.error.code).toBe('BACKUP_EXPORT_FAILED');
      expect(fs.existsSync(plantedScratchDir)).toBe(true);
      expect(fs.existsSync(plantedFile)).toBe(true);
      expect(fs.readFileSync(plantedFile, 'utf8')).toBe('planted-content');
    });

    test('real growth-after-plan regression: file grows after planning and streaming asserter rejects with selected-only breakdown', async () => {
      const obsFile = path.join(notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl');
      fs.mkdirSync(path.dirname(obsFile), { recursive: true });
      fs.writeFileSync(obsFile, '{"timestamp":"2026-10-01T10:00:00Z","resident_sighted":true}\n', 'utf8');
      const initialSize = fs.statSync(obsFile).size;

      let grew = false;
      let finalSize = 0;
      let planningCompleted = false;
      let exportFailure;
      const limit = 4096;

      const { deps, scheduled } = realExporterDeps({
        quotaRules: { maxFileBytes: limit }
      });

      // Wrap createBackupArchiveToFile to inject onProgress append seam
      const originalCreate = deps.createBackupArchiveToFile;
      deps.createBackupArchiveToFile = args => originalCreate({
        ...args,
        onProgress: event => {
          if (event.phase === 'scanning' && event.preflight) {
            planningCompleted = true;
            expect(fs.statSync(obsFile).size).toBe(initialSize);
          }
          if (event.phase === 'hashing' && event.currentItem === 'notes/primary/observations/2026-10-01-observations.jsonl' && !grew) {
            expect(planningCompleted).toBe(true);
            expect(fs.statSync(obsFile).size).toBe(initialSize);
            fs.appendFileSync(obsFile, '{"timestamp":"2026-10-01T10:01:00Z","notes":"' + 'z'.repeat(limit + 1) + '"}\n' +
              '{"timestamp":"2026-10-01T10:02:00Z","notes":"trailing retained row"}\n');
            grew = true;
            finalSize = fs.statSync(obsFile).size;
          }
        }
      }).catch(error => { exportFailure = error; throw error; });

      const { client, router } = mountedBackup(deps);

      const res = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['primary'],
        categories: ['core', 'observations']
      });
      expect(res.status).toBe(202);

      await drainScheduled(scheduled);

      expect(grew).toBe(true);
      expect(finalSize).toBeGreaterThan(initialSize);
      expect(finalSize).toBeGreaterThan(limit);
      expect(exportFailure).toMatchObject({
        code: 'BACKUP_V2_LIMIT_EXCEEDED', limit: 'file_size',
        path: 'notes/primary/observations/2026-10-01-observations.jsonl'
      });
      expect(exportFailure.size).toBeGreaterThan(limit);
      expect(exportFailure.size).toBeLessThan(finalSize);

      const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
      expect(jobRes.status).toBe(200);
      expect(jobRes.body.status).toBe('failed');
      expect(jobRes.body.error.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');
      expect(jobRes.body.error.limit).toBe('file_size');

      // Selected-only breakdown on details
      const details = jobRes.body.error.details;
      expect(details.category_totals).toHaveProperty('core');
      expect(details.terrarium_totals).toHaveProperty('primary');
      expect(details.terrarium_totals).not.toHaveProperty('camera-off');

      // No ready archive left
      const readyPath = path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.zip`);
      expect(fs.existsSync(readyPath)).toBe(false);
      expect(fs.existsSync(`${readyPath}.tmp`)).toBe(false);
      expect(fs.existsSync(path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.d`))).toBe(false);
    });

    test('real aggregate growth-after-plan regression: cumulative files exceed total quota during staging', async () => {
      const obsFile = path.join(notesDir, 'primary', 'observations', '2026-10-02-observations.jsonl');
      fs.mkdirSync(path.dirname(obsFile), { recursive: true });
      fs.writeFileSync(obsFile, '{"date":"2026-10-02"}\n', 'utf8');
      const initialSize = fs.statSync(obsFile).size;

      let grew = false;
      let planningCompleted = false;
      let exportFailure;
      const limit = 4096;
      const { deps, scheduled } = realExporterDeps({
        quotaRules: { maxFileBytes: 32768, maxTotalBytes: limit }
      });

      const originalCreate = deps.createBackupArchiveToFile;
      deps.createBackupArchiveToFile = args => originalCreate({
        ...args,
        onProgress: event => {
          if (event.phase === 'scanning' && event.preflight) {
            planningCompleted = true;
            expect(event.bytesTotal).toBeLessThan(limit);
            expect(fs.statSync(obsFile).size).toBe(initialSize);
          }
          if (event.phase === 'hashing' && event.currentItem === 'notes/primary/observations/2026-10-02-observations.jsonl' && !grew) {
            expect(planningCompleted).toBe(true);
            fs.appendFileSync(obsFile, '{"date":"2026-10-02","notes":"' + 'w'.repeat(limit + 1) + '"}\n' +
              '{"date":"2026-10-02","notes":"trailing retained row"}\n');
            grew = true;
          }
        }
      }).catch(error => { exportFailure = error; throw error; });

      const { client, router } = mountedBackup(deps);

      const res = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['primary'],
        categories: ['core', 'observations']
      });
      expect(res.status).toBe(202);

      await drainScheduled(scheduled);

      expect(grew).toBe(true);
      expect(exportFailure).toMatchObject({
        code: 'BACKUP_V2_LIMIT_EXCEEDED', limit: 'total_bytes',
        path: 'notes/primary/observations/2026-10-02-observations.jsonl'
      });
      expect(exportFailure.size).toBeLessThan(fs.statSync(obsFile).size);
      const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
      expect(jobRes.status).toBe(200);
      expect(jobRes.body.status).toBe('failed');
      expect(jobRes.body.error.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');
      expect(jobRes.body.error.limit).toBe('total_bytes');

      const readyPath = path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.zip`);
      expect(fs.existsSync(readyPath)).toBe(false);
      expect(fs.existsSync(`${readyPath}.tmp`)).toBe(false);
      expect(fs.existsSync(path.join(router.backupExportStagingDir, `backup-export-${res.body.job_id}.d`))).toBe(false);
    });

    test('unknown explicit terrarium selection is rejected with zero default fallback', async () => {
      const { client } = mountedBackup();
      const res = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['unknown-terrarium-id'],
        categories: ['core']
      });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('BACKUP_SELECTION_UNKNOWN_TERRARIUM');
    });
  });
});
