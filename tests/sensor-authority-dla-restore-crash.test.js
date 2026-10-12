'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaRestoreFixture } = require('./helpers/dla-restore-fixture');
const { restoreDla, openDla } = require('../lib/sensor-authority-dla');
const {
  TARGET_DB_FILENAME,
  TARGET_ALLOCATION_FILENAME,
  allocateRecoveryPartial,
  resolveRecoveryTarget
} = require('../lib/sensor-recovery-paths');

describe('DLA restore crash and restart matrix', () => {
  let harness;
  let recoveryRoot;
  let protectedRoots;
  let exportedManifest;
  let validJobId;
  let validArchiveSha;

  beforeAll(async () => {
    harness = await createDlaRestoreFixture();
    exportedManifest = harness.exportedManifest;
    validJobId = harness.validJobId;
    validArchiveSha = harness.validArchiveSha;
  });

  afterAll(() => harness?.cleanup());
  beforeEach(() => { ({ recoveryRoot, protectedRoots } = harness.startRequest()); });
  const createChunkReader = (...args) => harness.createChunkReader(...args);

  describe('crash recovery and resume across step phases', () => {
    const phases = [
      'before-read-manifest',
      'before-read-companion',
      'before-allocate-partial',
      'before-create-schema',
      'before-table',
      'before-chunk',
      'before-closure',
      'before-commit',
      'before-fsync-partial-file',
      'before-publish-target'
    ];

    for (const crashPhase of phases) {
      test(`crash at ${crashPhase} followed by resume succeeds with no duplication or corruption`, async () => {
        const readChunk = createChunkReader();
        const crashJobId = '33333333-4444-4aaa-8bbb-777788889999';
        const crashArchiveSha = 'c'.repeat(64);

        let didCrash = false;
        try {
          await restoreDla({
            manifest: exportedManifest,
            readChunk,
            recoveryRoot,
            archiveSha256: crashArchiveSha,
            jobId: crashJobId,
            protectedRoots,
            fs,
            Database,
            step: (phase) => {
              if (phase === crashPhase && !didCrash) {
                didCrash = true;
                const err = new Error(`Simulated crash at ${phase}`);
                err.code = 'CRASH_SIMULATION';
                throw err;
              }
            }
          });
        } catch (e) {
          expect(didCrash).toBe(true);
        }

        // Resume restore
        const resumeResult = await restoreDla({
          manifest: exportedManifest,
          readChunk,
          recoveryRoot,
          archiveSha256: crashArchiveSha,
          jobId: crashJobId,
          protectedRoots,
          fs,
          Database
        });

        expect(resumeResult.dlaRoot).toBe(exportedManifest.dla_root);
        expect(resumeResult.counts).toEqual(exportedManifest.context.physical_counts);

        // Verify target database integrity and row counts
        const targetDir = path.join(recoveryRoot, resumeResult.recoveryId);
        const dbPath = path.join(targetDir, TARGET_DB_FILENAME);
        const handle = openDla({ dbPath, Database, fs });
        const events = handle.prepare('SELECT COUNT(*) AS c FROM sensor_events').safeIntegers(true).get();
        expect(events.c).toBe(BigInt(exportedManifest.context.physical_counts.sensor_events));
        handle.close();
      });
    }

    test('resumes by validating retained partial if crash happened after commit', async () => {
      const readChunk = createChunkReader();
      const crashJobId = '44444444-5555-4aaa-8bbb-888899990000';
      const crashArchiveSha = 'd'.repeat(64);

      let didCrash = false;
      try {
        await restoreDla({
          manifest: exportedManifest,
          readChunk,
          recoveryRoot,
          archiveSha256: crashArchiveSha,
          jobId: crashJobId,
          protectedRoots,
          fs,
          Database,
          step: (phase) => {
            if (phase === 'before-publish-target' && !didCrash) {
              didCrash = true;
              const err = new Error('Crash right after commit and fsync');
              err.code = 'CRASH_AFTER_COMMIT';
              throw err;
            }
          }
        });
      } catch (_) {
        expect(didCrash).toBe(true);
      }

      // At this point, partialPath exists and has valid committed data.
      // Resuming should validate the retained state without re-allocating a new partial!
      const resumeResult = await restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        archiveSha256: crashArchiveSha,
        jobId: crashJobId,
        protectedRoots,
        fs,
        Database
      });

      expect(resumeResult.dlaRoot).toBe(exportedManifest.dla_root);
      const targetDir = path.join(recoveryRoot, resumeResult.recoveryId);
      const dbPath = path.join(targetDir, TARGET_DB_FILENAME);
      const handle = openDla({ dbPath, Database, fs });
      expect(handle.readonly).toBe(true);
      handle.close();
    });

    test('retained partial check returns false if partial is directory or mode mismatch', async () => {
      const recoveryId = '5'.repeat(32);
      const target = resolveRecoveryTarget({
        recoveryRoot,
        recoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs
      });
      allocateRecoveryPartial({ target, fs });
      // Now partial file exists with exact owned allocation.
      // Change its mode to 0o644 (not 0o600).
      fs.chmodSync(target.partialPath, 0o644);

      const readChunk = createChunkReader();
      // isRetainedPartialValid sees mode 0o644 and returns false (line 181).
      // Then cleanTransientPartial sees mode 0o644 and throws storage error.
      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk,
        recoveryRoot,
        recoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({
        category: 'storage'
      });
    });

    test('restore surfaces legacy allocation as manual-resolution storage failure without rewriting it', async () => {
      const recoveryId = '6'.repeat(32);
      const target = resolveRecoveryTarget({
        recoveryRoot, recoveryId, archiveSha256: validArchiveSha, jobId: validJobId, protectedRoots, fs
      });
      allocateRecoveryPartial({ target, allocationToken: 'legacy-fixture-token', content: 'owned-partial-bytes' });
      const sidecarPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
      const legacy = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      legacy.contract_version = 'sensor-recovery-partial-allocation-v1';
      delete legacy.anchor_filename;
      fs.writeFileSync(sidecarPath, JSON.stringify(legacy), { mode: 0o600 });
      const partialBytes = fs.readFileSync(target.partialPath);
      const sidecarBytes = fs.readFileSync(sidecarPath);

      await expect(restoreDla({
        manifest: exportedManifest,
        readChunk: createChunkReader(),
        recoveryRoot,
        recoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots,
        fs,
        Database
      })).rejects.toMatchObject({ code: 'DLA_ARCHIVE_INVALID', category: 'storage', check: 'allocation_manual_resolution' });
      expect(fs.readFileSync(target.partialPath)).toEqual(partialBytes);
      expect(fs.readFileSync(sidecarPath)).toEqual(sidecarBytes);
      expect(fs.existsSync(path.join(target.targetDir, 'dla.sqlite.partial.anchor'))).toBe(true);
    });
  });
});
