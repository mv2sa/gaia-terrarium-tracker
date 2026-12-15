'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  runInvalidInputsAndKeyMaterialDrill,
  runPopulatedHostConflictsDrill
} = require('../tools/blue-whale/bw-c19-failure-matrix/conflicts-and-inputs');

describe('BW-C19-c invalid inputs, bad key material, populated-host conflicts, and failure-matrix reconciliation', () => {
  test('invalid/hostile archives and bad key/confirmation inputs fail closed through real server HTTP with zero host mutation', async () => {
    const receipt = await runInvalidInputsAndKeyMaterialDrill({
      terrariums: {
        primaryId: 'maple-cove-11',
        primaryName: 'Maple Cove Eleven',
        secondaryId: 'slate-bluff-12',
        secondaryName: 'Slate Bluff Twelve',
        referenceId: 'entry-ref-5',
        referenceName: 'Entry Reference Five'
      }
    });

    expect(receipt.drill).toBe('BW-C19-c-invalid-inputs-and-bad-key-material');
    expect(receipt.status).toBe('PASS');
    expect(receipt.unauthExportStatus).toBe(401);
    expect(receipt.emptyRegistryExportCode).toBe('BACKUP_SELECTION_EMPTY_REGISTRY');
    expect(receipt.legacyDryRunCode).toBe('SELECTIVE_RESTORE_JOB_REQUIRED');
    expect(receipt.archiveVerdicts.checksumMismatch.code).toBe('CHECKSUM_MISMATCH');
    expect(['UNSUPPORTED_MANIFEST', 'PROTECTED_MANIFEST_INVALID']).toContain(receipt.archiveVerdicts.unsupportedManifest.code);
    expect(receipt.archiveVerdicts.duplicateKeyManifest.code).toBe('UNSUPPORTED_MANIFEST');
    expect(receipt.applyWithoutPreviewCode).toBe('RESTORE_JOB_PREVIEW_REQUIRED');
    expect(receipt.plainKeyMismatchCode).toBe('BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH');
    expect(receipt.wrongOwnerPasswordStatus).toBe(401);
    expect(receipt.grantReplayCode).toBe('BACKUP_KEY_CONFIRMATION_REQUIRED');
    expect(receipt.crossPhaseGrantCode).toBe('BACKUP_KEY_CONFIRMATION_REQUIRED');
    expect(receipt.zeroHostMutationVerified).toBe(true);
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);
  }, 90000);

  test('populated-host terrarium ID, role, camera-prefix, live-observation-append, and C14 4-way merge conflicts fail closed while disjoint additive restore succeeds', async () => {
    const receipt = await runPopulatedHostConflictsDrill();

    expect(receipt.drill).toBe('BW-C19-c-populated-host-conflicts');
    expect(receipt.status).toBe('PASS');
    expect(receipt.unknownTerrariumCode).toBe('BACKUP_SELECTION_UNKNOWN_TERRARIUM');
    expect(receipt.additiveConflictCode).toBe('RESTORE_CONFLICT');
    expect(receipt.roleConflictCode).toBe('RESTORE_ROLE_CONFLICT');
    expect(receipt.cameraPrefixConflictCode).toBe('CAMERA_PREFIX_REQUIRED');
    expect(receipt.liveObservationConflictCode).toBe('RESTORE_CONFLICT');
    expect(receipt.disjointAdditiveSucceeded).toBe(true);
    expect(receipt.c14ConflictReasons).toEqual([
      'parent_type_mismatch',
      'sha256_mismatch',
      'size_mismatch',
      'type_mismatch'
    ]);
    expect(receipt.c14ApplyCode).toBe('MERGE_CONFLICTS');
    expect(fs.existsSync(receipt.tempRootPath)).toBe(false);
  }, 90000);

  test('canonical BW-C19 failure-matrix contract reconciles all 14 BW-C01 fault rows and preserves C15-b/C16 project-closeout boundary', () => {
    const docPath = path.resolve(__dirname, '../docs/features/blue-whale-bw-c19-failure-matrix.md');
    const text = fs.readFileSync(docPath, 'utf8');
    for (const heading of [
      'Total Host / Disk Loss',
      'Server Crash Mid-Export',
      'Server Crash Mid-Restore',
      'Storage Exhaustion',
      'Archive Payload Corruption',
      'Semantic Source Corruption',
      'Missing Authoritative Root',
      'Undelivered Telemetry Before Cutoff',
      'Restoration Without Original Pi',
      'Surviving Pi Replay After Restore',
      'Restore ID & Path Conflicts',
      'Incorrect AES Passphrase',
      'Missing Destination / Network Copy',
      'Raw Media Merge Conflicts'
    ]) {
      expect(text).toContain(heading);
    }
    expect(text).toMatch(/BW-C15-b/);
    expect(text).toMatch(/BW-C16/);
    expect(text).toMatch(/`C19-c` completes `BW-C19` only/);
  }, 15000);
});
