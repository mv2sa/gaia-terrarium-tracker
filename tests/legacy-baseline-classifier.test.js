'use strict';

const { contextEpoch } = require('../lib/occupancy-authority');
const { isLegacyBaseline, classifyBaseline, canonicalizeBaseline } = require('../lib/legacy-baseline-classifier');

function authority() {
  const value = {
    schema_version: 1,
    primary_resident_id: 'r',
    resident: { id: 'r', name: 'R', active: true },
    residents: [{ id: 'r', name: 'R', active: true }],
    periods: [{ resident_id: 'r', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }],
    installation_timezone: 'Etc/UTC',
    provenance: { source: 'test' }
  };
  value.context_epoch = contextEpoch(value);
  return value;
}

test('classifies valid authority, malformed authority, unsupported authority, and legacy variants', () => {
  const valid = authority();
  expect(classifyBaseline(valid)).toMatchObject({ kind: 'schema_v1', value: valid });
  expect(classifyBaseline({ ...valid, context_epoch: 'bad' })).toMatchObject({ kind: 'malformed', errors: expect.any(Array) });
  expect(classifyBaseline({ schema_version: 2 })).toMatchObject({ kind: 'malformed' });

  for (const value of [
    { resident: { id: 'r' } },
    { residents: [{ id: 'r', active: false }] },
    { residents: [{ id: 'r' }], primary_resident_id: null },
    { resident: { id: 'r' }, residents: [{ id: 'r' }] }
  ]) {
    expect(isLegacyBaseline(value)).toBe(true);
    expect(classifyBaseline(value)).toMatchObject({ kind: 'legacy' });
  }
});

test('rejects contradictory, duplicate, and primary-mismatched legacy records', () => {
  for (const value of [
    null,
    [],
    {},
    { resident: [] },
    { resident: { id: 'r', active: 'yes' } },
    { residents: 'bad' },
    { residents: [{ id: 'r' }, { id: 'r' }] },
    { residents: [{ id: 'r' }], primary_resident_id: 7 },
    { residents: [{ id: 'r' }], primary_resident_id: 'other' },
    { residents: [{ id: 'r' }], resident: { id: 'other' } },
    { residents: [{ id: 'r', name: 'R' }], resident: { id: 'r', name: 'Other' } }
  ]) {
    expect(isLegacyBaseline(value)).toBe(false);
    expect(classifyBaseline(value).kind).toBe('malformed');
  }
  expect(classifyBaseline({ schema_version: 0 }).kind).toBe('unsupported');
});

test('canonicalizer preserves authority and migrates legacy, while rejecting other classifications', () => {
  const valid = authority();
  expect(canonicalizeBaseline(valid)).toBe(valid);
  expect(canonicalizeBaseline(valid, { installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-11T12:00:00.000Z', targetSchemaVersion: 2 })).toMatchObject({ schema_version: 2 });
  const migrated = canonicalizeBaseline({ resident: { id: 'r', name: 'R', active: true } }, {
    installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-11T12:00:00.000Z'
  });
  expect(migrated).toMatchObject({ schema_version: 2, primary_resident_id: 'r', residents: [{ id: 'r' }] });
  expect(() => canonicalizeBaseline({ schema_version: 2 })).toThrow(expect.objectContaining({ code: 'BASELINE_MALFORMED' }));
  expect(() => canonicalizeBaseline({ residents: [{ id: 'r' }, { id: 'r' }] })).toThrow(expect.objectContaining({ code: 'BASELINE_MALFORMED' }));
});

test('builds deterministic migration plans binding registry, source and output hashes', () => {
  const { buildMigrationPlan } = require('../lib/legacy-baseline-classifier');
  const registry = { default_terrarium: 'a', terrariums: [{ id: 'b' }, { id: 'a' }, { id: 'ambient', role: 'reference' }] };
  const bytes = Buffer.from(JSON.stringify({ resident: { id: 'r', name: 'R' } }));
  const args = { registry, registryBytes: Buffer.from(JSON.stringify(registry)), sources: new Map([['a', { bytes, value: JSON.parse(bytes), markdownBytes: null, manifestBytes: null }], ['b', { bytes, value: JSON.parse(bytes), markdownBytes: null, manifestBytes: null }]]), installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-11T12:00:00.000Z', renderMarkdown: authority => `# ${authority.primary_resident_id}\n` };
  const first = buildMigrationPlan(args); const second = buildMigrationPlan(args);
  expect(first.migration_required).toBe(true);
  expect(first).toMatchObject({ source_data_format: 1, target_data_format: 2, migration_kind: 'occupancy_schema_v2' });
  expect(first.migration_plan_sha256).toBe(second.migration_plan_sha256);
  expect(first.entries.map(entry => entry.terrarium_id)).toEqual(['a', 'b']);
  expect(first.entries[0]).toMatchObject({ source_kind: 'legacy', migration_required: true, output: { schema_version: 2 } });
});

test('migration plan rejects malformed, unsupported, missing sources and invalid inputs', () => {
  const { buildMigrationPlan } = require('../lib/legacy-baseline-classifier');
  const base = { registry: { terrariums: [{ id: 'a' }] }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-11T12:00:00.000Z', renderMarkdown: () => 'markdown' };
  expect(() => buildMigrationPlan({ ...base, sources: new Map() })).toThrow('missing');
  expect(() => buildMigrationPlan({ ...base, sources: new Map([['a', { bytes: Buffer.from('{}'), value: {} }]]) })).toThrow(expect.objectContaining({ code: 'BASELINE_MALFORMED' }));
  expect(() => buildMigrationPlan({ ...base, sources: new Map([['a', { bytes: Buffer.from('{"schema_version":9}'), value: { schema_version: 9 } }]]) })).toThrow(expect.objectContaining({ code: 'BASELINE_UNSUPPORTED' }));
  expect(() => buildMigrationPlan({ registry: null, sources: new Map(), installationTimezone: 'UTC', migrationInstant: 'bad' })).toThrow('registry');
  expect(() => buildMigrationPlan({ ...base, sources: new Map(), renderMarkdown: null })).toThrow('renderer');
  expect(() => buildMigrationPlan({ ...base, sources: new Map(), migrationInstant: 'bad' })).toThrow('inputs');
});

test('migration plan binds aliases, Markdown, manifests, absent files and registry fallback', () => {
  const { buildMigrationPlan } = require('../lib/legacy-baseline-classifier');
  const registry = { terrariums: [{ id: 'a', resident: 'stale', species: 'stale' }, { id: 'b', resident: 'stale' }] };
  const occupied = Buffer.from(JSON.stringify({ resident: { id: 'r', name: 'R', species: 'fern' } }));
  const empty = Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null }));
  const plan = buildMigrationPlan({ registry, registryBytes: Buffer.from(JSON.stringify(registry)), sources: new Map([
    ['a', { bytes: occupied, value: JSON.parse(occupied), markdownBytes: Buffer.from('old'), manifestBytes: null }],
    ['b', { bytes: empty, value: JSON.parse(empty), markdownBytes: null, manifestBytes: Buffer.from('{}') }]
  ]), installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-11T12:00:00.000Z', renderMarkdown: (_authority,item)=>`# ${item.id}` });
  expect(plan.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: 'a/enclosure_baseline.txt', source_exists: true }),
    expect.objectContaining({ path: 'a/terrarium.json', source_exists: false }),
    expect.objectContaining({ path: 'b/enclosure_baseline.txt', source_exists: false })
  ]));
  expect(plan.entries.find(entry=>entry.terrarium_id==='a').files).toHaveLength(3);
  expect(plan.entries.find(entry=>entry.terrarium_id==='b').files).toHaveLength(3);
  const registryOutput = plan.files.find(file=>file.path==='terrariums.json');
  expect(registryOutput.output_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(plan.files.some(file=>file.source_exists===false)).toBe(true);
});

test('migration plan covers primary alias fallbacks and strict input branches', () => {
  const { buildMigrationPlan } = require('../lib/legacy-baseline-classifier');
  const registry={terrariums:[{id:'a'}]},bytes=Buffer.from(JSON.stringify({residents:[{id:'r'}],primary_resident_id:'r'})),base={registry,registryBytes:Buffer.from(JSON.stringify(registry)),sources:new Map([['a',{bytes,value:JSON.parse(bytes),markdownBytes:null,manifestBytes:null}]]),installationTimezone:'UTC',migrationInstant:'2026-08-11T12:00:00.000Z',renderMarkdown:()=>''};
  const plan=buildMigrationPlan(base);expect(plan.entries[0].files).toHaveLength(3);
  expect(()=>buildMigrationPlan({...base,registry:null})).toThrow('registry');
  expect(()=>buildMigrationPlan({...base,renderMarkdown:null})).toThrow('renderer');
  expect(()=>buildMigrationPlan({...base,installationTimezone:null})).toThrow('inputs');
  expect(()=>buildMigrationPlan({...base,migrationInstant:null})).toThrow('inputs');
  expect(()=>buildMigrationPlan({...base,migrationInstant:'bad'})).toThrow('inputs');
  expect(()=>buildMigrationPlan({...base,registryBytes:null})).toThrow('bytes');
});
