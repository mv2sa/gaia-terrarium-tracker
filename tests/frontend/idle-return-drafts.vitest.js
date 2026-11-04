// Regression coverage for the pre-unload draft guard in public/app/core/idle-return.js.
//
// A control the user never interacted with has no captured starting value, so it cannot be
// proven to hold unsaved work. The guard must stay silent for browser/extension autofill,
// restored form values, and other features' programmatic input dispatches; otherwise the
// control is treated as a permanent draft and every refresh prompts about non-existent data
// loss. Real, focused user edits must still be protected.
import { afterEach, expect, it, vi } from 'vitest';
import { bindIdleReturn, hasUnsavedDrafts, releaseFieldDrafts } from '../../public/app/core/idle-return.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';

let stop;
let uninstallGuard;
const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;
afterEach(() => {
  stop?.();
  stop = null;
  uninstallGuard?.();
  uninstallGuard = null;
  document.body.innerHTML = '';
  document.body.removeAttribute('data-draft-policy');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function bind({ reload = vi.fn(), rendered = () => true } = {}) {
  document.body.innerHTML = '';
  document.body.setAttribute('data-draft-policy', 'fields');
  uninstallGuard = installUnloadGuard(window);
  stop = bindIdleReturn({ state: {}, deps: {} }, { reload, rendered });
}

function unloadPrevented() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

function append(html) {
  document.body.insertAdjacentHTML('beforeend', html);
  return document.body.lastElementChild;
}

it('does not treat the app trimming edge whitespace on focusout as unsaved work', () => {
  // The reported case: bindAppWhitespaceNormalization trims edge whitespace on focusout and then
  // dispatches `input`. A bare tap on a control whose stored value had edge whitespace therefore
  // recorded a draft -- and blocked every refresh -- with no edit at all.
  bind();
  const input = append('<input id="live-camera-host" value="  192.168.1.50  ">');
  input.focus();
  input.value = '192.168.1.50';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
});

it('self-heals a draft once the control matches its starting value again', () => {
  bind();
  const input = append('<input id="host-2" value="abc">');
  input.focus();
  input.value = 'abcd';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(unloadPrevented()).toBe(true);
  // The app re-saves or normalizes the control without a user event; the guard must not outlive it.
  input.value = '  abc  ';
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
});

it('does not warn on unload for a control filled without user interaction', () => {
  bind();
  const input = append('<input id="autofilled">');
  input.value = 'Saved by a password manager';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
});

it('does not warn on unload when a feature dispatches a programmatic input on an untouched control', () => {
  bind();
  const field = append('<textarea id="imported"></textarea>');
  field.value = 'Imported care sheet';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
});

it('warns on unload for a control the user actually edited', () => {
  bind();
  const input = append('<input id="typed">');
  input.focus();
  input.value = 'Typed by the user';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);
});

it('forgets captured clean baselines on form reset before recording a new clean value', () => {
  bind();
  const form = append('<form><input value="Old saved value"></form>');
  const input = form.querySelector('input');
  input.focus();
  input.blur();

  input.defaultValue = 'New saved value';
  form.reset();
  expect(input.value).toBe('New saved value');

  input.focus();
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
});

it('records only bounded owner, role and lifecycle attribution for a generic draft', () => {
  bind();
  const checkbox = append('<input type="checkbox" data-draft-owner="reports" data-draft-lifecycle="review">');
  checkbox.focus();
  checkbox.checked = true;
  checkbox.dispatchEvent(new Event('change', { bubbles: true }));

  expect(unloadPrevented()).toBe(true);
  const raw = sessionStorage.getItem('gaia:last-unload-block');
  expect(raw).toContain('"owner":"reports"');
  expect(raw).toContain('"reason":"draft-present"');
  expect(raw).toContain('"fieldRole":"checkbox"');
  expect(raw).toContain('"lifecycle":"review"');
  expect(raw).not.toContain('SUPER_SECRET_VALUE');
});

it('silently retains hidden and detached drafts without writes until the final explicit release', async () => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const fetch = vi.spyOn(globalThis, 'fetch');
  const reload = vi.fn();
  bind({ reload });
  const container = append('<div><textarea>Saved hidden note</textarea></div>');
  const hidden = container.querySelector('textarea');
  const detached = append('<textarea>Saved detached note</textarea>');
  hidden.focus();
  hidden.value = 'Hidden historical draft';
  hidden.dispatchEvent(new Event('input', { bubbles: true }));
  detached.focus();
  detached.value = 'Detached historical draft';
  detached.dispatchEvent(new Event('input', { bubbles: true }));
  container.hidden = true;
  detached.remove();
  const unchanged = document.body.innerHTML;

  await vi.advanceTimersByTimeAsync(DOCUMENT_RELOAD_IDLE_MS + 1);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(document.body.innerHTML).toBe(unchanged);
  expect(hidden.value).toBe('Hidden historical draft');
  expect(detached.value).toBe('Detached historical draft');
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);
  expect(reload).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  releaseFieldDrafts(container);
  await vi.advanceTimersByTimeAsync(1000);
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);
  expect(reload).not.toHaveBeenCalled();
  expect(detached.value).toBe('Detached historical draft');

  releaseFieldDrafts(detached);
  await vi.advanceTimersByTimeAsync(1000);
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
  expect(reload).toHaveBeenCalledOnce();
  expect(hidden.value).toBe('Hidden historical draft');
  expect(detached.value).toBe('Detached historical draft');
  expect(fetch).not.toHaveBeenCalled();
});

it('clears the unload warning once an edited value returns to its original', () => {
  bind();
  const input = append('<input id="reverted" value="Original">');
  input.focus();
  input.value = 'Changed';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);
  input.value = 'Original';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
});

it('protects a label-mediated checkbox toggle before its change event', () => {
  bind();
  append('<label id="toggle-label"><input type="checkbox" id="toggle"></label>');
  const checkbox = document.getElementById('toggle');
  document.getElementById('toggle-label').dispatchEvent(new Event('pointerdown', { bubbles: true }));
  checkbox.checked = true;
  checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  expect(unloadPrevented()).toBe(true);
});

it('ignores semantic containers and dirty-ignored controls, while tracking former excluded containers with explicit fields policy', () => {
  bind();
  append('<form id="terrarium-branding-form" data-draft-policy="semantic"><input id="branding-name"></form>');
  append('<form id="live-monitor-mode-form" data-draft-policy="semantic"><input type="checkbox" id="live-monitor-mode-toggle"></form>');
  append('<select id="clock-format" data-dirty-ignore="true"><option value="12" selected>12</option><option value="24">24</option></select>');
  append('<form id="baseline-form" data-draft-policy="fields"><input id="baseline-tracked" value="orig"></form>');

  const branding = document.getElementById('branding-name');
  branding.focus();
  branding.value = 'Edited but owned by the settings form';
  branding.dispatchEvent(new Event('input', { bubbles: true }));

  const monitor = document.getElementById('live-monitor-mode-toggle');
  monitor.focus();
  monitor.checked = true;
  monitor.dispatchEvent(new Event('change', { bubbles: true }));

  const clock = document.getElementById('clock-format');
  clock.focus();
  clock.value = '24';
  clock.dispatchEvent(new Event('change', { bubbles: true }));

  // Semantic policy and dirty-ignored controls do not create core field drafts
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);

  // But an explicit fields policy on a former excluded container ID is tracked
  const baseline = document.getElementById('baseline-tracked');
  baseline.focus();
  baseline.value = 'edited';
  baseline.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);

  baseline.value = 'orig';
  baseline.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);
});

it('scoped clear releases drafts and originals within container, preserving unrelated, hidden and detached drafts', () => {
  bind();
  append('<div id="report-modal"><select id="timeframe"><option value="30" selected>30</option><option value="7">7</option></select><input type="checkbox" id="chk-targets" checked></div>');
  append('<input id="unrelated" value="orig">');
  append('<div hidden><input id="hidden-unrelated" value="hidden-orig"></div>');
  const detached = document.createElement('input');
  detached.value = 'detached-orig';
  document.body.appendChild(detached);

  const timeframe = document.getElementById('timeframe');
  timeframe.focus();
  timeframe.value = '7';
  timeframe.dispatchEvent(new Event('change', { bubbles: true }));

  const targets = document.getElementById('chk-targets');
  targets.focus();
  targets.checked = false;
  targets.dispatchEvent(new Event('change', { bubbles: true }));

  const unrelated = document.getElementById('unrelated');
  unrelated.focus();
  unrelated.value = 'unrelated-edit';
  unrelated.dispatchEvent(new Event('input', { bubbles: true }));

  const hidden = document.getElementById('hidden-unrelated');
  hidden.focus();
  hidden.value = 'hidden-edit';
  hidden.dispatchEvent(new Event('input', { bubbles: true }));

  detached.focus();
  detached.value = 'detached-edit';
  detached.dispatchEvent(new Event('input', { bubbles: true }));
  detached.remove(); // detach from DOM

  expect(unloadPrevented()).toBe(true);

  // Release only the report modal container
  releaseFieldDrafts(document.getElementById('report-modal'));

  // Modal fields are released, but unrelated, hidden, and detached remain protected
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);

  // Reverting unrelated fields heals drafts independently
  unrelated.value = 'orig';
  unrelated.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);

  hidden.value = 'hidden-orig';
  hidden.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(true);
  expect(unloadPrevented()).toBe(true);

  detached.value = 'detached-orig';
  detached.dispatchEvent(new Event('input', { bubbles: true }));

  expect(hasUnsavedDrafts()).toBe(false);
  expect(unloadPrevented()).toBe(false);

  // Verify originals were cleared: reopening and interacting captures a new baseline
  timeframe.focus(); // Captures '7' as new original baseline
  timeframe.value = '30';
  timeframe.dispatchEvent(new Event('change', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(true);

  // Changing back to new baseline '7' self-heals
  timeframe.value = '7';
  timeframe.dispatchEvent(new Event('change', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
});
