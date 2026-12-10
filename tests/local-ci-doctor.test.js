'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const { inspectDoctor } = require('../scripts/local-ci/doctor');
const { checkDockerClient, checkComposeRender } = require('../scripts/local-ci/compose-readiness');

describe('Compose host readiness', () => {
  const plugin = '/usr/local/lib/docker/cli-plugins/docker-compose';
  function hostFiles() {
    return {
      realpathSync: file => file,
      accessSync: jest.fn(),
      lstatSync(file) {
        if (file === '/nonexistent') return undefined;
        const isFile = file === '/usr/bin/docker' || file === plugin;
        return {
          uid: 0, mode: 0o755, isSymbolicLink: () => false,
          isDirectory: () => !isFile, isFile: () => isFile
        };
      }
    };
  }
  it('requires the same canonical Docker binary used by delivery tests', () => {
    const fsImpl = hostFiles();
    expect(() => checkDockerClient(fsImpl)).not.toThrow();
    fsImpl.realpathSync = () => '/usr/local/bin/docker';
    expect(() => checkDockerClient(fsImpl)).toThrow('/usr/bin/docker');
  });
  const model = () => ({ services: {
    default: { image: 'busybox', ports: [{ target: 3003, published: '3003', protocol: 'tcp', mode: 'ingress' }] },
    loopback: { image: 'busybox', ports: [{ target: 3003, published: '3003', protocol: 'tcp', mode: 'ingress', host_ip: '127.0.0.1' }] }
  } });
  it('renders default and loopback port bindings using only isolated system configuration', () => {
    const run = jest.fn(() => JSON.stringify(model()));
    checkComposeRender({ fsImpl: hostFiles(), run });
    expect(run).toHaveBeenCalledWith('/usr/bin/docker', ['compose', '--project-name', 'gaia-readiness',
      '--project-directory', '/', '--env-file', '/dev/null', '-f', '-', 'config', '--format', 'json'], {
      cwd: '/', env: { HOME: '/nonexistent', PATH: '/usr/bin:/bin', LC_ALL: 'C', GAIA_PROBE_BIND: '127.0.0.1' },
      input: expect.stringContaining('${GAIA_PROBE_UNSET:+[${GAIA_PROBE_UNSET:-}]:}${GAIA_PROBE_PORT:-3003}:${GAIA_PROBE_PORT:-3003}'),
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000, maxBuffer: 65536
    });
    expect(run.mock.calls[0][2].input).toContain('${GAIA_PROBE_BIND:+[${GAIA_PROBE_BIND:-}]:}${GAIA_PROBE_PORT:-3003}:${GAIA_PROBE_PORT:-3003}');
  });
  it.each([
    ['missing service', m => { delete m.services.default; }],
    ['missing image', m => { delete m.services.default.image; }],
    ['wrong image', m => { m.services.loopback.image = 'other'; }],
    ['missing ports', m => { delete m.services.loopback.ports; }],
    ['extra mapping', m => { m.services.default.ports.push({}); }],
    ['default host IP', m => { m.services.default.ports[0].host_ip = ''; }],
    ['wrong loopback', m => { m.services.loopback.ports[0].host_ip = '0.0.0.0'; }],
    ['wrong target', m => { m.services.default.ports[0].target = 3004; }],
    ['wrong published port', m => { m.services.loopback.ports[0].published = '3004'; }],
    ['wrong protocol', m => { m.services.default.ports[0].protocol = 'udp'; }],
    ['wrong mode', m => { m.services.loopback.ports[0].mode = 'host'; }]
  ])('rejects %s in the rendered model', (_label, mutate) => {
    const result = model();
    mutate(result);
    expect(() => checkComposeRender({ fsImpl: hostFiles(), run: () => JSON.stringify(result) })).toThrow('system-wide');
  });
});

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
      inspectDockerClient: jest.fn(), inspectComposePlugin: jest.fn(), inspectComposeRender: jest.fn(),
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
  it('reports unknown quota as advisory when mandatory storage and admission checks pass', () => {
    options.resourceObservers.quota = () => ({ visibility: 'mount-options', status: 'unknown' });
    const report = inspectDoctor(options);
    expect(report.success).toBe(true);
    expect(report.checks.find(item => item.id === 'resource-readiness')).toMatchObject({ status: 'conditional',
      action: expect.stringContaining('Quota'), readiness: { quota: { status: 'unknown' },
        storage: { performanceClass: 'solid-state' }, admission: { status: 'clear' } } });
  });
  it.each([['unavailable', 'unknown'], ['available', 'rotational']])('blocks %s scratch storage classified as %s', (status, performanceClass) => {
    options.resourceObservers.storage = () => ({ status, performanceClass });
    const report = inspectDoctor(options);
    expect(report.success).toBe(false);
    expect(report.checks.find(item => item.id === 'resource-readiness')).toMatchObject({ status: 'blocked',
      action: expect.stringContaining('SSD'), readiness: { storage: { status, performanceClass } } });
  });
  it('blocks competing validation even when scratch and quota are otherwise ready', () => {
    options.resourceObservers.admission = () => ({ status: 'active' });
    const report = inspectDoctor(options);
    expect(report.success).toBe(false);
    expect(report.checks.find(item => item.id === 'resource-readiness')).toMatchObject({ status: 'blocked',
      action: expect.stringContaining('wait'), readiness: { admission: { status: 'active' } } });
  });
  it('starts the public doctor before any third-party Node dependencies are installed', () => {
    execFileSync('/usr/bin/git', ['init', '--initial-branch=master', '--quiet', cwd]);
    const preloader = path.join(cwd, 'builtins-only.cjs');
    fs.writeFileSync(preloader, `const { isBuiltin, registerHooks } = require('node:module');
const { isAbsolute } = require('node:path');
registerHooks({ resolve(specifier, context, nextResolve) {
  if (!isBuiltin(specifier) && !isAbsolute(specifier) && !specifier.startsWith('.')) {
    throw new Error('Unexpected dependency during bootstrap: ' + specifier);
  }
  return nextResolve(specifier, context);
} });\n`);
    const cli = path.join(__dirname, '../scripts/delivery.js');
    const child = spawnSync(process.execPath, ['--require', preloader, cli, 'doctor', '--scratch-parent', scratch], {
      cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd, LC_ALL: 'C' }, encoding: 'utf8', timeout: 15000
    });
    expect(child.error).toBeUndefined();
    expect(child.stderr).toBe('');
    expect(child.status).toBe(1);
    expect(JSON.parse(child.stdout)).toMatchObject({ ok: false, readOnly: true, checks: expect.arrayContaining([
      expect.objectContaining({ id: 'toolset', status: 'blocked' })
    ]) });
  });
  it('distinguishes a noncanonical Docker client from an unusable system Compose plugin', () => {
    options.inspectDockerClient.mockImplementationOnce(() => { throw new Error('PRIVATE Docker path'); });
    options.inspectComposePlugin.mockImplementationOnce(() => { throw new Error('PRIVATE plugin path'); });
    const clientBlocked = inspectDoctor(options);
    expect(clientBlocked.checks).toContainEqual(expect.objectContaining({ id: 'prerequisite:docker',
      status: 'blocked', action: expect.stringContaining('/usr/bin/docker') }));
    expect(options.inspectComposeRender).not.toHaveBeenCalled();
    expect(clientBlocked.checks).toContainEqual(expect.objectContaining({ id: 'prerequisite:compose', status: 'blocked' }));
    options.inspectComposeRender.mockImplementationOnce(() => { throw new Error('PRIVATE Compose output'); });
    const composeBlocked = inspectDoctor(options);
    expect(composeBlocked.checks).toContainEqual(expect.objectContaining({ id: 'prerequisite:compose',
      status: 'blocked', action: expect.stringContaining('system-wide') }));
    expect(JSON.stringify([clientBlocked, composeBlocked])).not.toContain('PRIVATE');
  });
  it('reports missing commit identity without returning the identity or Git output', () => {
    const original = options.run.getMockImplementation();
    options.env = { LD_PRELOAD: 'PRIVATE', GIT_AUTHOR_NAME: 'Example' };
    options.run.mockImplementation((bin, args, opts) => {
      if (args.includes('GIT_COMMITTER_IDENT')) throw new Error('PRIVATE git output');
      return original(bin, args, opts);
    });
    const report = inspectDoctor(options);
    expect(report.checks).toContainEqual(expect.objectContaining({ id: 'git-identity', status: 'blocked' }));
    const [, , gitOptions] = options.run.mock.calls.find(([, args]) => args.includes('GIT_AUTHOR_IDENT'));
    expect(gitOptions.env).toMatchObject({ GIT_AUTHOR_NAME: 'Example' });
    expect(gitOptions.env).not.toHaveProperty('LD_PRELOAD');
    expect(JSON.stringify(report)).not.toContain('PRIVATE');
  });
  it('checks the prepared Node ancestry in addition to the current shell Node', () => {
    const parent = path.join(cwd, '.git');
    const bin = path.join(parent, 'ex02-toolset/node/bin');
    fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
    fs.chmodSync(parent, 0o775);
    fs.writeFileSync(path.join(bin, 'node'), '', { mode: 0o700 });
    expect(inspectDoctor(options).checks).toContainEqual(expect.objectContaining({ id: 'hooks',
      status: 'blocked', code: 'HOOK_ANCESTRY_UNSAFE' }));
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
    expect(hooksCheck.action).toContain('.husky/_');
    expect(hooksCheck.action).toContain('fresh linked worktrees');
    expect(JSON.stringify(result)).not.toContain(cwd);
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
      expect(hooksCheck.action).toContain('umask 022');
      expect(hooksCheck.action).toContain('chmod -R go-w');
      expect(JSON.stringify(result)).not.toContain(nestedParent);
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
