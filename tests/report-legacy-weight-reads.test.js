'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { AS_OF, createService, makePaths } = require('./helpers/report-service-fixture');

describe('pure legacy Data Report weight reads', () => {
  let root, paths, weightsFile;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-report-weights-'));
    paths = makePaths(root);
    const care = path.join(paths.notesDir, 'care');
    fs.mkdirSync(care, { mode: 0o700 });
    weightsFile = path.join(care, 'resident-weights.jsonl');
  });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  const query = { weights: 'true', lengths: 'false', sensors: 'false', notes: 'false',
    targets: 'false', schedules: 'false', residents: 'false', profiles: 'false',
    plants: 'false', cleanup_crew: 'false', substrate: 'false' };

  test('an existing empty ledger reports no measurements without a structured section collector', async () => {
    fs.writeFileSync(weightsFile, '', { mode: 0o600 });
    const { service } = createService(root);
    const result = await service.contextDump(paths, query);
    expect(result.body.markdown).toContain('No weight measurements recorded within the selected local dates.');
    expect(result.body.markdown).not.toContain('Resident Length History');
    expect(fs.readFileSync(weightsFile, 'utf8')).toBe('');
  });

  test('a valid measurement with an empty note remains complete and renders the legacy dash', async () => {
    const row = { version: 2, type: 'resident_weight',
      record_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', resident_id: 'resident-a', terrarium_id: paths.terrarium.id,
      context_epoch: 'a'.repeat(64), request_hash: 'b'.repeat(64), entered_at: AS_OF,
      source_value: '12', source_unit: 'g', grams: '12', measured_date: '2026-10-11', note: '',
      actor: { label: 'Synthetic keeper', kind: 'keeper' }, corrects: null };
    const bytes = Buffer.from(JSON.stringify(row) + '\n');
    fs.writeFileSync(weightsFile, bytes, { mode: 0o600 });
    const { service } = createService(root);
    const result = await service.contextDump(paths, query);
    expect(result.body.markdown).toContain('| 2026-10-11 | resident-a | 12 g | 12 g | — | Current |');
    expect(fs.readFileSync(weightsFile)).toEqual(bytes);
  });

  test('invalid weight evidence is disclosed as unavailable without mutating its original bytes', async () => {
    const bytes = Buffer.from('{"version":2,"type":"resident_weight"}\n');
    fs.writeFileSync(weightsFile, bytes, { mode: 0o600 });
    const { service } = createService(root);
    const result = await service.contextDump(paths, query);
    expect(result.body.markdown).toContain('Resident weights could not be loaded.');
    expect(fs.readFileSync(weightsFile)).toEqual(bytes);
  });
});
