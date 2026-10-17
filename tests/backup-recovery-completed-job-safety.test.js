'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const {
  validateCompletedRestoreJob,
  readCompletedRestoreJob
} = require('../lib/backup-recovery/completed-job');
const {
  createCompletedJobEvidenceFixture,
  sha256Hex
} = require('./helpers/backup-recovery-evidence-fixture');

const tempRoots = [];

function createTempDir(prefix = 'completed-job-safety-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (_) {}
  }
});

describe('completed restore job safety, failure injection, and evidence invariants', () => {
  test('rejects evidence substitution between initial lstat and read completion', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);
    const targetFile = path.join(fixture.evidenceDir, 'backup-manifest.json');
    const originalBytes = fs.readFileSync(targetFile);

    let targetFd = null;
    let targetClosed = false;

    const interceptedFs = {
      ...fs,
      openSync(p, flags, mode) {
        const fd = fs.openSync(p, flags, mode);
        if (p === targetFile) {
          targetFd = fd;
        }
        return fd;
      },
      closeSync(fd) {
        fs.closeSync(fd);
        if (fd === targetFd) {
          targetClosed = true;
        }
      },
      lstatSync(targetPath, options) {
        const stat = fs.lstatSync(targetPath, options);
        if (targetPath === targetFile && targetClosed && options && options.bigint) {
          return new Proxy(stat, {
            get(target, prop) {
              if (prop === 'ino') return BigInt(stat.ino) + 1n;
              return Reflect.get(target, prop, target);
            }
          });
        }
        return stat;
      }
    };

    expect(() => {
      readCompletedRestoreJob({
        jobPath: fixture.jobPath,
        configuredPaths: fixture.paths,
        fs: interceptedFs,
        Database
      });
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_FILE_CHANGED',
      message: 'Completed job evidence identity changed while reading'
    }));

    // Source on disk remains authentic and unchanged
    expect(fs.readFileSync(targetFile)).toEqual(originalBytes);
  });

  test('rejects DLA database substitution or growth between initial lstat and hash completion', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);
    const originalDbBytes = fs.readFileSync(fixture.historyDbPath);

    let targetFd = null;
    let targetClosed = false;

    const interceptedFs = {
      ...fs,
      openSync(p, flags, mode) {
        const fd = fs.openSync(p, flags, mode);
        if (p === fixture.historyDbPath) {
          targetFd = fd;
        }
        return fd;
      },
      closeSync(fd) {
        fs.closeSync(fd);
        if (fd === targetFd) {
          targetClosed = true;
        }
      },
      lstatSync(targetPath, options) {
        const stat = fs.lstatSync(targetPath, options);
        if (targetPath === fixture.historyDbPath && targetClosed && options && options.bigint) {
          return new Proxy(stat, {
            get(target, prop) {
              if (prop === 'size') return BigInt(stat.size) + 1024n;
              if (prop === 'ino') return BigInt(stat.ino) + 1n;
              return Reflect.get(target, prop, target);
            }
          });
        }
        return stat;
      }
    };

    expect(() => {
      validateCompletedRestoreJob(fixture.job, fixture.paths, interceptedFs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_FILE_CHANGED',
      message: 'Completed job output identity changed while hashing'
    }));

    // Output database on disk remains untouched
    expect(fs.readFileSync(fixture.historyDbPath)).toEqual(originalDbBytes);
  });

  test('rejects category paths that diverge from fixed category roots even when configuredPaths matches', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);
    const outputRoot = path.dirname(fixture.paths.notesDir);

    const nonFixedPaths = {
      ...fixture.paths,
      profileDir: path.join(outputRoot, 'divergent-profile-root')
    };

    const divergentJob = {
      ...fixture.job,
      manualRecovery: {
        ...fixture.job.manualRecovery,
        paths: nonFixedPaths
      }
    };

    expect(() => {
      validateCompletedRestoreJob(divergentJob, nonFixedPaths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_PATHS_INVALID',
      message: 'Completed output path is not its fixed category root: profileDir'
    }));
  });

  test('rejects jobs lacking complete checkpoints for all required categories', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);

    // Missing categoryCheckpoints object
    expect(() => {
      validateCompletedRestoreJob({ ...fixture.job, categoryCheckpoints: null }, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_JOB_STATE_INVALID',
      message: 'Existing restore job lacks completed checkpoints for every required category'
    }));

    // Incomplete categoryCheckpoints (missing timelapse)
    const incompleteCheckpoints = { ...fixture.job.categoryCheckpoints };
    delete incompleteCheckpoints.timelapse;
    expect(() => {
      validateCompletedRestoreJob({ ...fixture.job, categoryCheckpoints: incompleteCheckpoints }, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_JOB_STATE_INVALID'
    }));

    // Phase not complete
    const applyingCheckpoints = {
      ...fixture.job.categoryCheckpoints,
      notes: { phase: 'applying' }
    };
    expect(() => {
      validateCompletedRestoreJob({ ...fixture.job, categoryCheckpoints: applyingCheckpoints }, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_JOB_STATE_INVALID'
    }));
  });

  test('rejects cutoff mismatch between persisted manifest and descriptor point index', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);

    const mismatchedManifest = {
      ...fixture.manifest,
      generated_at: '2026-10-15T00:00:00.000Z'
    };
    const mismatchedBytes = Buffer.from(JSON.stringify(mismatchedManifest));
    fs.writeFileSync(path.join(fixture.evidenceDir, 'backup-manifest.json'), mismatchedBytes, { mode: 0o600 });

    const updatedJob = {
      ...fixture.job,
      manualRecovery: {
        ...fixture.job.manualRecovery,
        point: {
          ...fixture.job.manualRecovery.point,
          manifestSha256: sha256Hex(mismatchedBytes)
        }
      }
    };

    expect(() => {
      validateCompletedRestoreJob(updatedJob, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH',
      message: 'Persisted manifest cutoff differs from the O5 point index'
    }));
  });

  test('rejects DLA root binding mismatch in portable manifest and authority manifest', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);

    // 1. Portable manifest has wrong DLA root
    const badDlaRootInPortable = {
      ...fixture.manifest,
      sensor_authority: { format: 'portable-authority-binding', dla_root: '0'.repeat(64) }
    };
    const badPortableBytes = Buffer.from(JSON.stringify(badDlaRootInPortable));
    fs.writeFileSync(path.join(fixture.evidenceDir, 'backup-manifest.json'), badPortableBytes, { mode: 0o600 });

    const jobWithBadPortable = {
      ...fixture.job,
      manualRecovery: {
        ...fixture.job.manualRecovery,
        point: {
          ...fixture.job.manualRecovery.point,
          manifestSha256: sha256Hex(badPortableBytes)
        }
      }
    };
    expect(() => {
      validateCompletedRestoreJob(jobWithBadPortable, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH',
      message: 'Persisted DLA root hash differs from its existing-job checkpoint'
    }));

    // Restore authentic portable manifest
    fs.writeFileSync(path.join(fixture.evidenceDir, 'backup-manifest.json'), fixture.manifestBytes, { mode: 0o600 });

    // 2. Authority manifest has wrong DLA root
    const badDlaRootInAuth = { format: 'dla-test', dla_root: '1'.repeat(64) };
    const badAuthBytes = Buffer.from(JSON.stringify(badDlaRootInAuth));
    fs.writeFileSync(path.join(fixture.evidenceDir, 'sensor-authority-manifest.json'), badAuthBytes, { mode: 0o600 });

    expect(() => {
      validateCompletedRestoreJob(fixture.job, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH',
      message: 'Persisted DLA manifest root differs from its existing-job checkpoint'
    }));
  });

  test('rejects evidence hash drift for authority manifest and keeper continuity evidence', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);

    // 1. Missing or mismatched sensorAuthorityManifestSha256
    const badAuthHashJob = {
      ...fixture.job,
      sensorAuthorityManifestSha256: '2'.repeat(64)
    };
    expect(() => {
      validateCompletedRestoreJob(badAuthHashJob, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH',
      message: 'Persisted DLA manifest evidence hash mismatch'
    }));

    // 2. Missing or mismatched continuityEvidenceSha256
    const badContinuityHashJob = {
      ...fixture.job,
      continuityEvidenceSha256: '3'.repeat(64)
    };
    expect(() => {
      validateCompletedRestoreJob(badContinuityHashJob, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH',
      message: 'Persisted continuity evidence differs from its existing-job checkpoint'
    }));

    const missingContinuityHashJob = {
      ...fixture.job,
      continuityEvidenceSha256: null
    };
    expect(() => {
      validateCompletedRestoreJob(missingContinuityHashJob, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_EVIDENCE_MISMATCH',
      message: 'Persisted continuity evidence differs from its existing-job checkpoint'
    }));
  });

  test('rejects job path ID mismatch against the durable record content', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);

    const conflictingJob = {
      ...fixture.job,
      id: '12345678-1234-4123-8123-1234567890ab'
    };
    fs.writeFileSync(fixture.jobPath, JSON.stringify(conflictingJob), { mode: 0o600 });

    expect(() => {
      readCompletedRestoreJob({
        jobPath: fixture.jobPath,
        configuredPaths: fixture.paths,
        fs,
        Database
      });
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_JOB_STATE_INVALID',
      message: 'Restore-job path ID does not match its durable record'
    }));
  });

  test('handles failures and record inconsistencies from the durable job reader', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);

    // 1. readRestoreJobRecord returns null because of invalid registryPlan
    const corruptPlanJob = {
      ...fixture.job,
      registryPlan: { invalid: true }
    };
    fs.writeFileSync(fixture.jobPath, JSON.stringify(corruptPlanJob), { mode: 0o600 });

    expect(() => {
      readCompletedRestoreJob({
        jobPath: fixture.jobPath,
        configuredPaths: fixture.paths,
        fs,
        Database
      });
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_JOB_INVALID',
      message: 'Existing restore-job reader did not validate the same record bytes'
    }));

    // 2. readRestoreJobRecord throws due to simulated filesystem failure
    fs.writeFileSync(fixture.jobPath, JSON.stringify(fixture.job), { mode: 0o600 });
    const originalReadFileSync = fs.readFileSync;
    const interceptedReadFileSync = jest.spyOn(fs, 'readFileSync').mockImplementation((targetPath, options) => {
      if (typeof targetPath === 'string' && targetPath === fixture.jobPath) {
        const err = new Error('Disk read fault');
        err.code = 'EIO';
        throw err;
      }
      return originalReadFileSync(targetPath, options);
    });

    try {
      expect(() => {
        readCompletedRestoreJob({
          jobPath: fixture.jobPath,
          configuredPaths: fixture.paths,
          fs,
          Database
        });
      }).toThrow(expect.objectContaining({
        code: 'COMPLETED_RESTORE_JOB_INVALID',
        message: expect.stringContaining('Existing restore-job reader failed: Disk read fault')
      }));
    } finally {
      interceptedReadFileSync.mockRestore();
    }
  });

  test('rejects unowned or unsafe managed history directory components', () => {
    const base = createTempDir();
    const fixture = createCompletedJobEvidenceFixture(base);
    const foreignFile = path.join(fixture.historyRoot, 'foreign-artifact.txt');
    fs.writeFileSync(foreignFile, 'unauthorized', { mode: 0o600 });

    expect(() => {
      validateCompletedRestoreJob(fixture.job, fixture.paths, fs, Database);
    }).toThrow(expect.objectContaining({
      code: 'COMPLETED_RESTORE_DLA_INVALID',
      message: 'Managed history root or recovery directory is unsafe or not job-owned'
    }));

    fs.unlinkSync(foreignFile);
  });
});
