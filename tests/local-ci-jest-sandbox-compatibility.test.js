'use strict';

const archiver = require('archiver');
const yauzl = require('yauzl');
const { Writable } = require('node:stream');
const { finished } = require('node:stream/promises');

const MAX_ZIP_BYTES = 32 * 1024;

async function readZipEntries(zipBytes) {
  const zipFile = await new Promise((resolve, reject) => {
    yauzl.fromBuffer(zipBytes, { lazyEntries: true }, (error, opened) => {
      if (error) reject(error);
      else resolve(opened);
    });
  });
  let activeReadStream;

  try {
    const entries = [];
    for await (const entry of zipFile.eachEntry()) {
      if (entries.length >= 1) throw new Error('Expected the ZIP fixture to contain exactly one entry.');

      const readStream = await new Promise((resolve, reject) => {
        zipFile.openReadStream(entry, (error, opened) => {
          if (error) reject(error);
          else resolve(opened);
        });
      });
      activeReadStream = readStream;
      const chunks = [];
      const readCompletion = finished(readStream);
      readStream.on('data', chunk => chunks.push(Buffer.from(chunk)));

      try {
        await readCompletion;
        entries.push({ name: entry.fileName, contents: Buffer.concat(chunks) });
      } finally {
        if (!readStream.destroyed) readStream.destroy();
        activeReadStream = null;
      }
    }
    return entries;
  } finally {
    if (activeReadStream && !activeReadStream.destroyed) activeReadStream.destroy();
    if (zipFile.isOpen) zipFile.close();
  }
}

test('real archiver and yauzl ZIP roundtrip works in the Jest CJS sandbox', async () => {
  const entryName = 'sandbox-fixture.txt';
  const payload = Buffer.from('small fixed archive fixture\n', 'utf8');
  const outputChunks = [];
  let zipLength = 0;
  const archive = archiver('zip', { zlib: { level: 0 } });
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (zipLength + chunk.length > MAX_ZIP_BYTES) {
        callback(new Error('ZIP fixture exceeded its in-memory output bound.'));
        return;
      }
      zipLength += chunk.length;
      outputChunks.push(Buffer.from(chunk));
      callback();
    }
  });

  // Attach native completion/error listeners before archive input or finalize().
  const streamCompletion = Promise.all([finished(archive), finished(output)]);

  try {
    const archiveWork = (async () => {
      archive.pipe(output);
      archive.append(payload, { name: entryName, date: new Date('2024-01-02T03:04:06.000Z') });
      await archive.finalize();
    })();
    await Promise.all([streamCompletion, archiveWork]);

    const zipBytes = Buffer.concat(outputChunks);
    expect(zipBytes.length).toBeGreaterThan(0);

    const entries = await readZipEntries(zipBytes);
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe(entryName);
    expect(entries[0].contents).toEqual(payload);
  } finally {
    if (!archive.destroyed) archive.destroy();
    if (!output.destroyed) output.destroy();
  }
});
