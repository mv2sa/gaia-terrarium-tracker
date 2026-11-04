import { summarySelection, validateSensorSummary } from './summary-contract.js';
import { summaryMarkup, summaryPending, summarySignature } from './summary-markup.js';

const lanes = new WeakMap();
const DEADLINE_MS = 30000;
const CONCURRENCY = 3;
const QUEUE_LIMIT = 64;

function laneFor(ctx) {
  if (!lanes.has(ctx)) lanes.set(ctx, { active: new Set(), queue: [], jobs: new WeakMap(), completed: new WeakMap(), announcements: new Map() });
  return lanes.get(ctx);
}
function scopeOf(ctx) {
  return JSON.stringify([ctx.state.evidenceEpoch || 0, ctx.state.activeTerrarium, ctx.state.selectedDate, ctx.state.demoModeActive, ctx.state.demoTerrariumId]);
}
function configOf(ctx, id) {
  return ctx.state.currentConfigTerrarium === id ? JSON.stringify(ctx.state.currentConfig?.overviewSensor) : undefined;
}
function selectionFor(page, slot) {
  const id = slot.closest('[data-enclosure]')?.dataset.enclosure;
  const item = page.view.items.find(item => item.terrarium?.id === id);
  const selection = summarySelection(item?.sensors?.overview, id);
  return selection?.key === slot.dataset.summaryKey ? selection : null;
}
function sameSelection(a, b) { return a && b && JSON.stringify(a) === JSON.stringify(b); }

async function disposeUnusedResponse(response) {
  try { await response.body?.cancel?.(); }
  catch (_) { /* Disposal failures are settled transport work, never public error copy. */ }
}

function announce(lane, scope, selection, slot, signature, message) {
  const key = JSON.stringify([scope, selection]);
  if (lane.announcements.get(key) === signature) return;
  slot.querySelector('[data-summary-announcement]').textContent = message;
  lane.announcements.set(key, signature);
  if (lane.announcements.size > 128) lane.announcements.delete(lane.announcements.keys().next().value);
}

function unavailable(slot, message, retry = false) {
  slot.querySelector('[data-summary-content]').innerHTML = summaryPending(message);
  slot.dataset.summaryState = 'unavailable';
  slot.setAttribute('aria-busy', 'false');
  const button = slot.querySelector('[data-summary-retry]');
  button.hidden = !retry;
  button.removeAttribute('aria-disabled');
  button.textContent = 'Retry 24-hour summary';
}

function enqueue(ctx, page, slot, timezone, force = false) {
  const lane = laneFor(ctx), selection = selectionFor(page, slot);
  if (!selection) {
    unavailable(slot, '24-hour summary unavailable. A current saved selection is required; latest readings are shown separately in All probes.');
    return;
  }
  if (lane.jobs.get(slot)?.page === page) return;
  const scope = scopeOf(ctx), config = configOf(ctx, selection.id), completed = lane.completed.get(slot);
  if (!force && completed?.scope === scope && completed.config === config && sameSelection(completed.selection, selection)) return;
  if (lane.queue.length >= QUEUE_LIMIT) {
    unavailable(slot, '24-hour summary unavailable while other enclosures are loading. Retry this summary.', true);
    return;
  }
  const controller = new AbortController();
  const job = { page, slot, selection, scope, config, controller, timezone, done: false };
  const fail = (message, retry = false) => {
    unavailable(slot, message, retry);
    announce(lane, scope, selection, slot, `unavailable:${message}`, message);
  };
  const current = () => !job.done && !controller.signal.aborted && !page.signal.aborted && page.current()
    && slot.isConnected && ctx.deps.document.getElementById('overview-grid')?.contains(slot)
    && lane.jobs.get(slot) === job && scopeOf(ctx) === scope && configOf(ctx, selection.id) === config
    && sameSelection(selectionFor(page, slot), selection);
  const cleanup = () => {
    clearTimeout(job.timer);
    observer.disconnect();
    page.signal.removeEventListener('abort', cancel);
    if (lane.jobs.get(slot) === job) lane.jobs.delete(slot);
    lane.queue = lane.queue.filter(pending => pending !== job);
    job.done = true;
  };
  const cancel = () => {
    if (job.done) return;
    // Aborting a page can retain old cards during append. Leave no endless loading slot behind;
    // the new generation immediately schedules these unfinished cards again.
    if (slot.isConnected && lane.jobs.get(slot) === job && slot.dataset.summaryState === 'loading') {
      unavailable(slot, '24-hour summary interrupted. Refresh Overview to try again.');
    }
    cleanup();
    controller.abort();
    pump(ctx);
  };
  const observer = new MutationObserver(() => { if (!slot.isConnected) cancel(); });
  observer.observe(ctx.deps.document, { childList: true, subtree: true });
  job.cancel = cancel;
  job.current = current;
  job.run = async () => {
    lane.active.add(job);
    try {
      const query = new URLSearchParams({ terrarium: selection.id, selection: selection.key });
      const response = await ctx.deps.fetch(`/api/overview/sensor-summary?${query}`, { signal: controller.signal });
      if (!current()) {
        if (!job.done && page.current() && slot.isConnected && lane.jobs.get(slot) === job && slot.dataset.summaryState === 'loading') {
          fail('24-hour summary unavailable. The saved selection or view changed; refresh Overview.');
        }
        await disposeUnusedResponse(response);
        return;
      }
      if (!response.ok) {
        const changed = response.status === 409;
        fail(changed ? '24-hour summary unavailable. The saved selection changed; refresh Overview.'
          : '24-hour summary unavailable. Latest readings and camera evidence remain separate.', response.status >= 500);
        await disposeUnusedResponse(response);
        return;
      }
      const body = await response.json();
      if (!current()) return;
      const data = validateSensorSummary(body, selection, { demo: ctx.state.demoModeActive === true });
      if (!data) {
        fail('24-hour summary unavailable. The historical response could not be validated.');
        return;
      }
      slot.querySelector('[data-summary-content]').innerHTML = summaryMarkup(ctx, data, timezone);
      slot.dataset.summaryState = data.status;
      slot.setAttribute('aria-busy', 'false');
      lane.completed.set(slot, { scope, selection, config });
      announce(lane, scope, selection, slot, summarySignature(data), '24-hour selected-probe means updated.');
      const button = slot.querySelector('[data-summary-retry]');
      // Do not remove the focused retry control when its request succeeds.
      if (ctx.deps.document.activeElement === button) {
        button.textContent = 'Summary updated';
        button.setAttribute('aria-disabled', 'true');
        button.addEventListener('blur', () => { button.hidden = true; }, { once: true });
      } else button.hidden = true;
    } catch (_) {
      if (current()) fail('24-hour summary unavailable. Retry to read historical sensor support.', true);
    } finally {
      if (!job.done) {
        if (page.current() && slot.isConnected && lane.jobs.get(slot) === job && slot.dataset.summaryState === 'loading') {
          fail('24-hour summary unavailable. The saved selection or view changed; refresh Overview.');
        }
        cleanup();
      }
      // Keep actual fetch, body consumption and unused-body disposal inside the three-slot bound,
      // even when a transport ignores AbortSignal or settles after the UI deadline.
      lane.active.delete(job);
      pump(ctx);
    }
  };
  lane.jobs.set(slot, job);
  slot.dataset.summaryState = 'loading';
  slot.setAttribute('aria-busy', 'true');
  slot.querySelector('[data-summary-content]').innerHTML = summaryPending();
  const button = slot.querySelector('[data-summary-retry]');
  if (!button.hidden) button.setAttribute('aria-disabled', 'true');
  slot.querySelector('[data-summary-announcement]').textContent = '';
  page.signal.addEventListener('abort', cancel, { once: true });
  job.timer = setTimeout(() => {
    if (current() && slot.dataset.summaryState === 'loading') fail('24-hour summary timed out. Latest readings and camera evidence remain available.', true);
    cleanup(); controller.abort(); pump(ctx);
  }, DEADLINE_MS);
  lane.queue.push(job);
}

function pump(ctx) {
  const lane = laneFor(ctx);
  while (lane.active.size < CONCURRENCY && lane.queue.length) {
    const job = lane.queue.shift();
    if (job.current()) void job.run();
    else job.cancel();
  }
}

export function deferOverviewSummaries(ctx, page, timezone) {
  const win = ctx.deps.document.defaultView;
  let second;
  const cancel = () => { win.cancelAnimationFrame(first); win.cancelAnimationFrame(second); page.signal.removeEventListener('abort', cancel); };
  page.signal.addEventListener('abort', cancel, { once: true });
  // Two frames allow latest readings, camera controls and targets to paint before acquisition.
  const first = win.requestAnimationFrame(() => {
    second = win.requestAnimationFrame(() => {
      page.signal.removeEventListener('abort', cancel);
      if (!page.current() || page.signal.aborted) return;
      const root = ctx.deps.document.getElementById('overview-grid');
      for (const slot of root?.querySelectorAll('[data-overview-summary]') || []) enqueue(ctx, page, slot, timezone);
      pump(ctx);
    });
  });
}

export function retryOverviewSummary(ctx, button) {
  if (button.getAttribute('aria-disabled') === 'true') return;
  const slot = button.closest('[data-overview-summary]'), lane = laneFor(ctx);
  const page = ctx.state.overviewSummaryPage;
  if (!slot || !page?.current() || page.signal.aborted || !slot.isConnected || lane.jobs.has(slot)) return;
  enqueue(ctx, page, slot, page.view.overviewTimezone, true);
  pump(ctx);
}
