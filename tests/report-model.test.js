'use strict';

const {
  sanitizeReportData,
  deduplicateResidentRoster,
  reportSection,
  buildReportSections,
  sanitizeTelemetry
} = require('../lib/report-model');

const period = { timeframe: 3, startDate: '2026-10-01', endDate: '2026-10-03' };

test('projected schedule records never restore a raw summary containing sanitized nested secrets', () => {
  const { projectConfigurationChanges } = require('../lib/report-changes');
  const changeEvents = projectConfigurationChanges({ period: {
    startMs: Date.parse('2026-10-01T00:00:00Z'), endMs: Date.parse('2026-10-04T00:00:00Z')
  }, changeLog: [{ timestamp: '2026-10-02T00:00:00Z', category: 'schedule', path: 'schedules.ventilation.timer', action: 'added',
    new_value: { enabled: true, photo_path: '/home/SYNTH/p.jpg', api_token: 'SYNTH_TOK' },
    summary: 'SYNTH_TOK /home/SYNTH/p.jpg' }] }).events;
  const sections = buildReportSections(makeInput({ changeEvents }));
  const encoded = JSON.stringify(sections.find(section => section.key === 'schedules'));
  expect(encoded).not.toContain('SYNTH_TOK');
  expect(encoded).not.toContain('/home/SYNTH');
  expect(encoded).toContain('withheld');

  const nonScheduleSections = buildReportSections(makeInput({ changeEvents: [null, { category: 'substrate', path: 'soil' }] }));
  expect(nonScheduleSections.find(s => s.key === 'schedules').records).toEqual([{ enclosure: { dimensions: '30cm cube', custom_hardware_field: { label: 'door' } }, schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00', authored_field: 'kept' }] } }]);
});

function makeInput(overrides = {}) {
  const baseline = {
    resident: { id: 'r1', name: 'Moss', gender: 'female', gender_confirmed: true, dob_confirmed: false, care_overrides: { humidity: 'manual' } },
    residents: [
      { id: 'r1', name: 'Moss', gender: 'female', gender_confirmed: true, dob_confirmed: false },
      { id: 'r2', name: 'Fern', active: true }
    ],
    care_profiles: [{ id: 'profile-a', name: 'Forest', custom_profile_field: { value: 2 } }],
    care_sheet: 'saved keeper sheet', general_instructions: 'Saved local note',
    environment_targets: { temperature_day: { min_c: 22, max_c: 25 }, custom_target: { value: 1 } },
    enclosure: { dimensions: '30cm cube', custom_hardware_field: { label: 'door' } },
    schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00', authored_field: 'kept' }] },
    enclosure_change_log: [
      { timestamp: period.endDate, category: 'schedule', action: 'changed', summary: 'Updated cycle', field: 'schedules.lights' },
      { path: 'schedules.fan', timestamp: null, category: null, action: null, summary: null },
      { timestamp: period.endDate, category: 'schedule', action: 'changed', summary: 'No path' }
    ],
    plants: { background: ['Pilea'], cork_mounted: ['Orchid'], ground: ['Moss'], custom_plant_data: { cultivar: 'kept' } },
    cleanup_crew: { springtails: ['White'], isopods: ['Panda'], other: ['Local other'], custom_crew_field: { count: 4 } },
    soil: { leaf_litter: '1cm', deep_soil: '4cm', drainage: '2cm', custom_substrate: 'retained' }
  };
  const render = Object.fromEntries(['targets', 'schedules', 'residents', 'profiles', 'plants', 'cleanupCrew', 'substrate']
    .map(key => [key, jest.fn(() => `rendered:${key}`)]));
  const inclusions = {
    includeTargets: true, includeSchedules: true, includeResidents: true, includeProfiles: true,
    includeNotes: true, includeWeights: true, includeLengths: true, includeSensors: true,
    includePlants: true, includeCleanupCrew: true, includeSubstrate: true
  };
  const input = {
    baseline, baselineUnavailable: false, terrarium: { id: 'custom-one', name: 'Current Habitat', has_sensors: true },
    period, inclusions, emptyContext: false, isReference: false, normalizeBaselineResidents: value => value,
    render,
    collectors: {
      notes: { records: [{ date: period.endDate, note: 'token=fixture in /tmp/fixture-box' }], markdown: 'notes markdown' },
      weights: { records: [{ measured_date: period.endDate, resident_id: 'r1', value: '42 g' }], markdown: 'weights markdown' },
      lengths: { records: [{ measured_date: period.endDate, resident_id: 'r1', value: '80 mm' }], markdown: 'lengths markdown' }
    },
    telemetry: { markdown: 'sensor markdown', details: { history: { status: 'ok' }, latest: { status: 'ok' }, descriptors: [{ series_id: 'probe-a', temp_c: 24 }] } }
  };
  return { ...input, ...overrides, render: overrides.render || render, collectors: overrides.collectors || input.collectors };
}

test('structured data preserves authored strings and custom inventory while dropping only technical keys and empty wrappers', () => {
  const cycle = { keep: 'value' };
  cycle.self = cycle;
  const mapCycle = new Map();
  mapCycle.set('self', mapCycle);
  const setCycle = new Set();
  setCycle.add(setCycle);
  const arrayCycle = [];
  arrayCycle.push(arrayCycle);
  const input = {
    user_note: 'token=fixture in /tmp/fixture-box',
    background: ['Pilea'], cork_mounted: ['Orchid'], custom_inventory: { cork: true },
    private_token: 'technical value', credentials: { username: 'technical value', bearer_token: 'technical value' },
    empty_technical: { secret: 'technical value' },
    item_map: new Map([['entry', { keeper_field: 'retained' }], ['password', 'excluded']]),
    empty_map: new Map([['token', 'excluded']]), item_set: new Set(['one', 'two']),
    cycle, mapCycle, setCycle, arrayCycle, bad_number: Number.POSITIVE_INFINITY
  };
  const result = sanitizeReportData(input);
  expect(result).toMatchObject({
    user_note: input.user_note,
    background: ['Pilea'], cork_mounted: ['Orchid'], custom_inventory: { cork: true },
    item_map: { entry: { keeper_field: 'retained' } }, item_set: ['one', 'two'],
    cycle: { keep: 'value' }, bad_number: null
  });
  expect(result).not.toHaveProperty('private_token');
  expect(result).not.toHaveProperty('credentials');
  expect(result).not.toHaveProperty('empty_technical');
  expect(result.cycle.self).toBeUndefined();
  expect(result.mapCycle).toBeUndefined();
  expect(result.setCycle).toEqual([[]]);
  expect(result.arrayCycle).toEqual([[]]);
  expect(result.empty_map).toBeUndefined();
  expect(sanitizeReportData(undefined)).toBeUndefined();
  expect(sanitizeReportData(null)).toBeNull();
  expect(sanitizeReportData(false)).toBe(false);
  expect(sanitizeReportData(Symbol('unsupported'))).toBeUndefined();
});

test('roster deduplicates primary resident id while retaining distinct and idless entries', () => {
  expect(deduplicateResidentRoster(
    { id: 'r1', name: 'Primary' },
    [{ id: 'r1', name: 'Duplicate' }, { id: 'r2', name: 'Other' }, { name: 'Unlinked' }, null, ['invalid']]
  )).toEqual([{ id: 'r1', name: 'Primary' }, { id: 'r2', name: 'Other' }, { name: 'Unlinked' }]);
  expect(deduplicateResidentRoster(null, 'not-a-roster')).toEqual([]);
});

test('section states distinguish all report states and omit sanitized empty objects', () => {
  expect(reportSection('targets', true, [{ name: 'target' }], 'md')).toMatchObject({ state: 'included', reason: null });
  expect(reportSection('targets', false, [{ name: 'target' }], 'md')).toMatchObject({ state: 'not_included', reason: 'deselected', records: [], markdown: '' });
  expect(reportSection('residents', true, [], 'md', { notApplicable: 'residentless' })).toMatchObject({ state: 'not_applicable', reason: 'residentless' });
  expect(reportSection('notes', true, [], 'md', { unavailable: true, reason: 'read_failure' })).toMatchObject({ state: 'unavailable', reason: 'read_failure' });
  expect(reportSection('notes', true, [], 'md', { unavailable: true })).toMatchObject({ state: 'unavailable', reason: 'source_unavailable' });
  expect(reportSection('sensors', true, [], 'md', { notMeasured: true })).toMatchObject({ state: 'not_measured', reason: 'not_configured' });
  expect(reportSection('sensors', true, [], 'md', { notMeasured: true, notMeasuredReason: 'not_configured_here' })).toMatchObject({ state: 'not_measured', reason: 'not_configured_here' });
  expect(reportSection('sensors', true, [], 'md', { partial: true, partialReason: 'source_partial' })).toMatchObject({ state: 'partial', reason: 'source_partial' });
  expect(reportSection('sensors', true, [], 'md', { partial: true })).toMatchObject({ state: 'partial', reason: 'partial_source' });
  expect(reportSection('profiles', true, [{ password: 'dropped' }], 'md')).toMatchObject({ state: 'empty', records: [] });
  expect(reportSection('profiles', true, { token: 'dropped' }, 'md')).toMatchObject({ state: 'empty', records: [] });
  expect(reportSection('profiles', true, [], 'md', { emptyReason: 'confirmed_empty' })).toMatchObject({ state: 'empty', reason: 'confirmed_empty' });
  expect(reportSection('profiles', true, null, 'md')).toMatchObject({ state: 'empty', records: [] });
  expect(reportSection('profiles', true, 4, 'md')).toMatchObject({ state: 'included', records: [4] });
});

test('eleven section model preserves complete inventory, custom resident fields, notes, and renderer parity', () => {
  const input = makeInput();
  const sections = buildReportSections(input);
  expect(sections.map(section => section.key)).toEqual([
    'targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'
  ]);
  expect(sections.find(section => section.key === 'residents').records).toEqual([
    input.baseline.resident, input.baseline.residents[1]
  ]);
  expect(sections.find(section => section.key === 'plants').records).toEqual([input.baseline.plants]);
  expect(sections.find(section => section.key === 'cleanup_crew').records).toEqual([input.baseline.cleanup_crew]);
  expect(sections.find(section => section.key === 'notes').records[0].note).toBe('token=fixture in /tmp/fixture-box');
  expect(sections.find(section => section.key === 'notes').markdown).toBe('notes markdown');
  expect(sections.find(section => section.key === 'weights').markdown).toBe('weights markdown');
  expect(sections.find(section => section.key === 'lengths').markdown).toBe('lengths markdown');
  expect(sections.find(section => section.key === 'sensors').records).toEqual(input.telemetry.details.descriptors);
  expect(input.render.targets).toHaveBeenCalledWith(input.baseline);
  expect(input.render.schedules).toHaveBeenCalledWith(input.baseline);
  expect(input.render.residents).toHaveBeenCalled();
  expect(input.render.profiles).toHaveBeenCalled();
  expect(sections.some(section => section.records.some(record => record && !Array.isArray(record) && typeof record === 'object' && !Object.keys(record).length))).toBe(false);

  input.collectors.notes.markdown = '';
  const emptyNotes = buildReportSections(input).find(section => section.key === 'notes');
  expect(emptyNotes.markdown).toBe('');
});

test('reference, residentless, empty-context, read-failure, partial telemetry, and deselected section states remain distinct', () => {
  const reference = buildReportSections(makeInput({ isReference: true }));
  for (const key of ['residents', 'weights', 'lengths']) {
    expect(reference.find(section => section.key === key)).toMatchObject({ state: 'not_applicable', reason: 'reference_scope', records: [] });
  }
  expect(reference.find(section => section.key === 'profiles')).toMatchObject({
    state: 'included', reason: null, records: [{ general_instructions: 'Saved local note' }]
  });
  expect(reference.find(section => section.key === 'profiles').markdown)
    .toContain('Enclosure-level keeper context; not attributed to a resident care profile.');
  expect(reference.find(section => section.key === 'residents').markdown).toContain('ambient report');
  const safeProfileData = makeInput().baseline;
  const referenceInput = makeInput({ isReference: true });
  buildReportSections(referenceInput);
  expect(referenceInput.render.profiles.mock.calls[0][0]).toMatchObject({
    resident: null, residents: [], care_sheet: null, care_profiles: [], general_instructions: 'Saved local note'
  });
  expect(referenceInput.render.profiles.mock.calls[0][0]).not.toHaveProperty('resident.care_overrides');
  expect(referenceInput.baseline).toEqual(safeProfileData);

  const noGenericReference = buildReportSections(makeInput({
    isReference: true, baseline: { resident: { id: 'r1' }, residents: [{ id: 'r1' }], care_profiles: [{ id: 'resident-profile' }], care_sheet: 'resident sheet' }
  }));
  expect(noGenericReference.find(section => section.key === 'profiles')).toMatchObject({
    state: 'not_applicable', reason: 'reference_scope', records: []
  });

  const residentlessInput = makeInput({ baseline: { resident: null, residents: [], plants: { background: ['Plant'] } } });
  const residentless = buildReportSections(residentlessInput);
  expect(residentless.find(section => section.key === 'residents').reason).toBe('residentless');
  expect(residentless.find(section => section.key === 'plants').state).toBe('included');

  const emptyContext = buildReportSections(makeInput({ emptyContext: true }));
  expect(emptyContext.find(section => section.key === 'weights').state).toBe('not_applicable');
  expect(emptyContext.find(section => section.key === 'profiles')).toMatchObject({
    state: 'included', records: [{ general_instructions: 'Saved local note' }]
  });

  const unavailable = buildReportSections(makeInput({
    baselineUnavailable: true,
    collectors: { notes: { records: [], unavailable: true, reason: 'source_unavailable', markdown: 'notes unavailable' }, weights: { records: [], unavailable: true }, lengths: { records: [], unavailable: true } },
    telemetry: { markdown: '', details: { history: { status: 'unavailable' }, latest: { status: 'unavailable' }, descriptors: [] } }
  }));
  expect(unavailable.find(section => section.key === 'targets').state).toBe('unavailable');
  expect(unavailable.find(section => section.key === 'notes').state).toBe('unavailable');
  expect(unavailable.find(section => section.key === 'sensors').state).toBe('unavailable');

  const partial = buildReportSections(makeInput({
    telemetry: { markdown: '', details: { history: { status: 'unavailable' }, latest: { status: 'ok' }, descriptors: [] } }
  }));
  expect(partial.find(section => section.key === 'sensors')).toMatchObject({ state: 'partial', reason: 'source_partial' });

  const deselectedFlags = Object.fromEntries(Object.keys(makeInput().inclusions).map(key => [key, false]));
  const deselected = buildReportSections(makeInput({ inclusions: deselectedFlags }));
  expect(deselected.every(section => section.state === 'not_included')).toBe(true);
  expect(deselected.every(section => section.records.length === 0 && section.markdown === '')).toBe(true);

  const deselectedInstructions = buildReportSections(makeInput({ isReference: true, inclusions: { ...makeInput().inclusions, includeProfiles: false } }));
  expect(deselectedInstructions.find(section => section.key === 'profiles')).toMatchObject({ state: 'not_included', records: [], markdown: '' });

  const noSensors = buildReportSections(makeInput({
    terrarium: { id: 'residentless', has_sensors: false },
    telemetry: { details: { history: { status: 'not_applicable' }, latest: { status: 'not_applicable' }, descriptors: [] } }
  }));
  expect(noSensors.find(section => section.key === 'sensors')).toMatchObject({ state: 'not_measured', reason: 'not_configured' });

  const absent = buildReportSections(makeInput({ baseline: null, baselineUnavailable: false }));
  expect(absent.find(section => section.key === 'targets').state).toBe('empty');
  expect(absent.find(section => section.key === 'schedules').records).toEqual([]);
  expect(absent.find(section => section.key === 'plants').records).toEqual([]);
  expect(absent.find(section => section.key === 'cleanup_crew').records).toEqual([]);
  expect(absent.find(section => section.key === 'substrate').records).toEqual([]);

  const customProfile = buildReportSections(makeInput({
    baseline: { care_profiles: { id: 'profile-object', name: 'Object profile' }, schedules: { main_lights: [] } }
  }));
  expect(customProfile.find(section => section.key === 'profiles').records).toEqual([{ id: 'profile-object', name: 'Object profile' }]);
  const noTelemetryDescriptors = buildReportSections(makeInput({ telemetry: { details: { descriptors: null } } }));
  expect(noTelemetryDescriptors.find(section => section.key === 'sensors').records).toEqual([]);
  expect(buildReportSections(makeInput({ baseline: { enclosure: { dimensions: 'small' } } })).find(section => section.key === 'schedules').records).toEqual([
    { enclosure: { dimensions: 'small' } }
  ]);
});

test('telemetry detail sanitation removes technical objects without rewriting evidence text', () => {
  expect(sanitizeTelemetry({
    details: { note: 'token=fixture in /tmp/fixture-box', private_path: '/root/private', values: new Map([['reading', 24]]) },
    telemetry_token: 'remove'
  })).toEqual({ details: { note: 'token=fixture in /tmp/fixture-box', values: { reading: 24 } } });
  expect(sanitizeTelemetry(undefined)).toEqual({});
});

test.each([{ isReference: true }, { emptyContext: true }])('failed baseline keeps generic context unavailable without changing resident-only applicability: %j', scope => {
  const sections = buildReportSections(makeInput({ ...scope, baseline: null, baselineUnavailable: true }));
  const profiles = sections.find(section => section.key === 'profiles');
  expect(profiles).toMatchObject({ state: 'unavailable', reason: 'source_unavailable', records: [] });
  expect(profiles.markdown).toContain('could not be loaded');
  for (const key of ['residents', 'weights', 'lengths']) {
    expect(sections.find(section => section.key === key)).toMatchObject({ state: 'not_applicable', records: [] });
  }
  const missing = buildReportSections(makeInput({ ...scope, baseline: null, baselineUnavailable: false }));
  expect(missing.find(section => section.key === 'profiles')).toMatchObject({ state: 'not_applicable', records: [] });
});
