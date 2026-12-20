'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { once, EventEmitter } = require('events');
const net = require('net');
const mirror = require('../scripts/mirror-server');
const { readBundleManifest, hashFile } = require('../scripts/mirror-snapshot');
const { inspectSandboxCapabilities } = require('../scripts/mirror-sandbox');

function isSafeExternalParent(dirPath, repoRoot) {
  try {
    if (!dirPath || typeof dirPath !== 'string' || !fs.existsSync(dirPath)) return false;
    const resolved = path.resolve(dirPath);
    if (resolved === repoRoot || resolved.startsWith(repoRoot + path.sep)) return false;
    const home = os.homedir();
    if (home && (resolved === home || resolved.startsWith(home + path.sep))) return false;
    let curr = resolved;
    while (curr !== path.dirname(curr)) {
      if (fs.existsSync(curr)) {
        const st = fs.lstatSync(curr);
        if (st.isSymbolicLink()) return false;
        if (st.uid !== 0 && (!process.getuid || st.uid !== process.getuid())) return false;
        if ((st.mode & 0o022) && !(st.mode & 0o1000)) return false;
      }
      curr = path.dirname(curr);
    }
    const stat = fs.lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (fs.realpathSync(resolved) !== resolved) return false;
    if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) return false;
    if (stat.uid !== 0 && (!process.getuid || stat.uid !== process.getuid())) return false;
    try { fs.lstatSync(path.join(resolved, 'node_modules')); return false; }
    catch (e) { if (e.code !== 'ENOENT') return false; }
    return true;
  } catch {
    return false;
  }
}

function resolveExternalScratchParent(repoRoot) {
  const candidates = [process.env.EXTERNAL_SCRATCH_PARENT, process.env.TEST_SCRATCH_PARENT, '/tmp', '/var/tmp'].filter(Boolean);
  for (const candidate of candidates) {
    if (isSafeExternalParent(candidate, repoRoot)) {
      return candidate;
    }
  }
  throw new Error('EXTERNAL_SCRATCH_UNAVAILABLE: no safe root-owned sticky /tmp found outside checkout');
}

function createExternalTestDir(prefix) {
  const repoRoot = path.resolve(__dirname, '..');
  const parent = resolveExternalScratchParent(repoRoot);
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

describe('mirror fail-closed lifecycle and process ownership', () => {
  let base;
  let root;
  const children = [];
  beforeEach(() => {
    base = createExternalTestDir('m-srv-');
    root = path.join(base, 'mirror');
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  async function ownedPair() {
    const identities = [];
    for (let i = 0; i < 2; i++) {
      const token = crypto.randomUUID();
      const child = spawn(process.execPath, ['-e', "setInterval(() => {}, 1000); process.send('ready', () => process.disconnect());"], {
        env: { MIRROR_PROCESS_TOKEN: token }, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
      children.push(child);
      // Wait for the child to run its own code before checking its process identity.
      const [ready] = await within(Promise.race([once(child, 'message'), once(child, 'exit')]), 2000);
      expect(ready).toBe('ready');
      identities.push(mirror.identifyProcess(child.pid, token));
    }
    fs.mkdirSync(root, { mode: 0o700 });
    mirror.writeMirrorSentinel(root, { processes: identities, generation: crypto.randomUUID(), port: 3004 });
  }

  test('rejects mutable directories before creating/chmodding anything', async () => {
    fs.mkdirSync(root, { mode: 0o755 });
    const before = fs.statSync(root);
    await expect(mirror.startMirror({ mirrorRoot: root, sourceNotesDir: base })).rejects.toThrow('MUTABLE_SOURCE_REJECTED');
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.statSync(root).mode).toBe(before.mode);
  });

  test('missing or self-authored bundle never produces successful launch/reset', async () => {
    const bundle = path.join(base, 'bundle');
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ immutable: true, completed: true }));
    for (const operation of [mirror.startMirror, mirror.resetMirror, mirror.resetMirror]) {
      await expect(operation({ mirrorRoot: root, snapshotBundle: bundle })).rejects.toMatchObject({
        capabilities: { launchAllowed: false, immutableInputQualified: false, complete: false }
      });
    }
    expect(fs.existsSync(root)).toBe(false);
  });

  test('hostile ancestors and descendants remain untouched; no adoption', () => {
    fs.mkdirSync(root, { mode: 0o700 });
    const victim = path.join(base, 'victim');
    fs.mkdirSync(victim, { mode: 0o755 });
    fs.writeFileSync(path.join(victim, 'keep'), 'untouched');
    fs.symlinkSync(victim, path.join(root, 'notes'));
    expect(() => mirror.readAndVerifySentinel(root)).toThrow('FOREIGN_TARGET');
    expect(() => mirror.validateMirrorRootSecurity(path.join(root, 'notes', 'child'))).toThrow('ancestor link');
    expect(fs.statSync(victim).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(victim, 'keep'), 'utf8')).toBe('untouched');
  });

  test('sentinel rejects symlink/hardlink, permissive mode, and legacy schema', () => {
    fs.mkdirSync(root, { mode: 0o700 });
    const target = path.join(base, 'foreign');
    const sentinel = path.join(root, mirror.SENTINEL_FILE);
    fs.writeFileSync(target, '{}', { mode: 0o600 });
    fs.symlinkSync(target, sentinel);
    expect(() => mirror.readAndVerifySentinel(root)).toThrow('FOREIGN_TARGET');
    fs.unlinkSync(sentinel);
    fs.linkSync(target, sentinel);
    expect(() => mirror.readAndVerifySentinel(root)).toThrow('FOREIGN_TARGET');
    fs.unlinkSync(sentinel);
    fs.writeFileSync(sentinel, '{"version":1}', { mode: 0o644 });
    expect(() => mirror.readAndVerifySentinel(root)).toThrow('FOREIGN_TARGET');
    fs.chmodSync(sentinel, 0o600);
    expect(() => mirror.readAndVerifySentinel(root)).toThrow('FOREIGN_TARGET');
  });

  test('tracks and terminates BOTH real processes, preserving ownership evidence', async () => {
    await ownedPair();
    expect(mirror.readAndVerifySentinel(root).running).toBe(true);
    const results = await Promise.all([mirror.stopMirror({ mirrorRoot: root, graceMs: 100 }),
      mirror.stopMirror({ mirrorRoot: root, graceMs: 100 })]);
    expect(results.every(r => r.stopped && r.sentinelRetained)).toBe(true);
    expect(mirror.readAndVerifySentinel(root).running).toBe(false);
    expect(fs.existsSync(path.join(root, mirror.SENTINEL_FILE))).toBe(true);
  });

  test('failed termination retains sentinel and reports failure', async () => {
    await ownedPair();
    jest.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }); });
    await expect(mirror.stopMirror({ mirrorRoot: root, graceMs: 1 })).rejects.toThrow('TERMINATION_FAILED');
    expect(fs.existsSync(path.join(root, mirror.SENTINEL_FILE))).toBe(true);
    jest.restoreAllMocks();
  });

  test('foreign boot and process token reject before any signal; ownership retained', async () => {
    await ownedPair();
    const filename = path.join(root, mirror.SENTINEL_FILE);
    const original = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const signal = jest.spyOn(process, 'kill');
    for (const field of ['bootId', 'token']) {
      const changed = JSON.parse(JSON.stringify(original));
      changed.processes[0][field] = crypto.randomUUID();
      fs.writeFileSync(filename, JSON.stringify(changed));
      await expect(mirror.stopMirror({ mirrorRoot: root })).rejects.toThrow('FOREIGN_TARGET');
      expect(signal).not.toHaveBeenCalled();
      expect(fs.existsSync(filename)).toBe(true);
    }
    fs.writeFileSync(filename, JSON.stringify(original));
  });

  test('cross-process lifecycle lock is exclusive and never reclaimed/adopted', async () => {
    await ownedPair();
    const filename = path.join(root, '.mirror-lock');
    fs.writeFileSync(filename, 'foreign lock', { mode: 0o600 });
    const signal = jest.spyOn(process, 'kill');
    await expect(mirror.stopMirror({ mirrorRoot: root })).rejects.toThrow('LIFECYCLE_BUSY');
    expect(signal).not.toHaveBeenCalled();
    expect(fs.readFileSync(filename, 'utf8')).toBe('foreign lock');
    fs.unlinkSync(filename);
  });

  test('CLI rejects all old/direct source options and unknown flags', () => {
    for (const flag of ['--notes-dir=/live', '--source-notes=/live', '--source-authority=/live', '--unsafe=true']) {
      expect(() => mirror.parseCliArgs(['start', flag])).toThrow('UNSUPPORTED_OPTION');
    }
  });

  function syntheticBundle(name) {
    const bundle = path.join(base, name);
    fs.mkdirSync(bundle);
    fs.mkdirSync(path.join(bundle, 'notes'));
    fs.mkdirSync(path.join(bundle, 'cache'));
    fs.mkdirSync(path.join(bundle, 'installation'));
    fs.writeFileSync(path.join(bundle, 'notes/terrariums.json'), JSON.stringify({ terrariums: [
      { id: 'ambient', name: 'Room Reference', role: 'reference', has_sensors: false }
    ] }));
    fs.writeFileSync(path.join(bundle, 'cache/synthetic.json'), JSON.stringify({ name }));
    // Synthetic format metadata, NOT a fabricated restored job or live migration.
    fs.writeFileSync(path.join(bundle, 'installation/app-data-format.json'), JSON.stringify({
      schema_version: 1, app_data_format_version: 2, initialized_at: '2026-10-25T00:00:00.000Z',
      initialized_from: 'synthetic-test-only', migration_operation_id: crypto.randomUUID(), migration_plan_sha256: 'a'.repeat(64)
    }));
    const selection = ['notes/terrariums.json', 'cache/synthetic.json', 'installation/app-data-format.json'].map(relative => ({
      path: relative, size: fs.statSync(path.join(bundle, relative)).size,
      sha256: hashFile(path.join(bundle, relative), bundle)
    }));
    fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ version: 1, kind: 'notes-cache',
      provenance: { boundary: 'entire-artifact', artifactId: name, kind: 'synthetic-test-only' }, selection,
      omissions: ['authority-history', 'credentials', 'private-media'] }));
    return readBundleManifest(bundle);
  }

  async function unusedPort() {
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    return port;
  }

  async function releasedPort(port) {
    const listener = net.createServer();
    try {
      await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(port, '127.0.0.1', resolve); });
    } finally { if (listener.listening) await new Promise(resolve => listener.close(resolve)); }
  }

  function allDead(identities) {
    for (const identity of identities) expect(() => mirror.identifyProcess(identity.pid, identity.token)).toThrow('PROCESS_NOT_RUNNING');
  }

  function requireSandbox() {
    const capabilities = inspectSandboxCapabilities();
    if (!capabilities.bwrap.usable) throw new Error(`BWRAP_REQUIRED_FOR_RUNTIME_ISOLATION: ${capabilities.bwrap.reason}`);
  }

  function within(promise, milliseconds = 10000) {
    const deadline = AbortSignal.timeout(milliseconds);
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        deadline.removeEventListener('abort', expired);
        settle(value);
      };
      const expired = () => finish(reject, new Error('REGRESSION_DEADLINE_EXCEEDED'));
      deadline.addEventListener('abort', expired, { once: true });
      Promise.resolve(promise).then(value => finish(resolve, value), error => finish(reject, error));
    });
  }

  test('ready application crash tears down both owned children and releases the proxy TCP port', async () => {
    requireSandbox();
    const artifact = syntheticBundle('offline-crash');
    const controller = mirror.createMirrorController({ verifySnapshot: () => artifact });
    const port = await unusedPort();
    const signals = new EventEmitter();
    let result;
    try {
      result = await controller.startMirror({ mirrorRoot: root, snapshotBundle: artifact.root, port });
      await mirror.requestHealth({ host: '127.0.0.1', port }, result.sentinel.healthToken);
      const identities = [...result.sentinel.processes];
      const foreground = mirror.superviseMirror(result, { signalTarget: signals });
      process.kill(result.sentinel.applicationPid, 'SIGKILL');
      expect(await within(foreground)).toMatchObject({ stopped: true, unexpectedExit: true });
      allDead(identities);
      await releasedPort(port); // A leftover 502-serving proxy would fail this.
      expect(signals.listenerCount('SIGTERM')).toBe(0);
      expect(signals.listenerCount('SIGINT')).toBe(0);
      expect(mirror.readAndVerifySentinel(root).running).toBe(false);
    } finally { if (result) await controller.stopMirror({ mirrorRoot: root, graceMs: 100 }); }
  }, 30000);

  test('persistence failure after both children start cannot bypass in-memory teardown and reports both sanitized errors', async () => {
    requireSandbox();
    const artifact = syntheticBundle('offline-storage-fault');
    let failures = 0;
    const controller = mirror.createMirrorController({ verifySnapshot: () => artifact,
      persistControl: (control, write) => {
        if (control.processes.length === 3) {
          failures++;
          throw Object.assign(new Error('SECRET_STORAGE_DETAIL_MUST_NOT_ESCAPE'), { code: 'EIO' });
        }
        return write();
      } });
    const port = await unusedPort();
    let failure;
    try {
      await controller.startMirror({ mirrorRoot: root, snapshotBundle: artifact.root, port });
      throw new Error('EXPECTED_STORAGE_FAILURE');
    } catch (error) { failure = error; }
    try {
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failures).toBeGreaterThanOrEqual(2); // Launch write AND failure bookkeeping.
      expect(failure.errors).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 'launch', code: 'EIO' }),
        expect.objectContaining({ stage: 'bookkeeping', code: 'EIO' })
      ]));
      expect(failure.message).not.toContain('SECRET_STORAGE_DETAIL');
      expect(failure.ownership.control.processes).toHaveLength(3);
      // The on-disk record never acquired the proxy identity. Cleanup must not
      // read that stale record as its process inventory.
      expect(mirror.readAndVerifySentinel(root).sentinel.processes.length).toBeLessThan(3);
      allDead(failure.ownership.control.processes);
      expect(await failure.ownership.stop()).toMatchObject({ stopped: true, bookkeepingFailed: true });
      await releasedPort(port);
    } finally { await controller.stopMirror({ mirrorRoot: root, graceMs: 100 }); }
  }, 30000);

  test('controller error and late repeated signals converge on retained ownership after cleanup failure', async () => {
    requireSandbox();
    const artifact = syntheticBundle('offline-late-signal');
    const controller = mirror.createMirrorController({ verifySnapshot: () => artifact });
    const signals = new EventEmitter();
    const errors = new EventEmitter();
    const port = await unusedPort();
    let result;
    let failed;
    const cleanupFailed = new Promise(resolve => { failed = resolve; });
    let allowSignals = false;
    try {
      result = await controller.startMirror({ mirrorRoot: root, snapshotBundle: artifact.root, port });
      const identities = [...result.sentinel.processes];
      const realKill = process.kill;
      jest.spyOn(process, 'kill').mockImplementation((...args) => {
        if (!allowSignals) throw Object.assign(new Error('denied'), { code: 'EPERM' });
        return realKill(...args);
      });
      const foreground = mirror.superviseMirror(result, { signalTarget: signals, errorTargets: [errors], onFailure: failed });
      errors.emit('error', new Error('SYNTHETIC_CONTROLLER_FAILURE'));
      signals.emit('SIGTERM');
      signals.emit('SIGINT');
      expect(await within(cleanupFailed)).toMatchObject({ code: 'MIRROR_TERMINATION_FAILED' });
      expect(signals.listenerCount('SIGTERM')).toBe(1);
      expect(signals.listenerCount('SIGINT')).toBe(1);
      allowSignals = true;
      signals.emit('SIGTERM');
      signals.emit('SIGTERM');
      signals.emit('SIGINT');
      expect(await within(foreground)).toMatchObject({ stopped: true });
      allDead(identities);
      await releasedPort(port);
      expect(signals.listenerCount('SIGTERM')).toBe(0);
      expect(errors.listenerCount('error')).toBe(0);
    } finally {
      allowSignals = true;
      jest.restoreAllMocks();
      if (result) await controller.stopMirror({ mirrorRoot: root, graceMs: 100 });
    }
  }, 30000);

  test('near-limit generation history rejects reset before touching running processes and remains readable and stoppable', async () => {
    requireSandbox();
    await ownedPair();
    const artifact = syntheticBundle('offline-capacity');
    const controller = mirror.createMirrorController({ verifySnapshot: () => artifact });
    const filename = path.join(root, mirror.SENTINEL_FILE);
    const control = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const rootStat = fs.statSync(root);
    Object.assign(control, { phase: 'running', rootIdentity: { dev: String(rootStat.dev), ino: String(rootStat.ino) },
      generations: [], sourceDigest: artifact.digest, qualification: 'injected-programmatic-verifier',
      applicationPid: control.processes[0].pid, healthToken: control.processes[0].token });
    // Seed many proven-owned, empty/dead generations: no app startup is mocked,
    // and the two currently running identities remain real OS processes.
    for (;;) {
      const name = `generation-${crypto.randomUUID()}`;
      const directory = path.join(root, name);
      fs.mkdirSync(directory, { mode: 0o700 });
      const stat = fs.statSync(directory);
      control.generations.push({ name, identity: { dev: String(stat.dev), ino: String(stat.ino) } });
      if (Buffer.byteLength(JSON.stringify(control)) > mirror.MAX_SENTINEL_BYTES) {
        control.generations.pop();
        fs.rmdirSync(directory); // This harness created it and it is still empty.
        break;
      }
    }
    expect(control.generations.length).toBeGreaterThan(40);
    fs.writeFileSync(filename, mirror.serializeControl(control));
    const before = fs.readFileSync(filename);
    const entries = fs.readdirSync(root);
    const signal = jest.spyOn(process, 'kill');
    const oversized = { ...control, generations: [...control.generations, control.generations[0]] };
    expect(() => mirror.serializeControl(oversized)).toThrow('GENERATION_CAPACITY');
    await expect(controller.resetMirror({ mirrorRoot: root, snapshotBundle: artifact.root })).rejects.toThrow('GENERATION_CAPACITY');
    expect(signal).not.toHaveBeenCalled();
    expect(fs.readFileSync(filename)).toEqual(before);
    expect(fs.readdirSync(root)).toEqual(entries);
    expect(mirror.readAndVerifySentinel(root).running).toBe(true);
    expect(await controller.stopMirror({ mirrorRoot: root, graceMs: 100 })).toMatchObject({ stopped: true });
    expect(fs.statSync(filename).size).toBeLessThanOrEqual(mirror.MAX_SENTINEL_BYTES);
    expect(mirror.readAndVerifySentinel(root).running).toBe(false);
  });

  test('real full application: sandbox, health, owned proxy, fresh reset twice and termination', async () => {
    requireSandbox();
    const artifacts = new Map();
    for (const name of ['offline-one', 'offline-two', 'offline-three']) {
      const artifact = syntheticBundle(name);
      artifacts.set(artifact.root, artifact.digest);
    }
    // This test-only verifier admits only this harness's known synthetic bytes.
    // It does NOT certify production acquisition or use chmod as immutability.
    const controller = mirror.createMirrorController({ verifySnapshot: bundle => {
      const artifact = readBundleManifest(bundle);
      if (artifacts.get(bundle) !== artifact.digest) throw new Error('UNQUALIFIED_SYNTHETIC_ARTIFACT');
      return artifact;
    } });
    const port = await unusedPort();
    const options = { mirrorRoot: root, port, snapshotBundle: path.join(base, 'offline-one') };
    const generations = new Set();
    const instances = [];
    let previous;
    try {
      for (const [index, name] of ['offline-one', 'offline-two', 'offline-three'].entries()) {
        const result = await (index ? controller.resetMirror : controller.startMirror)({ ...options, snapshotBundle: path.join(base, name) });
        expect(result.ok).toBe(true);
        generations.add(result.generation);
        const check = mirror.readAndVerifySentinel(root);
        expect(check.running).toBe(true);
        expect(check.sentinel.processes.length).toBeGreaterThanOrEqual(2);
        expect(await mirror.statusMirror({ mirrorRoot: root })).toMatchObject({
          running: true, partial: false, qualification: 'injected-programmatic-verifier'
        });
        await mirror.requestHealth({ host: '127.0.0.1', port }, check.sentinel.healthToken);
        const state = path.join(root, `generation-${result.generation}`, 'state');
        expect(JSON.parse(fs.readFileSync(path.join(state, 'cache/synthetic.json')))).toEqual({ name });
        expect(fs.existsSync(path.join(state, 'notes/stale.json'))).toBe(false);
        expect(fs.readdirSync(path.join(state, 'sensor-authority'))).toEqual([]);
        expect(fs.existsSync(`/proc/${check.sentinel.applicationPid}/root/home`)).toBe(false);
        expect(fs.existsSync(`/proc/${check.sentinel.applicationPid}/root${base}`)).toBe(false);
        const environment = fs.readFileSync(`/proc/${check.sentinel.applicationPid}/environ`, 'utf8');
        expect(environment).not.toMatch(/JEST_WORKER_ID=|GAIA_RESTORED_JOB=|NODE_OPTIONS=/);
        const mounts = fs.readFileSync(`/proc/${check.sentinel.applicationPid}/mountinfo`, 'utf8').trim().split('\n').map(line => line.split(' '));
        for (const mountpoint of ['/', '/app', '/app/node_modules']) {
          expect(mounts.find(fields => fields[4] === mountpoint)[5].split(',')).toContain('ro');
        }
        expect(readBundleManifest(path.join(base, name)).digest).toBe(artifacts.get(path.join(base, name)));
        fs.writeFileSync(path.join(state, 'notes/stale.json'), 'must not survive reset');
        previous = { state, token: check.sentinel.healthToken };
        instances.push(previous);
      }
      expect(generations.size).toBe(3);
      expect(instances).toHaveLength(3);
      for (const retired of instances.slice(0, -1)) {
        await expect(mirror.requestHealth({ socketPath: path.join(retired.state, 'app.sock') }, retired.token)).rejects.toBeDefined();
      }
      const victim = path.join(base, 'untouched-victim');
      fs.mkdirSync(victim, { mode: 0o755 });
      fs.writeFileSync(path.join(victim, 'marker'), 'untouched');
      const hostile = path.join(previous.state, 'hostile-descendant');
      fs.symlinkSync(victim, hostile);
      try {
        const before = fs.readFileSync(path.join(root, mirror.SENTINEL_FILE), 'utf8');
        await expect(controller.resetMirror(options)).rejects.toThrow('FOREIGN_TARGET');
        expect(fs.readFileSync(path.join(root, mirror.SENTINEL_FILE), 'utf8')).toBe(before);
        expect(fs.statSync(victim).mode & 0o777).toBe(0o755);
        expect(fs.readFileSync(path.join(victim, 'marker'), 'utf8')).toBe('untouched');
      } finally { fs.unlinkSync(hostile); }
      const stopped = await controller.stopMirror({ mirrorRoot: root });
      expect(stopped.stopped).toBe(true);
      expect(mirror.readAndVerifySentinel(root).running).toBe(false);
      await expect(mirror.requestHealth({ host: '127.0.0.1', port }, previous.token)).rejects.toBeDefined();
    } catch (error) {
      const check = mirror.readAndVerifySentinel(root);
      const log = path.join(root, `generation-${check.sentinel.generation}`, 'state/server.log');
      throw new Error(`${error.message}\nSynthetic application log:\n${fs.readFileSync(log, 'utf8').slice(-8000)}`);
    } finally {
      if (fs.existsSync(path.join(root, mirror.SENTINEL_FILE))) await controller.stopMirror({ mirrorRoot: root, graceMs: 1000 });
    }
  }, 60000);

  test('full launch never reports success on an occupied proxy port', async () => {
    requireSandbox();
    const artifact = syntheticBundle('offline-occupied');
    const controller = mirror.createMirrorController({ verifySnapshot: () => artifact });
    const connections = new Set();
    const listener = net.createServer(socket => { connections.add(socket); socket.on('close', () => connections.delete(socket)); });
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    try {
      await expect(controller.startMirror({ mirrorRoot: root, port: listener.address().port,
        snapshotBundle: artifact.root })).rejects.toThrow('READINESS_FAILED');
      expect(mirror.readAndVerifySentinel(root).running).toBe(false);
      expect(fs.existsSync(path.join(root, mirror.SENTINEL_FILE))).toBe(true);
    } finally {
      for (const socket of connections) socket.destroy();
      await new Promise(resolve => listener.close(resolve));
      if (fs.existsSync(path.join(root, mirror.SENTINEL_FILE))) await controller.stopMirror({ mirrorRoot: root, graceMs: 1000 });
    }
  }, 30000);
});
