'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { main } = require('../../tools/offline-restore/cli');
const { custody } = require('../../tools/offline-restore/custody');
const { inspect } = require('../../tools/offline-restore/retire');

const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const read = file => JSON.parse(fs.readFileSync(file));
const pin = file => {
  const s = fs.statSync(file, { bigint: true });
  return { inode: String(s.ino), birth: String(s.birthtimeNs) };
};

// Only the synthetic rescue kernel needs a block device. Keep the underlying
// filesystem, file identities and the original server's camera device intact.
function rescueDevice(device) {
  const major = (device >> 8n & 0xfffn) | (device >> 32n & 0xfffff000n);
  return major === 0n ? device | 0x800n : device;
}

function rescue(mount, boot = mount) {
  const control = path.join(boot, 'run/gaia-rescue');
  const proc = path.join(boot, 'proc');
  const device = rescueDevice(fs.statSync(mount, { bigint: true }).dev);
  const major = (device >> 8n & 0xfffn) | (device >> 32n & 0xfffff000n);
  const minor = (device & 255n) | (device >> 12n & 0xffffff00n);
  fs.mkdirSync(control, { recursive: true, mode: 0o750 });
  for (const dir of ['1', '2', 'self', String(process.pid)]) fs.mkdirSync(path.join(proc, dir), { recursive: true });
  fs.writeFileSync(path.join(proc, 'cmdline'), 'root=/dev/example init=/bin/sh');
  fs.writeFileSync(path.join(proc, '1/comm'), 'sh\n');
  fs.writeFileSync(path.join(proc, '2/stat'), '2 (kthreadd) S 0 0 0 0 0 2097216 0');
  const mountinfo = path.join(proc, 'self/mountinfo');
  fs.writeFileSync(mountinfo, '3 1 0:3 / /proc rw,nosuid,nodev,noexec - proc proc rw\n' +
    `12 1 ${major}:${minor} / ${mount} rw,nodev,nosuid,noexec,noatime - ext4 /dev/example rw\n`);
  return { system: rescueSystem(mount, control, proc, process.pid), mountinfo, proc, control };
}

function rescueSystem(mount, control, proc, pid) {
  const local = file => file.replace(/^\/proc(?=\/|$)/, proc);
  const original = fs.lstatSync(mount, { bigint: true }).dev;
  return {
    mount, control,
    process: { platform: 'linux', ppid: 1, pid, getuid: process.getuid,
      geteuid: process.geteuid, getgid: process.getgid, getegid: process.getegid, getgroups: () => [process.getgid()] },
    fs: {
      ...fs,
      openSync: (file, flags) => fs.openSync(local(file), flags),
      readlinkSync: file => file === '/proc/self/ns/pid' && 'pid:[4026531836]',
      readdirSync: file => fs.readdirSync(local(file)),
      lstatSync(file, options) {
        const s = fs.lstatSync(file, options);
        const bigint = typeof s.dev === 'bigint';
        if (file === mount || file.startsWith(mount + '/')) {
          if (BigInt(s.dev) !== original) throw new Error('Mixed fixture devices');
          s.dev = bigint ? rescueDevice(original) : Number(rescueDevice(original));
        }
        if (file === mount || file === path.dirname(control) || file.startsWith(path.dirname(control) + '/')) s.uid = bigint ? 0n : 0;
        return s;
      }
    }
  };
}

function offlineCase({ mount, notes, stage, state, ids, repairIds = ids, job, archive, preimages, mode = 'additive', history }) {
  const { system, control, proc, mountinfo } = rescue(mount, history?.boot);
  const operation = randomBytes(32).toString('hex');
  const evidence = path.join(mount, `.gaia-retirement-${operation}`);
  fs.mkdirSync(evidence, { mode: 0o700 });
  const volume = '/srv/gaia';
  const bind = (dir, destination) => ({ kind: 'bind', source: path.join(volume, path.relative(mount, dir)), destination });
  const repair = id => path.join(notes, id, 'enclosure_baseline.json.restore-repair-journals', id + '.json');
  const lock = path.join(stage, 'restore.lock');
  const checkpoint = job && path.join(stage, `restore-job-${job.id}.json`);
  const upload = job && path.join(stage, `restore-job-${job.id}.upload`);
  const put = (leaf, value) => {
    const file = path.join(control, leaf);
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    if (Buffer.isBuffer(value)) fs.writeFileSync(file, value);
    else write(file, value);
    fs.chmodSync(file, 0o440);
    return hash(file);
  };
  // Only the original archive and deployment mapping predate the incident
  // for staged work. The layout tests also supply the direct operator record.
  const deployment = history?.deployment ?? {
    record: 'a'.repeat(64), volume, uid: process.getuid(), gid: process.getgid(),
    runtimeDevice: String(fs.statSync(notes).dev),
    bindings: { notes: bind(notes, '/data/notes'), stage: bind(stage, '/data/backup-restore-staging'),
      state: bind(state, '/data/evergreen-installation-state') }
  };
  const original = put('original.zip', archive.buffer);
  const config = {
    version: 2, operation, volume, uid: process.getuid(), gid: process.getgid(),
    runtimeDevice: deployment.runtimeDevice, deployment: put('deployment.json', deployment),
    bindings: Object.fromEntries(Object.entries({ notes, stage, state }).map(([key, dir]) =>
      [key, { ...deployment.bindings[key], ...pin(dir) }])),
    marker: hash(path.join(state, 'app-data-format.json')), evidence: pin(evidence),
    origin: job ? { kind: 'staged', archive: original, jobId: read(lock).jobId, mode: read(checkpoint).mode,
      lock: hash(lock), job: hash(checkpoint) } : { kind: 'direct', archive: original, requestEvidence: 'b'.repeat(64) },
    enclosures: ids.slice().sort(), repairs: Object.fromEntries(repairIds.map(id => [id, hash(repair(id))]))
  };
  const request = history?.request ?? { method: 'POST', route: '/api/backup/restore/apply', mode,
    archive: original, deployment: config.deployment, default_terrarium: 'primary', enclosures: ids.slice().sort(), preimages };
  function install() {
    if (!job && config.origin.requestEvidence) {
      config.origin.requestEvidence = put('direct.json', request);
    }
    put('installation.json', config);
  }
  install();
  async function run(args = [], runtime = system) {
    let stdout = '', stderr = '';
    const status = await main(args, runtime, {
      stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } }
    });
    return { status, stdout, stderr, result: stdout ? JSON.parse(stdout) : null };
  }
  async function preview() {
    const result = await run();
    if (result.status) await inspect(custody(system));
    expect(result.status).toBe(0);
    return result.result;
  }
  function approve(plan, alter = () => {}) {
    const owner = { operation, plan: plan.plan, decision: 'retire-unfinished-restore',
      validated: plan.enclosures.map(({ registration, baseline, files }, index) => ({
        id: config.enclosures[index], registration, baseline, files
      })) };
    alter(owner);
    put('owner.json', owner);
    return ['--apply', '--operation', operation, '--plan', plan.plan];
  }
  return { config, install, put, request, deployment, evidence, control, mountinfo, proc, system, run, preview, approve,
    repair, lock, checkpoint, upload, notes, stage, state };
}

function snapshot(dir) {
  const s = fs.lstatSync(dir, { bigint: true });
  return [String(s.ino), String(s.ctimeNs), String(s.mode),
    s.isDirectory() ? fs.readdirSync(dir).sort().map(name => [name, snapshot(path.join(dir, name))])
      : s.isFile() && (s.mode & 0o400n) ? hash(dir) : 'unreadable or link'];
}

// The calling scenario goes on to Resume this exact real route checkpoint.
async function verifyResumable({ testDir, notesDir, stage, id, archive }) {
  const state = path.join(testDir, 'evergreen-installation-state');
  fs.mkdirSync(state, { mode: 0o700 });
  fs.chmodSync(notesDir, 0o700);
  write(path.join(state, 'app-data-format.json'), { schema_version: 1, app_data_format_version: 2,
    initialized_from: 'fresh_source_install', initialized_at: '2025-01-01T00:00:00.000Z' });
  const job = { id: read(path.join(stage, 'restore.lock')).jobId };
  const f = offlineCase({ mount: testDir, notes: notesDir, stage, state, ids: [id], job, archive });
  expect(read(f.checkpoint)).toMatchObject({ status: 'interrupted', registryPlan: { publication: { completed: false } } });
  const before = snapshot(testDir);
  for (const args of [[], ['--apply', '--operation', f.config.operation, '--plan', '1'.repeat(64)]]) {
    expect(await f.run(args)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('inventory') });
    expect(snapshot(testDir)).toEqual(before);
  }
}

async function verifyOfflineRetirement({ job, stage, installation, workspaceDir, ids, timelapseDir, vacant, archive,
  testDir, notesDir, held, camera, registry, independentRestore, review, phase }) {
  const { spawnWorkerServer, stopWorkerServer } = require('../smoke/smoke-server-fixture');
  const preimages = { 'notes/fern/config.json': null, 'notes/fern/enclosure_baseline.json': null };
  const f = offlineCase({ mount: testDir, notes: notesDir, stage, state: installation, ids, job, archive, preimages });
  const plan = await f.preview();
  expect(plan.enclosures.map(row => row.registered)).toEqual(ids.map(id => id === 'fern'));
  expect(plan.enclosures.at(-1).camera).toBe(vacant ? 'vacant' : held ? 'held' : 'reviewed');
  const retained = [registry, review, ...(vacant ? [] : [review + '.bindings']), path.join(notesDir, 'fern/config.json'),
    path.join(notesDir, 'fern/enclosure_baseline.json'), ...(vacant ? [] : [camera]),
    ...(phase === 'mixed additions' ? [path.join(notesDir, 'aloe/enclosure_baseline.json')] : [])];
  const identities = () => retained.map(file => [hash(file), pin(file)]);
  const before = identities();
  const args = f.approve(plan);
  expect(await f.run(args)).toMatchObject({ status: 0, result: { state: 'retired' } });
  expect(await f.run(args)).toMatchObject({ status: 0, result: { state: 'retired' } });
  expect(identities()).toEqual(before);
  for (const id of ids) expect(fs.existsSync(f.repair(id))).toBe(false);
  expect(fs.existsSync(f.lock)).toBe(false);
  for (let boot = 0; boot < 2; boot++) {
    const server = await spawnWorkerServer({ notesDir, timelapseDir, workspaceDir, env: { BIND_HOST: '127.0.0.1' } });
    try {
      const client = require('supertest')(server.baseURL);
      const list = await client.get('/api/terrariums').expect(200);
      expect(list.body.terrariums.map(item => item.id)).toEqual(['primary', 'camera-off', 'fern']);
      expect(list.body.terrariums[0].name).toBe('Independent update');
      await client.get('/api/config?terrarium=primary').expect(200);
      if (job) {
        const old = `/api/backup/restore/jobs/${job.id}`;
        await client.get(old).expect(404);
        await client.post(old + '/apply').send({ mode: 'additive', sha256: job.sha256 }).expect(404);
      }
      await client.get('/api/cameras/fern/config').expect(held ? 503 : 200);
      expect(fs.existsSync(registry + '.camera-restore')).toBe(false);
      expect(fs.existsSync(path.join(notesDir, 'aloe/enclosure_baseline.json'))).toBe(phase === 'mixed additions');
      if (!vacant) expect([hash(camera), pin(camera)]).toEqual(before[5]);
      if (boot) {
        await client.patch('/api/terrariums/fern').send({ name: 'Owner retained' }).expect(200);
        expect((await independentRestore(client)).body.success).toBe(true);
      }
    } finally {
      const saved = path.join(testDir, 'saved-worker');
      fs.renameSync(workspaceDir, saved);
      try { await stopWorkerServer(server.child, workspaceDir, server.serverPid); }
      finally { fs.renameSync(saved, workspaceDir); }
    }
  }
}

function modifyJob(f, modify) {
  const job = read(f.checkpoint);
  modify(job);
  write(f.checkpoint, job);
  f.config.origin.job = hash(f.checkpoint);
  f.install();
}

function modifyIntent(f, modify) {
  const file = f.repair('fern');
  const value = read(file);
  modify(value);
  write(file, value);
  f.config.repairs.fern = hash(file);
  f.install();
}

function replace(file) {
  fs.copyFileSync(file, file + '.swap');
  fs.renameSync(file + '.swap', file);
}

function replaceDirectory(dir) {
  fs.renameSync(dir, dir + '-preserved');
  fs.mkdirSync(dir, { mode: 0o700 });
}

async function interrupt(f, args, method, when, after = false) {
  const original = fs[method];
  let n = 0;
  const spy = jest.spyOn(fs, method).mockImplementation((...params) => {
    if (++n !== when) return original(...params);
    if (after) original(...params);
    throw new Error('unprinted-test-password');
  });
  try {
    expect(await f.run(args)).toMatchObject({ status: 1, stdout: '' });
    expect(n).toBe(when);
  } finally { spy.mockRestore(); }
}

module.exports = { offlineCase, hash, pin, read, write, verifyOfflineRetirement, verifyResumable, snapshot, rescueSystem,
  modifyJob, modifyIntent, replace, replaceDirectory, interrupt };
