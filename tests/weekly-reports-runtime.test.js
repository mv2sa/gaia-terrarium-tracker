'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const express = require('express');
const request = require('supertest');
const { createReportExecutionGroup } = require('../lib/server-wiring/report-execution-group');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createWeeklyReports } = require('../lib/weekly-reports');
const { PUBLICATION_LEASE_MS } = require('../lib/weekly-report-archive');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createAuthorityFixture, PROBES, sha256 } = require('./helpers/report-v10-liveness-fixture');
const { setupSpool } = require('./helpers/report-io-fixture');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');

const now = Date.parse('2026-12-05T13:00:00Z');
const timezone = 'America/Los_Angeles';
const saturday = '2026-12-05';
const scope = { id: 'canopy', kind: 'enclosure' };
const reference = { id: 'lab-air', kind: 'reference' };
const revision = `weekly-enclosure-${saturday}-${now}`;
const pathsFor = id => ({ terrarium: { id }, demo: id === 'demo-hidden' });
const resolveScope = (_paths, id) => [scope, reference].find(item => item.id === id);
const gapStart = '2026-11-03T15:00:00.000Z';
const gapEnd = '2026-11-03T20:00:00.000Z';

function recordNovemberGaps(dbPath) {
  const db = new Database(dbPath);
  try {
    const next = db.prepare('SELECT MAX(sequence) + 1 AS value FROM sensor_events WHERE producer_id = ? AND generation_id = ?');
    const event = db.prepare(`INSERT INTO sensor_events (
      producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id,
      calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc
    ) VALUES (?, ?, ?, ?, 'gap_marker', ?, ?, ?, ?, ?, ?, 'Etc/UTC', ?)`);
    const gap = db.prepare('INSERT INTO sensor_gap_markers (producer_id, generation_id, sequence, range_end, reason) VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => {
      for (const [probe, timestamp, reason] of [[PROBES[0], gapStart, 'outbox_quota'], [PROBES[1], gapStart, 'local_storage'], [PROBES[0], gapEnd, 'outbox_quota']]) {
        const sequence = next.get(probe.producerId, probe.generationId).value;
        event.run(probe.producerId, probe.generationId, sequence, sha256(probe.producerId + timestamp + reason),
          scope.id, probe.label, probe.configId, probe.calibrationId, timestamp, timestamp, timestamp);
        gap.run(probe.producerId, probe.generationId, sequence, sequence, reason);
      }
    })();
  } finally { db.close(); }
}

function preparedWeekly({ scope: target, saturday: due, now: clock }) {
  const asOfMs = clock();
  return { manifest: { reportId: `weekly-${target.kind}-${due}-${asOfMs}`, savedAt: new Date(asOfMs).toISOString() }, spoolDir: '', releaseLease: jest.fn() };
}

function runtime(overrides = {}) {
  const deps = {
    now: () => now, timezone, store: { listWeekly: jest.fn(() => []), publishPrepared: jest.fn() },
    executor: { generateWeeklyReport: jest.fn(preparedWeekly) },
    scopes: () => [scope, { id: 'demo-hidden' }, reference], pathsFor, resolveScope,
    restoreEpoch: () => 0, logger: { error: jest.fn() }, ...overrides
  };
  return { reports: createWeeklyReports(deps), deps };
}

test('exposes sanitized queued, generating, saving and idle sweep state', async () => {
  const { reports, deps } = runtime({ scopes: () => [scope, reference] });
  let generate;
  let save;
  deps.executor.generateWeeklyReport.mockImplementationOnce(() => new Promise(resolve => { generate = resolve; }));
  deps.store.publishPrepared.mockImplementationOnce(() => new Promise(resolve => { save = resolve; }));
  const sweep = reports.sweep(saturday);
  expect(await reports.get(pathsFor(scope.id), scope.id)).toMatchObject({ running: true, running_week: saturday, stage: 'generating' });
  expect(await reports.get(pathsFor(reference.id), reference.id)).toMatchObject({ running: true, running_week: saturday, stage: 'queued' });
  generate({ manifest: { reportId: revision }, spoolDir: '/private/secret', releaseLease: jest.fn() });
  await new Promise(resolve => setImmediate(resolve));
  const state = await reports.get(pathsFor(scope.id), scope.id);
  expect(state).toMatchObject({ running: true, running_week: saturday, stage: 'saving' });
  expect(JSON.stringify(state)).not.toContain('/private/secret');
  save();
  await sweep;
  expect(await reports.get(pathsFor(scope.id), scope.id)).toMatchObject({ running: false, running_week: null, stage: null });
});

test('startup and the Saturday tick coalesce, retain completed scopes and recover only the latest missing week', async () => {
  const { reports, deps } = runtime();
  let resume;
  deps.store.listWeekly.mockImplementation(sc => sc === reference ? [{ saturday }] : []);
  deps.executor.generateWeeklyReport.mockImplementation(() => new Promise(resolve => { resume = resolve; }));
  const stop = jest.fn();
  const cron = { schedule: jest.fn(() => ({ stop })) };
  const lifecycle = createRuntimeLifecycle();
  reports.startSchedule(cron, lifecycle);
  const [, tick, opts] = cron.schedule.mock.calls.find(([expression]) => expression === '0 5 * * 6');
  expect(opts).toEqual({ timezone });
  const settled = tick();
  expect(deps.executor.generateWeeklyReport).toHaveBeenCalledTimes(1);
  expect(deps.executor.generateWeeklyReport).toHaveBeenCalledWith({ scope, saturday, now: deps.now });
  const releaseLease = jest.fn();
  resume({ manifest: { reportId: revision }, spoolDir: '', releaseLease });
  await settled;
  expect(releaseLease).toHaveBeenCalledTimes(1);
  expect(deps.store.listWeekly.mock.calls.map(([sc]) => sc)).toEqual([scope, reference]);
  deps.store.listWeekly.mockReturnValue([{ saturday }]);
  await runtime(deps).reports.sweep();
  expect(deps.executor.generateWeeklyReport).toHaveBeenCalledTimes(1);
  await lifecycle.shutdown('SIGTERM');
  expect(stop).toHaveBeenCalledTimes(1);
  expect(tick()).toBeUndefined();
  reports.startSchedule(cron, lifecycle);
  expect(cron.schedule).toHaveBeenCalledTimes(1);
});

test('the installed scheduler catches a Saturday deadline missed by a delayed timer', async () => {
  jest.useFakeTimers({ now: Date.parse('2026-12-05T04:59:59.250Z') });
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const lifecycle = createRuntimeLifecycle();
  try {
    const { reports, deps } = runtime({ timezone: 'Etc/UTC', now: Date.now, scopes: () => [scope] });
    reports.startSchedule(require('node-cron'), lifecycle);
    await reports.sweep();
    jest.setSystemTime(Date.parse('2026-12-05T05:00:05.000Z'));
    await jest.advanceTimersByTimeAsync(1000);
    const saturdays = deps.executor.generateWeeklyReport.mock.calls.map(([job]) => job.saturday);
    expect(saturdays).toEqual(['2026-11-28', '2026-12-05']);
    expect(warnSpy).not.toHaveBeenCalled();
  } finally {
    await lifecycle.shutdown('SIGTERM');
    warnSpy.mockRestore();
    jest.useRealTimers();
  }
});

test('an unreadable registry leaves the next scheduled tick able to retry', async () => {
  const scopes = jest.fn().mockImplementationOnce(() => { throw new Error('private registry details'); }).mockReturnValue([scope]);
  const { reports, deps } = runtime({ scopes });
  const cron = { schedule: jest.fn(() => ({ stop: jest.fn() })) };
  const lifecycle = createRuntimeLifecycle();
  reports.startSchedule(cron, lifecycle);
  await new Promise(resolve => setImmediate(resolve));
  expect(deps.logger.error.mock.calls).toEqual([['Weekly report sweep unavailable.']]);
  const [, tick] = cron.schedule.mock.calls[0];
  await tick();
  expect(deps.executor.generateWeeklyReport).toHaveBeenCalledTimes(1);
  await lifecycle.shutdown('SIGTERM');
});

test('startup retries the interrupted Saturday after an exited publisher’s lease expires across a new due week', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-restart-'));
  const lifecycle = createRuntimeLifecycle();
  try {
    const prior = '2026-11-28';
    let wall = now - 60000;
    const { notesDir, spoolDir, manifest, artifactContent } = setupSpool(root, {
      scopeId: scope.id, reportId: `weekly-enclosure-${prior}-${wall}`, savedAt: new Date(wall).toISOString()
    });
    const archive = path.join(notesDir, scope.id, '.keeper-reports');
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    const manualFiles = ['latest.json', '.latest.123.456.unrelated.tmp'].map(name => path.join(archive, name));
    for (const file of manualFiles) fs.writeFileSync(file, 'manual report', { mode: 0o600 });
    const publisher = spawnSync(process.execPath, ['-e', `
      const fs = require('fs');
      const [notesDir, spoolDir, scope, manifest] = JSON.parse(process.argv[2]);
      const store = require(process.argv[1]).createReportLatestStore({ fs, path: require('path'), notesDir });
      store.publishPrepared(scope, manifest, spoolDir, { reportId: manifest.reportId, weekly: true,
        beforeCommit: () => process.exit(42) }).catch(() => process.exit(1));
    `, require.resolve('../lib/report-latest-store'), JSON.stringify([notesDir, spoolDir, scope, manifest])]);
    expect(publisher.status).toBe(42);
    const stage = path.join(archive, '.weekly-publication.tmp');
    expect(fs.readFileSync(stage)).toEqual(artifactContent);
    const owner = path.join(archive, '.weekly-publication-lock', 'owner.json');
    const { createdAt } = JSON.parse(fs.readFileSync(owner, 'utf8'));
    jest.useFakeTimers({ now: Date.parse(createdAt), doNotFake: ['nextTick', 'setImmediate'] });

    const releaseLease = jest.fn();
    const generateWeeklyReport = jest.fn(async job => {
      if (job.saturday === saturday) throw Object.assign(new Error(), { code: 'ENOSPC' });
      return { manifest: { ...manifest, ...preparedWeekly(job).manifest }, spoolDir, releaseLease };
    });
    const store = createReportLatestStore({ fs, path, notesDir, nowMs: () => wall });
    const { reports } = runtime({ store, now: () => wall, scopes: () => [scope], executor: { generateWeeklyReport } });
    const cron = { schedule: jest.fn(() => ({ stop: jest.fn() })) };
    reports.startSchedule(cron, lifecycle);
    const [, tick] = cron.schedule.mock.calls[0];
    await tick();
    expect(await reports.get(pathsFor(scope.id), scope.id)).toMatchObject({ revisions: [], failed_week: prior });
    expect(fs.existsSync(owner)).toBe(true);
    expect(fs.existsSync(stage)).toBe(false);
    wall = now;
    await tick();
    await jest.advanceTimersByTimeAsync(PUBLICATION_LEASE_MS + 1000);
    await lifecycle.shutdown('SIGTERM');

    expect(generateWeeklyReport.mock.calls.map(([job]) => job.saturday)).toEqual([prior, saturday, prior]);
    expect(await reports.get(pathsFor(scope.id), scope.id)).toMatchObject({ revisions: [{ saturday: prior }], failed_week: saturday });
    expect(releaseLease).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(owner)).toBe(false);
    wall += 85 * 86400000;
    expect(store.listWeekly(scope, { prune: true })).toEqual([]);
    expect(fs.readdirSync(archive).sort()).toEqual(manualFiles.map(file => path.basename(file)).sort());
    for (const file of manualFiles) expect(fs.readFileSync(file, 'utf8')).toBe('manual report');
  } finally {
    await lifecycle.shutdown('SIGTERM');
    jest.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shutdown cancels a pending publication retry', async () => {
  jest.useFakeTimers();
  const lifecycle = createRuntimeLifecycle();
  try {
    const { reports, deps } = runtime({ scopes: () => [scope] });
    deps.store.publishPrepared.mockRejectedValue(Object.assign(new Error(), { code: 'REPORT_WEEKLY_PUBLICATION_BUSY' }));
    const cron = { schedule: jest.fn(() => ({ stop: jest.fn() })) };
    reports.startSchedule(cron, lifecycle);
    await cron.schedule.mock.calls[0][1]();
    await lifecycle.shutdown('SIGTERM');
    await jest.advanceTimersByTimeAsync(PUBLICATION_LEASE_MS + 1000);
    expect(deps.executor.generateWeeklyReport).toHaveBeenCalledTimes(1);
  } finally {
    await lifecycle.shutdown('SIGTERM');
    jest.useRealTimers();
  }
});

test('restore and scope changes fence publication and reading, release leases and isolate failures', async () => {
  let epoch = 1;
  const { reports, deps } = runtime({ restoreEpoch: () => epoch });
  const lease = jest.fn();
  deps.executor.generateWeeklyReport.mockImplementation(job => ({ ...preparedWeekly(job), releaseLease: lease }));
  deps.store.publishPrepared.mockImplementationOnce((_scope, _manifest, _dir, options) => { epoch++; options.beforeCommit(); });
  await reports.sweep();
  expect(lease).toHaveBeenCalledTimes(1);
  expect((await reports.get(pathsFor(scope.id), scope.id)).failed_week).toBe(saturday);
  deps.store.listWeekly.mockReturnValue([{ id: revision }]);
  const close = jest.fn();
  deps.executor.decodeLatestReport = jest.fn(async () => { epoch++; return { wireHandle: { close } }; });
  await expect(reports.get(pathsFor(scope.id), scope.id, revision)).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
  expect(close).toHaveBeenCalled();
  await expect(reports.get(pathsFor(scope.id), scope.id, '../../latest')).rejects.toMatchObject({ code: 'REPORT_WEEKLY_INVALID' });
  await expect(reports.get(pathsFor(scope.id), scope.id, revision.replace('enclosure', 'reference'))).rejects.toMatchObject({ code: 'REPORT_WEEKLY_ABSENT' });
});

test('a due Saturday is processed even if the prior startup sweep is still running at 05:00', async () => {
  let wall = now - 1;
  const { reports, deps } = runtime({ now: () => wall, scopes: () => [scope] });
  let resume;
  deps.executor.generateWeeklyReport.mockImplementationOnce(job => {
    const prepared = preparedWeekly(job);
    return new Promise(resolve => { resume = () => resolve(prepared); });
  });
  const earlier = reports.sweep();
  wall = now;
  const due = reports.sweep();
  resume();
  await Promise.all([earlier, due]);
  expect(deps.store.publishPrepared.mock.calls.map(([, manifest]) => manifest.reportId)).toEqual([
    `weekly-enclosure-2026-11-28-${now - 1}`, revision
  ]);
});

test('a changed registration or a mismatched wire is refused and another publisher completing the week is success', async () => {
  let current = scope;
  const { reports, deps } = runtime({ scopes: () => [scope], resolveScope: () => current });
  deps.store.publishPrepared.mockImplementationOnce((_scope, _manifest, _dir, options) => {
    current = { ...scope, kind: 'reference' };
    options.beforeCommit();
  });
  await reports.sweep();
  current = scope;
  expect((await reports.get(pathsFor(scope.id), scope.id)).failed_week).toBe(saturday);
  deps.store.listWeekly.mockReturnValueOnce([{ saturday, id: revision }]);
  expect((await reports.get(pathsFor(scope.id), scope.id)).failed_week).toBeNull();
  deps.store.publishPrepared.mockImplementationOnce((_scope, _manifest, _dir, options) => {
    deps.store.listWeekly.mockReturnValue([{ saturday, id: revision }]);
    options.beforeCommit();
  });
  await reports.sweep();
  expect((await reports.get(pathsFor(scope.id), scope.id)).failed_week).toBeNull();
  const close = jest.fn();
  deps.executor.decodeLatestReport = jest.fn().mockResolvedValue({ manifest: { reportId: revision, savedAt: 'wrong' }, wireHandle: { close } });
  await expect(reports.get(pathsFor(scope.id), scope.id, revision)).rejects.toHaveProperty('code', 'REPORT_WEEKLY_ABSENT');
  expect(close).toHaveBeenCalledTimes(1);
});

test.each([
  { enabled: true, latestStatus: 'unavailable', sensorSection: 'partial' },
  { enabled: false, latestStatus: 'not_applicable', sensorSection: 'included' }
])('the Saturday sweep publishes four windows after an overlapping manual job (sensors enabled: $enabled)', async ({ enabled, latestStatus, sensorSection }) => {
  const diskScratch = path.resolve(__dirname, '../.local-ci-tmp');
  fs.mkdirSync(diskScratch, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(diskScratch, 'weekly-worker-'));
  const notesDir = path.join(root, 'notes');
  const registryFile = path.join(root, 'terrariums.json');
  const terrariums = [scope, reference].map(s => ({ id: s.id, name: s.id, role: s.kind, has_sensors: enabled }));
  fs.writeFileSync(registryFile, JSON.stringify({ terrariums }));
  for (const item of terrariums) {
    const dir = path.join(notesDir, item.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), JSON.stringify({ enclosure: { name: item.name }, residents: [] }));
  }
  const authority = createAuthorityFixture(105, { terrariumId: scope.id, referenceId: reference.id, includeReference: true, asOfMs: now, cadenceMs: 4 * 3600000 });
  const store = createReportLatestStore({ fs, path, notesDir, nowMs: () => now });
  const executor = createReportExecutionGroup({ fs, path, notesDir, registryFile, spoolRoot: path.join(root, 'spool'),
    sensorHistorySource: 'server', dbPath: authority.dbPath, referenceZoneId: reference.id, installationTimezone: timezone });
  const { reports } = runtime({ store, executor });
  const manual = path.join(notesDir, scope.id, '.keeper-reports', 'latest.json');
  try {
    recordNovemberGaps(authority.dbPath);
    fs.mkdirSync(path.dirname(manual), { mode: 0o700 });
    fs.writeFileSync(manual, 'preserved manual slot', { mode: 0o600 });
    const manualRun = executor.generateLatestReport({ scope: enabled ? scope : reference, reportId: 'manual-overlap', query: { timeframe: '7' } });
    await Promise.all([reports.sweep(), manualRun.then(prepared => prepared.releaseLease())]);
    const app = express();
    app.use((req, _res, next) => { req.tPaths = pathsFor(req.query.terrarium); next(); });
    app.use(createDiagnosticRouter({ service: { weeklyReports: reports } }));
    const read = id => request(app).get('/api/reports').query({ archive: 'weekly', terrarium: id });
    await request(app).get('/api/reports?archive=weekly').expect(400);
    await request(app).get('/api/reports').query({ archive: 'unknown', terrarium: scope.id }).expect(400)
      .expect(({ body }) => expect(body.code).toBe('REPORT_ARCHIVE_INVALID'));
    for (const target of [scope, reference]) {
      const { body: index } = await read(target.id).expect(200).expect('Cache-Control', 'private, no-store');
      expect(index).toMatchObject({ scope: target, failed_week: null, revisions: [{ saturday }] });
      const { body: saved } = await read(target.id).query({ revision: index.revisions[0].id }).expect(200);
      expect(saved.report.scope).toMatchObject(target);
      expect(saved.report.weekly.periods.map(row => row.endDate)).toEqual(['2026-12-04', '2026-11-27', '2026-11-04', '2026-09-04']);
      expect(saved.report.weekly.periods[2].coverage_gap_provenance).toEqual(target === reference ? [] : [
        { reason: 'local_storage', count: 1, first_at: gapStart, last_at: gapStart },
        { reason: 'outbox_quota', count: 2, first_at: gapStart, last_at: gapEnd }
      ]);
      for (const row of saved.report.weekly.periods) {
        expect({ scope: target.id, key: row.key, status: row.status, counts: row.probes.map(p => p.temp_c.samples),
          source: saved.report.telemetry.details.history }).toMatchObject({ status: 'ok', counts: expect.arrayContaining([expect.any(Number)]) });
        for (const probe of row.probes) {
          expect(probe.temp_c.samples).toBe(42);
          expect(probe.humidity_pct.samples).toBe(42);
        }
      }
      expect(saved.report.telemetry.summary.latest_status).toBe(latestStatus);
      expect(saved.report.sections.find(s => s.key === 'sensors').state).toBe(sensorSection);
      expect(saved.report.changes.climate.reason).not.toBe('not_configured');
      expect(saved.report.period).toMatchObject({ timezone, finalDatePartial: false, timeframe: 7 });
      expect(saved.report.markdown).toContain('Three months ago');
      expect(saved.report.sections.find(s => s.key === 'notes').state).toBe('not_included');
    }
    await read(reference.id).query({ revision }).expect(404);
    await read(scope.id).query({ revision: 'latest.json' }).expect(400);
    await reports.sweep();
    expect(store.listWeekly(scope)).toHaveLength(1);
    expect(fs.readFileSync(manual, 'utf8')).toBe('preserved manual slot');
  } finally {
    await executor.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(authority.tempDir, { recursive: true, force: true });
  }
}, 30000);

test('disk-full and concurrent publication preserve older weeks, and expiry removes only eligible private revisions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-archive-'));
  let clock = now;
  const { notesDir, spoolDir, manifest } = setupSpool(root, { scopeId: scope.id, reportId: revision, savedAt: new Date(now).toISOString() });
  const store = createReportLatestStore({ fs, path, notesDir, nowMs: () => clock });
  const publish = (m, beforeCommit) => store.publishPrepared(scope, m, spoolDir, { weekly: true, reportId: m.reportId, beforeCommit });
  try {
    const results = await Promise.allSettled([publish(manifest), publish(manifest)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    await expect(publish(manifest)).rejects.toMatchObject({ code: 'REPORT_WEEKLY_EXISTS' });
    const next = { ...manifest, reportId: `weekly-enclosure-2026-12-12-${now + 7 * 86400000}`, savedAt: new Date(now + 7 * 86400000).toISOString() };
    await expect(publish(next, () => { throw Object.assign(new Error(), { code: 'ENOSPC' }); })).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(store.listWeekly(scope).map(r => r.id)).toEqual([revision]);
    await publish(next, () => {
      // A separate scoped descriptor cannot reap this publisher's in-flight stage.
      const stage = path.join(notesDir, scope.id, '.keeper-reports', '.weekly-publication.tmp');
      const staged = fs.readFileSync(stage);
      expect(store.listWeekly(scope, { prune: true })).toHaveLength(1);
      expect(fs.readFileSync(stage)).toEqual(staged);
    });
    const later = { ...manifest, reportId: `weekly-enclosure-${saturday}-${now + 1}`, savedAt: new Date(now + 1).toISOString() };
    await publish(later);
    expect(store.listWeekly(scope).map(r => r.id)).toEqual([next.reportId, later.reportId, revision]);
    expect(store.listWeekly({ ...scope, kind: 'reference' })).toEqual([]);
    await expect(store.publishPrepared({ ...scope, kind: 'reference' }, manifest, spoolDir, { weekly: true, reportId: revision })).rejects.toHaveProperty('code', 'REPORT_SAVE_FAILED');
    clock += 84 * 86400000;
    expect(store.listWeekly(scope).map(r => r.id)).toEqual([next.reportId, later.reportId]);
    expect(store.listWeekly(scope, { prune: true }).map(r => r.id)).toEqual([next.reportId, later.reportId]);
    expect(fs.existsSync(path.join(notesDir, scope.id, '.keeper-reports', revision + '.json'))).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
