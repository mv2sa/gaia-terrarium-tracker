'use strict';

const fs = require('node:fs');
const path = require('node:path');

function independentChange(f, storage, phase) {
  const occupied = phase.includes('occupied');
  const entry = { id: 'later', name: 'Later', resident: 'Sample', species: 'Example' };
  const creation = { id: entry.id, markdown: 'Example', baseline: { bioactive: false, primary_resident_id: 'r',
    residents: [{ id: 'r', name: entry.resident, species: entry.species }] } };
  const edit = jest.fn(() => f.registry.mutateRegistryDurablySync(r => {
    if (occupied) return { registry: { ...r, terrariums: [...r.terrariums, entry] }, occupiedCreation: creation };
    r.terrariums[0].name = 'Unrelated edit';
    return r;
  }));
  if (phase.includes('rename') || occupied) {
    storage.renameSync = (from, to) => {
      if (phase === 'interrupted occupied preimage' && to === f.registryFile) throw new Error('interrupted creation');
      if (phase === 'interrupted occupied target' && to.endsWith('.camera-restore') &&
          JSON.parse(fs.readFileSync(f.registryFile)).terrariums.at(-1).id === entry.id) throw new Error('confirmation unavailable');
      if (phase === 'interrupted receipt rename' && to.endsWith('.camera-restore')) throw new Error('interrupted confirmation');
      fs.renameSync(from, to);
    };
    storage.rmSync = (file, ...args) => {
      if (phase === 'interrupted rename' && file === f.journal) throw new Error('cleanup interrupted');
      fs.rmSync(file, ...args);
    };
    try { edit(); } catch { /* Verify the exact interruption below. */ }
  }
  expect(edit.mock.results[0]?.type).toBe(phase.startsWith('interrupted') ? 'throw' : phase.includes('rename') || occupied ? 'return' : undefined);
  expect(fs.existsSync(f.journal)).toBe(phase.startsWith('interrupted'));
  expect(JSON.parse(fs.readFileSync(f.registryFile)).terrariums.some(row => row.id === entry.id)).toBe(occupied && !phase.includes('preimage'));
}

function interruptRosterRetirement(storage, registry, lifecycle) {
  storage.renameSync = (source, target) => {
    if (target.endsWith('.camera-restore') && !JSON.parse(fs.readFileSync(source)).value.repairs.length) throw new Error('retirement interrupted');
    fs.renameSync(source, target);
  };
  try { expect(() => registry.recoverPendingPublicationAtStartup(lifecycle)).toThrow('retirement interrupted'); }
  finally { storage.renameSync = fs.renameSync; }
}

async function changeDuringSnapshot(f, service, removeConfig) {
  const started = Promise.withResolvers();
  const frame = Promise.withResolvers();
  const app = require('express')();
  app.use(require('../../routes/camera-live').createCameraLiveRouter({
    authDir: path.join(path.dirname(f.registryFile), 'auth'),
    cameraRetirement: service.cameraRetirement,
    createClient: ({ signal }) => ({ getSnapshot() { started.resolve(signal); return frame.promise; } })
  }));
  const client = require('supertest')(app);
  const url = '/api/cameras/east/config';
  const editor = await client.get(url).expect(200);
  const pending = client.get('/api/cameras/east/live').then(res => res);
  const signal = await started.promise;
  try {
    const removed = removeConfig && await client.delete(url).set('X-Camera-Revision', editor.headers['x-camera-revision']);
    expect(removed && removed.status).toBe(removeConfig ? 200 : false);
    expect(fs.existsSync(f.active('east'))).toBe(!removeConfig);
    service.mutateRegistryDurablySync(r => { r.terrariums[1].name = 'Changed'; return r; });
  } finally { frame.resolve(Buffer.from([255, 216, 255])); }
  const response = await pending;
  expect([signal.aborted, response.status, response.body.code]).toEqual([true, 404, 'CAMERA_NOT_CONFIGURED']);
  await client.get(url).expect(removeConfig ? 200 : 503);
}

async function rejectAsyncSeal(f, phase, kind) {
  f.seed('east');
  if (phase !== 'fresh') f.pending(true, phase === 'published');
  const files = [f.registryFile, f.journal, f.active('east'), f.inactive, f.registryFile + '.camera-restore'];
  const identities = () => files.map(file => fs.existsSync(file) && [fs.statSync(file).ino, fs.readFileSync(file)]);
  const before = identities();
  const called = jest.fn();
  const options = { ...f.options, buildParticipant: () => f.participant, async sealReceipt() { called(); } };
  if (kind === 'bound async') options.sealReceipt = options.sealReceipt.bind(null);
  if (kind === 'async generator') options.sealReceipt = async function* () { called(); yield true; };
  if (kind === 'missing') delete options.sealReceipt;
  const mutate = jest.fn(() => f.target);
  const service = f.open();
  const run = phase === 'fresh' ? service.mutateRestoreRegistryDurably(mutate, options)
    : service.resumeRestoreRegistryPublication(f.participant, options);
  await expect(run).rejects.toThrow('sealReceipt must be synchronous');
  expect(called).not.toHaveBeenCalled();
  expect(mutate).not.toHaveBeenCalled();
  expect(identities()).toEqual(before);
}

module.exports = { independentChange, interruptRosterRetirement, changeDuringSnapshot, rejectAsyncSeal };
