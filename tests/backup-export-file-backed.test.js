'use strict';

// File-backed V2 is the sole current archive engine; the buffered API adapts its output.
// Historical V1 characterization remains isolated in the legacy fixture builder.
// These checks retain immutable staging, atomic writes, and adversarial path assertions.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  BACKUP_MANIFEST_ENTRY,
  BACKUP_EXPORT_SOURCE_UNSAFE_CODE,
  walkFiles,
  createBackupArchive,
  createBackupArchiveToFile
} = require('../lib/backup-export');
const { readZipEntryBuffer, listZipEntries } = require('../lib/archive-helper');

const tempRoots = [];

function tempDir() {
  const root = path.join(os.tmpdir(), 'backup-export-file-backed-');
  const dir = fs.mkdtempSync(root);
  tempRoots.push(dir);
  return dir;
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

afterEach(() => {
  while (tempRoots.length) {
    fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
  }
});

describe('createBackupArchiveToFile (Blue Whale BW-01 file-backed export)', () => {
  const registry = {
    default_terrarium: 'primary',
    terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true }]
  };

  function archivePaths(root) {
    return { tmpPath: path.join(root, 'out.zip.tmp'), destPath: path.join(root, 'out.zip'), scratchDir: path.join(root, 'out.d') };
  }

  test('produces the same manifest and survivor set as the buffer-based createBackupArchive', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    writeFile(path.join(root, 'primary', 'observations', '2026-07-07-observations.jsonl'), [
      JSON.stringify({ image: '/frames/confirmed.jpg', resident_sighted: true, resident_confirmed: true }),
      JSON.stringify({ image: '/frames/pending.jpg', resident_sighted: true })
    ].join('\n') + '\n');

    const fileSource = tempDir();
    fs.cpSync(root, fileSource, { recursive: true });
    const buffered = await createBackupArchive({ notesDir: root, registry, generatedAt: '2026-01-01T00:00:00.000Z' });
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const fileBacked = await createBackupArchiveToFile({ notesDir: fileSource, registry, generatedAt: '2026-01-01T00:00:00.000Z', tmpPath, destPath, scratchDir });

    expect(fileBacked.manifest).toEqual(buffered.manifest);
    expect(fs.existsSync(destPath)).toBe(true);
    expect(fs.existsSync(tmpPath)).toBe(false);
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fileBacked.size).toBe(fs.statSync(destPath).size);

    const bufferedEntries = (await listZipEntries(buffered.buffer)).map(entry => entry.name).sort();
    const fileEntries = (await listZipEntries(destPath)).map(entry => entry.name).sort();
    expect(fileEntries).toEqual(bufferedEntries);

    const bufferedLog = (await readZipEntryBuffer(buffered.buffer, 'notes/primary/observations/2026-07-07-observations.jsonl')).toString('utf8');
    const fileLog = (await readZipEntryBuffer(destPath, 'notes/primary/observations/2026-07-07-observations.jsonl')).toString('utf8');
    expect(fileLog).toBe(bufferedLog);
    expect(fileLog).not.toContain('pending.jpg');
  });

  test('drops an observation log entirely when every row is filtered out, matching the buffer path', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'observations', '2026-07-08-observations.jsonl'), JSON.stringify({ image: '/frames/pending-only.jpg', resident_sighted: true }) + '\n');

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const fileBacked = await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });

    expect(fileBacked.manifest.files.map(file => file.path)).not.toContain('notes/primary/observations/2026-07-08-observations.jsonl');
    await expect(readZipEntryBuffer(destPath, 'notes/primary/observations/2026-07-08-observations.jsonl')).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' });
  });

  test('file-backed staging uses the locked authoritative baseline snapshot', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":2}');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'stale derived text\n');
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), 'pending\n');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    const result = await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
    const names = (await listZipEntries(destPath)).map(entry => entry.name);
    expect(names).toContain('notes/primary/enclosure_baseline.json');
    expect(names).not.toContain('notes/primary/enclosure_baseline.txt');
    expect(names).not.toContain('notes/primary/enclosure_baseline.txt.regeneration-required');
    expect((await readZipEntryBuffer(destPath, 'notes/primary/enclosure_baseline.json')).toString()).toBe('{"generation":2}');
    expect(result.manifest.files.find(file => file.path.endsWith('enclosure_baseline.json')).size).toBe(16);
  });

  test('file-backed snapshot stages a baseline sibling that appears after the initial scan', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.json'), '{"generation":2}');
    const markdown = path.join(root, 'primary', 'enclosure_baseline.txt');
    const originalExists = fs.existsSync; let created = false;
    const existsSpy = jest.spyOn(fs, 'existsSync').mockImplementation(file => {
      if (!created && file === markdown) { created = true; writeFile(markdown, 'late markdown'); }
      return originalExists(file);
    });
    const outDir = tempDir(); const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    try {
      await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
      expect((await readZipEntryBuffer(destPath, 'notes/primary/enclosure_baseline.txt')).toString()).toBe('late markdown');
    } finally { existsSpy.mockRestore(); }
  });

  test('cleans owned scratch when locked baseline staging fails', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const baseline = path.join(root, 'primary', 'enclosure_baseline.json'); writeFile(baseline, '{}');
    const outDir = tempDir(); const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const realOpen = fs.openSync; const openSpy = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      if (file === baseline) throw Object.assign(new Error('baseline unreadable'), { code: 'EACCES' });
      return realOpen(file, ...args);
    });
    try { await expect(createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir })).rejects.toMatchObject({ code: 'EACCES' }); }
    finally { openSpy.mockRestore(); }
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('combines locked baseline staging and owned scratch cleanup failures', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const baseline = path.join(root, 'primary', 'enclosure_baseline.json'); writeFile(baseline, '{}');
    const outDir = tempDir(); const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const realOpen = fs.openSync; const realRm = fs.rmSync;
    const openSpy = jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
      if (file === baseline) throw Object.assign(new Error('baseline unreadable'), { code: 'EACCES' });
      return realOpen(file, ...args);
    });
    const rmSpy = jest.spyOn(fs, 'rmSync').mockImplementation((target, ...args) => {
      if (target === scratchDir) throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
      return realRm(target, ...args);
    });
    try {
      await expect(createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir })).rejects.toMatchObject({
        errors: [expect.objectContaining({ code: 'EACCES' }), expect.objectContaining({ code: 'EACCES' })],
        backupExportOwnedScratchDir: scratchDir
      });
    } finally { openSpy.mockRestore(); rmSpy.mockRestore(); realRm(scratchDir, { recursive: true, force: true }); }
  });

  test('file-backed export preserves a legacy Markdown-only baseline', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt'), 'legacy markdown');
    const outDir = tempDir(); const paths = archivePaths(outDir);
    await createBackupArchiveToFile({ notesDir: root, registry, ...paths });
    expect((await readZipEntryBuffer(paths.destPath, 'notes/primary/enclosure_baseline.txt')).toString()).toBe('legacy markdown');
  });

  test('file-backed export ignores a marker-only baseline generation', async () => {
    const root = tempDir(); writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'enclosure_baseline.txt.regeneration-required'), 'pending');
    const outDir = tempDir(); const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
    expect((await listZipEntries(destPath)).map(entry => entry.name).some(name => name.includes('enclosure_baseline'))).toBe(false);
  });

  test('rejects missing registry bytes rather than producing an empty V1 archive', async () => {
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    await expect(createBackupArchiveToFile({ notesDir: path.join(tempDir(), 'missing'), registry, tmpPath, destPath, scratchDir })).rejects.toMatchObject({ code: 'BACKUP_V2_MANIFEST_INVALID' });
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('reports the same progress-event shape as createBackupArchive, without leaking the raw notesDir path', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const progress = [];
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await createBackupArchiveToFile({
      notesDir: root,
      registry,
      generatedAt: '2026-01-01T00:00:00.000Z',
      tmpPath,
      destPath,
      scratchDir,
      onProgress: event => progress.push({ ...event })
    });

    expect(progress.map(event => event.phase)).toEqual(expect.arrayContaining(['scanning', 'hashing', 'archiving']));
    expect(progress.every(event => !JSON.stringify(event).includes(root))).toBe(true);
  });

  test('normalizes every zip entry (manifest and staged files) to the job generatedAt timestamp', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const generatedAt = '2020-05-17T08:09:10.000Z';

    await createBackupArchiveToFile({ notesDir: root, registry, generatedAt, tmpPath, destPath, scratchDir });

    const entries = await listZipEntries(destPath);
    expect(entries.length).toBeGreaterThan(1);
    // The classic zip DOS date/time format has no timezone: compress-commons encodes the `date`
    // option's *UTC* calendar fields, but yauzl decodes them back through the local Date
    // constructor -- so a correct round-trip on this machine is UTC-fields-read-as-local, not an
    // exact instant match. DOS time also only has 2-second resolution. Assert every entry lands
    // on that same expected (quirk-adjusted) instant, proving they all share one normalized date
    // rather than each file's own (varying, real) mtime.
    const generated = new Date(generatedAt);
    const expectedLocalReadMs = new Date(
      generated.getUTCFullYear(),
      generated.getUTCMonth(),
      generated.getUTCDate(),
      generated.getUTCHours(),
      generated.getUTCMinutes(),
      generated.getUTCSeconds()
    ).getTime();
    for (const entry of entries) {
      expect(Math.abs(entry.lastModified.getTime() - expectedLocalReadMs)).toBeLessThanOrEqual(2000);
    }
  });

  test('defaults the whole options object when called with no arguments', async () => {
    // notesDir/tmpPath/destPath all end up undefined; only the argument-destructuring default
    // itself (not a realistic call the router ever makes) is under test here.
    await expect(createBackupArchiveToFile()).rejects.toThrow();
  });

  test('closes the hash/archive TOCTOU window: mutating or deleting a source file after it has been staged never changes the archived bytes', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const configPath = path.join(root, 'primary', 'config.json');
    const originalContent = '{"ok":true,"note":"original"}';
    writeFile(configPath, originalContent);
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    let mutated = false;

    await createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      // Fires once per file, right after that file has already been staged into its own
      // immutable scratch copy (hashed and committed to disk). Mutating the *source* at this
      // point must never be visible in the eventual archive/manifest, since every later step
      // (the manifest and the zip entry) is built from the scratch copy, not from re-reading
      // this path.
      onProgress: event => {
        if (!mutated && event.phase === 'hashing' && event.filesProcessed === 2 && event.currentItem === 'notes/primary/config.json') {
          mutated = true;
          fs.writeFileSync(configPath, '{"ok":false,"note":"mutated-after-staging"}');
        }
      }
    });

    expect(mutated).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('{"ok":false,"note":"mutated-after-staging"}');
    const archived = (await readZipEntryBuffer(destPath, 'notes/primary/config.json')).toString('utf8');
    expect(archived).toBe(originalContent);
    const manifestBuffer = await readZipEntryBuffer(destPath, BACKUP_MANIFEST_ENTRY);
    const manifest = JSON.parse(manifestBuffer.toString('utf8'));
    const fileEntry = manifest.files.find(file => file.path === 'notes/primary/config.json');
    expect(fileEntry.sha256).toBe(crypto.createHash('sha256').update(originalContent).digest('hex'));
    expect(fileEntry.size).toBe(Buffer.byteLength(originalContent));
  });

  test('never reads a large multi-chunk observation log as a single whole-file buffer while staging it', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const rows = [];
    for (let i = 0; i < 4000; i += 1) {
      rows.push(JSON.stringify({ image: `/frames/confirmed-${i}.jpg`, resident_sighted: true, resident_confirmed: true, note: 'x'.repeat(100) }));
    }
    const obsPath = path.join(root, 'primary', 'observations', '2026-07-12-observations.jsonl');
    writeFile(obsPath, `${rows.join('\n')}\n`);
    expect(fs.statSync(obsPath).size).toBeGreaterThan(256 * 1024);

    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');
    try {
      await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
      // walkFiles/registry loading in this test never call fs.readFileSync itself (the registry
      // is passed in directly as an object); the only file large enough to matter is the
      // observation log, which must be staged via a bounded stream, never a whole-file read.
      // The shared terrarium snapshot fence reads small lock-owner metadata even
      // when baseline/care files are absent. It must still never buffer source data.
      expect(readFileSyncSpy.mock.calls.every(([file]) => typeof file === 'string' &&
        (/^\/proc\/\d+\/stat$/.test(file) || file.endsWith('/owner.json')))).toBe(true);
    } finally {
      readFileSyncSpy.mockRestore();
    }
    const archivedSize = (await readZipEntryBuffer(destPath, 'notes/primary/observations/2026-07-12-observations.jsonl')).length;
    expect(archivedSize).toBeGreaterThan(256 * 1024);
  });

  test('propagates a staging failure and leaves no scratch directory behind when cleanup succeeds', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const unreadablePath = path.join(root, 'primary', 'config.json');
    writeFile(unreadablePath, '{"ok":true}');
    fs.chmodSync(unreadablePath, 0o000);
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    try {
      await expect(createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      fs.chmodSync(unreadablePath, 0o600);
    }
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('rejects staging an unreadable observation log before any stream is even created (O_NOFOLLOW open-time failure)', async () => {
    // With openRegularFileReadStream() opening the source synchronously up front, a permission
    // failure on an observation log now surfaces as a synchronous EACCES from fs.openSync()
    // itself, before sourceReadableForFile() ever constructs a readable or the line-filter
    // transform -- distinct from the plain-file branch already covered by the previous test, and
    // from the asynchronous mid-stream forwarding case covered by the next test below.
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const unreadableLogPath = path.join(root, 'primary', 'observations', '2026-07-13-observations.jsonl');
    writeFile(unreadableLogPath, JSON.stringify({ image: '/frames/x.jpg', resident_sighted: true, resident_confirmed: true }) + '\n');
    fs.chmodSync(unreadableLogPath, 0o000);
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    try {
      await expect(createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      fs.chmodSync(unreadableLogPath, 0o600);
    }
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('propagates an asynchronous mid-stream observation log read error through the candidate-row filter transform during staging', async () => {
    // Exercises sourceReadableForFile()'s linked raw-read/line-filter lifecycle for the
    // observation-JSONL branch specifically -- a failure that arrives *after* the source was
    // already opened successfully (e.g. a real mid-read I/O error), distinct from the open-time
    // failure covered by the previous test.
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const logPath = path.join(root, 'primary', 'observations', '2026-07-14-observations.jsonl');
    writeFile(logPath, JSON.stringify({ image: '/frames/x.jpg', resident_sighted: true, resident_confirmed: true }) + '\n');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const { PassThrough } = require('stream');
    const fakeReadStream = new PassThrough();
    const createReadStreamSpy = jest.spyOn(fs, 'createReadStream').mockImplementation(() => {
      process.nextTick(() => {
        const err = new Error('mid-read I/O error');
        err.code = 'EIO';
        fakeReadStream.emit('error', err);
      });
      return fakeReadStream;
    });

    try {
      await expect(createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir })).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      createReadStreamSpy.mockRestore();
    }
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('closes the raw observation-log reader when staging output fails', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const logPath = path.join(root, 'primary', 'observations', '2026-07-15-observations.jsonl');
    const confirmedLine = `${JSON.stringify({
      image: '/frames/confirmed.jpg',
      resident_sighted: true,
      resident_confirmed: true,
      padding: 'x'.repeat(16 * 1024)
    })}\n`;
    const content = confirmedLine.repeat(128);
    writeFile(logPath, content);
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const openedFilePaths = new Map();
    const realOpenSync = fs.openSync;
    const realCreateReadStream = fs.createReadStream;
    const realCreateWriteStream = fs.createWriteStream;
    let observationReadStream;
    let stagingFailureInjected = false;
    const openSyncSpy = jest.spyOn(fs, 'openSync').mockImplementation((filePath, ...args) => {
      const fd = realOpenSync(filePath, ...args);
      openedFilePaths.set(fd, filePath);
      return fd;
    });
    const createReadStreamSpy = jest.spyOn(fs, 'createReadStream').mockImplementation((...args) => {
      const readStream = realCreateReadStream(...args);
      if (openedFilePaths.get(args[1]?.fd) === logPath) observationReadStream = readStream;
      return readStream;
    });
    const createWriteStreamSpy = jest.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      if (observationReadStream && !stagingFailureInjected) {
        stagingFailureInjected = true;
        const { Writable } = require('stream');
        return new Writable({
          write(_chunk, _encoding, callback) {
            callback(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
          }
        });
      }
      return realCreateWriteStream(...args);
    });

    try {
      await expect(
        createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir })
      ).rejects.toMatchObject({ code: 'BACKUP_EXPORT_DISK_FULL' });
      if (!observationReadStream.closed) {
        await new Promise(resolve => observationReadStream.once('close', resolve));
      }
      expect(stagingFailureInjected).toBe(true);
      expect(observationReadStream.destroyed).toBe(true);
      expect(observationReadStream.closed).toBe(true);
      expect(observationReadStream.bytesRead).toBeLessThan(Buffer.byteLength(content));
    } finally {
      openSyncSpy.mockRestore();
      createReadStreamSpy.mockRestore();
      createWriteStreamSpy.mockRestore();
    }
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('combines a staging failure with a scratch-cleanup failure into an AggregateError, without masking either', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'first.json'), '{"first":true}');
    const unreadablePath = path.join(root, 'primary', 'second.json');
    writeFile(unreadablePath, '{"second":true}');
    fs.chmodSync(unreadablePath, 0o000);
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    try {
      await expect(createBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath,
        destPath,
        scratchDir,
        // Once the first (readable) file has staged successfully, lock the scratch dir's parent
        // so the eventual cleanup rmdir (after the second file's read failure aborts staging)
        // cannot remove the now-empty scratch directory -- a real EACCES, distinct from the
        // staging failure itself, that must be surfaced alongside it rather than swallowed.
        onProgress: event => {
          if (event.phase === 'hashing' && event.filesProcessed === 1 && event.currentItem === 'notes/primary/first.json') {
            fs.chmodSync(outDir, 0o500);
          }
        }
      })).rejects.toMatchObject({
        errors: [expect.objectContaining({ code: 'EACCES' }), expect.objectContaining({ code: 'EACCES' })],
        // Since scratchDir was genuinely created (the first file staged into it successfully)
        // and this call's own attempt to remove it again just failed, the combined error must be
        // annotated so a caller (routes/backup.js) can safely retry removing it later.
        backupExportOwnedScratchDir: scratchDir
      });
    } finally {
      fs.chmodSync(outDir, 0o700);
      fs.chmodSync(unreadablePath, 0o600);
    }
  });

  test('propagates a write failure and still removes the scratch directory when cleanup succeeds', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const outDir = tempDir();
    const scratchDir = path.join(outDir, 'out.d');
    // tmpPath's parent directory does not exist, so the atomic writer's own
    // fs.createWriteStream(tmpPath) open fails -- a write failure distinct from any staging
    // failure -- while the scratch directory cleanup (which does not depend on tmpPath) succeeds.
    const tmpPath = path.join(outDir, 'missing-parent', 'out.zip.tmp');
    const destPath = path.join(outDir, 'missing-parent', 'out.zip');

    let caught;
    try {
      await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: 'ENOENT' });
    expect(caught.backupExportOwnedScratchDir).toBeUndefined();
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('combines a scratch-cleanup failure occurring after a successful write, still failing the job', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    try {
      await expect(createBackupArchiveToFile({
        notesDir: root,
        registry,
        tmpPath,
        destPath,
        scratchDir,
        // Lock the scratch directory's parent just before the archive write begins, so the
        // write itself (which never touches scratchDir directly) succeeds, but the post-write
        // scratch cleanup fails -- this is a deliberate fail-closed design: a cleanup failure
        // after an otherwise-successful write still fails the whole job, so no job is ever left
        // in an ambiguous "succeeded but leaked a scratch dir" state.
        onProgress: event => {
          if (event.phase === 'archiving') fs.chmodSync(outDir, 0o500);
        }
      })).rejects.toMatchObject({
        code: 'EACCES',
        // The write itself succeeded; only this call's own scratch removal afterward failed --
        // still the same "genuinely owned, cleanup itself failed" condition that must be
        // annotated so a caller can retry removing it.
        backupExportOwnedScratchDir: scratchDir
      });
    } finally {
      fs.chmodSync(outDir, 0o700);
    }
  });

  test('rejects an invalid generatedAt before creating any private scratch directory', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(createBackupArchiveToFile({
      notesDir: root,
      registry,
      generatedAt: 'not-a-real-date',
      tmpPath,
      destPath,
      scratchDir
    })).rejects.toThrow(/not a valid date/);
    // The invalid date must fail before ensureExportScratchDir() ever runs.
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('never annotates ownership of a scratch directory it never actually created (pre-existing/attacker-occupied path)', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    // Occupy scratchDir before the call, simulating either a genuine leftover or an
    // attacker-planted directory at a predictable path -- ensureExportScratchDir()'s own
    // exclusive-create must refuse to touch it.
    fs.mkdirSync(scratchDir, { recursive: true });
    const foreignFile = path.join(scratchDir, 'not-mine.txt');
    fs.writeFileSync(foreignFile, 'unrelated private data');

    let caught;
    try {
      await createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir });
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ code: 'EEXIST' });
    expect(caught.backupExportOwnedScratchDir).toBeUndefined();
    // This job never owned scratchDir, so it must be left completely untouched.
    expect(fs.existsSync(foreignFile)).toBe(true);
    expect(fs.readFileSync(foreignFile, 'utf8')).toBe('unrelated private data');
  });

  test('rejects staging a source file that was swapped for a symlink after the directory walk', async () => {
    // Simulates the TOCTOU window openRegularFileReadStream() closes: walkFiles() already
    // lstat-skipped symlinks, but a source path could still be replaced with one afterward,
    // between the walk and the later staging read.
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const targetPath = path.join(root, 'primary', 'config.json');
    writeFile(targetPath, '{"ok":true}');
    const elsewhere = tempDir();
    const linkTarget = path.join(elsewhere, 'secret.json');
    writeFile(linkTarget, '{"secret":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      onProgress: event => {
        if (event.phase === 'hashing' && event.filesProcessed === 1 && event.currentItem === 'notes/primary/config.json') {
          fs.unlinkSync(targetPath);
          fs.symlinkSync(linkTarget, targetPath);
        }
      }
    })).rejects.toMatchObject({ code: 'ELOOP' });
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('rejects staging a source path that was swapped for a directory after the directory walk', async () => {
    // O_NOFOLLOW alone does not reject a directory swapped into a source file's path on Linux --
    // opening it succeeds -- so this proves the fstat()-on-the-open-fd regular-file check (not
    // the open call itself) is what catches this case.
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const targetPath = path.join(root, 'primary', 'config.json');
    writeFile(targetPath, '{"ok":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      onProgress: event => {
        if (event.phase === 'hashing' && event.filesProcessed === 1 && event.currentItem === 'notes/primary/config.json') {
          fs.unlinkSync(targetPath);
          fs.mkdirSync(targetPath);
        }
      }
    })).rejects.toThrow(/no longer a regular file/);
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('rejects an intermediate source directory swapped for an outside symlink after the directory walk', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    const primaryDir = path.join(root, 'primary');
    writeFile(path.join(primaryDir, 'config.json'), '{"inside":true}');
    const outsideDir = tempDir();
    writeFile(path.join(outsideDir, 'config.json'), '{"secret":"outside NOTES_DIR"}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);

    await expect(createBackupArchiveToFile({
      notesDir: root,
      registry,
      tmpPath,
      destPath,
      scratchDir,
      onProgress: event => {
        if (event.phase === 'hashing' && event.filesProcessed === 1 && event.currentItem === 'notes/primary/config.json') {
          fs.renameSync(primaryDir, `${primaryDir}-original`);
          fs.symlinkSync(outsideDir, primaryDir);
        }
      }
    })).rejects.toMatchObject({ code: BACKUP_EXPORT_SOURCE_UNSAFE_CODE });
    expect(fs.existsSync(scratchDir)).toBe(false);
    expect(fs.existsSync(destPath)).toBe(false);
  });

  test('closes the descriptor and rethrows (without misclassifying it as "not a regular file") when fstat itself fails after a successful open', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const fstatSpy = jest.spyOn(fs, 'fstatSync');

    try {
      await expect(createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir,
        onProgress: event => {
          // V2 captures the registry first. Inject at the actual source open, not
          // its separately classified registry-snapshot boundary.
          if (event.phase === 'hashing' && event.filesProcessed === 1 && event.currentItem === 'notes/primary/config.json') {
            fstatSpy.mockImplementationOnce(() => { throw Object.assign(new Error('simulated fstat failure'), { code: 'EIO' }); });
          }
        }
      }))
        .rejects.toMatchObject({ code: 'EIO' });
    } finally {
      fstatSpy.mockRestore();
    }
    expect(fs.existsSync(scratchDir)).toBe(false);
  });

  test('closes the verified file descriptor when createReadStream() itself throws synchronously (fd-leak guard)', async () => {
    const root = tempDir();
    writeFile(path.join(root, 'terrariums.json'), JSON.stringify(registry));
    writeFile(path.join(root, 'primary', 'config.json'), '{"ok":true}');
    const outDir = tempDir();
    const { tmpPath, destPath, scratchDir } = archivePaths(outDir);
    const nofollowFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
    const openSyncSpy = jest.spyOn(fs, 'openSync');
    const closeSyncSpy = jest.spyOn(fs, 'closeSync');
    const createReadStreamSpy = jest.spyOn(fs, 'createReadStream').mockImplementation(() => {
      throw new Error('createReadStream blew up synchronously');
    });

    try {
      await expect(createBackupArchiveToFile({ notesDir: root, registry, tmpPath, destPath, scratchDir }))
        .rejects.toThrow('createReadStream blew up synchronously');
    } finally {
      createReadStreamSpy.mockRestore();
    }

    // openRegularFileReadStream() opened this one source file with O_NOFOLLOW, fstat-verified
    // it, and only then handed the descriptor to createReadStream() -- which just threw. That
    // verified descriptor must still be closed rather than leaked, even though the failure came
    // from createReadStream() itself instead of from opening or fstat-ing it.
    const nofollowOpenIndex = openSyncSpy.mock.calls.findIndex(call => call[1] === nofollowFlags);
    expect(nofollowOpenIndex).toBeGreaterThanOrEqual(0);
    const openedFd = openSyncSpy.mock.results[nofollowOpenIndex].value;
    expect(closeSyncSpy).toHaveBeenCalledWith(openedFd);
    expect(fs.existsSync(scratchDir)).toBe(false);
  });
});
