'use strict';

const fs = require('node:fs');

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

module.exports = { independentChange, interruptRosterRetirement };
