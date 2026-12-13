const { expect } = require('../smoke-server-fixture');

const enclosure = { id: 'example-enclosure', name: 'Example enclosure', theme: 'treebark', has_sensors: false, has_camera: false };
const secondEnclosure = { ...enclosure, id: 'second-example-enclosure', name: 'Second enclosure' };
const reference = { id: 'example-room', name: 'Example room', role: 'reference', has_sensors: true, has_camera: false };
const sectionNames = ['targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'];
const labels = ['Targets', 'Schedules', 'Residents', 'Care profiles', 'Notes', 'Weights', 'Resident lengths', 'Sensors', 'Plants', 'Cleanup crew', 'Substrate'];
const markdown = '# Synthetic report\n\nEvery returned record stays in this exact download.\n\n'
  + sectionNames.map(key => `## ${key}\n`).join('\n')
  + Array.from({ length: 35 }, (_, n) => `Complete keeper record ${n}\n`).join('')
  + '\nSaved fan schedule\nUnfamiliar code: 2\n';

const snapshot = (data, reportId) => ({ contract_version: 'keeper-report-latest-v1', scope: { id: data.scope.id, kind: data.scope.kind },
  status: 'saved', saved_at: '2026-07-10T12:00:01Z', report: data, ...(reportId ? { report_id: reportId } : {}) });
const absent = id => ({ contract_version: 'keeper-report-latest-v1', scope: { id, kind: 'enclosure' }, status: 'absent', saved_at: null, report: null });

async function expectReadableReportsLayout(page) {
  const layout = await page.evaluate(() => {
    const choicesWithinCells = [...document.querySelectorAll('.reports-section-choices .form-check')].every(label => {
      const bounds = label.getBoundingClientRect();
      const texts = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      for (let text = texts.nextNode(); text; text = texts.nextNode()) {
        if (!text.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        if ([...range.getClientRects()].some(rect => rect.left < bounds.left - 1 || rect.right > bounds.right + 1)) return false;
      }
      return true;
    });
    const configuredWordsWhole = [...document.querySelectorAll('.reports-summary-values dd')]
      .filter(value => value.textContent === 'Not configured').every(value => {
        const range = document.createRange();
        range.setStart(value.firstChild, 4);
        range.setEnd(value.firstChild, value.textContent.length);
        return range.getClientRects().length === 1;
      });
    return { choicesWithinCells, configuredWordsWhole, noPageOverflow: document.documentElement.scrollWidth <= innerWidth };
  });
  expect(layout).toEqual({ choicesWithinCells: true, configuredWordsWhole: true, noPageOverflow: true });
}

function report(scope) {
  const residentSections = new Set(['residents', 'profiles', 'weights', 'lengths']);
  return {
    contract_version: 'keeper-report-v1', scope: { id: scope.id, name: scope.name, kind: scope.role === 'reference' ? 'reference' : 'enclosure' },
    period: { startDate: '2026-06-11', endDate: '2026-07-10', timezone: 'Etc/UTC', instantIso: '2026-07-10T12:00:00Z', finalDatePartial: true }, temperature_unit: 'c', markdown,
    sections: sectionNames.map((key, index) => ({ key, label: labels[index], state: scope.role === 'reference' && residentSections.has(key) ? 'not_applicable' : ['notes', 'targets'].includes(key) ? 'included' : key === 'sensors' ? 'partial' : 'empty', reason: null,
      records: key === 'targets' ? [{ temperature_day: { min_c: 22, max_c: 26 }, humidity_day: { min_pct: 50, max_pct: 75 }, temperature_basking: { min_c: 30, max_c: 32 } }] : key === 'notes' ? Array.from({ length: 35 }, (_, n) => ({ date: `record-${n}`, note: `Complete keeper record ${n}` })) : key === 'sensors' ? [{ series_id: 'room-air', name: 'Room air', recorded_label: 'room-air', purpose: null }] : [], markdown: '' })),
    changes: { climate: { status: 'available', reason: null, comparisons: [{ series_id: 'room-air', name: 'Air probe', metric: 'temp_c', unit: 'C', delta_unit: 'C', status: 'available', reason: null, continuity: 'continuous', comparable_complete_dates: 2, expected_complete_dates: 29,
      from: { date: '2026-06-11', value: 24, n: 10, supported_ms: 43200000, duration_ms: 86400000, coverage_pct: 50 }, to: { date: '2026-07-09', value: 24.04, n: 12, supported_ms: 64800000, duration_ms: 86400000, coverage_pct: 75 }, delta: 0.04 }] },
      reference: { status: 'unavailable', reason: 'not_configured', source_id: null, source_name: null, comparisons: [] },
      configuration: { status: 'available', reason: null, events: [{ timestamp: '2026-07-01T12:00:00Z', category: 'schedules', field: 'fans.schedule', action: 'update', old_value: null, new_value: 'Saved fan schedule', old_value_available: true, new_value_available: true }], provenance: { source: 'enclosure_change_log', retention_limit: 100, retained_count: 100, invalid_timestamp_count: 0, historic_completeness: 'unknown' } } },
    telemetry: { summary: { as_of: '2026-07-10T12:00:00Z', timezone: 'Etc/UTC', selected_days: 30, history_status: 'partial', latest_status: 'unavailable', probe_count: 1,
      windows: [{ window: { id: 'selected_30d', label: 'Selected 30-date window', available: true, start_at: '2026-06-11T00:00:00Z', end_at: '2026-07-10T12:00:00Z' }, schedule: { available: false, reason: 'no_saved_schedules' },
        probes: [{ series_id: 'room-air', name: 'Room air', recorded_label: 'room-air', purpose: null,
          metrics: { temp_c: { sample_count: 12, sample_stats: { min: 20.1, max: 28.2, mean: 24, median: 24, iqr: 2, count: 12 }, cadence: { available: true, cadence_ms: 172800000 }, duration: { available: true, coverage_pct: 75, known_duration_ms: 1911600000 } },
            humidity_pct: { sample_count: 0, sample_stats: { min: null, max: null, mean: null, median: null, iqr: null, count: 0 }, cadence: { available: false, reason: 'no_samples' }, duration: { available: false, reason: 'no_samples' } } } }] }] },
      details: { history: { status: 'partial' }, evidence: { windows: [{ window: { id: 'selected_30d' }, gaps: [{ reason: 'source_declared', count: 3 }] }] }, event_response: { states: ['report_truncated'], exclusions: { unfamiliar_code: 2 }, n: 4 } } }
  };
}

async function fixture(page, { failure = false, delayed = false, saved = false, failureCode = 'REPORT_SAVE_FAILED',
  failureStatus = 503, progressAction = 'Querying sensor history…', progressPct = 10, progressStage = 'acquisition', progressCursor,
  transportDrop, holdAfterUncertain = false, holdProgress = false } = {}) {
  const requests = [];
  const latestRequests = [];
  const progressRequests = [];
  const latestResponses = [];
  const snapshots = new Map(saved ? [[enclosure.id, snapshot(report(enclosure))]] : []);
  const attempts = new Map();
  const errors = [];
  const progressData = { pct: progressPct, stage: progressStage, action: progressAction,
    ...(progressCursor ? { cursor_date: progressCursor } : {}) };
  let progressFailure = false;
  let release;
  let latestFailure = false;
  let holdArmed = false;
  let holdStarted = false;
  let releaseHold = null;
  let releaseProgress;
  const progressGate = holdProgress ? new Promise(resolve => { releaseProgress = resolve; }) : null;
  const pending = delayed ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure.id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosure.id, terrariums: [enclosure, secondEnclosure, reference] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
    if (url.pathname === '/api/overview') return json({ scope: 'installation', checked_at: '2026-07-10T12:00:00Z', timezone: 'Etc/UTC', items: [enclosure, secondEnclosure].map(terrarium => ({ terrarium, sensors: { status: 'not_configured', probes: [] }, camera: { status: 'not_configured' }, targets: { status: 'empty' } })), next_cursor: null });
    if (url.pathname === '/api/reports/latest') {
      latestRequests.push(url);
      if (holdArmed) {
        holdArmed = false;
        holdStarted = true;
        await new Promise(resolve => { releaseHold = resolve; });
      }
      if (latestFailure) {
        const response = await json({ error: '/private/saved-report', code: 'REPORT_LATEST_UNAVAILABLE' }, 503);
        latestResponses.push({ status: 503, failed: true });
        return response;
      }
      const id = url.searchParams.get('terrarium');
      const response = await json(snapshots.get(id) || absent(id));
      latestResponses.push({ status: 200, failed: false });
      return response;
    }
    if (url.pathname === '/api/reports/progress') {
      const scopeId = url.searchParams.get('terrarium');
      if (!url.searchParams.get('reportId')) return json({ contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' }, report_id: null, status: 'idle' });
      progressRequests.push(url);
      if (progressGate) await progressGate;
      if (progressFailure) return json({ code: 'REPORT_PROGRESS_UNAVAILABLE', error: 'PRIVATE_PROGRESS_SENTINEL' }, 503);
      const id = url.searchParams.get('reportId');
      const attempt = attempts.get(id);
      return json({ contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' }, report_id: id,
        status: 'unknown', ...(attempt?.scopeId === scopeId ? attempt : {}), ...progressData,
        step: progressData.stage === 'acquisition' ? 1 : progressData.stage === 'calculation' ? 2 : 3, total_steps: 3 });
    }
    if (url.pathname === '/api/reports') {
      if (route.request().method() === 'GET' && url.searchParams.get('archive') === 'weekly') {
        const scopeId = url.searchParams.get('terrarium');
        const scope = [enclosure, secondEnclosure, reference].find(item => item.id === scopeId);
        return json({ contract_version: 'keeper-weekly-reports-v1', scope: { id: scopeId, kind: scope?.role === 'reference' ? 'reference' : 'enclosure' }, revisions: [], failed_week: null, running: false });
      }
      requests.push(url);
      expect(route.request().method()).toBe('POST');
      const id = url.searchParams.get('reportId');
      const attempt = { status: 'generating', scopeId: url.searchParams.get('terrarium') };
      attempts.set(id, attempt);
      await pending;
      if (failure && requests.length === 1) {
        attempt.status = failureCode === 'FUTURE_REPORT_FAILURE' ? 'uncertain' : 'failed';
        attempt.code = failureCode;
        if (attempt.status === 'uncertain') holdArmed = holdAfterUncertain;
        return json({ error: 'Private source path must not be shown', code: failureCode }, failureStatus);
      }
      if (transportDrop === 'before-save') { attempt.status = 'unknown'; return route.abort('connectionreset'); }
      const scope = [enclosure, secondEnclosure, reference].find(item => item.id === url.searchParams.get('terrarium'));
      if (!scope) return json({ code: 'SCOPE_UNAVAILABLE' }, 404);
      const generated = snapshot(report(scope), id);
      snapshots.set(scope.id, generated);
      attempt.status = 'saved';
      if (transportDrop === 'after-save') return route.abort('connectionreset');
      return json(generated);
    }
    return json({});
  });
  const completed = failed => latestResponses.filter(entry => entry.failed === failed).length;
  return { requests, latestRequests, progressRequests, latestResponses, errors, release, releaseProgress, snapshots,
    setProgress: value => Object.assign(progressData, value), setProgressFailure: value => { progressFailure = value; },
    setLatestFailure: value => { latestFailure = value; },
    completedLatestSuccess: () => completed(false),
    completedLatestFailure: () => completed(true),
    holdNextLatest: () => { holdArmed = true; holdStarted = false; },
    holdStarted: () => holdStarted,
    releaseLatestHold: () => { holdArmed = false; releaseHold?.(); releaseHold = null; } };
}

async function waitForCompletedLatest(state, kind, previous) {
  const completed = kind === 'success' ? state.completedLatestSuccess : state.completedLatestFailure;
  await expect.poll(() => completed()).toBeGreaterThan(previous);
}

module.exports = {
  enclosure,
  secondEnclosure,
  reference,
  markdown,
  snapshot,
  expectReadableReportsLayout,
  report,
  fixture,
  waitForCompletedLatest
};
