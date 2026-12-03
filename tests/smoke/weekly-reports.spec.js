const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { expect, test, spawnWorkerServer, stopWorkerServer } = require('./smoke-server-fixture');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');
const { enclosure, reference, fixture, snapshot, report } = require('./helpers/reports-fixture');

const saturday = '2026-07-11';
const savedAt = '2026-07-11T05:00:00.000Z';
const id = 'weekly-reference-' + saturday + '-' + Date.parse(savedAt);
const gapAt = '2026-06-06T13:14:00.000Z';
const periods = [
  ['current', '2026-07-04', '2026-07-10'],
  ['previous_week', '2026-06-27', '2026-07-03'],
  ['previous_month', '2026-06-04', '2026-06-10'],
  ['previous_3_months', '2026-04-04', '2026-04-10']
].map(([key, startDate, endDate], i) => ({
  key, startDate, endDate, status: i === 3 ? 'unavailable' : 'ok',
  coverage_gap_provenance: key === 'previous_month' ? [{ reason: 'outbox_quota', count: 1, first_at: gapAt, last_at: gapAt }] : [],
  probes: i === 3 ? [] : [{ series_id: 'room-air', label: 'Room probe',
    temp_c: { mean: 23 - i, samples: 24, coverage_pct: 80 }, humidity_pct: { mean: null, samples: 0, coverage_pct: null } }]
}));

test('application startup publishes and serves a saved week for each registered scope', async ({ request }) => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-weekly-startup-'));
  const notesDir = path.join(workspaceDir, 'notes'), timelapseDir = path.join(workspaceDir, 'timelapse');
  const legacyReference = { id: 'ambient', name: 'Legacy room', has_sensors: true, sensor_id: 'pi-room' };
  const mappedEnclosure = { ...enclosure, has_sensors: true, sensor_id: 'pi-east' };
  const prefixedEnclosure = { ...enclosure, id: 'demo-fern', name: 'Registered fern enclosure' };
  const scopes = [mappedEnclosure, { ...reference, has_sensors: false }, legacyReference, prefixedEnclosure];
  const feeds = new Map([['pi-east', 22], ['pi-room', 17]]);
  const requests = [];
  const hub = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const sensorId = url.searchParams.get('terrarium');
    requests.push({ path: url.pathname, sensorId });
    res.setHeader('Content-Type', 'application/json');
    const sample = { timestamp: new Date().toISOString(), probes: { Upper: { temp_c: feeds.get(sensorId) ?? 11, humidity_pct: 55 } } };
    res.end(JSON.stringify(url.pathname === '/api/sensors/latest' ? sample : []));
  });
  let server;
  try {
    await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
    fs.mkdirSync(timelapseDir);
    const stateDir = path.join(workspaceDir, 'evergreen-installation-state');
    fs.mkdirSync(stateDir, { mode: 0o700 });
    fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), JSON.stringify({
      schema_version: 1, app_data_format_version: 2, initialized_from: 'fresh_source_install', initialized_at: '2020-01-01T00:00:00.000Z'
    }), { mode: 0o600 });
    const baseline = migrateLegacyOccupancy({ baseline: { residents: [], enclosure: {} }, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
    for (const scope of scopes) {
      fs.mkdirSync(path.join(notesDir, scope.id), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(notesDir, scope.id, 'enclosure_baseline.json'), JSON.stringify(baseline));
    }
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({ default_terrarium: enclosure.id, terrariums: scopes }));
    server = await spawnWorkerServer({ workspaceDir, notesDir, timelapseDir, env: { PI_API_URL: 'http://127.0.0.1:' + hub.address().port } });
    for (const scope of scopes) {
      const historyUrl = server.baseURL + '/api/reports?archive=weekly&workspace=registered&terrarium=' + scope.id;
      let index;
      await expect.poll(async () => {
        const response = await request.get(historyUrl);
        index = await response.json();
        return { status: response.status(), saved: index.revisions?.length, failed: index.failed_week };
      }).toEqual({ status: 200, saved: 1, failed: null });
      const detail = await request.get(historyUrl + '&revision=' + index.revisions[0].id);
      expect(detail.status()).toBe(200);
      const { report: saved } = await detail.json();
      expect(saved.scope).toMatchObject({ id: scope.id, kind: scope === legacyReference || scope.role === 'reference' ? 'reference' : 'enclosure' });
      expect(saved.weekly.periods.map(p => p.status)).toEqual(Array(4).fill(scope.has_sensors ? 'no_rows' : 'not_applicable'));
      const readings = saved.telemetry.details.latest.readings.map(row => row.temp_c);
      expect(readings).toEqual(scope.has_sensors ? [feeds.get(scope.sensor_id)] : []);
      expect(saved.period.finalDatePartial).toBe(false);
      expect(saved.markdown).toContain('**Report instant:** ' + saved.period.instantIso);
      expect(saved.markdown).toContain('**Historical cutoff (exclusive):** ' + new Date(saved.period.endMs).toISOString());
      expect(fs.existsSync(path.join(notesDir, scope.id, '.keeper-reports/latest.json'))).toBe(false);
    }
    for (const scope of [enclosure, reference]) {
      expect((await (await request.get(server.baseURL + '/api/reports/latest?terrarium=' + scope.id)).json()).status).toBe('absent');
    }
    const onDemand = await request.get(server.baseURL + '/api/reports?terrarium=ambient&timeframe=7');
    expect(onDemand.status()).toBe(200);
    const room = await onDemand.json();
    expect(room.scope).toMatchObject({ id: legacyReference.id, kind: 'reference' });
    expect(room.telemetry.details.latest.readings.map(row => row.temp_c)).toEqual([17]);
    for (const endpoint of ['/api/sensors/latest', '/api/sensors/history']) {
      expect(new Set(requests.filter(item => item.path === endpoint).map(item => item.sensorId))).toEqual(new Set(feeds.keys()));
    }
  } finally {
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    if (server) await stopWorkerServer(server.child, workspaceDir, server.serverPid);
    else fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
});

for (const width of [1280, 320]) {
  test(`Weekly reference history and full download at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { requests, errors } = await fixture(page, { saved: true });
    const data = report(reference);
    data.period = { ...data.period, startDate: periods[0].startDate, endDate: periods[0].endDate, instantIso: savedAt, finalDatePartial: false };
    data.weekly = { saturday, periods };
    data.markdown = `# Weekly room report\n\n### One month ago\n\n- Instrumentation gap · outbox_quota · 1 marker · ${gapAt}\n`;
    const weeklyReads = [];
    await page.route('**/api/reports?archive=weekly&**', route => {
      expect(route.request().method()).toBe('GET');
      const query = new URL(route.request().url()).searchParams;
      const scopeId = query.get('terrarium');
      weeklyReads.push(scopeId);
      const body = query.has('revision')
        ? { ...snapshot(data, id), saved_at: savedAt }
        : { scope: { id: scopeId, kind: scopeId === reference.id ? 'reference' : 'enclosure' },
          revisions: scopeId === reference.id ? [{ id, saturday, saved_at: savedAt, startDate: periods[0].startDate, endDate: periods[0].endDate }] : [] };
      return route.fulfill({ json: body });
    });
    await page.goto('/?tab=tab-reports&terrarium=' + enclosure.id);
    await expect(page.locator('#reports-result')).toBeVisible();
    if (width === 320) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    expect(weeklyReads).toEqual([]);
    const panel = page.locator('#reports-weekly-history');
    await panel.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(panel.getByRole('status').first()).toContainText('No weekly reports');
    await panel.getByLabel('Weekly report scope').selectOption(reference.id);
    await expect(panel.getByRole('status').first()).toHaveText('Weekly report ready.');
    await expect(panel.getByLabel('Report week')).toHaveValue(id);
    const gaps = panel.getByRole('region', { name: 'Recorded instrumentation gaps' });
    await expect(gaps.getByRole('listitem')).toContainText(`One month ago · outbox_quota · 1 marker · ${gapAt}`);
    const month = panel.locator('section.reports-probe-card').filter({ has: page.getByRole('heading', { name: 'One month ago' }) });
    await expect(month).toContainText('2026-06-04 – 2026-06-10');
    await expect(month).toContainText('21 °C');
    await expect(month).toContainText('24 samples · 80% coverage');
    const quarter = panel.locator('section.reports-probe-card').filter({ has: page.getByRole('heading', { name: 'Three months ago' }) });
    await expect(quarter).toContainText('2026-04-04 – 2026-04-10');
    await expect(quarter).toContainText('Sensor history unavailable');
    await expect(page.locator('#reports-enclosure-name')).toHaveText(enclosure.name);
    await expect(page.locator('#reports-metadata')).toContainText(enclosure.name);
    expect(new URL(page.url()).searchParams.get('terrarium')).toBe(enclosure.id);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const download = page.waitForEvent('download');
    await panel.getByRole('button', { name: 'Download weekly report (.md)' }).click();
    expect(fs.readFileSync(await (await download).path(), 'utf8')).toBe(data.markdown);
    expect(weeklyReads).toEqual([enclosure.id, reference.id, reference.id]);
    expect(requests).toHaveLength(0);
    expect(errors).toEqual([]);
  });
}
