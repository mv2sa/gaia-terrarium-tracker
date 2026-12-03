'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createReportExecutionGroup } = require('../lib/server-wiring/report-execution-group');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createWeeklyReports } = require('../lib/weekly-reports');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');

test('a queued Saturday report dates generation on admission and dates each physical probe independently', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-admission-'));
  const notesDir = path.join(root, 'notes');
  const registryFile = path.join(root, 'registry.json');
  const scope = { id: 'fern', kind: 'enclosure' };
  const room = { id: 'ambient', kind: 'reference' };
  const terrariums = [scope, room].map(s => ({ id: s.id, name: s.id, role: s.kind, has_sensors: true }));
  let wall = Date.parse('2026-11-07T13:00:00Z');
  const previous = '2026-11-07T11:00:00.000Z';
  const blocked = Promise.withResolvers(), resume = Promise.withResolvers();
  const cutoff = Date.parse('2026-11-07T08:00:00Z');
  // These six Friday readings mix the installation's wall time with the Pi's UTC clock.
  const history = [30, 35, 40, 45, 50].map(minute => ({
    timestamp: `2026-11-06T23:${minute}:00`,
    probes: { West: { temp_c: 18, humidity_pct: 55 } }
  }));
  history.push({ timestamp: '2026-11-07T07:55:00+00:00', probes: { West: { temp_c: 18, humidity_pct: 55 } } });
  history.push({ timestamp: '2026-11-07T00:00:00-08:00',
    probes: { West: { temp_c: 100, humidity_pct: 99 }, NextWeekOnly: { temp_c: 17, humidity_pct: 48 } } });
  const preceding = { timestamp: '2026-10-31T06:55:00Z',
    probes: { West: { temp_c: 17, humidity_pct: 53 }, PreviousWeekOnly: { temp_c: 19, humidity_pct: 50 } } };
  const monthly = [
    { timestamp: '2026-10-07T06:55:00+00:00', probes: { West: { temp_c: 16 } } },
    { timestamp: '2026-08-07T20:55:00+14:00', probes: { West: { temp_c: 15 } } }
  ];
  let first = true;
  const hub = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/sensors/history') {
      const start = url.searchParams.get('start'), end = url.searchParams.get('end');
      return res.end(JSON.stringify([...monthly, preceding, ...history].filter(row => row.timestamp >= start && row.timestamp < end)));
    }
    if (first) {
      first = false;
      blocked.resolve();
      await resume.promise;
    }
    const timestamp = new Date(wall).toISOString();
    const probes = url.searchParams.get('terrarium') === room.id ? { Room: { role: 'reference', temp_c: 20, humidity_pct: 52 } }
      : { East: { timestamp: previous, temp_c: 34, humidity_pct: 18 }, West: { temp_c: 26, humidity_pct: 60 },
        Shared: { role: 'reference', temp_c: 36, humidity_pct: 80 } };
    res.end(JSON.stringify({ timestamp, probes }));
  });
  let executor;
  try {
    await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
    for (const item of terrariums) {
      const dir = path.join(notesDir, item.id);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const changes = [-1, 0, 1].map(offset => ({ category: 'schedule', action: 'changed', field: 'schedules.main_lights[0].start_time',
        timestamp: new Date(cutoff + offset).toISOString(), summary: `Fixture schedule edit ${offset}` }));
      fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), JSON.stringify({ residents: [], enclosure: { name: item.id },
        schedules: { main_lights: [{ start_time: '08:00', end_time: '18:00' }] }, enclosure_change_log: changes }));
    }
    fs.writeFileSync(registryFile, JSON.stringify({ terrariums }));
    const timezone = 'America/Los_Angeles';
    executor = createReportExecutionGroup({ notesDir, registryFile, referenceZoneId: room.id, env: { TZ: 'Etc/UTC' }, installationTimezone: timezone,
      piBaseUrl: 'http://127.0.0.1:' + hub.address().port, spoolRoot: path.join(root, 'spool'), dateFactory: () => new Date(wall) });
    const store = createReportLatestStore({ fs, path, notesDir, nowMs: () => wall });
    const reports = createWeeklyReports({ store, executor, timezone, now: () => wall, scopes: () => [scope],
      pathsFor: () => ({ terrarium: terrariums[0] }), resolveScope: () => scope, restoreEpoch: () => 0, logger: console });
    const manual = executor.generateLatestReport({ scope, reportId: 'manual', query: { timeframe: '7' } });
    await Promise.race([blocked.promise, manual.then(() => { throw new Error('Manual worker missed the held acquisition'); })]);
    const weekly = reports.sweep();
    wall += 10 * 60000;
    resume.resolve();
    await Promise.all([weekly, manual.then(prepared => prepared.releaseLease())]);
    const generated = new Date(wall).toISOString();
    const [revision] = store.listWeekly(scope);
    expect(revision).toMatchObject({ saturday: '2026-11-07', saved_at: generated });
    const record = store.read(scope, revision.id);
    expect(record.saved_at).toBe(generated);
    expect(record.report.period.instantIso).toBe(generated);
    const details = record.report.telemetry.details;
    expect(details.descriptors.map(p => p.recorded_label)).toEqual(['West']);
    expect(record.report.sections.find(s => s.key === 'sensors').records.map(p => p.recorded_label)).toEqual(['West']);
    expect(record.report.weekly.periods[0].probes.map(p => p.label)).toEqual(['West']);
    expect(record.report.markdown).not.toContain('NextWeekOnly');
    const [rolling, selected] = record.report.telemetry.summary.windows;
    const finalFridaySample = '2026-11-07T07:55:00.000Z';
    expect(rolling.window.anchor_at).toBe(finalFridaySample);
    for (const view of [rolling, selected]) {
      const metric = view.probes[0].metrics.temp_c;
      expect(metric).toMatchObject({ sample_count: 6, sample_stats: { mean: 18, max: 18 }, latest: { timestamp: finalFridaySample, value: 18 } });
    }
    expect(selected.window).toMatchObject({ is_clamped: false, duration_hours: 169, min_sample_ms: Date.parse(preceding.timestamp), effective_start_ms: record.report.period.startMs });
    expect(selected.probes[0].metrics.temp_c.duration).toMatchObject({ known_duration_ms: 30 * 60000, coverage_pct: 0.3 });
    expect(record.report.weekly.periods[0].probes[0].temp_c).toEqual({ samples: 6, mean: 18, coverage_pct: 100 * 0.5 / 169 });
    expect(record.report.weekly.periods[1].probes.find(p => p.label === 'West').temp_c).toMatchObject({ samples: 1, mean: 17 });
    expect(record.report.weekly.periods[1].probes.find(p => p.label === 'PreviousWeekOnly').temp_c).toMatchObject({ samples: 1, mean: 19 });
    expect(record.report.weekly.periods.slice(2).map(p => [p.endDate, p.probes[0].temp_c.samples, p.probes[0].temp_c.mean]))
      .toEqual([['2026-10-06', 1, 16], ['2026-08-06', 1, 15]]);
    const rollingMarkdown = record.report.markdown.split('### Rolling 24h')[1].split('### 7-local-date window')[0];
    expect(rollingMarkdown).toContain(finalFridaySample);
    expect(rollingMarkdown).not.toContain(new Date(cutoff).toISOString());
    expect(record.report.markdown.split('### 7-local-date window')[1]).toContain('| Temp °C | 6 | 0.3% |');
    expect(record.report.markdown).not.toContain('data recording began');
    const lastFridayInstant = new Date(cutoff - 1).toISOString();
    expect(record.report.changes.configuration.events.map(e => e.timestamp)).toEqual([lastFridayInstant]);
    expect(details.event_response.scheduleChanges.map(e => e.timestamp)).toEqual([lastFridayInstant]);
    expect(record.report.markdown).toContain('**2026-11-06**: Fixture schedule edit -1');
    expect(record.report.markdown).not.toContain('Fixture schedule edit 0');
    expect(record.report.markdown).not.toContain('Fixture schedule edit 1');
    expect(details.room_reference).toMatchObject({ captured_at: generated, enclosure_mean_temp_c: 26, room_mean_temp_c: 20,
      enclosure_mean_humidity_pct: 60, room_mean_humidity_pct: 52 });
    expect(details.latest.readings).toEqual(expect.arrayContaining([
      expect.objectContaining({ recorded_label: 'East', captured_at: previous, freshness: 'stale', temp_c: 34 }),
      expect.objectContaining({ recorded_label: 'Shared', role: 'reference', captured_at: generated, temp_c: 36 }),
      expect.objectContaining({ recorded_label: 'West', captured_at: generated, freshness: 'fresh', temp_c: 26 })
    ]));
    expect(record.report.markdown).toContain('Feed timestamp: ' + generated);
    expect(record.report.markdown).toContain('34 °C, 18% RH · captured ' + previous + ' (stale)');
    expect(record.report.markdown).toContain('26 °C, 60% RH · captured ' + generated);
    expect(record.report.markdown).toContain('36 °C, 80% RH · captured ' + generated + ' · reference probe');
    const projected = buildReportProjection({ report: record.report, savedAt: record.saved_at });
    expect([...projected.evidenceMap.values()].map(item => item.value)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'latest_reading', recorded_label: 'East', captured_at: previous }),
      expect.objectContaining({ type: 'latest_reading', recorded_label: 'Shared', role: 'reference' }),
      expect.objectContaining({ type: 'latest_reading', recorded_label: 'West', captured_at: generated })
    ]));
  } finally {
    resume.resolve();
    if (executor) await executor.stop();
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);
