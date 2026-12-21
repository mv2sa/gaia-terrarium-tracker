import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindOverview, loadOverview } from '../../public/app/features/overview/index.js';
import { stopOverviewLivePoll } from '../../public/app/features/overview/live-poll.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { summarySelection, validateSensorSummary, SUMMARY_DAY_MS as DAY } from '../../public/app/features/overview/summary-contract.js';
import { summaryMarkup } from '../../public/app/features/overview/summary-markup.js';
import { preserveDetails } from '../../public/app/features/overview/render-state.js';
import { deferred, enclosure, evidenceFixture, response } from './evidence-fixture.js';

const KEY = 'a'.repeat(64), NEXT_KEY = 'b'.repeat(64);
function meanItem(id = 'arbitrary-a', key = KEY) {
  const item = enclosure(id);
  item.sensors.live_basis = 'live';
  item.sensors.overview = { mode: 'mean', summary_key: key,
    mean_probes: ['Upper ledge', 'Lower ledge', 'Shelter'].map(label => ({ terrarium: id, label })),
    mean: { temperature_c: 84, humidity_pct: 99 } };
  return item;
}
function metric(item, values, supports, unit) {
  const contributors = item.sensors.overview.mean_probes.map((pair, index) => ({ ...pair, value: values[index],
    supported_ms: supports[index], coverage_pct: supports[index] / DAY * 100,
    reason: supports[index] === DAY ? null : supports[index] ? 'partial_coverage' : 'missing_probe' }));
  const included = contributors.filter(probe => probe.supported_ms > 0);
  const min = included.reduce((a, b) => !a || b.value < a.value ? b : a, null);
  const max = included.reduce((a, b) => !a || b.value > a.value ? b : a, null);
  const supported_ms = supports.reduce((a, b) => a + b, 0), expected_ms = 3 * DAY;
  const pair = probe => probe ? { terrarium: probe.terrarium, label: probe.label } : null;
  return { value: included.length ? included.reduce((sum, probe) => sum + probe.value, 0) / included.length : null,
    unit, status: included.length ? supported_ms === expected_ms ? 'available' : 'partial' : 'unavailable',
    count: included.length, expected: 3, supported_ms, expected_ms, coverage_pct: supported_ms / expected_ms * 100,
    min: min?.value ?? null, max: max?.value ?? null, min_probe: pair(min), max_probe: pair(max), contributors,
    excluded: contributors.filter(probe => !probe.supported_ms).map(({ terrarium, label, reason }) => ({ terrarium, label, reason })) };
}
function summary(item = meanItem()) {
  return { contract_version: 'overview-sensor-summary-v1', terrarium_id: item.terrarium.id,
    selection_key: item.sensors.overview.summary_key, method: 'equal_probe_supported_time_means',
    status: 'partial', reason: 'insufficient_support', source: 'server_sensor_authority',
    window: { start_at: '2026-07-09T12:00:00Z', end_at: '2026-07-10T12:00:00Z', duration_ms: DAY },
    metrics: { temperature: metric(item, [20, 28, null], [DAY, DAY / 2, 0], 'C'),
      humidity: metric(item, [60, null, null], [DAY / 4, 0, 0], '%RH') } };
}
function unusedResponse(status = 503) {
  let resolve, reject;
  const promise = new Promise((complete, fail) => { resolve = complete; reject = fail; });
  const disposal = { promise, resolve, reject };
  return { disposal, response: { ok: status >= 200 && status < 300, status,
    body: { cancel: vi.fn(() => disposal.promise) }, json: vi.fn(async () => summary()) } };
}

let ctx, items, nextCursor, summaryRead;
const slots = () => [...document.querySelectorAll('[data-overview-summary]')];
const reads = () => ctx.deps.fetch.mock.calls.filter(([url]) => url.startsWith('/api/overview/sensor-summary?'));
const frames = () => vi.advanceTimersByTimeAsync(40);
beforeEach(() => {
  vi.useFakeTimers();
  ctx = evidenceFixture(); items = [meanItem()]; nextCursor = null;
  summaryRead = url => response(summary(items.find(item => item.terrarium.id === new URL(url, 'http://local').searchParams.get('terrarium'))));
  ctx.deps.fetch.mockImplementation(url => url.startsWith('/api/overview/sensor-summary?') ? summaryRead(url)
    : response({ scope: ctx.state.demoModeActive ? 'demo' : 'real', items, timezone: 'UTC', next_cursor: nextCursor }));
});
afterEach(() => { invalidateEvidenceViews(ctx); stopOverviewLivePoll(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('deferred historical selected-probe means', () => {
  it('keeps only the five independent history sections inside a closed native outer disclosure', async () => {
    const pending = deferred(); summaryRead = () => pending.promise;
    await loadOverview(ctx);
    const slot = slots()[0], history = slot.querySelector('[data-overview-detail="history"]');
    expect(history.tagName).toBe('DETAILS'); expect(history.open).toBe(false);
    expect(history.querySelector(':scope > summary').textContent).toBe('History summary');
    expect([...history.querySelectorAll('details')].map(detail => detail.dataset.overviewDetail))
      .toEqual(['sources', 'temperature', 'humidity', 'methodology', 'coverage']);
    expect(history.querySelector('.overview-probe-disclosure, .overview-targets, [data-summary-metric], [data-summary-phase], [data-summary-message], [data-summary-retry]')).toBeNull();
    expect(slot.querySelector('[data-summary-phase]').textContent).toBe('Loading');
    expect(slot.querySelector('[data-summary-phase]').hidden).toBe(false);
    await frames(); pending.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(slot.querySelector('[data-overview-detail="history"]').open).toBe(false);
    expect(slot.querySelector('[data-summary-phase]').textContent).toBe('History checked');
    expect([...slot.querySelectorAll('.overview-mean-qualifier')].map(element => element.textContent)).toEqual(['Partial history', 'Partial history']);
  });

  it.each([true, false])('retains outer open=%s and independent child expansion across same-context refresh', async outerOpen => {
    await loadOverview(ctx); await frames();
    const slot = slots()[0], history = slot.querySelector('[data-overview-detail="history"]');
    history.open = outerOpen;
    slot.querySelector('[data-overview-detail="sources"]').open = true;
    slot.querySelector('[data-overview-detail="humidity"]').open = true;
    const focused = slot.querySelector(`[data-overview-detail="${outerOpen ? 'humidity' : 'history'}"] > summary`);
    focused.focus();
    const pending = deferred(); summaryRead = () => pending.promise;
    await loadOverview(ctx, { background: true }); await frames();
    expect(slots()[0].querySelector('[data-overview-detail="history"]').open).toBe(outerOpen);
    expect(document.activeElement.parentElement.dataset.overviewDetail).toBe(outerOpen ? 'humidity' : 'history');
    const changed = summary(); changed.metrics.temperature = metric(items[0], [22, 30, null], [DAY, DAY / 2, 0], 'C');
    pending.resolve(response(changed)); await vi.advanceTimersByTimeAsync(0);
    expect(slots()[0].querySelector('[data-overview-detail="history"]').open).toBe(outerOpen);
    expect(slots()[0].querySelector('[data-overview-detail="sources"]').open).toBe(true);
    expect(slots()[0].querySelector('[data-overview-detail="humidity"]').open).toBe(true);
    expect(slots()[0].querySelector('[data-overview-detail="temperature"]').open).toBe(false);
    expect(document.activeElement.parentElement.dataset.overviewDetail).toBe(outerOpen ? 'humidity' : 'history');
  });

  it.each(['history', 'all-probes', 'targets'])('keeps focus on a visible %s summary without reopening a changed selection', async key => {
    items[0].sensors.probes = [{ label: 'Shelter' }];
    await loadOverview(ctx); await frames();
    const control = () => document.querySelector(`[data-overview-detail="${key}"] > summary`);
    control().parentElement.open = true;
    control().focus();
    items[0].sensors.overview.summary_key = NEXT_KEY;
    await loadOverview(ctx, { background: true }); await frames();
    expect(document.activeElement === control()).toBe(true);
    expect(document.querySelector('details[data-overview-detail][open]')).toBeNull();
  });

  it.each(['scope', 'epoch', 'date', 'selection'])('starts outer and inner disclosures closed on changed %s', async change => {
    await loadOverview(ctx); await frames();
    for (const detail of document.querySelectorAll('details[data-overview-detail]')) detail.open = true;
    slots()[0].querySelector('[data-overview-detail="humidity"] > summary').focus();
    if (change === 'scope') ctx.state.activeTerrarium = 'different-context';
    if (change === 'epoch') invalidateEvidenceViews(ctx);
    if (change === 'date') ctx.state.selectedDate = '2026-07-11';
    if (change === 'selection') items[0] = meanItem('arbitrary-a', NEXT_KEY);
    await loadOverview(ctx); await frames();
    expect([...document.querySelectorAll('details[data-overview-detail]')].every(detail => !detail.open)).toBe(true);
    expect(document.activeElement.closest('[data-overview-detail]')).toBeNull();
  });

  it('does not restore focus into a child of a closed ancestor, even when the child stays expanded', () => {
    const dto = summary(); document.body.innerHTML = summaryMarkup(ctx, dto, 'UTC');
    const root = document.body;
    root.querySelector('[data-overview-detail="humidity"]').open = true;
    root.querySelector('[data-overview-detail="humidity"] > summary').focus();
    const restore = preserveDetails(root);
    root.innerHTML = summaryMarkup(ctx, dto, 'UTC'); restore(root);
    expect(root.querySelector('[data-overview-detail="history"]').open).toBe(false);
    expect(root.querySelector('[data-overview-detail="humidity"]').open).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it('paints cards, targets, latest probes and cameras before acquiring one history read for both means', async () => {
    const pending = deferred(); summaryRead = () => pending.promise;
    await loadOverview(ctx);
    expect(reads()).toHaveLength(0);
    expect(document.querySelector('.overview-camera')).not.toBeNull();
    expect(document.querySelector('.overview-targets')).not.toBeNull();
    const slot = slots()[0];
    expect(slot.textContent).toContain('24 hrs Temperature Mean');
    expect(slot.textContent).toContain('24 hrs Humidity Mean');
    expect(slot.textContent).not.toMatch(/84|99%|Live probe/);
    const disclosure = document.querySelector('.overview-probe-disclosure'); disclosure.open = true;
    const camera = document.querySelector('[data-evidence-original]'); camera.focus();
    const card = document.querySelector('.overview-card');
    await frames();
    expect(reads()).toHaveLength(1);
    expect(Object.fromEntries(new URL(reads()[0][0], 'http://local').searchParams)).toEqual({ terrarium: 'arbitrary-a', selection: KEY });
    pending.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.overview-card')).toBe(card);
    expect(document.querySelector('.overview-probe-disclosure')).toBe(disclosure);
    expect(disclosure.open).toBe(true); expect(document.activeElement).toBe(camera);
    expect(slot.querySelector('[data-summary-metric="temperature"] dd').textContent).toBe('24°C');
    expect(slot.textContent).toContain('2 of 3 selected probes contributing · 50% selected probe-time coverage');
    expect(slot.textContent).toContain('1 of 3 selected probes contributing · 8.3% selected probe-time coverage');
    expect(slot.textContent).toContain('Different probes may cover different hours');
    expect(slot.textContent).toContain('lowest 20°C (Upper ledge); highest 28°C (Lower ledge)');
    expect(slot.querySelector('details').open).toBe(false);
    expect(slot.textContent).not.toContain('Live probe');
    expect(disclosure.textContent).toContain('Live probe');
  });

  it('converts the mean and both probe-mean extrema, while null remains unavailable instead of zero', async () => {
    ctx.deps.convertTempC = value => value * 1.8 + 32; ctx.deps.temperatureUnitLabel = () => '°F';
    const dto = summary(); dto.metrics.humidity = metric(items[0], [null, null, null], [0, 0, 0], '%RH');
    summaryRead = () => response(dto);
    await loadOverview(ctx); await frames();
    expect(slots()[0].querySelector('[data-summary-metric="temperature"] dd').textContent).toBe('75.2°F');
    expect(slots()[0].textContent).toContain('lowest 68°F (Upper ledge); highest 82.4°F (Lower ledge)');
    expect(slots()[0].querySelector('[data-summary-metric="humidity"] dd').textContent).toBe('Unavailable');
    expect(slots()[0].textContent).toContain('0 of 3 selected probes contributing');
  });

  it.each([
    ['full support', DAY, '100%', 'available'],
    ['nearly full support', DAY - 1, '>99.9%', 'partial'],
    ['tiny nonzero support', 1, '<0.1%', 'partial'],
    ['no support', 0, '0%', 'unavailable'],
    ['ordinary partial support', DAY * 0.12345, '12.3%', 'partial']
  ])('preserves coverage boundaries for %s without changing metric values, support or availability', async (_, support, displayed, status) => {
    const dto = summary(); dto.status = status;
    dto.reason = status === 'available' ? null : status === 'unavailable' ? 'no_supported_data' : 'insufficient_support';
    dto.metrics.temperature = metric(items[0], support ? [24.56, 24.56, 24.56] : [null, null, null], [support, support, support], 'C');
    dto.metrics.humidity = metric(items[0], support ? [65.26, 65.26, 65.26] : [null, null, null], [support, support, support], '%RH');
    const original = JSON.stringify(dto);
    summaryRead = () => response(dto); await loadOverview(ctx); await frames();
    const slot = slots()[0];
    expect(slot.dataset.summaryState).toBe(status);
    for (const name of ['temperature', 'humidity']) {
      const metricElement = slot.querySelector(`[data-summary-metric="${name}"]`);
      expect(slot.querySelector(`[data-overview-detail="${name}"]`).textContent).toContain(`${displayed} selected probe-time coverage`);
      expect(metricElement.querySelector('dd').textContent).toBe(support ? name === 'temperature' ? '24.6°C' : '65.3% RH' : 'Unavailable');
      expect(dto.metrics[name].status).toBe(status);
      expect(dto.metrics[name].supported_ms).toBe(3 * support);
    }
    for (const probe of slot.querySelectorAll('details li')) expect(probe.textContent).toContain(`${displayed} coverage`);
    if (support > 0 && support < DAY) {
      expect(slot.textContent).toContain('Partial history');
      expect(slot.textContent).not.toContain('· 100%');
      expect(slot.textContent).not.toContain('· 0%');
    }
    expect(JSON.stringify(dto)).toBe(original);
  });

  it.each([null, undefined, NaN, Infinity, -1, 101])('never formats unknown or invalid coverage as zero: %s', invalidCoverage => {
    const dto = summary();
    for (const name of ['temperature', 'humidity']) {
      dto.metrics[name].coverage_pct = invalidCoverage;
      dto.metrics[name].contributors.forEach(probe => { probe.coverage_pct = invalidCoverage; });
    }
    // Publication rejects malformed DTOs elsewhere. The presentation helper still guards its
    // numeric inputs instead of coercing null to 0 when exercised directly.
    document.body.innerHTML = summaryMarkup(ctx, dto, 'UTC');
    for (const metricElement of document.querySelectorAll('[data-overview-detail="temperature"], [data-overview-detail="humidity"]')) {
      expect(metricElement.textContent).toContain('Selected probe-time coverage unavailable');
    }
    for (const probe of document.querySelectorAll('details li')) expect(probe.textContent).toContain('Coverage unavailable');
    expect(document.body.textContent).not.toMatch(/0% coverage|NaN|Infinity|undefined|null/);
  });

  it('keeps named mode latest, and old-server mean mode explicitly unavailable without using the legacy mean', async () => {
    delete items[0].sensors.overview.summary_key;
    const named = enclosure('named'); named.sensors.overview = { mode: 'named', probe: named.sensors.probes[0], status: 'fresh' };
    items.push(named);
    await loadOverview(ctx); await frames();
    expect(reads()).toHaveLength(0);
    expect(slots()[0].textContent).toContain('24-hour summary unavailable');
    expect(slots()[0].textContent).not.toMatch(/84|99%|Live probe/);
    expect(document.querySelector('[data-enclosure="named"] .overview-probe').textContent).toContain('28°C');
  });

  it('contains one failed summary without exposing response text or disrupting another enclosure', async () => {
    items.push(meanItem('other'));
    summaryRead = url => url.includes('terrarium=other') ? response(summary(items[1]))
      : { ok: false, status: 503, json: () => { throw Error('<script>private backend text</script>'); } };
    await loadOverview(ctx); await frames();
    expect(slots()[0].dataset.summaryState).toBe('unavailable');
    expect(slots()[1].dataset.summaryState).toBe('partial');
    expect(document.querySelectorAll('.overview-camera')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/private backend|<script>/);
    expect(slots()[0].querySelector('[data-summary-retry]').hidden).toBe(false);
  });

  it('keeps unavailable historical support and offline latest-source health separate, without a legacy mean fallback', async () => {
    items[0].sensors.status = 'unavailable'; items[0].sensors.live_basis = 'offline';
    const dto = summary(); dto.status = 'unavailable'; dto.source = 'unavailable';
    dto.metrics.temperature = metric(items[0], [null, null, null], [0, 0, 0], 'C');
    dto.metrics.humidity = metric(items[0], [null, null, null], [0, 0, 0], '%RH');
    summaryRead = () => response(dto); await loadOverview(ctx); await frames();
    expect([...slots()[0].querySelectorAll('dd')].map(dd => dd.textContent)).toEqual(['Unavailable', 'Unavailable']);
    expect(slots()[0].textContent).toContain('Historical source unavailable');
    expect(slots()[0].textContent).not.toMatch(/84|99%|Live probe/);
    expect(document.querySelector('.overview-sensors h4').textContent).toContain('Unavailable');
    expect(document.querySelector('.overview-probe-disclosure').textContent).toContain('Sensors offline');
  });

  it('retries only the captured enclosure/key, without rebuilding the card or removing focused retry', async () => {
    bindOverview(ctx); summaryRead = () => response({}, 503);
    await loadOverview(ctx); await frames();
    const card = document.querySelector('.overview-card'), button = slots()[0].querySelector('[data-summary-retry]');
    summaryRead = () => response(summary()); button.focus(); button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(2); expect(reads()[0][0]).toBe(reads()[1][0]);
    expect(document.querySelector('.overview-card')).toBe(card); expect(document.activeElement).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(ctx.deps.fetch.mock.calls.every(([, options]) => !options.method || options.method === 'GET')).toBe(true);
  });

  it('requires a fleet refresh on selection conflict instead of retrying a revoked key', async () => {
    summaryRead = () => response({ error: { code: 'untrusted text' } }, 409);
    await loadOverview(ctx); await frames();
    expect(slots()[0].textContent).toContain('saved selection changed');
    expect(slots()[0].querySelector('[data-summary-retry]').hidden).toBe(true);
    expect(slots()[0].textContent).not.toContain('untrusted text');
  });

  it('announces a new failure once, not every fleet checked timestamp', async () => {
    summaryRead = () => response({}, 503);
    await loadOverview(ctx); await frames();
    expect(slots()[0].querySelector('[data-summary-announcement]').textContent).toContain('unavailable');
    await loadOverview(ctx, { background: true }); await frames();
    expect(slots()[0].querySelector('[data-summary-announcement]').textContent).toBe('');
  });

  it.each([true, false])('hiding a published fleet cancels active and queued summaries (background: %s)', async background => {
    items = Array.from({ length: 6 }, (_, i) => meanItem(`garden-${i}`));
    const held = deferred();
    summaryRead = () => ({ ok: true, json: () => held.promise });
    await loadOverview(ctx, { background });
    await frames();
    expect(reads()).toHaveLength(3);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    held.resolve(summary(items[0]));
    await frames();
    expect(reads()).toHaveLength(3);
    expect(reads().every(([, options]) => options.signal.aborted)).toBe(true);
    expect(slots().every(slot => slot.getAttribute('aria-busy') === 'false')).toBe(true);
    hidden.mockReturnValue(false);
    summaryRead = url => response(summary(items.find(item => url.includes(item.terrarium.id))));
    await loadOverview(ctx, { background: true });
    await frames();
    expect(slots().every(slot => slot.dataset.summaryState === 'partial')).toBe(true);
  });

  it('bounds actual in-flight bodies to three and terminates pending UI at the absolute deadline', async () => {
    items = Array.from({ length: 5 }, (_, i) => meanItem(`enclosure-${i}`));
    const held = deferred(); summaryRead = () => ({ ok: true, json: () => held.promise });
    await loadOverview(ctx); await frames(); expect(reads()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(30001);
    expect(reads()).toHaveLength(3);
    for (const slot of slots()) { expect(slot.dataset.summaryState).toBe('unavailable'); expect(slot.textContent).toContain('timed out'); }
    expect(reads().every(([, options]) => options.signal.aborted)).toBe(true);
    held.resolve(summary(items[0])); await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(3);
    expect(slots().every(slot => slot.querySelector('dd').textContent === 'Unavailable')).toBe(true);
  });

  it('times out a fetch that ignores cancellation and never publishes its later body', async () => {
    const held = deferred(); summaryRead = () => held.promise;
    await loadOverview(ctx); await frames(); await vi.advanceTimersByTimeAsync(30001);
    held.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
    expect(slots()[0].querySelector('dd').textContent).toBe('Unavailable');
    expect(slots()[0].textContent).toContain('timed out');
  });

  it('holds all three slots until non-success body disposal actually settles, independently of error UI and deadlines', async () => {
    const unused = Array.from({ length: 3 }, () => unusedResponse());
    items = Array.from({ length: 4 }, (_, i) => meanItem(`failed-${i}`));
    summaryRead = () => unused[reads().length - 1].response;
    await loadOverview(ctx); await frames();
    expect(reads()).toHaveLength(3);
    for (const [index, result] of unused.entries()) {
      expect(result.response.body.cancel).toHaveBeenCalledOnce();
      expect(result.response.json).not.toHaveBeenCalled();
      expect(slots()[index].dataset.summaryState).toBe('unavailable');
      expect(slots()[index].getAttribute('aria-busy')).toBe('false');
    }
    await vi.advanceTimersByTimeAsync(30001);
    expect(reads()).toHaveLength(3);
    expect(slots().every(slot => slot.dataset.summaryState === 'unavailable')).toBe(true);
    expect(reads().every(([, options]) => options.signal.aborted)).toBe(true);
    items = [meanItem('fresh-after-timeout')]; summaryRead = () => response(summary(items[0]));
    await loadOverview(ctx); await frames();
    expect(reads()).toHaveLength(3); // UI deadlines did not free the three held disposals.
    unused[0].disposal.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(4);
    expect(new URL(reads()[3][0], 'http://local').searchParams.get('terrarium')).toBe('fresh-after-timeout');
    expect(slots()[0].dataset.summaryState).toBe('partial');
    unused[1].disposal.resolve(); unused[2].disposal.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(4);
  });

  it('disposes headers arriving after timeout and retains capacity until the late bodies finish cancelling', async () => {
    const headers = Array.from({ length: 3 }, () => deferred());
    const unused = Array.from({ length: 3 }, () => unusedResponse(200));
    items = Array.from({ length: 3 }, (_, i) => meanItem(`late-${i}`));
    summaryRead = () => headers[reads().length - 1].promise;
    await loadOverview(ctx); await frames(); const oldSlots = slots();
    await vi.advanceTimersByTimeAsync(30001);
    for (const slot of oldSlots) expect(slot.textContent).toContain('timed out');
    items = [meanItem('new-window')]; summaryRead = () => response(summary(items[0]));
    await loadOverview(ctx); await frames(); expect(reads()).toHaveLength(3);
    headers.forEach((held, index) => held.resolve(unused[index].response));
    await vi.advanceTimersByTimeAsync(0);
    for (const result of unused) {
      expect(result.response.body.cancel).toHaveBeenCalledOnce();
      expect(result.response.json).not.toHaveBeenCalled();
    }
    expect(reads()).toHaveLength(3);
    expect(oldSlots.every(slot => !slot.textContent.includes('24°C'))).toBe(true);
    unused[1].disposal.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(4); expect(slots()[0].dataset.summaryState).toBe('partial');
    expect(oldSlots.every(slot => !slot.textContent.includes('24°C'))).toBe(true);
    unused[0].disposal.resolve(); unused[2].disposal.resolve(); await vi.advanceTimersByTimeAsync(0);
  });

  it.each(['tab exit', 'scope change'])('keeps new-page work bounded after %s with late unused headers, and resumes on actual completion', async change => {
    const headers = Array.from({ length: 3 }, () => deferred());
    const unused = Array.from({ length: 3 }, () => unusedResponse(200));
    items = Array.from({ length: 3 }, (_, i) => meanItem(`old-${i}`));
    summaryRead = () => headers[reads().length - 1].promise;
    await loadOverview(ctx); await frames(); const oldSlots = slots();
    invalidateEvidenceViews(ctx, { scopeChanged: change === 'scope change' });
    if (change === 'scope change') ctx.state.activeTerrarium = 'new-scope';
    expect(reads().every(([, options]) => options.signal.aborted)).toBe(true);
    items = [meanItem('new-a'), meanItem('new-b')];
    const currentBody = deferred();
    summaryRead = url => new URL(url, 'http://local').searchParams.get('terrarium') === 'new-a'
      ? { ok: true, json: () => currentBody.promise } : response(summary(items[1]));
    await loadOverview(ctx); await frames(); expect(reads()).toHaveLength(3);
    headers.forEach((held, index) => held.resolve(unused[index].response));
    await vi.advanceTimersByTimeAsync(0);
    expect(unused.every(result => result.response.body.cancel.mock.calls.length === 1)).toBe(true);
    expect(reads()).toHaveLength(3);
    unused[0].disposal.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(4); // Two unused bodies plus new-a's started JSON body occupy all slots.
    currentBody.resolve(summary(items[0])); await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(5); // Legitimate body completion frees capacity for new-b.
    expect(slots().every(slot => slot.dataset.summaryState === 'partial')).toBe(true);
    unused[1].disposal.reject(new Error('<private>foreign disposal failure</private>'));
    unused[2].disposal.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(document.body.textContent).not.toContain('foreign disposal failure');
    expect(slots().every(slot => slot.dataset.summaryState === 'partial')).toBe(true);
    expect(oldSlots.every(slot => !slot.textContent.includes('24°C'))).toBe(true);
    expect(unused.every(result => result.response.json.mock.calls.length === 0)).toBe(true);
  });

  it('settles changed-selection UI before held disposal and sanitizes disposal rejection without altering recovery', async () => {
    const headers = deferred(), unused = unusedResponse(200);
    summaryRead = () => headers.promise;
    await loadOverview(ctx); await frames();
    items[0].sensors.overview.summary_key = NEXT_KEY; slots()[0].dataset.summaryKey = NEXT_KEY;
    headers.resolve(unused.response); await vi.advanceTimersByTimeAsync(0);
    expect(unused.response.body.cancel).toHaveBeenCalledOnce();
    expect(slots()[0].dataset.summaryState).toBe('unavailable');
    expect(slots()[0].getAttribute('aria-busy')).toBe('false');
    await vi.advanceTimersByTimeAsync(30001);
    expect(slots()[0].dataset.summaryState).toBe('unavailable');
    unused.disposal.reject(new Error('private cancellation detail')); await vi.advanceTimersByTimeAsync(0);
    expect(document.body.textContent).not.toContain('private cancellation detail');
    expect(unused.response.json).not.toHaveBeenCalled();
  });

  it('does not turn a selection conflict into a generic retry when unused-body cancellation rejects', async () => {
    const unused = unusedResponse(409); summaryRead = () => unused.response;
    await loadOverview(ctx); await frames();
    expect(slots()[0].textContent).toContain('saved selection changed');
    expect(slots()[0].querySelector('[data-summary-retry]').hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(30001);
    expect(reads()[0][1].signal.aborted).toBe(true);
    expect(slots()[0].textContent).toContain('saved selection changed');
    expect(slots()[0].querySelector('[data-summary-retry]').hidden).toBe(true);
    unused.disposal.reject(new Error('private disposal detail')); await vi.advanceTimersByTimeAsync(0);
    expect(slots()[0].textContent).toContain('saved selection changed');
    expect(slots()[0].querySelector('[data-summary-retry]').hidden).toBe(true);
    expect(document.body.textContent).not.toContain('private disposal detail');
  });

  it.each(['tab exit', 'reset/restore epoch', 'removed card', 'saved configuration'])('fences a held response body after %s', async reason => {
    const held = deferred(); summaryRead = () => ({ ok: true, json: () => held.promise });
    ctx.state.currentConfigTerrarium = 'arbitrary-a'; ctx.state.currentConfig = { overviewSensor: { mode: 'mean' } };
    await loadOverview(ctx); await frames(); const oldSlot = slots()[0];
    if (reason === 'tab exit') invalidateEvidenceViews(ctx, { scopeChanged: false });
    else if (reason === 'reset/restore epoch') invalidateEvidenceViews(ctx);
    else if (reason === 'removed card') oldSlot.closest('.overview-card').remove();
    else ctx.state.currentConfig.overviewSensor = { mode: 'named' };
    await vi.advanceTimersByTimeAsync(0);
    held.resolve(summary()); await vi.advanceTimersByTimeAsync(0);
    expect(oldSlot.textContent).not.toContain('24°C');
    if (reason !== 'saved configuration') expect(reads()[0][1].signal.aborted).toBe(true);
  });

  it('rejects late A → B → A work even when scope names and the first key are reused', async () => {
    const held = deferred(); summaryRead = () => ({ ok: true, json: () => held.promise });
    await loadOverview(ctx); await frames();
    invalidateEvidenceViews(ctx); ctx.state.activeTerrarium = 'b'; invalidateEvidenceViews(ctx); ctx.state.activeTerrarium = 'arbitrary-a';
    items = [meanItem('arbitrary-a', NEXT_KEY)]; summaryRead = () => response(summary(items[0]));
    await loadOverview(ctx); await frames(); const current = slots()[0];
    held.resolve(summary(meanItem())); await vi.advanceTimersByTimeAsync(0);
    expect(current.dataset.summaryKey).toBe(NEXT_KEY); expect(current.dataset.summaryState).toBe('partial');
    expect(current.querySelector('[data-summary-metric="temperature"] dd').textContent).toBe('24°C');
  });

  it('fences a response when the current fleet selection key changes without replacing the slot', async () => {
    const held = deferred(); summaryRead = () => ({ ok: true, json: () => held.promise });
    await loadOverview(ctx); await frames();
    const previous = summary(); items[0].sensors.overview.summary_key = NEXT_KEY;
    slots()[0].dataset.summaryKey = NEXT_KEY;
    held.resolve(previous); await vi.advanceTimersByTimeAsync(0);
    expect(slots()[0].querySelector('dd').textContent).toBe('Unavailable');
    expect(slots()[0].dataset.summaryState).toBe('unavailable');
  });

  it('resumes unfinished retained cards on append and preserves already finished summary slots', async () => {
    const held = deferred(); summaryRead = () => ({ ok: true, json: () => held.promise }); nextCursor = 'next';
    await loadOverview(ctx); await frames(); const retained = document.querySelector('.overview-card');
    items = [meanItem('next-enclosure')]; nextCursor = null;
    summaryRead = url => response(summary(meanItem(new URL(url, 'http://local').searchParams.get('terrarium'))));
    await loadOverview(ctx, { append: true }); await frames();
    expect(reads()).toHaveLength(3); expect(document.querySelector('.overview-card')).toBe(retained);
    expect(slots().every(slot => slot.dataset.summaryState === 'partial')).toBe(true);
    held.resolve(summary()); await vi.advanceTimersByTimeAsync(0);
    const finished = slots()[0]; ctx.state.overviewView.cursor = 'last'; items = [];
    await loadOverview(ctx, { append: true }); await frames();
    expect(reads()).toHaveLength(3); expect(slots()[0]).toBe(finished);
  });

  it('cancels retained summaries on hide while Load more is still reading its page', async () => {
    items = Array.from({ length: 6 }, (_, i) => meanItem(`garden-${i}`));
    nextCursor = 'next';
    await loadOverview(ctx);
    const held = deferred();
    const more = deferred();
    ctx.deps.fetch.mockImplementation(url => url.startsWith('/api/overview/sensor-summary?') ? held.promise : more.promise);
    const appended = loadOverview(ctx, { append: true });
    await frames();
    expect(reads()).toHaveLength(3);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    held.resolve(response(summary(items[0])));
    await frames();
    expect(reads()).toHaveLength(3);
    expect(reads().every(([, options]) => options.signal.aborted)).toBe(true);
    expect(ctx.state.overviewView.busy).toBe(true);
    hidden.mockReturnValue(false);
    ctx.deps.fetch.mockImplementation(url => response(summary(meanItem(new URL(url, 'http://local').searchParams.get('terrarium')))));
    more.resolve(response({ scope: 'real', timezone: 'UTC', items: [meanItem('last')], next_cursor: null }));
    await appended;
    await frames();
    expect(slots()).toHaveLength(7);
    expect(slots().every(slot => slot.dataset.summaryState === 'partial')).toBe(true);
  });

  it('also resumes retained pending slots when the appended fleet page fails', async () => {
    const held = deferred(); summaryRead = () => held.promise; nextCursor = 'next';
    await loadOverview(ctx); await frames();
    summaryRead = () => response(summary());
    ctx.deps.fetch.mockImplementation(url => url.startsWith('/api/overview/sensor-summary?') ? summaryRead(url) : response({}, 503));
    await loadOverview(ctx, { append: true });
    expect(slots()[0].querySelector('dd').textContent).toBe('Loading…');
    expect(slots()[0].textContent).not.toContain('Unavailable');
    await frames();
    expect(slots()[0].dataset.summaryState).toBe('partial'); expect(reads()).toHaveLength(2);
    held.resolve(response(summary())); await vi.advanceTimersByTimeAsync(0);
  });

  it('retains the actual cached calculation window and announces meaningful changes, not checked/window timestamps', async () => {
    await loadOverview(ctx); await frames();
    expect(slots()[0].querySelector('[data-summary-announcement]').textContent).toContain('updated');
    await loadOverview(ctx, { background: true }); await frames();
    expect(slots()[0].querySelector('[data-summary-announcement]').textContent).toBe('');
    expect([...slots()[0].querySelectorAll('time')].map(time => time.dateTime)).toEqual(['2026-07-09T12:00:00Z', '2026-07-10T12:00:00Z']);
    const changed = summary(); changed.metrics.temperature = metric(items[0], [22, 30, null], [DAY, DAY / 2, 0], 'C');
    summaryRead = () => response(changed); await loadOverview(ctx, { background: true }); await frames();
    expect(slots()[0].querySelector('[data-summary-announcement]').textContent).toContain('updated');
  });
});

describe('summary DTO publication boundary', () => {
  it.each([
    ['contract version', dto => { dto.contract_version = 'old'; }],
    ['method', dto => { dto.method = 'sample_average'; }],
    ['enclosure', dto => { dto.terrarium_id = 'foreign'; }],
    ['selection key', dto => { dto.selection_key = NEXT_KEY; }],
    ['window duration', dto => { dto.window.duration_ms = DAY - 1; }],
    ['window bounds', dto => { dto.window.end_at = '2026-07-11T12:00:00Z'; }],
    ['unzoned window', dto => { dto.window.start_at = '2026-07-09T12:00:00'; }],
    ['status', dto => { dto.status = 'available'; }],
    ['source', dto => { dto.source = '<img src=x onerror=alert(1)>'; }],
    ['foreign Demo source', dto => { dto.source = 'demo_session_cache'; }],
    ['unit', dto => { dto.metrics.temperature.unit = 'F'; }],
    ['expected count', dto => { dto.metrics.temperature.expected = 2; }],
    ['contributor count', dto => { dto.metrics.temperature.count = 3; }],
    ['non-finite value', dto => { dto.metrics.temperature.value = Infinity; }],
    ['null supported value', dto => { dto.metrics.temperature.contributors[0].value = null; }],
    ['null aggregate', dto => { dto.metrics.temperature.value = null; }],
    ['physical bounds', dto => { dto.metrics.temperature.max = 100; }],
    ['extrema identity', dto => { dto.metrics.temperature.min_probe.label = 'Unknown'; }],
    ['coverage', dto => { dto.metrics.temperature.coverage_pct = 100; }],
    ['duration support', dto => { dto.metrics.temperature.supported_ms = DAY * 4; }],
    ['ambiguous probe', dto => { dto.metrics.temperature.contributors[1].label = 'Upper ledge'; }],
    ['excluded identity', dto => { dto.metrics.temperature.excluded[0].terrarium = 'foreign'; }],
    ['humidity prevents partial publication', dto => { dto.metrics.humidity = null; }]
  ])('fails closed for invalid %s without publishing either metric', async (_, mutate) => {
    const dto = summary(); mutate(dto); summaryRead = () => response(dto);
    await loadOverview(ctx); await frames();
    expect(slots()[0].dataset.summaryState).toBe('unavailable');
    expect([...slots()[0].querySelectorAll('dd')].map(dd => dd.textContent)).toEqual(['Unavailable', 'Unavailable']);
    expect(slots()[0].textContent).not.toMatch(/onerror|foreign|sample_average/);
  });

  it.each(['server_sensor_authority', 'pi_sensor_history', 'restored_sensor_cache', 'demo_session_cache'])('labels the allowlisted %s provenance', async source => {
    const dto = summary(); dto.source = source; ctx.state.demoModeActive = source === 'demo_session_cache';
    summaryRead = () => response(dto); await loadOverview(ctx); await frames();
    expect(slots()[0].dataset.summaryState).toBe('partial');
    expect(slots()[0].querySelector('.overview-mean-period').textContent).toMatch(/Recorded server|Pi sensor|Restored sensor cache|Synthetic Demo/);
  });

  it('accepts a source-unavailable DTO only as unavailable, never as latest-reading fallback', () => {
    const item = meanItem(), dto = summary(item), selection = summarySelection(item.sensors.overview, item.terrarium.id);
    dto.metrics.temperature = metric(item, [null, null, null], [0, 0, 0], 'C');
    dto.metrics.humidity = metric(item, [null, null, null], [0, 0, 0], '%RH'); dto.status = 'unavailable'; dto.source = 'unavailable';
    expect(validateSensorSummary(dto, selection)).toBe(dto);
  });

  it('accepts unrounded tied extrema even when equal-probe averaging has floating-point residue', () => {
    const item = meanItem(), dto = summary(item), selection = summarySelection(item.sensors.overview, item.terrarium.id);
    dto.metrics.temperature = metric(item, [0.1, 0.1, 0.1], [DAY, DAY, DAY], 'C');
    expect(dto.metrics.temperature.value).not.toBe(dto.metrics.temperature.max);
    expect(validateSensorSummary(dto, selection)).toBe(dto);
  });
});
