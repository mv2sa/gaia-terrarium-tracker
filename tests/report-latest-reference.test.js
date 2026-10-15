'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createReportLatestStore } = require('../lib/report-latest-store');

test.each([true, false])('saves a registered reference report with sensors selected=%s without inventing a comparison fault', async sensors => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'report-latest-reference-')));
  try {
    const instant = '2026-10-12T12:00:00.000Z';
    const ambient = { id: 'ambient', name: 'Synthetic room reference', role: 'reference', has_sensors: true };
    const directory = path.join(root, ambient.id);
    fs.mkdirSync(directory);
    const tPaths = { notesDir: directory, observationsDir: path.join(directory, 'observations'),
      baselineJsonFile: path.join(directory, 'enclosure_baseline.json'), terrarium: ambient };
    const history = jest.fn(async ({ window }) => ({
      source: 'test-authority', diagnostics: [],
      // This is the real loader's acquisition shape for a reference-zone report.
      metadata: { ambient_acquisition: { source_id: null, status: 'not_acquired' } },
      terrariumHistory: { contract_version: 'sensor-telemetry-v2', source_exclusion_provenance: [],
        probe_series: [{ series_id: 'probe-a', name: 'Probe A', recorded_label: 'Probe A', metadata_status: 'resolved' }],
        rows: [{ timestamp: new Date(window.end_ms - 60000).toISOString(),
          readings: { 'probe-a': { temp_c: 24, humidity_pct: 63 } } }] }
    }));
    const store = createReportLatestStore({ fs, path, notesDir: root, dateFactory: () => new Date(instant) });
    const service = createDiagnosticService({
      fs, path, notesDir: root, dateFactory: () => new Date(instant), logger: { error: jest.fn() },
      sensorsService: { trendWindowResolver: { getTimezone: () => 'Etc/UTC' },
        fetchLatest: async () => ({ contract_version: 'sensor-telemetry-v2', timestamp: instant,
          probe_series: [], readings: {}, computed: {} }), loadSensorHistoryWindow: history },
      isReferenceZone: scope => scope?.role === 'reference',
      getRegistryTerrariums: () => [ambient], loadRegistry: () => ({ terrariums: [ambient] }),
      getSensorTerrariumParam: scope => scope.id, referenceZoneId: ambient.id,
      formatScheduleEntry: entry => entry?.time || '', formatChangeValue: entry => entry?.action || '',
      cameraLocationLabel: () => 'Unavailable', renderResidentCareOverridesMarkdown: () => '',
      renderUntrustedCareSheetMarkdown: () => '', activeCareProfiles: () => [],
      careProfileLabel: profile => profile?.name || 'Care profile', careSheetHeadingSubject: () => 'Resident',
      markdownHeadingText: value => String(value || ''), normalizeBaselineResidents: value => value,
      reportLatestStore: store,
      resolveRegisteredReportScope: id => id === ambient.id ? { id, kind: 'reference' } : null,
      reportRestoreFence: { isBlocked: () => false, epoch: () => 0 }
    });
    const query = { timeframe: '7', sensors: String(sensors), reportId: 'reference-request' };
    const legacy = await service.buildReport(tPaths, query);
    const expected = { status: 'not_included', reason: sensors ? 'reference_scope' : 'deselected', comparisons: [] };
    expect(legacy.body.changes.reference).toEqual(expected);
    const saved = await service.generateLatestReport(tPaths, query, ambient.id);
    expect(saved.body).toMatchObject({ status: 'saved', scope: { id: ambient.id, kind: 'reference' } });
    expect(saved.body.report.changes.reference).toEqual(expected);
    const restored = await service.getLatestReport(tPaths, ambient.id);
    expect(restored).toEqual(saved.body);
    expect(restored.report.markdown).toBe(saved.body.report.markdown);
    expect(history).toHaveBeenCalledTimes(sensors ? 2 : 0);
    expect(service.reportProgressExact(ambient.id, query.reportId)).toEqual({ status: 'idle' });
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
