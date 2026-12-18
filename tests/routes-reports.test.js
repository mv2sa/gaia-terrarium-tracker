'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createApp } = require('../lib/create-app');
const { createRuntimeContext } = require('../lib/runtime-context');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { jsonSafeTelemetryValue } = require('../lib/diagnostic-telemetry');
const { createArcadiaScopePolicyMiddleware } = require('../lib/middleware/arcadia-scope-policy');
const { decide } = require('../lib/authorization');
const { buildDemoReport } = require('../lib/report-demo');
const { AS_OF, createService, makePaths } = require('./helpers/report-service-fixture');

test('structured telemetry JSON projection converts Maps and Sets and tolerates cycles', () => {
  const shared = { count: 2 };
  const cycle = { name: 'cycle' };
  cycle.self = cycle;
  const mapCycle = new Map();
  mapCycle.set('self', mapCycle);
  const setCycle = new Set();
  setCycle.add(setCycle);
  const arrayCycle = [];
  arrayCycle.push(arrayCycle);
  const safe = jsonSafeTelemetryValue({
    map: new Map([['first', shared], ['second', shared]]),
    set: new Set(['a', 'b']), cycle, mapCycle, setCycle, arrayCycle,
    nonFinite: Number.POSITIVE_INFINITY, missing: undefined
  });
  expect(safe.map).toEqual({ first: { count: 2 }, second: { count: 2 } });
  expect(safe.set).toEqual(['a', 'b']);
  expect(safe.cycle).toEqual({ name: 'cycle', self: {} });
  expect(safe.mapCycle).toEqual({ self: {} });
  expect(safe.setCycle).toEqual([[]]);
  expect(safe.arrayCycle).toEqual([[]]);
  expect(safe.nonFinite).toBeNull();
  expect(safe).not.toHaveProperty('missing');
});

function requestApp(service, scopedId = 'custom-enclosure') {
  const app = express();
  app.use((req, res, next) => {
    req.tPaths = { terrarium: { id: scopedId, name: 'Scoped Habitat', has_sensors: true }, demo: false };
    next();
  });
  app.use(createDiagnosticRouter({ routes: ['reports'], service }));
  return app;
}

test.each(['reference', 'empty-resident'])('unreadable baseline reports generic keeper context unavailable for %s without hiding resident-only applicability', async kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-context-failure-'));
  try {
    const tPaths = makePaths(root, { id: `context-${kind}`, name: 'Synthetic context', has_sensors: false,
      ...(kind === 'reference' ? { role: 'reference' } : {}) });
    const bytes = Buffer.from('{invalid synthetic baseline');
    fs.writeFileSync(tPaths.baselineJsonFile, bytes);
    const { service } = createService(root, {
      residentContextReader: { enabled: true, current: () => ({ outcome: 'not_applicable' }) }
    });
    const result = await service.buildReport(tPaths, { sensors: 'false' });
    const profiles = result.body.sections.find(section => section.key === 'profiles');
    expect(profiles).toMatchObject({ state: 'unavailable', reason: 'source_unavailable', records: [] });
    expect(profiles.markdown).toContain('could not be loaded');
    expect(profiles.markdown).not.toContain('Not applicable');
    expect(result.body.markdown).toContain(profiles.markdown);
    for (const key of ['residents', 'weights', 'lengths']) {
      expect(result.body.sections.find(section => section.key === key)).toMatchObject({ state: 'not_applicable', records: [] });
    }
    expect(fs.readFileSync(tPaths.baselineJsonFile)).toEqual(bytes);
    fs.unlinkSync(tPaths.baselineJsonFile);
    const missing = await service.buildReport(tPaths, { sensors: 'false' });
    expect(missing.body.sections.find(section => section.key === 'profiles')).toMatchObject({ state: 'not_applicable', records: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('structured report and legacy Markdown share one report generation pipeline and one history acquisition', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-'));
  try {
    const tPaths = makePaths(root);
    fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({
      resident: { id: 'demo-resident', name: 'Moss', species: 'Example gecko' },
      residents: [{ id: 'demo-resident', name: 'Moss', species: 'Example gecko', active: true }],
      schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] },
      enclosure_change_log: [{ timestamp: '2026-10-11T12:00:00.000Z', category: 'schedule', path: 'schedules.main_lights[0].start_time',
        action: 'changed', old_value: '07:00', new_value: '08:00', summary: 'Cycle updated' }],
      plants: { ground: [] }, cleanup_crew: { isopods: [] }, soil: { leaf_litter: '1 cm' },
      environment_targets: { temperature_day: { min_c: 22, max_c: 26 } }
    }));
    const { service, history } = createService(root);
    const query = { timeframe: '7', reportId: 'r-one', temperatureUnit: 'f' };
    const structured = await service.buildReport(tPaths, query);
    expect(structured.body.contract_version).toBe('keeper-report-v1');
    expect(structured.body.scope).toEqual({ id: 'custom-enclosure', name: 'Custom Habitat', kind: 'enclosure' });
    expect(structured.body.sections.map(section => section.key)).toEqual([
      'targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'
    ]);
    expect(structured.body.sections.find(section => section.key === 'schedules').records).toContainEqual(
      expect.objectContaining({ schedules: { main_lights: [{ start_time: '08:00', end_time: '20:00' }] } })
    );
    expect(structured.body.sections.find(section => section.key === 'schedules').records).toContainEqual(
      expect.objectContaining({ change_events: [expect.objectContaining({ timestamp: '2026-10-11T12:00:00.000Z', category: 'schedule',
        action: 'changed', summary: 'Changed schedules.main_lights[0].start_time: 07:00 → 08:00' })] })
    );
    expect(structured.body.temperature_unit).toBe('f');
    expect(structured.body.period.finalDatePartial).toBe(true);
    expect(structured.body.markdown).toContain('final date partial through report instant');
    expect(history).toHaveBeenCalledTimes(1);
    expect(structured.body.telemetry.details.evidence.contract_version).toBe('sensor-telemetry-evidence-v1');
    expect(structured.body.telemetry.details.source_exclusion_provenance).toContainEqual(expect.objectContaining({ reason: 'loader_extension_fault', count: 2 }));
    expect(structured.body.telemetry.summary.windows.length).toBeGreaterThan(0);
    const summaryWindow = structured.body.telemetry.summary.windows.find(window => window.window.mode === 'selected_period');
    expect(summaryWindow.probes[0].metrics.temp_c.sample_stats.mean).toBe(24.5);
    expect(structured.body.markdown).toContain('75.2 °F');
    const evidenceWindow = structured.body.telemetry.details.evidence.windows.find(window => window.window.mode === 'selected_period');
    expect(evidenceWindow.series[0].metrics.temp_c.sample_stats.mean).toBe(24.5);
    expect(structured.body.telemetry.details.event_response.windows.length).toBeGreaterThan(0);
    expect(JSON.stringify(structured.body)).not.toContain('"rows"');
    expect(structured.body.markdown).toContain('Timeframe: 7 local dates');
    expect(structured.body.telemetry.details.latest.readings[0].temp_c).toBe(24);

    history.mockClear();
    const legacy = await service.contextDump(tPaths, query);
    expect(history).toHaveBeenCalledTimes(1);
    expect(structured.body.markdown).toContain('## 🔄 Environmental & Configuration Changes');
    expect(structured.body.changes).toBeDefined();
    expect(legacy.body.markdown).not.toContain('## 🔄 Environmental & Configuration Changes');
    expect(legacy.body.markdown).toContain('## 🧾 Recent Enclosure Change Events');
    expect(structured.body.markdown).not.toContain('## 🧾 Recent Enclosure Change Events');
    expect(service.reportProgressExact('custom-enclosure', 'other-id')).toEqual({ status: 'idle' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('structured report keeps the injected telemetry Markdown override seam', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-injected-'));
  try {
    const paths = makePaths(root);
    const injected = jest.fn(async () => 'INJECTED TELEMETRY OUTPUT\n');
    const { service, history } = createService(root, { buildSensorTelemetryMarkdown: injected });
    expect(await service.buildSensorTelemetryReport({ id: 'disabled-scope', has_sensors: false })).toMatchObject({
      summary: { history_status: 'unavailable' }, markdown: 'INJECTED TELEMETRY OUTPUT\n'
    });
    injected.mockClear();
    const result = await service.buildReport(paths, { timeframe: '7' });
    expect(result.body.markdown).toContain('INJECTED TELEMETRY OUTPUT');
    expect(injected).toHaveBeenCalledTimes(1);
    expect(history).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manual report records are structured, complete, selected-range scoped, and source files stay byte-identical', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-records-'));
  try {
    const tPaths = makePaths(root);
    fs.mkdirSync(tPaths.observationsDir, { recursive: true });
    const baseline = {
      environment_targets: { temperature_day: { min_c: 22, max_c: 25 }, humidity_day: { min_pct: 50, max_pct: 70 }, private_token: 'must-not-leak' },
      schedules: { main_lights: [{ time: '08:00', action: 'ON' }] },
      resident: null, residents: [], plants: { ground: [{ name: 'Pilea' }] }, cleanup_crew: { isopods: ['Panda'] }, soil: { leaf_litter: '2 cm' }
    };
    fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(baseline));
    const authoredNote = 'token=fixture in /tmp/fixture-box';
    const noteBytes = Buffer.from(`${JSON.stringify({ type: 'caretaker_note', timestamp: '2026-10-10T10:00:00Z', note: authoredNote })}\nnot-json\n`);
    fs.writeFileSync(path.join(tPaths.observationsDir, '2026-10-10-observations.jsonl'), noteBytes);
    const before = fs.readFileSync(path.join(tPaths.observationsDir, '2026-10-10-observations.jsonl'));
    const { service } = createService(root);
    const result = await service.buildReport(tPaths, { startDate: '2026-10-09', endDate: '2026-10-11', sensors: 'false', reportId: 'custom-range' });
    expect(result.body.period).toMatchObject({ startDate: '2026-10-09', endDate: '2026-10-11', timeframe: 3, finalDatePartial: false });
    expect(result.body.sections.find(section => section.key === 'targets').records).toEqual([
      { temperature_day: { min_c: 22, max_c: 25 }, humidity_day: { min_pct: 50, max_pct: 70 } }
    ]);
    expect(result.body.sections.find(section => section.key === 'notes').records).toEqual([
      { date: '2026-10-10', timestamp: '2026-10-10T10:00:00Z', note: authoredNote }
    ]);
    expect(result.body.sections.find(section => section.key === 'notes').markdown).toContain(authoredNote);
    for (const key of ['residents', 'profiles', 'weights', 'lengths']) {
      expect(result.body.sections.find(section => section.key === key)).toMatchObject({ state: 'not_applicable', reason: 'residentless', records: [] });
    }
    expect(result.body.sections.find(section => section.key === 'sensors').state).toBe('not_included');
    expect(JSON.stringify(result.body)).not.toContain('must-not-leak');
    expect(fs.readFileSync(path.join(tPaths.observationsDir, '2026-10-10-observations.jsonl'))).toEqual(before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolved active-resident instructions keep the exact legacy report Markdown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-active-instructions-'));
  try {
    const paths = makePaths(root);
    const baseline = {
      resident: { id: 'resident-a', name: 'Moss', species: 'Fixture species' },
      residents: [{ id: 'resident-a', name: 'Moss', species: 'Fixture species', active: true }],
      care_profiles: [{ id: 'profile-a', name: 'Fixture care profile', custom_profile_field: 'retained' }],
      care_sheet: 'Fixture care sheet', general_instructions: 'Keeper enclosure instructions stay verbatim.'
    };
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline));
    const { service } = createService(root);
    const query = { timeframe: '3', sensors: 'false' };
    const report = await service.buildReport(paths, query);
    const legacy = await service.contextDump(paths, query);
    expect(report.body.markdown).toContain(legacy.body.markdown.trim());
    expect(report.body.markdown).toContain('## 🔄 Environmental & Configuration Changes');
    expect(report.body.sections.find(section => section.key === 'profiles').records).toContainEqual({
      general_instructions: 'Keeper enclosure instructions stay verbatim.'
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reference reports analyze ambient history but keep resident-only sections not applicable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-reference-'));
  try {
    const ambient = { id: 'office-air-zone', name: 'Office Air', role: 'reference', has_sensors: true };
    const paths = makePaths(root, ambient);
    const currentResident = jest.fn();
    const { service, history } = createService(root, { residentContextReader: { enabled: true, current: currentResident } });
    const result = await service.buildReport(paths, { timeframe: '7', reportId: 'ambient-report' });
    expect(result.body.scope).toEqual({ id: 'office-air-zone', name: 'Office Air', kind: 'reference' });
    expect(history).toHaveBeenCalledTimes(1);
    expect(result.body.telemetry.details.history.status).toBe('ok');
    for (const key of ['residents', 'profiles', 'weights', 'lengths']) {
      expect(result.body.sections.find(section => section.key === key)).toMatchObject({ state: 'not_applicable', reason: 'reference_scope', records: [] });
    }
    expect(result.body.markdown).toContain('ambient report');
    expect(currentResident).not.toHaveBeenCalled();
    expect(await service.buildSensorTelemetryMarkdown(ambient, {})).toContain('room-reference zone (ambient only)');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('residentless and reference reports retain only enclosure-level general instructions in the Profiles section', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-enclosure-instructions-'));
  try {
    const instructions = 'Fixture note: token=fixture in /tmp/fixture-box; keep this exact keeper text.';
    const scope = { id: 'ambient-reference', name: 'Ambient reference', role: 'reference', has_sensors: false };
    const paths = makePaths(root, scope);
    const baseline = {
      resident: { id: 'real-resident', name: 'Do not include this resident' },
      residents: [{ id: 'real-resident', name: 'Do not include this resident' }],
      care_profiles: [{ id: 'resident-care', name: 'Do not include this profile' }],
      care_sheet: 'Do not include this care sheet',
      general_instructions: instructions,
      plants: { background: ['Ficus'] }, schedules: { main_lights: [] }
    };
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline));
    const sourceBefore = fs.readFileSync(paths.baselineJsonFile);
    const { service } = createService(root);
    const result = await service.buildReport(paths, { profiles: 'true', sensors: 'false' });
    const profileSection = result.body.sections.find(section => section.key === 'profiles');
    expect(profileSection).toMatchObject({
      state: 'included', reason: null, records: [{ general_instructions: instructions }]
    });
    expect(profileSection.markdown).toContain('Enclosure-level keeper context; not attributed to a resident care profile.');
    expect(profileSection.markdown).toContain(instructions);
    expect(result.body.markdown).toContain(profileSection.markdown);
    for (const key of ['residents', 'weights', 'lengths']) {
      expect(result.body.sections.find(section => section.key === key)).toMatchObject({ state: 'not_applicable', records: [] });
    }
    for (const privateText of ['Do not include this resident', 'Do not include this profile', 'Do not include this care sheet']) {
      expect(JSON.stringify(result.body)).not.toContain(privateText);
    }
    expect(fs.readFileSync(paths.baselineJsonFile)).toEqual(sourceBefore);
    const deselected = await service.buildReport(paths, { profiles: 'false', sensors: 'false' });
    expect(deselected.body.sections.find(section => section.key === 'profiles')).toMatchObject({ state: 'not_included', records: [], markdown: '' });
    expect(deselected.body.markdown).not.toContain(instructions);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Reports fail closed for unresolved resident context and suppress attribution for not-applicable context', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-resident-context-'));
  try {
    const paths = makePaths(root);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
      resident: { id: 'roster-a', name: 'Private roster label' }, residents: [{ id: 'roster-a', name: 'Private roster label' }]
    }));
    const current = jest.fn(() => ({ outcome: 'ambiguous' }));
    const { service } = createService(root, { residentContextReader: { enabled: true, current } });
    expect(await service.buildReport(paths, { sensors: 'false' })).toMatchObject({
      status: 503, body: { outcome: 'ambiguous', code: 'RESIDENT_CONTEXT_AMBIGUOUS' }
    });

    current.mockReturnValue({ outcome: 'not_applicable' });
    const noCurrentResident = await service.buildReport(paths, { sensors: 'false' });
    for (const key of ['residents', 'profiles', 'weights', 'lengths']) {
      expect(noCurrentResident.body.sections.find(section => section.key === key)).toMatchObject({
        state: 'not_applicable', reason: 'residentless', records: []
      });
    }
    expect(JSON.stringify(noCurrentResident.body)).not.toContain('Private roster label');

    current.mockReturnValue({ outcome: 'resolved' });
    const resolved = await service.buildReport(paths, { sensors: 'false' });
    expect(resolved.body.sections.find(section => section.key === 'residents').records).toEqual([
      { id: 'roster-a', name: 'Private roster label' }
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('weight and length records are complete ledger projections and export without modifying ledger bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-ledgers-'));
  try {
    const paths = makePaths(root);
    const baseline = {
      resident: { id: 'gecko-a', name: 'Moss', species: 'Example gecko' },
      residents: [{ id: 'gecko-a', name: 'Moss', species: 'Example gecko', active: true }]
    };
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(baseline));
    const { service: missingLedgerService } = createService(root);
    const missingLedger = await missingLedgerService.buildReport(paths, {
      timeframe: '3', weights: 'true', lengths: 'false', residents: 'false', profiles: 'false',
      schedules: 'false', targets: 'false', notes: 'false', sensors: 'false', plants: 'false',
      cleanup_crew: 'false', substrate: 'false'
    });
    expect(missingLedger.body.sections.find(section => section.key === 'weights')).toMatchObject({ state: 'empty', records: [] });
    const careDir = path.join(paths.notesDir, 'care');
    fs.mkdirSync(careDir, { recursive: true });
    const weight = {
      version: 2, type: 'resident_weight', record_id: 'a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d', corrects: null,
      terrarium_id: 'custom-enclosure', resident_id: 'gecko-a', context_epoch: 'a'.repeat(64), request_hash: 'b'.repeat(64),
      source_value: '42.50', source_unit: 'g', grams: '42.5', measured_date: '2026-10-10',
      entered_at: '2026-10-10T12:00:00.000Z', note: 'weight note', actor: { kind: 'keeper', label: 'Keeper' }
    };
    const correction = {
      ...weight,
      record_id: 'b2c3d4e5-f6a1-4b2c-8d3e-4f5a6b7c8d9e',
      corrects: weight.record_id,
      source_value: '43.00', grams: '43', entered_at: '2026-10-10T13:00:00.000Z', note: 'corrected weight'
    };
    const length = {
      version: 1, type: 'resident_length', record_id: '550e8400-e29b-41d4-a716-446655440099', corrects: null,
      terrarium_id: 'custom-enclosure', resident_id: 'gecko-a', context_epoch: 'a'.repeat(64),
      measurement_type: 'svl', measurement_label: null, series_key: 'svl', source_value: '110', source_unit: 'mm',
      millimetres: '110', measured_date: '2026-10-10', entered_at: '2026-10-10T12:00:00.000Z',
      note: 'length note', actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'f'.repeat(64)
    };
    const earlierLength = {
      ...length,
      record_id: '650e8400-e29b-41d4-a716-446655440099',
      measured_date: '2026-10-09', entered_at: '2026-10-09T12:00:00.000Z', note: 'earlier length'
    };
    const weightPath = path.join(careDir, 'resident-weights.jsonl');
    const lengthPath = path.join(careDir, 'resident-lengths.jsonl');
    fs.writeFileSync(weightPath, `${JSON.stringify(weight)}\n${JSON.stringify(correction)}\n`);
    fs.writeFileSync(lengthPath, `${JSON.stringify(length)}\n${JSON.stringify(earlierLength)}\n`);
    const weightBefore = fs.readFileSync(weightPath);
    const lengthBefore = fs.readFileSync(lengthPath);
    const { service } = createService(root);
    const query = {
      startDate: '2026-10-09', endDate: '2026-10-10', weights: 'true', lengths: 'true',
      residents: 'false', profiles: 'false', schedules: 'false', targets: 'false', notes: 'false',
      sensors: 'false', plants: 'false', cleanup_crew: 'false', substrate: 'false'
    };
    const result = await service.buildReport(paths, query);
    expect(result.body.sections.find(section => section.key === 'weights').records).toEqual([
      expect.objectContaining({ measured_date: '2026-10-10', resident_id: 'gecko-a', source_value: '42.50', grams: '42.5', note: 'weight note', status: 'superseded' }),
      expect.objectContaining({ measured_date: '2026-10-10', resident_id: 'gecko-a', source_value: '43.00', grams: '43', note: 'corrected weight', status: 'correction' })
    ]);
    expect(result.body.sections.find(section => section.key === 'lengths').records).toEqual([
      expect.objectContaining({ measured_date: '2026-10-10', resident_id: 'gecko-a', measurement_type: 'svl', source_value: '110', millimetres: '110', note: 'length note', status: 'recorded' }),
      expect.objectContaining({ measured_date: '2026-10-09', note: 'earlier length' })
    ]);
    const legacy = await service.contextDump(paths, query);
    expect(result.body.markdown).toContain(legacy.body.markdown.trim());
    expect(result.body.markdown).toContain('## 🔄 Environmental & Configuration Changes');
    expect(fs.readFileSync(weightPath)).toEqual(weightBefore);
    expect(fs.readFileSync(lengthPath)).toEqual(lengthBefore);

    const outside = await service.buildReport(paths, { ...query, startDate: '2026-10-11', endDate: '2026-10-11' });
    expect(outside.body.sections.find(section => section.key === 'weights')).toMatchObject({ state: 'empty', records: [] });
    expect(outside.body.sections.find(section => section.key === 'lengths')).toMatchObject({ state: 'empty', records: [] });

    fs.writeFileSync(lengthPath, 'not-json\n');
    const malformedBytes = fs.readFileSync(lengthPath);
    const malformedLength = await service.buildReport(paths, query);
    expect(malformedLength.body.sections.find(section => section.key === 'lengths').markdown).toContain('unparseable line was skipped');
    expect(fs.readFileSync(lengthPath)).toEqual(malformedBytes);

    fs.writeFileSync(lengthPath, `${lengthBefore.toString()}not-json\n`);
    const partialBytes = fs.readFileSync(lengthPath);
    const outOfRangeWithSkipped = await service.buildReport(paths, { ...query, startDate: '2026-10-11', endDate: '2026-10-11' });
    expect(outOfRangeWithSkipped.body.sections.find(section => section.key === 'lengths').markdown).toContain('No length measurements recorded');
    expect(outOfRangeWithSkipped.body.sections.find(section => section.key === 'lengths').markdown).toContain('1 unparseable line was skipped');
    expect(fs.readFileSync(lengthPath)).toEqual(partialBytes);

    const invalidOwner = { ...length, terrarium_id: 'other-enclosure' };
    fs.writeFileSync(lengthPath, `${JSON.stringify(invalidOwner)}\n`);
    const invalidBytes = fs.readFileSync(lengthPath);
    const invalidProjection = await service.buildReport(paths, query);
    expect(invalidProjection.body.sections.find(section => section.key === 'lengths')).toMatchObject({ state: 'unavailable', reason: 'source_unavailable', records: [] });
    expect(fs.readFileSync(lengthPath)).toEqual(invalidBytes);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('history and latest failures remain independent, sanitized partial evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-failures-'));
  try {
    const paths = makePaths(root);
    const { service, sensorsService, history } = createService(root);
    history.mockRejectedValue(Object.assign(new Error('private root /home/keeper/secret'), { code: 'SENSOR_HISTORY_SOURCE_FAILED' }));
    const noHistory = await service.buildReport(paths, { timeframe: '7' });
    expect(noHistory.body.telemetry.details.history.status).toBe('unavailable');
    expect(noHistory.body.telemetry.details.latest.status).toBe('ok');
    expect(noHistory.body.sections.find(section => section.key === 'sensors').state).toBe('partial');
    expect(JSON.stringify(noHistory.body)).not.toContain('/home/keeper/secret');
    expect(JSON.stringify(noHistory.body)).toContain('SENSOR_HISTORY_SOURCE_FAILED');

    history.mockImplementation(async () => ({ source: 'test-authority', diagnostics: [], terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [{ timestamp: AS_OF, readings: {} }] } }));
    sensorsService.fetchLatest.mockRejectedValue(new Error('credentials at /tmp/private-key'));
    const noLatest = await service.buildReport(paths, { timeframe: '7' });
    expect(noLatest.body.telemetry.details.history.status).toBe('ok');
    expect(noLatest.body.telemetry.details.latest.status).toBe('unavailable');
    expect(noLatest.body.sections.find(section => section.key === 'sensors').state).toBe('partial');
    expect(JSON.stringify(noLatest.body)).not.toContain('/tmp/private-key');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('telemetry summary stays canonical Celsius with missing-sample and latest metadata states intact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-null-samples-'));
  try {
    const paths = makePaths(root);
    const { service, sensorsService, history } = createService(root);
    history.mockResolvedValue({ source: null, diagnostics: [], terrariumHistory: {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'probe-missing', recorded_label: 'Recorded probe' }], rows: []
    } });
    sensorsService.fetchLatest.mockResolvedValue({
      contract_version: 'sensor-telemetry-v2', timestamp: AS_OF,
      probe_series: [{ series_id: 'probe-missing' }],
      readings: { 'probe-missing': {} }
    });
    const result = await service.buildReport(paths, { timeframe: '7', temperatureUnit: 'f' });
    const selectedWindow = result.body.telemetry.summary.windows.find(item => item.window.mode === 'selected_period');
    expect(selectedWindow.probes[0].metrics.temp_c.sample_stats).toMatchObject({ count: 0, mean: null, min: null, max: null });
    expect(result.body.telemetry.summary.temperature_unit).toBe('f');
    expect(result.body.telemetry.details.latest.readings[0]).toMatchObject({
      name: 'probe-missing', metadata_status: 'unavailable', temp_c: null, humidity_pct: null
    });
    expect(result.body.telemetry.details.history.source).toBeNull();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('enclosure telemetry details retain ambient reference readings from the existing reference collaborator', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-room-reference-'));
  try {
    const paths = makePaths(root);
    const ambientLatest = jest.fn(async () => ({ timestamp: AS_OF, probes: { Room: { temp_c: 18, humidity_pct: 40 } } }));
    const { service } = createService(root, {
      getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }],
      piClient: { getJson: ambientLatest }
    });
    const result = await service.buildReport(paths, { timeframe: '7' });
    expect(ambientLatest).toHaveBeenCalledTimes(1);
    expect(result.body.telemetry.details.room_reference).toMatchObject({
      room: { temp_c: 18, humidity_pct: 40 }, room_mean_temp_c: 18, room_mean_humidity_pct: 40
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('manual history, baseline, and ledger read failures remain unavailable instead of empty', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-source-failures-'));
  try {
    const paths = makePaths(root);
    fs.mkdirSync(paths.observationsDir, { recursive: true });
    fs.writeFileSync(paths.baselineJsonFile, '{ invalid json');
    fs.writeFileSync(path.join(paths.notesDir, 'care'), 'not a directory');
    const brokenFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'readdirSync') return directory => {
          if (directory === paths.observationsDir) throw Object.assign(new Error('private mount'), { code: 'EACCES' });
          return target.readdirSync(directory);
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const { service } = createService(root, { fs: brokenFs });
    const result = await service.buildReport(paths, { telemetry: 'false' });
    expect(result.body.sections.find(section => section.key === 'targets').state).toBe('unavailable');
    expect(result.body.sections.find(section => section.key === 'notes')).toMatchObject({ state: 'unavailable', reason: 'source_unavailable', records: [] });
    expect(result.body.sections.find(section => section.key === 'weights')).toMatchObject({ state: 'unavailable', reason: 'source_unavailable', records: [] });
    expect(result.body.sections.find(section => section.key === 'lengths')).toMatchObject({ state: 'unavailable', reason: 'source_unavailable', records: [] });
    expect(JSON.stringify(result.body)).not.toContain('private mount');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a parseable but invalid weight ledger is unavailable rather than an empty record section', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-weight-corrupt-'));
  try {
    const paths = makePaths(root);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
      resident: { id: 'gecko-a', name: 'Moss' }, residents: [{ id: 'gecko-a', name: 'Moss' }]
    }));
    const careDir = path.join(paths.notesDir, 'care');
    fs.mkdirSync(careDir, { recursive: true });
    fs.writeFileSync(path.join(careDir, 'resident-weights.jsonl'), `${JSON.stringify({ version: 2, type: 'resident_weight', record_id: 'invalid-row' })}\n`);
    const { service } = createService(root);
    const result = await service.buildReport(paths, {
      timeframe: '3', weights: 'true', residents: 'false', profiles: 'false', lengths: 'false',
      targets: 'false', schedules: 'false', notes: 'false', sensors: 'false',
      plants: 'false', cleanup_crew: 'false', substrate: 'false'
    });
    expect(result.body.sections.find(section => section.key === 'weights')).toMatchObject({
      state: 'unavailable', reason: 'source_unavailable', records: []
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('custom civil date ranges preserve DST elapsed time and exact-midnight default ranges', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-dst-'));
  try {
    const paths = makePaths(root);
    const { service, sensorsService } = createService(root);
    sensorsService.trendWindowResolver.getTimezone = () => 'America/New_York';
    const dst = await service.buildReport(paths, { startDate: '2026-03-07', endDate: '2026-03-09', sensors: 'false' });
    expect(dst.body.period).toMatchObject({ timezone: 'America/New_York', startDate: '2026-03-07', endDate: '2026-03-09', timeframe: 3 });
    expect(dst.body.period.endMs - dst.body.period.startMs).toBe(71 * 60 * 60 * 1000);
    expect(dst.body.markdown).toContain('2026-03-07 to 2026-03-09 [America/New_York]');

    const midnightService = createDiagnosticService({
      fs, path, notesDir: root, sensorsService, dateFactory: () => new Date('2026-10-12T04:00:00.000Z'),
      isReferenceZone: () => false, getRegistryTerrariums: () => [], getSensorTerrariumParam: terrarium => terrarium.id,
      referenceZoneId: 'ambient', logger: { error: jest.fn() }
    });
    const midnight = await midnightService.buildReport(paths, { timeframe: '3', sensors: 'false' });
    expect(midnight.body.period).toMatchObject({ startDate: '2026-10-09', endDate: '2026-10-11', finalDatePartial: false });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('report range rejects malformed civil dates rather than defaulting and progress is report-id isolated', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-range-'));
  try {
    const { service, history } = createService(root);
    const paths = makePaths(root);
    expect((await service.buildReport(paths, { startDate: '2026-02-30', endDate: '2026-03-01' })).status).toBe(400);
    expect((await service.buildReport(paths, { startDate: 20261001, endDate: '2026-10-02' })).status).toBe(400);
    expect(history).not.toHaveBeenCalled();
    const aliases = await service.buildReport(paths, { from: '2026-10-01', to: '2026-10-03', sensors: 'false' });
    expect(aliases.body.period).toMatchObject({ startDate: '2026-10-01', endDate: '2026-10-03', timeframe: 3 });

    let release;
    history.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const reportPromise = service.buildReport(paths, { timeframe: '7', reportId: 'progress-a' });
    for (let attempt = 0; attempt < 10 && !release; attempt += 1) await new Promise(resolve => setImmediate(resolve));
    expect(service.reportProgressExact('custom-enclosure', 'progress-a').status).toBe('generating');
    expect(service.reportProgressExact('custom-enclosure', 'progress-b')).toEqual({ status: 'idle' });
    expect(service.reportProgressExact('custom-enclosure', '')).toEqual({ status: 'idle' });
    expect(service.reportProgress('custom-enclosure', 'progress-b')).toEqual({ status: 'idle' });
    release({ source: 'test-authority', diagnostics: [], terrariumHistory: { contract_version: 'sensor-telemetry-v2', probe_series: [], rows: [] } });
    await reportPromise;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unexpected Reports errors are bounded and missing data roots do not fabricate records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-bounded-'));
  try {
    const logger = { error: jest.fn() };
    const paths = makePaths(root);
    const failing = createService(root, { logger, loadConfig: () => { throw new Error('secret at /home/private/root'); } });
    const failed = await failing.service.buildReport(paths, { sensors: 'false' });
    expect(failed).toEqual({ status: 500, body: { error: 'Failed to compile report.', code: 'REPORT_GENERATION_FAILED' } });
    expect(logger.error).toHaveBeenCalledTimes(1);

    const noRootService = createService(root, { notesDir: '' }).service;
    const noRootPaths = { ...paths, notesDir: '' };
    const empty = await noRootService.buildReport(noRootPaths, { sensors: 'false' });
    expect(empty.body.sections.find(section => section.key === 'weights')).toMatchObject({ state: 'empty', records: [] });
    expect(empty.body.sections.find(section => section.key === 'lengths')).toMatchObject({ state: 'empty', records: [] });

    const fallbackService = createService(root, { isReferenceZone: undefined }).service;
    const noScopedNotesDir = { ...paths, notesDir: undefined, terrarium: { id: 'arbitrary-no-name', has_sensors: false } };
    const fallback = await fallbackService.buildReport(noScopedNotesDir, { sensors: 'false' });
    expect(fallback.body.scope).toEqual({ id: 'arbitrary-no-name', name: 'arbitrary-no-name', kind: 'enclosure' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Reports routes require an explicit matching scope and provide progress by exact report id', async () => {
  const calls = [];
  const service = {
    buildReport: jest.fn(async (paths, query) => { calls.push([paths.terrarium.id, query.reportId]); return { body: { contract_version: 'keeper-report-v1' } }; }),
    reportProgressExact: jest.fn((terrariumId, reportId) => ({ status: 'idle', terrariumId, reportId }))
  };
  const app = requestApp(service);
  expect((await request(app).get('/api/reports')).status).toBe(400);
  expect((await request(app).get('/api/reports/progress')).status).toBe(400);
  expect((await request(app).get('/api/reports').query({ terrarium: 'other' })).status).toBe(400);
  expect((await request(app).get('/api/reports').query({ terrarium: 'custom-enclosure', reportId: 'req-1' })).body.contract_version).toBe('keeper-report-v1');
  const progress = await request(app).get('/api/reports/progress').query({ terrarium: 'custom-enclosure', reportId: 'req-1' });
  expect(progress.body).toMatchObject({ terrariumId: 'custom-enclosure', reportId: 'req-1' });
  const idleProgress = await request(app).get('/api/reports/progress').query({ terrarium: 'custom-enclosure' });
  expect(idleProgress.body).toMatchObject({ status: 'idle', report_id: null });
  expect(calls).toEqual([['custom-enclosure', 'req-1']]);
  expect(service.reportProgressExact).toHaveBeenCalledWith('custom-enclosure', 'req-1');
  expect(service.reportProgressExact).toHaveBeenLastCalledWith('custom-enclosure', '');

  const failing = requestApp({
    buildReport: async () => { throw new Error('private path /home/secret'); },
    reportProgressExact: () => { throw new Error('private path /home/secret'); }
  });
  expect(await request(failing).get('/api/reports').query({ terrarium: 'custom-enclosure' })).toMatchObject({
    status: 500, body: { error: 'Failed to compile report.', code: 'REPORT_GENERATION_FAILED' }
  });
  expect((await request(failing).get('/api/reports/progress').query({ terrarium: 'custom-enclosure', reportId: 'broken' })).body.status).toBe('idle');
});

test('legacy diagnostic route factories retain their progress fallback and bundle result shapes', async () => {
  const app = express();
  app.use(createDiagnosticRouter({
    routes: ['context-dump', 'progress'],
    service: {
      contextDump: jest.fn(async (_paths, query) => ({ body: { echoed: query.echo } })),
      reportProgress: jest.fn((terrariumId, reportId) => ({ status: 'generating', terrariumId, reportId }))
    }
  }));
  expect((await request(app).get('/api/context-dump').query({ echo: 'legacy' })).body).toEqual({ echoed: 'legacy' });
  expect((await request(app).get('/api/data-report/progress').query({ terrarium: 'legacy-zone', report_id: 'legacy-id' })).body)
    .toEqual({ status: 'generating', terrariumId: 'legacy-zone', reportId: 'legacy-id' });
  expect((await request(app).get('/api/data-report/progress').query({ terrariumId: 'alternate-zone' })).body)
    .toEqual({ status: 'generating', terrariumId: 'alternate-zone' });

  const idleApp = express();
  idleApp.use((req, _res, next) => { req.tPaths = { terrarium: { id: 'custom-enclosure' }, demo: false }; next(); });
  idleApp.use(createDiagnosticRouter({ routes: ['reports'], service: { buildReport: async () => ({ body: {} }) } }));
  const idle = await request(idleApp).get('/api/reports/progress').query({ terrarium: 'custom-enclosure' });
  expect(idle.body).toEqual({ status: 'idle', report_id: null });
  const repeatedId = await request(idleApp).get('/api/reports/progress').query({ terrarium: 'custom-enclosure', reportId: ['a', 'b'] });
  expect(repeatedId.body).toEqual({ status: 'idle', report_id: null });

  const missingProgressApp = express();
  missingProgressApp.use(createDiagnosticRouter({ routes: ['progress'], service: {} }));
  expect((await request(missingProgressApp).get('/api/data-report/progress').query({ terrarium: 'legacy-zone' })).body).toEqual({ status: 'idle' });

  const bundleApp = express();
  bundleApp.use(express.json());
  bundleApp.use(createDiagnosticRouter({ routes: ['bundle'], service: {
    diagnosticsBundle: jest.fn()
      .mockResolvedValueOnce({ status: 500, body: { code: 'BUNDLE_FAILED' } })
      .mockResolvedValueOnce({ buffer: Buffer.from('bundle'), headers: { 'Content-Type': 'application/zip' } })
  } }));
  expect((await request(bundleApp).post('/api/diagnostics/bundle').send({ feedbackNote: 'feedback' })).body).toEqual({ code: 'BUNDLE_FAILED' });
  const goodBundle = await request(bundleApp).post('/api/diagnostics/bundle').send({ feedbackNote: 'feedback' });
  expect(goodBundle.status).toBe(200);
  expect(goodBundle.headers['content-type']).toContain('application/zip');
  expect(goodBundle.text).toBe('bundle');
});

test('Keeper can use Reports while legacy context dumps stay Owner-only', () => {
  const keeper = path => decide({ role: 'keeper', method: 'GET', path, localAuthEnabled: true });
  expect(keeper('/api/reports').allowed).toBe(true);
  expect(keeper('/api/reports/progress').allowed).toBe(true);
  expect(keeper('/api/context-dump').allowed).toBe(false);
  expect(keeper('/api/data-report/progress').allowed).toBe(false);
  expect(decide({ role: 'owner', method: 'GET', path: '/api/reports', localAuthEnabled: true }).allowed).toBe(true);
  expect(decide({ role: 'corrupt-role', method: 'GET', path: '/api/reports', localAuthEnabled: true }).allowed).toBe(false);
  expect(decide({ role: 'corrupt-role', method: 'GET', path: '/api/reports', localAuthEnabled: false }).allowed).toBe(true);
  expect(decide({ role: 'keeper', method: 'GET', path: '/api/reports', localAuthEnabled: true, isDemoScope: true }).allowed).toBe(true);
});

test('trusted Demo scope gets a structured synthetic response without invoking real service collaborators', async () => {
  expect(buildDemoReport().body.contract_version).toBe('keeper-report-v1');
  const service = { buildReport: jest.fn(), reportProgressExact: jest.fn() };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tPaths = { terrarium: { id: 'demo-arcadia', name: 'PRIVATE REAL ENCLOSURE NAME' }, demo: true }; next(); });
  app.use(createArcadiaScopePolicyMiddleware({ globalSurfacePolicies: undefined }));
  app.use(createDiagnosticRouter({ routes: ['reports'], service }));
  const result = await request(app).get('/api/reports').query({ terrarium: 'demo-arcadia', timeframe: '7', reportId: 'demo-r' });
  expect(result.status).toBe(200);
  expect(result.body.contract_version).toBe('keeper-report-v1');
  expect(result.body.scope).toEqual({ id: 'demo-arcadia', name: 'Arcadia', kind: 'enclosure' });
  expect(result.body.sections).toHaveLength(11);
  expect(result.body.telemetry.details.source).toBe('arcadia_demo_simulator');
  expect(result.body.markdown).toContain('Synthetic Demo evidence only');
  expect(result.body.markdown).toContain('24.0 °C');
  expect(result.body.markdown).toContain('62% RH');
  expect(JSON.stringify(result.body)).not.toContain('PRIVATE REAL ENCLOSURE NAME');
  expect(service.buildReport).not.toHaveBeenCalled();
  expect(service.reportProgressExact).not.toHaveBeenCalled();
  const directResponse = { status: jest.fn(function status() { return this; }), json: jest.fn() };
  const directNext = jest.fn();
  createArcadiaScopePolicyMiddleware()({
    method: 'GET', path: '/api/reports', tPaths: { demo: true, terrarium: { id: 'demo-arcadia' } }, query: undefined
  }, directResponse, directNext);
  expect(directResponse.status).toHaveBeenCalledWith(200);
  expect(directResponse.json.mock.calls[0][0].contract_version).toBe('keeper-report-v1');
  expect(directNext).not.toHaveBeenCalled();
  expect((await request(app).get('/api/reports/progress').query({ terrarium: 'demo-arcadia', reportId: 'demo-r' })).body)
    .toMatchObject({ contract_version: 'keeper-report-progress-v2', status: 'unknown', report_id: 'demo-r', synthetic: true });
  expect((await request(app).get('/api/reports/progress').query({ terrarium: 'demo-arcadia' })).body)
    .toMatchObject({ status: 'idle', report_id: null, synthetic: true });

  const unInterceptedApp = express();
  unInterceptedApp.use((req, res, next) => { req.tPaths = { terrarium: { id: 'demo-arcadia' }, demo: true }; next(); });
  unInterceptedApp.use(createDiagnosticRouter({ routes: ['reports'], service }));
  expect((await request(unInterceptedApp).get('/api/reports').query({ terrarium: 'demo-arcadia' })).status).toBe(503);
  expect(service.buildReport).not.toHaveBeenCalled();

  const malformed = await request(app).get('/api/reports').query({ terrarium: 'demo-arcadia', startDate: 'bad', endDate: '2026-10-01' });
  expect(malformed.status).toBe(400);
  const reversed = await request(app).get('/api/reports').query({ terrarium: 'demo-arcadia', startDate: '2026-10-10', endDate: '2026-10-01' });
  expect(reversed.status).toBe(400);
  const deselected = await request(app).get('/api/reports').query({
    terrarium: 'demo-arcadia', startDate: '2026-10-01', endDate: '2026-10-07', tempUnit: 'f',
    targets: 'false', schedules: 'false', residents: 'false', profiles: 'false', notes: 'false',
    weights: 'false', lengths: 'false', sensors: 'false', plants: 'false', cleanup_crew: 'false', substrate: 'false'
  });
  expect(deselected.status).toBe(200);
  expect(deselected.body.temperature_unit).toBe('f');
  expect(deselected.body.sections.every(section => section.state === 'not_included')).toBe(true);
  const fahrenheit = await request(app).get('/api/reports').query({ terrarium: 'demo-arcadia', timeframe: '7', temperatureUnit: 'f' });
  const demoTemperature = fahrenheit.body.telemetry.summary.windows[0].probes[0].metrics.temp_c.sample_stats.mean;
  expect(demoTemperature).toBe(24);
  expect(fahrenheit.body.markdown.match(/75\.2 °F/g)).toHaveLength(1);
});

describe('Report endpoints cache-control and writeHead response handling', () => {
  function makeReportRuntime(overrides = {}) {
    return createRuntimeContext({
      publicDir: '/tmp',
      paths: { defaultTimelapseVideoPath: '/video.mp4' },
      setAppShellNoCacheHeaders: jest.fn(),
      middleware: {
        localAuth: { localAuthEnabled: () => false },
        terrariumScoping: {
          explicitTerrariumId: req => req.query?.terrarium || 'orchard',
          invalidTerrariumId: 'INVALID',
          getTerrariumPaths: () => ({ terrarium: { id: 'orchard' } }),
          rejectUnresolvedTerrariumScope: () => false
        },
        arcadiaScopePolicy: { globalSurfacePolicies: [] },
        authorization: { localAuthEnabled: () => false },
        aiExecutionPolicy: {
          evaluateAiExecutionPolicy: () => ({ allowed: true }),
          safetyAcceptancePayload: a => a,
          betaPrivacyConsentPayload: c => c
        }
      },
      mountAuthRoutes: () => {},
      mountImageRoutes: () => {},
      mountRoutes: () => {},
      ...overrides
    });
  }

  test('evaluates non-string or malformed request paths safely without setting report cache headers', () => {
    const runtime = makeReportRuntime();
    const app = createApp(runtime);

    const reportMiddlewareLayer = app.router.stack.find(layer => (
      layer.handle?.toString().includes('reportPath')
    ));
    expect(reportMiddlewareLayer).toBeDefined();
    const reportMiddleware = reportMiddlewareLayer.handle;

    const nonStringPaths = [
      { startsWith: () => false },
      { startsWith: () => false, toString: () => 'not-a-string' }
    ];
    for (const badPath of nonStringPaths) {
      const req = { path: badPath, method: 'POST' };
      const res = { set: jest.fn() };
      const next = jest.fn();

      reportMiddleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.set).not.toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    }
  });

  test('enforces private, no-store headers across all writeHead argument shapes on report endpoints', () => {
    const runtime = makeReportRuntime();
    const app = createApp(runtime);

    const reportMiddleware = app.router.stack.find(layer => (
      layer.handle?.toString().includes('reportPath')
    )).handle;

    function invokeWrappedWriteHead(method, routePath, writeHeadCall) {
      let returnedArgs;
      const nativeWriteHead = jest.fn((...args) => {
        returnedArgs = args;
        return res;
      });
      const res = {
        headers: {},
        set: jest.fn((name, value) => { res.headers[name.toLowerCase()] = value; return res; }),
        setHeader: jest.fn((name, value) => { res.headers[name.toLowerCase()] = value; return res; }),
        writeHead: nativeWriteHead
      };
      const req = { method, path: routePath };
      reportMiddleware(req, res, () => {});
      writeHeadCall(res);
      return { res, nativeWriteHead, returnedArgs };
    }

    // Form A: writeHead(status, headersObj) -> headersIndex 1, object mutated with private, no-store
    const callA = invokeWrappedWriteHead('POST', '/api/reports', res => {
      res.writeHead(200, { 'X-Custom-A': 'val-a', 'Cache-Control': 'public, max-age=3600' });
    });
    expect(callA.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callA.returnedArgs[1]).toEqual({ 'X-Custom-A': 'val-a', 'Cache-Control': 'private, no-store' });

    // Form B: writeHead(status, statusMessage, headersObj) -> headersIndex 2, object mutated with private, no-store
    const callB = invokeWrappedWriteHead('GET', '/api/reports/latest', res => {
      res.writeHead(200, 'Custom OK', { 'X-Custom-B': 'val-b', 'Cache-Control': 'public' });
    });
    expect(callB.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callB.returnedArgs[2]).toEqual({ 'X-Custom-B': 'val-b', 'Cache-Control': 'private, no-store' });

    // Form C1: writeHead(status) -> no headers object passed, setHeader enforces private, no-store
    const callC1 = invokeWrappedWriteHead('GET', '/api/reports/latest/', res => {
      res.writeHead(200);
    });
    expect(callC1.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC1.returnedArgs).toEqual([200]);

    // Form C2: writeHead(status, statusMessage) without headers object -> args[2] undefined
    const callC2 = invokeWrappedWriteHead('POST', '/api/reports/', res => {
      res.writeHead(200, 'Custom Message');
    });
    expect(callC2.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC2.returnedArgs).toEqual([200, 'Custom Message']);

    // Form C3: writeHead(status, null, headersObj) -> args[1] null -> headersIndex 2
    const callC3 = invokeWrappedWriteHead('HEAD', '/api/reports/latest', res => {
      res.writeHead(200, null, { 'X-Custom-C': 'val-c' });
    });
    expect(callC3.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC3.returnedArgs[2]).toEqual({ 'X-Custom-C': 'val-c', 'Cache-Control': 'private, no-store' });

    // Form C4: writeHead(status, arrayHeaders) -> Array.isArray is true, not an object to spread
    const callC4 = invokeWrappedWriteHead('GET', '/api/reports/latest', res => {
      res.writeHead(200, [['X-Custom-D', 'val-d']]);
    });
    expect(callC4.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC4.returnedArgs[1]).toEqual([['X-Custom-D', 'val-d']]);
  });
});
