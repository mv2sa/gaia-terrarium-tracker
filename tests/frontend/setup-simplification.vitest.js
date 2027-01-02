import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSetupValidationHtml } from '../../public/app/features/setup-validation.js';
import { init, loadSetupValidation, setupSetupValidationControls } from '../../public/app/features/onboarding/index.js';
import { appState } from '../../public/app/app-state.js';

const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const check = (status, extra = {}) => ({ id: 'sensors', label: 'Sensor evidence', summary: 'Cached reading from 2026-09-08T12:00:00Z', status, ...extra });
beforeEach(() => { document.body.innerHTML = '<div id="setup-validation-body"></div><button id="btn-refresh-setup-validation">Refresh checks</button>'; });
afterEach(() => vi.unstubAllGlobals());

describe('compact passed setup checks', () => {
  it.each(['redirect', 'parse', 'null', 'error'])('keeps an unreadable %s response out of restored setup checks', async kind => {
    init({ state: appState, deps: { escapeHtml: escape } });
    const json = vi.fn(async () => {
      if (kind === 'parse') throw new SyntaxError('raw body');
      return kind === 'redirect' ? { global_checks: [], terrariums: [] } : null;
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: kind !== 'error', redirected: kind === 'redirect', json })));
    expect(await loadSetupValidation({ verifyRestore: true })).toBeUndefined();
    expect(document.getElementById('setup-validation-body').textContent).toBe('Could not load setup validation: Failed to load setup validation');
    expect(json).toHaveBeenCalledTimes(Number(kind !== 'redirect'));
  });

  it.each([true, false])('uses a safe retest message on an unreadable response (ok: %s)', async ok => {
    const showToast = vi.fn();
    init({ state: appState, deps: { showToast, escapeHtml: escape, apiPathForTerrarium: path => path } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ global_checks: [check('warning')] }) })
      .mockResolvedValueOnce({ ok, json: async () => { if (ok) throw new SyntaxError('raw body'); return null; } }));
    setupSetupValidationControls();
    await loadSetupValidation();
    const button = document.querySelector('[data-action="setup-retest"]');
    button.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledExactlyOnceWith('Setup retest failed', 'error'));
    expect(button.disabled).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['ok', {}, true], ['warning', {}, false], ['error', {}, false], ['future', {}, false],
    ['ok', { check_state: 'unavailable' }, false], ['ok', { check_state: 'stale' }, false],
    ['ok', { review_state: 'unavailable' }, false], ['ok', { check_state: 'future' }, false],
    ['ok', { check_state: 'fresh' }, true]
  ])('keeps %s %j visible unless explicitly passed', (status, extra, passed) => {
    document.getElementById('setup-validation-body').innerHTML = buildSetupValidationHtml({
      global_checks: [check(status, extra)], terrariums: [{ name: 'Mixed enclosure', terrarium_id: 'synthetic', status: 'ok', capability_checks: [check('error'), check('ok', { id: 'camera' })] }]
    }, escape);
    const row = document.querySelector('[data-setup-terrarium-id=""]');
    expect(Boolean(row.closest('details'))).toBe(passed);
    document.querySelectorAll('details').forEach(details => {
      expect(details.open).toBe(false);
      expect(details.querySelector('summary').textContent).toMatch(/^Passed checks \(\d+\)$/);
      expect(details.querySelector('.error, .warning, .info')).toBeNull();
    });
    expect(document.querySelector('.setup-terrarium-group .error').closest('details')).toBeNull();
    expect(document.querySelector('[data-terrarium-id="synthetic"]')).not.toBeNull();
    expect(row.textContent).toContain('Cached reading from 2026-09-08T12:00:00Z');
  });

  it('retains timestamps and escaped summaries', () => {
    const html = buildSetupValidationHtml({ checked_at: '2026-09-08T12:01:00Z', live_checks_performed: true, global_checks: [check('ok', { summary: '<script>private</script>', checked_at: '2026-09-08T12:00:00Z' })] }, escape);
    expect(html).toContain('Live sensor readings and timestamps were checked');
    expect(html).toContain('<time>2026-09-08T12:01:00Z</time>');
    expect(html).toContain('<time>2026-09-08T12:00:00Z</time>');
    expect(html).not.toContain('<script>');
  });

  it('moves focused successful retest into its closed passed summary', async () => {
    appState.activeTerrarium = 'synthetic';
    appState.setupValidationGeneration = 0;
    init({ state: appState, deps: { escapeHtml: escape, captureRequestContext: () => ({ terrarium: appState.activeTerrarium }), requestContextIsCurrent: ctx => ctx.terrarium === appState.activeTerrarium, apiPathForTerrarium: (path, id) => `${path}?terrarium=${id}` } });
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ global_checks: [check('warning')] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => check('ok') })
      .mockResolvedValue({ ok: true, json: async () => ({ global_checks: [check('ok')] }) });
    vi.stubGlobal('fetch', fetchMock);
    setupSetupValidationControls();
    await loadSetupValidation();
    const retest = document.querySelector('[data-action="setup-retest"]');
    retest.focus();
    retest.click();
    await vi.waitFor(() => expect(document.activeElement.tagName).toBe('SUMMARY'));
    expect(document.activeElement.closest('details').open).toBe(false);
    expect(fetchMock.mock.calls[1][0]).toContain('terrarium=synthetic');
    expect(fetchMock.mock.calls[1][1].body).toBe('{"checkId":"sensors"}');
  });

  it('ignores a retest completed after switching enclosure', async () => {
    appState.activeTerrarium = 'synthetic-a';
    appState.setupValidationGeneration = 0;
    const toast = vi.fn();
    init({ state: appState, deps: { showToast: toast, escapeHtml: escape, captureRequestContext: () => ({ terrarium: appState.activeTerrarium }), requestContextIsCurrent: ctx => ctx.terrarium === appState.activeTerrarium, apiPathForTerrarium: (path, id) => `${path}?terrarium=${id}` } });
    let resolveRetest;
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ global_checks: [check('warning')] }) })
      .mockImplementationOnce(() => new Promise(resolve => { resolveRetest = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    setupSetupValidationControls();
    await loadSetupValidation();
    document.querySelector('[data-action="setup-retest"]').click();
    appState.activeTerrarium = 'synthetic-b';
    resolveRetest({ ok: true, json: async () => check('ok') });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(toast).not.toHaveBeenCalled();
    expect(document.querySelector('.setup-passed-checks')).toBeNull();
  });

  it('omits the retired privacy card from settings data protection tab', () => {
    document.body.innerHTML = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
    expect(document.getElementById('privacy-data-flow-section')).toBeNull();
  });
});
