import fs from 'node:fs';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { init, setupSupportDiagnosticsControls } from '../../public/app/features/diagnostics/index.js';

let ctx;
beforeEach(() => {
  document.body.innerHTML = '<button id="btn-download-diagnostics"></button><textarea id="diagnostics-feedback-note"></textarea>';
  ctx = { actions: { showToast: vi.fn() } };
  init(ctx);
  URL.createObjectURL = vi.fn(() => 'blob:support');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => new Blob(['support']) })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('retains support-bundle download with explicit feedback and no automatic upload', async () => {
  setupSupportDiagnosticsControls();
  document.getElementById('diagnostics-feedback-note').value = 'Keeper supplied steps';
  document.getElementById('btn-download-diagnostics').click();
  await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('Nothing was uploaded automatically'), 'success'));
  expect(fetch).toHaveBeenCalledWith('/api/diagnostics/bundle', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ feedbackNote: 'Keeper supplied steps' })
  }));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:support');
  expect(document.querySelector('a')).toBeNull();
});

it.each(['http', 'network', 'body'])('restores support controls after a %s failure', async failure => {
  fetch.mockImplementation(async () => {
    if (failure === 'network') throw new Error('Offline');
    return { ok: failure !== 'http', blob: async () => { throw new Error('Unreadable bundle'); } };
  });
  setupSupportDiagnosticsControls();
  document.getElementById('btn-download-diagnostics').click();
  await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.any(String), 'error'));
  expect(document.getElementById('btn-download-diagnostics').disabled).toBe(false);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('has one reporting surface and preserves unrelated Settings protection/support', () => {
  const reports = fs.readFileSync('public/html/06-tab-report.html', 'utf8');
  const settings = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
  const overlays = fs.readFileSync('public/html/15-overlays-lightbox-photo-picker.html', 'utf8');
  expect(reports).toContain('id="reports-form"');
  expect(settings).not.toContain('id="data-report-section"');
  expect(settings).not.toContain('id="llm-timeframe"');
  expect(overlays).not.toContain('overview-data-report-modal');
  expect(settings).not.toContain('id="historical-archive-section"');
  for (const id of ['data-protection-section', 'support-diagnostics-section', 'btn-download-diagnostics']) {
    expect(settings).toContain(`id="${id}"`);
  }
});
