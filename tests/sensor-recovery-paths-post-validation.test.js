'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  resolveRecoveryTarget, allocateRecoveryPartial, publishRecoveryTarget,
  cleanTransientPartial, TARGET_ALLOCATION_FILENAME
} = require('../lib/sensor-recovery-paths');

describe('recovery publication post-validation file security', () => {
  let root;
  let target;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-post-validation-'));
    fs.chmodSync(root, 0o700);
    for (const name of ['recovery', 'authority', 'notes', 'auth']) {
      fs.mkdirSync(path.join(root, name), { mode: 0o700 });
    }
    target = resolveRecoveryTarget({
      recoveryRoot: path.join(root, 'recovery'), recoveryId: 'c'.repeat(32),
      archiveSha256: 'd'.repeat(64), jobId: '11111111-1111-4111-8111-111111111111',
      protectedRoots: {
        authorityDir: path.join(root, 'authority'), notesDir: path.join(root, 'notes'),
        authDir: path.join(root, 'auth')
      }
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const unsafeValidator = async (file, expected) => {
    fs.chmodSync(file, 0o644);
    return { valid: true, ...expected };
  };

  test('a mode change during partial validation blocks publication and preserves the partial', async () => {
    allocateRecoveryPartial({ target, content: 'synthetic partial' });
    await expect(publishRecoveryTarget({ target, validatePartial: unsafeValidator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.existsSync(target.dbPath)).toBe(false);
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('synthetic partial');
  });

  test('a mode change during existing-target validation cannot report success', async () => {
    fs.writeFileSync(target.dbPath, 'synthetic final', { mode: 0o600 });
    await expect(publishRecoveryTarget({ target, validateExisting: unsafeValidator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('synthetic final');
  });

  test('a mode change during link-pair validation leaves both names untouched', async () => {
    allocateRecoveryPartial({ target, content: 'synthetic pair' });
    fs.linkSync(target.partialPath, target.dbPath);
    await expect(publishRecoveryTarget({ target, validateExisting: unsafeValidator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_TARGET_DIVERGENT' });
    const final = fs.lstatSync(target.dbPath);
    const partial = fs.lstatSync(target.partialPath);
    expect({ dev: final.dev, ino: final.ino, nlink: final.nlink })
      .toEqual({ dev: partial.dev, ino: partial.ino, nlink: 3 });
  });

  test.each(['partial', 'linkpair', 'cleanup'])('same-inode allocation-token tampering preserves data during %s', async stage => {
    const allocation = allocateRecoveryPartial({ target, content: 'synthetic retained data' });
    if (stage === 'linkpair') fs.linkSync(target.partialPath, target.dbPath);
    const sidecarPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    const originalInode = fs.lstatSync(sidecarPath).ino;
    const tamper = () => {
      const metadata = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      metadata.allocation_token = 'different-valid-token';
      fs.writeFileSync(sidecarPath, JSON.stringify(metadata));
      expect(fs.lstatSync(sidecarPath).ino).toBe(originalInode);
    };
    if (stage === 'cleanup') {
      tamper();
      expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken }))
        .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    } else {
      const validator = async (_file, expected) => { tamper(); return { valid: true, ...expected }; };
      await expect(publishRecoveryTarget({ target, validatePartial: validator, validateExisting: validator }))
        .rejects.toMatchObject({ code: stage === 'partial' ? 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' : 'SENSOR_RECOVERY_TARGET_DIVERGENT' });
    }
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('synthetic retained data');
    expect(fs.existsSync(sidecarPath)).toBe(true);
    expect(fs.existsSync(target.dbPath)).toBe(stage === 'linkpair');
  });

  test.each(['before-link', 'after-link', 'reconcile-linkpair-before-unlink'])('replacement in %s callback is preserved', async hook => {
    allocateRecoveryPartial({ target, content: 'owned original' });
    if (hook === 'reconcile-linkpair-before-unlink') fs.linkSync(target.partialPath, target.dbPath);
    const validator = async (_file, expected) => ({ valid: true, ...expected });
    await expect(publishRecoveryTarget({
      target, validatePartial: validator, validateExisting: validator,
      step: name => {
        if (name === hook) {
          fs.unlinkSync(target.partialPath);
          fs.writeFileSync(target.partialPath, 'foreign replacement', { mode: 0o600 });
        }
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('foreign replacement');
    expect(fs.existsSync(path.join(target.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);
    expect(fs.existsSync(target.dbPath)).toBe(hook !== 'before-link');
    if (hook !== 'before-link') expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('owned original');
  });

  test('same-handle retry cannot adopt a token rejected after validation', async () => {
    allocateRecoveryPartial({ target, content: 'retained pair' });
    fs.linkSync(target.partialPath, target.dbPath);
    const metadataPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    await expect(publishRecoveryTarget({
      target, validateExisting: async (_file, expected) => {
        const data = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
        data.allocation_token = 'different-valid-token';
        fs.writeFileSync(metadataPath, JSON.stringify(data));
        return { valid: true, ...expected };
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_TARGET_DIVERGENT' });
    await expect(publishRecoveryTarget({ target, validateExisting: async (_file, expected) => ({ valid: true, ...expected }) }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(fs.existsSync(target.partialPath)).toBe(true);
    expect(fs.existsSync(metadataPath)).toBe(true);
    expect(fs.lstatSync(target.dbPath).nlink).toBe(3);
  });

  test('fresh-handle orphan cleanup rejects a mismatched supplied token', async () => {
    allocateRecoveryPartial({ target, content: 'retained orphan' });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    const restarted = resolveRecoveryTarget({
      recoveryRoot: path.join(root, 'recovery'), recoveryId: target.recoveryId,
      archiveSha256: target.archiveSha256, jobId: target.jobId,
      protectedRoots: { authorityDir: path.join(root, 'authority'), notesDir: path.join(root, 'notes'), authDir: path.join(root, 'auth') }
    });
    await expect(publishRecoveryTarget({
      target: restarted, allocationToken: 'wrong-valid-token',
      validateExisting: async (_file, expected) => ({ valid: true, ...expected })
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(fs.readFileSync(restarted.dbPath, 'utf8')).toBe('retained orphan');
    expect(fs.existsSync(path.join(restarted.targetDir, TARGET_ALLOCATION_FILENAME))).toBe(true);
  });

  test.each(['partial_dev', 'partial_ino'])('same-handle reload cannot adopt changed %s metadata', async field => {
    allocateRecoveryPartial({ target, content: 'retained data identity' });
    fs.linkSync(target.partialPath, target.dbPath);
    const metadataPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
    const metadataInode = fs.lstatSync(metadataPath).ino;
    const dataInode = fs.lstatSync(target.partialPath).ino;
    metadata[field] += 1;
    const tamperedBytes = Buffer.from(JSON.stringify(metadata));
    fs.writeFileSync(metadataPath, tamperedBytes);
    const validateExisting = jest.fn(async (_file, expected) => ({ valid: true, ...expected }));

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(publishRecoveryTarget({ target, validateExisting }))
        .rejects.toMatchObject({
          code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED'
        });
      expect(fs.readFileSync(metadataPath)).toEqual(tamperedBytes);
      expect(fs.lstatSync(metadataPath).ino).toBe(metadataInode);
      expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('retained data identity');
      expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('retained data identity');
      expect(fs.lstatSync(target.partialPath).ino).toBe(dataInode);
      expect(fs.lstatSync(target.dbPath).ino).toBe(dataInode);
      expect(fs.lstatSync(target.dbPath).nlink).toBe(3);
    }
    expect(validateExisting).not.toHaveBeenCalled();
  });

  test('same-handle reload cannot adopt a replacement sidecar with identical bytes', async () => {
    allocateRecoveryPartial({ target, content: 'retained metadata identity' });
    fs.linkSync(target.partialPath, target.dbPath);
    const metadataPath = path.join(target.targetDir, TARGET_ALLOCATION_FILENAME);
    const originalBytes = fs.readFileSync(metadataPath);
    const originalInode = fs.lstatSync(metadataPath).ino;
    const retainedPath = path.join(target.targetDir, 'retained-sidecar-test-copy');
    fs.renameSync(metadataPath, retainedPath);
    fs.writeFileSync(metadataPath, originalBytes, { mode: 0o600 });
    const replacementInode = fs.lstatSync(metadataPath).ino;
    expect(replacementInode).not.toBe(originalInode);
    const validateExisting = jest.fn(async (_file, expected) => ({ valid: true, ...expected }));

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(publishRecoveryTarget({ target, validateExisting }))
        .rejects.toMatchObject({
          code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED'
        });
      expect(fs.readFileSync(metadataPath)).toEqual(originalBytes);
      expect(fs.lstatSync(metadataPath).ino).toBe(replacementInode);
      expect(fs.readFileSync(retainedPath)).toEqual(originalBytes);
      expect(fs.lstatSync(retainedPath).ino).toBe(originalInode);
      expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('retained metadata identity');
      expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('retained metadata identity');
      expect(fs.lstatSync(target.dbPath).ino).toBe(fs.lstatSync(target.partialPath).ino);
      expect(fs.lstatSync(target.dbPath).nlink).toBe(3);
    }
    expect(validateExisting).not.toHaveBeenCalled();
  });
});
