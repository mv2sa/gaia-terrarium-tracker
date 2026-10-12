'use strict';

const fs = require('fs');
const path = require('path');
const { makeProfile, RESIDENT_ID } = require('../../../lib/resident-profile-schema');
const { sha256 } = require('./file-jsonl');
const { contextEpoch, validateOccupancyAuthority } = require('../../../lib/occupancy-authority');
const { createAtomicBaselinePersistence, createDurableAtomicWriter } = require('../../../lib/occupancy-persistence');
const { createFilePublisher } = require('./file-store');
const { seedFileInventory } = require('./file-seed');
const { SECRET_CANARY } = require('./file-admission');
const { AUTHORITY_FORMAT, AUTHORITY_VERSION, RESERVATIONS_FORMAT, RESERVATIONS_VERSION } = require('./file-native-contracts');

// Deliberately opaque generated media, not a JPEG/hardware qualification.
function createValidMinimalJpeg() { return Buffer.from('generated-media-payload-not-jpeg-qualified'); }

function createFileFixtureFactory({ root, scale = 16, terrariumIds = ['terra-1', 'terra-2'],
  incarnations = { N: 'inc-n-fixture-1', T: 'inc-t-fixture-1', R: 'inc-r-fixture-1' }, fault = () => {} } = {}) {
  if (!path.isAbsolute(root || '') || !Number.isSafeInteger(scale) || scale <= 0) throw new TypeError('Absolute generated root and positive scale required');
  if (fs.existsSync(root)) {
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) || fs.readdirSync(root).length) throw new Error('Fresh private empty fixture root required');
  } else fs.mkdirSync(root, { mode: 0o700 });
  const roots = Object.fromEntries(['N', 'T', 'R'].map(key => [key, path.join(root, key)]));
  for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 });
  const journalRoot = path.join(root, 'journal');
  const registry = { version: 1, terrariums: terrariumIds.map(id => ({ id, name: `Generated ${id}`, has_camera: false, has_sensors: false })),
    contexts: {}, mediaOwners: { '2026/10/01/frame-001.jpg': terrariumIds[0] } };
  const write = createDurableAtomicWriter({ fs });
  const baselinePersistence = createAtomicBaselinePersistence({ fs, writeDurably: write });
  const put = (rootKey, relative, bytes) => {
    const file = path.join(roots[rootKey], relative); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    write(file, bytes); return file;
  };
  for (const tid of terrariumIds) {
    fs.mkdirSync(path.join(roots.N, tid), { mode: 0o700 });
    fs.mkdirSync(path.join(roots.R, tid), { mode: 0o700 });
    const proposedId = `resident-${tid}-1`;
    const residentId = RESIDENT_ID.test(proposedId) ? proposedId : `resident-${sha256(Buffer.from(tid)).slice(0, 16)}`;
    const baseline = { schema_version: 2, installation_timezone: 'Etc/UTC', residents: [{ id: residentId, active: true }],
      primary_resident_id: residentId, periods: [{ resident_id: residentId, start_at: '2020-01-01T00:00:00Z', end_at: null,
        arrival_date: '2020-01-01', departure_date: null, recognition_namespace: `generated-${tid}`, primary: true }], provenance: { source: 'test' } };
    baseline.context_epoch = contextEpoch(baseline);
    if (!validateOccupancyAuthority(baseline).valid) throw new Error('Generated baseline schema invalid');
    registry.contexts[tid] = baseline.context_epoch;
    baselinePersistence({ jsonFile: path.join(roots.N, tid, 'enclosure_baseline.json'),
      markdownFile: path.join(roots.N, tid, 'enclosure_baseline.txt'), baseline, markdown: `Generated baseline ${tid}\n` });
    put('N', `${tid}/terrarium.json`, JSON.stringify({ id: tid, has_camera: false, has_sensors: false }));
    put('N', `${tid}/config.json`, '{}');
    put('N', `${tid}/care/resident-weight-preferences.json`, '{"version":1,"residents":{}}');
    put('N', `${tid}/care/resident-length-preferences.json`, '{"version":1,"residents":{}}');
    const lines = Array.from({ length: scale }, (_, index) => JSON.stringify({ generated: true, ordinal: index, resident_id: residentId })).join('\n') + '\n';
    put('N', `${tid}/care/resident-weights.jsonl`, lines);
    put('N', `${tid}/care/resident-lengths.jsonl`, lines);
    put('N', `${tid}/observations/2026-10-01-observations.jsonl`, Buffer.from(lines + '\r\nmalformed\n{"resident_sighted":true'));
    put('R', `${tid}/${residentId}.json`, JSON.stringify(makeProfile({ terrariumId: tid, residentId, story: 'Generated profile', highlights: [] })));
    put('N', `${tid}/notes/user-field-notes.txt`, 'Generated safe unclassified data\n');
    put('N', `${tid}/sensors/2026-10-01-sensors.jsonl`, '{"generated_cache":true}\n');
    put('N', `${tid}/photos/upload.bin`, Buffer.from('generated-upload'));
  }
  put('N', 'terrariums.json', JSON.stringify(registry));
  put('N', 'keeper-continuity/events.json', JSON.stringify({ format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: [] }));
  put('N', 'keeper-continuity/reservations.json', JSON.stringify({ format: RESERVATIONS_FORMAT, version: RESERVATIONS_VERSION, reservations: [] }));
  put('T', '2026/10/01/frame-001.jpg', createValidMinimalJpeg());
  const publisher = createFilePublisher({ journalRoot, roots, incarnations, registry, fault,
    writers: { 'enhanced-seed': { categories: ['registry', 'baseline', 'config', 'prefs', 'care', 'obs', 'profile', 'continuity', 'media', 'safe-unclassified'] } } });
  return { root, journalRoot, roots, incarnations, registry, publisher, baselinePersistence, atomicWriterN: write,
    seedAllCategories: () => seedFileInventory({ publisher, roots, registry }),
    injectMisplacedSecret(tid) { return put('N', `${tid}/auth/misplaced.env.key.pem`, `SECRET_KEY=${SECRET_CANARY}\n`); },
    cleanup() { publisher.close(); fs.rmSync(root, { recursive: true }); } };
}

module.exports = { createValidMinimalJpeg, createFileFixtureFactory };
