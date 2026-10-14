'use strict';

const { projectConfigurationChanges } = require('../lib/report-changes');
const { buildReportSections } = require('../lib/report-model');
const { formatConfigurationChangesMarkdown } = require('../lib/report-changes-markdown');

const period = { startMs: Date.parse('2026-10-01T00:00:00Z'), endMs: Date.parse('2026-10-08T00:00:00Z'), timezone: 'UTC' };
const inclusions = { includeSchedules: true, includePlants: true, includeCleanupCrew: true, includeSubstrate: true,
  includeResidents: false, includeProfiles: false, includeNotes: false, includeWeights: false, includeLengths: false,
  includeTargets: false, includeSensors: false };
const change = (path, value, category = 'hardware') => ({ timestamp: '2026-10-03T12:00:00Z', category,
  path, action: 'changed', old_value: value, new_value: value, summary: `Untrusted ${JSON.stringify(value)}` });

test.each([
  ['enclosure.camera', 'rtsp://synthetic-user:SYNTH_CREDENTIAL@camera.example.test/stream'],
  ['enclosure.camera', '/home/SYNTH/private.jpg'],
  ['enclosure.camera', 'file:/home/SYNTH/private-photo'],
  ['enclosure.camera', 'Bearer SYNTH_ACCESS_TOKEN'],
  ['enclosure', { camera: 'file:/home/SYNTH/private-photo' }],
  ['enclosure.resident_notes', 'SYNTH_PRIVATE_CARE'],
  ['enclosure.care_sheet', 'SYNTH_PRIVATE_CARE'],
  ['enclosure.unexpected_data', { name: 'Public-looking name', care_sheet: 'SYNTH_PRIVATE_CARE' }],
  ['enclosure', { camera: 'Fixed camera', resident_notes: 'SYNTH_PRIVATE_CARE' }]
])('configuration projection does not echo sensitive scalar or undocumented field values from %s', (path, value) => {
  const source = [change(path, value)];
  const before = JSON.stringify(source);
  const result = projectConfigurationChanges({ changeLog: source, period, inclusions });
  const sections = buildReportSections({ baseline: {}, period, terrarium: { id: 'example' }, inclusions,
    changeEvents: result.events, collectors: { notes: { records: [] }, weights: { records: [] }, lengths: { records: [] } },
    normalizeBaselineResidents: data => data,
    render: { schedules: () => '', plants: () => '', cleanupCrew: () => '', substrate: () => '' }, telemetry: null });
  const serialized = JSON.stringify({ result, sections, markdown: formatConfigurationChangesMarkdown(result) });
  for (const marker of ['SYNTH_CREDENTIAL', '/home/SYNTH', 'SYNTH_PRIVATE_CARE', 'SYNTH_ACCESS_TOKEN']) expect(serialized).not.toContain(marker);
  expect(JSON.stringify(source)).toBe(before);
});
