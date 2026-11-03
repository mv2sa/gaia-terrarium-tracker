'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createJobSpool, createExclusiveSpoolFile, cleanupJobSpool } = require('../lib/report-executor/spool');

describe('owned report spool boundaries', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-spool-boundary-')); fs.chmodSync(root, 0o700); });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test('refuses a directory created with an unsafe ownership observation', () => {
    const injectedFs = { ...fs, lstatSync: file => {
      const stat = fs.lstatSync(file);
      return { ...stat, isDirectory: () => true, isSymbolicLink: () => false, uid: stat.uid + 1 };
    } };
    expect(() => createJobSpool({ spoolRoot: root, jobId: 'job-a', fs: injectedFs, path }))
      .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
  });

  test('retains the exclusive and no-follow contract when nonblock is unavailable', () => {
    const fd = createExclusiveSpoolFile({ jobDir: root, fileName: 'wire.json', fs: {
      ...fs, constants: { ...fs.constants, O_NONBLOCK: 0 }
    }, path });
    fs.closeSync(fd);
    expect(fs.lstatSync(path.join(root, 'wire.json')).mode & 0o777).toBe(0o600);
  });

  test.each([undefined, null, 2])('missing cleanup path %s cannot select a directory implicitly', jobDir => {
    const io = { lstatSync: jest.fn() };
    cleanupJobSpool({ jobDir, fs: io, path });
    expect(io.lstatSync).not.toHaveBeenCalled();
  });

  test('cleanup never follows a substituted directory symlink', () => {
    const owned = path.join(root, 'owned');
    const foreign = path.join(root, 'foreign');
    fs.mkdirSync(foreign, { mode: 0o700 });
    fs.writeFileSync(path.join(foreign, 'wire.json'), 'foreign');
    fs.symlinkSync(foreign, owned);
    cleanupJobSpool({ jobDir: owned, fs, path });
    expect(fs.readFileSync(path.join(foreign, 'wire.json'), 'utf8')).toBe('foreign');
    expect(fs.lstatSync(owned).isSymbolicLink()).toBe(true);
  });

  test('explicit created-file cleanup can use an injected owned directory without inode expectations', () => {
    const spool = createJobSpool({ spoolRoot: root, jobId: 'job-a', fs, path });
    fs.writeFileSync(path.join(spool.jobDir, 'wire.json'), 'owned');
    fs.writeFileSync(path.join(spool.jobDir, 'unrelated.txt'), 'foreign');
    cleanupJobSpool({ jobDir: spool.jobDir, createdFiles: ['wire.json'], fs, path });
    expect(fs.existsSync(path.join(spool.jobDir, 'wire.json'))).toBe(false);
    expect(fs.readFileSync(path.join(spool.jobDir, 'unrelated.txt'), 'utf8')).toBe('foreign');
  });

  test('an empty created list uses fixed owned names and tolerates the directory disappearing first', () => {
    const spool = createJobSpool({ spoolRoot: root, jobId: 'job-a', fs, path });
    cleanupJobSpool({ jobDir: spool.jobDir, createdFiles: [], fs: {
      ...fs, existsSync: () => false
    }, path });
    expect(fs.existsSync(spool.jobDir)).toBe(true);
  });
});
