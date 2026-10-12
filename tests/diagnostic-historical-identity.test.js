'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'diagnostic-historical-identity-'));
let tPaths;
beforeEach(() => { fs.mkdirSync(path.join(root, 'observations'), { recursive: true }); tPaths = { notesDir: root, observationsDir: path.join(root, 'observations'), baselineJsonFile: path.join(root, 'baseline.json'), terrarium: { id: 'arbitrary', name: 'Primary', resident: 'Successor' } }; });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function make(overrides = {}) {
  const deps = { fs, path, dateFactory: () => new Date('2026-07-10T12:00:00Z'), logger: { error: jest.fn() },
    residentContextReader: { enabled: true, current: () => ({ outcome: 'active', resident_id: 'successor' }) },
    normalizeBaselineResidents: value => value, formatScheduleEntry: () => '', formatChangeValue: String,
    cameraLocationLabel: () => 'unknown', renderResidentCareOverridesMarkdown: () => '', renderUntrustedCareSheetMarkdown: String,
    activeCareProfiles: data => data._profiles || [], careProfileLabel: p => p.id, careSheetHeadingSubject: () => 'resident', markdownHeadingText: String,
    buildSensorTelemetryMarkdown: async () => 'Factual telemetry\n', ...overrides };
  return { service: createDiagnosticService(deps), deps };
}
function rows(date, entries) { const file = path.join(tPaths.observationsDir, `${date}-observations.jsonl`); fs.writeFileSync(file, entries.map(entry => typeof entry === 'string' ? entry : JSON.stringify(entry)).join('\n') + '\n'); return file; }

test('context dump excludes all historical inference and reports while preserving source bytes and manual notes', async () => {
  const file = rows('2026-07-10', ['{bad', '', { resident_id: 'predecessor', image_time: '2026-07-10T10:00:00Z', resident_sighted: true,
    caretaker_insights: [{ habitat_only: true, text: 'historic habitat inference' }], observation: { narrative: 'historic identity inference', concerns: ['historic concern'] } },
  { type: 'caretaker_note', timestamp: '2026-07-10T11:00:00Z', note: 'Manual record', actions: { misted: true } }]);
  const before = fs.readFileSync(file);
  const report = path.join(tPaths.observationsDir, '2026-07-10-report.json'); fs.writeFileSync(report, '{"sections":[{"content":"historical report prose"}]}');
  const md = (await make().service.contextDump(tPaths, {})).body.markdown;
  expect(md).toContain('Manual record'); expect(md).toContain('Factual telemetry');
  for (const retired of ['historic habitat inference', 'historic identity inference', 'historic concern', 'historical report prose', 'Actions Taken', 'Sightings', 'Daily Observation Stats']) expect(md).not.toContain(retired);
  expect(fs.readFileSync(file)).toEqual(before); expect(fs.readFileSync(report, 'utf8')).toContain('historical report prose');
});

test('periods canonicalize exact local-date and half-open instant bounds while retaining undated legacy notes', async () => {
  rows('2026-07-01', [{ type: 'caretaker_note', note: 'outside seven days', timestamp: '2026-07-01T10:00:00Z' }]);
  rows('2026-07-05', [{ type: 'caretaker_note', note: 'inside seven days', timestamp: '2026-07-05T10:00:00Z' }]);
  rows('2026-07-10', [
    { type: 'caretaker_note', note: 'last second', timestamp: '2026-07-10T11:59:59Z' },
    { type: 'caretaker_note', note: 'exact end', timestamp: '2026-07-10T12:00:00Z' },
    { type: 'caretaker_note', note: 'future note', timestamp: '2026-07-10T13:00:00Z' },
    { type: 'caretaker_note', note: 'before start', timestamp: '2026-07-03T23:59:59Z' },
    { type: 'caretaker_note', note: 'undated legacy' }
  ]);
  const { service } = make(); const md = (await service.contextDump(tPaths, { timeframe: '7', baseline: 'false' })).body.markdown;
  expect(md).toContain('7 local dates (2026-07-04 to 2026-07-10 [Etc/UTC]');
  for (const text of ['inside seven days', 'last second', 'undated legacy']) expect(md).toContain(text);
  for (const text of ['outside seven days', 'exact end', 'future note', 'before start']) expect(md).not.toContain(text);
  const fallback = (await service.contextDump(tPaths, { timeframe: '5', baseline: 'false' })).body.markdown;
  expect(fallback).toContain('30 local dates'); expect(fallback).toContain('outside seven days');
  expect((await make({ sensorsService: { trendWindowResolver: { getTimezone: () => 'America/New_York' } } }).service.contextDump(tPaths, { timeframe: '7', baseline: 'false' })).body.markdown).toContain('[America/New_York]');
});

test('not-applicable occupancy omits resident context but retains keeper instructions, plants and cleanup crew', async () => {
  fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({ resident: { name: 'Hidden Resident', species: 'gecko', care_profile_id: 'p1' }, care_sheet: 'Do not show',
    _profiles: [{ id: 'p1' }], general_instructions: 'Clean glass weekly.', cleanup_crew: { isopods: ['Cubaris sp'] }, plants: { ground: ['Peperomia'] } }));
  const normalize = jest.fn(() => { throw new Error('must not fabricate a resident'); });
  const { service } = make({ normalizeBaselineResidents: normalize, residentContextReader: { enabled: true, current: () => ({ outcome: 'not_applicable' }) } });
  const md = (await service.contextDump(tPaths, {})).body.markdown;
  for (const text of ['Primary resident', 'Hidden Resident', 'Do not show', 'Active care profiles', 'Resident:']) expect(md).not.toContain(text);
  for (const text of ['Clean glass weekly.', 'Cubaris sp', 'Peperomia']) expect(md).toContain(text);
  expect(normalize).not.toHaveBeenCalled();
});

test('unnamed residents use neutral wording and unresolved context fails closed', async () => {
  tPaths.terrarium = { id: 'arbitrary', name: 'Primary' }; fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify({ resident: { species: 'crested gecko' } }));
  const md = (await make().service.contextDump(tPaths, {})).body.markdown;
  expect(md).toContain('Primary resident — crested gecko'); expect(md).toContain('Resident: resident'); expect(md).not.toContain('Sightings');
  for (const outcome of ['unavailable', 'ambiguous']) expect(await make({ residentContextReader: { enabled: true, current: () => ({ outcome }) } }).service.contextDump(tPaths, {})).toMatchObject({ status: 503, body: { outcome } });
});

test('malformed history is ignored but storage failures are not disguised as an empty healthy report', async () => {
  rows('2026-07-10', ['{bad', 'null', { type: 'caretaker_note', note: 'retained' }]);
  expect((await make().service.contextDump(tPaths, {})).body.markdown).toContain('retained');
  fs.rmSync(tPaths.observationsDir, { recursive: true });
  expect((await make().service.contextDump(tPaths, {})).body.markdown).toContain('No caretaker notes');
  fs.mkdirSync(tPaths.observationsDir);
  expect((await make({ fs: { ...fs, readdirSync: () => { throw new Error('disk'); } } }).service.contextDump(tPaths, {})).status).toBe(500);
  fs.writeFileSync(tPaths.baselineJsonFile, '{bad'); expect((await make().service.contextDump(tPaths, {})).status).toBe(500);
});

test('manual note and heading escaping prevents injected headings or active markup', async () => {
  tPaths.terrarium = { id: 'arbitrary', name: 'Habitat <script>alert(1)</script>\n# Injected H1', resident: 'Gaia | Label | <img src=x>' };
  rows('2026-07-10', [{ type: 'caretaker_note', note: '<script>alert(1)</script>\n# Header Injection\nLine 2', timestamp: '2026-07-10T11:00:00Z' }]);
  const md = (await make().service.contextDump(tPaths, { baseline: 'false' })).body.markdown;
  expect(md).toContain('Enclosure: Habitat Injected H1'); expect(md).toContain('Resident: Gaia | Label |');
  expect(md).toContain('\\# Header Injection'); expect(md).not.toContain('<script>'); expect(md).not.toContain('<img');
});
