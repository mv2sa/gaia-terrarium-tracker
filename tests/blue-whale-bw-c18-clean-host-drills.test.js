'use strict';

const fs = require('node:fs');
const {
  ALL_SIX_CATEGORIES,
  runPlainCleanHostDrill,
  runEncryptedCleanHostDrill
} = require('../tools/blue-whale/bw-c18-clean-host-drills/runner');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

describe('BW-C18 clean-host whole-application disaster recovery drills', () => {
  test('C18-a: plain clean-host recovery restores all categories across restart without original host or Pi', async () => {
    const receipt = await runPlainCleanHostDrill({
      terrariums: {
        primaryId: 'fern-hollow-9',
        primaryName: 'Fern Hollow Nine',
        secondaryId: 'quartz-ledge-4',
        secondaryName: 'Quartz Ledge Four',
        referenceId: 'studio-ambient-0',
        referenceName: 'Studio Ambient Zero'
      }
    });

    expect(receipt.drill).toBe('BW-C18-a');
    expect(receipt.status).toBe('PASS');
    expect(receipt.encrypted).toBe(false);
    expect(receipt.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.categoriesExported).toEqual(ALL_SIX_CATEGORIES);
    expect(receipt.sourceDestroyed).toBe(true);
    expect(receipt.cleanRestartVerified).toBe(true);
    expect(receipt.verification.verifiedTerrariums).toEqual([
      'fern-hollow-9',
      'quartz-ledge-4',
      'studio-ambient-0'
    ]);
    expect(receipt.verification.dormantDlaRecoveryId).toMatch(/^[a-f0-9]+$/);
    expect(receipt.verification.excludedPathsVerifiedAbsent).toBe(8);
    expect(receipt.verification.setupTokenIsolated).toBe(true);
    expect(receipt.verification.canaryScanClean).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);

    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toMatch(/owner-password|tt_session|backup-recovery-key|material/i);
  }, 90000);

  test('C18-b: encrypted clean-host recovery enforces fail-closed negatives and restores via retained recovery file', async () => {
    const receipt = await runEncryptedCleanHostDrill({
      terrariums: {
        primaryId: 'lichen-arch-3',
        primaryName: 'Lichen Arch Three',
        secondaryId: 'shale-basin-7',
        secondaryName: 'Shale Basin Seven',
        referenceId: 'gallery-ambient-2',
        referenceName: 'Gallery Ambient Two'
      }
    });

    expect(receipt.drill).toBe('BW-C18-b');
    expect(receipt.status).toBe('PASS');
    expect(receipt.encrypted).toBe(true);
    expect(receipt.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.categoriesExported).toEqual(ALL_SIX_CATEGORIES);
    expect(receipt.sourceDestroyed).toBe(true);
    expect(receipt.cleanRestartVerified).toBe(true);
    expect(receipt.negativeDrills).toMatchObject({
      missingKey: { status: 400, code: 'BACKUP_KEY_INVALID_INPUT' },
      wrongPassphrase: { status: 400, code: 'RESTORE_AUTHENTICATION_FAILED' },
      wrongRecoveryFile: { status: 400, code: 'RESTORE_AUTHENTICATION_FAILED' }
    });
    expect([400, 409]).toContain(receipt.negativeDrills.tamperedArchive.status);
    expect(receipt.verification.verifiedTerrariums).toEqual([
      'lichen-arch-3',
      'shale-basin-7',
      'gallery-ambient-2'
    ]);
    expect(receipt.verification.dormantDlaRecoveryId).toMatch(/^[a-f0-9]+$/);
    expect(receipt.verification.excludedPathsVerifiedAbsent).toBe(10);
    expect(receipt.verification.setupTokenIsolated).toBe(true);
    expect(receipt.verification.canaryScanClean).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);

    const serialized = JSON.stringify(receipt);
    expect(serialized).not.toMatch(/owner-password|tt_session|wrong-passphrase-for-bw-c18|"material"|backup-recovery-key/i);
  }, 90000);

  test('cleanup guarantee: mid-drill failure stops live server process and removes temporary directories', async () => {
    let capturedRoot = null;
    let existedAtFault = false;
    let serverPidAtFault = null;
    let aliveAtFault = false;
    await expect(runPlainCleanHostDrill({
      onStage: async (stage, context) => {
        if (stage === 'source_server_started') {
          capturedRoot = context.root;
          existedAtFault = fs.existsSync(capturedRoot);
          serverPidAtFault = context.pid;
          aliveAtFault = isPidAlive(serverPidAtFault);
          throw new Error('SYNTHETIC_MID_DRILL_FAULT');
        }
      }
    })).rejects.toThrow('SYNTHETIC_MID_DRILL_FAULT');

    expect(capturedRoot).toBeTruthy();
    expect(existedAtFault).toBe(true);
    expect(serverPidAtFault).toBeGreaterThan(0);
    expect(aliveAtFault).toBe(true);
    expect(isPidAlive(serverPidAtFault)).toBe(false);
    expect(fs.existsSync(capturedRoot)).toBe(false);
  }, 30000);
});
