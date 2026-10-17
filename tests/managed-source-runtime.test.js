'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  resolveManagedSourceLease,
  createLeaseAwareSpawn
} = require('../lib/server-wiring/managed-source-group');
const {
  createSourceWorkspace,
  createTemporarySourceSession,
  withCoherentSourceCut,
  LEASE_ENV,
  SOURCE_ANCHOR_BASENAME
} = require('../lib/source-lease');

describe('managed-source-runtime', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-source-runtime-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function createSource() {
    const workspace = createSourceWorkspace({ workspaceDir: path.join(tmpRoot, 'workspace') });
    const session = createTemporarySourceSession({
      sessionDir: path.join(tmpRoot, 'temporary-session'),
      roots: workspace.roots,
      namedWriters: { node: { executable: 'node' }, ffmpeg: { executable: 'ffmpeg' } },
      ownedWorkspace: workspace
    });
    return {
      workspace,
      session,
      roots: workspace.roots,
      sessionPath: session.sessionPath,
      notesDir: workspace.roots.N,
      runtimeConstants: {
        RESIDENT_PROFILE_AUTHORITY_DIR: workspace.roots.R,
        TIMELAPSE_DIR: workspace.roots.T
      },
      env: { SENSOR_AUTHORITY_DIR: workspace.roots.A },
      anchorPath: path.join(path.dirname(session.sessionPath), SOURCE_ANCHOR_BASENAME)
    };
  }

  function sessionEnvironment(source, fd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY)) {
    return {
      [LEASE_ENV.sessionPath]: source.sessionPath,
      [LEASE_ENV.required]: '1',
      [LEASE_ENV.inheritedFd]: String(fd)
    };
  }

  test('missing explicit session variables retain legacy behavior despite historical N marker files', () => {
    const source = createSource();
    fs.writeFileSync(path.join(source.roots.N, '.gaia-managed-source.json'), '{}\n');
    fs.writeFileSync(path.join(source.roots.N, '.gaia-source.lease'), 'historical\n');
    const mockSpawn = jest.fn();
    const result = resolveManagedSourceLease({ env: {}, baseSpawn: mockSpawn });
    expect(result).toEqual({ enabled: false, lease: null, spawn: mockSpawn, roots: null });
    expect(() => resolveManagedSourceLease()).not.toThrow();
  });

  test('required, inherited, or session metadata without the complete explicit triplet fails closed', () => {
    const mockSpawn = jest.fn();
    for (const env of [
      { [LEASE_ENV.required]: '1' },
      { [LEASE_ENV.sessionPath]: '/tmp/session' },
      { [LEASE_ENV.inheritedFd]: '3' },
      { [LEASE_ENV.sessionPath]: '/tmp/session', [LEASE_ENV.required]: '0', [LEASE_ENV.inheritedFd]: '3' },
      { [LEASE_ENV.sessionPath]: '/tmp/session', [LEASE_ENV.required]: '1', [LEASE_ENV.inheritedFd]: 'nope' }
    ]) {
      expect(() => resolveManagedSourceLease({ env, baseSpawn: mockSpawn }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_LEASE_SESSION_REQUIRED' }));
    }
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(() => resolveManagedSourceLease({
      env: {
        [LEASE_ENV.sessionPath]: '/tmp/session',
        [LEASE_ENV.required]: '1',
        [LEASE_ENV.inheritedFd]: '3'
      },
      baseSpawn: mockSpawn
    })).toThrow(expect.objectContaining({ code: 'SOURCE_LEASE_ROOTS_REQUIRED' }));
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  test('explicit live session metadata acquires shared ownership and wraps child spawns', async () => {
    const source = createSource();
    const inheritedFd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
    const mockSpawn = jest.fn();
    const result = resolveManagedSourceLease({
      notesDir: source.notesDir,
      runtimeConstants: source.runtimeConstants,
      env: { ...source.env, ...sessionEnvironment(source, inheritedFd) },
      baseSpawn: mockSpawn
    });
    expect(result.enabled).toBe(true);
    expect(result.lease).toBeDefined();
    expect(result.roots).toEqual(source.roots);
    expect(result.spawn).not.toBe(mockSpawn);
    await expect(withCoherentSourceCut({ session: source.session }, async () => 'unsafe'))
      .rejects.toMatchObject({ code: 'SOURCE_LEASE_BUSY' });

    result.spawn('ffmpeg', ['-i', 'input.jpg'], { env: { CUSTOM: '1' }, stdio: ['pipe', 'pipe', 'ignore'] });
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const childOptions = mockSpawn.mock.calls[0][2];
    expect(mockSpawn.mock.calls[0][0]).toBe('ffmpeg');
    expect(mockSpawn.mock.calls[0][1]).toEqual(['-i', 'input.jpg']);
    expect(childOptions.env).toMatchObject({
      CUSTOM: '1',
      [LEASE_ENV.sessionPath]: source.sessionPath,
      [LEASE_ENV.required]: '1',
      [LEASE_ENV.inheritedFd]: '3'
    });
    expect(childOptions.stdio).toEqual(['pipe', 'pipe', 'ignore', expect.any(Number)]);
    result.lease.close();
    fs.closeSync(inheritedFd);
    await expect(withCoherentSourceCut({ session: source.session }, async () => 'released')).resolves.toBe('released');
  });

  test('session metadata is bound to the exact configured N, R, T and A source roots', () => {
    const source = createSource();
    const fd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
    const alternate = Object.fromEntries(['N', 'R', 'T', 'A'].map(name => {
      const directory = path.join(tmpRoot, `alternate-${name}`);
      fs.mkdirSync(directory, { mode: 0o700 });
      fs.chmodSync(directory, 0o700);
      return [name, directory];
    }));
    const spawn = jest.fn();
    const attempts = [
      { notesDir: alternate.N },
      { runtimeConstants: { ...source.runtimeConstants, RESIDENT_PROFILE_AUTHORITY_DIR: alternate.R } },
      { runtimeConstants: { ...source.runtimeConstants, TIMELAPSE_DIR: alternate.T } },
      { env: { ...source.env, SENSOR_AUTHORITY_DIR: alternate.A } }
    ];
    for (const overrides of attempts) {
      expect(() => resolveManagedSourceLease({
        notesDir: source.notesDir,
        runtimeConstants: source.runtimeConstants,
        env: { ...source.env, ...sessionEnvironment(source, fd) },
        pathImpl: path,
        baseSpawn: spawn,
        ...overrides,
        ...(overrides.env ? { env: { ...overrides.env, ...sessionEnvironment(source, fd) } } : {})
      })).toThrow(expect.objectContaining({ code: 'SOURCE_LEASE_ROOT_MISMATCH' }));
    }
    expect(spawn).not.toHaveBeenCalled();
    fs.closeSync(fd);
  });

  test('server restart/lease acquisition is BUSY during capture and succeeds after the cut releases', async () => {
    const source = createSource();
    const inheritedFd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
    let acquired = false;
    await withCoherentSourceCut({ session: source.session }, async () => {
      expect(() => resolveManagedSourceLease({
        notesDir: source.notesDir,
        runtimeConstants: source.runtimeConstants,
        env: { ...source.env, ...sessionEnvironment(source, inheritedFd) }
      }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_LEASE_BUSY' }));
      expect(acquired).toBe(false);
    });
    const restarted = resolveManagedSourceLease({
      notesDir: source.notesDir,
      runtimeConstants: source.runtimeConstants,
      env: { ...source.env, ...sessionEnvironment(source, inheritedFd) }
    });
    acquired = true;
    expect(restarted.enabled).toBe(true);
    restarted.lease.close();
    fs.closeSync(inheritedFd);
  });

  test('invalid and abandoned on-disk references fail before a writer context is returned', () => {
    const source = createSource();
    const fd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
    expect(() => resolveManagedSourceLease({
      notesDir: source.notesDir,
      runtimeConstants: source.runtimeConstants,
      env: {
      ...sessionEnvironment(source, fd), [LEASE_ENV.sessionPath]: path.join(tmpRoot, 'missing-session', 'session.json')
      }
    })).toThrow(expect.objectContaining({ code: 'SOURCE_LEASE_SESSION_REQUIRED' }));
    source.session.close();
    expect(() => resolveManagedSourceLease({
      notesDir: source.notesDir,
      runtimeConstants: source.runtimeConstants,
      env: { ...source.env, ...sessionEnvironment(source, fd) }
    }))
      .toThrow(expect.objectContaining({ code: 'SOURCE_LEASE_SESSION_REQUIRED' }));
    fs.closeSync(fd);
  });

  test('createLeaseAwareSpawn keeps a null lease transparent and supports two-argument calls', () => {
    const mockSpawn = jest.fn();
    expect(createLeaseAwareSpawn(mockSpawn, null)).toBe(mockSpawn);
    const source = createSource();
    const fd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
    const runtime = resolveManagedSourceLease({
      notesDir: source.notesDir,
      runtimeConstants: source.runtimeConstants,
      env: { ...source.env, ...sessionEnvironment(source, fd) },
      baseSpawn: mockSpawn
    });
    const wrapped = createLeaseAwareSpawn(mockSpawn, runtime.lease);
    wrapped('ffmpeg', { stdio: 'ignore' });
    wrapped('node', ['worker.js']);
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn.mock.calls[0][1]).toEqual([]);
    expect(mockSpawn.mock.calls[0][2].stdio.slice(0, 4)).toEqual(['ignore', 'ignore', 'ignore', expect.any(Number)]);
    expect(mockSpawn.mock.calls[1][1]).toEqual(['worker.js']);
    expect(mockSpawn.mock.calls[1][2].env[LEASE_ENV.required]).toBe('1');
    runtime.lease.close();
    fs.closeSync(fd);
  });
});
