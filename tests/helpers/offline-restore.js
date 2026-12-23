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

async function applyCompleted({ client, stage, archiveFor }, terrariums, files, { mode = 'additive', afterPreview, status = 200, resume } = {}) {
  const other = await archiveFor({ terrariums, files });
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', other.buffer, 'reference.zip').expect(201);
  const url = `/api/backup/restore/jobs/${upload.body.id}`;
  const preview = await client.post(url + '/preview').send({ mode }).expect(200);
  afterPreview?.();
  const apply = () => client.post(url + '/apply').send({ sha256: upload.body.sha256, mode, review_id: preview.body.review_id });
  if (resume) await interruptCompletion(apply, resume);
  const pair = ['json', 'upload'].map(ext => path.join(stage, `restore-job-${upload.body.id}.${ext}`));
  if (resume === 'rename' || resume === 'link') verifyVisibleBeforeCheckpoint(pair[0], stage, files[0]);
  await apply().expect(status);
  return pair;
}

function verifyVisibleBeforeCheckpoint(record, stage, file) {
  const saved = read(record);
  expect(saved.status).toBe('interrupted');
  expect(saved.filesWritten).not.toContain(file.path);
  expect(fs.readFileSync(path.join(path.dirname(stage), file.path))).toEqual(file.buffer);
}

async function interruptCompletion(apply, point) {
  const method = point === 'link' ? 'linkSync' : point === 'rename' ? 'renameSync' : 'writeFileSync';
  const original = fs[method];
  const spy = jest.spyOn(fs, method).mockImplementation((file, content, ...args) => {
    if (method === 'linkSync' && String(content).endsWith('/events.jsonl')) {
      original(file, content, ...args);
      throw new Error('interrupted after linking');
    }
    if (method === 'renameSync' && String(content).endsWith('-observations.jsonl')) {
      original(file, content, ...args);
      throw new Error('interrupted after observation publication');
    }
    if (method === 'writeFileSync' && /restore-job-.*\.json\..*\.tmp$/.test(String(file)) && String(content).includes('"status":"applied"')) {
      throw new Error('interrupted completion');
    }
    return original(file, content, ...args);
  });
  try {
    const response = await apply().expect(500);
    expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
  } finally { spy.mockRestore(); }
}

async function laterCare(complete, notes, file, kind) {
  const animal = { id: 'later', role: 'animal', name: 'Later', has_camera: false, has_sensors: false };
  const archived = { ...file, path: 'notes/later/enclosure_baseline.json' };
  const original = await complete([animal], [archived]);
  const authority = require('../../lib/occupancy-authority').createOccupancyAuthority({ installationTimezone: 'Etc/UTC', baseline: {
    residents: [{ id: 'new', name: 'New', species: 'Example' }], primary_resident_id: 'new',
    periods: [{ resident_id: 'new', primary: true, start_at: '2025-01-01T00:00:00.000Z', end_at: null }]
  } });
  const updated = await complete([animal], [{ ...archived, buffer: Buffer.from(JSON.stringify(authority)) }], { mode: 'overwrite' });
  const root = path.join(notes, animal.id);
  const lifecycle = require('../../lib/services/resident-lifecycle').createResidentLifecycleService({ fs });
  const create = kind === 'weight' ? require('../../lib/services/resident-weights').createResidentWeightsService
    : require('../../lib/services/resident-lengths').createResidentLengthsService;
  const crypto = require('node:crypto');
  const service = create({ fs, path, crypto, now: () => new Date('2026-10-02T12:00:00Z'), loadAuthority: lifecycle.load,
    assertRepairClearLocked: lifecycle.assertRepairClearLocked, authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
    resolveScope: () => ({ terrariumId: animal.id, notesDir: root, baselineJsonFile: path.join(root, 'enclosure_baseline.json') }),
    restoreBlocked: () => false, installationTimezone: 'Etc/UTC' });
  await service.record({ request: {}, query: { terrarium: animal.id, resident_id: 'new' }, body: {
    operation_id: crypto.randomUUID(), context_epoch: authority.context_epoch, measured_date: '2026-06-01', source_value: '42.50',
    ...(kind === 'weight' ? { source_unit: 'g' } : { source_unit: 'mm', measurement_type: 'svl', measurement_label: null })
  } });
  const ledger = path.join(root, 'care', `resident-${kind}s.jsonl`);
  expect(fs.statSync(ledger).size).toBeGreaterThan(0);
  // The classifier receives only staging. The separate inventory still covers
  // the actual mount during inspection, refusal, retirement and replay.
  const classify = stageOnly(path.dirname(original[0]));
  await expect(classify()).resolves.toBeUndefined();
  for (const name of [ledger, path.join(root, 'enclosure_baseline.json')]) {
    const saved = name + '.saved';
    fs.renameSync(name, saved);
    try { await expect(classify()).resolves.toBeUndefined(); }
    finally { fs.renameSync(saved, name); }
  }
  return [...original, ...updated, root];
}

function stageOnly(stage) {
  const files = new Map(fs.readdirSync(stage).map(name => {
    const file = path.join(stage, name);
    return [`stage/${name}`, { size: fs.statSync(file).size, sha256: hash(file) }];
  }));
  return () => require('../../tools/offline-restore/staging').readStage({ files,
    roots: { stage, get notes() { throw new Error('historical classification accessed current notes'); } },
    json: key => read(path.join(stage, path.basename(key))), config: { origin: { kind: 'direct' }, enclosures: ['fern', 'aloe'] }
  });
}

// A matching Room Reference can be kept even when another row publishes.
// Each case uses a real completed upload, followed by a different stranded restore.
const completedHistories = ['direct', 'staged'].flatMap(kind => [
  ['additive', 'unpublished'], ['additive', 'mixed'], ['overwrite', 'published']
].flatMap(([mode, publication]) => ['late JSON', 'late Markdown', 'retained pair', 'written pair',
  'ignored text', 'ignored text with JSON', 'retained JSON with written text', 'resumed JSON', 'resumed text',
  'written JSON with retained text', 'ordinary write', 'ordinary retained', 'late observation',
  'retained observation', 'written observation', 'divergent', 'local_append', 'retained text', 'retained ledger',
  'written ledger', 'resumed ledger', 'resumed config', 'link', 'later weight', 'later length',
  'retained preference', 'late preference', 'resumed preference', 'written preference', 'retained care',
  'late care', 'written care', 'resumed care'].map(name => [mode, publication, kind, name])));

async function checkCompletedHistory({ mode, publication, scenario, room, baseline, before, registryFile, notes,
  complete, incident, refuseBoth, finish }) {
  const legacy = { ...room, resident: '', species: '' };
  write(registryFile, { ...before, terrariums: [...before.terrariums, legacy] });
  const roster = publication === 'mixed' ? [legacy, { ...room, id: 'separate' }] : [legacy];
  const root = path.join(notes, room.id);
  fs.mkdirSync(root, { mode: 0o700 });
  const entry = (ext, content) => ({ path: `notes/room/enclosure_baseline.${ext}`, buffer: Buffer.from(content) });
  const json = entry('json', JSON.stringify(baseline, null, 2));
  const text = entry('txt', 'archived room');
  const marker = entry('txt.regeneration-required', require('../../lib/occupancy-persistence').REGENERATION_NOTICE);
  const config = { path: 'notes/room/config.json', buffer: Buffer.from('{}') };
  const log = { path: 'notes/room/observations/2026-07-03-observations.jsonl', buffer: Buffer.from('{"value":1}\n') };
  const ledger = { ...log, path: 'notes/room/events.jsonl' };
  const pref = { path: 'notes/room/care/resident-weight-preferences.json', buffer: Buffer.from('{"version":1,"residents":{}}') };
  const care = { path: 'notes/room/care/resident-lengths.jsonl', buffer: Buffer.from('\n') };
  const materialize = file => {
    const destination = path.join(notes, file.path.slice('notes/'.length));
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.writeFileSync(destination, file.buffer, { mode: 0o600 });
  };
  // Archive, already present at Preview, arrival before Apply, effective writes.
  const [archive, prior, arrival, writes] = {
    'late JSON': [[json], [], json, []],
    'late Markdown': [[json, text], [json], text, []],
    'retained pair': [[json, text], [json, text], null, []],
    'written pair': [[json, text], [], null, [json, text]],
    'ignored text': [[text, marker], [], null, []],
    'ignored text with JSON': [[json, text, marker], [], null, [json]],
    'retained JSON with written text': [[json, text], [json], null, [text]],
    'written JSON with retained text': [[json, text], [text], null, [json]],
    'resumed JSON': [[json], [], null, [json]],
    'resumed text': [[text], [], null, [text]],
    'ordinary write': [[config], [], null, [config]],
    'ordinary retained': [[config], [config], null, []],
    'late observation': [[log], [], log, []],
    'retained observation': [[log], [log], null, []],
    'written observation': [[log], [], null, [log]],
    divergent: [[log], [{ ...log, buffer: Buffer.from('{"value":2}\n') }], log, []],
    local_append: [[log], [{ ...log, buffer: Buffer.concat([log.buffer, log.buffer]) }], log, []],
    'retained text': [[text], [text], null, []],
    'retained ledger': [[ledger], [ledger], null, []],
    'written ledger': [[ledger], [], null, [ledger]],
    'resumed ledger': [[ledger], [], null, [ledger]],
    'resumed config': [[config], [], null, [config]],
    'retained preference': [[pref], [pref], null, []],
    'late preference': [[pref], [], pref, []],
    'resumed preference': [[pref], [], null, [pref]],
    'written preference': [[pref], [], null, [pref]],
    'retained care': [[care], [care], null, []],
    'late care': [[care], [], care, []],
    'written care': [[care], [], null, [care]],
    'resumed care': [[care], [], null, [care]],
    link: [[ledger], [], null, []],
    'later weight': [[], [], null, []],
    'later length': [[], [], null, []]
  }[scenario];
  const earlier = publication === 'mixed' ? await complete([legacy], []) : [];
  if (scenario.startsWith('later ')) earlier.push(...await laterCare(complete, notes, json, scenario.split(' ')[1]));
  // Keep completed non-reference creation and overwrite beside the reference
  // history. The first upload's bytes need not equal the later installation.
  if (scenario === 'ignored text with JSON') {
    const animal = { id: 'unrelated', role: 'animal', name: 'Unrelated', has_camera: false, has_sensors: false };
    const file = { path: 'notes/unrelated/enclosure_baseline.json', buffer: json.buffer };
    const created = await complete([animal], [file]);
    const replacement = require('../../lib/occupancy-authority').createOccupancyAuthority({
      baseline: { residents: [], primary_resident_id: null, bioactive: true }, installationTimezone: 'Etc/UTC'
    });
    const changed = { ...file, buffer: Buffer.from(JSON.stringify(replacement)) };
    const updated = await complete([{ ...animal, name: 'Updated' }], [changed], { mode: 'overwrite' });
    const reference = { ...room, id: 'previous' };
    const referenceFile = { ...file, path: 'notes/previous/enclosure_baseline.json' };
    const initial = await complete([reference], [referenceFile]);
    const edited = await complete([{ ...reference, name: 'Edited' }], [referenceFile], { mode: 'overwrite' });
    earlier.push(...created, ...updated, ...initial, ...edited, path.join(notes, animal.id), path.join(notes, reference.id));
  }
  prior.forEach(materialize);
  const resume = scenario === 'link' ? 'link' : scenario.startsWith('resumed');
  const pair = await complete(roster, archive, { mode, resume, afterPreview() {
    if (arrival && prior.some(file => file.path === arrival.path)) fs.renameSync(path.join(root, 'observations'), path.join(root, 'saved'));
    if (arrival) materialize(arrival);
  } });
  const job = read(pair[0]);
  const expected = writes.map(file => file.path);
  const effective = archive.filter(file => file !== marker && (file !== text || !archive.includes(marker)));
  expect(Boolean(job.registryChange)).toBe(publication !== 'unpublished');
  expect(job.filesWritten).toEqual(expected);
  expect(job.result.files_written).toEqual(expected);
  if (['divergent', 'local_append'].includes(scenario)) verifyClassification(job, log.path, scenario);
  expect(job.result.preview.files.map(file => [file.path, file.action])).toEqual(effective.map(file =>
    [file.path, writes.includes(file) && !resume ? 'write' : 'keep']));
  expect(job.registryPlan.expected.room).toEqual(legacy);
  expect(job.registryPlan.target.room).toEqual(writes.includes(json) ? room : legacy);
  expect(Object.hasOwn(job.restoredEpochs, 'room')).toBe(writes.includes(json));
  const f = await incident();
  const args = f.approve(await f.preview());
  const changes = archive.map(file => candidate => {
    const list = expected.includes(file.path) ? expected.filter(key => key !== file.path) : [...expected, file.path];
    candidate.filesWritten = candidate.result.files_written = list;
    // The link and completion faults both resume as keep, with opposite real
    // checkpoint histories. A divergent ledger contradicts either history.
    if (['link', 'resumed ledger'].includes(scenario)) candidate.result.preview.files[0].ledger = 'divergent';
    if (file === pref || file === care) candidate.result.preview.files[0].care_file_snapshot.sha256 = 'b'.repeat(64);
  });
  if (['ordinary retained', 'retained text', 'retained ledger', 'retained preference', 'retained care'].includes(scenario)) {
    for (const action of ['replace_conflict', 'write']) changes.unshift(candidate => {
      candidate.result.preview.files[0].action = action;
      if (action === 'write') delete candidate.result.preview.files[0].ledger;
      candidate.filesWritten = candidate.result.files_written = [archive[0].path];
    });
  }
  changes.push(candidate => { candidate.result.preview.files.push({ path: marker.path, action: 'write' }); });
  if (effective.length) changes.push(candidate => { candidate.result.preview.files.pop(); });
  if (arrival) changes.push(candidate => { candidate.result.preview.files.at(-1).action = 'write'; });
  if (archive.includes(log)) changes.push(candidate => { delete candidate.result.preview.files[0].observation_baseline; });
  if (archive.includes(marker)) changes.push(candidate => {
    candidate.filesWritten = candidate.result.files_written = [...expected, text.path];
    candidate.result.preview.files.push({ path: text.path, action: 'write', auth_protected: false });
    candidate.result.preview.archive.files++;
  });
  if (archive.includes(json)) changes.push(candidate => {
    candidate.result.preview.files[0].baseline_json_snapshot.sha256 = 'a'.repeat(64);
  });
  if (scenario === 'retained pair') changes.push(candidate => {
    candidate.result.preview.files[0].action = 'replace_conflict';
    candidate.filesWritten = candidate.result.files_written = [json.path];
  }, candidate => {
    candidate.result.preview.files[1].action = 'write';
    candidate.filesWritten = candidate.result.files_written = [text.path];
  });
  if (writes.includes(json)) changes.push(candidate => {
    candidate.result.preview.files[0].retained_length_snapshot = { exists: true, sha256: 'a'.repeat(64) };
    candidate.result.preview.files[0].action = 'write';
  });
  if (scenario === 'written pair') changes.push(candidate => {
    candidate.filesWritten = candidate.result.files_written = [json.path];
    candidate.result.preview.files[1].action = 'keep';
  });
  for (const change of changes) {
    const candidate = structuredClone(job);
    change(candidate);
    write(pair[0], candidate);
    await refuseBoth(f, args);
  }
  write(pair[0], job);
  const preserved = [...earlier, ...pair, registryFile, root];
  const original = preserved.map(snapshot);
  await finish(f);
  expect(preserved.map(snapshot)).toEqual(original);
}

function verifyClassification(job, name, expected) {
  expect(job.targetSnapshots[name]).toBe(expected);
  expect(job.result.preview.files[0].ledger).toBe('identical');
}

const historicalCases = ['direct', 'staged'].flatMap(kind => [
  ...['additive', 'overwrite'].flatMap(mode => ['reference', 'animal'].flatMap(role =>
    ['exact', 'retry', 'different'].map(change => [kind, `append ${mode} ${role}`, change]))),
  ...['observations', 'nested/archive'].flatMap(dir => ['rename', 'checkpoint', 'retained', 'local_append'].map(point => [kind, dir, point])),
  ...['additive', 'overwrite'].flatMap(mode => ['non-reference link', 'non-reference observations',
    'non-reference nested'].map(name => [kind, name, mode])),
  ...['weight', 'length'].flatMap(type => ['preferences', 'ledger', 'version', 'roster'].map(input => [kind, type, input]))
]);

// Apply snapshots the log before its separate target comparison. Append one
// real row between those reads, without changing either writer or its result.
async function interveningAppend(context, scenario, change) {
  const { room, before, baseline, registryFile, notes, complete, incident, refuseBoth, finish } = context;
  const [, mode, role] = scenario.split(' ');
  const row = role === 'reference' ? room : { ...room, role, id: 'garden', name: 'Garden' };
  const create = role === 'animal' && mode === 'additive';
  if (!create) write(registryFile, { ...before, terrariums: [...before.terrariums, row] });
  const prefix = Buffer.from('{"value":1}\n');
  const missing = Buffer.from('{"value":2}\n');
  const appended = change === 'different' ? Buffer.from('{"value":3}\n') : missing;
  const relative = `${row.id}/observations/2026-07-03-observations.jsonl`;
  const target = path.join(notes, relative);
  fs.mkdirSync(path.dirname(target), { mode: 0o700, recursive: true });
  fs.writeFileSync(target, prefix, { mode: 0o600 });
  const identity = pin(target);
  const short = { exists: true, sha256: hash(target) };
  const log = { path: `notes/${relative}`, buffer: Buffer.concat([prefix, missing]) };
  const files = create ? [log, { path: 'notes/garden/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(baseline)) }] : [log];
  // A retry after the new animal row was already published fails the registry
  // comparison. Keep that interrupted job out of completed-history eligibility.
  const interrupted = create && change === 'retry';
  const refused = change === 'different' || interrupted;
  let spy, pair, observed;
  const readFile = fs.readFileSync;
  try {
    pair = await complete([row], files, { mode, status: refused ? 409 : 200, resume: change === 'retry',
      afterPreview() {
        spy = jest.spyOn(fs, 'readFileSync').mockImplementation((name, ...args) => {
          const bytes = readFile(name, ...args);
          if (name === target && !observed) {
            observed = bytes;
            fs.appendFileSync(target, appended);
          }
          return bytes;
        });
      } });
  } finally { spy?.mockRestore(); }
  expect(observed).toEqual(prefix);
  expect(pin(target)).toEqual(identity);
  expect(fs.readFileSync(target)).toEqual(Buffer.concat([prefix, appended]));
  const job = read(pair[0]);
  expect(job.targetSnapshots[log.path]).toBe('divergent');
  expect(job.filesWritten).not.toContain(log.path);
  expect(job.status).toBe(interrupted ? 'interrupted' : refused ? 'failed' : 'applied');
  if (refused) return verifyRefusedAppend(pair, interrupted);
  const final = job.result.preview.files.find(file => file.path === log.path);
  expect(job.result.files_written).toEqual(job.filesWritten);
  expect(job.observationBaselines[log.path]).toEqual(short);
  expect(final).toMatchObject({ ledger: 'identical', action: role === 'reference' ? 'keep' : 'replace_conflict',
    observation_baseline: change === 'retry' ? { exists: true, sha256: hash(target) } : short });
  const f = await incident();
  const args = f.approve(await f.preview());
  for (const alter of [copy => { copy.result.files_written = copy.filesWritten = [...copy.filesWritten, log.path]; },
    copy => { copy.result.preview.files[0].ledger = 'divergent'; },
    copy => { copy.result.preview.files[0].ledger = 'local_append'; },
    copy => { copy.result.preview.files[0].observation_baseline.exists = false; },
    copy => { copy.observationBaselines[log.path].exists = 'true'; },
    copy => { copy.observationBaselines[log.path].sha256 = 'bad'; },
    copy => { copy.result.preview.files[0].observation_baseline.sha256 = null; }]) {
    const copy = structuredClone(job);
    alter(copy);
    write(pair[0], copy);
    await refuseBoth(f, args);
  }
  write(pair[0], job);
  const originals = [...pair, target, registryFile].map(snapshot);
  await finish(f);
  expect([...pair, target, registryFile].map(snapshot)).toEqual(originals);
}

async function verifyRefusedAppend(pair, interrupted) {
  expect(read(pair[0]).error.code).toBe(interrupted ? 'REGISTRY_CAS_MISMATCH' : 'RESTORE_CONFLICT');
  const preserved = pair.map(snapshot);
  await expect(stageOnly(path.dirname(pair[0]))()).rejects.toThrow('Unverified recovery input');
  expect(pair.map(snapshot)).toEqual(preserved);
}

async function historicalLog({ room, before, baseline, registryFile, notes, complete, incident, refuseBoth, finish }, scenario, variant) {
  const linked = scenario === 'non-reference link';
  const animal = scenario.startsWith('non-reference ');
  const row = animal ? { ...before.terrariums[0], id: 'garden', name: 'Garden', has_camera: false, has_sensors: false } : room;
  const name = linked ? 'events.jsonl' : `${scenario.replace('non-reference ', '')}/2026-07-03-observations.jsonl`;
  const file = { path: `notes/${row.id}/${name}`, buffer: Buffer.from('{"value":1}\n') };
  const add = animal && variant === 'additive';
  const files = add ? [file, { path: 'notes/garden/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(baseline)) }] : [file];
  if (!add) write(registryFile, { ...before, terrariums: [...before.terrariums, row] });
  const target = path.join(notes, row.id, name);
  const retained = ['retained', 'local_append'].includes(variant);
  if (retained) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, variant === 'retained' ? file.buffer : Buffer.concat([file.buffer, file.buffer]), { mode: 0o600 });
  }
  const pair = await complete([row], files, { mode: animal ? variant : 'additive',
    resume: linked ? 'link' : animal ? 'rename' : !retained && variant, afterPreview() {
      if (variant !== 'local_append') return;
      fs.renameSync(target, target + '.saved');
      fs.writeFileSync(target, file.buffer, { mode: 0o600 });
    } });
  const job = read(pair[0]);
  const log = job.result.preview.files.find(entry => entry.path === file.path);
  expect(log.action).toBe(animal ? 'replace_conflict' : 'keep');
  expect(log.ledger).toBe('identical');
  expect(job.filesWritten.includes(file.path)).toBe(linked || variant === 'checkpoint');
  expect(job.filesWritten).toEqual(job.result.files_written);
  expect(job.observationBaselines[file.path]).toEqual(linked ? undefined : retained
    ? { exists: true, sha256: hash(target) } : { exists: false, sha256: null });
  const f = await incident();
  const args = f.approve(await f.preview());
  const changes = [j => { j.result.preview.files[0].ledger = 'divergent'; }];
  if (linked) changes.push(j => { j.filesWritten = j.result.files_written = j.filesWritten.filter(key => key !== file.path); });
  else changes.push(j => { delete j.observationBaselines[file.path]; }, j => {
    j.observationBaselines[file.path] = { exists: true, sha256: 'f'.repeat(63) };
  }, j => {
    // A different, well-formed first digest is possible on Resume. It still
    // cannot accompany a create action and matching write claims.
    j.observationBaselines[file.path] = { exists: true, sha256: 'f'.repeat(64) };
    const item = j.result.preview.files[0];
    item.action = 'write';
    delete item.ledger;
    item.observation_baseline = { exists: false, sha256: null };
    j.result.files_written = j.filesWritten = [file.path];
  }, j => {
    j.observationBaselines[file.path] = { exists: true, sha256: hash(target) };
    j.result.files_written = j.filesWritten = [file.path, ...j.filesWritten.filter(key => key !== file.path)];
  }, j => { j.result.preview.files[0].observation_baseline = { exists: false, sha256: null }; });
  for (const change of changes) {
    const bad = structuredClone(job);
    change(bad);
    write(pair[0], bad);
    await refuseBoth(f, args);
  }
  write(pair[0], job);
  const preserved = [...pair, registryFile, path.join(notes, row.id)].map(snapshot);
  await finish(f);
  expect([...pair, registryFile, path.join(notes, row.id)].map(snapshot)).toEqual(preserved);
}

async function checkHistoricalUpload(context, scenario, variant) {
  if (scenario.startsWith('append ')) return interveningAppend(context, scenario, variant);
  if (!['weight', 'length'].includes(scenario)) return historicalLog(context, scenario, variant);
  const { baseline, notes, registryFile, complete, incident, reject, archiveFor, refuseBoth, finish } = context;
  const prior = await laterCare(complete, notes, { buffer: Buffer.from(JSON.stringify(baseline)) }, scenario);
  const root = path.join(notes, 'later');
  const roster = read(registryFile).terrariums.filter(row => row.id === 'later');
  const preference = variant === 'preferences';
  const leaf = preference ? `resident-${scenario}-preferences.json` : `resident-${scenario}s.jsonl`;
  const target = path.join(root, 'care', leaf);
  const content = preference ? Buffer.from('{"version":1,"residents":{}}') : fs.readFileSync(target);
  if (!preference) fs.renameSync(target, target + '.preserved');
  const file = { path: `notes/later/care/${leaf}`, buffer: content };
  const siblings = variant === 'roster' ? [{ path: 'notes/later/enclosure_baseline.json',
    buffer: fs.readFileSync(path.join(root, 'enclosure_baseline.json')) }] : [];
  const pair = await complete(roster, [file, ...siblings], { mode: 'overwrite' });
  await expect(stageOnly(path.dirname(pair[0]))()).resolves.toBeUndefined();
  const job = read(pair[0]);
  expect(job.filesWritten).toContain(file.path);
  expect(job.result.files_written).toEqual(job.filesWritten);
  const invalid = invalidCare(content, scenario, variant);
  const bad = await archiveFor({ terrariums: roster, files: [{ ...file, buffer: invalid }, ...siblings] });
  const reason = variant === 'version' ? 'VERSION_UNSUPPORTED' : 'INVALID';
  await reject(bad.buffer, `RESTORE_${scenario.toUpperCase()}_${reason}`);
  const f = await incident();
  const args = f.approve(await f.preview());
  const original = fs.readFileSync(pair[1]);
  fs.writeFileSync(pair[1], bad.buffer);
  const changed = { ...job, sha256: hash(pair[1]), size: bad.buffer.length };
  const { bindTargetReview, hasTargetReview } = require('../../lib/restore-job/target-review');
  bindTargetReview(changed, false);
  changed.originalReviewId = changed.reviewId;
  expect(hasTargetReview(changed)).toBe(true);
  write(pair[0], changed);
  await refuseBoth(f, args);
  fs.writeFileSync(pair[1], original);
  write(pair[0], job);
  const preserved = [...prior, ...pair, registryFile].map(snapshot);
  await finish(f);
  expect([...prior, ...pair, registryFile].map(snapshot)).toEqual(preserved);
}

function invalidCare(content, kind, variant) {
  if (variant === 'preferences') return Buffer.from('{"version":2,"residents":{}}');
  if (variant === 'ledger') return Buffer.concat([content, content]);
  const event = JSON.parse(content);
  if (variant === 'version') event.version = kind === 'weight' ? 1 : 2;
  else event.resident_id = 'absent';
  return Buffer.from(JSON.stringify(event) + '\n');
}

module.exports = { offlineCase, hash, pin, read, write, verifyOfflineRetirement, verifyResumable, snapshot, rescueSystem,
  completedHistories, checkCompletedHistory, applyCompleted, historicalCases, checkHistoricalUpload,
  modifyJob, modifyIntent, replace, replaceDirectory, interrupt };
