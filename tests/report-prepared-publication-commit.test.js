'use strict';

const fs = require('fs');
const path = require('path');
const { publishPreparedArtifactAsync } = require('../lib/report-artifact-io');
const { createTempDir, cleanupTempDir, createValidArtifact, setupSpool } = require('./helpers/report-io-fixture');

describe('report-prepared-publication-commit', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  test('publishes valid prepared artifact atomically and verifies sha256', async () => {
    const { notesDir, spoolDir, artifactContent, manifest } = setupSpool(tempDir);

    const published = await publishPreparedArtifactAsync({
      fs,
      path,
      notesDir,
      segments: ['enc-1', '.keeper-reports'],
      spoolDir,
      manifest,
      expect: { scopeId: 'enc-1', reportId: 'rep-123' }
    });

    expect(published).toMatchObject({
      scope: { id: 'enc-1' },
      report_id: 'rep-123',
      status: 'saved',
      saved_at: manifest.savedAt
    });

    const publishedFile = path.join(notesDir, 'enc-1', '.keeper-reports', 'latest.json');
    expect(fs.existsSync(publishedFile)).toBe(true);
    expect(fs.readFileSync(publishedFile)).toEqual(artifactContent);
  });

  test('write failure during chunk copy throws REPORT_SAVE_FAILED', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          if (String(target).includes('/.latest.')) {
            h.write = async () => ({ bytesWritten: 0 });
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
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('truncated copy throws REPORT_SAVE_FAILED', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          if (String(target).includes('/artifact.bin')) {
            let readCount = 0;
            const origRead = h.read.bind(h);
            h.read = async (buf, offset, length, pos) => {
              readCount++;
              if (readCount > 1) return { bytesRead: 0 };
              return origRead(buf, offset, length, pos);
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
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('restore fence flip during write / beforeCommit throws and leaves old slot byte exact', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    const targetDir = path.join(notesDir, 'enc-1', '.keeper-reports');
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const originalFile = path.join(targetDir, 'latest.json');
    const originalContent = Buffer.from('ORIGINAL_SLOT_BYTES');
    fs.writeFileSync(originalFile, originalContent, { mode: 0o600 });
    fs.chmodSync(originalFile, 0o600);

    let beforeCommitCalled = false;
    const beforeCommit = jest.fn(() => {
      beforeCommitCalled = true;
      throw Object.assign(new Error('Restore in progress'), { code: 'REPORT_RESTORE_BLOCKED' });
    });

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest,
        beforeCommit
      })
    ).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });

    expect(beforeCommitCalled).toBe(true);
    expect(fs.readFileSync(originalFile)).toEqual(originalContent);
    const remainingFiles = fs.readdirSync(targetDir);
    expect(remainingFiles).toEqual(['latest.json']);
  });

  test('beforeCommit must be synchronous (rejects Promise-returning callback)', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    const asyncBeforeCommit = async () => 'async';

    await expect(
      publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest,
        beforeCommit: asyncBeforeCommit
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('beforeCommit returning truthy non-Promise is accepted', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    const published = await publishPreparedArtifactAsync({
      fs,
      path,
      notesDir,
      segments: ['enc-1', '.keeper-reports'],
      spoolDir,
      manifest,
      beforeCommit: () => ({ syncCheck: 'ok' })
    });
    expect(published.status).toBe('saved');
  });

  test('detects concurrent destination change before renameSync and aborts', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);
    const targetDir = path.join(notesDir, 'enc-1', '.keeper-reports');
    fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const originalFile = path.join(targetDir, 'latest.json');
    const originalContent = Buffer.from('ORIGINAL_BYTES');
    fs.writeFileSync(originalFile, originalContent, { mode: 0o600 });
    fs.chmodSync(originalFile, 0o600);

    let destinationChecks = 0;
    const fakeFs = {
      ...fs,
      lstatSync(target) {
        const stat = fs.lstatSync(target);
        if (typeof target === 'string' && target.endsWith('/latest.json')) {
          destinationChecks += 1;
          if (destinationChecks === 2) {
            return Object.create(stat, { ino: { value: stat.ino + 1000 } });
          }
        }
        return stat;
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
    ).rejects.toMatchObject({ code: 'REPORT_DESTINATION_CHANGED' });
  });

  test('failure during post-rename directory fsync results in REPORT_SAVE_UNCERTAIN', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    let renameDone = false;
    const fakeFs = {
      ...fs,
      renameSync(src, dst) {
        renameDone = true;
        return fs.renameSync(src, dst);
      },
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          if (flags & fs.constants.O_DIRECTORY) {
            const origSync = h.sync.bind(h);
            h.sync = async () => {
              if (renameDone) {
                throw Object.assign(new Error('Fsync failed'), { code: 'EIO' });
              }
              return origSync();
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
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_UNCERTAIN' });

    const target = path.join(notesDir, 'enc-1', '.keeper-reports', 'latest.json');
    expect(fs.existsSync(target)).toBe(true);
  });

  test('rethrows REPORT_SAVE_UNCERTAIN directly if caught after replacement visible', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    let renameDone = false;
    const fakeFs = {
      ...fs,
      renameSync(src, dst) {
        renameDone = true;
        return fs.renameSync(src, dst);
      },
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          if (flags & fs.constants.O_DIRECTORY) {
            const origSync = h.sync.bind(h);
            h.sync = async () => {
              if (renameDone) {
                throw Object.assign(new Error('Uncertain'), { code: 'REPORT_SAVE_UNCERTAIN' });
              }
              return origSync();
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
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_UNCERTAIN' });
  });

  test('observable yield occurs between multiple 64KiB chunks', async () => {
    const largePayload = 'A'.repeat(200 * 1024);
    const largeArtifact = createValidArtifact(largePayload);
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir, { artifactContent: largeArtifact });

    let microtasksRan = 0;
    const interval = setInterval(() => {
      microtasksRan++;
    }, 1);

    try {
      const published = await publishPreparedArtifactAsync({
        fs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest
      });
      expect(published.status).toBe('saved');
      expect(microtasksRan).toBeGreaterThanOrEqual(1);
    } finally {
      clearInterval(interval);
    }
  });

  test('no owned cleanup off foreign inode', async () => {
    const { notesDir, spoolDir, manifest } = setupSpool(tempDir);

    const fakeFs = {
      ...fs,
      lstatSync(p) {
        const res = fs.lstatSync(p);
        return { ...res, ino: res.ino + 1 };
      },
      unlinkSync: jest.fn()
    };

    await expect(
      publishPreparedArtifactAsync({
        fs: fakeFs,
        path,
        notesDir,
        segments: ['enc-1', '.keeper-reports'],
        spoolDir,
        manifest,
        beforeCommit: () => {
          throw new Error('Abort before rename');
        }
      })
    ).rejects.toThrow('Abort before rename');

    expect(fakeFs.unlinkSync).not.toHaveBeenCalled();
  });
});
