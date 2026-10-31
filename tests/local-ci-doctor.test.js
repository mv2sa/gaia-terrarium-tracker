'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { inspectDoctor } = require('../scripts/local-ci/doctor');

describe('read-only delivery doctor', () => {
  let cwd, scratch, options;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-checkout-'));
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-scratch-'));
    // Model a standalone scratch parent even when the gate places TMPDIR inside
    // its npm checkout. Keep the fixture's own unsafe-ancestry case observable.
    const io = Object.create(fs);
    io.existsSync = file => path.basename(file) === 'node_modules' && path.dirname(file) !== scratch ? false : fs.existsSync(file);
    io.lstatSync = file => {
      const stat = fs.lstatSync(file);
      return file !== scratch && scratch.startsWith(file.endsWith(path.sep) ? file : file + path.sep) ?
        Object.assign(Object.create(stat), { mode: stat.mode & ~0o022 }) : stat;
    };
    fs.mkdirSync(path.join(cwd, '.husky/_'), { recursive: true });
    for (const name of ['pre-commit', 'pre-push']) {
      fs.writeFileSync(path.join(cwd, '.husky/_', name), '#!/bin/sh\n', { mode: 0o700 });
      fs.writeFileSync(path.join(cwd, '.husky', name), `node scripts/local-ci/${name === 'pre-commit' ? 'commit-checks' : 'pre-push'}.js`);
    }
    options = { cwd, scratchParent: scratch, fsImpl: io, platform: 'linux', arch: 'x64', env: {},
      resolveGithubCli: jest.fn(() => ({ verify: () => '/usr/bin/gh' })),
      run: jest.fn((_, args) => args.includes('core.hooksPath') ? '.husky/_' : args.includes('-S') ? '["cpython",[3,14],false]' : path.join(cwd, '.git/ex02-toolset')),
      lookup: jest.fn(() => '/usr/bin/python3'), resolveToolset: jest.fn(() => ({ toolchainDigest: 'private', environment: { SECRET: 'DO_NOT_REPORT' } })) };
  });
  afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(scratch, { recursive: true, force: true }); });
  it('reuses the strict resolver with read-only policy and changes no filesystem state', () => {
    const writes = ['mkdirSync', 'mkdtempSync', 'writeFileSync', 'renameSync', 'chmodSync', 'rmSync'].map(name => jest.spyOn(fs, name));
    try {
      const result = inspectDoctor(options);
      expect(result.checks.filter(item => item.status === 'blocked')).toEqual([]);
      expect(result.success).toBe(true);
      expect(options.resolveToolset).toHaveBeenCalledWith(expect.objectContaining({ cwd, readOnly: true }));
      expect(JSON.stringify(result)).not.toContain('DO_NOT_REPORT');
      for (const spy of writes) expect(spy).not.toHaveBeenCalled();
    } finally { writes.forEach(spy => spy.mockRestore()); }
  });
  it('reports independent actionable failures without raw errors, paths or environment values', () => {
    options.platform = 'darwin'; options.env.HUSKY = '0'; options.scratchParent = cwd;
    options.lookup.mockImplementation(() => { throw new Error('SECRET prerequisite'); });
    options.resolveToolset.mockImplementation(() => { throw new Error('SECRET toolset /private/path'); });
    const result = inspectDoctor(options);
    expect(result.success).toBe(false);
    expect(result.checks.filter(item => item.status === 'blocked').map(item => item.id)).toEqual(expect.arrayContaining(['platform', 'hooks', 'scratch', 'toolset', 'prerequisite:python3']));
    for (const check of result.checks.filter(item => item.status === 'blocked')) expect(check.action).toEqual(expect.any(String));
    expect(JSON.stringify(result)).not.toMatch(/SECRET|\/private\/path/);
  });
  it('diagnoses missing shims and unsafe scratch ancestry without installing hooks', () => {
    fs.unlinkSync(path.join(cwd, '.husky/_/pre-push'));
    fs.mkdirSync(path.join(scratch, 'node_modules'));
    expect(inspectDoctor(options).checks.filter(item => item.status === 'blocked').map(item => item.id)).toEqual(['hooks', 'scratch']);
  });
  it.each(['dependencies', 'writable'])('rejects an explicitly unsafe %s scratch ancestor', kind => {
    const parent = path.dirname(scratch), io = options.fsImpl;
    const exists = io.existsSync, stat = io.lstatSync;
    io.existsSync = file => (kind === 'dependencies' && file === path.join(parent, 'node_modules')) || exists(file);
    io.lstatSync = file => file === parent && kind === 'writable' ?
      Object.assign(Object.create(stat(file)), { mode: 0o40777 }) : stat(file);
    expect(inspectDoctor(options).checks.filter(item => item.status === 'blocked').map(item => item.id)).toEqual(['scratch']);
  });
  it('blocks missing or untrusted GitHub CLI without executing a user script or leaking diagnostics', () => {
    options.resolveGithubCli.mockImplementation(() => { throw new Error('SECRET /private/shim'); });
    const result = inspectDoctor(options);
    expect(result.success).toBe(false);
    expect(result.checks.find(item => item.id === 'prerequisite:gh')).toMatchObject({ status: 'blocked', action: expect.stringContaining('/snap/bin/gh') });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|\/private\/shim/);
    expect(options.run.mock.calls.some(([binary]) => binary.includes('gh'))).toBe(false);
  });
});
