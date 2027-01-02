import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindOverview, loadOverview, overviewCard } from '../../public/app/features/overview/index.js';
import { stopLiveCameraFeeds } from '../../public/app/features/overview/index.js';
import { scheduleMonitorFromGrid, syncLiveMonitorMode } from '../../public/app/features/overview/live-camera.js';
import { stopOverviewLivePoll } from '../../public/app/features/overview/live-poll.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { evidenceFixture, enclosure, response, stamp } from './evidence-fixture.js';

const page = items => ({ scope: 'installation', checked_at: stamp, timezone: 'UTC', items, next_cursor: null });

function cameraItem(id = 'arbitrary-a', overrides = {}) {
  const item = enclosure(id);
  item.terrarium.has_camera = true;
  item.terrarium.has_live_camera = true;
  return { ...item, ...overrides };
}

const okFrame = () => ({ ok: true, status: 200, blob: async () => new Blob(['frame'], { type: 'image/jpeg' }) });
const errFrame = (code, status) => ({ ok: false, status, json: async () => ({ code, status: 'unavailable' }) });
const contexts = new Set();
const historicalItem = () => {
  const item = cameraItem();
  item.sensors.overview = { mode: 'mean', summary_key: 'a'.repeat(64), mean_probes: [{ terrarium: item.terrarium.id, label: 'Upper ledge' }] };
  return item;
};
function historicalSummary(item) {
  const pair = item.sensors.overview.mean_probes[0], day = 86400000;
  const metric = (value, unit) => ({ value, unit, status: 'available', count: 1, expected: 1,
    supported_ms: day, expected_ms: day, coverage_pct: 100, min: value, max: value, min_probe: pair, max_probe: pair,
    contributors: [{ ...pair, value, supported_ms: day, coverage_pct: 100, reason: null }], excluded: [] });
  return { contract_version: 'overview-sensor-summary-v1', terrarium_id: item.terrarium.id, selection_key: item.sensors.overview.summary_key,
    method: 'equal_probe_supported_time_means', status: 'available', source: 'server_sensor_authority',
    window: { start_at: '2026-07-09T12:00:00Z', end_at: stamp, duration_ms: day },
    metrics: { temperature: metric(28, 'C'), humidity: metric(67, '%RH') } };
}

function liveFixture({ items = [cameraItem()], live = okFrame, role = 'owner', isIdle = () => false, intervalMs = 8 } = {}) {
  stopLiveCameraFeeds();
  const ctx = evidenceFixture();
  contexts.add(ctx);
  ctx.actions.stopLiveCameraFeeds = stopLiveCameraFeeds;
  ctx.deps.stopLiveCameraFeeds = stopLiveCameraFeeds;
  let liveCalls = 0;
  const fetchMock = vi.fn(async (url, init = {}) => {
    const target = String(url);
    if (target.startsWith('/api/overview')) return response(page(items));
    if (target.includes('/api/cameras/') && target.includes('/live')) {
      liveCalls += 1;
      if (init.signal?.aborted) {
        throw new DOMException('The user aborted a request.', 'AbortError');
      }
      return new Promise((resolve, reject) => {
        if (init.signal) {
          init.signal.addEventListener('abort', () => {
            reject(new DOMException('The user aborted a request.', 'AbortError'));
          });
        }
        Promise.resolve(live({ url: target, call: liveCalls, signal: init.signal }))
          .then(resolve, reject);
      });
    }
    return response({});
  });
  fetchMock.liveCalls = () => liveCalls;
  fetchMock.liveUrls = () => fetchMock.mock.calls
    .map(([u]) => String(u))
    .filter(u => u.includes('/api/cameras/') && u.includes('/live'));
  ctx.deps.fetch = fetchMock;
  ctx.deps.currentRole = vi.fn(() => role);
  ctx.deps.isIdle = isIdle;
  ctx.deps.liveFrameIntervalMs = intervalMs;
  return ctx;
}

const $ = selector => document.querySelector(selector);
const cardFor = id => document.querySelector(`.overview-card[data-enclosure="${id}"]`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let originalCreate;
let originalRevoke;

beforeEach(() => {
  vi.stubGlobal('Image', class { async decode() {} });
  originalCreate = URL.createObjectURL;
  originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:frame');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  stopLiveCameraFeeds();
  // Clear module-level monitor/fallback state so one test's failed tile cannot leak into the next.
  syncLiveMonitorMode(false);
  stopOverviewLivePoll();
  // Retire deferred Overview paint frames as well as live feeds before jsdom's next fixture.
  for (const ctx of contexts) invalidateEvidenceViews(ctx, { scopeChanged: false });
  contexts.clear();
  vi.useRealTimers();
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  document.body.classList.remove('modal-open');
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function activate(ctx) {
  bindOverview(ctx);
  await loadOverview(ctx);
  cardFor('arbitrary-a').querySelector('[data-overview-live]').click();
}

describe('overview live camera — no autoplay', () => {
  it('makes zero requests to the live endpoint before activation and shows the saved snapshot', async () => {
    const ctx = liveFixture();
    bindOverview(ctx);
    await loadOverview(ctx);

    expect(ctx.deps.fetch.liveCalls()).toBe(0);
    const card = cardFor('arbitrary-a');
    expect(card.querySelector('[data-overview-live-frame]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
    expect(card.querySelector('[data-overview-live-badge]').hidden).toBe(true);
    const toggle = card.querySelector('[data-overview-live]');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toBe('Play live view');
    expect(toggle.getAttribute('aria-label')).toContain('Play live view');
    expect(toggle.closest('.overview-camera-media')).not.toBeNull();
    expect(toggle.closest('.evidence-image-button')).toBeNull();
    expect(toggle.querySelector('.ph-play')).not.toBeNull();
    expect(toggle.querySelector('.visually-hidden').textContent).toBe('Play live view');
    expect(card.textContent).not.toContain('Go live');
  });

  it('only offers the live control when a live camera is configured', () => {
    const ctx = liveFixture();
    const item = cameraItem();
    item.terrarium.has_live_camera = false;
    const html = overviewCard(ctx, item, 'UTC');
    expect(html).not.toContain('overview-live-bar');
    expect(html).not.toContain('<span class="visually-hidden">Play live view</span></button>');
  });

  it('offers Play live view for a configured live camera even when the FTP has_camera flag is false', () => {
    const ctx = liveFixture();
    const item = cameraItem();
    item.terrarium.has_camera = false;
    item.terrarium.has_live_camera = true;
    const html = overviewCard(ctx, item, 'UTC');
    expect(html).toContain('overview-live-bar');
    expect(html).toContain('<span class="visually-hidden">Play live view</span></button>');
  });

  it('renders no Owner settings shortcut for a non-Owner session', () => {
    const ctx = liveFixture({ role: 'keeper' });
    const html = overviewCard(ctx, cameraItem(), 'UTC');
    expect(html).toContain('overview-live-bar');
    expect(html).toContain('<span class="visually-hidden">Play live view</span></button>');
    expect(html).not.toContain('data-overview-live-settings');
  });

  it('never offers the live control in Demo scope', () => {
    const demoMode = liveFixture();
    demoMode.state.demoModeActive = true;
    expect(overviewCard(demoMode, cameraItem(), 'UTC')).not.toContain('overview-live-bar');

    const demoRole = liveFixture({ role: 'demo' });
    expect(overviewCard(demoRole, cameraItem(), 'UTC')).not.toContain('overview-live-bar');

    expect(overviewCard(demoMode, cameraItem('demo-arcadia'), 'UTC')).not.toContain('overview-live-bar');
  });

  it('offers live controls for configured real enclosures regardless of their ID prefix', () => {
    expect(overviewCard(liveFixture(), cameraItem('demo-arcadia'), 'UTC')).toContain('overview-live-bar');
  });
});

describe('overview live camera — activate and stop', () => {
  it('keeps focus on one native control as play becomes text-only Stop in the Camera heading during the pending first frame', async () => {
    let release;
    const ctx = liveFixture({ intervalMs: 60000, live: () => new Promise(resolve => { release = resolve; }) });
    bindOverview(ctx);
    await loadOverview(ctx);
    const card = cardFor('arbitrary-a');
    const toggle = card.querySelector('[data-overview-live]');
    toggle.focus();
    toggle.click();
    expect(document.activeElement).toBe(toggle);
    expect(toggle.textContent).toBe('Stop');
    expect(toggle.closest('.overview-camera-media')).toBeNull();
    expect(toggle.closest('.overview-live-actions')).not.toBeNull();
    expect(toggle.closest('.overview-camera-heading')).not.toBeNull();
    expect(toggle.querySelector('.icon')).toBeNull();
    expect(card.querySelector('.overview-live-controls')).toBeNull();
    expect(card.querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
    expect(card.querySelector('[data-overview-live-frame]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-live-status]').textContent).toBe('Starting live view…');
    expect(ctx.actions.openImageLightbox).not.toHaveBeenCalled();
    release(okFrame());
    await vi.waitFor(() => expect(card.querySelector('[data-overview-live-badge]').hidden).toBe(false));
    expect(document.activeElement).toBe(toggle);
    expect(card.querySelector('.overview-camera-media [data-overview-live]')).toBeNull();
    toggle.click();
    expect(document.activeElement).toBe(toggle);
    expect(toggle.closest('.overview-camera-media')).not.toBeNull();
    expect(toggle.getAttribute('aria-label')).toBe('Play live view for Enclosure arbitrary-a');
  });

  it('restores focused play after a failed first frame without opening the original photo', async () => {
    const ctx = liveFixture({ live: () => errFrame('CAMERA_CERTIFICATE_CHANGED', 502) });
    bindOverview(ctx);
    await loadOverview(ctx);
    const card = cardFor('arbitrary-a'), toggle = card.querySelector('[data-overview-live]');
    toggle.focus(); toggle.click();
    await vi.waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'));
    expect(document.activeElement).toBe(toggle);
    expect(toggle.closest('.overview-camera-media')).not.toBeNull();
    expect(card.querySelector('[data-overview-live-settings]').hidden).toBe(false);
    expect(ctx.actions.openImageLightbox).not.toHaveBeenCalled();
    card.querySelector('[data-overview-snapshot-frame] [data-evidence-original]').click();
    expect(ctx.actions.openImageLightbox).toHaveBeenCalledOnce();
  });

  it('activates on demand with a cache-busted frame, LIVE badge and source time', async () => {
    const ctx = liveFixture();
    await activate(ctx);

    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(false));
    expect(ctx.deps.fetch.liveUrls()[0]).toBe('/api/cameras/arbitrary-a/live?frame=1');

    const card = cardFor('arbitrary-a');
    expect(card.querySelector('[data-overview-live-frame]').hidden).toBe(false);
    expect(card.querySelector('[data-overview-snapshot-frame]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-live-badge]').textContent).toBe('LIVE');
    expect(card.querySelector('[data-overview-live-time]').textContent).toMatch(/^Updated /);
    expect(card.querySelector('[data-overview-live-image]').getAttribute('src')).toBe('blob:frame');
    const toggle = card.querySelector('[data-overview-live]');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.textContent).toBe('Stop');
    expect(toggle.getAttribute('aria-label')).toContain('Stop live view');
  });

  it('polls each next frame only after the previous one settles, using an incrementing frame param', async () => {
    const ctx = liveFixture({ intervalMs: 5 });
    await activate(ctx);

    await vi.waitFor(() => expect(ctx.deps.fetch.liveCalls()).toBeGreaterThanOrEqual(3), { timeout: 1000 });
    const urls = ctx.deps.fetch.liveUrls();
    expect(urls[0]).toContain('frame=1');
    expect(urls[1]).toContain('frame=2');
    expect(urls[2]).toContain('frame=3');
  });

  it('stops on demand and returns to the saved snapshot with no further requests', async () => {
    const ctx = liveFixture({ intervalMs: 5 });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    cardFor('arbitrary-a').querySelector('[data-overview-live]').click();
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live]').textContent).toBe('Play live view'));

    const settled = ctx.deps.fetch.liveCalls();
    const card = cardFor('arbitrary-a');
    expect(card.querySelector('[data-overview-live-frame]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
    expect(card.querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-live]').getAttribute('aria-pressed')).toBe('false');
    expect(card.querySelector('[data-overview-live-status]').textContent).toContain('Live view stopped');
    await sleep(40);
    expect(ctx.deps.fetch.liveCalls()).toBe(settled);
  });

  it('keeps each enclosure independent', async () => {
    const ctx = liveFixture({ items: [cameraItem('a'), cameraItem('b')] });
    bindOverview(ctx);
    await loadOverview(ctx);
    cardFor('a').querySelector('[data-overview-live]').click();
    await vi.waitFor(() => expect(cardFor('a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    expect(ctx.deps.fetch.liveUrls().every(url => url.includes('/api/cameras/a/live'))).toBe(true);
    expect(cardFor('b').querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(cardFor('b').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(cardFor('b').querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
  });

  it('re-applies the live frame across an Overview re-render instead of leaving a detached stream', async () => {
    const ctx = liveFixture({ intervalMs: 1000 });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    const callsBefore = ctx.deps.fetch.liveCalls();
    await loadOverview(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-frame]').hidden).toBe(false));
    expect(cardFor('arbitrary-a').querySelector('[data-overview-live-image]').getAttribute('src')).toBe('blob:frame');
    expect(ctx.deps.fetch.liveCalls()).toBe(callsBefore);
  });

  it('does not publish a pending frame after photo access is lost', async () => {
    const frame = Promise.withResolvers();
    const ctx = liveFixture({ live: () => frame.promise });
    await activate(ctx);
    ctx.state.photoAccessEpoch = 1;
    frame.resolve(okFrame());
    const card = cardFor('arbitrary-a');
    await vi.waitFor(() => expect(card.querySelector('[data-overview-live]').getAttribute('aria-pressed')).toBe('false'));
    expect(card.querySelector('[data-overview-live-frame] [data-evidence-original]')).toBeNull();
    card.querySelector('[data-overview-snapshot-frame] button').click();
    expect(ctx.actions.openImageLightbox).not.toHaveBeenCalled();
  });

  it('reuses the shared lightbox for full-size live viewing with no competing CTA', async () => {
    const ctx = liveFixture({ intervalMs: 1000 });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-frame]').hidden).toBe(false));

    const button = cardFor('arbitrary-a').querySelector('[data-overview-live-frame] .evidence-image-button');
    expect(button.dataset.evidenceOriginal).toContain('/api/cameras/arbitrary-a/live?frame=');
    button.click();
    expect(ctx.actions.openImageLightbox).toHaveBeenCalledWith(
      expect.stringContaining('/api/cameras/arbitrary-a/live?frame='),
      expect.stringContaining('live camera')
    );
  });
});

describe('overview live camera — frame handoff stays painted', () => {
  it('assigns the new frame to the image before revoking the previous object URL', async () => {
    // Distinct URLs per frame so we can prove which URL the <img> referenced when one was released.
    let created = 0;
    const observed = [];
    URL.createObjectURL = vi.fn(() => `blob:frame-${++created}`);
    URL.revokeObjectURL = vi.fn(url => {
      const img = document.querySelector('.overview-card[data-enclosure="arbitrary-a"] [data-overview-live-image]');
      observed.push({ url, src: img ? img.getAttribute('src') || '' : '' });
    });

    const ctx = liveFixture({ intervalMs: 5 });
    await activate(ctx);
    // Wait until the first handoff has happened (frame-1 released), rather than pinning a cadence.
    await vi.waitFor(() => expect(observed.some(entry => entry.url === 'blob:frame-1')).toBe(true), { timeout: 1000 });

    // The first handoff released frame-1 only after frame-2 was already on the image: no blank tile.
    const firstRevoke = observed.find(entry => entry.url === 'blob:frame-1');
    expect(firstRevoke.src).toBe('blob:frame-2');
    // At no point was a still-displayed URL revoked (the blank-tile regression).
    expect(observed.every(entry => entry.src !== entry.url)).toBe(true);
    expect(cardFor('arbitrary-a').querySelector('[data-overview-live-frame]').hidden).toBe(false);
  });
});

describe('overview live camera — honest fallback states', () => {
  it.each([
    ['CAMERA_NOT_CONFIGURED', 404, /not set up/i],
    ['CAMERA_CREDENTIAL_MISSING', 424, /camera credentials/i],
    ['CAMERA_PIN_NOT_CONFIGURED', 424, /certificate approved/i],
    ['CAMERA_CONFIG_UNAVAILABLE', 503, /unavailable right now/i],
    ['CAMERA_CERTIFICATE_CHANGED', 502, /certificate changed/i],
    ['CAMERA_LOCKED', 502, /temporarily locked/i],
    ['CAMERA_AUTH_REJECTED', 502, /rejected its sign-in/i],
    ['CAMERA_HOST_INVALID', 502, /saved camera address is not allowed/i],
    ['CAMERA_TIMEOUT', 504, /did not respond in time/i],
    ['CAMERA_RESPONSE_INVALID', 502, /unexpected response/i]
  ])('falls back to the saved snapshot with honest copy for %s', async (code, status, copy) => {
    const ctx = liveFixture({ live: () => errFrame(code, status) });
    await activate(ctx);

    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-status]').textContent).toMatch(copy));
    const card = cardFor('arbitrary-a');
    expect(card.querySelector('[data-overview-live-frame]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
    expect(card.querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(card.querySelector('[data-overview-live]').getAttribute('aria-pressed')).toBe('false');
  });

  it('aborts stalled frame requests after the frame window and shows timeout copy', async () => {
    // Capture every request's own signal plus whether it was already aborted when issued.
    // A transient failure schedules a retry with a fresh AbortController, so a single
    // overwritten variable would observe the un-aborted retry while the timeout copy is still
    // visible; each stalled request must be proven aborted against its own signal.
    const requests = [];
    const ctx = liveFixture({
      intervalMs: 10,
      live: ({ signal }) => {
        requests.push({ signal, abortedAtStart: signal.aborted });
        return new Promise(() => {}); // never settles
      }
    });
    ctx.deps.liveFrameTimeoutMs = 15;
    await activate(ctx);

    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-status]').textContent).toMatch(/did not respond in time/i));
    // The timeout copy appears only after the first stalled request was aborted at its frame window.
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests[0].abortedAtStart).toBe(false);
    expect(requests[0].signal.aborted).toBe(true);
    // A bounded retry then starts with a fresh, not-yet-aborted controller while the same copy stays
    // visible — the exact state the old single overwritten capture used to inspect.
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2), { timeout: 1000 });
    expect(requests[1].abortedAtStart).toBe(false);
    expect(requests[1].signal).not.toBe(requests[0].signal);
    expect(requests[0].signal.aborted).toBe(true);
    const card = cardFor('arbitrary-a');
    expect(card.querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-live-frame]').hidden).toBe(true);
    expect(card.querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
    // Bounded retries stop on their own, and every stalled request is aborted by its window
    // or by teardown, so no request is left hanging.
    await vi.waitFor(() => expect(card.querySelector('[data-overview-live]').textContent).toBe('Play live view'), { timeout: 1000 });
    expect(requests).toHaveLength(3);
    expect(new Set(requests.map(request => request.signal)).size).toBe(requests.length);
    expect(requests.every(request => request.signal.aborted)).toBe(true);
  });

  it('retries transient camera faults a bounded number of times, then stops with fallback copy', async () => {
    const ctx = liveFixture({ live: () => errFrame('CAMERA_UNREACHABLE', 502), intervalMs: 5 });
    await activate(ctx);

    await vi.waitFor(() => expect(ctx.deps.fetch.liveCalls()).toBe(3), { timeout: 1000 });
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    expect(cardFor('arbitrary-a').querySelector('[data-overview-live-status]').textContent).toMatch(/could not be reached/i);
    await sleep(40);
    expect(ctx.deps.fetch.liveCalls()).toBe(3);
  });

  it('offers the Owner a styled Settings shortcut for a fixable configuration fault', async () => {
    const ctx = liveFixture({ live: () => errFrame('CAMERA_NOT_CONFIGURED', 404) });
    await activate(ctx);
    const settings = cardFor('arbitrary-a').querySelector('[data-overview-live-settings]');
    await vi.waitFor(() => expect(settings.hidden).toBe(false));
    expect(settings.textContent).toBe('Camera settings');
    // Consistent with the shared button system, not bare low-contrast text.
    expect(settings.classList.contains('btn')).toBe(true);
    expect(settings.classList.contains('secondary')).toBe(true);
    expect(settings.getAttribute('aria-label')).toContain('Open camera settings');
  });

  it('hides the Settings action for a fault the Owner cannot fix', async () => {
    const ctx = liveFixture({ live: () => errFrame('CAMERA_LOCKED', 502) });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-status]').textContent).toMatch(/locked/i));
    expect(cardFor('arbitrary-a').querySelector('[data-overview-live-settings]').hidden).toBe(true);
  });

  it('renders the Owner Settings action and the honest fallback as separate, non-overlay nodes', () => {
    const ctx = liveFixture();
    const html = overviewCard(ctx, cameraItem(), 'UTC');
    expect(html).toContain('data-overview-live-settings');
    // The fallback copy is a flow callout after the controls, not an overlay on the preview.
    const media = html.slice(html.indexOf('overview-camera-media'), html.indexOf('overview-live-bar'));
    expect(media).not.toContain('data-overview-live-status');
    expect(html).toContain('overview-live-status');
  });
});

describe('overview live camera — lifecycle teardown', () => {
  it('stops polling when the tab becomes hidden and makes no new requests', async () => {
    const ctx = liveFixture({ intervalMs: 5 });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    const settled = ctx.deps.fetch.liveCalls();
    await sleep(40);
    expect(ctx.deps.fetch.liveCalls()).toBe(settled);
    expect(cardFor('arbitrary-a').querySelector('[data-overview-live-frame]').hidden).toBe(true);
  });

  it('stops polling when the window blurs', async () => {
    const ctx = liveFixture({ intervalMs: 5 });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    window.dispatchEvent(new Event('blur'));
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
  });

  it('stops polling when a modal opens', async () => {
    const ctx = liveFixture({ intervalMs: 5 });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    document.body.classList.add('modal-open');
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
  });

  it('stops polling after an idle timeout and says why', async () => {
    const ctx = liveFixture({ intervalMs: 5, isIdle: () => true });
    await activate(ctx);

    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-status]').textContent).toMatch(/inactivity/i));
    expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(true);
    expect(cardFor('arbitrary-a').querySelector('[data-overview-live]').textContent).toBe('Play live view');
  });

  it('stopLiveCameraFeeds tears every active feed down (tab switch / enclosure switch)', async () => {
    const ctx = liveFixture({ items: [cameraItem('a'), cameraItem('b')] });
    bindOverview(ctx);
    await loadOverview(ctx);
    cardFor('a').querySelector('[data-overview-live]').click();
    cardFor('b').querySelector('[data-overview-live]').click();
    await vi.waitFor(() => expect(cardFor('a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    stopLiveCameraFeeds();
    expect(cardFor('a').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(cardFor('b').querySelector('[data-overview-live]').textContent).toBe('Play live view');
    expect(cardFor('a').querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
  });

  it('stops polling on window pagehide', async () => {
    const ctx = liveFixture({ intervalMs: 5 });
    await activate(ctx);
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live-badge]').hidden).toBe(false));

    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(cardFor('arbitrary-a').querySelector('[data-overview-live]').textContent).toBe('Play live view'));
    const settled = ctx.deps.fetch.liveCalls();
    await sleep(40);
    expect(ctx.deps.fetch.liveCalls()).toBe(settled);
  });

  it('aborts in-flight live request when live feed is stopped', async () => {
    let abortSignal = null;
    const ctx = liveFixture({
      live: ({ signal }) => {
        abortSignal = signal;
        return new Promise(() => {}); // pending
      }
    });
    bindOverview(ctx);
    await loadOverview(ctx);
    const card = cardFor('arbitrary-a');
    card.querySelector('[data-overview-live]').click();

    expect(abortSignal).toBeDefined();
    expect(abortSignal.aborted).toBe(false);

    card.querySelector('[data-overview-live]').click();
    expect(abortSignal.aborted).toBe(true);
    expect(card.querySelector('[data-overview-live]').textContent).toBe('Play live view');
  });

  it('clears "Starting live view…" status on teardown during the initial fetch', async () => {
    const ctx = liveFixture({
      live: () => new Promise(() => {}) // pending initial fetch
    });
    bindOverview(ctx);
    await loadOverview(ctx);
    const card = cardFor('arbitrary-a');
    card.querySelector('[data-overview-live]').click();

    expect(card.querySelector('[data-overview-live-status]').textContent).toBe('Starting live view…');

    stopLiveCameraFeeds();
    expect(card.querySelector('[data-overview-live-status]').textContent).toBe('');
    expect(card.querySelector('[data-overview-live-status]').hidden).toBe(true);
  });

  it.each(['HTTP failure', 'transport rejection', 'deadline'])('retains recorded cards/history but stops live polling after a foreground Overview %s', async failure => {
    vi.useFakeTimers();
    let overviewShouldFail = false;
    const items = [historicalItem()];
    stopLiveCameraFeeds();
    const ctx = evidenceFixture();
    contexts.add(ctx);
    let liveCalls = 0;
    const fetchMock = vi.fn(async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith('/api/overview/sensor-summary?')) return response(historicalSummary(items[0]));
      if (target.startsWith('/api/overview')) {
        if (overviewShouldFail) {
          if (failure === 'transport rejection') throw new Error('Enclosure check unavailable');
          if (failure === 'deadline') return new Promise(() => {});
          return { ok: false, status: 500, json: async () => ({ error: 'Overview failed' }) };
        }
        return response(page(items));
      }
      if (target.includes('/api/cameras/') && target.includes('/live')) {
        liveCalls += 1;
        return okFrame();
      }
      return response({});
    });
    fetchMock.liveCalls = () => liveCalls;
    fetchMock.liveUrls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter(u => u.includes('/live'));
    ctx.deps.fetch = fetchMock;
    ctx.deps.currentRole = vi.fn(() => 'owner');
    ctx.deps.isIdle = () => false;
    ctx.deps.liveFrameIntervalMs = 10000;

    bindOverview(ctx);
    stopOverviewLivePoll();
    await loadOverview(ctx);
    await vi.advanceTimersByTimeAsync(40);
    const retainedCard = cardFor('arbitrary-a'), historical = retainedCard.querySelector('[data-overview-summary]');
    const historyDisclosure = historical.querySelector('details[data-overview-detail="history"]');
    expect(historical.dataset.summaryState).toBe('available');
    expect(historyDisclosure).not.toBeNull();
    expect(historyDisclosure.open).toBe(false);
    expect([...historical.querySelectorAll('.overview-summary-details > details > summary')].map(control => control.textContent)).toEqual([
      'Sources & timing', 'Temperature details', 'Humidity details', 'Methodology', 'Probe coverage & exclusions'
    ]);
    expect([...historical.querySelectorAll('details')].every(detail => !detail.open)).toBe(true);
    historyDisclosure.open = true;
    historical.querySelector('[data-overview-detail="coverage"]').open = true;
    cardFor('arbitrary-a').querySelector('[data-overview-live]').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.deps.fetch.liveCalls()).toBeGreaterThanOrEqual(1);
    // A saved monitor-mode wall is also prevented from auto-restarting this retained tile.
    syncLiveMonitorMode(true);

    // Retaining useful recorded evidence must not retain its active live transport.
    overviewShouldFail = true;
    const failed = loadOverview(ctx);
    if (failure === 'deadline') await vi.advanceTimersByTimeAsync(30000);
    await failed;

    expect(cardFor('arbitrary-a')).toBe(retainedCard);
    expect(retainedCard.querySelector('[data-overview-summary]')).toBe(historical);
    expect(historyDisclosure.open).toBe(true);
    expect([...historical.querySelectorAll('dd')].map(value => value.textContent)).toEqual(['28°C', '67% RH']);
    expect(historical.querySelector('[data-overview-detail="coverage"]').open).toBe(true);
    expect(retainedCard.querySelector('[data-overview-snapshot-frame]').hidden).toBe(false);
    expect(retainedCard.querySelector('[data-overview-live-frame]').hidden).toBe(true);
    expect(retainedCard.querySelector('[data-overview-live]').getAttribute('aria-pressed')).toBe('false');
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('alert');
    const callsAfterFailure = ctx.deps.fetch.liveCalls();
    // Even monitor scheduling cannot silently resume a foreground-failed view.
    scheduleMonitorFromGrid(ctx);
    await vi.advanceTimersByTimeAsync(30000);
    expect(ctx.deps.fetch.liveCalls()).toBe(callsAfterFailure);
  });

  it('keeps a useful retained live view running after a background Overview failure', async () => {
    vi.useFakeTimers();
    const ctx = liveFixture({ intervalMs: 10000 });
    bindOverview(ctx); stopOverviewLivePoll(); await loadOverview(ctx);
    const retained = cardFor('arbitrary-a'); retained.querySelector('[data-overview-live]').click();
    await vi.advanceTimersByTimeAsync(0);
    const originalFetch = ctx.deps.fetch.getMockImplementation();
    ctx.deps.fetch.mockImplementation((url, init) => String(url).startsWith('/api/overview')
      ? response({}, 500) : originalFetch(url, init));
    await loadOverview(ctx, { background: true });
    const callsAfterFailure = ctx.deps.fetch.liveCalls();
    expect(cardFor('arbitrary-a')).toBe(retained);
    expect(retained.querySelector('[data-overview-live-frame]').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(ctx.deps.fetch.liveCalls()).toBeGreaterThan(callsAfterFailure);
  });

  it('stops live polling on tab switch via tab-url-controller', async () => {
    const { init: initTabs, switchTab } = await import('../../public/app/features/core/tab-url-controller.js');
    const ctx = liveFixture({ intervalMs: 5 });
    const nav = document.createElement('div');
    nav.innerHTML = `
      <button class="tab-btn active" data-tab="tab-overview">Overview</button>
      <button class="tab-btn" data-tab="tab-timeline">Timeline</button>
      <section id="tab-overview" class="tab-pane active"></section>
      <section id="tab-timeline" class="tab-pane"></section>
    `;
    document.body.appendChild(nav);
    ctx.actions.stopLiveCameraFeeds = stopLiveCameraFeeds;
    ctx.actions.stopOverviewLivePoll = vi.fn();
    ctx.actions.fetchData = vi.fn();
    initTabs(ctx);
    await activate(ctx);
    await vi.waitFor(() => expect(ctx.deps.fetch.liveCalls()).toBeGreaterThanOrEqual(1));

    switchTab('tab-timeline');

    const settled = ctx.deps.fetch.liveCalls();
    await sleep(40);
    expect(ctx.deps.fetch.liveCalls()).toBe(settled);
  });

  it('stops live polling on enclosure switch via terrarium-manager', async () => {
    const { init: initManager, switchActiveTerrarium } = await import('../../public/app/features/terrarium-manager/index.js');
    const { appState } = await import('../../public/app/app-state.js');
    const ctx = liveFixture({ intervalMs: 5, items: [cameraItem('arbitrary-a'), cameraItem('arbitrary-b')] });
    appState.activeTerrarium = 'arbitrary-a';
    appState.terrariumsRegistry = [
      { id: 'arbitrary-a', name: 'Enclosure A', theme: 'tropical' },
      { id: 'arbitrary-b', name: 'Enclosure B', theme: 'savannah' }
    ];
    ctx.actions.stopLiveCameraFeeds = stopLiveCameraFeeds;
    ctx.actions.confirmDiscardSettingsChanges = vi.fn(async () => true);
    ctx.actions.captureSettingsContext = vi.fn(() => ({ terrarium: 'arbitrary-b' }));
    ctx.actions.settingsContextIsCurrent = vi.fn(() => true);
    ctx.actions.fetchData = vi.fn();
    initManager(ctx);
    await activate(ctx);
    await vi.waitFor(() => expect(ctx.deps.fetch.liveCalls()).toBeGreaterThanOrEqual(1));

    await switchActiveTerrarium('arbitrary-b');

    const settled = ctx.deps.fetch.liveCalls();
    await sleep(40);
    expect(ctx.deps.fetch.liveCalls()).toBe(settled);
  });
});
