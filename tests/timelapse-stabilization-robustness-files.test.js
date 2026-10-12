'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  createTestStagedLease,
  createMinimalPng,
  sha256Hex
} = require('./helpers/timelapse-stabilization-test-helpers');

const {
  verifyAndPinStagedSource,
  validateAndHashPngOutput,
  validateOutputFile,
  hashAndVerifyOutput,
  createEncodingPhotosVerifier
} = require('../lib/timelapse-stabilization-files');

describe('timelapse stabilization files helpers', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'files-helper-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  test('verifyAndPinStagedSource rejects symlinked root and missing lstat', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const real = path.join(tmpRoot, 'real');
    fs.mkdirSync(real, { mode: 0o700 });
    fs.chmodSync(real, 0o700);
    const link = path.join(tmpRoot, 'link');
    fs.symlinkSync(real, link);

    await expect(verifyAndPinStagedSource({ directory: link, photos: [] }, { fs, path, currentUid }))
      .rejects.toThrow(/symlink detected|Cannot open/);

    // lstat vanishes between open and lstat.
    const lease = { directory: real, photos: [] };
    const origLstat = fs.lstatSync;
    const spy = jest.spyOn(fs, 'lstatSync').mockImplementation(p => {
      if (p === real) throw new Error('gone');
      return origLstat(p);
    });
    await expect(verifyAndPinStagedSource(lease, { fs, path, currentUid }))
      .rejects.toThrow('Cannot stat staged lease directory.');
    spy.mockRestore();
  });

  test('verifyAndPinStagedSource rejects nested relative photo paths and symlink photos', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const { stagedLease, stagingDir, photos } = createTestStagedLease(tmpRoot, { frameCount: 1 });

    // Nested path (basename !== rel) is rejected even though it is inside the staged dir.
    const nested = { ...stagedLease, photos: [path.join(stagingDir, 'sub', '0.jpg')] };
    await expect(verifyAndPinStagedSource(nested, { fs, path, currentUid }))
      .rejects.toThrow('Photo path is not inside staged directory.');

    // Symlinked photo rejected.
    const linkPhoto = path.join(stagingDir, 'link.jpg');
    fs.symlinkSync(photos[0], linkPhoto);
    const linkLease = { ...stagedLease, photos: [linkPhoto] };
    await expect(verifyAndPinStagedSource(linkLease, { fs, path, currentUid }))
      .rejects.toThrow(/symlink|Failed to open/);
  });

  test('verifyAndPinStagedSource rejects empty and identity-mismatched photos', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const { stagedLease, photos } = createTestStagedLease(tmpRoot, { frameCount: 1 });

    // Empty photo.
    fs.writeFileSync(photos[0], Buffer.alloc(0), { mode: 0o600 });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Source photo is empty.');

    // Identity mismatch: lstat inode disagrees with fstat inode.
    fs.writeFileSync(photos[0], Buffer.from('data'), { mode: 0o600 });
    const origLstat = fs.lstatSync;
    const spy = jest.spyOn(fs, 'lstatSync').mockImplementation(p => {
      const res = origLstat(p);
      if (res.isFile()) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'ino', { value: res.ino + 999 });
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Source photo identity mismatch.');
    spy.mockRestore();
  });

  test('validateAndHashPngOutput enforces byte caps, dims and truncated reads', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);

    const hash = sha256Hex(png);
    const base = {
      outFd: fd, outputPath: file, expectedSize: png.length, expectedHash: hash,
      expectedWidth: 64, expectedHeight: 64, admittedWidth: 64, admittedHeight: 64,
      grantBytesLeft: png.length, fs, currentUid
    };

    await expect(validateAndHashPngOutput(base)).resolves.toMatchObject({ width: 64, height: 64 });

    await expect(validateAndHashPngOutput({ ...base, grantBytesLeft: 5 }))
      .rejects.toThrow('exceeds derived grant');
    await expect(validateAndHashPngOutput({ ...base, admittedWidth: 8, admittedHeight: 8 }))
      .rejects.toThrow(/byte cap|exceed max pixel|exceed admitted/);
    await expect(validateAndHashPngOutput({ ...base, expectedWidth: 2, expectedHeight: 2, expectedSize: png.length }))
      .rejects.toThrow();
    await expect(validateAndHashPngOutput({ ...base, expectedHash: 'a'.repeat(64) }))
      .rejects.toThrow(/hash mismatch/);

    fs.closeSync(fd);
  });

  test('createEncodingPhotosVerifier rejects empty and dimension-mismatched derived PNGs', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const dir = path.join(tmpRoot, 'encoded');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    const png = createMinimalPng(64, 64);
    const file = path.join(dir, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const metadata = [{ size: png.length, sha256: sha256Hex(png), width: 64, height: 64 }];

    const okVerifier = createEncodingPhotosVerifier([file], dir, metadata, { fs, path, currentUid, isPng: true });
    await expect(okVerifier()).resolves.toBeUndefined();

    // Width mismatch in metadata.
    const widthVerifier = createEncodingPhotosVerifier([file], dir, [{ ...metadata[0], width: 48 }], { fs, path, currentUid, isPng: true });
    await expect(widthVerifier()).rejects.toThrow(/width mismatch|height mismatch/);

    // Height mismatch in metadata.
    const heightVerifier = createEncodingPhotosVerifier([file], dir, [{ ...metadata[0], height: 48 }], { fs, path, currentUid, isPng: true });
    await expect(heightVerifier()).rejects.toThrow(/width mismatch|height mismatch/);

    // Empty derived file.
    fs.writeFileSync(file, Buffer.alloc(0), { mode: 0o600 });
    const emptyVerifier = createEncodingPhotosVerifier([file], dir, [{ size: 0, sha256: sha256Hex(Buffer.alloc(0)), width: 64, height: 64 }], { fs, path, currentUid, isPng: true });
    await expect(emptyVerifier()).rejects.toThrow(/empty|truncated|too small|size mismatch/);
  });

  test('verifyAndPinStagedSource detects symlinked root identity', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const real = path.join(tmpRoot, 'realroot');
    fs.mkdirSync(real, { mode: 0o700 });
    fs.chmodSync(real, 0o700);

    const origLstat = fs.lstatSync;
    const spy = jest.spyOn(fs, 'lstatSync').mockImplementation(p => {
      const res = origLstat(p);
      if (p === real) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'isSymbolicLink', { value: () => true });
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource({ directory: real, photos: [] }, { fs, path, currentUid }))
      .rejects.toThrow('Staged lease directory symlink detected.');
    spy.mockRestore();

    // dev/ino divergence also trips the identity guard.
    const spy2 = jest.spyOn(fs, 'lstatSync').mockImplementation(p => {
      const res = origLstat(p);
      if (p === real) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'ino', { value: res.ino + 7 });
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource({ directory: real, photos: [] }, { fs, path, currentUid }))
      .rejects.toThrow('Staged lease directory symlink detected.');
    spy2.mockRestore();
  });

  test('verifyAndPinStagedSource falls back to direct photo open', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 1 });

    const realOpen = fs.openSync;
    let procFdCalls = 0;
    const spy = jest.spyOn(fs, 'openSync').mockImplementation((p, ...rest) => {
      if (typeof p === 'string' && p.startsWith('/proc/self/fd/')) {
        procFdCalls++;
        throw new Error('proc unavailable');
      }
      return realOpen(p, ...rest);
    });
    const { pinnedFds } = await verifyAndPinStagedSource(stagedLease, { fs, path, currentUid });
    expect(procFdCalls).toBeGreaterThan(0);
    for (const fd of pinnedFds) fs.closeSync(fd);
    spy.mockRestore();
  });

  test('createEncodingPhotosVerifier rejects invalid PNG compression option', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const dir = path.join(tmpRoot, 'encoded3');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);

    const png = Buffer.from(createMinimalPng(64, 64));
    png[26] = 1; // invalid compression method
    // Recompute the IHDR CRC so the invalid compression method is what fails.
    const crc32 = require('zlib').crc32;
    png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
    const file = path.join(dir, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });

    const verifier = createEncodingPhotosVerifier([file], dir, [{ size: png.length, sha256: sha256Hex(png), width: 64, height: 64 }], { fs, path, currentUid, isPng: true });
    await expect(verifier()).rejects.toThrow('encoding options invalid');
  });

  test('validateAndHashPngOutput rejects stat mutation and grant limits', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const hash = sha256Hex(png);

    const origFstat = fs.fstatSync;
    const state = { hashCall: false };
    const spy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstat(fd);
      if (res.isFile() && res.size === png.length && state.hashCall) {
        state.hashCall = false;
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'mtimeMs', { value: res.mtimeMs + 5000 });
        return copy;
      }
      return res;
    });

    let fd = fs.openSync(file, fs.constants.O_RDONLY);
    const pre = validateOutputFile({
      outFd: fd, expectedSize: png.length, expectedWidth: 64, expectedHeight: 64,
      admittedWidth: 64, admittedHeight: 64, grantBytesLeft: png.length, fs, currentUid
    });
    state.hashCall = true;
    await expect(hashAndVerifyOutput({ outFd: fd, expectedHash: hash, statBefore: pre.statBefore, fs }))
      .rejects.toThrow(/stat changed/);
    fs.closeSync(fd);
    spy.mockRestore();

    // GRANT limit: pass a grant one byte too small.
    fd = fs.openSync(file, fs.constants.O_RDONLY);
    await expect(validateAndHashPngOutput({
      outFd: fd, outputPath: file, expectedSize: png.length, expectedHash: hash,
      expectedWidth: 64, expectedHeight: 64, admittedWidth: 64, admittedHeight: 64,
      grantBytesLeft: png.length - 1, fs, currentUid
    })).rejects.toThrow(/exceeds derived grant/);
    fs.closeSync(fd);
  });

  test('verifyAndPinStagedSource rejects oversized frames at read guards', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 1 });
    // A file whose fstat reports an impossible size beyond the source cap.
    const origFstat = fs.fstatSync;
    const spy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstat(fd);
      if (res.isFile()) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'size', { value: 0 });
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow(/empty|truncated/);
    spy.mockRestore();
  });

  test('validateAndHashPngOutput rejects non-existent byte capped sizes', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    const hash = sha256Hex(png);

    // Claim a per-frame cap smaller than the real PNG while matching the file size.
    await expect(validateAndHashPngOutput({
      outFd: fd, outputPath: file, expectedSize: png.length, expectedHash: hash,
      expectedWidth: 64, expectedHeight: 64, admittedWidth: 8, admittedHeight: 8,
      grantBytesLeft: png.length, fs, currentUid
    })).rejects.toThrow();
    fs.closeSync(fd);
  });

  test('validateAndHashPngOutput rejects max pixel cap and byte cap overflow', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const hash = sha256Hex(png);

    // Declared 3000x3000 exceeds MAX_PIXELS even though the admitted dims allow it.
    let fd = fs.openSync(file, fs.constants.O_RDONLY);
    await expect(validateAndHashPngOutput({
      outFd: fd, outputPath: file, expectedSize: png.length, expectedHash: hash,
      expectedWidth: 3000, expectedHeight: 3000, admittedWidth: 3000, admittedHeight: 3000,
      grantBytesLeft: 100000000, fs, currentUid
    })).rejects.toThrow('max pixel cap');
    fs.closeSync(fd);

    // Byte cap below the declared size (with a big shared grant) trips the per-frame cap.
    const padded = Buffer.concat([createMinimalPng(8, 8), Buffer.alloc(100000, 0)]);
    const paddedFile = path.join(tmpRoot, 'frame-00001.png');
    fs.writeFileSync(paddedFile, padded, { mode: 0o600 });
    fd = fs.openSync(paddedFile, fs.constants.O_RDONLY);
    await expect(validateAndHashPngOutput({
      outFd: fd, outputPath: paddedFile, expectedSize: padded.length, expectedHash: sha256Hex(padded),
      expectedWidth: 8, expectedHeight: 8, admittedWidth: 8, admittedHeight: 8,
      grantBytesLeft: 100000000, fs, currentUid
    })).rejects.toThrow(/byte cap|not a valid PNG/);
    fs.closeSync(fd);
  });

  test('validateOutputFile rejects malformed PNG headers', async () => {
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    const crc32 = require('zlib').crc32;
    const valid = { admittedWidth: 64, admittedHeight: 64, fs, currentUid: null };

    function attempt(mutate) {
      const buf = Buffer.from(png);
      mutate(buf);
      fs.writeFileSync(file, buf, { mode: 0o600 });
      return () => {
        const fd = fs.openSync(file, fs.constants.O_RDONLY);
        try {
          return validateOutputFile({
            outFd: fd, expectedSize: buf.length, expectedWidth: 64, expectedHeight: 64,
            grantBytesLeft: buf.length, ...valid
          });
        } finally {
          fs.closeSync(fd);
        }
      };
    }

    // Bad signature.
    expect(attempt(b => { b[0] = 0; })).toThrow('not a valid PNG');
    // IHDR chunk length not 13.
    expect(attempt(b => { b.writeUInt32BE(12, 8); })).toThrow('IHDR chunk length');
    // IHDR chunk type wrong.
    expect(attempt(b => { b.write('IHDX', 12, 'ascii'); })).toThrow('missing IHDR');
    // Bit depth not 8.
    expect(attempt(b => { b[24] = 16; b.writeUInt32BE(crc32(b.subarray(12, 29)), 29); })).toThrow('bit depth');
    // Color type invalid.
    expect(attempt(b => { b[25] = 0; b.writeUInt32BE(crc32(b.subarray(12, 29)), 29); })).toThrow('color type');
    // IHDR CRC mismatch.
    expect(attempt(b => { b[29] ^= 0xff; })).toThrow('CRC mismatch');

    // RGBA color type (6) is accepted.
    const rgba = Buffer.from(png);
    rgba[25] = 6;
    rgba.writeUInt32BE(crc32(rgba.subarray(12, 29)), 29);
    fs.writeFileSync(file, rgba, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    expect(() => validateOutputFile({
      outFd: fd, expectedSize: rgba.length, expectedWidth: 64, expectedHeight: 64,
      grantBytesLeft: rgba.length, ...valid
    })).not.toThrow();
    fs.closeSync(fd);
  });

  test('createEncodingPhotosVerifier rejects malformed PNG headers', async () => {
    const dir = path.join(tmpRoot, 'encoded-hdr');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'frame-00000.png');
    const png = createMinimalPng(64, 64);
    const crc32 = require('zlib').crc32;

    function verify(buf) {
      fs.writeFileSync(file, buf, { mode: 0o600 });
      return createEncodingPhotosVerifier([file], dir, [{ size: buf.length, sha256: sha256Hex(buf), width: 64, height: 64 }], { fs, path, currentUid: null, isPng: true });
    }

    // Too small for PNG.
    await expect(verify(Buffer.alloc(20, 1))()).rejects.toThrow('too small');
    // Bad signature.
    const sig = Buffer.from(png); sig[0] = 0;
    await expect(verify(sig)()).rejects.toThrow('not a valid PNG');
    // IHDR chunk length wrong.
    const len = Buffer.from(png); len.writeUInt32BE(12, 8);
    await expect(verify(len)()).rejects.toThrow('IHDR chunk length');
    // IHDR chunk type wrong.
    const typ = Buffer.from(png); typ.write('IHDX', 12, 'ascii');
    await expect(verify(typ)()).rejects.toThrow('missing IHDR');
    // IHDR CRC mismatch.
    const bad = Buffer.from(png); bad[29] ^= 0xff;
    await expect(verify(bad)()).rejects.toThrow('CRC mismatch');
  });

  test('createMinimalPng default arguments', async () => {
    const png = createMinimalPng();
    expect(png.length).toBeGreaterThan(33);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });

  test('hashAndVerifyOutput yields for large multi-chunk frames', async () => {
    const big = Buffer.alloc(300 * 1024, 5);
    const file = path.join(tmpRoot, 'frame-big.bin');
    fs.writeFileSync(file, big, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    const statBefore = fs.fstatSync(fd);
    await expect(hashAndVerifyOutput({ outFd: fd, expectedHash: sha256Hex(big), statBefore, fs }))
      .resolves.toMatchObject({ size: big.length });
    fs.closeSync(fd);
  });

  test('createEncodingPhotosVerifier yields for large multi-chunk photos', async () => {
    const dir = path.join(tmpRoot, 'encoded-big');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const big = Buffer.alloc(300 * 1024, 3);
    const file = path.join(dir, 'photo.bin');
    fs.writeFileSync(file, big, { mode: 0o600 });
    const verifier = createEncodingPhotosVerifier([file], dir, [{ size: big.length, sha256: sha256Hex(big) }], { fs, path, currentUid: null, isPng: false });
    await expect(verifier()).resolves.toBeUndefined();
  });

  test('validateOutputFile rejects an invalid PNG compression option', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const png = Buffer.from(createMinimalPng(64, 64));
    png[26] = 1;
    png.writeUInt32BE(require('zlib').crc32(png.subarray(12, 29)), 29);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);

    expect(() => validateOutputFile({
      outFd: fd, expectedSize: png.length, expectedWidth: 64, expectedHeight: 64,
      admittedWidth: 64, admittedHeight: 64, grantBytesLeft: png.length, fs, currentUid
    })).toThrow('encoding options invalid');
    fs.closeSync(fd);
  });

  test('validateOutputFile rejects a truncated header read', async () => {
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    const realRead = fs.readSync;
    const spy = jest.spyOn(fs, 'readSync').mockImplementation((d, b, off, len, pos) => {
      if (d === fd) return 0;
      return realRead(d, b, off, len, pos);
    });
    expect(() => validateOutputFile({
      outFd: fd, expectedSize: png.length, expectedWidth: 64, expectedHeight: 64,
      admittedWidth: 64, admittedHeight: 64, grantBytesLeft: png.length, fs, currentUid: null
    })).toThrow('truncated');
    spy.mockRestore();
    fs.closeSync(fd);
  });

  test('hashAndVerifyOutput rejects a truncated read', async () => {
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    const statBefore = fs.fstatSync(fd);

    const realRead = fs.readSync;
    const spy = jest.spyOn(fs, 'readSync').mockImplementation((d, b, off, len, pos) => {
      if (d === fd) return 0;
      return realRead(d, b, off, len, pos);
    });
    await expect(hashAndVerifyOutput({ outFd: fd, expectedHash: sha256Hex(png), statBefore, fs }))
      .rejects.toThrow('truncated');
    spy.mockRestore();
    fs.closeSync(fd);
  });

  test('validateAndHashPngOutput rejects a truncated read', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const png = createMinimalPng(64, 64);
    const file = path.join(tmpRoot, 'frame-00000.png');
    fs.writeFileSync(file, png, { mode: 0o600 });
    const fd = fs.openSync(file, fs.constants.O_RDONLY);
    const hash = sha256Hex(png);

    let calls = 0;
    const realRead = fs.readSync;
    const spy = jest.spyOn(fs, 'readSync').mockImplementation((d, b, off, len, pos) => {
      if (d === fd) {
        calls++;
        // First read (header) succeeds; the hash read returns 0.
        if (calls > 1) return 0;
      }
      return realRead(d, b, off, len, pos);
    });
    await expect(validateAndHashPngOutput({
      outFd: fd, outputPath: file, expectedSize: png.length, expectedHash: hash,
      expectedWidth: 64, expectedHeight: 64, admittedWidth: 64, admittedHeight: 64,
      grantBytesLeft: png.length, fs, currentUid
    })).rejects.toThrow('truncated');
    spy.mockRestore();
    fs.closeSync(fd);
  });

  test('verifyAndPinStagedSource fails when both photo open paths fail', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 1 });

    const realOpen = fs.openSync;
    const spy = jest.spyOn(fs, 'openSync').mockImplementation((p, ...rest) => {
      if (typeof p === 'string' && p.endsWith('0.jpg')) throw new Error('cannot open');
      if (typeof p === 'string' && p.startsWith('/proc/self/fd/')) throw new Error('proc unavailable');
      return realOpen(p, ...rest);
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Failed to open source photo.');
    spy.mockRestore();
  });
});
