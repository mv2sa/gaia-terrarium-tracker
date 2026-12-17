import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { initializeExperimentalFeatures } from '../../public/app/features/experimental-features.js';
import { syncSmartPlugSync } from '../../public/app/features/settings/smart-plug-sync.js';
import {
  TELEMETRY_DISCLAIMER,
  formatPlugTemperature,
  formatEnergyWh,
  formatRelativeAge,
  buildTelemetryMetrics,
  renderPlugTelemetryBlock
} from '../../public/app/features/settings/smart-plug-sync-telemetry.js';
import {
  maxOverrideDurationSec,
  presetsForOverride,
  formatCountdown,
  overrideConfirmCopy,
  updateVisibleOverrideCountdowns
} from '../../public/app/features/settings/smart-plug-sync-override.js';

const root = '/api/smart-plug-sync';
const flags = '/api/experimental-features';
const enclosure = 'fern-lab';
const timezone = 'America/New_York';
const setupFragment = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');
const fansFragment = readFileSync('public/html/13-tab-settings-environment-schedules-crew.html', 'utf8');
const section = (fragment, id) => fragment.match(new RegExp(`<section[^>]*id="${id}"[\\s\\S]*?<\\/section>`))[0];
const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

let lifecycle;
afterEach(() => { lifecycle?.abort(); vi.useRealTimers(); });

describe('Smart Plug Sync telemetry, manual override, and operational audit UI', () => {
  it('formats electrical telemetry accurately, converts plug internal temperature, and keeps non-equipment-proof framing', () => {
    expect(formatPlugTemperature(36.5, 'c')).toBe('Plug 36.5 °C');
    expect(formatPlugTemperature(36.5, 'f')).toBe('Plug 97.7 °F');
    expect(formatPlugTemperature(null, 'c')).toBeNull();
    expect(formatEnergyWh(145.67)).toBe('145.7 Wh');
    expect(formatEnergyWh(1520)).toBe('1.52 kWh');
    expect(formatEnergyWh(null)).toBeNull();
    const now = Date.parse('2026-12-14T12:00:00Z');
    expect(formatRelativeAge(now - 3000, now)).toBe('just now');
    expect(formatRelativeAge(now - 35000, now)).toBe('35s ago');
    expect(formatRelativeAge(now - 180000, now)).toBe('3m ago');
    expect(formatRelativeAge(now - 7200000, now)).toBe('2h ago');
    expect(formatRelativeAge(now - 200000000, now)).toBe('2d ago');

    const metrics = buildTelemetryMetrics({ apowerW: 0, voltageV: 120.2, currentA: 0, aenergyWh: 12.3, internalTempC: 32 }, 'c');
    expect(metrics).toEqual(['0.0 W', '120.2 V', '0.00 A', '12.3 Wh', 'Plug 32.0 °C']);

    const box = document.createElement('div');
    renderPlugTelemetryBlock(box, {
      health: { reachability: 'reachable', lastCheckedMs: now - 15000 },
      telemetry: { sampledAtMs: now - 15000, output: false, apowerW: 5.2, voltageV: 120.1, internalTempC: 79.4, errors: ['overtemp'] }
    }, { tempUnit: 'f', nowMs: now, showDisclaimer: true });
    expect(box.hidden).toBe(false);
    expect(box.textContent).toContain('Reachable');
    expect(box.textContent).toContain('Fault: Overtemp');
    expect(box.textContent).toContain('power draw reported while relay is Off');
    expect(box.textContent).toContain('Plug 174.9 °F');
    expect(box.textContent).toContain(TELEMETRY_DISCLAIMER);

    renderPlugTelemetryBlock(box, {
      health: { reachability: 'unreachable', lastCheckedMs: now, lastSeenMs: null }, telemetry: null
    }, { nowMs: now });
    expect(box.textContent).toContain('Unreachable');
    expect(box.textContent).not.toContain('Last seen');
    renderPlugTelemetryBlock(box, {
      health: { reachability: 'unreachable', lastCheckedMs: now, lastSeenMs: now - 120000 }, telemetry: null
    }, { nowMs: now });
    expect(box.textContent).toContain('Last seen 2m ago');
  });

  it('computes per-load override ceilings, countdowns, and animal-safety confirmation copy', () => {
    expect(maxOverrideDurationSec({ target: 'mist_king', output: true })).toBe(300);
    expect(maxOverrideDurationSec({ target: 'hardware:hw_11111111', hardwareType: 'pump', output: true })).toBe(600);
    expect(maxOverrideDurationSec({ target: 'hardware:hw_11111111', hardwareType: 'pump', output: false })).toBe(3600);
    expect(maxOverrideDurationSec({ target: 'main_lights', output: true })).toBe(3600);
    expect(presetsForOverride({ target: 'fogger', output: true }).at(-1).sec).toBe(300);
    expect(presetsForOverride({ target: 'hardware:hw_11111111', hardwareType: 'pump', output: true }).at(-1).sec).toBe(600);
    expect(presetsForOverride({ target: 'main_lights', output: true }).at(-1).sec).toBe(3600);

    expect(formatCountdown(0)).toBe('Expiring…');
    expect(formatCountdown(45000)).toBe('45s');
    expect(formatCountdown(905000)).toBe('15m 05s');
    expect(formatCountdown(3660000)).toBe('1h 1m');

    const heatCopy = overrideConfirmCopy({
      plugLabel: 'Bench 1', targetLabel: 'Basking', target: 'hardware:hw_11111111',
      hardwareType: 'heat', output: true, durationSec: 900, expiresAtMs: Date.parse('2026-12-14T15:00:00Z'), timezone: 'UTC'
    });
    expect(heatCopy.message).toContain('independent external thermostat');
    expect(heatCopy.message).toContain('auto-off countdown');

    const lightCopy = overrideConfirmCopy({
      plugLabel: 'Bench 1', targetLabel: 'Main Lights', target: 'main_lights',
      hardwareType: null, output: true, durationSec: 300, expiresAtMs: Date.parse('2026-12-14T22:05:00Z'), timezone: 'UTC'
    });
    expect(lightCopy.message).toContain('Photoperiod notice');
  });

  it('exercises live probe, manual override start/near-edge/cancel, and operational audit viewer end-to-end', async () => {
    const plug = {
      id: 'plug-1', name: 'Bench bulb', model: 'S4PL-00116US',
      health: { reachability: 'reachable', lastSeenMs: Date.now() - 5000, lastCheckedMs: Date.now() - 5000, consecutiveFailures: 0, lastErrorCode: null, hasElectricalFault: false },
      telemetry: { sampledAtMs: Date.now() - 5000, output: true, apowerW: 14.2, voltageV: 120.3, aenergyWh: 55.4, internalTempC: 36.2, errors: [] }
    };
    let activeOverride = null;
    const fan = { id: 'fan-1', label: 'Day fan', start_time: '08:00', end_time: '20:00', desc: '', max_intensity_pct: 100 };

    document.body.innerHTML = `<div id="tab-settings" class="active">
      <div id="setup-panel" class="settings-subpage-panel">
        ${section(setupFragment, 'experimental-features-section')}${section(setupFragment, 'smart-plug-sync-section')}
      </div>
      <div id="env-panel" class="settings-subpage-panel" hidden>
        <div id="settings-lighting-section"><table id="table-main-lights"><tbody></tbody></table>${section(fansFragment, 'smart-plug-main-lights-section')}<table id="table-uvb-lights"><tbody></tbody></table>${section(fansFragment, 'smart-plug-uvb-lights-section')}</div>
        <div id="settings-water-cycles-section"><table id="table-fogger"><tbody></tbody></table>${section(fansFragment, 'smart-plug-fogger-section')}<table id="table-mist-king"><tbody></tbody></table>${section(fansFragment, 'smart-plug-mist-king-section')}</div>
        <div id="settings-fans-section"><table id="table-ventilation"><tbody></tbody></table>${section(fansFragment, 'smart-plug-fan-section')}</div>
      </div></div>`;
    const tr = document.querySelector('#table-ventilation tbody').insertRow();
    for (const [f, v] of Object.entries({ label: fan.label, start: fan.start_time, end: fan.end_time, desc: fan.desc, 'max-intensity': fan.max_intensity_pct })) {
      const inp = document.createElement('input');
      inp.className = `input-${f}`;
      inp.value = String(v);
      tr.insertCell().append(inp);
    }

    const calls = [];
    let nearEdgeOnce = true;
    let cooling = true;
    let statusUnavailable = false;
    let bindingStatus = 'synced';
    let linked = true;
    const auditPayload = {
      events: [{
        v: 1, id: 'ev-1', ts: '2026-12-14T14:00:00.000Z', severity: 'critical',
        category: 'telemetry', event: 'power_fault_detected', outcome: 'failed',
        actor: { type: 'device', userId: null }, terrariumId: enclosure, target: 'ventilation',
        bindingId: 'b-1', plugId: plug.id, plugName: plug.name, reason: 'overtemp',
        details: { faults: ['overtemp'], apowerW: 45.2, repeatCount: 2 }
      }],
      hasMore: true, nextCursor: 'ev-1', unparseableLines: 1,
      storage: { activeBytes: 2048, rotatedBytes: 0, maxTotalBytes: 4 * 1024 * 1024, writeErrorCount: 1 },
      summary24h: { faults: 1, criticals: 1, overrides: 2, triggerRuns: 3 }
    };
    const makeSnapshot = () => ({
      available: true, timezone, plugs: [plug],
      bindings: linked ? [{
        id: 'b-1', terrariumId: enclosure, target: 'ventilation', plugId: plug.id, status: bindingStatus,
        ...(activeOverride ? { override: activeOverride } : {})
      }] : []
    });

    const auth = { enabled: true, authenticated: true, role: 'owner', userId: 'owner-1' };
    const ctx = {
      state: {
        auth, demoModeActive: false, activeTerrarium: enclosure, baselineFormTerrarium: enclosure,
        currentConfig: { temperatureUnit: 'c' },
        currentBaseline: { schedules: { ventilation: { timer: [fan] } } }
      },
      deps: {
        document, window,
        showConfirmDialog: vi.fn(async () => true),
        switchSettingsSubPage: vi.fn(async () => {
          document.getElementById('setup-panel').hidden = false;
          document.getElementById('env-panel').hidden = true;
          return true;
        }),
        hasPendingSettingsWrite: () => false,
        fetch: vi.fn(async (url, options = {}) => {
          calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
          if (url === '/api/auth/status') return response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'owner-1' } });
          if (url === '/api/demo/status') return response({ provisioned: false });
          if (url === flags) return response({ features: { keeper_ai: false, blue_whale: false, smart_plug_sync: true } });
          if (url === `${root}/plugs/probe`) {
            plug.telemetry.voltageV = 120.5;
            return response(makeSnapshot());
          }
          if (url.startsWith(`${root}/audit`)) return response(auditPayload);
          if (url.startsWith(`${root}/override`)) {
            if (options.method === 'POST') {
              if (nearEdgeOnce) {
                nearEdgeOnce = false;
                return response({ code: 'SMART_PLUG_SYNC_NEAR_EDGE', maxAllowedSec: 240 }, 409);
              }
              if (cooling) {
                cooling = false;
                return response({ code: 'SMART_PLUG_SYNC_COOLDOWN' }, 409);
              }
              const body = JSON.parse(options.body);
              activeOverride = {
                id: 'ov-99', output: body.output, durationSec: body.durationSec,
                requestedAtMs: Date.now(), appliedAtMs: Date.now(), expiresAtMs: Date.now() + body.durationSec * 1000,
                state: 'active', hardwareTimerExpected: true
              };
              return response(makeSnapshot());
            }
            activeOverride.state = 'cancelling';
            return response(makeSnapshot());
          }
          if (url === root) return statusUnavailable ? response({}, 503) : response(makeSnapshot());
          throw new Error(`Unexpected fetch ${url}`);
        })
      }
    };

    lifecycle = new AbortController();
    await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });

    // Setup surface renders live telemetry + Check now button
    await vi.waitFor(() => expect(document.querySelector('[data-plug-probe]')).not.toBeNull());
    expect(document.getElementById('smart-plug-list').textContent).toContain('14.2 W');
    expect(document.getElementById('smart-plug-list').textContent).toContain('Plug 36.2 °C');
    const probe = document.querySelector('[data-plug-probe]');
    probe.focus();
    probe.click();
    await vi.waitFor(() => expect(document.getElementById('smart-plug-list').textContent).toContain('120.5 V'));
    expect(calls.some(c => c.url === `${root}/plugs/probe` && c.method === 'POST')).toBe(true);
    expect(document.activeElement).toBe(probe);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(plug.telemetry.sampledAtMs + 120000);
    try { syncSmartPlugSync(ctx); } finally { clock.mockRestore(); }
    expect(document.getElementById('smart-plug-list').textContent).toContain('Read 2m ago');
    expect(document.activeElement).toBe(probe);
    ctx.state.currentConfig.temperatureUnit = 'f';
    syncSmartPlugSync(ctx);
    expect(document.getElementById('smart-plug-list').textContent).toContain('Plug 97.2 °F');

    // Opening Operational Audit Log loads events, summary, storage warning, filters, and download links
    const auditDetails = document.getElementById('smart-plug-audit-details');
    auditDetails.open = true;
    auditDetails.dispatchEvent(new Event('toggle'));
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-list').children).toHaveLength(1));
    expect(document.getElementById('smart-plug-audit-summary').textContent).toContain('1 fault');
    expect(document.getElementById('smart-plug-audit-warning').textContent).toContain('write failure');
    expect(document.getElementById('smart-plug-audit-warning').textContent).toContain('incomplete log line');
    expect(document.getElementById('smart-plug-audit-download-sanitized').href).toContain('mode=sanitized');

    // Change filter triggers filtered query
    const sevSelect = document.getElementById('smart-plug-audit-severity');
    sevSelect.value = 'faults';
    sevSelect.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(calls.some(c => c.url.includes('faultsOnly=1'))).toBe(true));

    // Switch to Environmental Setup surface -> telemetry + override controls appear
    document.getElementById('setup-panel').hidden = true;
    document.getElementById('env-panel').hidden = false;
    await vi.waitFor(() => expect(document.querySelector('#smart-plug-fan-section [data-plug-override-start]')).not.toBeNull());
    expect(document.querySelector('#smart-plug-fan-section [data-plug-telemetry]').textContent).toContain('14.2 W');
    expect(document.querySelector('#smart-plug-fan-section [data-plug-telemetry]').textContent).toContain('Plug 97.2 °F');

    // First Start Override hits 409 NEAR_EDGE and surfaces exact maxAllowedSec guidance
    document.querySelector('#smart-plug-fan-section [data-plug-override-start]').click();
    await vi.waitFor(() => expect(document.querySelector('#smart-plug-fan-section [data-plug-override-error]').textContent).toContain('240 seconds'));

    // A known refusal must not present an uncertain mutation or stale the snapshot.
    document.querySelector('#smart-plug-fan-section [data-plug-override-start]').click();
    await vi.waitFor(() => expect(document.querySelector('#smart-plug-fan-section [data-plug-override-error]').textContent).toContain('cooldown'));
    expect(document.querySelector('#smart-plug-fan-section [data-plug-status]').dataset.state).not.toBe('stale');
    expect(document.querySelector('#smart-plug-fan-section').textContent).not.toContain('Unplug the test bulb now');
    // Start Override succeeds -> active override banner + live countdown + Cancel button render
    const start = document.querySelector('#smart-plug-fan-section [data-plug-override-start]');
    start.closest('details').open = true;
    start.focus();
    start.click();
    await vi.waitFor(() => expect(document.querySelector('#smart-plug-fan-section [data-plug-override-cancel]')).not.toBeNull());
    expect(updateVisibleOverrideCountdowns(document.getElementById('tab-settings'))).toBe(true);

    // Repainting the same active override leaves the keyboard target in place.
    const cancel = document.querySelector('#smart-plug-fan-section [data-plug-override-cancel]');
    expect(document.activeElement).toBe(cancel);
    syncSmartPlugSync(ctx);
    expect(document.activeElement).toBe(cancel);
    const fanPanel = document.getElementById('smart-plug-fan-section');
    const retry = fanPanel.querySelector('[data-plug-retry]');
    statusUnavailable = true;
    retry.click();
    await vi.waitFor(() => expect(fanPanel.querySelector('[data-plug-status]').dataset.state).toBe('stale'));
    expect(fanPanel.querySelector('[data-plug-status-detail]').textContent).not.toContain('active on plug');
    expect(fanPanel.querySelector('.smart-plug-override-meta').textContent).toContain('Override state unverified');
    statusUnavailable = false;
    retry.click();
    await vi.waitFor(() => expect(fanPanel.querySelector('[data-plug-status]').dataset.state).toBe('override'));
    bindingStatus = 'pending';
    retry.click();
    await vi.waitFor(() => expect(fanPanel.querySelector('[data-plug-status-detail]').textContent).toContain('Override state unverified'));
    expect(fanPanel.querySelector('.smart-plug-override-meta').textContent).toContain('Override state unverified');
    activeOverride.overdue = true;
    retry.click();
    await vi.waitFor(() => expect(fanPanel.querySelector('[data-plug-status-detail]').textContent).toContain('deadline passed'));
    expect(fanPanel.querySelector('.smart-plug-override-meta').textContent).toContain('Waiting for the plug to verify');
    fanPanel.querySelector('[data-plug-override-cancel]').focus();
    fanPanel.querySelector('[data-plug-override-cancel]').click();
    await vi.waitFor(() => expect(fanPanel.querySelector('.smart-plug-override-meta').textContent).toContain('Cancellation requested'));
    expect(fanPanel.querySelector('[data-plug-override-cancel]').getAttribute('aria-disabled')).toBe('true');
    activeOverride = null;
    bindingStatus = 'synced';
    retry.click();
    await vi.waitFor(() => expect(document.querySelector('#smart-plug-fan-section [data-plug-override-cancel]')).toBeNull());
    expect(document.activeElement).toBe(fanPanel.querySelector('[data-plug-override-disclosure] summary'));

    // Custom seconds validation (<10 rejected inline without fetch), plug fault refusal, and invalid refusal
    const durSel = document.querySelector('#smart-plug-fan-section [data-plug-override-duration]');
    durSel.value = 'custom';
    durSel.dispatchEvent(new Event('change', { bubbles: true }));
    const customInp = document.querySelector('#smart-plug-fan-section [data-plug-override-custom]');
    customInp.value = '5';
    document.querySelector('#smart-plug-fan-section [data-plug-override-start]').click();
    expect(document.querySelector('#smart-plug-fan-section [data-plug-override-error]').textContent).toContain('between 10 and 3600');

    // Unlinking and relinking must restore the same meter sample even when its visual key is identical.
    const meter = fanPanel.querySelector('[data-plug-telemetry]');
    const frozenClock = vi.spyOn(Date, 'now').mockReturnValue(plug.telemetry.sampledAtMs + 35000);
    try {
      syncSmartPlugSync(ctx);
      expect(meter.textContent).toContain('14.2 W');
      linked = false;
      retry.click();
      await vi.waitFor(() => expect(meter.hidden).toBe(true));
      linked = true;
      retry.click();
      await vi.waitFor(() => expect(meter.textContent).toContain('14.2 W'));
      expect(meter.hidden).toBe(false);
    } finally { frozenClock.mockRestore(); }
  });

  it('covers audit pagination, category/plug filters, refresh, empty/error states, and Needs attention deep link', async () => {
    const plugA = {
      id: 'plug-a', name: 'Bench A', model: 'S4PL-00116US',
      health: { reachability: 'unreachable', lastCheckedMs: Date.now() - 60000, consecutiveFailures: 2, lastErrorCode: 'transport', hasElectricalFault: true },
      telemetry: { sampledAtMs: Date.now() - 60000, output: false, apowerW: 0, errors: ['overpower'] }
    };
    const fan = { id: 'fan-1', label: 'Day fan', start_time: '08:00', end_time: '20:00', desc: '', max_intensity_pct: 100 };
    document.body.innerHTML = `<div id="tab-settings" class="active">
      <div id="setup-panel" class="settings-subpage-panel" hidden>
        ${section(setupFragment, 'experimental-features-section')}${section(setupFragment, 'smart-plug-sync-section')}
      </div>
      <div id="env-panel" class="settings-subpage-panel">
        <div id="settings-lighting-section"><table id="table-main-lights"><tbody></tbody></table>${section(fansFragment, 'smart-plug-main-lights-section')}<table id="table-uvb-lights"><tbody></tbody></table>${section(fansFragment, 'smart-plug-uvb-lights-section')}</div>
        <div id="settings-water-cycles-section"><table id="table-fogger"><tbody></tbody></table>${section(fansFragment, 'smart-plug-fogger-section')}<table id="table-mist-king"><tbody></tbody></table>${section(fansFragment, 'smart-plug-mist-king-section')}</div>
        <div id="settings-fans-section"><table id="table-ventilation"><tbody></tbody></table>${section(fansFragment, 'smart-plug-fan-section')}</div>
      </div></div>`;
    const tr = document.querySelector('#table-ventilation tbody').insertRow();
    for (const [f, v] of Object.entries({ label: fan.label, start: fan.start_time, end: fan.end_time, desc: fan.desc, 'max-intensity': fan.max_intensity_pct })) {
      const inp = document.createElement('input');
      inp.className = `input-${f}`;
      inp.value = String(v);
      tr.insertCell().append(inp);
    }

    let auditMode = 'page1';
    let probeFails = true;
    const calls = [];
    const snap = () => ({
      available: true, timezone, plugs: [plugA],
      bindings: [{
        id: 'b-att', terrariumId: enclosure, target: 'ventilation', plugId: plugA.id, status: 'attention', reason: 'unknown-mutation',
        override: { id: 'ov-att', output: true, durationSec: 300, state: 'active', expiresAtMs: Date.now() + 300000 }
      }]
    });
    const ctx = {
      state: {
        auth: { enabled: true, authenticated: true, role: 'owner', userId: 'owner-1' },
        demoModeActive: false, activeTerrarium: enclosure, baselineFormTerrarium: enclosure,
        currentBaseline: { schedules: { ventilation: { timer: [fan] } } }
      },
      deps: {
        document, window,
        showConfirmDialog: vi.fn(async () => true),
        switchSettingsSubPage: vi.fn(async () => {
          document.getElementById('setup-panel').hidden = false;
          document.getElementById('env-panel').hidden = true;
          return true;
        }),
        hasPendingSettingsWrite: () => false,
        fetch: vi.fn(async (url, options = {}) => {
          calls.push({ url, method: options.method || 'GET' });
          if (url === '/api/auth/status') return response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'owner-1' } });
          if (url === '/api/demo/status') return response({ provisioned: false });
          if (url === flags) return response({ features: { keeper_ai: false, blue_whale: false, smart_plug_sync: true } });
          if (url === `${root}/plugs/probe`) {
            return probeFails ? response({ code: 'SMART_PLUG_SYNC_BUSY' }, 409) : response(snap());
          }
          if (url.startsWith(`${root}/audit`)) {
            if (auditMode === 'error') return response({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' }, 503);
            if (auditMode === 'empty') {
              return response({
                events: [], hasMore: false, nextCursor: null, unparseableLines: 0,
                storage: { activeBytes: 0, rotatedBytes: 0, maxTotalBytes: 4 * 1024 * 1024, writeErrorCount: 0 },
                summary24h: { faults: 0, criticals: 0, overrides: 0, triggerRuns: 0 }
              });
            }
             if (url.includes('before=ev-p1')) {
              return response({
                events: [{
                  v: 1, id: 'ev-p2', ts: '2026-12-14T11:00:00.000Z', severity: 'warn', category: 'override',
                  event: 'override_started', outcome: 'ok', actor: { type: 'owner', userId: 'owner-1' },
                  terrariumId: enclosure, target: null, bindingId: 'b-att', plugId: plugA.id, plugName: plugA.name,
                  details: { durationSec: 300, toggleAfterSec: 300, output: true }
                }],
                 hasMore: true, nextCursor: 'ev-p2', unparseableLines: 0,
                storage: { activeBytes: 1500000, rotatedBytes: 500000, maxTotalBytes: 4 * 1024 * 1024, writeErrorCount: 0 },
                summary24h: { faults: 2, criticals: 0, overrides: 1, triggerRuns: 1 }
              });
            }
            if (url.includes('before=ev-p2')) {
              return response({
                events: [
                  { id: 'ev-p3', ts: '2026-12-14T10:00:00.000Z', severity: 'warn', event: 'plug_registered', outcome: 'failed' },
                  { id: 'ev-p4', ts: '2026-12-14T09:00:00.000Z', severity: 'warn', event: 'plug_removed', outcome: 'refused' }
                ],
                hasMore: false, nextCursor: null
              });
            }
            return response({
              events: [{
                v: 1, id: 'ev-p1', ts: '2026-12-14T12:00:00.000Z', severity: 'info', category: 'trigger',
                event: 'trigger_activated', outcome: 'ok', actor: { type: 'system', userId: null },
                terrariumId: enclosure, target: 'ventilation', bindingId: 'b-att', plugId: plugA.id, plugName: plugA.name,
                details: { metric: 'humidity_pct', direction: 'below', threshold: 65, observedValue: 59, hardwareToggleAfterSec: 60 }
              }],
              hasMore: true, nextCursor: 'ev-p1', unparseableLines: 0,
              storage: { activeBytes: 512, rotatedBytes: 0, maxTotalBytes: 4 * 1024 * 1024, writeErrorCount: 0 },
              summary24h: { faults: 2, criticals: 0, overrides: 1, triggerRuns: 1 }
            });
          }
          if (url === root) return response(snap());
          throw new Error(`Unexpected ${url}`);
        })
      }
    };

    lifecycle = new AbortController();
    await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });

    // Attention binding blocks override and offers View recent faults deep link
    await vi.waitFor(() => expect(document.querySelector('#smart-plug-fan-section [data-plug-open-audit]')).not.toBeNull());
    expect(document.querySelector('#smart-plug-fan-section [data-plug-status-detail]').textContent).not.toContain('active on plug');
    expect(document.querySelector('#smart-plug-fan-section [data-plug-status-detail]').textContent).toContain('Unplug the test bulb now');
    document.querySelector('#smart-plug-fan-section [data-plug-open-audit]').click();
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-details').open).toBe(true));
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-list').children).toHaveLength(1));

    // Load older appends page 2 (including MB storage formatting)
    const more = document.getElementById('smart-plug-audit-more');
    more.focus();
    more.click();
    expect(more.hidden).toBe(false);
    expect(more.getAttribute('aria-disabled')).toBe('true');
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-list').children).toHaveLength(2));
    expect(document.activeElement).toBe(more);
    expect(document.getElementById('smart-plug-audit-summary').textContent).toContain('MB');
    more.click();
    await vi.waitFor(() => expect(more.hidden).toBe(true));
    expect(document.activeElement).toBe(document.getElementById('smart-plug-audit-refresh'));
    const history = document.getElementById('smart-plug-audit-list').textContent;
    expect(history).toContain('Plug registration failed');
    expect(history).toContain('Plug removal refused');

    // Category filter, plug filter, refresh, empty state, and error state
    const cat = document.getElementById('smart-plug-audit-category');
    cat.value = 'override';
    cat.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(calls.some(c => c.url.includes('category=override'))).toBe(true));

    const plugSel = document.getElementById('smart-plug-audit-plug');
    plugSel.value = '';
    plugSel.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-refresh').getAttribute('aria-disabled')).toBe('false'));

    auditMode = 'empty';
    document.getElementById('smart-plug-audit-refresh').click();
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-empty').hidden).toBe(false));
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-refresh').getAttribute('aria-disabled')).toBe('false'));

    auditMode = 'error';
    document.getElementById('smart-plug-audit-refresh').click();
    await vi.waitFor(() => expect(document.getElementById('smart-plug-audit-status').textContent).toContain('Couldn’t load'));

    // Probe failure shows sanitized inventory notice without locking
    document.querySelector('[data-plug-probe]').click();
    await vi.waitFor(() => expect(document.getElementById('smart-plug-inventory-status').textContent).toContain('Couldn’t check plug health'));
  });
});
