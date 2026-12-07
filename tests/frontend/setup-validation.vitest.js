import { describe, expect, it } from 'vitest';
import {
  setupStatusClass,
  setupStatusLabel,
  renderSetupCheck,
  renderTerrariumSetupGroup,
  buildSetupValidationHtml
} from '../../public/app/features/setup-validation.js';

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>'"]/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  }[ch]));
}

describe('features/setup-validation', () => {
  it('maps status classes and labels conservatively', () => {
    expect(setupStatusClass('ok')).toBe('ok');
    expect(setupStatusClass('warning')).toBe('warning');
    expect(setupStatusClass('error')).toBe('error');
    expect(setupStatusClass('missing')).toBe('info');
    expect(setupStatusLabel('ok')).toBe('OK');
    expect(setupStatusLabel('warning')).toBe('Needs review');
    expect(setupStatusLabel('error')).toBe('Action needed');
    expect(setupStatusLabel('missing')).toBe('Info');
  });

  it('renders retestable checks with escaped copy', () => {
    const html = renderSetupCheck({
      id: 'sensors',
      label: '<Sensors>',
      status: 'warning',
      summary: 'PI_API_URL missing'
    }, escapeHtml);
    expect(html).toContain('&lt;Sensors&gt;');
    expect(html).toContain('Needs review');
    expect(html).toContain('data-action="setup-retest"');
    expect(html).toContain('data-check-id="sensors"');
  });

  it('renders non-retestable unknown checks without a button', () => {
    const html = renderSetupCheck({ id: 'custom', label: 'Custom', status: 'ok' }, escapeHtml);
    expect(html).not.toContain('setup-retest');
  });
  it('does not offer a retired AI retest action', () => {
    expect(renderSetupCheck({ id: 'ai-status', label: 'Historical AI check' }, escapeHtml)).not.toContain('data-action="setup-retest"');
  });

  it('renders terrarium groups and empty capability states', () => {
    expect(renderTerrariumSetupGroup({
      terrarium_id: 'primary',
      name: 'Primary',
      status: 'ok',
      capability_checks: [{ id: 'camera', label: 'Camera', status: 'ok', summary: 'Ready' }]
    }, escapeHtml)).toContain('<summary>');
    expect(renderTerrariumSetupGroup({
      terrarium_id: 'secondary',
      name: 'Secondary',
      status: 'warning',
      capability_checks: [{ id: 'sensors', label: 'Sensors', status: 'warning', summary: 'Review' }]
    }, escapeHtml)).toContain('data-terrarium-id="secondary"');
    expect(renderTerrariumSetupGroup({ name: 'Empty' }, escapeHtml)).toContain('No capability checks yet.');
  });

  it('builds full setup validation card HTML', () => {
    const html = buildSetupValidationHtml({
      overall_status: 'warning',
      live_checks_performed: false,
      global_checks: [{ id: 'storage-notes', label: 'Notes', status: 'ok', summary: 'Ready' }],
      terrariums: [{ terrarium_id: 'primary', name: 'Primary', status: 'info', capability_checks: [] }]
    }, escapeHtml);
    expect(html).toContain('Passive setup summary');
    expect(html).toContain('Notes');
    expect(html).toContain('Primary');
  });

  it('explains the shared live evidence checks for retest and refresh', () => {
    const html = buildSetupValidationHtml({
      overall_status: 'ok',
      live_checks_performed: true,
      global_checks: [],
      terrariums: []
    }, escapeHtml);
    expect(html).toContain('Live sensor readings and timestamps were checked');
    expect(html).toContain('Retest uses the same evidence checks as Refresh');
  });

  it('handles empty payloads without throwing', () => {
    const html = buildSetupValidationHtml({}, escapeHtml);
    expect(html).toContain('No animal terrariums configured yet.');
  });

  it('renders restored backup-point readiness without live retest or activate controls', () => {
    const html = buildSetupValidationHtml({
      overall_status: 'info',
      checked_at: '2026-10-06T12:05:00Z',
      backupCutoff: '2026-10-06T12:00:00Z <cutoff>',
      readiness: {
        historicalReadReady: true,
        liveIngestReady: false,
        hardwareReady: false,
        backupCutoff: '2026-10-06T12:00:00Z <cutoff>'
      },
      global_checks: [
        { id: 'storage-notes', label: 'Notes storage', status: 'ok', summary: 'Readable' },
        { id: 'smtp-email-recovery', label: 'SMTP recovery', status: 'info', summary: 'Not configured' }
      ],
      terrariums: [{
        terrarium_id: 'enclosure-a',
        name: 'Enclosure A',
        status: 'info',
        capability_checks: [
          {
            id: 'camera',
            label: 'Camera',
            status: 'info',
            check_state: 'historical',
            summary: 'Restored installation: camera hardware is offline; historical frames are preserved up to backup cutoff.'
          },
          {
            id: 'sensors',
            label: 'Sensors',
            status: 'info',
            check_state: 'historical',
            code: 'HISTORICAL_RESTORED',
            summary: 'Restored installation: sensor hardware is offline; historical sensor data is read-only up to backup cutoff.'
          }
        ]
      }]
    }, escapeHtml);
    expect(html).toContain('<span class="setup-check-badge info">Historical read-only</span>');
    expect(html).toContain('<time>2026-10-06T12:00:00Z &lt;cutoff&gt;</time>');
    expect(html).not.toContain('<cutoff>');
    expect(html).toContain('Live sensor ingest and hardware are offline');
    expect(html).toContain('live ingest remains disabled pending separate sensor re-enrolment');
    expect(html).toContain('Checked: <time>2026-10-06T12:05:00Z</time>');
    expect(html).not.toContain('data-action="setup-retest"');
    expect(html).not.toContain('<button');
    expect(html).not.toMatch(/activate/i);
  });

  it('resolves restored cutoff fallbacks and handles missing cutoffs gracefully', () => {
    const fromSnake = buildSetupValidationHtml({
      backup_cutoff: '2026-10-06T11:30:00Z',
      readiness: { historicalReadReady: true, liveIngestReady: false, hardwareReady: false }
    }, escapeHtml);
    expect(fromSnake).toContain('<time>2026-10-06T11:30:00Z</time>');

    const fromReadiness = buildSetupValidationHtml({
      readiness: { historicalReadReady: true, liveIngestReady: false, hardwareReady: false, backupCutoff: '2026-10-06T11:45:00Z' }
    }, escapeHtml);
    expect(fromReadiness).toContain('<time>2026-10-06T11:45:00Z</time>');

    const withoutCutoff = buildSetupValidationHtml({
      readiness: { historicalReadReady: true, liveIngestReady: false, hardwareReady: false },
      global_checks: [{ id: 'storage-notes', label: 'Notes', status: 'ok' }],
      terrariums: []
    }, escapeHtml);
    expect(withoutCutoff).toContain('Historical read-only');
    expect(withoutCutoff).toContain('historical data is ready to read.');
    expect(withoutCutoff).not.toContain('up to backup cutoff');
    expect(withoutCutoff).not.toContain('data-action="setup-retest"');
    expect(withoutCutoff).not.toMatch(/activate/i);
  });

  it('keeps normal non-restored rendering unchanged when historicalReadReady is falsy', () => {
    const basePayload = {
      overall_status: 'warning',
      live_checks_performed: false,
      checked_at: '2026-10-06T12:05:00Z',
      global_checks: [{ id: 'storage-notes', label: 'Notes', status: 'ok', summary: 'Ready' }],
      terrariums: [{
        terrarium_id: 'primary',
        name: 'Primary',
        status: 'warning',
        capability_checks: [{ id: 'sensors', label: 'Sensors', status: 'warning', summary: 'Review' }]
      }]
    };
    const withoutReadiness = buildSetupValidationHtml(basePayload, escapeHtml);
    const withFalsyReadiness = buildSetupValidationHtml({
      ...basePayload,
      readiness: { historicalReadReady: false, liveIngestReady: true, hardwareReady: true }
    }, escapeHtml);
    expect(withFalsyReadiness).toBe(withoutReadiness);
    expect(withFalsyReadiness).toContain('Passive setup summary; Retest checks current evidence when available.');
    expect(withFalsyReadiness).toContain('data-action="setup-retest"');
    expect(withFalsyReadiness).not.toContain('Historical read-only');
    expect(renderSetupCheck({ id: 'sensors', label: 'Sensors', status: 'info' }, escapeHtml, { readOnly: true })).not.toContain('data-action="setup-retest"');
    expect(renderTerrariumSetupGroup({
      terrarium_id: 'enclosure-a',
      name: 'Enclosure A',
      status: 'info',
      capability_checks: [{ id: 'camera', label: 'Camera', status: 'info' }]
    }, escapeHtml, { readOnly: true })).not.toContain('data-action="setup-retest"');
  });
});
