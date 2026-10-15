'use strict';

const { validateReport } = require('../lib/report-response-validation');
const { attachDisplayMetadata } = require('../lib/report-presentation');
const { validReport } = require('./report-latest-fixture');

test.each(['c', 'f'])('accepts real producer display metadata in %s without changing the report', temperatureUnit => {
  const report = validReport();
  report.temperature_unit = temperatureUnit;
  const events = report.changes.configuration.events;
  attachDisplayMetadata(events, { temperatureUnit });
  expect(events[0]).toMatchObject({ old_display: '(unset)', new_display: '08:00' });
  const original = JSON.stringify(report);
  expect(validateReport(report, report.scope)).toBe(report);
  expect(JSON.stringify(report)).toBe(original);
});

test.each(['reference_configuration_unavailable', 'reference_source_identity_unavailable', 'reference_not_acquired'])(
  'accepts the real reference producer limitation %s', reason => {
    const report = validReport();
    report.changes.reference = { status: 'unavailable', reason, comparisons: [] };
    expect(validateReport(report, report.scope)).toBe(report);
  }
);

test.each(['old_display', 'new_display'])('rejects corrupted producer display metadata in %s', key => {
  const report = validReport();
  attachDisplayMetadata(report.changes.configuration.events, { temperatureUnit: report.temperature_unit });
  report.changes.configuration.events[0][key] = 'Not the recorded value';
  expect(() => validateReport(report, report.scope)).toThrow(expect.objectContaining({ code: 'REPORT_RECORD_INVALID' }));
  report.changes.configuration.events[0][key] = 42;
  expect(() => validateReport(report, report.scope)).toThrow(expect.objectContaining({ code: 'REPORT_RECORD_INVALID' }));
});

test.each([
  ['start_ms', 'not an instant'], ['end_ms', null], ['partial_date', 'false']
])('rejects malformed additive endpoint field %s', (key, value) => {
  const report = validReport();
  report.changes.climate.comparisons[0].from[key] = value;
  expect(() => validateReport(report, report.scope)).toThrow(expect.objectContaining({ code: 'REPORT_RECORD_INVALID' }));
});

test('rejects an incomplete additive endpoint boundary set', () => {
  const report = validReport();
  delete report.changes.climate.comparisons[0].from.start_ms;
  expect(() => validateReport(report, report.scope)).toThrow(expect.objectContaining({ code: 'REPORT_RECORD_INVALID' }));
});

test('accepts legacy complete-date endpoint fields without manufacturing additive bounds', () => {
  const report = validReport();
  const endpoint = report.changes.climate.comparisons[0].from;
  for (const key of ['start_ms', 'end_ms', 'partial_date']) delete endpoint[key];
  expect(validateReport(report, report.scope)).toBe(report);
  expect(Object.hasOwn(endpoint, 'start_ms')).toBe(false);
});

test('retains finite fractional supported milliseconds from unrounded canonical intervals', () => {
  const report = validReport();
  const endpoint = report.changes.climate.comparisons[0].from;
  endpoint.supported_ms -= 0.5;
  endpoint.coverage_pct = endpoint.supported_ms / endpoint.duration_ms * 100;
  expect(validateReport(report, report.scope)).toBe(report);
});
