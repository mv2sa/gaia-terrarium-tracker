'use strict';

const archiver = require('archiver');
const yauzl = require('yauzl');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_ZIP_BYTES = 64 * 1024;
const BUFFER_PAYLOAD = Buffer.from('public synthetic buffer payload\n', 'utf8');
const STRING_PAYLOAD = 'public synthetic string payload\n';

function readZipEntries(zipPath) {
  return new Promise((resolve, reject) => {
    let zipFile;
    let activeReadStream;
    let settled = false;
    const entries = [];
    const fail = error => {
      if (settled) return;
      settled = true;
      if (activeReadStream && !activeReadStream.destroyed) activeReadStream.destroy();
      if (zipFile?.isOpen) {
        zipFile.once('close', () => reject(error));
        zipFile.close();
      } else reject(error);
    };

    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (error, opened) => {
      if (error) { fail(error); return; }
      zipFile = opened;
      zipFile.on('error', fail);
      zipFile.on('end', () => {
        if (settled) return;
        settled = true;
        if (zipFile.isOpen) {
          zipFile.once('close', () => resolve(entries));
          zipFile.close();
        } else resolve(entries);
      });
      zipFile.on('entry', entry => {
        zipFile.openReadStream(entry, (streamError, stream) => {
          if (streamError) { fail(streamError); return; }
          activeReadStream = stream;
          const chunks = [];
          stream.on('error', fail);
          stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
          stream.once('end', () => {
            activeReadStream = null;
            entries.push({ name: entry.fileName, payload: Buffer.concat(chunks) });
            if (!settled) zipFile.readEntry();
          });
        });
      });
      zipFile.readEntry();
    });
  });
}

test('real archiver file output closes authoritatively and yauzl roundtrips Buffer/string entries', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ci-archive-runtime-'));
  fs.chmodSync(directory, 0o700);
  const zipPath = path.join(directory, 'fixture.zip');
  const brokenZipPath = path.join(directory, 'truncated.zip');
  const archive = archiver('zip', { zlib: { level: 0 } });
  const output = fs.createWriteStream(zipPath, { flags: 'wx', mode: 0o600 });
  let outputBytes = 0;
  let closed = false;
  const outputClosed = new Promise((resolve, reject) => {
    archive.once('error', reject);
    output.once('error', reject);
    output.once('close', () => { closed = true; resolve(); });
  });
  archive.on('data', chunk => {
    outputBytes += chunk.length;
    if (outputBytes > MAX_ZIP_BYTES) archive.destroy(new Error('Archive fixture exceeded its output bound.'));
  });

  try {
    archive.pipe(output);
    archive.append(BUFFER_PAYLOAD, { name: 'buffer-entry.bin', date: new Date('2024-01-02T03:04:06.000Z') });
    archive.append(STRING_PAYLOAD, { name: 'string-entry.txt', date: new Date('2024-01-02T03:04:06.000Z') });
    await Promise.all([Promise.resolve(archive.finalize()), outputClosed]);
    expect(closed).toBe(true);
    expect(output.closed).toBe(true);

    const zipBytes = fs.readFileSync(zipPath);
    expect(zipBytes.length).toBeGreaterThan(0);
    expect(zipBytes.length).toBe(outputBytes);
    expect(zipBytes.length).toBeLessThanOrEqual(MAX_ZIP_BYTES);

    const entries = await readZipEntries(zipPath);
    expect(entries.map(entry => entry.name).sort()).toEqual(['buffer-entry.bin', 'string-entry.txt']);
    const byName = new Map(entries.map(entry => [entry.name, entry.payload]));
    expect(byName.get('buffer-entry.bin')).toEqual(BUFFER_PAYLOAD);
    expect(byName.get('string-entry.txt')).toEqual(Buffer.from(STRING_PAYLOAD, 'utf8'));

    fs.writeFileSync(brokenZipPath, zipBytes.subarray(0, Math.min(16, zipBytes.length)), { flag: 'wx', mode: 0o600 });
    await expect(readZipEntries(brokenZipPath)).rejects.toBeDefined();
  } finally {
    if (!archive.destroyed) archive.destroy();
    if (!output.closed) {
      const outputClosedAfterDestroy = new Promise(resolve => output.once('close', resolve));
      output.destroy();
      await outputClosedAfterDestroy;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
  expect(fs.existsSync(directory)).toBe(false);
}, 15000);
