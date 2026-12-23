'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { changeDuringSnapshot, rejectAsyncSeal } = require('./helpers/camera-restore-faults');
const { makeRegistryPlan } = require('../lib/restore-job/registry-plan');
const { registryPlanSha256 } = require('../lib/restore-job/registry-publication-proof');
const { writeCameraLiveConfig } = require('../lib/camera-credentials');
const { writeFileAtomicDurable } = require('../lib/atomic-write');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);
afterAll(cleanupTempDirs);

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value, null, 2);
const fail = () => { throw new Error('synthetic storage fault'); };

function fixture() {
  const notesDir = trackTempDir(path.join(os.tmpdir(), 'camera-publication-'));
  const registryFile = path.join(notesDir, 'terrariums.json');
  const journal = registryFile + '.publication-journal';
  const authDir = path.join(notesDir, 'auth');
  const storage = Object.create(fs);
  const open = (overrides = {}) => createRegistryGroup({ fs: storage, path, notesDir, registryFile, logger: { warn: jest.fn() }, ...overrides });
  const before = { default_terrarium: 'west', terrariums: [{ id: 'west', label: 'Original' }] };
  const target = { ...before, terrariums: [...before.terrariums, { id: 'east', label: 'New' }] };
  const plan = makeRegistryPlan(before, target, ['east', 'west'], data => data.terrariums);
  const participant = { jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
    mode: 'additive', lockToken: 'b'.repeat(48), planSha256: registryPlanSha256(plan), repairSha256: 'd'.repeat(64),
    preimageSha256: digest(encode(before)), targetSha256: digest(encode(target)) };
  const active = id => path.join(authDir, 'camera-credentials', `${id}.json`);
  const inactive = path.join(authDir, 'camera-credentials', '.east.json.disconnecting');
  const seed = id => writeCameraLiveConfig({ authDir, terrariumId: id, host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  const pending = (typed, published = true) => {
    const registry = Buffer.from(encode(target)).toString('base64');
    const value = typed ? { version: 2, registry, restoreParticipant: participant } : { version: 1, registry, manifests: [] };
    fs.writeFileSync(registryFile, encode(published ? target : before));
    fs.writeFileSync(journal, encode(value));
    return encode(value);
  };
  const options = { verifyAuthority: () => true, assertBeforeCommit: () => {}, sealReceipt: jest.fn(),
    readCameraPlan: () => plan, allowRegistryWrite: true };
  fs.writeFileSync(registryFile, encode(before));
  return { open, active, inactive, seed, pending, participant, plan, options, storage, journal, registryFile, target, before };
}

test('ordinary refresh and its interrupted replay accept unrelated non-round-tripping metadata', () => {
  const f = fixture();
  f.seed('west');
  fs.writeFileSync(f.registryFile, encode(f.before).replace('"Original"', '9007199254740993'));
  const service = f.open({ writeFileAtomicDurable(io, file, bytes) {
    if (file === f.registryFile) fail();
    writeFileAtomicDurable(io, file, bytes);
  } });
  expect(() => service.ensureTerrariumManifests()).toThrow();
  const restarted = f.open();
  expect(restarted.recoverPendingPublicationAtStartup()).toBe(true);
  restarted.ensureTerrariumManifests();
  expect(restarted.cameraRetirement.registration('west')).toBeTruthy();
  expect(fs.existsSync(f.journal)).toBe(false);
});

test('a legacy target already on disk cannot grant camera ownership from manifests or ID order', () => {
  const f = fixture();
  for (const id of ['west', 'east', 'outside']) f.seed(id);
  const files = ['west', 'east', 'outside'].map(f.active);
  const bytes = files.map(file => fs.readFileSync(file));
  f.pending(false);
  const service = f.open();
  expect(service.recoverPendingPublicationAtStartup()).toBe(true);
  expect(() => service.cameraRetirement.registration('east')).toThrow();
  const restarted = f.open();
  restarted.ensureTerrariumManifests();
  expect(() => restarted.cameraRetirement.registration('west')).toThrow();
  expect(restarted.cameraRetirement.registration('outside')).toBeNull();
  expect(files.map(file => fs.readFileSync(file))).toEqual(bytes);
});

test('offline resolution releases only the verified hold and leaves a separately proven feed available', async () => {
  const f = fixture();
  f.target.terrariums.push({ id: 'north' });
  const ids = ['west', 'east', 'north'];
  for (const id of ids) f.seed(id);
  const originals = () => ids.map(id => [fs.statSync(f.active(id)).ino, fs.readFileSync(f.active(id))]);
  const before = originals();
  f.pending(false, false);
  const service = f.open();
  service.recoverPendingPublicationAtStartup();
  const review = f.registryFile + '.camera-review';
  expect(JSON.parse(fs.readFileSync(review))).toEqual(['east', 'north']);
  const read = jest.fn(() => ({ configured: true, host: 'fixture.invalid', username: 'example', password: 'synthetic' }));
  const snapshot = jest.fn(() => Buffer.from([255, 216, 255]));
  const fixtureClient = registry => {
    const app = require('express')();
    app.use(require('../routes/camera-live').createCameraLiveRouter({ cameraRetirement: registry.cameraRetirement,
      readConfig: read, createClient: () => ({ getSnapshot: snapshot }) }));
    return require('supertest')(app);
  };
  const first = fixtureClient(service);
  await first.get('/api/cameras/west/live').expect(200);
  await first.get('/api/cameras/north/live').expect(503);
  await first.get('/api/cameras/east/config').expect(503);
  expect(read.mock.calls.map(call => call[0])).toEqual(['west']);
  // Simulate the offline operator's verified association in the isolated fixture only.
  fs.writeFileSync(review, JSON.stringify(['north']));
  const next = fixtureClient(f.open());
  await next.get('/api/cameras/east/live').expect(200);
  await next.get('/api/cameras/west/live').expect(200);
  await next.get('/api/cameras/north/live').expect(503);
  await next.get('/api/cameras/north/config').expect(503);
  expect(read.mock.calls.map(call => call[0])).toEqual(['west', 'east', 'west']);
  expect(snapshot).toHaveBeenCalledTimes(3);
  expect(originals()).toEqual(before);
});

test.each([false, true])('typed recovery needs actual cleanup before sealing a receipt (published: %s)', async published => {
  const f = fixture();
  f.seed('west'); f.seed('east');
  const other = fs.readFileSync(f.active('west'));
  const pending = f.pending(true, published);
  f.storage.unlinkSync = file => file.endsWith('.disconnecting') ? fail() : fs.unlinkSync(file);
  const recover = () => f.open().resumeRestoreRegistryPublication(f.participant, f.options);
  await expect(recover()).rejects.toThrow();
  expect(fs.readFileSync(f.journal, 'utf8')).toBe(pending);
  expect(fs.readFileSync(f.registryFile, 'utf8')).toBe(encode(published ? f.target : f.before));
  expect(f.options.sealReceipt).not.toHaveBeenCalled();
  expect(fs.existsSync(f.active('east'))).toBe(false);
  expect(fs.existsSync(f.inactive)).toBe(true);
  f.storage.unlinkSync = fs.unlinkSync;
  await recover();
  expect(f.options.sealReceipt).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(fs.existsSync(f.inactive)).toBe(false);
  expect(fs.readFileSync(f.active('west'))).toEqual(other);
});

test.each(['missing', 'mismatched', 'wrong target', 'authority refused', 'changed registry'])(
  'unverified typed history cannot erase a camera or seal a receipt: %s', async fault => {
    const f = fixture();
    f.seed('east'); f.seed('west');
    const original = fs.readFileSync(f.active('east'));
    if (fault === 'missing') delete f.options.readCameraPlan;
    if (fault === 'mismatched') f.plan.expected.west = null;
    if (fault === 'wrong target') {
      f.plan.target.east = { id: 'east', label: 'Wrong' };
      f.participant.planSha256 = registryPlanSha256(f.plan);
    }
    if (fault === 'authority refused') f.options.verifyAuthority = () => false;
    const pending = f.pending(true);
    if (fault === 'changed registry') fs.appendFileSync(f.registryFile, '\n');
    await expect(f.open().resumeRestoreRegistryPublication(f.participant, f.options)).rejects.toThrow();
    expect(f.options.sealReceipt).not.toHaveBeenCalled();
    expect(fs.readFileSync(f.journal, 'utf8')).toBe(pending);
    expect(fs.readFileSync(f.active('east'))).toEqual(original);
    expect(fs.existsSync(f.active('west'))).toBe(true);
  });

test('a completed typed receipt cannot authorize a later credential deletion or an inherited feed', async () => {
  const f = fixture();
  f.seed('east'); f.seed('west');
  fs.writeFileSync(f.registryFile, encode(f.target));
  const ownerBytes = fs.readFileSync(f.active('east'));
  const service = f.open();
  const proof = { receipt: f.participant, job: { registryPlan: f.plan },
    registrySnapshot: { registry: f.target, sha256: f.participant.targetSha256 } };
  service.holdUnsettledCameras(proof);
  await expect(service.verifyCompletedRestoreRegistryPublication(f.participant, f.options)).rejects.toThrow();
  expect(fs.readFileSync(f.active('east'))).toEqual(ownerBytes);
  expect(() => f.open().cameraRetirement.registration('east')).toThrow();
  expect(f.open().cameraRetirement.registration('west')).toBeTruthy();
});

test.each(['active', 'inactive', 'during resume'])('a sealed typed receipt with a remaining journal protects a later %s file', async kind => {
  const f = fixture();
  const journal = f.pending(true);
  f.seed('east');
  if (kind === 'inactive') fs.renameSync(f.active('east'), f.inactive);
  const file = kind === 'inactive' ? f.inactive : f.active('east');
  const original = fs.readFileSync(file);
  const service = f.open();
  const proof = { receipt: f.participant, pending: f.participant, job: { registryPlan: f.plan },
    registrySnapshot: { registry: f.target, sha256: f.participant.targetSha256 } };
  service.setCameraRecovery({ readReceipt: () => f.participant });
  if (kind !== 'during resume') service.holdUnsettledCameras(proof);
  await expect(service.resumeRestoreRegistryPublication(f.participant, f.options)).rejects.toThrow();
  expect(fs.readFileSync(file)).toEqual(original);
  expect(fs.readFileSync(f.journal, 'utf8')).toBe(journal);
  expect(f.options.sealReceipt).not.toHaveBeenCalled();
  expect(f.open().cameraRetirement.isHeld('east')).toBe(true);
});

test('large supported registry metadata survives an expanded manifest journal and restart', () => {
  const f = fixture();
  f.before.terrariums[0].description = 'x'.repeat(13 * 1024 * 1024);
  fs.writeFileSync(f.registryFile, encode(f.before));
  const service = f.open({ writeFileAtomicDurable(io, file, bytes) {
    if (file === f.registryFile) fail();
    writeFileAtomicDurable(io, file, bytes);
  } });
  expect(() => service.ensureTerrariumManifests()).toThrow();
  expect(fs.statSync(f.journal).size).toBeGreaterThan(32 * 1024 * 1024);
  const restarted = f.open();
  expect(restarted.recoverPendingPublicationAtStartup()).toBe(true);
  restarted.ensureTerrariumManifests();
  expect(restarted.loadRegistry({ strict: true }).terrariums[0].description.length).toBe(13 * 1024 * 1024);
  expect(fs.existsSync(f.journal)).toBe(false);
}, 30000);

function lockedJob(f, checkpoint = f.before) {
  const { jobId: id, archiveSha256: sha256, mode, ...rest } = f.participant;
  const binding = { jobId: id, archiveSha256: sha256, mode, lockToken: rest.lockToken, planSha256: registryPlanSha256(f.plan) };
  const proof = { binding, before: checkpoint, plan: f.plan, created: ['east'], completed: f.plan.publication.completed };
  const service = f.open();
  service.setCameraRecovery({ ordinaryCameraRestore: () => proof });
  return { service, registryJob: { id, sha256, mode, registryPlan: f.plan } };
}

test.each(['contradictory checkpoint', 'different publication'])(
  'an already-written legacy target cannot justify disposal with a %s', fault => {
    const f = fixture();
    f.seed('east'); f.seed('west');
    const bytes = fs.readFileSync(f.active('east'));
    const journal = JSON.parse(f.pending(false));
    if (fault === 'different publication') {
      const unrelated = encode({ ...f.target, change: 'other' });
      fs.writeFileSync(f.registryFile, unrelated);
      journal.registry = Buffer.from(unrelated).toString('base64');
    }
    fs.writeFileSync(f.journal, encode(journal));
    const { service } = lockedJob(f, fault === 'contradictory checkpoint' ? f.target : f.before);
    const recover = jest.fn(() => service.recoverPendingPublicationAtStartup());
    try { recover(); } catch { /* Verify contradictory evidence stays fenced. */ }
    expect(recover.mock.results[0].type).toBe(fault === 'contradictory checkpoint' ? 'throw' : 'return');
    expect(fs.readFileSync(f.active('east'))).toEqual(bytes);
    expect(fs.existsSync(f.journal) && fs.readFileSync(f.journal, 'utf8')).toBe(fault === 'contradictory checkpoint' ? encode(journal) : false);
    expect(fs.readFileSync(f.registryFile)).toEqual(Buffer.from(journal.registry, 'base64'));
    expect(() => service.cameraRetirement.registration('east')).toThrow();
    expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
  });

test('a legacy manifest refresh cannot establish camera continuity after publication', () => {
  const f = fixture();
  f.seed('east'); f.seed('west');
  const bytes = fs.readFileSync(f.active('east'));
  const journal = JSON.parse(f.pending(false));
  journal.manifests.push({ path: path.join(path.dirname(f.registryFile), 'east', 'terrarium.json'),
    bytes: Buffer.from(encode(f.plan.target.east)).toString('base64') });
  fs.writeFileSync(f.journal, encode(journal));
  const { service } = lockedJob(f);
  expect(service.recoverPendingPublicationAtStartup()).toBe(true);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(fs.readFileSync(f.active('east'))).toEqual(bytes);
  expect(() => service.cameraRetirement.registration('east')).toThrow();
  expect(() => service.cameraRetirement.registration('west')).toThrow();
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
});

test.each([false, true])('an identical historical row cannot authorize a re-created camera (published: %s)', published => {
  const f = fixture();
  f.seed('east'); f.seed('west');
  const before = [f.active('east'), f.active('west')].map(file => [fs.statSync(file).ino, fs.readFileSync(file)]);
  const journal = JSON.parse(f.pending(false, published));
  journal.manifests.push({ path: path.join(path.dirname(f.registryFile), 'east', 'terrarium.json'),
    bytes: Buffer.from(encode(f.plan.target.east)).toString('base64') });
  fs.writeFileSync(f.journal, encode(journal));
  const historic = { ...f.target, terrariums: [...f.target.terrariums, { id: 'other' }] };
  f.plan = makeRegistryPlan(historic, { ...historic, terrariums: [...historic.terrariums, { id: 'third' }] }, ['third'], r => r.terrariums);
  const service = f.open();
  service.setCameraRecovery({ ordinaryCameraRestore: () => ({ plan: f.plan, before: historic, created: ['third'] }) });
  expect(service.recoverPendingPublicationAtStartup()).toBe(true);
  expect(() => f.open().cameraRetirement.registration('east')).toThrow();
  expect(f.open().cameraRetirement.isHeld('west')).toBe(published);
  expect([f.active('east'), f.active('west')].map(file => [fs.statSync(file).ino, fs.readFileSync(file)])).toEqual(before);
});

test.each([false, true])('independent legacy removal can retain a restored ID without claiming the restore (published: %s)', published => {
  const f = fixture();
  f.seed('east'); f.seed('west'); f.seed('other');
  const original = ['east', 'west', 'other'].map(id => fs.readFileSync(f.active(id)));
  const checkpoint = { ...f.before, terrariums: [...f.before.terrariums, { id: 'other' }] };
  const preimage = { ...f.target, terrariums: [...checkpoint.terrariums, f.plan.target.east] };
  const removal = { version: 1, registry: Buffer.from(encode(f.target)).toString('base64'), manifests: [] };
  fs.writeFileSync(f.registryFile, encode(published ? f.target : preimage));
  fs.writeFileSync(f.journal, JSON.stringify(removal));
  const { service } = lockedJob(f, checkpoint);
  expect(service.recoverPendingPublicationAtStartup()).toBe(true);
  expect(service.loadRegistry({ strict: true })).toEqual(f.target);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
  expect(() => f.open().cameraRetirement.registration('east')).toThrow();
  expect(f.open().cameraRetirement.isHeld('west')).toBe(published);
  expect(['east', 'west', 'other'].map(id => fs.readFileSync(f.active(id)))).toEqual(original);
});

test.each([['active', false], ['inactive', false], ['active', true], ['inactive', true]])(
  'an identical later removal journal cannot retire a subsequent %s camera (completed: %s)', (kind, completed) => {
  const f = fixture();
  f.plan.publication.completed = completed;
  const { service, registryJob } = lockedJob(f);
  const prior = require('../lib/services/registry').createRegistryService({ fs: f.storage, path,
    notesDir: path.dirname(f.registryFile), registryFile: f.registryFile });
  const originalJournal = JSON.parse(f.pending(false, false));
  prior.recoverPendingPublicationAtStartup();
  expect(fs.existsSync(f.journal)).toBe(false);
  f.seed('east');
  if (kind === 'inactive') fs.renameSync(f.active('east'), f.inactive);
  const file = kind === 'active' ? f.active('east') : f.inactive;
  const identity = [fs.statSync(file).ino, fs.readFileSync(file)];
  prior.mutateRegistryDurablySync(current => ({ ...current, terrariums: [...current.terrariums, { id: 'later' }] }));
  f.storage.rmSync = (name, ...args) => name === f.journal ? fail() : fs.rmSync(name, ...args);
  expect(managerFor(f, prior).deleteTerrarium('later', { preserveData: true }).status).toBe(500);
  expect(JSON.parse(fs.readFileSync(f.journal))).toEqual(originalJournal);
  expect(fs.readFileSync(f.registryFile, 'utf8')).toBe(encode(f.target));
  f.storage.rmSync = fs.rmSync;
  expect(service.recoverPendingPublicationAtStartup()).toBe(true);
  expect(fs.existsSync(file)).toBe(true);
  expect([fs.statSync(file).ino, fs.readFileSync(file)]).toEqual(identity);
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
  const resume = jest.fn(() => service.confirmOrdinaryRegistryPublication(registryJob));
  try { resume(); } catch { /* A completed legacy checkpoint still needs vacancy. */ }
  expect(resume.mock.results[0].type).toBe(completed ? 'throw' : 'return');
  expect(resume.mock.results[0].value).not.toBe(true);
  expect(() => f.open().cameraRetirement.registration('east')).toThrow();
  const again = f.open();
  again.recoverPendingPublicationAtStartup();
  again.ensureTerrariumManifests();
  expect(() => again.cameraRetirement.registration('east')).toThrow();
  expect([fs.statSync(file).ino, fs.readFileSync(file)]).toEqual(identity);
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
  // A separately established camera retains its own availability.
  again.mutateRegistryDurablySync(current => ({ ...current, terrariums: [...current.terrariums, { id: 'independent' }] }));
  f.seed('independent');
  expect(again.cameraRetirement.registration('independent')).toBeTruthy();
  expect(() => again.cameraRetirement.registration('east')).toThrow();
});

test('an interrupted plan without a repair cannot veto startup after an unrelated edit', () => {
  const f = fixture();
  const { service } = lockedJob(f);
  fs.writeFileSync(f.registryFile, encode({ ...f.before, terrariums: [{ id: 'west', label: 'Renamed' }] }));
  expect(service.deferOrdinaryRestoreRepair({ terrariumId: 'west' })).toBe(false);
  expect(service.deferOrdinaryRestoreRepair({ terrariumId: 'east' })).toBe(false);
  expect(service.recoverPendingPublicationAtStartup()).toBe(false);
  expect(service.loadRegistry({ strict: true }).terrariums[0].label).toBe('Renamed');
});

test('fresh restore preserves an unrelated rename made after checkpointing, including on retry', async () => {
  const f = fixture();
  f.seed('east'); f.seed('west');
  const renamed = { ...f.before, terrariums: [{ id: 'west', label: 'Updated' }] };
  f.plan.repairIds = ['east'];
  delete f.plan.expected.west; delete f.plan.target.west;
  const { service, registryJob } = lockedJob(f);
  fs.writeFileSync(f.registryFile, encode(renamed));
  const target = { ...renamed, terrariums: [...renamed.terrariums, f.plan.target.east] };
  f.storage.linkSync = fail;
  await expect(service.mutateBackupRegistryDurably(() => target, { registryJob })).rejects.toThrow();
  expect(fs.existsSync(f.journal)).toBe(true);
  f.storage.linkSync = fs.linkSync;
  const restarted = lockedJob(f);
  expect(restarted.service.recoverPendingPublicationAtStartup()).toBe(true);
  expect(service.loadRegistry({ strict: true })).toEqual(target);
  expect(fs.existsSync(f.active('east'))).toBe(false);
  expect(fs.existsSync(f.active('west'))).toBe(true);
});

test('a missing ordinary journal with an outstanding job isolates a legacy published addition only', () => {
  const f = fixture();
  f.seed('east'); f.seed('west');
  fs.writeFileSync(f.registryFile, encode(f.target));
  const { service } = lockedJob(f);
  const bytes = fs.readFileSync(f.active('east'));
  service.holdUnsettledCameras(null);
  service.recoverPendingPublicationAtStartup();
  service.ensureTerrariumManifests();
  expect(() => f.open().cameraRetirement.registration('east')).toThrow();
  expect(fs.readFileSync(f.active('east'))).toEqual(bytes);
  expect(f.open().cameraRetirement.registration('west')).toBeTruthy();
});

test('a completed legacy plan without camera proof must establish vacancy before the job can settle', () => {
  const f = fixture();
  fs.writeFileSync(f.registryFile, encode(f.target));
  f.seed('east'); f.seed('west');
  f.plan.publication.completed = true;
  const { service, registryJob } = lockedJob(f);
  const identity = fs.statSync(f.active('east')).ino;
  service.holdUnsettledCameras(null);
  expect(() => service.confirmOrdinaryRegistryPublication(registryJob)).toThrow();
  expect(fs.statSync(f.active('east')).ino).toBe(identity);
  expect(service.cameraRetirement.registration('west')).toBeTruthy();
  expect(service.cameraRetirement.isHeld('east')).toBe(true);
});

test.each([true, false])('changing a reviewed registration fences its in-flight snapshot (config deleted: %s)', async removed => {
  const f = fixture();
  fs.writeFileSync(f.registryFile, encode(f.target));
  f.seed('east'); f.seed('west');
  lockedJob(f).service.holdUnsettledCameras(null);
  fs.writeFileSync(f.registryFile + '.camera-review', '[]');
  const { service } = lockedJob(f);
  service.holdUnsettledCameras(null);
  const active = service.cameraRetirement.registration('east');
  await changeDuringSnapshot(f, service, removed);
  expect(active.controller.signal.aborted).toBe(true);
  expect(f.open().cameraRetirement.isHeld('east')).toBe(!removed);
  expect(service.cameraRetirement.registration('west')).toBeTruthy();
});

for (const phase of ['fresh', 'preimage', 'published']) {
  test.each(['async', 'bound async', 'async generator', 'missing'])(`%s receipt callback refuses typed ${phase} before any writes`,
    kind => rejectAsyncSeal(fixture(), phase, kind));
}

test.each(['fresh', 'preimage', 'published', 'seal retry', 'marker retry'])('typed cleanup evidence preserves a later configuration on Resume: %s', async phase => {
  const f = fixture();
  f.seed('east');
  const service = f.open();
  let attempt;
  if (phase.endsWith('retry')) {
    f.pending(true, false);
    if (phase === 'seal retry') f.options.sealReceipt.mockImplementationOnce(fail);
    else f.storage.renameSync = (from, to) => to.endsWith('.camera-restore') ? fail() : fs.renameSync(from, to);
    [attempt] = await Promise.allSettled([service.resumeRestoreRegistryPublication(f.participant, f.options)]);
    f.storage.renameSync = fs.renameSync;
  }
  expect(attempt?.reason?.message).toBe(phase.endsWith('retry') ? 'synthetic storage fault' : undefined);
  expect(fs.existsSync(f.journal)).toBe(phase.endsWith('retry'));
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(phase === 'seal retry');
  expect(f.options.sealReceipt).toHaveBeenCalledTimes(phase === 'seal retry' ? 1 : 0);
  expect(fs.existsSync(f.active('east'))).toBe(!phase.endsWith('retry'));
  if (phase === 'fresh') await service.mutateRestoreRegistryDurably(() => f.target, { ...f.options, buildParticipant: () => f.participant });
  else {
    if (!phase.endsWith('retry')) f.pending(true, phase === 'published');
    await f.open().resumeRestoreRegistryPublication(f.participant, f.options);
  }
  expect(f.options.sealReceipt).toHaveBeenCalledTimes(phase === 'seal retry' ? 2 : 1);
  expect(fs.existsSync(f.active('east'))).toBe(false);
  f.seed('east');
  const original = [fs.statSync(f.active('east')).ino, fs.readFileSync(f.active('east'))];
  const proof = { receipt: f.participant, job: { registryPlan: f.plan }, registrySnapshot: { registry: f.target, sha256: f.participant.targetSha256 } };
  for (let i = 0; i < 2; i++) {
    const next = f.open();
    next.setCameraRecovery({ readReceipt: () => f.participant });
    next.holdUnsettledCameras(proof);
    expect(next.cameraRetirement.registration('east')).toBeTruthy();
    await next.verifyCompletedRestoreRegistryPublication(f.participant, f.options);
    expect([fs.statSync(f.active('east')).ino, fs.readFileSync(f.active('east'))]).toEqual(original);
  }
});

test.each(['seal interrupted', 'missing marker', 'missing receipt', 'registry replaced'])(
  'incomplete typed evidence cannot clear or delete a later camera: %s', async fault => {
    const f = fixture();
    f.pending(true, false);
    f.seed('east');
    const interrupted = fault === 'seal interrupted';
    if (interrupted) f.options.sealReceipt.mockImplementationOnce(fail);
    const result = await Promise.allSettled([f.open().resumeRestoreRegistryPublication(f.participant, f.options)]);
    expect(result[0].status).toBe(interrupted ? 'rejected' : 'fulfilled');
    expect(fs.existsSync(f.active('east'))).toBe(false);
    f.seed('east');
    const file = f.active('east');
    const original = [fs.statSync(file).ino, fs.readFileSync(file)];
    if (fault === 'missing marker') fs.rmSync(f.registryFile + '.camera-restore');
    if (fault === 'registry replaced') fs.writeFileSync(f.registryFile, encode(f.target));
    const next = f.open();
    const receipt = interrupted || fault === 'missing receipt' ? null : f.participant;
    next.setCameraRecovery({ readReceipt: () => receipt });
    const retry = interrupted ? next.resumeRestoreRegistryPublication(f.participant, f.options)
      : next.verifyCompletedRestoreRegistryPublication(f.participant, f.options);
    await expect(retry).rejects.toThrow();
    expect(fs.existsSync(f.journal)).toBe(interrupted);
    expect([fs.statSync(file).ino, fs.readFileSync(file)]).toEqual(original);
    expect(f.options.sealReceipt).toHaveBeenCalledTimes(1);
  });

test.each(['read', 'write'])('a refused binding %s holds only the affected camera and lets the independent edit finish', fault => {
  const f = fixture();
  fs.writeFileSync(f.registryFile, encode(f.target));
  f.seed('east'); f.seed('west');
  const review = f.registryFile + '.camera-review';
  lockedJob(f).service.holdUnsettledCameras(null);
  fs.writeFileSync(review, '[]');
  const { service } = lockedJob(f);
  service.holdUnsettledCameras(null);
  expect(service.cameraRetirement.registration('east')).toBeTruthy();
  if (fault === 'write') f.storage.renameSync = (source, target) => target === review + '.bindings' ? fail() : fs.renameSync(source, target);
  else f.storage.openSync = (file, ...args) => file === review + '.bindings' ? fail() : fs.openSync(file, ...args);
  service.mutateRegistryDurablySync(current => { current.terrariums[0].name = 'Changed'; return current; });
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(JSON.parse(fs.readFileSync(review))).toEqual(['east']);
  for (const registry of [service, lockedJob(f).service]) {
    registry.holdUnsettledCameras(null);
    expect(registry.loadRegistry({ strict: true }).terrariums[0].name).toBe('Changed');
    expect(registry.cameraRetirement.isHeld('east')).toBe(true);
    expect(registry.cameraRetirement.registration('west')).toBeTruthy();
  }
});

test('a disjoint interrupted job cannot veto another legacy registry publication', () => {
  const f = fixture();
  f.seed('east'); f.seed('west'); f.seed('other');
  const other = { id: 'other' };
  const target = { ...f.before, terrariums: [...f.before.terrariums, other] };
  const manifest = { path: path.join(path.dirname(f.registryFile), 'other', 'terrarium.json'),
    bytes: Buffer.from(encode(other)).toString('base64') };
  fs.writeFileSync(f.journal, encode({ version: 1, registry: Buffer.from(encode(target)).toString('base64'), manifests: [manifest] }));
  const { service } = lockedJob(f);
  expect(service.recoverPendingPublicationAtStartup()).toBe(true);
  expect(service.loadRegistry({ strict: true })).toEqual(target);
  expect(service.cameraRetirement.registration('west')).toBeTruthy();
  expect(() => service.cameraRetirement.registration('other')).toThrow();
  expect(service.cameraRetirement.registration('east')).toBeNull();
  expect(fs.existsSync(f.active('east'))).toBe(true);
  expect(fs.existsSync(f.active('other'))).toBe(true);
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
});

test('a leftover ordinary journal cannot repeat credential removal after confirmation', () => {
  const f = fixture();
  const { service } = lockedJob(f);
  f.pending(false, false);
  f.storage.rmSync = (file, ...args) => file === f.journal ? fail() : fs.rmSync(file, ...args);
  expect(() => service.recoverPendingPublicationAtStartup()).toThrow();
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(true);
  f.storage.rmSync = fs.rmSync;
  f.seed('east');
  const bytes = fs.readFileSync(f.active('east'));
  expect(() => lockedJob(f).service.recoverPendingPublicationAtStartup()).toThrow();
  expect(fs.readFileSync(f.active('east'))).toEqual(bytes);
  expect(fs.existsSync(f.journal)).toBe(true);
});

test('an unsealed restore with two different camera files cannot decide which configuration is obsolete', async () => {
  const f = fixture();
  f.seed('east');
  fs.renameSync(f.active('east'), f.inactive);
  f.seed('east');
  const ids = [f.active('east'), f.inactive].map(file => fs.statSync(file).ino);
  const journal = f.pending(true);
  await expect(f.open().resumeRestoreRegistryPublication(f.participant, f.options)).rejects.toThrow();
  expect([f.active('east'), f.inactive].map(file => fs.statSync(file).ino)).toEqual(ids);
  expect(fs.readFileSync(f.journal, 'utf8')).toBe(journal);
  expect(f.options.sealReceipt).not.toHaveBeenCalled();
});

test('an interrupted occupied creation with an already published target isolates only the new ID', () => {
  const f = fixture();
  f.seed('west'); f.seed('east');
  const original = fs.readFileSync(f.active('east'));
  const entry = { id: 'east', name: 'New', species: 'Example', resident: 'Sample' };
  const target = { ...f.before, terrariums: [...f.before.terrariums, entry] };
  const registry = Buffer.from(encode(target)).toString('base64');
  const creation = { id: 'east', markdown: 'Example', baseline: { bioactive: false, primary_resident_id: 'r',
    residents: [{ id: 'r', name: 'Sample', species: 'Example' }] } };
  const preimageSha256 = digest(encode(f.before));
  const sha256 = digest(JSON.stringify([registry, creation, preimageSha256]));
  const root = path.join(path.dirname(f.registryFile), 'east');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'terrarium.json'), encode(entry));
  fs.writeFileSync(path.join(root, 'enclosure_baseline.json'), encode(creation.baseline));
  fs.writeFileSync(path.join(root, 'enclosure_baseline.txt'), creation.markdown);
  fs.writeFileSync(f.registryFile, encode(target));
  fs.writeFileSync(f.journal, encode({ version: 3, registry, creation, preimageSha256, sha256 }));
  expect(f.open().recoverPendingPublicationAtStartup()).toBe(true);
  expect(fs.readFileSync(f.active('east'))).toEqual(original);
  expect(() => f.open().cameraRetirement.registration('east')).toThrow();
  expect(f.open().cameraRetirement.registration('west')).toBeTruthy();
});

test('ordinary unrelated writes and startup require no camera storage', async () => {
  const f = fixture();
  const cameraRead = jest.fn();
  f.storage.openSync = (file, ...args) => {
    if (file.endsWith('camera-credentials')) { cameraRead(); fail(); }
    return fs.openSync(file, ...args);
  };
  const service = f.open();
  expect(service.recoverPendingPublicationAtStartup()).toBe(false);
  service.ensureTerrariumManifests();
  await service.mutateRegistryDurably(current => ({ ...current, unrelated: 123 }));
  expect(service.loadRegistry({ strict: true }).unrelated).toBe(123);
  expect(cameraRead).not.toHaveBeenCalled();
});

test('legacy camera storage failure isolates the arriving ID without preventing unrelated startup', () => {
  const f = fixture();
  f.seed('east'); f.seed('west');
  f.pending(false, false);
  f.storage.openSync = (file, ...args) => {
    if (file.endsWith('/camera-credentials')) fail();
    return fs.openSync(file, ...args);
  };
  expect(f.open().recoverPendingPublicationAtStartup()).toBe(true);
  f.storage.openSync = fs.openSync;
  const service = f.open();
  expect(() => service.cameraRetirement.registration('east')).toThrow();
  expect(service.cameraRetirement.registration('west')).toBeTruthy();
  expect(fs.existsSync(f.active('east'))).toBe(true);
});

test('a failed final directory sync remains pending across restart even with both camera names absent', async () => {
  const f = fixture();
  f.seed('east');
  fs.renameSync(f.active('east'), f.inactive);
  const journal = f.pending(true);
  f.storage.fsyncSync = fd => {
    if (fs.readlinkSync(`/proc/self/fd/${fd}`) === path.dirname(f.inactive)) fail();
    fs.fsyncSync(fd);
  };
  const recover = () => f.open().resumeRestoreRegistryPublication(f.participant, f.options);
  await expect(recover()).rejects.toThrow();
  expect(fs.existsSync(f.inactive)).toBe(false);
  await expect(recover()).rejects.toThrow();
  expect(fs.readFileSync(f.journal, 'utf8')).toBe(journal);
  expect(f.options.sealReceipt).not.toHaveBeenCalled();
  f.storage.fsyncSync = fs.fsyncSync;
  await recover();
  expect(f.options.sealReceipt).toHaveBeenCalledTimes(1);
});

test.each(['preimage drift', 'target drift', 'invalid history', 'damaged camera'])(
  'ordinary restore never retires unverified storage on %s', async fault => {
    const f = fixture();
    f.seed('east');
    f.storage.linkSync = fail;
    await expect(f.open().mutateBackupRegistryDurably(() => f.target)).rejects.toThrow();
    f.storage.linkSync = fs.linkSync;
    const record = JSON.parse(fs.readFileSync(f.journal));
    if (fault === 'preimage drift') fs.appendFileSync(f.registryFile, '\n');
    if (fault === 'target drift') record.registry = Buffer.from(encode({ ...f.target, unrelated: 1 })).toString('base64');
    if (fault === 'invalid history') record.cameraTransition.change.added.push('west');
    if (fault === 'damaged camera') fs.writeFileSync(f.active('east'), 'not a camera');
    fs.writeFileSync(f.journal, encode(record));
    const before = [f.active('east'), f.registryFile, f.journal].map(file => fs.readFileSync(file));
    expect(() => f.open().recoverPendingPublicationAtStartup()).toThrow();
    expect([f.active('east'), f.registryFile, f.journal].map(file => fs.readFileSync(file))).toEqual(before);
  });

test('a typed preimage does not authorize deletion without a verified plan', async () => {
  const f = fixture();
  f.seed('east');
  const bytes = fs.readFileSync(f.active('east'));
  const record = f.pending(true, false);
  delete f.options.readCameraPlan;
  await expect(f.open().resumeRestoreRegistryPublication(f.participant, f.options)).rejects.toThrow();
  expect(fs.readFileSync(f.active('east'))).toEqual(bytes);
  expect(fs.readFileSync(f.journal, 'utf8')).toBe(record);
  expect(f.options.sealReceipt).not.toHaveBeenCalled();
});

test('an older publisher cannot finish a pending camera restore during rollback', async () => {
  const f = fixture();
  f.seed('east');
  f.storage.linkSync = fail;
  await expect(f.open().mutateBackupRegistryDurably(() => f.target)).rejects.toThrow();
  const record = fs.readFileSync(f.journal);
  const old = require('../lib/services/registry').createRegistryService({ fs, path,
    notesDir: path.dirname(f.registryFile), registryFile: f.registryFile });
  expect(() => old.recoverPendingPublicationAtStartup()).toThrow();
  expect(fs.readFileSync(f.registryFile, 'utf8')).toBe(encode(f.before));
  expect(fs.readFileSync(f.journal)).toEqual(record);
  expect(fs.existsSync(f.active('east'))).toBe(true);
  f.storage.linkSync = fs.linkSync;
  expect(f.open().recoverPendingPublicationAtStartup()).toBe(true);
  expect(fs.existsSync(f.active('east'))).toBe(false);
});

function managerFor(f, service) {
  return require('../lib/services/terrariums').createTerrariumsService({ ...service, fs, path,
    notesDir: path.dirname(f.registryFile), logger: { error: jest.fn() }, renderStates: new Map(),
    getTerrariumTimelapseOutputDir: () => path.join(path.dirname(f.registryFile), 'video') });
}

test.each(['before unlink', 'after unlink', 'replacement', 'sync failure'])(
  'committed removal reconciles only its own inactive camera after restart: %s', phase => {
    const f = fixture();
    fs.writeFileSync(f.registryFile, encode(f.target));
    f.seed('east'); f.seed('west');
    const west = fs.readFileSync(f.active('west'));
    f.storage.rmSync = (file, ...args) => {
      if (file !== f.journal) return fs.rmSync(file, ...args);
      if (phase !== 'before unlink') fs.rmSync(file, ...args);
      fail();
    };
    const service = f.open();
    expect(managerFor(f, service).deleteTerrarium('east', { preserveData: true }).status).toBe(503);
    expect(fs.existsSync(f.inactive)).toBe(true);
    expect(fs.existsSync(f.active('east'))).toBe(false);
    f.storage.rmSync = fs.rmSync;
    if (phase === 'replacement') {
      fs.renameSync(f.inactive, f.inactive + '.original');
      f.seed('east');
      fs.renameSync(f.active('east'), f.inactive);
    }
    const replacement = fs.statSync(f.inactive).ino;
    if (phase === 'sync failure') {
      f.storage.fsyncSync = fd => {
        if (fs.readlinkSync(`/proc/self/fd/${fd}`) === path.dirname(f.inactive)) fail();
        fs.fsyncSync(fd);
      };
    }
    const restarted = f.open();
    restarted.recoverPendingPublicationAtStartup();
    expect(fs.existsSync(f.inactive)).toBe(phase === 'replacement');
    expect(fs.existsSync(f.inactive) && fs.statSync(f.inactive).ino === replacement).toBe(phase === 'replacement');
    expect(restarted.cameraRetirement.isHeld('east')).toBe(['replacement', 'sync failure'].includes(phase));
    f.storage.fsyncSync = fs.fsyncSync;
    const again = f.open();
    again.recoverPendingPublicationAtStartup();
    expect(again.cameraRetirement.isHeld('east')).toBe(phase === 'replacement');
    expect(fs.readFileSync(f.active('west'))).toEqual(west);
  });

test.each([true, false])('a replacement during rollback stays blocked across restart (hold writable: %s)', writable => {
  const f = fixture();
  fs.writeFileSync(f.registryFile, encode(f.target));
  f.seed('east');
  const service = f.open({ writeFileAtomicDurable(io, file, bytes) {
    if (file === f.journal) { f.seed('east'); fail(); }
    if (!writable && file.endsWith('.camera-review')) fail();
    writeFileAtomicDurable(io, file, bytes);
  } });
  const old = service.cameraRetirement.registration('east');
  expect(managerFor(f, service).deleteTerrarium('east', { preserveData: true }).body.code).toBe('CAMERA_RECOVERY_REQUIRED');
  expect(old.retired).toBe(true);
  expect(() => service.cameraRetirement.registration('east')).toThrow();
  expect(() => f.open().cameraRetirement.registration('east')).toThrow();
  expect(() => f.open().cameraRetirement.prepareSave('east')).toThrow();
  expect(fs.existsSync(f.registryFile + '.camera-review')).toBe(writable);
  const originals = [f.active('east'), f.inactive].map(file => [fs.statSync(file).ino, fs.readFileSync(file)]);
  const { scan } = require('../scripts/evergreen-rollback-preflight');
  const result = scan({ notesDir: path.dirname(f.registryFile), maxSchema: 2 });
  expect(result.errors).toContain('registry: conflicting camera files; verify ownership before rollback');
  expect(managerFor(f, f.open()).deleteTerrarium('east', { preserveData: false }).body.code).toBe('CAMERA_REVIEW_REQUIRED');
  expect(fs.existsSync(f.journal)).toBe(false);
  expect([f.active('east'), f.inactive].map(file => [fs.statSync(file).ino, fs.readFileSync(file)])).toEqual(originals);
  expect(f.open().loadRegistry({ strict: true })).toEqual(f.target);
  expect(fs.existsSync(f.active('east'))).toBe(true);
  expect(fs.existsSync(f.inactive)).toBe(true);
});

test.each(['active', 'inactive'])('a Keeper cannot discard a stored %s orphan when claiming an absent ID', async kind => {
  const f = fixture();
  f.seed('east');
  if (kind === 'inactive') fs.renameSync(f.active('east'), f.inactive);
  const file = kind === 'inactive' ? f.inactive : f.active('east');
  const bytes = fs.readFileSync(file);
  const write = jest.fn(fail);
  const service = f.open({ writeFileAtomicDurable: write });
  await expect(service.mutateRegistryDurably(() => f.target)).rejects.toMatchObject({ code: 'CAMERA_REVIEW_REQUIRED' });
  expect(write).not.toHaveBeenCalled();
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(service.loadRegistry({ strict: true })).toEqual(f.before);
});

test('a refused journal write keeps weekly consent and the original camera; durable intent retires both before publication', () => {
  const f = fixture();
  fs.writeFileSync(f.registryFile, encode(f.target));
  f.seed('east');
  const original = fs.readFileSync(f.active('east'));
  const revoke = jest.fn();
  const publications = [];
  let refuse = true;
  const service = f.open({ writeFileAtomicDurable(io, file, bytes) {
    if (file === f.journal && refuse) fail();
    if (file === f.registryFile) publications.push({ revocations: revoke.mock.calls.length, connected: fs.existsSync(f.active('east')) });
    writeFileAtomicDurable(io, file, bytes);
  } });
  service.setRemovalConsentHandler(revoke);
  const manager = require('../lib/services/terrariums').createTerrariumsService({ ...service, fs, path,
    notesDir: path.dirname(f.registryFile), logger: { error: jest.fn() }, renderStates: new Map(),
    getTerrariumTimelapseOutputDir: () => path.join(path.dirname(f.registryFile), 'video') });
  expect(manager.deleteTerrarium('east', { preserveData: true }).status).toBe(500);
  expect(revoke).not.toHaveBeenCalled();
  expect(fs.readFileSync(f.active('east'))).toEqual(original);
  expect(service.loadRegistry({ strict: true })).toEqual(f.target);
  refuse = false;
  expect(manager.deleteTerrarium('east', { preserveData: true }).body.removed).toBe('east');
  expect(publications).toEqual([{ revocations: 1, connected: false }]);
  expect(revoke).toHaveBeenCalledWith('east', { kind: 'enclosure' });
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(f.inactive)).toBe(false);
});
