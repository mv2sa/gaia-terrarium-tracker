'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createQuarantine } = require('../lib/restore-encrypted-dataset-io');

test('quarantine stores an independent allowlisted stat snapshot and preserves read/flush/cleanup behavior', async () => {
  const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-stat-snapshot-'));
  fs.chmodSync(scratchParent, 0o700);
  let payloadWriteFd;
  const originalStats = [];
  let fsyncCalls = 0;
  const fsImpl = {
    ...fs,
    openSync(file, flags, ...args) {
      const fd = fs.openSync(file, flags, ...args);
      if (typeof file === 'string' && path.basename(file) === '000000') payloadWriteFd = fd;
      return fd;
    },
    fstatSync(fd) {
      const stat = fs.fstatSync(fd);
      if (fd === payloadWriteFd && originalStats.length < 2) originalStats.push(stat);
      return stat;
    },
    fsyncSync(fd) {
      fsyncCalls++;
      return fs.fsyncSync(fd);
    }
  };

  try {
    const quarantine = createQuarantine(scratchParent, fsImpl);
    const bytes = Buffer.from('small authenticated quarantine payload');
    const { item, fd } = quarantine.createFile();
    expect(Object.keys(item.stat).sort()).toEqual([
      'ctimeMs', 'dev', 'ino', 'mode', 'mtimeMs', 'nlink', 'size', 'uid'
    ]);
    expect(item.stat).not.toBe(originalStats[0]);
    const initialSnapshot = { ...item.stat };
    for (const field of Object.keys(initialSnapshot)) expect(item.stat[field]).toBe(originalStats[0][field]);
    originalStats[0].mode = 0;
    originalStats[0].size = -1;
    expect(item.stat).toEqual(initialSnapshot);
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
      expect(written).toBeGreaterThan(0);
      offset += written;
    }
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    quarantine.capture(item, fd, bytes.length, sha256);
    quarantine.closeFd(fd);

    expect(originalStats).toHaveLength(2);
    expect(Object.keys(item.stat).sort()).toEqual([
      'ctimeMs', 'dev', 'ino', 'mode', 'mtimeMs', 'nlink', 'size', 'uid'
    ]);
    expect(item.stat).not.toBe(originalStats[0]);
    expect(item.stat).not.toBe(originalStats[1]);
    for (const field of ['dev', 'ino', 'size', 'nlink', 'uid', 'mode', 'mtimeMs', 'ctimeMs']) {
      expect(item.stat[field]).toBe(originalStats[1][field]);
    }
    const snapshotBeforeMutation = { ...item.stat };

    originalStats[0].mode = 0;
    originalStats[0].size = -1;
    originalStats[0].atime?.setTime(0);
    originalStats[1].mode = 0;
    originalStats[1].mtimeMs = -1;
    originalStats[1].ctimeMs = -2;
    originalStats[1].mtime?.setTime(0);
    originalStats[1].privateExtra = 'must not be retained';
    expect(item.stat).toEqual(snapshotBeforeMutation);
    expect(Object.keys(item.stat).sort()).toEqual([
      'ctimeMs', 'dev', 'ino', 'mode', 'mtimeMs', 'nlink', 'size', 'uid'
    ]);

    expect(fsyncCalls).toBe(0);
    await quarantine.flushAll();
    expect(fsyncCalls).toBe(1);
    expect(quarantine.readBuffer(item)).toEqual(bytes);
    const stream = quarantine.openStream(item);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(bytes);
    expect(await quarantine.close()).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
    expect(fs.readdirSync(scratchParent)).toEqual([]);
  } finally {
    fs.rmSync(scratchParent, { recursive: true, force: true });
  }
});
