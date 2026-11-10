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
    fs.chmodSync(cwd, 0o700);
    fs.mkdirSync(path.join(cwd, '.husky/_'), { recursive: true });
    fs.chmodSync(path.join(cwd, '.husky'), 0o700);
    fs.chmodSync(path.join(cwd, '.husky/_'), 0o700);
    fs.writeFileSync(path.join(cwd, '.husky/_/h'), fs.readFileSync(path.join(path.dirname(require.resolve('husky')), 'husky')), { mode: 0o600 });
    for (const name of ['pre-commit', 'pre-push']) {
      fs.writeFileSync(path.join(cwd, '.husky/_', name), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o700 });
      fs.writeFileSync(path.join(cwd, '.husky', name), `#!/bin/sh\nnode scripts/local-ci/${name === 'pre-commit' ? 'commit-checks' : 'pre-push'}.js\n`, { mode: 0o600 });
    }
    fs.mkdirSync(path.join(cwd, 'scripts/local-ci'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'scripts/delivery'), { recursive: true });
    fs.chmodSync(path.join(cwd, 'scripts'), 0o700);
    fs.chmodSync(path.join(cwd, 'scripts/local-ci'), 0o700);
    fs.chmodSync(path.join(cwd, 'scripts/delivery'), 0o700);
    fs.writeFileSync(path.join(cwd, 'scripts/local-ci/commit-checks.js'), 'module.exports = {};\n', { mode: 0o644 });
    fs.writeFileSync(path.join(cwd, 'scripts/local-ci/pre-push.js'), 'module.exports = {};\n', { mode: 0o644 });
    fs.writeFileSync(path.join(cwd, 'scripts/delivery/delivery-hook-entry.js'), 'module.exports = {};\n', { mode: 0o644 });
    options = { cwd, scratchParent: scratch, fsImpl: io, platform: 'linux', arch: 'x64', env: {},
      resolveGithubCli: jest.fn(() => ({ verify: () => '/usr/bin/gh' })),
      run: jest.fn((_, args) => args.includes('core.hooksPath') ? '.husky/_' : args.includes('-S') ? '["cpython",[3,14],false]' : path.join(cwd, '.git/ex02-toolset')),
      lookup: jest.fn(() => '/usr/bin/python3'), resolveToolset: jest.fn(() => ({ toolchainDigest: 'private', environment: { SECRET: 'DO_NOT_REPORT' } })),
      resourceObservers: {
        capacity: () => ({ disk: { freeBytes: 2 * 1024 ** 3 }, inodes: { freeInodes: 10000 } }),
        storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
        quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
        admission: () => ({ status: 'clear' })
      } };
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
  it('reports observable capacity separately from unknown storage and quota status', () => {
    options.resourceObservers = {
      capacity: () => ({ disk: { freeBytes: 2 * 1024 ** 3 }, inodes: { freeInodes: 10000 } }),
      storage: () => ({ status: 'unavailable', performanceClass: 'unknown' }),
      quota: () => ({ visibility: 'unavailable', status: 'unknown' }),
      admission: () => ({ status: 'clear' })
    };
    const report = inspectDoctor(options);
    expect(report.success).toBe(false);
    expect(report.checks.find(item => item.id === 'resource-readiness')).toMatchObject({ status: 'conditional',
      readiness: { status: 'conditional', disk: { status: 'sufficient' }, inodes: { status: 'sufficient' },
        storage: { performanceClass: 'unknown' }, quota: { status: 'unknown' }, admission: { status: 'clear' } } });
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
    const result = inspectDoctor(options);
    expect(result.checks.filter(item => item.status === 'blocked').map(item => item.id)).toEqual(['hooks', 'scratch']);
    const hooksCheck = result.checks.find(item => item.id === 'hooks');
    expect(hooksCheck.code).toBe('HOOK_MISSING');
    expect(hooksCheck.action).toContain('npm run delivery -- checkout prepare');
  });
  it.each([
    ['bridge', '.husky/_/h', 'HOOK_MODE_UNSAFE'],
    ['entry', 'scripts/delivery/delivery-hook-entry.js', 'HOOK_MODE_UNSAFE']
  ])('diagnoses group-writable %s parity through inspectDoctor', (_label, relPath, expectedCode) => {
    fs.chmodSync(path.join(cwd, relPath), 0o664);
    const result = inspectDoctor(options);
    const hooksCheck = result.checks.find(item => item.id === 'hooks');
    expect(hooksCheck).toMatchObject({
      status: 'blocked',
      code: expectedCode,
      action: expect.stringContaining('npm run delivery -- checkout prepare')
    });
  });
  it('diagnoses group-writable repository ancestor parity through inspectDoctor', () => {
    const nestedParent = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-ancestry-parent-'));
    fs.chmodSync(nestedParent, 0o775); // group-writable without sticky bit!
    const nestedCwd = path.join(nestedParent, 'repo');
    fs.mkdirSync(nestedCwd, { mode: 0o700 });
    const localOptions = { ...options, cwd: nestedCwd };
    try {
      const result = inspectDoctor(localOptions);
      const hooksCheck = result.checks.find(item => item.id === 'hooks');
      expect(hooksCheck).toMatchObject({
        status: 'blocked',
        code: 'HOOK_ANCESTRY_UNSAFE',
        action: expect.stringContaining('npm run delivery -- checkout prepare')
      });
    } finally {
      fs.rmSync(nestedParent, { recursive: true, force: true });
    }
  });
  it.each(['dependencies', 'writable'])('rejects an explicitly unsafe %s scratch ancestor', kind => {
    const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-scratch-parent-'));
    fs.chmodSync(scratchParent, 0o700);
    const isolatedScratch = path.join(scratchParent, 'sub-scratch');
    fs.mkdirSync(isolatedScratch, { mode: 0o700 });
    options.scratchParent = isolatedScratch;
    const io = options.fsImpl;
    const exists = io.existsSync, stat = io.lstatSync;
    io.existsSync = file => (kind === 'dependencies' && file === path.join(scratchParent, 'node_modules')) || exists(file);
    io.lstatSync = file => file === scratchParent && kind === 'writable' ?
      Object.assign(Object.create(stat(file)), { mode: 0o40777 }) : stat(file);
    try {
      expect(inspectDoctor(options).checks.filter(item => item.status === 'blocked').map(item => item.id)).toEqual(['scratch']);
    } finally {
      fs.rmSync(scratchParent, { recursive: true, force: true });
    }
  });
  it('blocks missing or untrusted GitHub CLI without executing a user script or leaking diagnostics', () => {
    options.resolveGithubCli.mockImplementation(() => { throw new Error('SECRET /private/shim'); });
    const result = inspectDoctor(options);
    expect(result.success).toBe(false);
    expect(result.checks.find(item => item.id === 'prerequisite:gh')).toMatchObject({ status: 'blocked', action: expect.stringContaining('/snap/bin/gh') });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|\/private\/shim/);
    expect(options.run.mock.calls.some(([binary]) => binary.includes('gh'))).toBe(false);
  });

  it.each(['bridge', 'shim'])('reports nonparticipating generated %s as a bounded wiring failure', kind => {
    const file = path.join(cwd, kind === 'bridge' ? '.husky/_/h' : '.husky/_/pre-push');
    const content = kind === 'bridge' ? '#!/bin/sh\nexit 0\n' : '#!/usr/bin/env sh\nexit 0\n. "$(dirname "$0")/h"\n';
    fs.writeFileSync(file, content);
    const report = inspectDoctor(options);
    expect(report.success).toBe(false);
    expect(report.checks.find(item => item.id === 'hooks')).toMatchObject({ status: 'blocked', code: 'HOOK_WIRING_INVALID' });
    expect(JSON.stringify(report)).not.toContain(cwd);
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
  });
});
