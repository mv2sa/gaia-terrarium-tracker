'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveMediaPython } = require('../lib/media-python-executable');

describe('media Python startup selection', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-python-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  test('keeps a venv symlink executable path instead of canonicalizing to the system interpreter', () => {
    const base = path.join(root, 'base'), selected = path.join(root, 'python3');
    fs.writeFileSync(base, 'fixture', { mode: 0o700 }); fs.symlinkSync(base, selected);
    expect(resolveMediaPython({ python: selected, startupPath: 'ignored-relative' })).toBe(selected);
    expect(resolveMediaPython({ startupPath: root })).toBe(selected);
  });
  test('searches trusted directories in order while rejecting nonexecutables/directories', () => {
    for (const name of ['first', 'second', 'third']) fs.mkdirSync(path.join(root, name));
    fs.mkdirSync(path.join(root, 'first/python3'));
    fs.writeFileSync(path.join(root, 'second/python3'), 'fixture', { mode: 0o600 });
    fs.writeFileSync(path.join(root, 'third/python3'), 'fixture', { mode: 0o700 });
    expect(resolveMediaPython({ startupPath: ['missing', 'first', 'second', 'third'].map(name => path.join(root, name)).join(':') })).toBe(path.join(root, 'third/python3'));
  });
  test.each(['', '../python', 'python\\child', 'python\n', null])('rejects invalid command %j', python => {
    expect(() => resolveMediaPython({ python, startupPath: root })).toThrow();
  });
  test.each(['', '.:/usr/bin', null])('rejects unsafe startup path %j', startupPath => {
    expect(() => resolveMediaPython({ startupPath })).toThrow(/absolute directories/);
  });
  test('does not fall back from an explicit missing executable and propagates infrastructure faults', () => {
    expect(() => resolveMediaPython({ python: path.join(root, 'missing') })).toThrow(/unavailable/);
    expect(() => resolveMediaPython({ startupPath: root, fsImpl: { statSync() { throw Object.assign(new Error('I/O failure'), { code: 'EIO' }); } } })).toThrow('I/O failure');
    expect(() => resolveMediaPython({ startupPath: path.join(root, 'missing/child') })).toThrow(/unavailable/);
  });
});
