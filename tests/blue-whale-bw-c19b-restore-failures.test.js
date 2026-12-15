'use strict';

const fs = require('node:fs');
const { isPidAlive } = require('../tools/blue-whale/bw-c19-failure-matrix/shared');
const {
  runRealServerCrashAndResumeRestoreDrill,
  runRestoreDiskFullDriftAndCameraFaultsDrill
} = require('../tools/blue-whale/bw-c19-failure-matrix/restore-failures');

describe('BW-C19-b interrupted, restarted, and disk-full restore resilience drills', () => {
  test('plain 6-category restore survives real server SIGKILL, fences competing jobs, resumes safely, and recovers stale post-apply lock', async () => {
    const receipt = await runRealServerCrashAndResumeRestoreDrill({
      encrypted: false,
      terrariums: {
        primaryId: 'alder-hollow-5',
        primaryName: 'Alder Hollow Five',
        secondaryId: 'flint-step-6',
        secondaryName: 'Flint Step Six',
        referenceId: 'porch-ref-2',
        referenceName: 'Porch Reference Two'
      }
    });

    expect(receipt.drill).toBe('BW-C19-b-plain-crash-resume');
    expect(receipt.status).toBe('PASS');
    expect(receipt.checkpointedFilesBeforeCrash).toBeGreaterThanOrEqual(1);
    expect(receipt.rehydratedStatus).toBe('interrupted');
    expect(receipt.competingJobCode).toBe('RESTORE_LOCKED');
    expect(receipt.badHashCode).toBe('RESTORE_JOB_HASH_MISMATCH');
    expect(receipt.badModeCode).toBe('RESTORE_JOB_MODE_MISMATCH');
    expect(receipt.terminalLockRecovered).toBe(true);
    expect(receipt.idempotentReplayVerified).toBe(true);
    expect(receipt.verification.verifiedTerrariums).toEqual(['alder-hollow-5', 'flint-step-6', 'porch-ref-2']);
    expect(receipt.verification.canaryScanClean).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);
  }, 90000);

  test('encrypted 6-category restore survives real server SIGKILL, retains lock on wrong key, resumes via recovery file, and replays keyless after terminal lock recovery', async () => {
    const receipt = await runRealServerCrashAndResumeRestoreDrill({
      encrypted: true,
      terrariums: {
        primaryId: 'cypress-arch-7',
        primaryName: 'Cypress Arch Seven',
        secondaryId: 'pumice-ledge-8',
        secondaryName: 'Pumice Ledge Eight',
        referenceId: 'wing-ref-3',
        referenceName: 'Wing Reference Three'
      }
    });

    expect(receipt.drill).toBe('BW-C19-b-encrypted-crash-resume');
    expect(receipt.status).toBe('PASS');
    expect(receipt.checkpointedFilesBeforeCrash).toBeGreaterThanOrEqual(1);
    expect(receipt.rehydratedStatus).toBe('interrupted');
    expect(receipt.competingJobCode).toBe('RESTORE_LOCKED');
    expect(receipt.encryptedResumeWrongKeyCode).toBe('RESTORE_AUTHENTICATION_FAILED');
    expect(receipt.terminalLockRecovered).toBe(true);
    expect(receipt.idempotentReplayVerified).toBe(true);
    expect(receipt.verification.verifiedTerrariums).toEqual(['cypress-arch-7', 'pumice-ledge-8', 'wing-ref-3']);
    expect(receipt.verification.canaryScanClean).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);
  }, 90000);

  test('restore disk-full (upload, apply, encrypted flush, DLA SQLITE_FULL), external drift+abort, C10 fencing, and C14 camera faults remain safe', async () => {
    const receipt = await runRestoreDiskFullDriftAndCameraFaultsDrill({
      terrariums: {
        primaryId: 'hemlock-bay-9',
        primaryName: 'Hemlock Bay Nine',
        secondaryId: 'quartz-mesa-10',
        secondaryName: 'Quartz Mesa Ten',
        referenceId: 'loft-ref-4',
        referenceName: 'Loft Reference Four'
      }
    });

    expect(receipt.drill).toBe('BW-C19-b-disk-full-drift-and-camera-faults');
    expect(receipt.status).toBe('PASS');
    expect(receipt.uploadDiskFullCode).toBe('RESTORE_DISK_FULL');
    expect(receipt.applyDiskFullCode).toBe('RESTORE_DISK_FULL');
    expect(receipt.schedulerFencedOnRestore).toBe(true);
    expect(receipt.driftResumeCode).toBe('RESTORE_CONFLICT');
    expect(receipt.abortPreservedOnDiskFile).toBe(true);
    expect(receipt.encryptedFlushCode).toBe('RESTORE_DISK_FULL');
    expect(receipt.dlaFullCode).toBe('DLA_ARCHIVE_INVALID');
    expect(receipt.dlaFullCategory).toBe('storage');
    expect(receipt.dlaFullErrno).toBe('SQLITE_FULL');
    expect(receipt.c14StageDiskFullCode).toBe('INSUFFICIENT_SPACE');
    expect(receipt.c14IncompleteScratchCode).toBe('SCRATCH_INCOMPLETE');
    expect(receipt.c14MergeDiskFullCode).toBe('INSUFFICIENT_SPACE');
    expect(receipt.c14MergeReplayCompleted).toBe(true);
    expect(receipt.c13RepoIntact).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);
  }, 90000);

  test('C19-b cleanup guarantee stops live clean server and deletes temporary root on mid-drill failure', async () => {
    let capturedRoot = null;
    let capturedPid = null;
    let aliveAtFault = false;

    await expect(runRealServerCrashAndResumeRestoreDrill({
      encrypted: false,
      onStage: async (stage, ctx) => {
        if (stage === 'clean_server_started') {
          capturedRoot = ctx.root;
          capturedPid = ctx.pid;
          aliveAtFault = isPidAlive(capturedPid);
          throw new Error('SYNTHETIC_C19B_FAULT');
        }
      }
    })).rejects.toThrow('SYNTHETIC_C19B_FAULT');

    expect(capturedRoot).toBeTruthy();
    expect(capturedPid).toBeGreaterThan(0);
    expect(aliveAtFault).toBe(true);
    expect(isPidAlive(capturedPid)).toBe(false);
    expect(fs.existsSync(capturedRoot)).toBe(false);
  }, 60000);
});
