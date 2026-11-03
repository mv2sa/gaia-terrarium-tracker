'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { publishPreparedArtifactAsync } = require('../lib/report-artifact-io');
const { createTempDir, cleanupTempDir, setupSpool } = require('./helpers/report-io-fixture');

describe('report-prepared-publication-validation', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  test('publishes valid prepared artifact when wire is omitted and expect.reportId is null', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    const { wire, ...manifestWithoutWire } = manifest;
    manifestWithoutWire.reportId = null;

    const published = await publishPreparedArtifactAsync({
      fs,
      path,
      notesDir,
      segments: ['enc-1', '.keeper-reports'],
      spoolDir,
      manifest: manifestWithoutWire,
      expect: { scopeId: 'enc-1', reportId: null }
    });

    expect(published.status).toBe('saved');
    expect(published.report_id).toBeNull();
  });

  test('rejects non-positive safe integer quota overrides', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest,
        maxEncodedBytes: 0
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest,
        maxDecodedBytes: NaN
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('rejects segments that do not match [scopeId, .keeper-reports]', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['other-scope', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('rejects artifact exceeding maxEncodedBytes with REPORT_SAVE_TOO_LARGE', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest,
        maxEncodedBytes: manifest.artifact.size - 1
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });
  });

  test('rejects wire exceeding maxDecodedBytes with REPORT_SAVE_TOO_LARGE', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest,
        maxDecodedBytes: manifest.wire.size - 1
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });
  });

  test('aborts without publishing if checksum mismatches', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    manifest.artifact.sha256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    const target = path.join(notesDir, 'enc-1', '.keeper-reports', 'latest.json');
    expect(fs.existsSync(target)).toBe(false);
  });

  test('validates manifest and expect identity strictly before publication', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    // Missing fs or fs.promises.open
    await expect(publishPreparedArtifactAsync({ path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs: { promises: null }, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Invalid manifest
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: null }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Scope mismatch and invalid scope
    await expect(publishPreparedArtifactAsync({
      fs, path, notesDir, segments: ['../bad', '.keeper-reports'], spoolDir, manifest: { ...manifest, scopeId: '../bad' }
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({
      fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest,
      expect: { scopeId: 'other-scope', reportId: 'rep-123' }
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // ReportId mismatch and invalid reportId
    await expect(publishPreparedArtifactAsync({
      fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, reportId: '' }
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({
      fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest,
      expect: { scopeId: 'enc-1', reportId: 'other-rep' }
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Invalid savedAt
    await expect(publishPreparedArtifactAsync({
      fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, savedAt: 'invalid-date' }
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Invalid codec or version
    await expect(publishPreparedArtifactAsync({
      fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, codec: 123 }
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({
      fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, version: {} }
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Bad artifact name, size, sha
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, artifact: null } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, artifact: { ...manifest.artifact, name: 'other.bin' } } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, artifact: { ...manifest.artifact, size: -5 } } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, artifact: { ...manifest.artifact, sha256: 'short' } } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Bad wire name, size, sha
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, wire: null } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, wire: { ...manifest.wire, name: 'other.json' } } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, wire: { ...manifest.wire, size: 0 } } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest: { ...manifest, wire: { ...manifest.wire, sha256: 'xyz' } } }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Bad spoolDir (empty, relative, symlink)
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir: '', manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir: './relative', manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    const symlinkSpool = path.join(tempDir, 'spool-symlink');
    fs.symlinkSync(spoolDir, symlinkSpool);
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir: symlinkSpool, manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Nonexistent spool directory
    const missingSpool = path.join(tempDir, 'missing-spool-dir');
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir: missingSpool, manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Spool directory unsafe mode
    fs.chmodSync(spoolDir, 0o777);
    await expect(publishPreparedArtifactAsync({ fs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    fs.chmodSync(spoolDir, 0o700);

    // Spool directory open descriptor error
    const openFailFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          if (target === spoolDir) {
            throw new Error('open spoolDir failed');
          }
          return fs.promises.open(target, flags, mode);
        }
      }
    };
    await expect(publishPreparedArtifactAsync({ fs: openFailFs, path, notesDir, segments: ['enc-1', '.keeper-reports'], spoolDir, manifest }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('rejects spool artifact without ARTIFACT_HEADER_V1 or smaller than header', async () => {
    const badContent = Buffer.from('NOT_A_VALID_HEADER\n{"data":123}');
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir, { artifactContent: badContent });

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Spool artifact smaller than header
    const tinyPath = path.join(spoolDir, 'artifact.bin');
    fs.writeFileSync(tinyPath, Buffer.from('short'), { mode: 0o600 });
    manifest.artifact.size = 5;
    manifest.artifact.sha256 = crypto.createHash('sha256').update(Buffer.from('short')).digest('hex');

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('rejects unsafe spool artifact with wrong permissions or size mismatch', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    const artifactPath = path.join(spoolDir, 'artifact.bin');
    fs.chmodSync(artifactPath, 0o666);

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Size mismatch
    fs.chmodSync(artifactPath, 0o600);
    manifest.artifact.size = manifest.artifact.size + 10;
    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('fails if spool artifact cannot be opened', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    fs.unlinkSync(path.join(spoolDir, 'artifact.bin'));

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('target directory unsafe throws REPORT_PATH_UNSAFE', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    const targetDir = path.join(notesDir, 'enc-1', '.keeper-reports');
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    const fakeFs = {
      ...fs,
      fchmodSync: () => {},
      fstatSync: (fd) => {
        const s = fs.fstatSync(fd);
        return Object.create(s, { mode: { value: 0o777 } });
      }
    };

    await expect(
      publishPreparedArtifactAsync({
        fs: fakeFs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('temporary file unsafe check throws REPORT_PATH_UNSAFE', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          if (String(target).includes('/.latest.')) {
            const origStat = h.stat.bind(h);
            h.stat = async () => {
              const s = await origStat();
              return Object.create(s, { nlink: { value: 2 } });
            };
          }
          return h;
        }
      }
    };

    await expect(
      publishPreparedArtifactAsync({
        fs: fakeFs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('spool handle is closed if directory acquisition fails before publication', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir: '', // Fails withAnchoredDirsAsync before callback runs
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      })
    ).rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });
});
