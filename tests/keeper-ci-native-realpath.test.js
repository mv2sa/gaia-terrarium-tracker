'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fingerprintInputs } = require('../scripts/local-ci/input-fingerprint');

function computeExpectedDigest(records) {
  const hash = crypto.createHash('sha256');
  for (const record of records) {
    hash.update(JSON.stringify(record) + '\n');
  }
  return hash.digest('hex');
}

describe('keeper-ci-native-realpath canonical fast-path and fallback defenses', () => {
  let root, a, b;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-realpath-'));
    a = path.join(root, 'a');
    b = path.join(root, 'b');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const makeInput = (id, filePath, kind = 'file', exclusions) => ({
    id,
    path: filePath,
    kind,
    ...(exclusions ? { exclusions } : {})
  });

  test('canonical UTF-8 files and nested directories produce digest matching independent records using default fs', () => {
    const utf8Dir = path.join(a, 'reptile-🦎');
    fs.mkdirSync(utf8Dir);
    const utf8File = path.join(utf8Dir, 'пого́на-vitticeps.json');
    const content = Buffer.from('{"species":"Pogona vitticeps","care":"standard"}', 'utf8');
    fs.writeFileSync(utf8File, content);
    fs.chmodSync(utf8File, 0o644);
    const fileMode = fs.statSync(utf8File).mode & 0o7777;
    const dirMode = fs.statSync(utf8Dir).mode & 0o7777;
    const aMode = fs.statSync(a).mode & 0o7777;
    const contentDigest = crypto.createHash('sha256').update(content).digest('hex');

    const result = fingerprintInputs({
      inputs: [makeInput('care-tree', a, 'tree')],
      allowedRoots: [a]
    });

    const expectedRecords = [
      ['input', 'care-tree', 'tree', []],
      ['directory', 'care-tree', aMode],
      ['directory', 'care-tree/reptile-🦎', dirMode],
      ['file', 'care-tree/reptile-🦎/пого́на-vitticeps.json', fileMode],
      ['content', 'care-tree/reptile-🦎/пого́на-vitticeps.json', contentDigest]
    ];
    expect(result.digest).toBe(computeExpectedDigest(expectedRecords));
    expect(result.files).toBe(1);
    expect(result.bytes).toBe(content.length);
  });

  test('native non-match on non-canonical symlink root on real filesystem falls back to JS check and rejects ROOTS_INVALID', () => {
    const symlinkRoot = path.join(root, 'symlink-root');
    fs.symlinkSync(a, symlinkRoot);
    const file = path.join(a, 'data.txt');
    fs.writeFileSync(file, 'data');

    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [symlinkRoot]
    })).toThrow('ROOTS_INVALID');
  });

  test('native error on non-existent root on real filesystem catches native failure and falls back to JS check', () => {
    const missingRoot = path.join(root, 'non-existent-root-dir');
    const file = path.join(a, 'data.txt');
    fs.writeFileSync(file, 'data');

    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [missingRoot]
    })).toThrow('ENOENT');
  });

  test('mutated file to symlink before read triggers non-match on injected adapter and throws UNSTABLE', () => {
    const file = path.join(a, 'race-before.txt');
    const target = path.join(b, 'real-target.txt');
    fs.writeFileSync(target, 'payload');

    let lstatCount = 0;
    const customFs = {
      ...fs,
      lstatSync(p) {
        if (p === file) {
          lstatCount++;
          if (lstatCount === 1) return fs.lstatSync(target);
        }
        return fs.lstatSync(p);
      },
      realpathSync(p) {
        if (p === file) return target;
        return fs.realpathSync(p);
      }
    };

    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a, b],
      fsImpl: customFs
    })).toThrow('UNSTABLE');
  });

  test('file mutated to symlink during read triggers non-match and throws UNSTABLE', () => {
    const file = path.join(a, 'race-after.txt');
    fs.writeFileSync(file, 'initial');
    const target = path.join(b, 'target.txt');
    fs.writeFileSync(target, 'initial');

    let readCount = 0;
    const racingFs = {
      ...fs,
      readSync(fd, buf, offset, length, pos) {
        const size = fs.readSync(fd, buf, offset, length, pos);
        readCount++;
        if (readCount === 1) {
          fs.unlinkSync(file);
          fs.symlinkSync(target, file);
        }
        return size;
      }
    };

    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a, b],
      fsImpl: racingFs
    })).toThrow('UNSTABLE');
  });

  test('custom injected fsImpl adapter bypasses native realpath and uses fsImpl.realpathSync directly', () => {
    const file = path.join(a, 'custom-adapter.txt');
    fs.writeFileSync(file, 'content');

    const customRealpathSpy = jest.fn(fs.realpathSync);
    const customFs = {
      ...fs,
      realpathSync: customRealpathSpy
    };

    const res = fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: customFs
    });

    expect(res.files).toBe(1);
    expect(res.bytes).toBe(7);
    expect(customRealpathSpy).toHaveBeenCalled();
  });

  test('detects overridden fs.realpathSync.native and skips native realpath, asserting fakeNative not called', () => {
    const file = path.join(a, 'native-override.txt');
    fs.writeFileSync(file, 'content');

    const origNative = fs.realpathSync.native;
    const fakeNativeSpy = jest.fn(() => {
      throw new Error('should not be called when native is overridden');
    });

    try {
      fs.realpathSync.native = fakeNativeSpy;
      const res = fingerprintInputs({
        inputs: [makeInput('f', file)],
        allowedRoots: [a]
      });
      expect(res.files).toBe(1);
      expect(res.bytes).toBe(7);
      expect(fakeNativeSpy).not.toHaveBeenCalled();
    } finally {
      fs.realpathSync.native = origNative;
    }
  });

  test('detects overridden core FS methods on global fs and skips native realpath', () => {
    const file = path.join(a, 'method-override.txt');
    fs.writeFileSync(file, 'data');

    const origOpenSync = fs.openSync;
    const openSyncSpy = jest.fn(fs.openSync);

    try {
      fs.openSync = openSyncSpy;
      const res = fingerprintInputs({
        inputs: [makeInput('f', file)],
        allowedRoots: [a]
      });
      expect(res.files).toBe(1);
      expect(openSyncSpy).toHaveBeenCalled();
    } finally {
      fs.openSync = origOpenSync;
    }
  });

  test('pre-import mock on fs.realpathSync.native is detected at module load and disables native', () => {
    const file = path.join(a, 'pre-mock.txt');
    fs.writeFileSync(file, 'data');

    const origNative = fs.realpathSync.native;
    const preMockNative = jest.fn((p) => origNative(p));

    let isolatedFingerprint = null;
    try {
      fs.realpathSync.native = preMockNative;
      jest.isolateModules(() => {
        isolatedFingerprint = require('../scripts/local-ci/input-fingerprint').fingerprintInputs;
      });
      const res = isolatedFingerprint({
        inputs: [makeInput('f', file)],
        allowedRoots: [a]
      });
      expect(res.files).toBe(1);
      expect(preMockNative).not.toHaveBeenCalled();
    } finally {
      fs.realpathSync.native = origNative;
    }
  });

  test('handles throwing process.report.getReport, non-x64 arch, or non-linux platform gracefully falling back to JS', () => {
    const file = path.join(a, 'fallback.txt');
    fs.writeFileSync(file, 'data');

    // 1. Throwing report
    const origGetReport = process.report?.getReport;
    let isolatedThrowingReport = null;
    try {
      if (process.report) {
        process.report.getReport = () => { throw new Error('simulated report unavailable'); };
      }
      jest.isolateModules(() => {
        isolatedThrowingReport = require('../scripts/local-ci/input-fingerprint').fingerprintInputs;
      });
      const res = isolatedThrowingReport({
        inputs: [makeInput('f', file)],
        allowedRoots: [a]
      });
      expect(res.files).toBe(1);
    } finally {
      if (process.report && origGetReport) {
        process.report.getReport = origGetReport;
      }
    }

    // 2. Non-x64 architecture
    const origArch = process.arch;
    let isolatedNonX64 = null;
    try {
      Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
      jest.isolateModules(() => {
        isolatedNonX64 = require('../scripts/local-ci/input-fingerprint').fingerprintInputs;
      });
      const res = isolatedNonX64({
        inputs: [makeInput('f', file)],
        allowedRoots: [a]
      });
      expect(res.files).toBe(1);
    } finally {
      Object.defineProperty(process, 'arch', { value: origArch, configurable: true });
    }

    // 3. Non-linux platform
    const origPlatform = process.platform;
    let isolatedNonLinux = null;
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      jest.isolateModules(() => {
        isolatedNonLinux = require('../scripts/local-ci/input-fingerprint').fingerprintInputs;
      });
      const res = isolatedNonLinux({
        inputs: [makeInput('f', file)],
        allowedRoots: [a]
      });
      expect(res.files).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });
});
