'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { openPreparedWire } = require('../lib/report-artifact-io');
const { createTempDir, cleanupTempDir, setupSpool } = require('./helpers/report-io-fixture');

describe('report-wire-handles-streaming', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  test('handles consumer res already destroyed before pipe starts', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const onClose = jest.fn();

    const wireHandle = await openPreparedWire({ spoolDir, manifest, onClose, fs });
    const destroyedRes = {
      destroyed: true,
      status: jest.fn(),
      setHeader: jest.fn()
    };

    await wireHandle.pipeResponse(destroyedRes);
    expect(destroyedRes.status).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Status/header throw in pipeResponse
    const wireHandle2 = await openPreparedWire({ spoolDir, manifest, fs });
    const badHeaderRes = {
      destroyed: false,
      headersSent: false,
      status: jest.fn().mockImplementation(function() { return this; }),
      setHeader: () => { throw new Error('fail header'); },
      json: jest.fn()
    };
    await wireHandle2.pipeResponse(badHeaderRes);
    expect(badHeaderRes.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'REPORT_STREAM_FAILED' }));

    // Status/header throw when headersSent is already true
    const wireHandle3 = await openPreparedWire({ spoolDir, manifest, fs });
    const badHeaderRes2 = {
      destroyed: false,
      headersSent: true,
      status: jest.fn().mockReturnThis(),
      setHeader: () => { throw new Error('fail header 2'); },
      json: jest.fn()
    };
    await wireHandle3.pipeResponse(badHeaderRes2);
    expect(badHeaderRes2.json).not.toHaveBeenCalled();
  });

  test('handles backpressure and drain during pipeResponse', async () => {
    const bigWire = JSON.stringify({ longData: 'X'.repeat(80 * 1024) });
    const { spoolDir, manifest } = setupSpool(tempDir, { wireContent: bigWire });

    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    let drainListener = null;
    let writeCount = 0;
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      status() { return this; },
      setHeader() {},
      write: jest.fn(() => {
        writeCount++;
        if (writeCount === 1) {
          setImmediate(() => {
            if (drainListener) drainListener();
          });
          return false;
        }
        return true;
      }),
      once(event, cb) {
        if (event === 'drain') drainListener = cb;
        if (event === 'finish') setImmediate(cb);
      },
      removeListener() {},
      on() {},
      emit() {},
      end(cb) {
        this.writableEnded = true;
        if (typeof cb === 'function') cb();
      }
    };

    await wireHandle.pipeResponse(res);
    expect(res.write).toHaveBeenCalled();
    expect(res.writableEnded).toBe(true);
  });

  test('client destroy after write returns false BEFORE drain settles cleanly', async () => {
    const bigWire = JSON.stringify({ longData: 'X'.repeat(80 * 1024) });
    const { spoolDir, manifest } = setupSpool(tempDir, { wireContent: bigWire });
    const onClose = jest.fn();

    const wireHandle = await openPreparedWire({ spoolDir, manifest, onClose, fs });
    const listeners = {};
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: true,
      status() { return this; },
      setHeader() {},
      write: jest.fn(function() {
        setImmediate(() => {
          res.destroyed = true;
          if (listeners['close']) listeners['close']();
        });
        return false;
      }),
      once(event, cb) {
        listeners[event] = cb;
      },
      removeListener(event) {
        delete listeners[event];
      },
      end: jest.fn(),
      destroy: jest.fn()
    };

    await wireHandle.pipeResponse(res);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('multi-chunk high HWM streaming streams exact bytes and hashes without corruption', async () => {
    const payload = 'B'.repeat(150 * 1024);
    const wireData = JSON.stringify({ data: payload });
    const { spoolDir, manifest } = setupSpool(tempDir, { wireContent: wireData });

    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    const chunks = [];
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      status() { return this; },
      setHeader() {},
      write: jest.fn((chunk) => {
        chunks.push(chunk);
        return true;
      }),
      once(event, cb) { if (event === 'finish') setImmediate(cb); },
      on() {}, emit() {}, removeListener() {},
      end(cb) {
        this.writableEnded = true;
        if (typeof cb === 'function') cb();
      }
    };

    await wireHandle.pipeResponse(res);
    const totalStreamed = Buffer.concat(chunks);
    expect(totalStreamed.length).toBe(Buffer.byteLength(wireData, 'utf8'));
    expect(crypto.createHash('sha256').update(totalStreamed).digest('hex')).toBe(manifest.wire.sha256);
  });

  test('handles stream error after headers are sent by destroying res (no false JSON error)', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });

    const res = {
      headersSent: false,
      status: jest.fn().mockImplementation(function() { return this; }),
      setHeader: jest.fn().mockImplementation(function() { this.headersSent = true; }),
      write: jest.fn().mockImplementation(() => {
        throw new Error('EPIPE write failure');
      }),
      destroy: jest.fn(),
      json: jest.fn()
    };

    await expect(wireHandle.pipeResponse(res)).rejects.toThrow('EPIPE write failure');
    expect(res.destroy).toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();

    // Stream error when res.destroy is not a function
    const wireHandleNoDestroy = await openPreparedWire({ spoolDir, manifest, fs });
    const resNoDestroy = {
      headersSent: true,
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      write: jest.fn(() => { throw new Error('write err no destroy'); })
    };
    await expect(wireHandleNoDestroy.pipeResponse(resNoDestroy)).rejects.toThrow('write err no destroy');
  });

  test('handles unexpected EOF during pipeResponse streaming', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    let streamPhase = false;
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags) => {
          const h = await fs.promises.open(target, flags);
          const origRead = h.read.bind(h);
          h.read = async (buf, offset, length, pos) => {
            if (streamPhase) return { bytesRead: 0 };
            return origRead(buf, offset, length, pos);
          };
          return h;
        }
      }
    };

    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs: fakeFs });
    streamPhase = true;
    const mockRes = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      end: jest.fn(),
      destroy: jest.fn(),
      json: jest.fn()
    };
    await expect(wireHandle.pipeResponse(mockRes)).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
    expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'REPORT_STREAM_FAILED' }));
  });

  test('detects in-place modification during streaming', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    const res = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      write: jest.fn(() => {
        fs.writeFileSync(path.join(spoolDir, 'wire.json'), Buffer.from('MUTATED_IN_PLACE'));
        return true;
      }),
      end: (cb) => cb && cb(),
      destroy: jest.fn()
    };
    await expect(wireHandle.pipeResponse(res)).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
  });

  test('detects stream digest mismatch if bytes change in transit', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    let streamPhase = false;
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          const origRead = h.read.bind(h);
          h.read = async (buf, offset, length, pos) => {
            const res = await origRead(buf, offset, length, pos);
            if (streamPhase && res.bytesRead > 0) {
              buf[0] = buf[0] ^ 1;
            }
            return res;
          };
          return h;
        }
      }
    };

    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs: fakeFs });
    streamPhase = true;
    const res = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      end: (cb) => cb && cb(),
      destroy: jest.fn()
    };
    await expect(wireHandle.pipeResponse(res)).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
  });

  test('detects file modified at stream completion before final chunk write', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    let pipePhase = false;
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          const origStat = h.stat.bind(h);
          h.stat = async () => {
            const s = await origStat();
            if (pipePhase) {
              return Object.create(s, { mtimeMs: { value: s.mtimeMs + 9999 } });
            }
            return s;
          };
          return h;
        }
      }
    };

    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs: fakeFs });
    pipePhase = true;
    const res = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      end: (cb) => cb && cb(),
      destroy: jest.fn()
    };
    await expect(wireHandle.pipeResponse(res)).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
  });

  test('handles backpressure when writing final chunk', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    let drainCb = null;
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      status() { return this; },
      setHeader() {},
      write: jest.fn(() => {
        setImmediate(() => { if (drainCb) drainCb(); });
        return false; // Backpressure on write
      }),
      once(event, cb) {
        if (event === 'drain') drainCb = cb;
        if (event === 'finish') setImmediate(cb);
      },
      removeListener() {},
      on() {}, emit() {},
      end(cb) {
        this.writableEnded = true;
        if (typeof cb === 'function') cb();
      }
    };

    await wireHandle.pipeResponse(res);
    expect(res.write).toHaveBeenCalled();
    expect(res.writableEnded).toBe(true);
  });

  test('detects wire file modified while writing final bytes', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    let finalWriteStat = false;
    const fakeFs = {
      ...fs,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          const origStat = h.stat.bind(h);
          h.stat = async () => {
            const s = await origStat();
            if (finalWriteStat) {
              return Object.create(s, { mtimeMs: { value: s.mtimeMs + 12345 } });
            }
            return s;
          };
          return h;
        }
      }
    };

    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs: fakeFs });
    const res = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      write: jest.fn(() => {
        finalWriteStat = true;
        return true;
      }),
      once(event, cb) { if (event === 'finish') setImmediate(cb); },
      removeListener() {}, on() {}, emit() {},
      end: (cb) => cb && cb(),
      destroy: jest.fn()
    };
    await expect(wireHandle.pipeResponse(res)).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
  });

  test('handles synchronous throw during res.end', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    const res = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      write: jest.fn().mockReturnValue(true),
      once() {}, removeListener() {}, on() {}, emit() {},
      end: () => { throw new Error('sync end fail'); },
      destroy: jest.fn()
    };
    await expect(wireHandle.pipeResponse(res)).rejects.toThrow('sync end fail');
  });

  test('endResponse settles immediately if response is already writableEnded', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      status() { return this; },
      setHeader() {},
      write: jest.fn(() => {
        res.writableEnded = true;
        return true;
      }),
      once(event, cb) { if (event === 'finish') setImmediate(cb); },
      removeListener() {}, on() {}, emit() {},
      end: jest.fn()
    };
    await wireHandle.pipeResponse(res);
    expect(res.end).not.toHaveBeenCalled();
  });

  test('endResponse rejects if res emits error during end', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    let errorCb = null;
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      status() { return this; },
      setHeader() {},
      write: jest.fn().mockReturnValue(true),
      once(event, cb) {
        if (event === 'error') errorCb = cb;
      },
      removeListener() {}, on() {}, emit() {},
      end: () => {
        if (errorCb) errorCb(new Error('end stream error'));
      },
      destroy: jest.fn()
    };
    await expect(wireHandle.pipeResponse(res)).rejects.toThrow('end stream error');
  });

  test('endResponse settles if res emits close', async () => {
    const { spoolDir, manifest } = setupSpool(tempDir);
    const wireHandle = await openPreparedWire({ spoolDir, manifest, fs });
    let closeCb = null;
    const res = {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      status() { return this; },
      setHeader() {},
      write: jest.fn().mockReturnValue(true),
      once(event, cb) {
        if (event === 'close') closeCb = cb;
      },
      removeListener() {}, on() {}, emit() {},
      end: () => {
        if (closeCb) closeCb();
      }
    };
    await wireHandle.pipeResponse(res);
  });
});
