'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { openPreparedWire, publishPreparedArtifactAsync } = require('../lib/report-artifact-io');
const { encodeReportArtifact } = require('../lib/report-artifact-codec');
const { validReport } = require('./report-latest-fixture');

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

describe('prepared wire settlement boundaries', () => {
  let root, spoolDir, notesDir;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-wire-settlement-'));
    fs.chmodSync(root, 0o700);
    spoolDir = path.join(root, 'spool');
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(spoolDir, { mode: 0o700 });
    fs.mkdirSync(notesDir, { mode: 0o700 });
  });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  function prepare(reportId = 'wire-settlement', wireBytes) {
    const record = {
      contract_version: 'keeper-report-latest-v1', scope: { id: 'enclosure-a', kind: 'enclosure' },
      status: 'saved', saved_at: '2026-11-02T12:00:00.000Z', report: validReport('enclosure-a', 'enclosure')
    };
    if (reportId !== null) record.report_id = reportId;
    const artifact = encodeReportArtifact(record);
    const wire = wireBytes || Buffer.from(JSON.stringify(record));
    fs.writeFileSync(path.join(spoolDir, 'artifact.bin'), artifact, { mode: 0o600 });
    fs.writeFileSync(path.join(spoolDir, 'wire.json'), wire, { mode: 0o600 });
    return {
      scopeId: 'enclosure-a', reportId, savedAt: record.saved_at,
      artifact: { name: 'artifact.bin', size: artifact.length, sha256: digest(artifact) },
      wire: { name: 'wire.json', size: wire.length, sha256: digest(wire) }
    };
  }

  function response() {
    const res = new EventEmitter();
    res.destroyed = false;
    res.writableEnded = false;
    res.headersSent = false;
    res.status = () => res;
    res.setHeader = () => {};
    res.write = jest.fn(() => { res.headersSent = true; return true; });
    res.end = jest.fn(callback => { res.writableEnded = true; callback(); });
    res.destroy = jest.fn(() => { res.destroyed = true; res.emit('close'); });
    return res;
  }

  test('preserves accepted legacy nullable request identity in publication and wire verification', async () => {
    const manifest = prepare(null);
    const expectIdentity = { scopeId: manifest.scopeId, reportId: null };
    const wire = await openPreparedWire({ spoolDir, manifest, expect: expectIdentity, fs, path });
    try {
      const result = await publishPreparedArtifactAsync({
        fs, path, notesDir, spoolDir, manifest, expect: expectIdentity,
        segments: [manifest.scopeId, '.keeper-reports'], beforeCommit: () => {}
      });
      expect(result.status).toBe('saved');
      expect(result.report_id).toBeNull();
      await expect(openPreparedWire({
        spoolDir, manifest: { ...manifest, reportId: 'foreign-id' }, expect: expectIdentity, fs, path
      })).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    } finally { await wire.close(); }
  });

  test('concurrent close calls share actual OS closure and release the lease once', async () => {
    const manifest = prepare();
    const closeGate = deferred();
    let closes = 0;
    const injectedFs = { ...fs, promises: {
      ...fs.promises,
      async open(file, ...args) {
        const handle = await fs.promises.open(file, ...args);
        if (!String(file).endsWith('/wire.json')) return handle;
        return new Proxy(handle, { get(target, key) {
          if (key === 'close') return async () => { closes++; await closeGate.promise; await target.close(); };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      }
    } };
    const onClose = jest.fn();
    const wire = await openPreparedWire({ spoolDir, manifest, fs: injectedFs, path, onClose });
    const first = wire.close();
    const second = wire.close();
    try {
      expect(closes).toBe(1);
      expect(onClose).not.toHaveBeenCalled();
    } finally { closeGate.resolve(); await Promise.all([first, second]); }
    expect(closes).toBe(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('response close settles an end wait even when its end callback never fires', async () => {
    const manifest = prepare();
    const onClose = jest.fn();
    const wire = await openPreparedWire({ spoolDir, manifest, fs, path, onClose });
    const res = response();
    res.end.mockImplementation(() => { res.destroyed = true; res.emit('close'); });
    await wire.pipeResponse(res);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('error')).toBe(0);
  });

  test.each([
    { mode: 'callback failure', end: callback => callback(new Error('end failed')) },
    { mode: 'synchronous failure', end: () => { throw new Error('end failed'); } },
    { mode: 'error event', end: (callback, res) => res.emit('error', new Error('end failed')) }
  ])('settles and cleans listeners after response-end $mode', async ({ end }) => {
    const manifest = prepare();
    const onClose = jest.fn();
    const wire = await openPreparedWire({ spoolDir, manifest, fs, path, onClose });
    const res = response();
    res.end.mockImplementation(callback => end(callback, res));
    await expect(wire.pipeResponse(res)).rejects.toThrow('end failed');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('error')).toBe(0);
  });

  test.each([
    { mode: 'drain', ending: 1, write: res => queueMicrotask(() => res.emit('drain')) },
    { mode: 'disconnect', ending: 0, write: res => { res.destroyed = true; res.emit('close'); } },
    { mode: 'already ended', ending: 0, write: res => { res.writableEnded = true; } }
  ])('settles final-buffer backpressure through $mode', async ({ write, ending }) => {
    const manifest = prepare();
    const onClose = jest.fn();
    const wire = await openPreparedWire({ spoolDir, manifest, fs, path, onClose });
    const res = response();
    res.write.mockImplementation(() => { res.headersSent = true; write(res); return false; });
    await wire.pipeResponse(res);
    expect(res.end).toHaveBeenCalledTimes(ending);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('close')).toBe(0);
  });

  test('rejects a changed final descriptor before sending the final body bytes', async () => {
    const manifest = prepare();
    const onClose = jest.fn();
    const injectedFs = { ...fs, promises: { ...fs.promises, async open(file, ...args) {
      const handle = await fs.promises.open(file, ...args);
      if (!String(file).endsWith('/wire.json')) return handle;
      let stats = 0;
      return new Proxy(handle, { get(target, key) {
        if (key === 'stat') return async () => {
          const stat = await target.stat();
          stats++;
          return stats === 3 ? { ...stat, mtimeMs: stat.mtimeMs + 1 } : stat;
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } } };
    const wire = await openPreparedWire({ spoolDir, manifest, fs: injectedFs, path, onClose });
    const res = response();
    await expect(wire.pipeResponse(res)).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('closes the source artifact when destination acquisition fails before publication callback', async () => {
    const manifest = prepare();
    let artifactClose;
    const injectedFs = { ...fs, promises: { ...fs.promises, async open(file, ...args) {
      const handle = await fs.promises.open(file, ...args);
      if (!String(file).endsWith('/artifact.bin')) return handle;
      artifactClose = jest.fn(() => handle.close());
      return new Proxy(handle, { get(target, key) {
        if (key === 'close') return artifactClose;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    } } };
    await expect(publishPreparedArtifactAsync({
      fs: injectedFs, path, notesDir: path.join(root, 'missing'), spoolDir, manifest,
      expect: { scopeId: manifest.scopeId, reportId: manifest.reportId },
      segments: [manifest.scopeId, '.keeper-reports']
    })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(artifactClose).toHaveBeenCalledTimes(1);
  });

  test('changed wire bytes never complete the length-delimited response before final verification', async () => {
    const bytes = Buffer.from(JSON.stringify({ payload: 'a'.repeat(200000) }));
    const manifest = prepare('wire-settlement', bytes);
    const onClose = jest.fn();
    const wire = await openPreparedWire({ spoolDir, manifest, fs, path, onClose });
    const res = response();
    let sent = 0;
    res.write.mockImplementation(chunk => {
      res.headersSent = true;
      sent += chunk.length;
      const changed = Buffer.from(bytes);
      changed[changed.length - 3] = 'b'.charCodeAt(0);
      fs.writeFileSync(path.join(spoolDir, 'wire.json'), changed);
      return true;
    });
    await expect(wire.pipeResponse(res)).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
    expect(sent).toBeLessThan(bytes.length);
    expect(res.end).not.toHaveBeenCalled();
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test.each(['pending', 'destroyed', 'ended'])('explicit close settles an active %s response', async state => {
    const bytes = Buffer.from(JSON.stringify({ payload: 'a'.repeat(200000) }));
    const manifest = prepare('wire-settlement', bytes);
    const firstWrite = deferred();
    const res = response();
    const onClose = jest.fn();
    const wire = await openPreparedWire({ spoolDir, manifest, fs, path, onClose });
    res.write.mockImplementation(() => { res.headersSent = true; firstWrite.resolve(); return false; });
    const streaming = wire.pipeResponse(res);
    await firstWrite.promise;
    if (state === 'destroyed') res.destroyed = true;
    if (state === 'ended') res.writableEnded = true;
    const closing = wire.close();
    res.emit('close');
    await Promise.all([closing, streaming]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('close')).toBe(0);
  });
});
