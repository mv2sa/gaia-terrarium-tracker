import { afterEach, expect, test, vi } from 'vitest';
import { enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { reportInstant } from '../../public/app/features/reports/render.js';
import { markLatestResponseActivity } from '../../public/app/core/report-requests.js';
import { absent, deferred, element, report, setupReportsTestContext, snapshot, teardownReportsTestContext } from './helpers/reports-test-context.js';

let binding;
afterEach(() => { if (binding) teardownReportsTestContext(binding.controller); });

const node = id => element('reports-weekly-' + id);
const savedAt = '2026-07-11T05:00:00.000Z';
const revision = 'weekly-reference-2026-07-11-' + Date.parse(savedAt);
const room = { id: 'room', kind: 'reference', name: 'Room reference' };
const dates = [['current', '2026-07-04', '2026-07-10'], ['previous_week', '2026-06-27', '2026-07-03'],
  ['previous_month', '2026-06-04', '2026-06-10'], ['previous_3_months', '2026-04-04', '2026-04-10']];
const measured = { series_id: 'room-air', label: 'Upper <probe>', temp_c: { samples: 5, mean: 20, coverage_pct: 0.02 },
  humidity_pct: { samples: 0, mean: null, coverage_pct: null } };

function roomReport() {
  return snapshot(report(room.id, { scope: room, temperature_unit: 'f', period: { startDate: dates[0][1], endDate: dates[0][2],
    timezone: 'Etc/UTC', instantIso: savedAt, finalDatePartial: false }, weekly: { saturday: '2026-07-11',
    periods: dates.map(([key, startDate, endDate], i) => ({ key, startDate, endDate,
      probes: i < 2 ? [measured] : [], status: ['ok', 'partial', 'ok', 'unavailable'][i] })) }
  }), { report_id: revision, saved_at: savedAt });
}
const history = { scope: room, revisions: [{ id: revision, saved_at: savedAt, saturday: '2026-07-11', startDate: dates[0][1], endDate: dates[0][2] }] };

async function open(request) {
  binding = setupReportsTestContext({ requestWeeklyReport: request });
  const toggled = new Promise(resolve => node('history').addEventListener('toggle', resolve, { once: true }));
  node('history').open = true;
  await toggled;
  await vi.waitFor(() => expect(node('scope-toggle').hidden).toBe(false));
  node('scope-reference').click();
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ scopeId: 'room' })));
  await Promise.resolve();
  return binding.ctx;
}

test('reference history has four dated comparisons, accessible unavailable states and its own download', async () => {
  const request = vi.fn(async ({ scopeId, revision: selected }) => {
    if (scopeId === 'orchard') return { scope: { id: scopeId, kind: 'enclosure' }, revisions: [] };
    return selected ? roomReport() : history;
  });
  const ctx = await open(request);
  await vi.waitFor(() => expect(node('status').textContent).toBe('Weekly report ready.'));
  expect([...node('result').querySelectorAll('h5')].map(item => item.textContent)).toEqual(
    ['Report week', 'Previous week', 'One month ago', 'Three months ago']);
  expect(node('result').textContent).toContain('2026-04-04 – 2026-04-10');
  expect(node('result').textContent).toContain('68 °F');
  expect(node('result').textContent).toContain('<0.1% coverage');
  expect(node('result').textContent).toContain('Upper <probe>');
  expect(node('result').querySelector('probe')).toBeNull();
  expect(node('result').textContent).toContain('Sensor history unavailable');
  expect(node('result').textContent).toContain('Some retained sensor history could not be read.');
  expect(node('result').textContent).toContain('No readings in this period');
  node('download').click();
  expect(HTMLAnchorElement.prototype.click.mock.instances.at(-1).download).toContain('room-reference');
  expect(ctx.state.activeTerrarium).toBe('orchard');
  expect(ctx.state.reportsView.snapshot).toBeFalsy();
  expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  invalidateReports(ctx, { reason: 'tab-exit' });
  expect(node('history').open).toBe(false);
  expect(node('download').hidden).toBe(true);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:report');
});

test('report times distinguish the repeated local hour during the autumn clock change', () => {
  const times = ['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z'].map(t => reportInstant(t, 'America/New_York'));
  expect(times[0]).toContain('01:30:00 America/New_York');
  expect(times[1]).toContain('01:30:00 America/New_York');
  expect(times[0]).not.toBe(times[1]);
});

test('selecting an older revision opens its exact bytes, including weeks with no configured probes', async () => {
  const earlierAt = '2026-07-11T05:00:00.000Z';
  const laterAt = '2026-07-11T06:00:00.000Z';
  const newer = { ...history.revisions[0], id: 'weekly-reference-2026-07-11-' + Date.parse(laterAt), saved_at: laterAt };
  const request = vi.fn(async ({ scopeId, revision: selected }) => {
    if (scopeId !== room.id) return { scope: absent().scope, revisions: [] };
    if (!selected) return { ...history, revisions: [newer, ...history.revisions] };
    const data = roomReport();
    if (selected === newer.id) {
      data.saved_at = laterAt;
      data.report_id = selected;
      data.report.weekly.periods[0].probes = [{ ...measured, temp_c: { mean: 20, samples: 1, coverage_pct: null } }];
    } else {
      data.report.weekly.periods = data.report.weekly.periods.map(p => ({ ...p, probes: [], status: 'not_applicable' }));
    }
    return data;
  });
  await open(request);
  await vi.waitFor(() => expect(node('result').textContent).toContain('1 sample · Coverage unknown'));
  expect(node('revision').options[0].textContent).toContain(laterAt);
  expect(node('revision').options[1].textContent).toContain(earlierAt);
  node('revision').value = revision;
  node('revision').dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(node('result').textContent).toContain('Sensor monitoring is not configured.'));
  expect(node('result').querySelectorAll('h5')).toHaveLength(4);
  expect(node('result').textContent).not.toContain('Upper <probe>');
  node('history').open = false;
  await vi.waitFor(() => expect(node('download').hidden).toBe(true));
});

test('a comparison with no readings displays its recorded gap once with the period, count and timestamps', async () => {
  const data = roomReport();
  const first = '2026-06-06T13:14:00.000Z', last = '2026-06-07T09:00:00.000Z';
  data.report.weekly.periods[2].coverage_gap_provenance = [{ reason: 'outbox_quota', count: 2, first_at: first, last_at: last }];
  await open(vi.fn(async ({ scopeId, revision: selected }) => {
    if (scopeId !== room.id) return { scope: absent().scope, revisions: [] };
    return selected ? data : history;
  }));
  await vi.waitFor(() => expect(node('status').textContent).toBe('Weekly report ready.'));
  const gaps = [...node('result').querySelectorAll('section')].find(section => section.firstElementChild?.textContent === 'Recorded instrumentation gaps');
  expect([...gaps.querySelectorAll('li')].map(item => item.textContent)).toEqual([
    `One month ago · outbox_quota · 2 markers · ${first} – ${last}`
  ]);
  expect(node('download').hidden).toBe(false);
});

test.each([
  data => { data.report.weekly.periods.pop(); },
  data => { data.report.period.finalDatePartial = true; },
  data => { data.report.weekly.periods[0].probes[0].label = ''; },
  data => { data.report.weekly.periods[0].probes[0].temp_c.coverage_pct = 101; },
  data => { data.report.weekly.periods[1].coverage_gap_provenance = [{ reason: 'outbox_quota', count: 0 }]; },
  data => { data.saved_at = '2026-07-11T06:00:00.000Z'; }
])('corrupted comparisons cannot be displayed or downloaded', async corrupt => {
  const data = JSON.parse(JSON.stringify(roomReport()));
  corrupt(data);
  await open(vi.fn(async ({ scopeId, revision: selected }) => {
    if (scopeId !== room.id) return { scope: absent().scope, revisions: [] };
    return selected ? data : history;
  }));
  await vi.waitFor(() => expect(node('status').textContent).toContain('could not be loaded'));
  expect(node('result').textContent).toBe('');
  expect(node('download').hidden).toBe(true);
});

test('a late reference response cannot repaint the next workspace or bypass an explicitly blocked scope', async () => {
  const pending = deferred();
  const request = vi.fn(async ({ scopeId, revision: selected }) => {
    if (scopeId === 'orchard') return { scope: absent().scope, revisions: [] };
    return selected ? pending.promise : history;
  });
  const ctx = await open(request);
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ revision })));
  ctx.state.evidenceEpoch++;
  enterReports(ctx, { scopeId: 'unknown' });
  pending.resolve(roomReport());
  await Promise.resolve();
  expect(node('result').textContent).toBe('');
  expect(node('history').hidden).toBe(true);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test('missing history and failed reads are distinct, and refresh recovers', async () => {
  const request = vi.fn(async ({ scopeId }) => ({ scope: { id: scopeId, kind: scopeId === 'room' ? 'reference' : 'enclosure' }, revisions: [] }));
  await open(request);
  await vi.waitFor(() => expect(node('status').textContent).toContain('No weekly reports'));
  request.mockResolvedValueOnce(history).mockResolvedValueOnce(snapshot(report('another')));
  node('refresh').click();
  await vi.waitFor(() => expect(node('status').textContent).toContain('could not be loaded'));
  expect(node('download').hidden).toBe(true);
  request.mockResolvedValueOnce({ ...history, failed_week: '2026-07-18' }).mockResolvedValueOnce(roomReport());
  node('refresh').click();
  await vi.waitFor(() => expect(node('status').textContent).toContain('ready'));
  expect(node('failure').textContent).toContain('2026-07-18');
  expect(node('failure').hidden).toBe(false);
});

test('scope controls follow reference registry and the header enclosure', async () => {
  const request = vi.fn(async ({ scopeId }) => ({ scope: { id: scopeId, kind: scopeId.startsWith('room') ? 'reference' : 'enclosure' }, revisions: [] }));
  binding = setupReportsTestContext({ requestWeeklyReport: request });
  const { ctx } = binding;
  const registry = ctx.state.terrariumsRegistry;
  ctx.state.terrariumsRegistry = registry.filter(item => item.role !== 'reference');
  enterReports(ctx);
  expect(node('scope-toggle').hidden).toBe(true);
  ctx.state.terrariumsRegistry.push({ id: 'room', name: 'Room', role: 'reference' });
  enterReports(ctx);
  expect(node('scope-toggle').hidden).toBe(false);
  expect(node('scope-reference').textContent).toBe('Room');
  expect(node('ref-select').hidden).toBe(true);
  ctx.state.terrariumsRegistry.push({ id: 'room-2', name: 'Second', role: 'reference' });
  enterReports(ctx);
  node('history').open = true;
  node('history').dispatchEvent(new Event('toggle'));
  node('scope-reference').click();
  expect(node('ref-select').hidden).toBe(false);
  expect(node('ref-select').options).toHaveLength(2);
  expect(node('scope-reference').getAttribute('aria-pressed')).toBe('true');
  ctx.state.terrariumsRegistry.push({ id: 'demo-real', name: 'Other enclosure' });
  ctx.state.activeTerrarium = 'demo-real';
  enterReports(ctx);
  expect(node('history').open).toBe(true);
  expect(node('scope-enclosure').getAttribute('aria-pressed')).toBe('true');
  await vi.waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ scopeId: 'demo-real', registeredWorkspace: true })));
});

test('a reference diagnostic link selects the exact room without changing the header or rereading the same week', async () => {
  const request = vi.fn(async ({ scopeId }) => ({ scope: { id: scopeId, kind: 'reference' }, revisions: [] }));
  binding = setupReportsTestContext({ requestWeeklyReport: request });
  const { ctx } = binding;
  ctx.state.terrariumsRegistry.push({ id: 'room-2', name: 'Second room', role: 'reference' });
  const { weeklyHistory } = ctx.state.reportsView;
  expect(weeklyHistory.openReference('missing')).toBe(false);
  expect(node('history').open).toBe(false);
  expect(weeklyHistory.openReference('room-2')).toBe(true);
  await vi.waitFor(() => expect(node('status').textContent).toContain('No weekly reports'));
  expect(node('ref-select').value).toBe('room-2');
  expect(ctx.state.activeTerrarium).toBe('orchard');
  expect(document.activeElement).toBe(node('history').querySelector('summary'));
  expect(weeklyHistory.openReference('room-2')).toBe(true);
  expect(request.mock.calls.map(([params]) => params.scopeId)).toEqual(['room-2']);
  expect(weeklyHistory.openReference('room')).toBe(true);
  expect(request.mock.calls.map(([params]) => params.scopeId)).toEqual(['room-2', 'room']);
  expect(node('scope').textContent).not.toContain('Second room');
});

test('weekly running state is shown collapsed and refreshed after polling finishes', async () => {
  vi.useFakeTimers();
  let running = true;
  const request = vi.fn(async ({ scopeId }) => ({ scope: { id: scopeId, kind: 'enclosure' }, revisions: [],
    running, running_week: '2026-07-11', stage: 'saving' }));
  binding = setupReportsTestContext({ requestWeeklyReport: request });
  binding.ctx.deps.requestLatestReport.mockResolvedValueOnce(markLatestResponseActivity(absent(), { weeklyGenerating: true, weeklyWeek: '2026-07-11' }));
  enterReports(binding.ctx);
  await vi.advanceTimersByTimeAsync(0);
  expect(node('running').hidden).toBe(false);
  expect(node('running-text').textContent).toBe('Saving weekly report for 2026-07-11…');
  expect(node('running-badge').hidden).toBe(false);
  node('history').open = true;
  node('history').dispatchEvent(new Event('toggle'));
  await vi.advanceTimersByTimeAsync(0);
  node('running-badge').dataset.aiRunning = 'true';
  running = false;
  await vi.advanceTimersByTimeAsync(3000);
  expect(node('running').hidden).toBe(true);
  expect(node('running-badge').hidden).toBe(false);
  expect(node('running-badge-text').textContent).toBe('Running Keeper AI synthesis…');
  expect(node('status').textContent).toContain('No weekly reports');
  expect(request.mock.calls.length).toBeGreaterThanOrEqual(4);
  vi.useRealTimers();
});
