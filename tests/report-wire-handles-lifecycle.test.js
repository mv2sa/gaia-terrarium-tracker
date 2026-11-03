'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { openPreparedWire, isBrandedWireHandle } = require('../lib/report-artifact-io');
const { createTempDir, cleanupTempDir, setupSpool } = require('./helpers/report-io-fixture');

describe('report-wire-handles-lifecycle', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  test('opens wire file from held FD, verifies sha256 and streams without JSON.parse', async () => {
    const { spoolDir, manifest, wireContent, wireSha256 } = setupSpool(tempDir);

    let closed = false;
    const onClose = jest.fn(async () => {
      closed = true;
    });

    const wireHandle = await openPreparedWire({
      spoolDir,
      manifest,
      expect: { scopeId: 'enc-1', reportId: 'rep-123' },
      onClose,
      fs
    });

    expect(isBrandedWireHandle(wireHandle)).toBe(true);
    expect(Object.isFrozen(wireHandle)).toBe(true);
    expect(wireHandle.size).toBe(wireContent.length);
    expect(wireHandle.sha256).toBe(wireSha256);

    let statusCode = 0;
    const headers = {};
    let streamedOutput = '';
    const mockRes = {
      status(code) { statusCode = code; return this; },
      setHeader(k, v) { headers[k] = v; },
      write(chunk) { streamedOutput += chunk.toString('utf8'); return true; },
      end(cb) { if (typeof cb === 'function') cb(); },
      once(event, cb) { if (event === 'finish') setImmediate(cb); },
      on() {}, emit() {}, removeListener() {}
    };

    await wireHandle.pipeResponse(mockRes, 200);

    expect(statusCode).toBe(200);
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['Content-Length']).toBe(String(wireContent.length));
    expect(streamedOutput).toBe(wireContent.toString('utf8'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(closed).toBe(true);

    await wireHandle.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('validates inputs to openPreparedWire strictly', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);

    // Missing fs or fs.promises
    await expect(openPreparedWire({ spoolDir, manifest })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest, fs: { promises: null } })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Invalid spoolDir (empty, relative, symlink)
    await expect(openPreparedWire({ spoolDir: '', manifest, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir: './relative', manifest, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    const symlinkSpool = path.join(tempDir, 'wire-spool-symlink');
    fs.symlinkSync(spoolDir, symlinkSpool);
    await expect(openPreparedWire({ spoolDir: symlinkSpool, manifest, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Invalid manifest
    await expect(openPreparedWire({ spoolDir, manifest: null, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Expect mismatches
    await expect(openPreparedWire({ spoolDir, manifest, expect: { scopeId: 'other' }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest, expect: { reportId: 'other' }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Invalid scopeId or reportId
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, scopeId: '' }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, scopeId: '../bad' }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, reportId: '' }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, reportId: '../bad' }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Wire validation: null, bad name, bad size, bad sha
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, wire: null }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, wire: { ...manifest.wire, name: 'bad.json' } }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, wire: { ...manifest.wire, size: -1 } }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    await expect(openPreparedWire({ spoolDir, manifest: { ...manifest, wire: { ...manifest.wire, sha256: 'short' } }, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Nonexistent spool directory
    const missingSpool = path.join(tempDir, 'missing-spool-wire');
    await expect(openPreparedWire({ spoolDir: missingSpool, manifest, fs }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Spool directory unsafe mode
    fs.chmodSync(spoolDir, 0o777);
    await expect(openPreparedWire({ spoolDir, manifest, fs }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    fs.chmodSync(spoolDir, 0o700);

    // Spool directory descriptor open failure
    const openFailFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          if (target === spoolDir) {
            throw new Error('open spoolDir failed for wire');
          }
          return fs.promises.open(target, flags, mode);
        }
      }
    };
    await expect(openPreparedWire({ spoolDir, manifest, fs: openFailFs }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('rejects wire file with open error, checksum mismatch or oversize', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);

    // File missing
    fs.unlinkSync(path.join(spoolDir, 'wire.json'));
    await expect(openPreparedWire({ spoolDir, manifest, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Recreate wire file for subsequent tests
    const wirePath = path.join(spoolDir, 'wire.json');
    fs.writeFileSync(wirePath, '{"status":"ok"}', { mode: 0o600 });
    manifest.wire.size = fs.statSync(wirePath).size;
    manifest.wire.sha256 = crypto.createHash('sha256').update('{"status":"ok"}').digest('hex');

    // Checksum mismatch
    manifest.wire.sha256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    await expect(openPreparedWire({ spoolDir, manifest, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    // Oversize via manifest
    manifest.wire.sha256 = crypto.createHash('sha256').update('{"status":"ok"}').digest('hex');
    await expect(openPreparedWire({ spoolDir, manifest, maxWireBytes: manifest.wire.size - 1, fs }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });

    // Unsafe file permissions
    fs.chmodSync(wirePath, 0o666);
    await expect(openPreparedWire({ spoolDir, manifest, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    fs.chmodSync(wirePath, 0o600);

    // File size mismatch
    manifest.wire.size = manifest.wire.size + 10;
    await expect(openPreparedWire({ spoolDir, manifest, fs })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('detects wire file modified during verification', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    let statCalls = 0;
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags) => {
          const h = await fs.promises.open(target, flags);
          const origStat = h.stat.bind(h);
          h.stat = async () => {
            const s = await origStat();
            statCalls++;
            if (statCalls === 2) {
              return Object.create(s, { mtimeMs: { value: s.mtimeMs + 5000 } });
            }
            return s;
          };
          return h;
        }
      }
    };

    await expect(openPreparedWire({ spoolDir, manifest, fs: fakeFs }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('detects wire file truncated during verification read', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags) => {
          const h = await fs.promises.open(target, flags);
          h.read = async () => ({ bytesRead: 0 });
          return h;
        }
      }
    };

    await expect(openPreparedWire({ spoolDir, manifest, fs: fakeFs }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('close error does not invoke onClose or release cleanup', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    let closeCalled = false;
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags) => {
          const h = await fs.promises.open(target, flags);
          const origClose = h.close.bind(h);
          h.close = async () => {
            await origClose();
            if (closeCalled) {
              throw new Error('close error on wire');
            }
          };
          return h;
        }
      }
    };

    const onClose = jest.fn();
    const handle = await openPreparedWire({ spoolDir, manifest, onClose, fs: fakeFs });
    closeCalled = true;
    await expect(handle.close()).rejects.toThrow('close error on wire');
    expect(onClose).not.toHaveBeenCalled();
  });
});
