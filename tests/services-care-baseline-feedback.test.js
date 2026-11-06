'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCareService } = require('../lib/services/care');
const { createBaselineService } = require('../lib/services/baseline');
const { contextEpoch } = require('../lib/occupancy-authority');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'services-care-baseline-feedback-'));
beforeEach(() => fs.mkdirSync(root, { recursive: true }));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function baselineService(overrides = {}) {
  const care = createCareService();
  return createBaselineService({
    fs,
    getTerrariumPaths: id => ({ terrariumId: id, notesDir: path.join(root, id),
      baselineJsonFile: path.join(root, id, 'enclosure_baseline.json'), baselineFile: path.join(root, id, 'enclosure_baseline.txt'),
      terrarium: { id, name: 'Display Tank', species: 'Crested gecko' } }),
    defaultGeneralInstructions: 'Default general instructions.', normalizeBaselineResidents: data => data,
    normalizeBaselineEnclosure: enclosure => ({ ...(enclosure || {}), camera_location: enclosure?.camera_location || 'unknown' }),
    normalizeCareProfile: (raw = {}, index = 0, usedIds = new Set()) => {
      let id = raw.id || String(raw.species || raw.common_name || `care-profile-${index + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `care-profile-${index + 1}`;
      let suffix = 2;
      while (usedIds.has(id)) id = `${id}-${suffix++}`;
      usedIds.add(id);
      return { id, species: raw.species || '', common_name: raw.common_name || '', care_sheet: raw.care_sheet || '', source: raw.source || 'missing', environment_targets: care.sanitizeEnvironmentTargets(raw.environment_targets || {}), notes: [] };
    },
    careProfileForSpecies: (species, profiles) => profiles.find(profile => profile.species === species) || null,
    slugifyResidentId: (value, fallback) => String(value || fallback).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || fallback,
    sanitizeEnvironmentTargets: care.sanitizeEnvironmentTargets,
    formatScheduleEntry: entry => `${entry.label || entry.id}:${entry.start_time || ''}-${entry.end_time || ''}`,
    cameraLocationLabel: value => `camera:${value || 'unknown'}`,
    persistBaseline: ({ jsonFile, markdownFile, baseline, markdown }) => {
      fs.mkdirSync(path.dirname(jsonFile), { recursive: true });
      fs.writeFileSync(jsonFile, JSON.stringify(baseline, null, 2)); fs.writeFileSync(markdownFile, markdown);
      return baseline;
    }, ...overrides
  });
}

test('normalizes manual care profiles, preserves historical acceptances, and writes synchronized files', () => {
  const service = baselineService();
  expect(service.emptyBaseline()).toMatchObject({ resident: { id: 'resident', active: true }, care_profiles: [{ id: 'resident-species' }], general_instructions: 'Default general instructions.' });
  const normalized = service.normalizeBaselineCareProfiles({ primary_resident_id: 'gaia', resident: { id: 'gaia' },
    residents: [{ id: 'gaia', species: 'Gecko', care_profile_id: 'explicit' }, { id: 'mossy', species: 'Mossy frog', care_profile_id: '' }, { id: 'newbie', species: 'New Species', care_profile_id: null }],
    care_profiles: [{ id: 'explicit', species: 'Gecko', source: 'missing' }, { species: 'Other' }], care_sheet: 'Keeper sheet',
    environment_targets: { humidity: { min_pct: 50, max_pct: 60 } }, care_reconciliation_acceptances: [{ key: 'historical', parameter: 'temperature_day' }] });
  expect(normalized.resident).toMatchObject({ id: 'gaia', active: true, care_profile_id: 'explicit' });
  expect(normalized.residents.find(r => r.id === 'mossy').care_profile_id).toBe('');
  expect(normalized.residents.find(r => r.id === 'newbie').care_profile_id).toBe('new-species');
  expect(normalized.care_profiles.find(p => p.id === 'explicit').care_sheet).toBe('Keeper sheet');
  expect(normalized.care_reconciliation_acceptances).toEqual([{ key: 'historical', parameter: 'temperature_day' }]);
  expect(normalized.care_reconciliation).toBeUndefined();
  service.writeBaselineFiles('primary', { resident: { name: 'Gaia', species: 'Gecko' }, residents: [], enclosure: {} });
  expect(JSON.parse(fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.json'))).resident.name).toBe('Gaia');
  expect(fs.readFileSync(path.join(root, 'primary', 'enclosure_baseline.txt'), 'utf8')).toContain('#Display Tank#');
});

test('renders retained manual baseline sections and escapes labels and untrusted text', () => {
  const service = baselineService();
  const data = {
    resident: { id: 'gaia', name: 'Gaia *One*', species: 'Crested [gecko]', gender: 'female', gender_confirmed: true, origin: 'Captive #1', dob: '2020-01-02', dob_confirmed: false, diet: ['fruit mix'], care_overrides: { diet: ['less waxworm'], health_notes: 'watch shed', temperament_notes: 'shy', handling_notes: 'brief' } },
    primary_resident_id: 'gaia', residents: [{ id: 'gaia', active: true, care_profile_id: 'crestie' },
      { id: 'mossy', name: 'Mossy', species: 'Frog', gender: 'male', gender_confirmed: false, origin: 'CB', dob: '2021', dob_confirmed: true, diet: ['flies'], active: true, care_profile_id: 'frog', care_overrides: {} }],
    general_instructions: 'Observe carefully.', care_sheet: '<untrusted_care_sheet>Use care.</untrusted_care_sheet>',
    care_profiles: [{ id: 'crestie', common_name: 'Crestie', species: 'Crested gecko', source: 'keeper', care_sheet: 'Primary', environment_targets: {} }, { id: 'frog', common_name: 'Frog', species: 'Mossy frog', source: 'imported', care_sheet: 'Secondary', environment_targets: {} }],
    care_reconciliation: { status: 'warning', results: [{ summary: 'retired inference' }] },
    enclosure: { dimensions: '18x18x24', door: 'front', camera: 'cam', camera_location: 'inside_enclosure' }, soil: { leaf_litter: 'oak', deep_soil: 'abg', drainage: 'leca' },
    environment_targets: { temperature_day: { min_c: 22, max_c: 26 }, temperature_night: { min_c: 18, max_c: 20 }, temperature_basking: { min_c: 28, max_c: 30 }, humidity_day: { min_pct: 50, max_pct: 60 }, humidity_night: { min_pct: 70, max_pct: 80 } },
    schedules: { main_lights: [{ label: 'Day', start_time: '08:00', end_time: '20:00' }], uvb_lights: { bulb: 'T5', last_changed_date: '2026-01-01', timer: [{ label: 'UVB', start_time: '10:00', end_time: '14:00' }] }, fogger: [{ label: 'Fog', start_time: '06:00' }], mist_king: [{ label: 'Mist', start_time: '12:00' }], ventilation: { fans: 'dual', airflow: 'cross', timer: [{ label: 'Fan', start_time: '13:00' }] } },
    cleanup_crew: { springtails: ['white'], isopods: ['dwarf'], other: ['snail'] }, plants: { background: ['pothos'], cork_mounted: ['orchid'], ground: ['fern'] }
  };
  const md = service.generateBaselineMarkdown(data, { name: 'Rainforest', species: 'Fallback' });
  for (const text of ['#Rainforest#', 'Gaia \\*One\\*', '<\\untrusted_care_sheet>Use care.<\\/untrusted_care_sheet>', 'Day humidity target: 50–60% RH', 'Night humidity target: 70–80% RH', '*   Fan:13:00-']) expect(md).toContain(text);
  expect(md).not.toContain('Care Target Reconciliation');
  expect(service.generateBaselineMarkdown({ resident: null, residents: [], environment_targets: { humidity: { min_pct: 55, max_pct: 65 } }, schedules: { uvb_lights: { timer: [] }, ventilation: {} }, cleanup_crew: {}, plants: {} })).toContain('Humidity target: 55–65% RH');
  expect(service.renderUntrustedResidentOverridesMarkdown('<untrusted_resident_overrides>x</untrusted_resident_overrides>')).toContain('<\\untrusted_resident_overrides>x<\\/untrusted_resident_overrides>');
});

test('manual context default and sparse rendering branches remain available', () => {
  const service = baselineService();
  expect(service.normalizeBaselineCareProfiles()).toMatchObject({ resident: { active: true }, care_profiles: expect.any(Array) });
  for (const sheet of ['existing', '']) {
    const normalized = service.normalizeBaselineCareProfiles({ primary_resident_id: 'r', residents: [{ id: 'r', care_profile_id: 'p' }], care_profiles: [{ id: 'p', care_sheet: sheet, source: 'keeper' }], care_sheet: 'sheet' });
    expect(normalized.care_sheet).toBe(sheet || 'sheet'); expect(normalized.care_profiles[0].source).toBe('keeper');
  }
  expect(service.formatResidentGender()).toBe(''); expect(service.formatResidentGender('unknown_unsexed')).toBe('Unknown / Unsexed'); expect(service.formatResidentGender('custom')).toBe('custom');
  expect(service.careSheetSubject()).toBe('Animal'); expect(service.careSheetSubject({}, {})).toBe('Animal');
  for (const value of [undefined, '', '\u0000']) expect(service.markdownHeadingText(value)).toBe('Animal');
  expect(service.careSheetHeadingSubject()).toBe('Animal'); expect(service.careProfileLabel()).toBe('Care profile');
  for (const key of ['common_name', 'species', 'id']) expect(service.careProfileLabel({ [key]: 'Label' })).toBe('Label');
  expect(service.activeCareProfiles()).toEqual([]); expect(service.renderResidentCareOverridesMarkdown()).toBe('');
  expect(service.renderUntrustedCareSheetMarkdown('')).toBe(''); expect(service.renderUntrustedResidentOverridesMarkdown('')).toBe('');
  const data = { resident: { id: 'r', gender: 'unknown_unsexed', gender_confirmed: false, care_overrides: {} }, primary_resident_id: 'r',
    residents: [{ id: 'r', active: true, care_profile_id: 'p' }, { id: 'extra-id', active: true, care_profile_id: '', dob: '2022', dob_confirmed: false, care_overrides: {} }],
    enclosure: { name: 'Named enclosure', camera_location: '' }, care_profiles: [{ id: 'p', environment_targets: {} }],
    environment_targets: { humidity_day: { min_pct: 55, max_pct: 65 }, humidity_night: { min_pct: 55, max_pct: 65 } }, schedules: { uvb_lights: { timer: null }, ventilation: { fans: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] }, plants: { background: [], cork_mounted: [], ground: [] } };
  const md = service.generateBaselineMarkdown(data);
  for (const text of ['#Named enclosure#', 'Humidity target: 55–65% RH', '###extra-id###']) expect(md).toContain(text);
  for (const [key, min, max] of [['humidity_day', 44, 55], ['humidity_night', 66, 77]]) {
    const sparse = service.generateBaselineMarkdown({ resident: { id: 'r', care_overrides: {} }, primary_resident_id: 'r', residents: [{ id: 'r', active: true }], enclosure: {}, environment_targets: { [key]: { min_pct: min, max_pct: max } } }, { species: 'Terrarium species' });
    expect(sparse).toContain(`Humidity target: ${min}–${max}% RH`); expect(sparse).toContain('Primary resident - Terrarium species');
  }
  expect(service.generateBaselineMarkdown({ resident: { id: 'r', care_overrides: {} }, primary_resident_id: 'r', residents: null, enclosure: {} })).toContain('Primary resident');
  expect(service.generateBaselineMarkdown({ resident: { id: 'r', care_overrides: {} }, primary_resident_id: 'r', residents: [{ id: 'r', active: true, care_profile_id: 'a' }, { id: 's', active: true, care_profile_id: 'b' }], care_profiles: [{ id: 'a', common_name: 'A', environment_targets: {} }, { id: 'b', source: '', care_sheet: '', environment_targets: {} }] })).toContain('Source: unknown');
});

test('enclosure change log preserves nested diffs, multiset comparison and retention limits', () => {
  const service = baselineService();
  for (const [input, text] of [[undefined, 'unset'], [null, 'null'], ['', 'empty'], [true, 'true']]) expect(service.formatChangeValue(input)).toBe(text);
  expect(service.formatChangeValue({ text: 'x'.repeat(160) })).toHaveLength(140);
  expect(service.normalizeForCompare({ b: 2, a: [{ z: 1 }] })).toEqual({ a: [{ z: 1 }], b: 2 });
  expect(service.stableValue({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  expect(service.arrayMultisetEqual([{ id: 'a' }, { id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'b' }, { id: 'a' }])).toBe(true);
  expect(service.arrayMultisetEqual([{ id: 'a' }], [{ id: 'b' }])).toBe(false);
  const previous = { enclosure: { dimensions: 'old', unchanged: 'same' }, soil: { layers: [{ a: 1 }, { b: 2 }] }, schedules: { main_lights: [{ id: 'a' }, { id: 'b' }] }, cleanup_crew: { isopods: ['dwarf'] }, plants: { ground: ['fern'] }, enclosure_change_log: Array.from({ length: 99 }, (_, i) => ({ summary: `old ${i}` })) };
  const next = { enclosure: { dimensions: 'new', added: 'yes', unchanged: 'same' }, soil: { layers: [{ a: 1 }, { b: 3 }] }, schedules: { main_lights: [{ id: 'b' }, { id: 'a' }] }, cleanup_crew: { isopods: [] }, plants: { ground: ['fern', 'pothos'] } };
  const changed = service.attachEnclosureChangeLog(next, previous, 'now');
  expect(changed.enclosure_change_log).toHaveLength(100);
  expect(changed.enclosure_change_log.map(event => event.action)).toEqual(expect.arrayContaining(['added', 'removed', 'changed']));
  expect(changed.enclosure_change_log.some(event => event.path === 'schedules.main_lights')).toBe(false);
  const direct = []; service.diffEnclosureValue([{ id: 'a' }], [{ id: 'b' }, { id: 'c' }], 'arr', 'schedule', 'now', direct);
  expect(direct).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'added' }), expect.objectContaining({ action: 'removed' })]));
  const same = []; service.diffEnclosureValue([{ id: 'a' }, { id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'b' }, { id: 'a' }], 'dupes', 'schedule', 'now', same); expect(same).toEqual([]);
  for (const [before, after, action, field] of [[{ old: true }, undefined, 'removed', 'new_value'], [undefined, { next: true }, 'added', 'old_value']]) {
    const changes = []; service.diffEnclosureValue(before, after, 'path', 'hardware', 'now', changes);
    expect(changes).toEqual([expect.objectContaining({ action, [field]: null })]);
  }
  const mixed = []; service.diffEnclosureValue({ a: 1 }, [{ a: 1 }], 'mixed', 'hardware', 'now', mixed); service.diffEnclosureValue([{ a: 1 }], { a: 1 }, 'mixed', 'hardware', 'now', mixed); expect(mixed.length).toBeGreaterThan(0);
  expect(service.attachEnclosureChangeLog({ enclosure: {} }, null, 'now').enclosure_change_log).toEqual([]);
  expect(service.attachEnclosureChangeLog({ enclosure: {}, enclosure_change_log: [{ summary: 'kept' }] }, { enclosure: {} }, 'now').enclosure_change_log).toEqual([{ summary: 'kept' }]);
  expect(service.attachEnclosureChangeLog(null, { enclosure: {}, enclosure_change_log: [] }, 'now').enclosure_change_log[0]).toMatchObject({ action: 'removed', path: 'enclosure' });
  const pushed = []; service.pushEnclosureChange(pushed, 'now', 'hardware', 'root_path', 'changed', 'old', 'new');
  expect(pushed[0].summary).toBe('Changed root path: old -> new');
  expect(service.summarizeChange('root_path', 'added', undefined, 'new')).toBe('Added root path: new'); expect(service.summarizeChange('root_path', 'removed', 'old', undefined)).toBe('Removed root path: old');
});

test('baseline authority reads and merges protect topology and historical reference attribution', async () => {
  const service = baselineService();
  const tp = { baselineJsonFile: path.join(root, 'authority.json') };
  const authority = { schema_version: 1, installation_timezone: 'UTC', primary_resident_id: 'r',
    residents: [{ id: 'r', active: true, name: 'Manual', reference_photo_scores: { head: { recognition_namespace: 'original' } } }],
    periods: [{ resident_id: 'r', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }], provenance: { source: 'test' } };
  authority.context_epoch = contextEpoch(authority);
  const write = value => fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(value));
  expect(() => service.readAuthority(tp, fs)).toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' }));
  write({}); expect(() => service.readAuthority(tp, fs)).toThrow('malformed_authority');
  write(authority);
  expect(service.authorityRead(tp, fs)).toMatchObject({ outcome: 'active', data: { resident: { id: 'r' } } });
  expect(baselineService({ now: () => '2025-01-01T00:00:00Z' }).authorityRead(tp, fs)).toMatchObject({ outcome: 'not_applicable', data: { resident: null } });
  expect(() => baselineService({ now: () => 'bad' }).authorityRead(tp, fs)).toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' }));
  const ambiguous = { ...authority, residents: [...authority.residents, { id: 'other', active: true }],
    periods: [ { ...authority.periods[0], primary: false }, { resident_id: 'other', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: false }] };
  ambiguous.context_epoch = contextEpoch(ambiguous);
  write(ambiguous);
  expect(() => service.authorityRead(tp, fs)).toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_AMBIGUOUS' }));
  write(authority);
  for (const requested of [{ schema_version: 2 }, { residents: null }, { residents: [] }, { residents: [{ id: 'other', active: true }] }, { residents: [{ id: 'r', active: false }] }]) {
    expect(() => service.mergeAuthority(tp, fs, requested)).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  }
  for (const mode of ['residents', 'resident']) {
    const resident = { id: 'r', active: true, name: 'Updated', reference_photo_scores: { head: { recognition_namespace: 'forged' }, profile: null } };
    const requested = { schema_version: 1, manual: 'kept', [mode]: mode === 'residents' ? [resident] : resident };
    const merged = service.mergeAuthority(tp, fs, requested);
    expect(merged.authority.manual).toBe('kept');
    expect(merged.authority.residents[0].reference_photo_scores).toEqual({ head: { recognition_namespace: 'original' }, profile: {} });
    expect(merged.envelope.data.resident.name).toBe('Updated');
  }
  for (const requested of [undefined, {}, { residents: [{ id: 'r', active: true }] }, { resident: { name: 'Updated' } }]) expect(service.mergeAuthority(tp, fs, requested).envelope.outcome).toBe('active');
  const noScores = { ...authority, residents: [{ id: 'r', active: true }] }; noScores.context_epoch = contextEpoch(noScores); write(noScores);
  service.mergeAuthority(tp, fs, { residents: [{ id: 'r', active: true, reference_photo_scores: { head: null } }] });
  service.mergeAuthority(tp, fs, { resident: { reference_photo_scores: { head: null } } });
  service.mergeAuthority(tp, fs, { residents: [{ id: 'r', active: true }] }); service.mergeAuthority(tp, fs, { resident: { name: 'Updated' } });
  await service.assertRepairClear(tp); service.setRepairFence(async () => {}); await service.assertRepairClear(tp);
});

test('baseline profile merges accept unchanged multi-resident order but reject topology changes', () => {
  const service = baselineService();
  const tp = { baselineJsonFile: path.join(root, 'multi-resident-authority.json') };
  const authority = {
    schema_version: 2,
    installation_timezone: 'UTC',
    primary_resident_id: 'resident-b',
    residents: [
      { id: 'resident-a', name: 'Resident A', active: true, reference_photo_scores: { head: { recognition_namespace: 'resident-a-original' } } },
      { id: 'resident-b', name: 'Resident B', active: true, reference_photo_scores: { head: { recognition_namespace: 'resident-b-original' } } }
    ],
    periods: [
      { resident_id: 'resident-a', start_at: '2020-01-01T00:00:00.000Z', end_at: null, arrival_date: null, departure_date: null, recognition_namespace: 'period-resident-a', primary: false },
      { resident_id: 'resident-b', start_at: '2020-02-01T00:00:00.000Z', end_at: null, arrival_date: null, departure_date: null, recognition_namespace: 'period-resident-b', primary: true }
    ],
    provenance: { source: 'multi-resident-profile-merge-test' }
  };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(tp.baselineJsonFile, JSON.stringify(authority));

  const updatedResidents = [
    { ...authority.residents[0], name: 'Updated Resident A', origin: 'Synthetic origin A' },
    { ...authority.residents[1], name: 'Updated Resident B', origin: 'Synthetic origin B' }
  ];
  const merged = service.mergeAuthority(tp, fs, { residents: updatedResidents, resident: updatedResidents[1] });
  expect(merged.authority.residents.map(resident => resident.id)).toEqual(['resident-a', 'resident-b']);
  expect(merged.authority.residents.map(resident => resident.name)).toEqual(['Updated Resident A', 'Updated Resident B']);
  expect(merged.authority.primary_resident_id).toBe('resident-b');
  expect(merged.authority.periods).toEqual(authority.periods);
  expect(merged.envelope.data.residents).toEqual(merged.authority.residents);

  const topologyChanges = [
    { residents: [...updatedResidents].reverse() },
    { residents: [updatedResidents[0]] },
    { residents: [updatedResidents[0], { ...updatedResidents[1], id: 'replacement-resident' }] },
    { residents: [updatedResidents[0], { ...updatedResidents[1], active: false }] },
    { primary_resident_id: 'resident-a' }
  ];
  for (const requested of topologyChanges) {
    expect(() => service.mergeAuthority(tp, fs, requested)).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  }
});

test('authority Markdown preserves null-primary semantics and sparse keeper hardware', () => {
  const service = baselineService();
  const data = { resident: { id: 'r', dob: '2020-01-01', dob_confirmed: true }, primary_resident_id: 'r',
    residents: [{ id: 'r', active: true }, { id: 's', active: true, species: 'Frog', gender: 'female', gender_confirmed: true }], soil: {}, schedules: {} };
  const md = service.generateBaselineMarkdown(data, {}, { authority: true });
  expect(md).toContain('Date of birth: 2020-01-01'); expect(md).toContain('Gender: Female (confirmed)');
  expect(service.generateBaselineMarkdown({ ...data, primary_resident_id: null }, {}, { authority: true })).not.toContain('##Primary resident');
  const tp = { terrariumId: 'arbitrary', notesDir: root, configFile: path.join(root, 'config.json'), baselineJsonFile: path.join(root, 'raw.json'), baselineFile: path.join(root, 'raw.md') };
  service.writeBaselineFiles(tp, data, { authority: true, lockHeld: true });
  expect(JSON.parse(fs.readFileSync(tp.baselineJsonFile))).toEqual(data);
  expect(service.generateBaselineMarkdown({ resident: null, residents: [], schedules: {} })).not.toContain('##UVB Lights');
});
