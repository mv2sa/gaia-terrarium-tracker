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
});
