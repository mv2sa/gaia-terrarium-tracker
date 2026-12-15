'use strict';

const fs = require('node:fs');
const { isPidAlive } = require('../tools/blue-whale/bw-c19-failure-matrix/shared');
const {
  runCaptureCrashAndMissingDestinationDrill,
  runCaptureDiskFullAndMissingSourceDrill
} = require('../tools/blue-whale/bw-c19-failure-matrix/capture-failures');

describe('BW-C19-a integrated capture crash, disk-full, and missing-destination drills', () => {
  test('real server SIGKILL mid-export, missing/substituted C09 destination, and missing C13 camera dest cannot publish false success or damage prior points', async () => {
    const receipt = await runCaptureCrashAndMissingDestinationDrill({
      terrariums: {
        primaryId: 'spruce-ridge-1',
        primaryName: 'Spruce Ridge One',
        secondaryId: 'amber-shelf-2',
        secondaryName: 'Amber Shelf Two',
        referenceId: 'atrium-ref-0',
        referenceName: 'Atrium Reference Zero'
      }
    });

    expect(receipt.drill).toBe('BW-C19-a-crash-and-missing-destination');
    expect(receipt.status).toBe('PASS');
    expect(receipt.baselineDeliveryId).toMatch(/^[a-f0-9-]{36}$/);
    expect(receipt.interruptedExportJobId).toMatch(/^[a-f0-9-]{36}$/);
    expect(receipt.orphanSweptAfterSigkill).toBe(true);
    expect(['BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE'])
      .toContain(receipt.missingDestinationCode);
    expect(['BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE'])
      .toContain(receipt.substitutedDestinationCode);
    expect(receipt.c10MissingCameraOutcome).toBe('failed');
    expect(receipt.c11RetainedPreviousObserved).toBe(true);
    expect(receipt.priorRecoveryPointsIntact).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);
  }, 90000);

  test('capture disk-full across export, C09 delivery, C10 Track 1/2, and missing authoritative source roots fail closed preserving prior points', async () => {
    const receipt = await runCaptureDiskFullAndMissingSourceDrill({
      terrariums: {
        primaryId: 'birch-glade-3',
        primaryName: 'Birch Glade Three',
        secondaryId: 'ochre-cliff-4',
        secondaryName: 'Ochre Cliff Four',
        referenceId: 'foyer-ref-1',
        referenceName: 'Foyer Reference One'
      }
    });

    expect(receipt.drill).toBe('BW-C19-a-disk-full-and-missing-source');
    expect(receipt.status).toBe('PASS');
    expect(receipt.exportPreflightCode).toBe('BACKUP_EXPORT_DISK_FULL');
    expect(receipt.exportRuntimeCode).toBe('BACKUP_EXPORT_DISK_FULL');
    expect(receipt.c09PreflightCode).toBe('BACKUP_DELIVERY_CAPACITY_INSUFFICIENT');
    expect(receipt.c09RuntimeCode).toBe('BACKUP_DELIVERY_DISK_FULL');
    expect(receipt.c10Track1DiskFullCode).toBe('BACKUP_EXPORT_DISK_FULL');
    expect(receipt.c10Track2SpaceCode).toBe('INSUFFICIENT_SPACE');
    expect(receipt.missingCameraSourceCode).toBe('SOURCE_EMPTY');
    expect(receipt.missingSensorAuthorityCode).toBe('SENSOR_AUTHORITY_UNAVAILABLE');
    expect(receipt.corruptRegistryStatus).toBeGreaterThanOrEqual(400);
    expect(receipt.sourceNotesUnchanged).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);
  }, 90000);

  test('C19-a cleanup guarantee stops live server and deletes temporary root on mid-drill failure', async () => {
    let capturedRoot = null;
    let capturedPid = null;
    let aliveAtFault = false;

    await expect(runCaptureCrashAndMissingDestinationDrill({
      onStage: async (stage, ctx) => {
        if (stage === 'server_started') {
          capturedRoot = ctx.root;
          capturedPid = ctx.pid;
          aliveAtFault = isPidAlive(capturedPid);
          throw new Error('SYNTHETIC_C19A_FAULT');
        }
      }
    })).rejects.toThrow('SYNTHETIC_C19A_FAULT');

    expect(capturedRoot).toBeTruthy();
    expect(capturedPid).toBeGreaterThan(0);
    expect(aliveAtFault).toBe(true);
    expect(isPidAlive(capturedPid)).toBe(false);
    expect(fs.existsSync(capturedRoot)).toBe(false);
  }, 30000);
});
