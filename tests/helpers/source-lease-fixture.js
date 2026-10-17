'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const sourceLease = require('../../lib/source-lease');

const ROOT_NAMES = ['A', 'N', 'R', 'T'];
const SOURCE_MODULE = path.resolve(__dirname, '../../lib/source-lease.js');
const SOURCE_LEASE_CHILD = path.resolve(__dirname, 'source-lease-fixture.js');

if (process.argv.includes('--source-lease-hold')) {
  process.stdout.write('READY\n');
  setInterval(() => {}, 1000);
} else if (process.argv.includes('--source-lease-orphan')) {
  const lease = sourceLease.holdWriterSourceLease({
    sessionPath: process.env[sourceLease.LEASE_ENV.sessionPath],
    inheritedFd: Number(process.env[sourceLease.LEASE_ENV.inheritedFd])
  });
  const childOptions = sourceLease.sourceLeaseSpawnOptions(lease, {
    env: { ...process.env },
    stdio: ['ignore', 'ignore', 'ignore']
  });
  const child = spawn(process.execPath, [__filename, '--source-lease-hold'], {
    ...childOptions,
    detached: true
  });
  child.unref();
  process.stdout.write(`ORPHAN_PID:${child.pid}\n`, () => {
    lease.close();
    process.exit(0);
  });
}

function createSourceLeaseTestContext() {
  const fixtureRoots = new Set();
  const childProcesses = new Set();

  function makeSource({
    api = sourceLease,
    namedWriters = { node: { executable: 'node' }, ffmpeg: { executable: 'ffmpeg' } },
    spawnImpl
  } = {}) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-temporary-source-'));
    fs.chmodSync(base, 0o700);
    fixtureRoots.add(base);
    const workspace = api.createSourceWorkspace({ workspaceDir: path.join(base, 'workspace') });
    const session = api.createTemporarySourceSession({
      sessionDir: path.join(base, 'session'),
      roots: workspace.roots,
      namedWriters,
      ownedWorkspace: workspace,
      ...(spawnImpl ? { spawn: spawnImpl } : {})
    });
    return {
      api,
      base,
      workspace,
      session,
      roots: workspace.roots,
      sessionPath: session.sessionPath,
      anchorPath: path.join(path.dirname(session.sessionPath), sourceLease.SOURCE_ANCHOR_BASENAME)
    };
  }

  function expectCode(operation, code) {
    let caught;
    try { operation(); } catch (error) { caught = error; }
    if (!caught) throw new Error(`Expected ${code} but operation succeeded`);
    expect(caught).toMatchObject({ code });
  }

  async function expectRejectCode(operation, code) {
    await expect(operation).rejects.toMatchObject({ code });
  }

  async function waitForReady(child, expected = 'READY\n') {
    let timer;
    let output = '';
    let errorOutput = '';
    const ready = new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => {
        output += chunk.toString('utf8');
        if (output.includes(expected)) resolve(output);
      });
      child.stderr.on('data', chunk => { errorOutput += chunk.toString('utf8'); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`writer exited before readiness (${code}): ${output}${errorOutput}`)));
    });
    try {
      return await Promise.race([
        ready,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out waiting for writer readiness')), 5000); })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function stopChild(child) {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
    }
    childProcesses.delete(child);
  }

  async function cleanupFixtures() {
    for (const child of childProcesses) await stopChild(child);
    while (fixtureRoots.size) {
      const root = fixtureRoots.values().next().value;
      fixtureRoots.delete(root);
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {}
    }
  }

  function fsWith(overrides) {
    const injected = Object.create(fs);
    for (const [name, implementation] of Object.entries(overrides)) {
      Object.defineProperty(injected, name, { configurable: true, value: implementation });
    }
    return injected;
  }

  function mutableFs() {
    const overrides = {};
    const injected = Object.create(fs);
    for (const name of ['lstatSync', 'realpathSync', 'statfsSync', 'openSync', 'fstatSync', 'readFileSync', 'closeSync']) {
      Object.defineProperty(injected, name, {
        configurable: true,
        value: (...args) => (overrides[name] || fs[name].bind(fs))(...args)
      });
    }
    return { fs: injected, overrides };
  }

  function statWith(stat, overrides) {
    const modified = Object.create(stat);
    Object.assign(modified, overrides);
    return modified;
  }

  function makeWorkspace(api, base, name = 'workspace') {
    return api.createSourceWorkspace({ workspaceDir: path.join(base, name) });
  }

  function overwriteSessionRecord(source, mutate) {
    const record = JSON.parse(fs.readFileSync(source.sessionPath, 'utf8'));
    mutate(record);
    fs.writeFileSync(source.sessionPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    fs.chmodSync(source.sessionPath, 0o600);
  }

  function holdFromFixture(source, api = source.api) {
    const inheritedFd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
    try {
      return api.holdWriterSourceLease({ sessionPath: source.sessionPath, roots: source.roots, inheritedFd });
    } finally {
      fs.closeSync(inheritedFd);
    }
  }

  return {
    fixtureRoots,
    makeSource,
    expectCode,
    expectRejectCode,
    waitForReady,
    stopChild,
    cleanupFixtures,
    childProcesses,
    fsWith,
    mutableFs,
    statWith,
    makeWorkspace,
    overwriteSessionRecord,
    holdFromFixture
  };
}

module.exports = { ROOT_NAMES, SOURCE_MODULE, SOURCE_LEASE_CHILD, createSourceLeaseTestContext };
