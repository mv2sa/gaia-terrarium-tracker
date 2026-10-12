import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { init, readCareSheetFile, setupCareSheetControls, setupEnvironmentTargetControls } from '../../public/app/features/residents/generation.js';
import { init as initSettings } from '../../public/app/features/settings/state.js';
import { init as initProfiles } from '../../public/app/features/residents/care-profiles.js';
import { escapeHtml, escapeAttr } from '../../public/app/domain/html-escape.js';
let ctx, reader;
beforeEach(() => {
  document.body.innerHTML = '<div id="care-profiles"><div class="care-profile-card" data-care-profile-id="example"><input data-care-profile-field="species" value="Example"><input data-care-profile-field="common_name"><select data-care-profile-field="source"><option value="keeper">Keeper</option><option value="imported">Imported</option></select><textarea data-care-profile-field="care_sheet">Manual guidance</textarea><input class="care-profile-file" type="file"><button class="care-profile-download">Download</button></div></div><div id="settings-environment-targets"><input type="number"></div>';
  ctx = { state: {}, deps: { captureRequestContext: () => ({ terrarium: 'custom' }), requestContextIsCurrent: vi.fn(() => true), escapeHtml, escapeAttr }, actions: { showToast: vi.fn(), setEnvironmentTargetSource: vi.fn() } };
  initSettings(ctx); initProfiles(ctx); init(ctx);
  vi.stubGlobal('FileReader', class { constructor() { reader = this; } readAsText = vi.fn(); });
  URL.createObjectURL = vi.fn(() => 'blob:example'); URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function input(file = new File(['care'], 'care.md')) { const element = document.querySelector('.care-profile-file'); Object.defineProperty(element, 'files', { configurable: true, value: [file] }); return element; }
it('imports manual text and marks the draft dirty without any generation', () => {
  const textarea = document.querySelector('textarea');
  const changed = vi.fn(); textarea.addEventListener('input', changed);
  readCareSheetFile(input(), textarea);
  reader.result = '  Imported care\nSecond line  '; reader.onload();
  expect(textarea.value).toBe(reader.result);
  expect(document.querySelector('select').value).toBe('imported');
  expect(changed).toHaveBeenCalled();
  expect(ctx.actions.showToast).toHaveBeenCalledWith('Loaded care sheet from care.md.', 'success');
});
it('rejects oversized files and reports file-read failures', () => {
  readCareSheetFile(input({ size: 1024 * 1024 + 1 }), document.querySelector('textarea'));
  expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('too large'), 'error');
  readCareSheetFile(input(), document.querySelector('textarea'));
  reader.onerror();
  expect(ctx.actions.showToast).toHaveBeenCalledWith('Failed to read the care sheet file.', 'error');
});
it('ignores late reads after scope changes or when the editor was removed', () => {
  const textarea = document.querySelector('textarea');
  readCareSheetFile(input(), textarea);
  ctx.deps.requestContextIsCurrent.mockReturnValue(false); reader.result = 'Stale'; reader.onload();
  expect(textarea.value).toBe('Manual guidance');
  ctx.deps.requestContextIsCurrent.mockReturnValue(true); textarea.remove(); reader.onload();
  expect(textarea.value).toBe('Manual guidance');
});
it('binds file import, Markdown download and manual target source once', () => {
  setupCareSheetControls(); setupCareSheetControls(); setupEnvironmentTargetControls();
  input().dispatchEvent(new Event('change', { bubbles: true }));
  expect(reader.readAsText).toHaveBeenCalled();
  document.querySelector('.care-profile-download').click();
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  document.querySelector('#settings-environment-targets input').dispatchEvent(new Event('input'));
  expect(ctx.actions.setEnvironmentTargetSource).toHaveBeenCalledWith('manual');
  readCareSheetFile(null, document.querySelector('textarea'));
  document.body.replaceChildren(); setupCareSheetControls(); setupEnvironmentTargetControls();
});
it('imports an onboarding care sheet without requiring already-loaded Settings', () => {
  const textarea = document.querySelector('textarea'); textarea.id = 'ob-care-sheet';
  ctx.deps.requestContextIsCurrent.mockReturnValue(false);
  readCareSheetFile(input(), textarea); reader.result = 'Onboarding guidance'; reader.onload();
  expect(textarea.value).toBe('Onboarding guidance');
});
