import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindFleetReview, invalidateFleetReview, refreshFleetReview,
  stopFleetReviewOverviewPoll, syncFleetReviewOverviewCue
} from '../../public/app/features/fleet-review/index.js';
import { renderFleetReviewQueue, renderOverviewCue } from '../../public/app/features/fleet-review/render.js';

const markup = readFileSync('public/html/06-tab-report.html', 'utf8');
const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const item = { issue_key: 'issue', source: 'ka04', tier: 2, terrarium: 'fern', title: 'Climate' };
const buzz = { issue_key: 'buzz', source: 'buzz', tier: 1, buzz_episode_id: 'ep', buzz_revision: 2, title: 'Incident' };
const snapshot = (extra = {}) => ({ items: [item, buzz], ...extra });
const el = id => document.getElementById(id);
const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

let lifecycles = [];
afterEach(() => {
  lifecycles.forEach(controller => controller.abort());
  lifecycles = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(ports = {}, overrides = {}) {
  document.body.innerHTML = markup;
  const fetchMock = vi.fn().mockResolvedValue(reply(snapshot()));
  const ctx = {
    state: { auth: { role: 'owner', userId: 'keeper' }, terrariumsRegistry: [{ id: 'fern', name: 'Fern House' }] },
    deps: { document, window, fetch: fetchMock, ...overrides }
  };
  const lifecycle = new AbortController();
  lifecycles.push(lifecycle);
  bindFleetReview(ctx, ports, { signal: lifecycle.signal });
  return { ctx, fetchMock, lifecycle };
}

function clickAction(action) {
  document.querySelector(`[data-fleet-review-action="${action}"]`).click();
}

function injectedAction(action, attrs = '') {
  const button = document.createElement('button');
  button.setAttribute('data-fleet-review-action', action);
  if (attrs) button.setAttribute(attrs, '');
  document.body.append(button);
  button.click();
  button.remove();
}

describe('fleet review polling and actions', () => {
  it('pauses polling for hidden documents and inactive tabs, and resumes on visibility', async () => {
    vi.useFakeTimers();
    const { ctx, fetchMock } = setup();
    el('tab-overview').classList.add('active');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await syncFleetReviewOverviewCue(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    el('tab-overview').classList.remove('active');
    await flush();
    await syncFleetReviewOverviewCue(ctx);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    stopFleetReviewOverviewPoll(ctx);
    delete document.visibilityState;
  });

  it('throttles Buzz transitions, cancels pending work on stop and fetches immediately after the gap', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { ctx, fetchMock } = setup();
    el('tab-overview').classList.add('active');
    await syncFleetReviewOverviewCue(ctx);
    const overview = el('buzz-overview');
    overview.hidden = !overview.hidden;
    await flush();
    overview.hidden = !overview.hidden;
    await flush();
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    overview.hidden = !overview.hidden;
    await flush();
    stopFleetReviewOverviewPoll(ctx);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    overview.hidden = !overview.hidden;
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    el('tab-overview').classList.remove('active');
    await flush();
    overview.hidden = !overview.hidden;
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('ignores unbound and invalid bindings', async () => {
    const ctx = {};
    expect(await refreshFleetReview(ctx)).toBeNull();
    expect(await syncFleetReviewOverviewCue(ctx)).toBeNull();
    stopFleetReviewOverviewPoll(ctx);
    invalidateFleetReview(ctx);
    document.body.innerHTML = '';
    const controller = new AbortController();
    controller.abort();
    bindFleetReview(ctx, {}, { signal: controller.signal });
    bindFleetReview(ctx);
    expect(await refreshFleetReview(ctx)).toBeNull();
    const fixture = setup();
    bindFleetReview(fixture.ctx);
    await refreshFleetReview(fixture.ctx);
    expect(fixture.fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['HTTP error', () => Promise.resolve(reply({}, 503)), 'currently unavailable'],
    ['invalid payload', () => Promise.resolve(reply([])), 'response could not be read'],
    ['network error', () => Promise.reject(new Error('Network failed')), 'Network failed']
  ])('shows %s and retries', async (_label, failure, message) => {
    const { ctx, fetchMock } = setup();
    fetchMock.mockImplementationOnce(failure);
    await refreshFleetReview(ctx);
    expect(el('fleet-review-error').textContent).toContain(message);
    el('fleet-review-error').querySelector('button').click();
    await flush();
    expect(el('fleet-review-error').hidden).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores aborted requests and non-callable fetch dependencies', async () => {
    const { ctx, fetchMock } = setup();
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    await refreshFleetReview(ctx);
    expect(el('fleet-review-error').hidden).toBe(true);
    ctx.deps.fetch = {};
    expect(await refreshFleetReview(ctx)).toBeNull();
  });

  it.each([
    ['HTTP failure', () => reply({}, 500), 'Could not save review state'],
    ['network failure', () => { throw new Error('offline'); }, 'Could not save review state'],
    ['missing snapshot', () => reply({}), 'Item marked reviewed'],
    ['invalid JSON', () => ({ ok: true, status: 200, json: async () => { throw new Error('bad JSON'); } }), 'Item marked reviewed']
  ])('handles KA04 %s and restores queue focus', async (_name, response, message) => {
    const { ctx, fetchMock } = setup();
    await refreshFleetReview(ctx);
    fetchMock.mockImplementationOnce(async () => response());
    const button = document.querySelector('[data-fleet-review-action="review-ka04"]');
    button.focus();
    button.click();
    await flush();
    expect(el('fleet-review-feedback').textContent).toContain(message);
    expect(document.activeElement).toBe(el('fleet-review-queue-heading'));
  });

  it.each([
    ['conflict', () => reply({}, 409), 'Evidence changed', false],
    ['HTTP failure', () => reply({}, 500), 'Could not mark incident', false],
    ['network failure', () => { throw new Error('offline'); }, 'Could not mark incident', false],
    ['success', () => reply({}), 'Incident marked reviewed', true]
  ])('handles Buzz %s and restores queue focus', async (_name, response, message, reviewed) => {
    const onBuzzReviewed = vi.fn();
    const { ctx, fetchMock } = setup({ onBuzzReviewed });
    await refreshFleetReview(ctx);
    fetchMock.mockImplementationOnce(async () => response());
    const button = document.querySelector('[data-fleet-review-action="review-buzz"]');
    button.focus();
    button.click();
    await flush();
    expect(el('fleet-review-feedback').textContent).toContain(message);
    expect(document.activeElement).toBe(el('fleet-review-queue-heading'));
    expect(onBuzzReviewed).toHaveBeenCalledTimes(reviewed ? 1 : 0);
  });

  it('rejects empty, read-only, busy and unavailable-fetch review attempts', async () => {
    const { ctx, fetchMock } = setup();
    await refreshFleetReview(ctx);
    injectedAction('review-ka04');
    injectedAction('review-buzz');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctx.state.demoModeActive = true;
    clickAction('review-ka04');
    clickAction('review-buzz');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctx.state.demoModeActive = false;
    ctx.deps.fetch = {};
    clickAction('review-ka04');
    clickAction('review-buzz');
    ctx.deps.fetch = fetchMock;
    let resolvePost;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolvePost = resolve; }));
    clickAction('review-ka04');
    injectedAction('review-buzz', 'data-episode-id');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolvePost(reply({ snapshot: snapshot() }));
    await flush();
  });

  it('opens Buzz via the fallback episode button or inbox heading', async () => {
    const { ctx } = setup();
    await refreshFleetReview(ctx);
    el('buzz-reports').innerHTML = '<button data-buzz-action="open"></button>';
    el('buzz-groups').innerHTML = '<button data-buzz-action="episode" data-buzz-value="ep"></button>';
    el('buzz-inbox').hidden = false;
    el('buzz-detail').innerHTML = '<h2 id="buzz-detail-heading" tabindex="-1">Detail</h2>';
    const opened = vi.fn();
    const episode = vi.fn();
    el('buzz-reports').querySelector('[data-buzz-action="open"]').addEventListener('click', opened);
    el('buzz-groups').querySelector('[data-buzz-action="episode"]').addEventListener('click', episode);
    clickAction('mute-buzz');
    await flush();
    expect(opened).toHaveBeenCalledOnce();
    expect(episode).toHaveBeenCalledOnce();
    el('buzz-groups').replaceChildren();
    clickAction('mute-buzz');
    await flush();
    expect(document.activeElement).toBe(el('buzz-detail-heading'));
  });

  it.each([
    ['reduced motion', () => ({ matches: true }), 'auto'],
    ['normal motion', () => ({ matches: false }), 'smooth'],
    ['media failure', () => { throw new Error('unsupported'); }, 'auto']
  ])('focuses the queue with %s and respects aborted navigation', async (_name, media, behavior) => {
    const openReports = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { ctx } = setup({ openReports });
    await refreshFleetReview(ctx);
    const heading = el('fleet-review-queue-heading');
    heading.scrollIntoView = vi.fn();
    window.matchMedia = vi.fn(media);
    el('fleet-review-overview-cue').click();
    await flush();
    expect(heading.scrollIntoView).not.toHaveBeenCalled();
    el('fleet-review-overview-cue').click();
    await flush();
    expect(heading.scrollIntoView).toHaveBeenCalledWith({ behavior, block: 'start' });
    delete window.matchMedia;
  });

  it('scrolls to a report only when navigation succeeds', async () => {
    const openEnclosureReport = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { ctx } = setup({ openEnclosureReport });
    await refreshFleetReview(ctx);
    el('reports-form').scrollIntoView = vi.fn();
    clickAction('open-report');
    await flush();
    expect(el('reports-form').scrollIntoView).not.toHaveBeenCalled();
    clickAction('open-report');
    await flush();
    expect(el('reports-form').scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  });
});

describe('fleet review rendering edge cases', () => {
  it('renders evidence, enclosure names, coverage reasons, timestamps and badges', () => {
    const { ctx } = setup();
    const model = {
      ctx, doc: document, feedback: 'Warning', feedbackTone: 'warning', error: 'Retry me',
      snapshot: snapshot({
        read_only: true, restored_mode: true, timezone: 'Invalid/Zone',
        generated_at: '2026-01-01T12:34:00Z', window: 'Custom window',
        items: [
          { ...item, evidence: 'String evidence' },
          { ...item, terrarium: 'unknown', evidence: { summary: 'Object summary' } },
          { ...item, terrarium: '', evidence: { text: 'Object text' } },
          { ...item, summary: 'Fallback summary' },
          { ...item, title: 'No evidence' }
        ],
        reviewed_items: [
          { title: 'No date' }, { title: 'Bad date', reviewed_at: 'bad' },
          { title: 'Valid date', reviewed_at: '2026-01-01T12:34:00Z' }
        ],
        degraded: true, degraded_reasons: ['timeout', 'timeout', {}],
        enclosures: [
          { terrarium_id: 'fern', reasons: ['timeout', { message: 'Custom reason' }, {}],
            flags: ['timeout'], notes: ['Note', { message: 'Other note' }],
            coverage_status: 'history_unavailable', status: 'metadata_unavailable',
            checks: { missing: null, unknown: { status: 'unavailable', reason: 'unknown' },
              other: { status: 'available', reason: 'missing_probe' } } },
          { terrarium_id: 'raw', reasons: ['timeout'] }, { reasons: ['timeout'] }, {}
        ]
      })
    };
    renderFleetReviewQueue(model);
    const queue = el('fleet-review-queue').textContent;
    for (const text of ['Fern House', 'unknown', 'All enclosures', 'String evidence', 'Object summary',
      'Object text', 'Fallback summary', 'Read-only', 'Restored cache', '2026-01-01 12:34 UTC',
      'Custom reason', 'Other note', 'Unavailable', 'Enclosure', 'Custom window']) {
      expect(queue).toContain(text);
    }
    expect(el('fleet-review-feedback').dataset.tone).toBe('warning');
    expect(el('fleet-review-error').querySelector('[data-fleet-review-refresh]')).not.toBeNull();
    model.feedbackTone = '';
    model.error = '';
    model.snapshot.window = { label: 'Object window' };
    renderFleetReviewQueue(model);
    expect(el('fleet-review-status').textContent).toContain('Object window');
    expect(el('fleet-review-feedback').dataset.tone).toBeUndefined();
    model.snapshot.window = '';
    renderFleetReviewQueue(model);
    expect(el('fleet-review-status').textContent).not.toContain('Object window');
  });

  it('uses item counts and returns focus when the cue disappears', () => {
    const { ctx } = setup();
    const cue = el('fleet-review-overview-cue');
    const model = { ctx, doc: document, snapshot: { items: [item] } };
    el('buzz-overview').hidden = false;
    renderOverviewCue(model);
    expect(cue.textContent).toContain('1 climate review item');
    cue.focus();
    model.snapshot = null;
    renderOverviewCue(model);
    expect(document.activeElement).toBe(el('tab-overview-heading'));
    model.snapshot = { items: [buzz] };
    el('buzz-overview').hidden = true;
    renderOverviewCue(model);
    expect(cue.textContent).toContain('1 review item');
    cue.focus();
    model.snapshot = { items: [] };
    renderOverviewCue(model);
    expect(document.activeElement).toBe(el('tab-overview-heading'));
    expect(cue.hidden).toBe(true);
    cue.remove();
    renderOverviewCue(model);
    el('fleet-review-queue').remove();
    renderFleetReviewQueue(model);
  });

  it('guards scheduled overview and buzz timers against inactive tabs and workspace changes', async () => {
    vi.useFakeTimers();
    const onOpenBuzzInbox = vi.fn(async () => {});
    const { ctx, fetchMock } = setup({ onOpenBuzzInbox });
    fetchMock.mockResolvedValue(reply(snapshot()));
    await syncFleetReviewOverviewCue(ctx, { refresh: true });
    await syncFleetReviewOverviewCue(ctx);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    el('tab-overview').classList.remove('active');
    await syncFleetReviewOverviewCue(ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    el('tab-overview').classList.add('active');
    await syncFleetReviewOverviewCue(ctx, { refresh: true });
    const countAfterActive = fetchMock.mock.calls.length;
    ctx.state.auth.userId = 'other-user';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(countAfterActive);

    await syncFleetReviewOverviewCue(ctx, { refresh: true });
    const beforeBuzzHide = fetchMock.mock.calls.length;
    el('buzz-overview').hidden = false;
    await Promise.resolve();
    el('tab-overview').classList.remove('active');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(beforeBuzzHide);

    el('tab-overview').classList.add('active');
    await syncFleetReviewOverviewCue(ctx, { refresh: true });
    const beforeBuzzSwitch = fetchMock.mock.calls.length;
    el('buzz-overview').hidden = true;
    await Promise.resolve();
    ctx.state.auth.userId = 'third-user';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(beforeBuzzSwitch);

    el('tab-overview').hidden = true;
    await syncFleetReviewOverviewCue(ctx);
    el('tab-overview').hidden = false;
    await refreshFleetReview(ctx);
    ctx.state.auth.userId = 'fourth-user';
    el('buzz-overview').hidden = false;
    await Promise.resolve();
    expect(el('fleet-review-overview-cue').hidden).toBe(true);

    const { ctx: noWinTimersCtx, fetchMock: noWinFetch } = setup({}, { window: {} });
    noWinFetch.mockResolvedValue(reply(snapshot()));
    await syncFleetReviewOverviewCue(noWinTimersCtx, { refresh: true });
    stopFleetReviewOverviewPoll(noWinTimersCtx);

    await refreshFleetReview(ctx);
    clickAction('mute-buzz');
    expect(onOpenBuzzInbox).toHaveBeenCalledWith('ep');
  });

  it('stops review follow-up work when invalidated mid-flight', async () => {
    const makeDeferred = () => {
      let resolve;
      return { promise: new Promise(r => { resolve = r; }), resolve };
    };
    const ka04Post = makeDeferred(), buzzPost = makeDeferred();
    const { ctx, fetchMock } = setup();
    fetchMock.mockResolvedValueOnce(reply(snapshot()));
    await refreshFleetReview(ctx);

    fetchMock.mockReturnValueOnce(ka04Post.promise);
    clickAction('review-ka04');
    invalidateFleetReview(ctx);
    ka04Post.resolve({ ok: true, status: 200, json: async () => ({}) });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValueOnce(reply(snapshot()));
    await refreshFleetReview(ctx);
    fetchMock.mockReturnValueOnce(buzzPost.promise);
    clickAction('review-buzz');
    invalidateFleetReview(ctx);
    buzzPost.resolve(reply({ ok: true }));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
