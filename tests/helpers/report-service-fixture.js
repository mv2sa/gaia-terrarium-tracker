'use strict';

const fs = require('fs');
const path = require('path');
const { createDiagnosticService } = require('../../lib/services/diagnostic');

const AS_OF = '2026-10-12T12:00:00.000Z';

function createService(root, overrides = {}) {
  const history = jest.fn(async ({ window }) => ({
    source: 'test-authority', diagnostics: [],
    terrariumHistory: {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ series_id: 'probe-a', name: 'Probe A', recorded_label: 'Probe A', metadata_status: 'resolved' }],
      source_exclusion_provenance: [{ reason: 'loader_extension_fault', scope: { type: 'report' }, count: 2, source_stage: 'synthetic-test-loader' }],
      rows: [
        { timestamp: new Date(window.end_ms - 60000).toISOString(), readings: { 'probe-a': { temp_c: 24, humidity_pct: 63 } } },
        { timestamp: new Date(window.end_ms - 45000).toISOString(), readings: { 'probe-a': { temp_c: 24.5, humidity_pct: 64 } } },
        { timestamp: new Date(window.end_ms - 30000).toISOString(), readings: { 'probe-a': { temp_c: 25, humidity_pct: 65 } } }
      ]
    }
  }));
  const sensorsService = {
    trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
    fetchLatest: jest.fn(async () => ({
      contract_version: 'sensor-telemetry-v2', timestamp: AS_OF,
      probe_series: [{ series_id: 'probe-a', name: 'Probe A', recorded_label: 'Probe A', metadata_status: 'resolved' }],
      readings: { 'probe-a': { temp_c: 24, humidity_pct: 63 } }, computed: {}
    })),
    loadSensorHistoryWindow: history
  };
  const service = createDiagnosticService({
    fs, path, notesDir: root, sensorsService, dateFactory: () => new Date(AS_OF),
    isReferenceZone: terrarium => terrarium?.role === 'reference',
    getRegistryTerrariums: () => [], getSensorTerrariumParam: terrarium => terrarium.id,
    referenceZoneId: 'ambient', logger: { error: jest.fn() },
    formatScheduleEntry: entry => entry.time || '', formatChangeValue: entry => entry.action || '', cameraLocationLabel: () => 'Unavailable',
    renderResidentCareOverridesMarkdown: () => '', renderUntrustedCareSheetMarkdown: () => '',
    activeCareProfiles: () => [], careProfileLabel: profile => profile.name || 'Care profile',
    careSheetHeadingSubject: () => 'Resident', markdownHeadingText: value => String(value || ''),
    normalizeBaselineResidents: value => value,
    ...overrides
  });
  return { service, sensorsService, history };
}

function makePaths(root, terrarium = { id: 'custom-enclosure', name: 'Custom Habitat', has_sensors: true }) {
  const enclosureDir = path.join(root, terrarium.id);
  fs.mkdirSync(enclosureDir, { recursive: true });
  return {
    notesDir: enclosureDir,
    observationsDir: path.join(enclosureDir, 'observations'),
    baselineJsonFile: path.join(enclosureDir, 'enclosure_baseline.json'),
    terrarium
  };
}

module.exports = { AS_OF, createService, makePaths };
