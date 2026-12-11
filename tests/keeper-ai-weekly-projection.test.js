'use strict';

const { buildReportProjection, withWeeklyNotes } = require('../lib/keeper-ai/report-projection');
const { extractScalarInventory } = require('../lib/keeper-ai/scalar-inventory');
const { priority } = require('../lib/keeper-ai/projection-budget');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { validateModelResponse } = require('../lib/keeper-ai/safety-validator');
const { compileWeeklyReport } = require('../lib/weekly-report-comparison');
const { encodeReportArtifact } = require('../lib/report-artifact-codec');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { executeProjectLatestReport } = require('../lib/report-executor/compute');
const { createService, makePaths } = require('./helpers/report-service-fixture');

const savedAt = '2026-01-10T05:00:00Z';
const base = () => ({ scope: { id: 'test', name: 'Test' }, period: {
  startDate: '2026-01-03', endDate: '2026-01-09', startMs: Date.parse('2026-01-03T00:00:00Z'),
  endMs: Date.parse('2026-01-10T00:00:00Z')
}, sections: [{ key: 'notes', label: 'Notes', state: 'not_included', records: [] }] });
const period = key => ({ key, startDate: '2026-01-03', endDate: '2026-01-09', status: 'partial',
  coverage_gap_provenance: [{ reason: 'outbox_quota', count: 1, first_at: savedAt, last_at: savedAt }],
  probes: [{ label: 'Probe', series_id: 'series', temp_c: { samples: 4, mean: 25, coverage_pct: 80 },
    humidity_pct: { samples: 3, mean: 70, coverage_pct: 75 } }] });

test('manual projection remains unchanged when weekly is absent', () => {
  const report = base();
  expect(buildReportProjection({ report, savedAt })).toEqual(buildReportProjection({ report: { ...report, weekly: null }, savedAt }));
});

test('weekly facts expose canonical typed measurements and gap provenance', () => {
  const report = { ...base(), weekly: { periods: ['current', 'previous_week', 'previous_month', 'previous_3_months'].map(period) } };
  const projection = buildReportProjection({ report, savedAt });
  expect(projection.manifest.sections).toContain('Weekly Comparisons');
  for (const item of report.weekly.periods) {
    const metric = projection.evidenceMap.get(`ev_weekly_${item.key}_1_temp_c`);
    expect(metric.value).toMatchObject({ recorded_label: 'Probe', name: 'Probe', sample_count: 4, mean: 25,
      coverage_pct: 80, start_date: item.startDate, end_date: item.endDate, continuity: 'unverified_across_periods' });
    expect(extractScalarInventory(metric.id, metric.value).inventory.some(entry => entry.literal === '25C')).toBe(true);
    expect(projection.evidenceMap.get(`ev_weekly_${item.key}_status`).value.coverage_gap_provenance).toEqual(item.coverage_gap_provenance);
  }
  expect(priority('ev_weekly_current_status', {})).toBe(2);
});

test('notes are read only inside the exclusive window via anchored non-symlink reads and reject malformed timestamps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka03-notes-proj-'));
  try {
    const obsDir = path.join(dir, 'test', 'observations');
    fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });
    const report = base();
    const lines = [
      { type: 'caretaker_note', timestamp: '2026-01-09T23:59:00Z', note: 'inside' },
      { type: 'caretaker_note', timestamp: '2026-01-10T00:00:00Z', note: 'outside-at-cutoff' },
      { type: 'caretaker_note', timestamp: '2026-01-02T24:00:00Z', note: 'invalid-24h-rollover' },
      { type: 'caretaker_note', timestamp: '2026-02-29T01:00:00Z', note: 'invalid-non-leap-day' },
      { type: 'caretaker_note', timestamp: 'not-a-timestamp', note: 'malformed-ts' },
      { type: 'caretaker_note', note: 'missing-ts', recorded_at: '2026-01-09T12:00:00Z' }
    ].map(JSON.stringify).join('\n');
    fs.writeFileSync(path.join(obsDir, '2026-01-09-observations.jsonl'), lines + '\n', { mode: 0o600 });
    const args = { report, scope: { id: 'test' }, fs, path, notesDir: dir };
    const result = withWeeklyNotes(args);
    expect(result.sections[0]).toMatchObject({ state: 'included', records: [{ note: 'inside' }] });
    expect(report.sections[0].records).toEqual([]);

    // Missing observations dir stays empty.
    expect(withWeeklyNotes({ ...args, scope: { id: 'no-notes-yet' } }).sections[0].state).toBe('empty');

    // Symlinked observation file fails closed to unavailable.
    const secretFile = path.join(dir, 'outside-secret.jsonl');
    fs.writeFileSync(secretFile, JSON.stringify({ type: 'caretaker_note', timestamp: '2026-01-09T12:00:00Z', note: 'secret' }) + '\n');
    fs.symlinkSync(secretFile, path.join(obsDir, '2026-01-08-observations.jsonl'));
    expect(withWeeklyNotes(args).sections[0]).toMatchObject({ state: 'unavailable', records: [] });
    fs.unlinkSync(path.join(obsDir, '2026-01-08-observations.jsonl'));

    // Symlinked observations directory fails closed to unavailable.
    const symScopeDir = path.join(dir, 'sym-scope');
    fs.mkdirSync(symScopeDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(obsDir, path.join(symScopeDir, 'observations'));
    expect(withWeeklyNotes({ ...args, scope: { id: 'sym-scope' } }).sections[0]).toMatchObject({ state: 'unavailable', records: [] });

    // Reference scope stays inapplicable.
    const reference = { ...report, sections: [{ key: 'notes', state: 'not_applicable', records: [] }] };
    expect(withWeeklyNotes({ ...args, report: reference })).toBe(reference);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('weekly gap provenance strips extra nested numeric fields so metadata never gains scalar authority', () => {
  const maliciousPeriod = period('current');
  maliciousPeriod.coverage_gap_provenance = [{
    reason: 'outbox_quota', count: 1, first_at: savedAt, last_at: savedAt,
    mean: 99.9, temp_c: { mean: 88.8 }
  }];
  const report = { ...base(), weekly: { periods: [maliciousPeriod] } };
  const projection = buildReportProjection({ report, savedAt });
  const statusFact = projection.evidenceMap.get('ev_weekly_current_status');
  expect(statusFact.value.coverage_gap_provenance).toEqual([{
    reason: 'outbox_quota', count: 1, first_at: savedAt, last_at: savedAt
  }]);
  const inventory = extractScalarInventory(statusFact.id, statusFact.value).inventory;
  expect(inventory.some(entry => entry.literal.includes('99.9') || entry.literal.includes('88.8'))).toBe(false);
});

function responseFor(ids, detail) {
  return { answer: 'The recorded comparisons require review.',
    evidence_backed_findings: [{ title: 'Recorded comparison', detail, evidence_ids: ids, review_order: 'Context', confidence: 'Medium' }],
    missing_limited_evidence: ['Continuity remains uncertain.'], manual_questions_checks: ['Inspect retained readings.'],
    approved_source_views: [] };
}

function meanToken(projection, id) {
  const fact = projection.evidenceMap.get(id);
  return extractScalarInventory(id, fact.value).inventory.find(item => item.path === 'mean').token;
}

test.each([
  ['sustained drift', [28, 27, 26, 25], 'Recorded means increase across the compared periods.'],
  ['recent reversal', [22, 25, 25, 25], 'The current mean differs from the earlier recorded means.'],
  ['unverified continuity', [25, 25, 25, 25], 'Matching names do not establish probe continuity.'],
  ['reference ambient', [25, 25, 25, 25], 'The ambient records provide context only.']
])('validates %s synthesis using typed weekly tokens', (scenario, values, text) => {
  const keys = ['current', 'previous_week', 'previous_month', 'previous_3_months'];
  const periods = keys.map((key, index) => {
    const item = period(key);
    item.probes[0].temp_c.mean = values[index];
    if (scenario === 'unverified continuity' && index === 3) item.probes[0].label = 'Older probe';
    return item;
  });
  const report = { ...base(), scope: { id: 'test', name: 'Test', kind: scenario === 'reference ambient' ? 'reference' : 'enclosure' },
    weekly: { periods } };
  const projection = buildReportProjection({ report, savedAt });
  const ids = keys.map(key => `ev_weekly_${key}_1_temp_c`);
  const detail = `${text} Current recorded mean: ${meanToken(projection, ids[0])}. Earlier recorded mean: ${meanToken(projection, ids[3])}.`;
  const response = validateModelResponse(responseFor(ids, detail), new Set(projection.evidenceMap.keys()), { evidenceMap: projection.evidenceMap });
  expect(response.evidence_backed_findings[0].detail).toContain(`${values[0]}C`);
});

test('keeper note numbers have no quantitative authority even alongside climate evidence', () => {
  const report = { ...base(), weekly: { periods: [period('current')] }, sections: [
    { key: 'notes', label: 'Notes', state: 'included', records: [{ note: 'At 99 C the lamp changed.' }] }
  ] };
  const projection = buildReportProjection({ report, savedAt, includeNotes: true });
  const id = 'ev_weekly_current_1_temp_c', note = projection.evidenceMap.get('ev_notes_1');
  expect(extractScalarInventory(note.id, note.value).inventory).toHaveLength(0);
  const ids = [id, note.id];
  expect(() => validateModelResponse(responseFor(ids, `The recorded climate mean is ${meanToken(projection, id)}; keeper context differs.`),
    new Set(projection.evidenceMap.keys()), { evidenceMap: projection.evidenceMap })).not.toThrow();
  expect(() => validateModelResponse(responseFor(ids, 'The recorded climate mean was 99 C.'),
    new Set(projection.evidenceMap.keys()), { evidenceMap: projection.evidenceMap })).toThrow();
});

test.each(['unavailable', 'no_rows', 'not_applicable'])('retains %s history and does not invent measurements', status => {
  const unavailable = { ...period('previous_month'), status, probes: [] };
  const projection = buildReportProjection({ report: { ...base(), weekly: { periods: [period('current'), unavailable] } }, savedAt });
  const id = 'ev_weekly_current_1_temp_c', statusId = 'ev_weekly_previous_month_status';
  expect(projection.evidenceMap.get(statusId).value.status).toBe(status);
  expect(projection.evidenceMap.get(statusId).value.coverage_gap_provenance[0].reason).toBe('outbox_quota');
  expect(() => validateModelResponse(responseFor([id, statusId], `The recorded mean is ${meanToken(projection, id)}; historical evidence is limited.`),
    new Set(projection.evidenceMap.keys()), { evidenceMap: projection.evidenceMap })).not.toThrow();
});

test('dense weekly facts are omitted under the projection byte budget', () => {
  const periods = ['current', 'previous_week', 'previous_month', 'previous_3_months'].map(key => {
    const item = period(key);
    item.probes = Array.from({ length: 50 }, (_, i) => ({ ...item.probes[0], label: `Probe ${i}`, series_id: `probe-${i}` }));
    return item;
  });
  const projection = buildReportProjection({ report: { ...base(), weekly: { periods } }, savedAt });
  expect(Buffer.byteLength(projection.projectionText)).toBeLessThanOrEqual(32000);
  expect(projection.manifest.compaction).toBe(true);
  expect(projection.manifest.omission_details.some(item => item.path === 'Weekly Comparisons')).toBe(true);
});

test('revision projection preserves weekly artifact and reads notes only with consent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-projection-'));
  try {
    const scope = { id: 'test', kind: 'enclosure' }, paths = makePaths(root, { id: 'test', name: 'Test', has_sensors: false });
    const compiler = createService(root).service;
    const { body: report } = await compileWeeklyReport({ saturday: '2026-01-10', scope, timezone: 'Etc/UTC',
      compile: query => compiler.buildReport(paths, query) });
    const revision = `weekly-enclosure-2026-01-10-${Date.parse(savedAt)}`;
    const dir = path.join(root, scope.id, '.keeper-reports');
    fs.mkdirSync(dir, { mode: 0o700 });
    const artifact = path.join(dir, `${revision}.json`);
    fs.writeFileSync(artifact, encodeReportArtifact({ contract_version: 'keeper-report-latest-v1', scope,
      status: 'saved', saved_at: new Date(savedAt).toISOString(), report_id: revision, report }), { mode: 0o600 });
    fs.mkdirSync(paths.observationsDir);
    fs.writeFileSync(path.join(paths.observationsDir, '2026-01-09-observations.jsonl'), [
      { type: 'caretaker_note', timestamp: '2026-01-09T23:59:00Z', note: 'inside' },
      { type: 'caretaker_note', timestamp: '2026-01-10T00:00:00Z', note: 'outside' }
    ].map(JSON.stringify).join('\n'));
    const bytes = fs.readFileSync(artifact), mtime = fs.statSync(artifact).mtimeMs;
    const model = { id: 'model', name: 'Model' };
    for (const includeNotes of [false, true]) {
      const spoolDir = fs.mkdtempSync(path.join(root, 'spool-'));
      const manifest = await executeProjectLatestReport({ scope, revision, includeNotes, model, spoolDir, capabilities: { notesDir: root } });
      expect(manifest).toMatchObject({ status: 'saved', reportId: revision });
      const projection = JSON.parse(fs.readFileSync(path.join(spoolDir, 'projection.json'), 'utf8'));
      expect(projection.projectionText.includes('inside')).toBe(includeNotes);
      expect(projection.projectionText).not.toContain('outside');
    }
    const cache = new Map([['test', { marker: true }]]);
    const store = createReportLatestStore({ fs, path, notesDir: root });
    const service = createService(root, { reportLatestStore: store, latestMetadataCache: cache,
      resolveRegisteredReportScope: () => scope }).service;
    expect((await service.getWeeklyReportProjection(paths, 'test', revision, { includeNotes: true })).projection.projectionText).toContain('inside');
    expect(cache.get('test')).toEqual({ marker: true });
    await expect(service.getWeeklyReportProjection(paths, 'test', 'bad')).rejects.toMatchObject({ code: 'REPORT_WEEKLY_INVALID' });
    await expect(service.getWeeklyReportProjection(paths, 'test', revision.replace('enclosure', 'reference'))).rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
    const absent = revision.replace('2026-01-10', '2026-01-17');
    expect((await service.getWeeklyReportProjection(paths, 'test', absent)).status).toBe('absent');
    const absentJob = { scope, revision: absent, includeNotes: false, model, spoolDir: root, capabilities: { notesDir: root } };
    expect((await executeProjectLatestReport(absentJob)).status).toBe('absent');
    await expect(executeProjectLatestReport({ ...absentJob, revision: 'bad' })).rejects.toMatchObject({ code: 'REPORT_WEEKLY_INVALID' });
    await expect(executeProjectLatestReport({ ...absentJob, revision: revision.replace('enclosure', 'reference') }))
      .rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
    const blocked = createService(root, { reportLatestStore: store, resolveRegisteredReportScope: () => scope,
      reportRestoreFence: { isBlocked: () => true } }).service;
    await expect(blocked.getWeeklyReportProjection(paths, 'test', revision)).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
    expect(fs.readFileSync(artifact)).toEqual(bytes);
    expect(fs.statSync(artifact).mtimeMs).toBe(mtime);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
