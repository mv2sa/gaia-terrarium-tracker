'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { crc32 } = zlib;

const { createTimelapseStabilizationRunner } = require('../lib/timelapse-stabilization-runner');
const {
  hashAndVerifyOutput,
  createEncodingPhotosVerifier
} = require('../lib/timelapse-stabilization-files');
const {
  computeRetainedArea
} = require('../lib/timelapse-stabilization-protocol');

const {
  createMockChild,
  createTestStagedLease,
  createMinimalPng,
  sha256Hex
} = require('./helpers/timelapse-stabilization-test-helpers');

const tick = () => new Promise(resolve => setImmediate(resolve));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function ihdrData(width, height, { depth = 8, color = 2, compression = 0, filter = 0, interlace = 0 } = {}) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = depth;
  data[9] = color;
  data[10] = compression;
  data[11] = filter;
  data[12] = interlace;
  return data;
}

function idatData(width, height) {
  return zlib.deflateSync(Buffer.alloc((1 + width * 3) * height));
}

function assemble(...chunks) {
  return Buffer.concat([PNG_SIGNATURE, ...chunks]);
}

function setChunkCrc(buffer, offsetOfType) {
  // offsetOfType points at the 4-byte type; CRC covers type + data.
  const length = buffer.readUInt32BE(offsetOfType - 4);
  const crc = crc32(buffer.subarray(offsetOfType, offsetOfType + 4 + length)) >>> 0;
  buffer.writeUInt32BE(crc, offsetOfType + 4 + length);
}

describe('PNG streaming structure validation', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'png-integrity-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  async function runValidator(buffer, png = { expectedWidth: 64, expectedHeight: 64 }, readCap = null) {
    const file = path.join(tmpRoot, 'frame.png');
    fs.writeFileSync(file, buffer, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    const statBefore = fs.fstatSync(fd);
    let spy = null;
    if (readCap !== null) {
      const realRead = fs.readSync;
      spy = jest.spyOn(fs, 'readSync').mockImplementation((d, b, off, len, pos) => {
        if (d === fd) return realRead(d, b, off, Math.min(len, readCap), pos);
        return realRead(d, b, off, len, pos);
      });
    }
    try {
      return await hashAndVerifyOutput({ outFd: fd, expectedHash: sha256Hex(buffer), statBefore, fs, png });
    } finally {
      if (spy) spy.mockRestore();
      fs.closeSync(fd);
    }
  }

  test('accepts a well-formed RGB PNG', async () => {
    await expect(runValidator(createMinimalPng(64, 64)))
      .resolves.toMatchObject({ size: createMinimalPng(64, 64).length });
  });

  test('accepts a well-formed RGBA PNG', async () => {
    const png = Buffer.from(createMinimalPng(64, 64));
    png[25] = 6;
    setChunkCrc(png, 12);
    await expect(runValidator(png)).resolves.toMatchObject({ size: png.length });
  });

  test('accepts multiple IDAT chunks and omitted expected dimensions', async () => {
    const chunk = idatData(64, 64);
    const half = Math.floor(chunk.length / 2);
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64)),
      pngChunk('tEXt', Buffer.from('note\0value', 'ascii')),
      pngChunk('IDAT', chunk.subarray(0, half)),
      pngChunk('IDAT', chunk.subarray(half)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png, {})).resolves.toMatchObject({ size: png.length });
  });

  test('validates correctly when reads are fragmented byte by byte', async () => {
    const png = createMinimalPng(64, 64);
    await expect(runValidator(png, { expectedWidth: 64, expectedHeight: 64 }, 3))
      .resolves.toMatchObject({ size: png.length });
  });

  test('rejects a bad signature', async () => {
    const png = Buffer.from(createMinimalPng(64, 64));
    png[0] = 0x00;
    await expect(runValidator(png)).rejects.toThrow('not a valid PNG');
  });

  test('rejects a first chunk that is not IHDR', async () => {
    const png = assemble(
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IHDR', ihdrData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('missing IHDR');
  });

  test('rejects an invalid chunk type', async () => {
    const png = assemble(
      pngChunk('IH1R', ihdrData(64, 64)),
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('chunk type is invalid');
  });

  test('rejects an IHDR of the wrong length', async () => {
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64).subarray(0, 12)),
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('IHDR chunk length');
  });

  test('rejects a duplicate IHDR', async () => {
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64)),
      pngChunk('IHDR', ihdrData(64, 64)),
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('duplicate IHDR');
  });

  test('rejects a chunk whose declared length runs past the file', async () => {
    const chunk = pngChunk('IDAT', idatData(64, 64));
    const ihdr = pngChunk('IHDR', ihdrData(64, 64));
    const iend = pngChunk('IEND', Buffer.alloc(0));
    const oversized = Buffer.from(chunk);
    oversized.writeUInt32BE(0x00ffffff, 0);
    const png = Buffer.concat([PNG_SIGNATURE, ihdr, oversized, iend]);
    await expect(runValidator(png)).rejects.toThrow('truncated');
  });

  test('rejects a chunk CRC mismatch', async () => {
    const png = Buffer.from(createMinimalPng(64, 64));
    png[29] ^= 0xff;
    await expect(runValidator(png)).rejects.toThrow('CRC mismatch');
  });

  test('rejects a non-8-bit depth', async () => {
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64, { depth: 16 })),
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('bit depth');
  });

  test('rejects an unsupported color type', async () => {
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64, { color: 0 })),
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('color type');
  });

  test.each([
    ['compression', { compression: 1 }],
    ['filter', { filter: 1 }],
    ['interlace', { interlace: 1 }]
  ])('rejects invalid header %s option', async (_, option) => {
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64, option)),
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('encoding options invalid');
  });

  test('rejects a width and height mismatch', async () => {
    const png = createMinimalPng(64, 64);
    await expect(runValidator(png, { expectedWidth: 48, expectedHeight: 64 })).rejects.toThrow('width mismatch');
    await expect(runValidator(png, { expectedWidth: 64, expectedHeight: 48 })).rejects.toThrow('height mismatch');
  });

  test('rejects a PNG with no IDAT chunk', async () => {
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64)),
      pngChunk('IEND', Buffer.alloc(0))
    );
    await expect(runValidator(png)).rejects.toThrow('no IDAT');
  });

  test('rejects a non-zero length IEND', async () => {
    const png = assemble(
      pngChunk('IHDR', ihdrData(64, 64)),
      pngChunk('IDAT', idatData(64, 64)),
      pngChunk('IEND', Buffer.from([1, 2, 3, 4]))
    );
    await expect(runValidator(png)).rejects.toThrow('IEND chunk length must be zero');
  });

  test('rejects trailing junk after IEND', async () => {
    const png = Buffer.concat([createMinimalPng(64, 64), Buffer.from('garbage-after-iend')]);
    await expect(runValidator(png)).rejects.toThrow('trailing data after IEND');
  });

  test('rejects a PNG truncated inside a chunk', async () => {
    const png = createMinimalPng(64, 64).subarray(0, 40);
    await expect(runValidator(png)).rejects.toThrow('truncated');
  });

  test('rejects a valid header followed by opaque garbage', async () => {
    const header = createMinimalPng(64, 64).subarray(0, 33);
    const png = Buffer.concat([header, Buffer.alloc(4096, 0x41)]);
    await expect(runValidator(png)).rejects.toThrow(/chunk type is invalid|truncated|missing IHDR|trailing data/);
  });

  test('createEncodingPhotosVerifier repeats full structure, not just the header', async () => {
    const dir = path.join(tmpRoot, 'encoded');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'frame-00000.png');

    // Valid header (signature + IHDR) followed by garbage must not be accepted.
    const header = createMinimalPng(64, 64).subarray(0, 33);
    const crafted = Buffer.concat([header, Buffer.alloc(2048, 0x7f)]);
    fs.writeFileSync(file, crafted, { mode: 0o600 });
    const verifier = createEncodingPhotosVerifier(
      [file],
      dir,
      [{ size: crafted.length, sha256: sha256Hex(crafted), width: 64, height: 64 }],
      { fs, path, currentUid: null, isPng: true }
    );
    await expect(verifier()).rejects.toThrow(/chunk type is invalid|truncated|missing IHDR|no IDAT/);

    // A well-formed frame still passes.
    const valid = createMinimalPng(64, 64);
    fs.writeFileSync(file, valid, { mode: 0o600 });
    const okVerifier = createEncodingPhotosVerifier(
      [file],
      dir,
      [{ size: valid.length, sha256: sha256Hex(valid), width: 64, height: 64 }],
      { fs, path, currentUid: null, isPng: true }
    );
    await expect(okVerifier()).resolves.toBeUndefined();
  });

  test('createEncodingPhotosVerifier tolerates metadata without dimensions', async () => {
    const dir = path.join(tmpRoot, 'encoded-nodims');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'frame-00000.png');
    const valid = createMinimalPng(64, 64);
    fs.writeFileSync(file, valid, { mode: 0o600 });
    const verifier = createEncodingPhotosVerifier(
      [file],
      dir,
      [{ size: valid.length, sha256: sha256Hex(valid) }],
      { fs, path, currentUid: null, isPng: true }
    );
    await expect(verifier()).resolves.toBeUndefined();
  });
});

describe('computeRetainedArea', () => {
  test('derives the real fraction from output and admitted geometry', () => {
    expect(computeRetainedArea([{ width: 64, height: 64 }], [{ width: 64, height: 64 }])).toBe(1);
    expect(computeRetainedArea([{ width: 62, height: 62 }], [{ width: 64, height: 64 }]))
      .toBeCloseTo(0.9384765625, 12);
  });

  test('rejects invalid argument shapes', () => {
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], null)).toThrow('Invalid admitted dimensions.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [])).toThrow('Invalid admitted dimensions.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [null])).toThrow('Invalid admitted dimensions.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [{ width: 0, height: 4 }])).toThrow('Invalid admitted dimensions.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [{ width: 4, height: 0 }])).toThrow('Invalid admitted dimensions.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [{ width: 4, height: 4.5 }])).toThrow('Invalid admitted dimensions.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [{ width: 4, height: 4 }, null])).toThrow('Admitted frame geometry differs across frames.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [{ width: 4, height: 4 }, { width: 4, height: 6 }])).toThrow('Admitted frame geometry differs across frames.');
    expect(() => computeRetainedArea(null, [{ width: 4, height: 4 }])).toThrow('Invalid output dimensions.');
    expect(() => computeRetainedArea([], [{ width: 4, height: 4 }])).toThrow('Invalid output dimensions.');
    expect(() => computeRetainedArea([null], [{ width: 4, height: 4 }])).toThrow('Invalid output dimensions.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }, null], [{ width: 4, height: 4 }])).toThrow('Output frame geometry differs across frames.');
    expect(() => computeRetainedArea([{ width: 4, height: 4 }], [{ width: 4.5, height: 4 }])).toThrow('Invalid admitted dimensions.');
    expect(() => computeRetainedArea([{ width: 4.5, height: 4 }], [{ width: 4, height: 4 }])).toThrow('Invalid output dimensions.');
  });

  test('rejects geometry divergence and over-crop', () => {
    expect(() => computeRetainedArea(
      [{ width: 64, height: 64 }],
      [{ width: 64, height: 64 }, { width: 62, height: 64 }]
    )).toThrow('Admitted frame geometry differs across frames.');

    expect(() => computeRetainedArea(
      [{ width: 64, height: 64 }, { width: 62, height: 64 }],
      [{ width: 64, height: 64 }, { width: 64, height: 64 }]
    )).toThrow('Output frame geometry differs across frames.');

    expect(() => computeRetainedArea([{ width: 65, height: 64 }], [{ width: 64, height: 64 }]))
      .toThrow('Output frame dimensions exceed admitted source.');
    expect(() => computeRetainedArea([{ width: 64, height: 65 }], [{ width: 64, height: 64 }]))
      .toThrow('Output frame dimensions exceed admitted source.');
  });
});

describe('runner retained-area contract', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'area-contract-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  const admit = (child, dimensions) => {
    child.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions,
      frameCount: dimensions.length
    }) + '\n');
  };

  const outputMsg = (index, buffer, width, height) => JSON.stringify({
    type: 'output',
    index,
    relativeName: `frame-${String(index).padStart(5, '0')}.png`,
    size: buffer.length,
    sha256: sha256Hex(buffer),
    width,
    height
  }) + '\n';

  function startRunner() {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    return { runner, getChild: () => childRef };
  }

  test('publishes the computed area for a matching crop and rejects a short crop', async () => {
    // Matching crop: 62x62 of 64x64 = 0.9384765625, worker claim must match.
    {
      const { runner, getChild } = startRunner();
      const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
      const run = runner.stabilizeStagedFrames(stagedLease);
      await tick();
      admit(getChild(), [{ width: 64, height: 64 }, { width: 64, height: 64 }]);
      await tick();
      const png = createMinimalPng(62, 62);
      fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
      fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
      getChild().stdout.write(outputMsg(0, png, 62, 62));
      getChild().stdout.write(outputMsg(1, png, 62, 62));
      getChild().stdout.write(JSON.stringify({
        type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 0.9384765625
      }) + '\n');
      getChild().emit('close', 0);
      const result = await run;
      expect(result.stabilization.status).toBe('aligned');
      expect(result.stabilization.retainedArea).toBeCloseTo(0.9384765625, 12);
    }

    // Short crop below the 0.90 floor is rejected even when the worker claims a high value.
    {
      const { runner, getChild } = startRunner();
      const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
      const run = runner.stabilizeStagedFrames(stagedLease);
      const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
      await tick();
      admit(getChild(), [{ width: 64, height: 64 }, { width: 64, height: 64 }]);
      await tick();
      const png = createMinimalPng(32, 32);
      fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
      fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
      getChild().stdout.write(outputMsg(0, png, 32, 32));
      getChild().stdout.write(outputMsg(1, png, 32, 32));
      getChild().stdout.write(JSON.stringify({
        type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 0.95
      }) + '\n');
      getChild().emit('close', 0);
      await rejected;
    }
  });

  test('rejects a worker claim that disagrees with the raster geometry', async () => {
    const { runner, getChild } = startRunner();
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(getChild(), [{ width: 64, height: 64 }, { width: 64, height: 64 }]);
    await tick();
    const png = createMinimalPng(62, 62);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
    getChild().stdout.write(outputMsg(0, png, 62, 62));
    getChild().stdout.write(outputMsg(1, png, 62, 62));
    getChild().stdout.write(JSON.stringify({
      type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 0.99
    }) + '\n');
    getChild().emit('close', 0);
    await rejected;
  });

  test('rejects heterogeneous admitted geometry', async () => {
    const { runner, getChild } = startRunner();
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(getChild(), [{ width: 64, height: 64 }, { width: 62, height: 62 }]);
    await tick();
    const png = createMinimalPng(62, 62);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
    getChild().stdout.write(outputMsg(0, png, 62, 62));
    getChild().stdout.write(outputMsg(1, png, 62, 62));
    getChild().stdout.write(JSON.stringify({
      type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 0.9384765625
    }) + '\n');
    getChild().emit('close', 0);
    await rejected;
  });

  test('identity aligned completion publishes area 1', async () => {
    const { runner, getChild } = startRunner();
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    admit(getChild(), [{ width: 64, height: 64 }, { width: 64, height: 64 }]);
    await tick();
    const png = createMinimalPng(64, 64);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
    getChild().stdout.write(outputMsg(0, png, 64, 64));
    getChild().stdout.write(outputMsg(1, png, 64, 64));
    getChild().stdout.write(JSON.stringify({
      type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 1.0
    }) + '\n');
    getChild().emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('aligned');
    expect(result.stabilization.retainedArea).toBe(1.0);
  });

  test('rejects an output frame carrying opaque garbage after a valid header', async () => {
    const { runner, getChild } = startRunner();
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(getChild(), [{ width: 64, height: 64 }, { width: 64, height: 64 }]);
    await tick();
    const header = createMinimalPng(64, 64).subarray(0, 33);
    const crafted = Buffer.concat([header, Buffer.alloc(1024, 0x55)]);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), crafted, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), crafted, { mode: 0o600 });
    getChild().stdout.write(outputMsg(0, crafted, 64, 64));
    getChild().stdout.write(outputMsg(1, crafted, 64, 64));
    getChild().stdout.write(JSON.stringify({
      type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 1.0
    }) + '\n');
    getChild().emit('close', 0);
    await rejected;
  });
});
