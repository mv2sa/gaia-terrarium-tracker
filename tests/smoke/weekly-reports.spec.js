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
    await panel.locator('#reports-weekly-scope-reference').click();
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
    await expect(page.locator('#terrarium-switcher')).toHaveValue(enclosure.id);
    await expect(page.locator('#reports-metadata')).toContainText(enclosure.name);
    expect(new URL(page.url()).searchParams.get('terrarium')).toBe(enclosure.id);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const download = page.waitForEvent('download');
    await panel.getByRole('button', { name: 'Download weekly report (.md)' }).click();
    expect((await download).suggestedFilename()).toBe('example-room-weekly-report-2026-07-04-to-2026-07-10.md');
    expect(fs.readFileSync(await (await download).path(), 'utf8')).toBe(data.markdown);
    expect(weeklyReads).toEqual([enclosure.id, reference.id, reference.id]);
    expect(requests).toHaveLength(0);
    expect(errors).toEqual([]);
  });
}

test('a completed reference run keeps the selected week; missing, failed and removed weeks are distinct', async ({ page }) => {
  await fixture(page, { saved: true });
  await page.clock.install();
  const makeRevision = (saturday, startDate, endDate) => {
    const saved_at = `${saturday}T05:00:00Z`;
    return { saturday, startDate, endDate, saved_at, id: `weekly-reference-${saturday}-${Date.parse(saved_at)}` };
  };
  const oldest = makeRevision('2026-07-11', '2026-07-04', '2026-07-10');
  const recent = makeRevision('2026-07-18', '2026-07-11', '2026-07-17');
  const fresh = makeRevision('2026-08-01', '2026-07-25', '2026-07-31');
  let revisions = [recent, oldest], running = true;
  await page.route('**/api/reports?archive=weekly&**', route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get('terrarium') !== reference.id) return route.fulfill({ json: { scope: { id: enclosure.id, kind: 'enclosure' }, revisions: [] } });
    const scope = { id: reference.id, kind: 'reference' };
    if (!query.has('revision')) return route.fulfill({ json: {
      scope, revisions, timezone: 'Pacific/Kiritimati', running, running_week: running ? fresh.saturday : null,
      missing_weeks: ['2026-07-25'], failed_week: running ? null : '2026-08-08'
    } });
    const rev = revisions.find(item => item.id === query.get('revision'));
    const data = report(reference);
    data.period = { ...data.period, timezone: 'Pacific/Kiritimati', startDate: rev.startDate, endDate: rev.endDate, finalDatePartial: false };
    data.weekly = { saturday: rev.saturday, periods: [{ ...periods[0], ...rev }, ...periods.slice(1)] };
    data.markdown = `# ${rev.startDate}`;
    return route.fulfill({ json: { ...snapshot(data, rev.id), saved_at: rev.saved_at } });
  });
  await page.goto('/?tab=tab-reports&terrarium=' + enclosure.id);
  await page.locator('#reports-weekly-history > summary').click();
  await page.locator('#reports-weekly-scope-reference').click();
  const weeks = page.locator('#reports-weekly-revision');
  await weeks.selectOption(oldest.id);
  await expect(page.locator('#reports-weekly-result')).toContainText(oldest.startDate);
  await expect(page.locator('#reports-weekly-running-text')).toContainText('2026-07-25 – 2026-07-31 (scheduled 2026-08-01, Pacific/Kiritimati)');
  await expect(page.locator('#reports-weekly-gaps-title').locator('..')).toContainText('2026-06-07 03:14:00 Pacific/Kiritimati');
  running = false;
  revisions = [fresh, recent, oldest];
  await page.clock.fastForward(3100);
  await expect(weeks.locator('option')).toHaveCount(3);
  await expect(weeks).toHaveValue(oldest.id);
  await expect(page.locator('#reports-weekly-status')).toContainText('New week available: 2026-07-25 – 2026-07-31');
  await expect(page.locator('#reports-weekly-failure')).toContainText('2026-08-01 – 2026-08-07');
  await expect(page.locator('#reports-weekly-missing')).toContainText('2026-07-18 – 2026-07-24');
  await expect(page.locator('#reports-weekly-history')).not.toContainText('will retry');
  await page.locator('#reports-weekly-refresh').click();
  await expect(page.locator('#reports-weekly-status')).toHaveText('Weekly report ready.');
  await expect(weeks).toHaveValue(oldest.id);
  const download = page.waitForEvent('download');
  await page.locator('#reports-weekly-download').click();
  expect(fs.readFileSync(await (await download).path(), 'utf8')).toBe(`# ${oldest.startDate}`);
  revisions.pop();
  await page.locator('#reports-weekly-refresh').click();
  await expect(page.locator('#reports-weekly-status')).toContainText('no longer available');
  await expect(page.locator('#reports-weekly-download')).toBeHidden();
  await expect(weeks).toHaveValue('');
  await weeks.selectOption(fresh.id);
  await expect(page.locator('#reports-weekly-download')).toBeVisible();
  await weeks.selectOption('');
  await expect(page.locator('#reports-weekly-status')).toHaveText('Choose another week to view its report.');
  await expect(page.locator('#reports-weekly-download')).toBeHidden();
  await weeks.selectOption(fresh.id);
  await expect(page.locator('#reports-weekly-download')).toBeVisible();
  const checks = [];
  await page.route('**/api/keeper-ai/troubleshooter/inspect', route => {
    const requested = route.request().postDataJSON();
    checks.push(requested.terrarium_id);
    return route.fulfill({ json: { requested, subsystems: [], symptoms: [], facts: [], matched_runbooks: [{
      runbook_id: 'reports-weekly', subsystem: 'reports', title: 'Weekly report not published',
      steps: [{ step_id: 'check', actor: 'keeper', title: 'Check weekly history', in_app_target: 'reports' },
        { step_id: 'sensors', actor: 'keeper', title: 'Check probes', in_app_target: 'settings_sensors' }]
    }] } });
  });
  await page.locator('#btn-reports-weekly-troubleshoot').click();
  await expect(page.locator('#troubleshooter-scope')).toContainText(`Reference zone: ${reference.name}`);
  await page.locator('#btn-troubleshooter-inspect').click();
  await expect.poll(() => checks).toEqual([reference.id, reference.id]);
  await expect(page.locator('#reports-active-scope')).toContainText(enclosure.name);
  await page.locator('[data-troubleshooter-nav="settings_sensors"]').click();
  await expect(page.locator('.toast').filter({ hasText: 'Sensor Assignment' })).toContainText('reference zone');
  await expect(page.locator('#reports-active-scope')).toBeVisible();
  const link = page.locator('[data-troubleshooter-nav="reports"]');
  await expect(link).toHaveAttribute('data-terrarium', reference.id);
  await page.locator('#reports-weekly-history > summary').click();
  await link.click();
  await expect(page.locator('#reports-weekly-history')).toHaveJSProperty('open', true);
  await expect(page.locator('#reports-weekly-scope-reference')).toHaveAttribute('aria-pressed', 'true');
  await expect(weeks).toHaveValue(fresh.id);
  await expect(page.locator('#reports-weekly-result')).toContainText(reference.name);
  await expect(page.locator('#terrarium-logo-name')).toHaveText(enclosure.name);
  await expect(page.locator('#reports-active-scope')).toContainText(enclosure.name);
  expect(new URL(page.url()).searchParams.get('terrarium')).toBe(enclosure.id);
});

for (const width of [1280, 320]) {
  test(`KA-03 weekly AI opt-in, notes confirmation, saved synthesis, saved reviews, and quiet badges at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });

    const data = report(enclosure);
    data.period = { ...data.period, startDate: periods[0].startDate, endDate: periods[0].endDate, instantIso: savedAt, finalDatePartial: false };
    data.weekly = { saturday, periods };
    data.markdown = '# Weekly enclosure report\n';
    const encRevId = 'weekly-enclosure-' + saturday + '-' + Date.parse(savedAt);

    let experimentOn = true;
    let weeklyEnabled = false;
    let weeklyNotes = false;
    let weeklyRetried = false;
    let retryReportAvailable = true;
    let ambiguousSave = false;
    const unresolved = [];
    const savedReviewsList = [];
    const policyUpdates = [];
    const retryBodies = [];
    const synthesisRecord = {
      contract_version: 'keeper-weekly-enrichment-v1',
      scope: { id: enclosure.id, kind: 'enclosure', name: enclosure.name },
      revision_id: encRevId,
      saturday,
      report_saved_at: savedAt,
      generated_at: '2026-07-11T05:05:00.000Z',
      expires_at: '2026-10-03T05:00:00.000Z',
      snapshot_id: 'snap-weekly-1',
      question: 'Synthesize longitudinal patterns across the four weekly windows.',
      notes_included: false,
      manifest: { provider: 'google', scope_name: enclosure.name, period: data.period, model: { id: 'gemini-4-argon', name: 'Gemini 4 Argon' }, sections: ['Weekly Comparisons'], evidence_count: 1, record_count: 4, notes_included: false, snapshot_id: 'snap-weekly-1' },
      response: {
        answer: 'Canopy temperatures stayed higher than one month ago while three-month history remained unavailable.',
        evidence_backed_findings: [{
          title: 'Sustained warm shift vs one-month window',
          detail: 'The recorded current mean exceeded the one-month comparison; physical probe continuity across windows is unverified.',
          evidence_ids: ['ev_weekly_current_1_temp_c'],
          review_order: 'Review first',
          confidence: 'Medium'
        }],
        missing_limited_evidence: ['Three-month window history was unavailable.'],
        manual_questions_checks: ['Inspect probe placement and hourly trend curves.'],
        approved_source_views: ['ev_weekly_current_1_temp_c']
      },
      provenance: { provider: 'Google', model: 'gemini-4-argon', model_version: 'gemini-4-argon', execution: 'provider', generated_at: '2026-07-11T05:05:00.000Z', prompt_version: 'keeper-ai-turn-v6', schema_version: 'keeper-ai-response-v2', snapshot_id: 'snap-weekly-1' },
      usage: { prompt_tokens: 310, output_tokens: 95, thinking_tokens: 15, total_tokens: 420 }
    };

    const savedReviewDetail = {
      contract_version: 'keeper-saved-review-v1',
      save_id: 'ai-review-1783746300000-11111111-1111-4111-8111-111111111111',
      scope: { id: enclosure.id, kind: 'enclosure', name: enclosure.name },
      question: 'Find meaningful patterns in this report.',
      generated_at: '2026-07-11T05:05:00.000Z',
      saved_at: '2026-07-11T05:06:00.000Z',
      expires_at: '2026-10-03T05:05:00.000Z',
      notes_included: false,
      source: { kind: 'latest', saved_at: savedAt, snapshot_id: 'snap-1', review_id: 'rev-1', turn_index: 0 },
      manifest: synthesisRecord.manifest,
      provenance: synthesisRecord.provenance,
      usage: synthesisRecord.usage,
      response: synthesisRecord.response
    };

    await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort());
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('**/api/**', async route => {
      const req = route.request();
      const url = new URL(req.url());
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.pathname === '/api/experimental-features') return json({ features: { keeper_ai: experimentOn, blue_whale: false } });
      if (url.pathname === '/api/auth/status') return json({ enabled: true, authenticated: true, user: { id: 'owner-1', role: 'owner', username: 'owner-1', display_name: 'Owner' } });
      if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure.id });
      if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosure.id, terrariums: [enclosure, reference] });
      if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
      if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
      if (url.pathname === '/api/overview') {
        return json({ timezone: 'Etc/UTC', next_cursor: null, items: [{ terrarium: enclosure, sensors: { status: 'ok', source: 'live', checked_at: savedAt, probes: [] }, camera: { status: 'unavailable', freshness: 'unavailable', media: null }, targets: { status: 'ok', source: 'manual', values: {} } }] });
      }
      if (url.pathname === '/api/reports/latest') return json({ ...snapshot(data, 'latest-1'), saved_at: savedAt });
      if (url.pathname === '/api/reports' && url.searchParams.get('archive') === 'weekly') {
        const sc = url.searchParams.get('terrarium');
        if (url.searchParams.has('revision')) return json({ ...snapshot(data, encRevId), saved_at: savedAt });
        return json({ scope: { id: sc, kind: sc === reference.id ? 'reference' : 'enclosure' }, revisions: sc === enclosure.id ? [{ id: encRevId, saturday, saved_at: savedAt, startDate: periods[0].startDate, endDate: periods[0].endDate }] : [], failed_week: null });
      }
      if (url.pathname === '/api/keeper-ai/status') {
        return json({ configured: true, enabled: true, validated: true, provider: 'google', model: 'gemini-4-argon', model_name: 'Gemini 4 Argon', daily_limit: 20, usage: { day: '2026-07-11', calls: 1, prompt_tokens: 100, output_tokens: 50, thinking_tokens: 10 }, limits: { input_tokens: 32000, output_tokens: 2000, followups: null, idle_minutes: 30, lifetime_minutes: 120 } });
      }
      if (url.pathname === '/api/keeper-ai/weekly/summary') {
        return json({
          scopes: {
            [enclosure.id]: { scope_kind: 'enclosure', scope_name: enclosure.name, badge: 'waiting_allowance', status: 'waiting_daily_cap', saturday, revision_id: encRevId, code: null, rejection: null },
            [reference.id]: { scope_kind: 'reference', scope_name: reference.name, badge: 'needs_review', status: 'failed_manual_retry', saturday, revision_id: id, code: 'GOOGLE_API_ERROR', rejection: null }
          }
        });
      }
      if (url.pathname === '/api/keeper-ai/weekly/scope') {
        const sc = url.searchParams.get('terrarium');
        let settlement = {};
        if (req.method() === 'PUT') {
          const body = req.postDataJSON();
          if (ambiguousSave) {
            ambiguousSave = false;
            unresolved.push(body);
            return json({}); // No receipt. The next read still has the same revision.
          }
          if (body.settle_consent_revision !== undefined) {
            settlement = { settled_consent_revision: body.settle_consent_revision, enrichment_triggered: false };
          }
          policyUpdates.push(body);
          if (typeof body.enabled === 'boolean') weeklyEnabled = body.enabled;
          if (typeof body.include_notes === 'boolean') weeklyNotes = body.include_notes;
        }
        return json({
          ...settlement,
          can_retry: weeklyEnabled && !weeklyRetried && retryReportAvailable,
          scope: { id: sc, kind: sc === reference.id ? 'reference' : 'enclosure', name: sc === reference.id ? reference.name : enclosure.name },
          experimental_enabled: experimentOn,
          active_provider: 'google',
          active_provider_name: 'Google',
          active_connection: null,
          provider_config_epoch: 2,
          provider_ready: true,
          policy: { enabled: weeklyEnabled, effective_enabled: weeklyEnabled, needs_reconfirm: false, include_notes: weeklyNotes, effective_include_notes: weeklyEnabled && weeklyNotes, notes_needs_reconfirm: false, consented_provider: weeklyEnabled ? 'google' : null, consented_provider_name: weeklyEnabled ? 'Google' : null, consent_revision: 1 + policyUpdates.length, granted_at: savedAt, notes_consented_at: weeklyNotes ? savedAt : null, updated_at: savedAt, state: 'ok' },
          job: weeklyEnabled ? (weeklyRetried
            ? { status: 'completed', badge: null, revision_id: encRevId, saturday, notes_included: weeklyNotes, provider: 'google', model: 'gemini-4-argon', error_code: null, rejection: null, updated_at: savedAt }
            : { status: 'failed_manual_retry', badge: 'needs_review', revision_id: encRevId, saturday, notes_included: weeklyNotes, provider: 'google', model: 'gemini-4-argon', error_code: 'GOOGLE_API_ERROR', rejection: null, updated_at: savedAt }) : null,
          badge: weeklyEnabled && !weeklyRetried ? 'needs_review' : null,
          enrichments: weeklyEnabled ? [{ revision_id: encRevId, saturday, report_saved_at: savedAt, generated_at: synthesisRecord.generated_at, expires_at: synthesisRecord.expires_at, provider: 'Google', model: 'gemini-4-argon', notes_included: weeklyNotes }] : []
        });
      }
      if (url.pathname === '/api/keeper-ai/weekly/retry' && req.method() === 'POST') {
        const body = req.postDataJSON();
        retryBodies.push(body);
        if (body?.consent !== true || !body?.revision_id || !Number.isSafeInteger(body?.expected_consent_revision)) {
          return json({ code: 'CONSENT_REQUIRED' }, 400);
        }
        weeklyRetried = true;
        return json({ status: 'completed', badge: null, job: { status: 'completed', badge: null, revision_id: encRevId, saturday, notes_included: weeklyNotes, provider: 'google', model: 'gemini-4-argon', error_code: null, rejection: null, updated_at: savedAt }, enrichment: synthesisRecord });
      }
      if (url.pathname.startsWith('/api/keeper-ai/weekly/enrichments/') && url.pathname.includes('/evidence/')) {
        return json({ id: 'ev_weekly_current_1_temp_c', label: 'Current week Canopy temp_c', value: { mean: 23, sample_count: 24, coverage_pct: 80 }, section: 'Weekly Comparisons' });
      }
      if (url.pathname.startsWith('/api/keeper-ai/weekly/enrichments/')) return json(synthesisRecord);
      if (url.pathname === '/api/keeper-ai/reviews/prepare') {
        return json({ review_id: 'rev-1', manifest: synthesisRecord.manifest, expires_at: new Date(Date.now() + 1800000).toISOString(), limits: { input_tokens: 32000, output_tokens: 2000, followups: null, idle_minutes: 30, lifetime_minutes: 120 } });
      }
      if (url.pathname === '/api/keeper-ai/reviews/rev-1/turn') {
        return json({ review_id: 'rev-1', snapshot_id: 'snap-weekly-1', turn_index: 0, response: synthesisRecord.response, provenance: synthesisRecord.provenance, usage: synthesisRecord.usage, remaining_followups: null });
      }
      if (url.pathname === '/api/keeper-ai/reviews/rev-1/save') {
        if (!savedReviewsList.length) savedReviewsList.push({ save_id: savedReviewDetail.save_id, question: savedReviewDetail.question, answer_preview: savedReviewDetail.response.answer, generated_at: savedReviewDetail.generated_at, saved_at: savedReviewDetail.saved_at, expires_at: savedReviewDetail.expires_at, notes_included: false, provider: 'Google', model: 'gemini-4-argon', execution: 'provider', source: savedReviewDetail.source });
        return json({ saved: true, already_saved: false, save_id: savedReviewDetail.save_id, saved_at: savedReviewDetail.saved_at, generated_at: savedReviewDetail.generated_at, expires_at: savedReviewDetail.expires_at, count: 1, max_saved: 12 });
      }
      if (url.pathname === '/api/keeper-ai/saved-reviews') {
        return json({ scope: { id: enclosure.id, kind: 'enclosure', name: enclosure.name }, max_saved: 12, count: savedReviewsList.length, earliest_expiry_at: savedReviewsList.length ? savedReviewDetail.expires_at : null, reviews: savedReviewsList });
      }
      if (url.pathname.startsWith('/api/keeper-ai/saved-reviews/') && url.pathname.includes('/evidence/')) {
        return json({ id: 'ev_weekly_current_1_temp_c', label: 'Current week Canopy temp_c', value: { mean: 23, sample_count: 24, coverage_pct: 80 }, section: 'Weekly Comparisons' });
      }
      if (url.pathname.startsWith('/api/keeper-ai/saved-reviews/')) return json(savedReviewDetail);
      return json({});
    });

    // 1. Overview shows quiet enclosure and reference-zone weekly badges with zero overflow.
    await page.goto('/?tab=tab-overview&terrarium=' + enclosure.id);
    if (width === 320) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expect(page.locator('#overview-grid .weekly-ai-badge')).toContainText('Keeper AI weekly waiting for allowance.');
    await expect(page.locator('#overview-weekly-reference-badges')).toBeVisible();
    await expect(page.locator('#overview-weekly-reference-badges')).toContainText('Keeper AI weekly needs review.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 2. Reports -> Weekly reports: Owner confirms weekly AI opt-in, confirms separate notes, views synthesis + inspects fact.
    await page.goto('/?tab=tab-reports&terrarium=' + enclosure.id);
    if (width === 320) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expect(page.locator('#reports-weekly-badge')).toBeVisible();
    await page.locator('#reports-weekly-history > summary').click();
    await expect(page.locator('#reports-weekly-ai-panel')).toBeVisible();
    await page.locator('#reports-weekly-ai-enabled').click();
    await expect(page.locator('#system-dialog-modal')).toBeVisible();
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('#reports-weekly-ai-enabled')).toBeChecked();
    expect(policyUpdates[0]).toEqual({
      enabled: true, confirm_enrichment: true,
      expected_provider: 'google', expected_connection: null, expected_consent_revision: 1,
      expected_scope_kind: 'enclosure', expected_provider_config_epoch: 2
    });
    await page.locator('#reports-weekly-ai-notes').click();
    await expect(page.locator('#system-dialog-modal')).toBeVisible();
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('#reports-weekly-ai-notes')).toBeChecked();
    expect(policyUpdates[1]).toEqual({
      include_notes: true, confirm_notes: true,
      expected_provider: 'google', expected_connection: null, expected_consent_revision: 2,
      expected_scope_kind: 'enclosure', expected_provider_config_epoch: 2
    });
    // The job survives its parent report. Recheck the report after the dialog.
    await page.locator('#reports-weekly-ai-retry').click();
    await expect(page.locator('#system-dialog-message')).toContainText(saturday);
    retryReportAvailable = false;
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('#reports-weekly-ai-status')).toContainText('Nothing was sent');
    await expect(page.locator('#reports-weekly-ai-retry')).toBeHidden();
    expect(retryBodies).toHaveLength(0);
    retryReportAvailable = true;
    await page.locator('#reports-weekly-refresh').click();
    // A new confirmation for an available report can dispatch exactly once.
    await expect(page.locator('#reports-weekly-ai-retry')).toBeVisible();
    await page.locator('#reports-weekly-ai-retry').click();
    await expect(page.locator('#system-dialog-modal')).toBeVisible();
    await expect(page.locator('#system-dialog-message')).toContainText(saturday);
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('#reports-weekly-ai-retry')).toBeHidden();
    expect(retryBodies).toEqual([{ consent: true, revision_id: encRevId, expected_consent_revision: 3 }]);
    await expect(page.locator('#reports-weekly-ai-result')).toContainText('Sustained warm shift vs one-month window');
    await page.locator('#reports-weekly-ai-result summary').first().click();
    await page.locator('#reports-weekly-ai-result [data-keeper-evidence]').first().click();
    await expect(page.locator('#reports-weekly-ai-result .keeper-fact').first()).toContainText('Current week Canopy temp_c');

    // The earlier policy must not become confirmed merely by re-reading it.
    ambiguousSave = true;
    await page.locator('#reports-weekly-ai-notes').click();
    await expect(page.locator('#reports-weekly-ai-error')).toContainText('unknown');
    const checked = page.waitForResponse(res => res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/keeper-ai/weekly/scope');
    await page.locator('#reports-weekly-refresh').click();
    await checked;
    await expect(page.locator('#reports-weekly-status')).toHaveText('Weekly report ready.');
    await expect(page.locator('#reports-weekly-ai-error')).toContainText('Weekly settings are unknown');
    await expect(page.locator('#reports-weekly-ai-error')).toContainText(/opt-outs.*other tabs/i);
    await expect(page.locator('#reports-weekly-ai-controls')).toBeHidden();
    expect(unresolved).toEqual([{ include_notes: false, expected_scope_kind: 'enclosure', expected_consent_revision: 3 }]);
    expect(policyUpdates).toHaveLength(2);
    const resolve = page.locator('#reports-weekly-ai-resolve');
    await expect(resolve).toBeVisible();
    await expect(resolve).toHaveAccessibleDescription(/opt-outs.*other tabs/i);
    await resolve.scrollIntoViewIfNeeded();
    await expect(resolve).toBeInViewport();
    await resolve.click({ trial: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const panel = page.locator('#reports-weekly-ai-panel');
    // At doubled text the panel spans multiple screens. Extend height only for
    // the illustration so the sticky header cannot cover the warning in it.
    if (width === 320) {
      await page.setViewportSize({ width, height: 2000 });
      await panel.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    }
    await panel.screenshot({ path: test.info().outputPath(`consent-unknown-${width}.png`), animations: 'disabled' });
    if (width === 320) await page.setViewportSize({ width, height: 900 });
    await resolve.click();
    await expect(page.locator('#reports-weekly-ai-controls')).toBeVisible();
    await expect(page.locator('#reports-weekly-ai-notes')).toBeChecked();
    expect(policyUpdates[2]).toEqual({ settle_consent_revision: 3, expected_scope_kind: 'enclosure' });
    expect(retryBodies).toHaveLength(1);

    // 3. Explicit Save answer on live review keeps conversation open and populates Saved Keeper AI reviews (no delete button).
    await expect(page.locator('#keeper-prepare-form')).toBeVisible();
    await page.locator('#keeper-prepare').click();
    await expect(page.locator('#keeper-manifest')).toBeVisible();
    await page.locator('#keeper-send-consent').check();
    await page.locator('#keeper-generate').click();
    await expect(page.locator('[data-keeper-save-turn="0"]')).toBeVisible();
    await page.locator('[data-keeper-save-turn="0"]').click();
    await expect(page.locator('#system-dialog-modal')).toBeVisible();
    await page.locator('#system-dialog-confirm').click();
    await expect(page.locator('[data-keeper-save-turn="0"]')).toHaveText('Saved');
    await expect(page.locator('#keeper-conversation')).toBeVisible();

    await page.locator('#reports-saved-reviews > summary').click();
    await expect(page.locator('#reports-saved-reviews-list')).toContainText('Find meaningful patterns in this report.');
    await expect(page.locator('#reports-saved-reviews-detail')).toContainText('Sustained warm shift vs one-month window');
    await expect(page.locator('#reports-saved-reviews [data-delete], #reports-saved-reviews button:has-text("Delete")')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}
