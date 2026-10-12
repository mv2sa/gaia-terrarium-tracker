// BW-07 PR4 frontend UX: after the server read cutover, sensor history is canonical server data.
// The Settings sensor-assignment save flow used to offer a Pi-side "Purge & save" option that
// claimed to clear old history as a side effect of saving an assignment. That claim is misleading
// once the server (not the Pi) owns canonical history, so the flow now only offers Keep (merge)
// or Cancel (rename first) — see docs/features/blue-whale-bw07-authority.md.
//
// The existence check's normalized probes now report `has_history` (boolean) plus an optional
// `last` timestamp — never a reading count (lib/services/sensor-authority.js historyPresence) —
// see tests/frontend/sensor-assignment.vitest.js for the domain-level conflict-detection and
// copy-formatting coverage of that shape.
//
// It must also fail closed on the pre-save existence check. `POST /api/sensors/history/exists`
// (routes/sensors.js) returns 200 with the selected source's payload and may return a non-200 when
// that source is unavailable. No non-200 outcome may be read as "no conflicts" — a
// real conflict could exist and go undetected, silently merging into the wrong series. Save must
// block with grounded, generic copy (no purge option, no internal status/route jargon) until a
// successful 200 response either confirms no conflicts or the keeper explicitly keeps a known one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';

function sensorRowFixture({ channel = 0, terrarium = 'primary', label = 'Warm Side' } = {}) {
  return `
    <div class="sensor-probe-row" data-channel="${channel}">
      <select class="sensor-probe-terrarium"><option value="${terrarium}" selected>${terrarium}</option></select>
      <input class="sensor-probe-label" value="${label}">
    </div>
  `;
}

describe('Settings sensor assignment: history reuse save flow (post server-cutover)', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="sensor-assignment-body">${sensorRowFixture()}</div>
      <div id="sensor-assignment-actions">
        <button id="btn-save-sensor-map">Save Sensor Assignment</button>
        <button id="btn-rescan-sensors">Rescan</button>
      </div>
    `;
    // No prior snapshot for this channel, so the assignment is treated as new/changed and any
    // reported history is a reuse conflict (see domain/sensor-assignment.js computeHistoryReuseConflicts).
    appState.lastSensorScanByChannel = {};
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers only Keep & save / Cancel — no purge option — and never sends a purge field', async () => {
    const showConfirmDialog = vi.fn().mockResolvedValue(true); // keep
    const showToast = vi.fn();
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/history/exists')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side', has_history: true, last: '2024-01-01T00:00:00.000Z' }] })
        });
      }
      if (String(url).includes('/api/sensors/map')) {
        // Short-circuit with a failure so the test doesn't need to model the full reload path;
        // what matters here is the exact request body the save flow sent.
        return Promise.resolve({ ok: false, json: () => Promise.resolve({ error: 'boom' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    init({ deps: { showConfirmDialog, showToast, escapeHtml: String }, actions: {} });
    setupSensorAssignment();
    document.getElementById('btn-save-sensor-map').dispatchEvent(new window.Event('click', { bubbles: true }));
    await vi.waitFor(() => expect(showConfirmDialog).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/map'))).toBe(true));

    // Exactly one confirmation dialog: the merge/keep prompt. No second "start fresh"/purge dialog.
    expect(showConfirmDialog).toHaveBeenCalledTimes(1);
    const dialogArgs = showConfirmDialog.mock.calls[0][0];
    expect(dialogArgs.confirmLabel).toBe('Keep & save');
    expect(dialogArgs.title).not.toMatch(/purge/i);
    expect(JSON.stringify(dialogArgs)).not.toMatch(/purge/i);
    // has_history + last is presented as plain existing-history language with an accessible,
    // locale-formatted last-seen time — never a reading count (the backend no longer sends one).
    expect(dialogArgs.message).toContain('existing history, last reading');
    expect(dialogArgs.message).toContain(new Date('2024-01-01T00:00:00.000Z').toLocaleString());
    expect(dialogArgs.message).not.toMatch(/\d+ reading/i);

    const mapCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/api/sensors/map'));
    expect(mapCall).toBeTruthy();
    const sentBody = JSON.parse(mapCall[1].body);
    expect(sentBody).toEqual({ probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }] });
    expect(sentBody.purge).toBeUndefined();
  });

  it('cancelling the legacy keep prompt stops the save without claiming history was purged', async () => {
    const showConfirmDialog = vi.fn().mockResolvedValue(false); // decline merge
    const showToast = vi.fn();
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/history/exists')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side', has_history: true }] })
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    init({ deps: { showConfirmDialog, showToast, escapeHtml: String }, actions: {} });
    setupSensorAssignment();
    document.getElementById('btn-save-sensor-map').dispatchEvent(new window.Event('click', { bubbles: true }));
    await vi.waitFor(() => expect(showConfirmDialog).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));

    // Only the merge prompt is shown once; declining stops the save entirely (no PUT call).
    expect(showConfirmDialog).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/map'))).toBe(false);
    expect(showToast).toHaveBeenCalledTimes(1);
    const [message] = showToast.mock.calls[0];
    expect(message).toMatch(/cancelled/i);
    expect(message).not.toMatch(/purge/i);
    expect(message).not.toMatch(/clear/i);
  });

  it('reports a generic offline sensor hub message without naming internal hardware identity', async () => {
    const showConfirmDialog = vi.fn().mockResolvedValue(true);
    const showToast = vi.fn();
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/history/exists')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ probes: [] }) });
      }
      if (String(url).includes('/api/sensors/map')) {
        return Promise.resolve({ ok: false, json: () => Promise.resolve({ code: 'PI_OFFLINE' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    init({ deps: { showConfirmDialog, showToast, escapeHtml: String }, actions: {} });
    setupSensorAssignment();
    document.getElementById('btn-save-sensor-map').dispatchEvent(new window.Event('click', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(showToast).toHaveBeenCalledWith('Sensor hub is offline.', 'error');
  });

  // The existence check's exact response shape/status for any given deployment state is a
  // backend concern (lib/services/sensors.js checkHistoryPresence); the frontend only needs to
  // treat every non-200 as unresolved rather than silently merging history. 410 is one real
  // status the route can answer.
  it('blocks save with a grounded error — no dialog, no PUT — when the existence check answers a non-200 status (e.g. 410)', async () => {
    const showConfirmDialog = vi.fn();
    const showToast = vi.fn();
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/history/exists')) {
        return Promise.resolve({
          ok: false,
          status: 410,
          json: () => Promise.resolve({ code: 'SENSOR_HISTORY_UNAVAILABLE', error: 'Sensor history could not be checked.' })
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    init({ deps: { showConfirmDialog, showToast, escapeHtml: String }, actions: {} });
    setupSensorAssignment();
    document.getElementById('btn-save-sensor-map').dispatchEvent(new window.Event('click', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/map'))).toBe(false);
    expect(showToast).toHaveBeenCalledTimes(1);
    const [message, tone] = showToast.mock.calls[0];
    expect(tone).toBe('error');
    expect(message).not.toMatch(/purge/i);
    // Grounded, generic copy: no internal route/status jargon or hardware identity leaked to the keeper.
    expect(message).not.toMatch(/410|SENSOR_HISTORY_UNAVAILABLE|authoritative|pi\b/i);
  });

  // 503 (sensor hub unreachable, e.g. piOfflinePayload()) is another real non-200 the route can
  // answer. That is also an unresolved check, not "no conflicts" — it must block identically to
  // the case above.
  it('blocks save with the same grounded error when the existence check answers 503 (hub unreachable)', async () => {
    const showConfirmDialog = vi.fn();
    const showToast = vi.fn();
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/history/exists')) {
        return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ code: 'PI_OFFLINE', error: 'Sensor hub offline' }) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    init({ deps: { showConfirmDialog, showToast, escapeHtml: String }, actions: {} });
    setupSensorAssignment();
    document.getElementById('btn-save-sensor-map').dispatchEvent(new window.Event('click', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/map'))).toBe(false);
    expect(showToast).toHaveBeenCalledWith('Could not check for existing sensor history right now. Try saving again in a moment.', 'error');
  });

  it('blocks save the same way when the existence check throws (network/transport failure)', async () => {
    const showConfirmDialog = vi.fn();
    const showToast = vi.fn();
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/history/exists')) {
        return Promise.reject(new Error('network down'));
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    init({ deps: { showConfirmDialog, showToast, escapeHtml: String }, actions: {} });
    setupSensorAssignment();
    document.getElementById('btn-save-sensor-map').dispatchEvent(new window.Event('click', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/map'))).toBe(false);
    expect(showToast).toHaveBeenCalledWith('Could not check for existing sensor history right now. Try saving again in a moment.', 'error');
  });

  it('still proceeds straight to save when the existence check succeeds and reports no conflicts', async () => {
    const showConfirmDialog = vi.fn();
    const showToast = vi.fn();
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/history/exists')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ probes: [] }) });
      }
      if (String(url).includes('/api/sensors/map')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);

    init({ deps: { showConfirmDialog, showToast, escapeHtml: String }, actions: {} });
    setupSensorAssignment();
    document.getElementById('btn-save-sensor-map').dispatchEvent(new window.Event('click', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(showConfirmDialog).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/map'))).toBe(true);
  });
});
