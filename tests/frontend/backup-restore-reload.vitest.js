import { afterEach, describe, expect, it, vi } from 'vitest';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import { syncExperimentalIdentity } from '../../public/app/features/experimental-features.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { SELECTIVE_RESTORE_STORAGE_KEY as key } from '../../public/app/features/backup-restore/restore-session.js';
import {
  anySettingsFormDirty, init as initSettings, isSettingsFormDirty, lockBaselineForm, markSettingsFormClean,
  notifySettingsTabHidden, updateSettingsDirtyIndicator
} from '../../public/app/features/settings/state.js';
import { HASH, RESTORE_JOB, html, ownerContextState, response, stagedJob, stagedPreview } from './backup-owner-test-fixtures.js';

const pointer = { id: RESTORE_JOB, sha256: HASH, mode: 'overwrite' };
const path = `/api/backup/restore/jobs/${RESTORE_JOB}`;
const header = 'X-Restore-Reload';
const absent = { error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' };
const stamp = 'a'.repeat(64);
const q = id => document.getElementById(id);
const saved = () => JSON.parse(localStorage.getItem(key));
const save = value => localStorage.setItem(key, JSON.stringify(value));
const output = () => q('restore-preview-output').textContent;
const released = 'Workspace reloaded. Editing can resume. The original restore outcome is still unknown. Check your records before making changes.';
const pendingMiss = 'Finish restore still needs completion evidence. Editing stays paused. Do not reapply.';
const heldMiss = 'Restore outcome unknown. Editing stays paused. Do not reapply.';
const retryCopy = ' Use Refresh restore status to check again.';
const visible = el => !el.closest('[hidden], [inert], [aria-hidden="true"]');
const section = () => q('data-protection-section');
const actions = () => ['btn-restore-dry-run', 'btn-restore-apply', 'btn-staged-restore-cancel', 'btn-staged-restore-refresh']
  .map(q).filter(el => visible(el) && !el.disabled).map(el => el.textContent);

function expectNotice(copy, available = []) {
  const result = q('restore-preview-output');
  expect(visible(result)).toBe(true);
  expect(result.textContent).toBe(copy);
  expect(result.compareDocumentPosition(q('backup-media-merge')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const live = [...section().querySelectorAll('[aria-live="polite"], [role="status"]')].filter(el => visible(el) && el.textContent.trim());
  expect(live.filter(el => /restore|archive|editing|status to check/i.test(el.textContent))).toEqual([result]);
  const text = [...section().querySelectorAll('p, pre')].filter(visible).map(el => el.textContent).join(' ');
  expect(text).not.toMatch(/(?:archive|restores?) remains? available|waiting on the server|Download a ZIP|Preview and confirm|original upload stays/i);
  expect(actions()).toEqual(available);
}

function shell(ctx, work, paint = syncExperimentalIdentity) {
  Object.assign(ctx.state.experimentalFeatures, { bound: true, demoActive: false, errors: {}, workspaceGeneration: ctx.state.demoWorkspaceGeneration });
  ctx.deps.experimentalWorkStatus = () => ({ blue_whale: work() });
  ctx.actions = { ...ctx.actions, syncExperimentalIdentity: () => paint(ctx) };
  return ctx.actions.syncExperimentalIdentity;
}
let dispose;
let restoreHitTest;
afterEach(() => {
  dispose?.();
  restoreHitTest?.();
  restoreHitTest = null;
  localStorage.clear();
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function readableResult() {
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  restoreHitTest = () => {
    if (original) Object.defineProperty(document, 'elementFromPoint', original);
    else delete document.elementFromPoint;
  };
  const hit = vi.fn(() => q('restore-preview-output'));
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
  const create = document.createRange.bind(document);
  vi.spyOn(document, 'createRange').mockImplementation(() => Object.assign(create(), {
    getBoundingClientRect: () => ({ left: 20, right: 260, top: 60, bottom: 180, width: 240, height: 120 })
  }));
  return hit;
}

function setup() {
  document.body.innerHTML = `${html}<form id="baseline-form"><input id="care" value="current"></form><form id="config-form" inert></form>`;
  q('data-protection-section').hidden = false;
  const state = { ...ownerContextState(), activeTerrarium: 'fern', terrariumsRegistry: [{ id: 'fern' }, { id: 'orchid' }],
    registryReadinessKnown: true, registryReadinessScope: 'real', registryNeedsSetup: false,
    registryReadinessGeneration: 1, registryRequestSequence: 1, settingsFormGeneration: 1 };
  const ctx = { state, deps: { document, window } };
  Object.assign(state.experimentalFeatures, { authorityVerified: true, identity: experimentalIdentityKey(ctx) });
  return ctx;
}

function miss(options, value = stamp) {
  const encoded = options.headers?.[header];
  const headers = new Headers({ 'Cache-Control': 'private, no-store' });
  if (encoded) headers.set(header, `${JSON.parse(decodeURIComponent(encoded))[0]}.${value}`);
  return { ...response(absent, false, 404), headers };
}

function fixture(enabled = true) {
  const ctx = setup();
  const { state } = ctx;
  const ports = {
    ...ctx.deps, currentRole: () => state.auth.role, isExperimentalEnabled: () => state.experimentalFeatures.features.blue_whale, isRecoveryAllowed: () => true,
    showConfirmDialog: vi.fn(async () => true), showToast: vi.fn(), anySettingsFormDirty: vi.fn(() => false),
    confirmDiscardSettingsChanges: vi.fn(), getManagedRestoreSelections: () => [], confirmRestoreMaterial: vi.fn(),
    cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn(), syncExport: vi.fn(), isProtectedActive: vi.fn(() => false),
    adoptProtectedJob: vi.fn(), fetch: vi.fn(async (_url, options) => miss(options)),
    onApplied: vi.fn(async (_data, current, replace) => {
      state.registryRequestSequence++;
      state.registryReadinessGeneration++;
      state.evidenceEpoch++;
      if (!current() || (replace && !replace())) return false;
      state.settingsFormGeneration++;
      q('care').value = 'reloaded';
      return true;
    })
  };
  const bind = () => {
    const controller = createStagedRestoreController(ctx, ports);
    dispose = controller.bind();
    return controller;
  };
  state.experimentalFeatures.features.blue_whale = enabled;
  return { ports, state, ctx, controller: bind(), bind };
}

function held(value = true) {
  expect(q('baseline-form').hasAttribute('inert')).toBe(value);
  expect(q('config-form').hasAttribute('inert')).toBe(true);
  expect(document.querySelectorAll('[data-restore-editor-hold]')).toHaveLength(Number(value));
}

// jsdom keeps disabled buttons focused and ignores blur() after disabling.
// Model Chromium's native focus loss at the setter, before blur becomes inert.
function blurOnDisable(button) {
  // Chromium keeps the document in the foreground when disabling a focused
  // button moves focus to body. jsdom derives hasFocus() from the last element.
  const foreground = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  const disabled = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, 'disabled');
  Object.defineProperty(button, 'disabled', {
    configurable: true,
    get: disabled.get,
    set(value) {
      if (value && document.activeElement === button) button.blur();
      disabled.set.call(button, value);
    }
  });
  return foreground;
}

function interruptRetry(action, foreground, ctx, result) {
  if (action === 'window blur') {
    foreground.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    foreground.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
  }
  if (action === 'lost foreground') foreground.mockReturnValue(false);
  if (action === 'hidden') {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
  }
  if (action === 'dialog') document.body.appendChild(document.createElement('dialog')).open = true;
  if (action === 'wheel') document.body.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }));
  if (action === 'touch') document.body.dispatchEvent(new Event('touchstart', { bubbles: true }));
  if (action === 'page down') document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
  if (action === 'focus round trip') {
    document.body.appendChild(document.createElement('button')).focus();
    result.focus();
    result.blur();
  }
  if (action === 'different actor') {
    ctx.state.auth.userId = 'other-owner';
    ctx.state.experimentalFeatures.identity = experimentalIdentityKey(ctx);
  }
  if (action === 'different enclosure') ctx.state.activeTerrarium = 'orchid';
}

describe('editing after the original Apply reply was lost', () => {
  it.each(['dirty', 'clean', 'rebind'])('keeps draft attribution through a restore hold and release: %s', async variant => {
    const { ctx, controller, state, ports, bind } = fixture();
    const dirty = variant !== 'clean';
    const status = document.createElement('p');
    status.id = 'settings-dirty-status';
    status.setAttribute('role', 'status');
    document.body.prepend(status);
    initSettings(ctx);
    markSettingsFormClean('enclosureBaseline');
    if (dirty) q('care').value = 'Edited  before recovery';
    updateSettingsDirtyIndicator();
    const label = 'Unsaved changes in Enclosure Baseline Settings.';
    const check = paused => {
      expect(status.hidden).toBe(!dirty);
      expect(status.textContent).toBe(dirty ? label + (paused ? '' : ' Save before leaving Settings.') : '');
      expect(status.getAttribute('role')).toBe('status');
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(dirty);
      expect(q('care').value).toBe(dirty ? 'Edited  before recovery' : 'current');
      expect(q('config-form').hasAttribute('inert')).toBe(true);
      expect(q('baseline-form').hasAttribute('inert')).toBe(paused);
    };
    check(false);
    readableResult();
    save(pointer);
    ports.anySettingsFormDirty.mockImplementation(anySettingsFormDirty);
    ports.fetch.mockResolvedValueOnce(miss({})).mockResolvedValueOnce(response(absent, false, 404));
    await controller.recover();
    check(true);
    const hold = document.querySelector('[data-restore-editor-hold]');
    expect(visible(hold)).toBe(false);
    expect(q('btn-staged-restore-cancel').hidden).toBe(true);
    expect(output()).toBe(heldMiss + retryCopy);
    updateSettingsDirtyIndicator();
    check(true);
    hold.remove();
    updateSettingsDirtyIndicator();
    check(true);
    state.auth.role = 'keeper';
    controller.sync();
    expect(q('btn-staged-restore-refresh').disabled).toBe(true);
    expect(q('btn-staged-restore-cancel').hidden).toBe(true);
    check(true);
    state.auth.role = 'owner';
    controller.sync();
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    ports.fetch.mockResolvedValueOnce(response({ ...pointer, status: 'failed', live_writes_performed: false, files_written_count: 0 }));
    if (variant === 'rebind') {
      dispose();
      check(true);
      await bind().recover();
    } else await controller.refresh();
    check(false);
    expect(q('btn-staged-restore-cancel').hidden).toBe(false);
    expect(q('btn-staged-restore-cancel').disabled).toBe(false);
    expect(ports.fetch).toHaveBeenCalledTimes(3);
    expect(ports.fetch.mock.calls.every(([url, opts]) => url === path && !opts.method)).toBe(true);
    expect(ports.onApplied).not.toHaveBeenCalled();
    expect(ports.confirmDiscardSettingsChanges).not.toHaveBeenCalled();
  });

  it('distinguishes unavailable status, a missing job and a verified interruption', async () => {
    const { controller, ports } = fixture();
    const cancel = q('btn-staged-restore-cancel');
    save(pointer);
    ports.fetch.mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce(miss({})).mockResolvedValueOnce(response(absent, false, 404))
      .mockResolvedValueOnce(response({ ...pointer, status: 'interrupted' }));
    await controller.recover();
    expect(cancel.hidden).toBe(false);
    expect(cancel.disabled).toBe(true);
    await controller.refresh();
    expect(cancel.hidden).toBe(true);
    expect(cancel.disabled).toBe(true);
    await controller.cancel();
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    await controller.refresh();
    expect(cancel.hidden).toBe(false);
    expect(cancel.disabled).toBe(false);
    expect(output()).toContain('Restore interrupted.');
    expect(ports.fetch).toHaveBeenCalledTimes(4);
    held();
  });

  it.each(['visible', 'reflow', 'render', 'wheel', 'touch', 'hidden', 'leave', 'dispose', 'rebind', 'replacement'])(
    'limits pending keyboard reflow to its original visible retry: %s', async action => {
      const { ctx, controller, ports, bind } = fixture(false);
      const pending = { ...pointer, completion_pending: true };
      save(pending);
      const paint = shell(ctx, () => ({ selectiveRecoveryOnly: controller.active() }));
      paint();
      await controller.recover();
      paint();
      const button = q('btn-staged-restore-refresh');
      const frames = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => frames.push(fn));
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
      const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
      const hit = readableResult();
      hit.mockReturnValue(button);
      const matches = button.matches.bind(button);
      vi.spyOn(button, 'matches').mockImplementation(selector => selector === ':focus-visible' || matches(selector));
      let top = 100;
      vi.spyOn(button, 'getBoundingClientRect').mockImplementation(() => ({
        left: 20, right: 200, width: 180, top, bottom: top + 44, height: 44
      }));
      const flush = () => {
        for (let n = 0; frames.length && n < 12; n++) frames.shift()();
        expect(frames).toHaveLength(0);
      };
      button.focus();
      expect(document.activeElement).toBe(button);
      const height = window.innerHeight;
      if (action !== 'render') vi.stubGlobal('innerHeight', height - 100);
      if (action !== 'visible') top = height;
      window.dispatchEvent(new Event('resize'));
      frames.shift()();
      if (action === 'wheel') document.dispatchEvent(new Event('wheel'));
      if (action === 'touch') document.dispatchEvent(new Event('touchstart'));
      if (action === 'hidden') section().hidden = true;
      if (action === 'leave') notifySettingsTabHidden();
      if (action === 'dispose') dispose();
      if (action === 'rebind') bind();
      if (action === 'replacement') {
        save({ ...pending, id: 'replacement', sha256: 'c'.repeat(64) });
        window.dispatchEvent(new Event('storage'));
      }
      flush();
      expect(scroll.mock.calls).toEqual(action === 'reflow' ? [[{ top: 144, behavior: 'instant' }]] : []);
      expect(ports.fetch).toHaveBeenCalledTimes(1);
      expect(saved().completion_pending).toBe(true);
      held();
    });

  it.each([
    ['retry', 'button'], ['pointer', 'body'], ['focus', 'result'], ['focus then blur', 'body'],
    ['tab', 'body'], ['leave', 'body'], ['dispose', 'body'], ['rebind', 'body'],
    ['window blur', 'body'], ['hidden', 'body'], ['dialog', 'body'], ['focus round trip', 'body'],
    ['wheel', 'body'], ['touch', 'body'], ['lost foreground', 'body'], ['different actor', 'body'],
    ['different enclosure', 'body'], ['page down', 'body']
  ])('reserves space without reclaiming abandoned retry focus: %s', async (action, expected) => {
    const { ctx, controller, ports, bind } = fixture(false);
    const pending = { ...pointer, completion_pending: true };
    save(pending);
    const paint = shell(ctx, () => ({ selectiveRecoveryOnly: controller.active() }));
    paint();
    await controller.recover();
    paint();
    const button = q('btn-staged-restore-refresh');
    const result = q('restore-preview-output');
    const targets = { button, result, body: document.body };
    const foreground = blurOnDisable(button);
    vi.spyOn(result, 'getBoundingClientRect').mockReturnValue({ height: 343.25 });
    const done = Promise.withResolvers();
    ports.fetch.mockReturnValueOnce(done.promise);
    button.focus();
    expect(document.activeElement).toBe(button);
    const work = controller.refresh();
    expect(button.disabled).toBe(true);
    expect(document.activeElement).toBe(document.body);
    expect(document.hasFocus()).toBe(true);
    expect(result.style.minHeight).toBe('343.25px');
    expectNotice('Checking restore status…');
    expect(result.tabIndex).toBe(0);
    expect(visible(result)).toBe(true);
    if (action === 'pointer') document.body.dispatchEvent(new Event('pointerdown'));
    if (action === 'tab') document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    if (action.startsWith('focus')) result.focus();
    expect(document.activeElement).toBe(action.startsWith('focus') ? result : document.body);
    if (action === 'focus then blur') result.blur();
    interruptRetry(action, foreground, ctx, result);
    if (action === 'leave') notifySettingsTabHidden();
    if (action === 'dispose') dispose();
    if (action === 'rebind') bind();
    expect(document.activeElement).toBe(action === 'focus' ? result : document.body);
    const focus = vi.spyOn(button, 'focus');
    done.resolve(miss({}));
    await work;
    expect(result.style.minHeight).toBe('');
    expect(document.activeElement).toBe(targets[expected]);
    expect(focus.mock.calls).toEqual(expected === 'button' ? [[{ preventScroll: true }]] : []);
    expect(saved()).toEqual(pending);
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    held();
  });

  it('routes a missing Finish pause to the exposed result and restores wayfinding on exit and detach', async () => {
    const { ctx, controller, ports, bind } = fixture(false);
    const hit = readableResult();
    const pending = { ...pointer, completion_pending: true };
    save(pending);
    const paint = shell(ctx, () => ({ selectiveRecoveryOnly: controller.active() }));
    const panel = document.createElement('div');
    section().before(panel);
    panel.append(section());
    paint();
    await controller.recover();
    paint();
    const hold = document.querySelector('[data-restore-editor-hold]');
    const result = q('restore-preview-output');
    const text = result.firstChild;
    expect(hold.getAttribute('role')).toBe('status');
    expect(hold.textContent).toContain('See Data & Support');
    expect(result.getAttribute('aria-live')).toBe('polite');
    expectNotice(pendingMiss + retryCopy, ['Refresh restore status']);
    expect(visible(hold)).toBe(false);
    for (const [node, name, value] of [
      [panel, 'hidden', ''], [section(), 'inert', ''], [panel, 'aria-hidden', 'true'],
      [result, 'aria-live', 'off'], [result, 'hidden', '']
    ]) {
      node.setAttribute(name, value);
      await Promise.resolve();
      expect(visible(hold), name).toBe(true);
      held();
      node.removeAttribute(name);
      await Promise.resolve();
      expect(visible(hold), name).toBe(false);
    }
    panel.removeChild(section());
    await Promise.resolve();
    expect(visible(hold)).toBe(true);
    panel.append(result.closest('#data-protection-section'));
    await Promise.resolve();
    expect(visible(hold)).toBe(false);
    controller.sync();
    paint();
    expect(result.firstChild).toBe(text);
    expect(ports.showToast).not.toHaveBeenCalled();
    const frames = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(fn => frames.push(fn));
    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('scroll'));
    expect(frames).toHaveLength(1);
    hit.mockImplementation((_x, y) => y < 80 ? panel : result);
    frames.shift()();
    expect(visible(hold)).toBe(true);
    window.dispatchEvent(new Event('scroll'));
    const stale = frames.shift();
    dispose();
    expect(hold.isConnected).toBe(true);
    expect(visible(hold)).toBe(true);
    expect(saved()).toEqual(pending);
    expect(ports.fetch).toHaveBeenCalledTimes(1);
    held();
    const next = bind();
    await next.recover();
    expect(document.querySelector('[data-restore-editor-hold]')).toBe(hold);
    hit.mockReturnValue(result);
    stale();
    expect(visible(hold)).toBe(true);
    expect(saved()).toEqual(pending);
    held();
  });

  it.each([
    ['owner', 'tab-overview', false, false],
    ['keeper', 'tab-settings', false, false],
    ['owner', 'tab-settings', true, false],
    ['owner', 'tab-settings', true, true]
  ])('limits recovery reads for %s on %s (hardware %s, reading %s)', async (role, tab, hardware, reading) => {
    vi.resetModules();
    const settings = await import('../../public/app/features/settings/state.js');
    const { appState } = await import('../../public/app/app-state.js');
    const ctx = setup();
    ctx.state = Object.assign(appState, ctx.state);
    appState.auth.role = role;
    document.body.insertAdjacentHTML('beforeend', `<div id="sensor-assignment-body"></div>
      <p id="timelapse-render-status"></p><form id="overview-reading-form" ${reading ? '' : 'hidden'}></form>`);
    const sensors = vi.fn(async () => true);
    const status = vi.fn(async () => true);
    const readings = vi.fn(async () => true);
    ctx.actions = {
      getActiveTabId: () => tab,
      loadSensorAssignment: sensors, checkRenderStatus: status, loadOverviewReading: readings,
      fetchConfig() {
        appState.currentConfig = {};
        appState.currentConfigTerrarium = 'fern';
      },
      loadBaseline() {
        appState.baselineFormTerrarium = 'fern';
        return true;
      }
    };
    settings.init(ctx);
    const reload = () => settings.refreshSettingsFormsForTerrarium('fern', { confirmDirty: false, verifyRestore: true });
    expect(await reload()).toBe(true);
    expect(sensors).toHaveBeenCalledTimes(Number(hardware));
    expect(status).toHaveBeenCalledTimes(Number(hardware));
    expect(readings).toHaveBeenCalledTimes(Number(reading));
    sensors.mockResolvedValueOnce(undefined);
    expect(await reload()).toBe(!hardware);
    status.mockResolvedValueOnce(false);
    expect(await reload()).toBe(!hardware);
    readings.mockRejectedValueOnce(new Error('unavailable'));
    expect(await reload()).toBe(!reading);
    expect(await reload()).toBe(true);
    expect(sensors).toHaveBeenCalledTimes(hardware ? 5 : 0);
    expect(readings).toHaveBeenCalledTimes(reading ? 5 : 0);
  });

  it.each(['dirty', 'registry', 'configuration', 'baseline', 'dependent', 'writer',
    'camera', 'monitor', 'setup', 'overview', 'fleet', 'timeline', 'partial', 'note', 'trends'])(
    'mounts Off recovery, keeps the original pause on %s change or failure and retries only fresh reads', async boundary => {
      vi.resetModules();
      const backup = await import('../../public/app/features/backup-restore/index.js');
      const settings = await import('../../public/app/features/settings/state.js');
      const features = await import('../../public/app/features/experimental-features.js');
      const manager = await import('../../public/app/features/terrarium-manager/index.js');
      const { appState } = await import('../../public/app/app-state.js');
      const ctx = setup();
      ctx.state = Object.assign(appState, ctx.state);
      ctx.state.experimentalFeatures.features.blue_whale = false;
      const requests = [];
      let retry = false;
      const active = boundary === 'fleet' ? 'overview' : ['partial', 'note'].includes(boundary) ? 'timeline'
        : ['overview', 'timeline', 'trends'].includes(boundary) ? boundary : 'settings';
      const trends = Promise.withResolvers();
      const loadTrends = vi.fn(() => retry ? true : trends.promise);
      const dependency = vi.fn(async () => {
        if (active === 'timeline' && (retry || boundary !== 'timeline')) {
          const status = !retry && boundary === 'partial' ? 'unavailable' : 'empty';
          return response({ terrarium_id: 'fern', items: [], sources: { note: { status } } });
        }
        if (boundary === 'fleet') return response({ items: [
          { terrarium: { id: 'fern' }, sensors: { status: 'not_configured' } },
          { terrarium: { id: 'orchid' }, targets: { status: retry ? 'empty' : 'partial' } }
        ] });
        if (retry && active === 'overview') return response({ items: [] });
        if (retry && boundary === 'monitor') return response({ enabled: false });
        if (retry && boundary === 'setup') return response({ global_checks: [], terrariums: [] });
        return response({}, false);
      });
      Object.assign(ctx.deps, { fetch: dependency, currentRole: () => 'owner', renderErrorState: () => 'Unavailable',
        getTerrariumName: () => 'Fern', escapeHtml: String, renderEmptyState: () => 'Empty',
        captureRequestContext: () => ({ terrarium: 'fern', date: appState.selectedDate }),
        requestContextIsCurrent: () => true, apiPathForTerrarium: url => url });
      const camera = await import('../../public/app/features/settings/camera-live.js');
      const monitor = await import('../../public/app/features/settings/live-monitor-mode.js');
      const setupChecks = await import('../../public/app/features/onboarding/index.js');
      const overview = await import('../../public/app/features/overview/index.js');
      const timeline = await import('../../public/app/features/timeline/index.js');
      const markup = {
        camera: '<div id="live-camera-section"></div>',
        monitor: '<form id="live-monitor-mode-form"><input type="checkbox" id="live-monitor-mode-toggle"></form>',
        setup: '<div id="setup-validation-body"></div>',
        overview: '<div id="overview-grid"></div><p id="overview-status"></p>',
        timeline: '<div id="timeline-list"></div><p id="timeline-status"></p><p id="timeline-context"></p><button data-timeline-more></button>'
      };
      const panel = markup[boundary] || markup[active];
      document.body.insertAdjacentHTML('beforeend', panel || '');
      camera.init(ctx);
      monitor.init(ctx);
      setupChecks.init(ctx);
      const loadBaseline = vi.fn(async ({ requireRevision }) => {
        if (!requireRevision || (!retry && boundary === 'baseline')) return false;
        appState.baselineFormTerrarium = appState.activeTerrarium;
        q('care').value = 'current from disk';
        settings.markSettingsFormClean('enclosureBaseline');
        return true;
      });
      const showConfirmDialog = vi.fn(async () => true);
      ctx.actions = {
        showConfirmDialog, loadBaseline, getActiveTabId: () => `tab-${active}`, showToast: vi.fn(),
        loadTrends, loadCameraLiveConfig: () => retry || camera.loadCameraLiveConfig(),
        loadLiveMonitorModeSetting: monitor.loadLiveMonitorModeSetting,
        loadSetupValidation: setupChecks.loadSetupValidation,
        fetchTerrariums: manager.fetchTerrariums, refreshSettingsFormsForTerrarium: settings.refreshSettingsFormsForTerrarium,
        anySettingsFormDirty: settings.anySettingsFormDirty, confirmDiscardSettingsChanges: settings.confirmDiscardSettingsChanges,
        fetchConfig({ verifyRestore }) {
          if (!verifyRestore) return;
          if (!retry && boundary === 'configuration') return;
          appState.currentConfigTerrarium = 'fern';
          appState.currentConfig = { temperature_unit: 'c' };
        },
        fetchData(options) {
          if (!retry && boundary === 'dependent') throw new Error('unavailable');
          if (active === 'overview') return overview.loadOverview(ctx, options);
          if (active === 'timeline') {
            appState.timelineTypes = ['note'];
            appState.selectedDate = '2026-10-01';
            return timeline.loadTimeline(ctx, { ...options, editor: boundary === 'note' });
          }
        }
      };
      let generation = stamp;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        requests.push([url, opts.method || 'GET']);
        if (url === path) return miss(opts, generation);
        if (url === '/api/setup-checks') return dependency(url);
        if (url.startsWith('/api/caretaker-note?')) return response({ note: '' }, retry);
        if (url === '/api/terrariums') {
          if (opts.cache !== 'no-store' || opts.redirect !== 'error') return response({}, false);
          if (!retry && boundary === 'writer') generation = 'b'.repeat(64);
          if (!retry && boundary === 'dirty') q('care').value = 'newer edit';
          if (!retry && boundary === 'registry') return response({}, false);
          return response({ needs_setup: false, default_terrarium: 'orchid', terrariums: [{ id: 'orchid' }, { id: 'fern' }] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      manager.init(ctx);
      settings.init(ctx);
      backup.init(ctx);
      settings.markSettingsFormClean('enclosureBaseline');
      q('care').value = 'unsaved';
      save(pointer);
      settings.setupSettingsCollapsibles();
      settings.openSettingsSection('data-protection-section');
      const paint = shell(ctx, backup.experimentalBackupWorkStatus, features.syncExperimentalIdentity);
      ctx.actions.syncExperimentalBackupAvailability = backup.syncExperimentalBackupAvailability;
      paint();
      const owner = new AbortController();
      dispose = () => owner.abort();
      backup.bindBackupRestoreControls(ctx, {}, { signal: owner.signal });
      if (active === 'trends') {
        await vi.waitFor(() => expect(loadTrends).toHaveBeenCalledOnce());
        expect(saved()).toEqual(pointer);
        held();
        expect(requests.filter(([url]) => url === path)).toHaveLength(2);
        trends.resolve(false);
      } else expect(loadTrends).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(appState.dataProtectionBusy).toBe(false));
      expect(dependency).toHaveBeenCalledTimes(panel ? 1 : 0);
      if (boundary === 'note') expect(appState.caretakerNoteReady).toBe(false);
      else expect(requests.some(([url]) => url.startsWith('/api/caretaker-note?'))).toBe(false);
      expect(requests).toContainEqual(['/api/terrariums', 'GET']);
      expect(showConfirmDialog).toHaveBeenCalledOnce();
      held();
      paint();
      expectNotice(heldMiss + retryCopy, ['Refresh restore status']);
      expect(saved()).toEqual(pointer);
      expect(q('care').value).toBe(boundary === 'dirty' ? 'newer edit'
        : ['registry', 'configuration', 'baseline'].includes(boundary) ? 'unsaved' : 'current from disk');
      expect(loadBaseline).toHaveBeenCalledTimes(['dirty', 'registry', 'configuration'].includes(boundary) ? 0 : 1);
      retry = true;
      q('btn-staged-restore-refresh').click();
      await vi.waitFor(() => expect(appState.dataProtectionBusy).toBe(false));
      expect(output()).toContain('still unknown');
      expect(section().textContent).not.toContain('already-staged archive remains available');
      expectNotice(released);
      expect(backup.experimentalBackupWorkStatus()).toMatchObject({ active: false, selectiveRecoveryOnly: false });
      const publication = q('restore-preview-output').firstChild;
      paint();
      backup.syncExperimentalBackupAvailability(false);
      paint();
      expectNotice(released);
      expect(q('restore-preview-output').firstChild).toBe(publication);
      settings.notifySettingsTabHidden();
      paint();
      expect(section().hidden).toBe(true);
      expect(output()).not.toContain('Editing can resume');
      expect(requests.every(([, method]) => method === 'GET')).toBe(true);
      expect(requests.filter(([url]) => url === '/api/terrariums')).toHaveLength(2);
      expect(loadTrends).toHaveBeenCalledTimes(active === 'trends' ? 2 : 0);
      if (boundary === 'note') expect(appState.caretakerNoteReady).toBe(true);
      else expect(requests.some(([url]) => url.startsWith('/api/caretaker-note?'))).toBe(false);
      expect(q('care').value).toBe('current from disk');
      expect(appState.activeTerrarium).toBe('fern');
      expect(saved()).toBeNull();
      held(false);
    });

  it('does not advertise an archive after a verified miss before the next shell paint', async () => {
    const { ctx, controller } = fixture(false);
    save(pointer);
    const paint = shell(ctx, () => ({}));
    paint();
    await controller.recover();
    expect(saved()).toBeNull();
    expect(controller.active()).toBe(false);
    expect(output()).toBe(released);
    expect(section().textContent).not.toContain('already-staged archive remains available');
    expectNotice(released);
  });

  it('keeps the genuine review, then verifies a missing shared upload without inviting another while Off', async () => {
    const { ctx, controller, ports } = fixture(false);
    save({ id: pointer.id, sha256: HASH });
    const paint = shell(ctx, () => ({ selectiveRecoveryOnly: controller.active() }));
    ports.fetch.mockResolvedValueOnce(response(stagedJob()));
    paint();
    await controller.recover();
    expect(actions()).toEqual(['Review staged archive', 'Cancel staged restore', 'Refresh restore status']);
    expect(output()).toContain('archive is still available');
    await controller.refresh();
    paint();
    expectNotice(released);
    expect(ports.onApplied).toHaveBeenCalledOnce();
    expect(controller.active()).toBe(false);
    expect(saved()).toBeNull();
    held(false);
  });

  it('does not publish a retry during a blocked refresh or promote stale guidance across a gate change', async () => {
    const { ctx, state, controller, ports } = fixture(true);
    readableResult();
    save(pointer);
    const paint = shell(ctx, () => ({ selectiveRecoveryOnly: controller.active() }));
    ports.fetch.mockResolvedValueOnce(miss({})).mockResolvedValueOnce(response(absent, false, 404));
    paint();
    await controller.recover();
    expectNotice(heldMiss + retryCopy, ['Refresh restore status']);
    const hold = document.querySelector('[data-restore-editor-hold]');
    expect(visible(hold)).toBe(false);
    state.experimentalFeatures.features.blue_whale = false;
    state.experimentalFeatures.authorityVerified = false;
    controller.sync();
    paint();
    expectNotice(heldMiss);
    held();
    state.experimentalFeatures.authorityVerified = true;
    paint();
    controller.sync();
    const done = Promise.withResolvers();
    ports.fetch.mockReturnValueOnce(done.promise);
    const work = controller.refresh();
    expectNotice('Checking restore status…');
    expect(visible(hold)).toBe(true);
    done.resolve(miss({}));
    await work;
    paint();
    expectNotice(released);
    expect(hold.isConnected).toBe(false);
    held(false);
    expect(ports.showToast).not.toHaveBeenCalled();
    expect(ports.fetch.mock.calls.every(([url, opts]) => url === path && !opts.method)).toBe(true);
  });

  it('keeps one recovery result through checking, a missing Finish, protected work and a fresh status', async () => {
    const { ctx, ports, controller } = fixture(false);
    const first = Promise.withResolvers();
    save({ ...pointer, completion_pending: true });
    const paint = shell(ctx, () => ({ selectiveRecoveryOnly: controller.active(), protectedRecoveryOnly: ports.isProtectedActive() }));
    ports.fetch.mockReturnValueOnce(first.promise);
    paint();
    const start = controller.recover();
    paint();
    expectNotice('Checking restore status…');
    first.resolve(miss({}));
    await start;
    held();
    expectNotice(pendingMiss + retryCopy, ['Refresh restore status']);
    const prior = q('restore-preview-output').firstChild;
    controller.sync();
    paint();
    expect(q('restore-preview-output').firstChild).toBe(prior);
    ports.isProtectedActive.mockReturnValue(true);
    controller.sync();
    paint();
    expect(section().querySelector('[data-experimental-recovery-notice]').textContent).toMatch(/protected/i);
    expect(output()).toBe(pendingMiss);
    expect(actions()).toEqual([]);
    ports.isProtectedActive.mockReturnValue(false);
    controller.sync();
    paint();
    expectNotice(pendingMiss + retryCopy, ['Refresh restore status']);
    ports.fetch.mockResolvedValueOnce(response({ ...pointer, status: 'applied', completion_pending: true }));
    await controller.refresh();
    paint();
    expect(actions()).toEqual(['Finish restore', 'Refresh restore status']);
    expect(output()).toContain('completion is not recorded');
    expect(ports.fetch).toHaveBeenCalledTimes(2);
    held();
  });

  it.each(['exit', 'role', 'account', 'Demo', 'replacement', 'scope', 'generation', 'new file'])(
    'retires a released result without reviving work on %s', async reason => {
      const { ctx, state, controller, ports } = fixture(false);
      save(pointer);
      const paint = shell(ctx, () => ({ active: controller.active(), selectiveRecoveryOnly: controller.active() }));
      paint();
      await controller.recover();
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 36_000_000);
      paint();
      controller.sync();
      expectNotice(released);
      expect(controller.active()).toBe(false);
      expect(controller.model.job).toBeNull();
      expect(q('restore-archive-file').disabled).toBe(true);
      if (reason === 'exit') notifySettingsTabHidden();
      if (reason === 'role') state.auth.role = 'keeper';
      if (reason === 'account') state.auth.userId = 'elsewhere';
      if (reason === 'Demo') state.demoModeActive = true;
      if (reason === 'replacement') { save({ ...pointer, id: 'other' }); window.dispatchEvent(new Event('storage')); }
      if (reason === 'scope') state.activeTerrarium = 'orchid';
      if (reason === 'generation') state.experimentalFeatures.identityGeneration = 9;
      if (reason === 'new file') {
        state.experimentalFeatures.features.blue_whale = true;
        paint();
        controller.sync();
        q('restore-archive-file').dispatchEvent(new Event('change'));
      }
      controller.sync();
      expect(q('restore-archive-file').disabled).toBe(reason !== 'new file');
      expect(output()).not.toContain('Editing can resume');
      expect(controller.active()).toBe(false);
      expect(ports.fetch).toHaveBeenCalledTimes(3);
    });

  it.each(['stable', 'writer'])('requires matching idle evidence around hydration for an unchanged shared preview: %s', async outcome => {
    const { controller, ports, bind } = fixture();
    const preview = { id: pointer.id, sha256: HASH };
    save(preview);
    ports.fetch.mockResolvedValueOnce(response(stagedJob({ status: 'previewed', mode: null, files_written_count: 0 })));
    await controller.recover();
    expect(saved()).toEqual(preview);
    held(false);
    ports.fetch.mockResolvedValueOnce(response(absent, false, 404)).mockResolvedValueOnce(miss({}));
    await controller.refresh();
    expect(ports.onApplied).not.toHaveBeenCalled();
    held();
    expect(saved()).toEqual(preview);
    dispose();
    const next = bind();
    const proofs = [];
    ports.fetch.mockImplementation(async (_url, options) => {
      if (!options.headers) return miss(options);
      proofs.push(JSON.parse(decodeURIComponent(options.headers[header])));
      return miss(options, proofs.length === 2 && outcome === 'writer' ? 'b'.repeat(64) : stamp);
    });
    await next.recover();
    expect(proofs).toHaveLength(2);
    expect(proofs[0][0]).not.toBe(proofs[1][0]);
    for (const proof of proofs) expect(proof.slice(1)).toEqual(['synthetic-current-owner', 'fern', HASH, 'unknown']);
    expect(ports.onApplied).toHaveBeenCalledOnce();
    const order = ports.fetch.mock.invocationCallOrder;
    expect(order.at(-2)).toBeLessThan(ports.onApplied.mock.invocationCallOrder[0]);
    expect(ports.onApplied.mock.invocationCallOrder[0]).toBeLessThan(order.at(-1));
    expect(ports.fetch.mock.calls.every(([url, options]) => url === path && !options.method)).toBe(true);
    expect(ports.showToast).not.toHaveBeenCalledWith(expect.anything(), 'success');
    held(outcome === 'writer');
    expect(saved()).toEqual(outcome === 'writer' ? preview : null);
    expect(output()).toMatch(/outcome.*unknown/i);
  });

  const changes = ['cancelled', 'expired', 'rebind', 'writer', 'changed pointer', 'leave', 'dirty', 'Finish', 'intent', 'focus', 'before click', 'mixed'];
  it.each(['previewed', 'interrupted', 'selected'].flatMap(status => changes.map(boundary => [status, boundary])))(
    'checks the old %s workspace without consuming a new preview: %s', async (status, boundary) => {
      const { controller, ports, bind, state } = fixture(false);
      const interrupted = status === 'interrupted';
      const selected = status === 'selected';
      save(interrupted || selected ? pointer : { id: pointer.id, sha256: HASH });
      const initial = selected ? { status: 'previewed', mode: null } : { status };
      ports.fetch.mockResolvedValueOnce(response(stagedJob({ ...initial, ...(interrupted ? { mode: pointer.mode, recovery_required: true } : {}) })));
      await controller.recover();
      expect(saved()).toEqual(interrupted || selected ? pointer : { id: pointer.id, sha256: HASH });
      const newer = { id: 'newer', sha256: 'c'.repeat(64) };
      const raw = JSON.stringify(newer, null, 2);
      localStorage.setItem(key, raw);
      window.dispatchEvent(new Event('storage'));
      held();
      if (boundary === 'rebind') {
        dispose();
        await bind().recover();
      }
      const retry = q('staged-restore-recovery').querySelector('button');
      const recovery = retry.parentElement;
      const other = document.body.appendChild(document.createElement('button'));
      const finish = { ...newer, mode: 'overwrite', completion_pending: true };
      blurOnDisable(retry);
      retry.focus();
      const before = boundary === 'before click';
      if (before) save(finish);
      expect(retry.textContent).toBe('Check and reload workspace');
      expect(retry.disabled).toBe(false);
      expect(ports.onApplied).not.toHaveBeenCalled();
      expect(ports.fetch).toHaveBeenCalledOnce();
      const proofs = [];
      ports.anySettingsFormDirty.mockReturnValue(boundary === 'dirty');
      ports.confirmDiscardSettingsChanges.mockResolvedValue(false);
      ports.fetch.mockImplementation(async (_url, options) => {
        proofs.push(JSON.parse(decodeURIComponent(options.headers[header])));
        if (proofs.length === 2 && boundary === 'changed pointer') save({ ...newer, mode: 'overwrite' });
        if (proofs.length === 2 && boundary === 'Finish') save(finish);
        if (boundary === 'intent') document.dispatchEvent(new Event('wheel'));
        if (boundary === 'focus') other.focus();
        if (boundary === 'leave') notifySettingsTabHidden();
        const receipt = miss(options, boundary === 'writer' && proofs.length === 2 ? 'd'.repeat(64) : stamp);
        return boundary === 'expired' || (boundary === 'mixed' && proofs.length === 2) ? receipt : {
          ...response(stagedJob({ status: 'aborted', mode: selected ? null : 'overwrite', files_written_count: selected ? 0 : 1 })), headers: receipt.headers
        };
      });
      retry.click();
      await vi.waitFor(() => expect(state.dataProtectionBusy).toBe(false));
      const pending = before || boundary === 'Finish';
      const early = before || ['dirty', 'leave'].includes(boundary);
      const blocked = early || pending || ['changed pointer', 'writer', 'mixed'].includes(boundary);
      expect(proofs).toHaveLength(before ? 0 : early ? 1 : 2);
      expect(ports.fetch).toHaveBeenCalledTimes(1 + proofs.length);
      expect(new Set(proofs.map(fields => fields[0])).size).toBe(proofs.length);
      expect(proofs.every(fields => fields[4] === (interrupted ? pointer.mode : 'unknown'))).toBe(true);
      expect(ports.fetch.mock.calls.every(([url, options]) => url === path && !options.method)).toBe(true);
      expect(ports.onApplied).toHaveBeenCalledTimes(Number(!early));
      expect(ports.confirmDiscardSettingsChanges).toHaveBeenCalledTimes(Number(boundary === 'dirty'));
      held(blocked);
      const expected = pending ? JSON.stringify(finish) : raw;
      expect(localStorage.getItem(key)).toBe(boundary === 'changed pointer' ? JSON.stringify({ ...newer, mode: 'overwrite' }) : expected);
      expect(q('staged-restore-recovery').textContent.includes('Editing can resume')).toBe(!blocked);
      expect(q('btn-restore-apply').disabled).toBe(true);
      const canRetry = blocked && !pending;
      expect(recovery.querySelector('button')).toBe(canRetry ? retry : null);
      expect(recovery.textContent).toMatch(pending ? /new restore.*completion.*Reload the page.*Finish restore/i : /saved restore changed/i);
      if (canRetry) expect(retry.isConnected).toBe(true);
      else {
        const focus = boundary === 'intent' ? document.body : boundary === 'focus' ? other : recovery;
        expect(document.activeElement).toBe(focus);
      }
    });

  it.each(['baseline', 'restore', 'preexisting'])('keeps independent editor locks until their owners release: %s first', async first => {
    const { controller, ports } = fixture();
    const form = q('baseline-form');
    // jsdom's form proxy forwards inherited setters only. Reflect inert on this form alone.
    Object.setPrototypeOf(form, Object.create(Object.getPrototypeOf(form), { inert: {
      get: () => form.hasAttribute('inert'), set: value => { form.toggleAttribute('inert', value); }
    } }));
    form.inert = first === 'preexisting';
    const unlock = lockBaselineForm(form);
    save(pointer);
    ports.fetch.mockResolvedValueOnce(response(stagedJob({ status: 'applied', mode: pointer.mode })));
    const hydration = Promise.withResolvers();
    ports.onApplied.mockReturnValueOnce(hydration.promise);
    const work = controller.recover();
    await vi.waitFor(() => expect(ports.onApplied).toHaveBeenCalledOnce());
    held();
    if (first !== 'restore') unlock();
    const during = form.inert;
    hydration.resolve(true);
    await work;
    const after = form.inert;
    if (first === 'restore') unlock();
    expect({ during, after, final: form.inert }).toEqual({
      during: true, after: first !== 'baseline', final: first === 'preexisting'
    });
    expect(q('config-form').hasAttribute('inert')).toBe(true);
    expect(saved()).toBeNull();
    expect(document.querySelector('[data-restore-editor-hold]')).toBeNull();
  });

  it.each(['off', 'on', 'storage', 'writer', 'replacement', 'finish'])(
    'verifies a disappeared preview without inventing an Apply mode: %s', async variant => {
      const { controller, ports } = fixture(variant !== 'off');
      const preview = { id: pointer.id, sha256: HASH };
      save(preview);
      ports.fetch.mockResolvedValueOnce(response(stagedJob({ status: 'previewed', mode: null, files_written_count: 0 })));
      await controller.recover();
      expect(saved()).toEqual(preview);
      localStorage.removeItem(key);
      const denial = variant === 'storage' && vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('denied'); });
      window.dispatchEvent(new Event('storage'));
      held();
      if (denial) {
        await controller.refresh();
        denial.mockRestore();
      }
      held();
      expect(ports.onApplied).not.toHaveBeenCalled();
      const challenges = [];
      const replacement = { ...preview, id: 'newer' };
      ports.fetch.mockImplementation(async (_url, opts) => {
        if (!opts.headers) return miss(opts);
        challenges.push(JSON.parse(decodeURIComponent(opts.headers[header])));
        if (challenges.length === 2) {
          if (variant === 'replacement') save(replacement);
          if (variant === 'finish') save({ ...pointer, completion_pending: true });
          if (variant === 'writer') return miss(opts, 'd'.repeat(64));
        }
        return miss(opts);
      });
      await controller.refresh();
      expect(challenges).toHaveLength(2);
      expect(challenges[0][0]).not.toBe(challenges[1][0]);
      for (const binding of challenges) expect(binding.slice(1)).toEqual(['synthetic-current-owner', 'fern', HASH, 'unknown']);
      expect(ports.fetch.mock.calls.every(([url, options]) => url === path && !options.method)).toBe(true);
      expect(ports.onApplied).toHaveBeenCalledOnce();
      const blocked = ['writer', 'replacement', 'finish'].includes(variant);
      held(blocked);
      expect(output().includes('Editing can resume')).toBe(!blocked);
      expect(saved()).toEqual(variant === 'replacement' ? replacement : variant === 'finish' ? { ...pointer, completion_pending: true } : null);
      expect(ports.showToast).not.toHaveBeenCalledWith(expect.anything(), 'success');
    });

  it('brackets a reload after a lost dispatch, never repeats the write or presents a receipt', async () => {
    const { controller, ports } = fixture();
    Object.defineProperty(q('restore-archive-file'), 'files', { value: [new File(['zip'], 'example.zip')] });
    ports.fetch.mockResolvedValueOnce(response(stagedJob()))
      .mockResolvedValueOnce(response(stagedJob({ status: 'previewed', preview: stagedPreview() })))
      .mockRejectedValueOnce(new Error('lost'));
    await controller.preview();
    q('restore-mode').value = 'overwrite';
    await controller.apply();
    held();
    expect(saved()).toEqual(pointer);
    ports.showToast.mockClear();
    await controller.refresh();
    held(false);
    expect(saved()).toBeNull();
    expect(output()).toContain('still unknown');
    expect(ports.showToast).not.toHaveBeenCalledWith(expect.anything(), 'success');
    expect(ports.onApplied).toHaveBeenCalledOnce();
    const calls = ports.fetch.mock.calls;
    expect(calls.map(([url]) => url)).toEqual(['/api/backup/restore/jobs', `${path}/preview`, `${path}/apply`, path, path, path]);
    const challenges = calls.slice(4).map(([, opts]) => {
      expect(opts).toMatchObject({ cache: 'no-store', redirect: 'error' });
      const [challenge, ...binding] = JSON.parse(decodeURIComponent(opts.headers[header]));
      expect(binding).toEqual(['synthetic-current-owner', 'fern', HASH, 'overwrite']);
      return challenge;
    });
    expect(new Set(challenges).size).toBe(2);
    expect(q('care').value).toBe('reloaded');
  });

  it.each([false, true])('protects a cold draft through refusal, retries reads only, enabled: %s', async enabled => {
    const { controller, ports } = fixture(enabled);
    save(pointer);
    q('care').value = 'unsaved';
    ports.anySettingsFormDirty.mockReturnValue(true);
    ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(false).mockImplementationOnce(async ({ deferReset }) => {
      deferReset(() => q('care').value === 'unsaved');
      return true;
    });
    await controller.recover();
    held();
    expect(saved()).toEqual(pointer);
    expect(q('care').value).toBe('unsaved');
    expect(ports.onApplied).not.toHaveBeenCalled();
    await controller.refresh();
    expect(ports.confirmDiscardSettingsChanges).toHaveBeenCalledTimes(2);
    expect(ports.fetch.mock.calls.every(([url, options]) => url === path && !options.method)).toBe(true);
    held(false);
    expect(saved()).toBeNull();
    expect(q('restore-archive-file').disabled).toBe(!enabled);
  });

  it.each(['old server', 'denied', 'network', 'redirect', 'ambiguous', 'missing scope', 'unverified', 'protected', 'unknown explicit'])(
    'rejects unsupported or unauthorized evidence: %s', async condition => {
      const { controller, ports, state } = fixture();
      save(pointer);
      if (condition === 'unknown explicit') window.history.replaceState(null, '', '/?terrarium=missing');
      if (condition === 'missing scope') state.activeTerrarium = null;
      if (condition === 'unverified') state.experimentalFeatures.authorityVerified = false;
      if (condition === 'protected') localStorage.setItem('terrarium_protected_restore_job_v1', JSON.stringify({ jobId: 'other', sha256: HASH }));
      ports.fetch.mockImplementation(async (_url, options) => {
        if (!options.headers) return miss(options);
        if (condition === 'network') throw new Error('offline');
        if (condition === 'denied') return response(absent, false, 403);
        if (condition === 'old server') return response(absent, false, 404);
        if (condition === 'redirect') return { ...miss(options), redirected: true };
        if (condition === 'ambiguous') return { ...miss(options), json: async () => ({ ...absent, completion_pending: true }) };
        return miss(options);
      });
      await controller.recover();
      held();
      expect(saved()).toEqual(pointer);
      expect(ports.onApplied).not.toHaveBeenCalled();
      expect(q('btn-staged-restore-refresh').disabled).toBe(false);
      expect(q('btn-restore-apply').disabled).toBe(true);
      expect(output()).toContain('Refresh restore status');
    });

  it.each(['writer', 'replayed', 'present', 'actor', 'enclosure', 'epoch', 'role', 'generation', 'new job', 'pending', 'exit', 'rebind', 'pagehide'])(
    'keeps protection across a delayed last response: %s', async boundary => {
      const { controller, ports, state, bind } = fixture(false);
      save(pointer);
      const last = Promise.withResolvers();
      const started = Promise.withResolvers();
      let first;
      ports.fetch.mockImplementation(async (_url, opts) => {
        if (!opts.headers) return miss(opts);
        if (!first) { first = miss(opts); return first; }
        started.resolve(opts);
        return last.promise;
      });
      const work = controller.recover();
      const opts = await started.promise;
      held();
      expect(saved()).toEqual(pointer);
      if (boundary === 'actor') state.auth.userId = 'other';
      if (boundary === 'generation') state.experimentalFeatures.identityGeneration = 2;
      if (boundary === 'role') state.auth.role = 'keeper';
      if (boundary === 'enclosure') state.activeTerrarium = 'orchid';
      if (boundary === 'epoch') state.evidenceEpoch++;
      if (boundary === 'new job') save({ ...pointer, id: 'replacement' });
      if (boundary === 'pending') save({ ...pointer, completion_pending: true });
      if (boundary === 'exit') notifySettingsTabHidden();
      if (boundary === 'rebind') bind();
      if (boundary === 'pagehide') window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      last.resolve(boundary === 'replayed' ? first : boundary === 'present' ? response(stagedJob())
        : miss(opts, boundary === 'writer' ? 'c'.repeat(64) : stamp));
      await work;
      held();
      expect(saved()).toEqual(boundary === 'new job' ? { ...pointer, id: 'replacement' }
        : boundary === 'pending' ? { ...pointer, completion_pending: true } : pointer);
      expect(output()).not.toContain('Editing can resume');
      expect(ports.fetch).toHaveBeenCalledTimes(3);
    });

  it('keeps the Settings pause and draft on a denied-storage Finish remount', async () => {
    const { controller, ports, bind } = fixture();
    save({ ...pointer, completion_pending: true });
    q('care').value = 'draft';
    ports.fetch.mockResolvedValueOnce(response({ ...pointer, status: 'applied' }));
    await controller.recover();
    dispose();
    const store = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('denied'); });
    try {
      const next = bind();
      await next.recover();
      held();
      expect(q('care').value).toBe('draft');
      expect(output()).toContain('needs completion evidence');
      expect(ports.onApplied).not.toHaveBeenCalled();
      expect(ports.fetch).toHaveBeenCalledTimes(2);
      expect(ports.fetch.mock.calls.every(([url, options]) => url === path && !options.method)).toBe(true);
    } finally { store.mockRestore(); }
  });

  it('reconnects to the remembered job without storage and retains a pending Finish through another miss', async () => {
    const { controller, ports, bind } = fixture(false);
    save(pointer);
    ports.fetch.mockRejectedValueOnce(new Error('offline'));
    await controller.recover();
    dispose();
    localStorage.clear();
    ports.fetch.mockResolvedValueOnce(response({ ...pointer, status: 'applied', completion_pending: true,
      key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } }));
    const next = bind();
    await next.recover();
    expect(q('btn-restore-apply').textContent).toBe('Finish restore');
    expect(q('restore-key-accounting-warning').hidden).toBe(false);
    await next.refresh();
    held();
    expect(saved()).toEqual({ ...pointer, completion_pending: true });
    expect(ports.onApplied).not.toHaveBeenCalled();
    expect(ports.fetch.mock.calls.every(([url, options]) => url === path && !options.headers && !options.method)).toBe(true);
    expect(output()).toMatch(/needs completion evidence/);
  });

  it.each([false, undefined])('requires clean Finish after a late same-job marker and a lost Finish reply, flag: %s', async flag => {
    const { controller, ports } = fixture(false);
    save(pointer);
    const pending = { ...pointer, completion_pending: true };
    const finalized = { ...pointer, status: 'applied', completion_pending: flag };
    ports.fetch.mockImplementationOnce(async () => { save(pending); return response(finalized); });
    await controller.recover();
    held();
    expect(saved()).toEqual(pending);
    expect(ports.onApplied).not.toHaveBeenCalled();
    ports.fetch.mockRejectedValueOnce(new Error('lost Finish'));
    await controller.apply();
    await controller.refresh();
    held();
    expect(output()).toContain('needs completion evidence');
    expect(saved()).toEqual(pending);
    ports.fetch.mockResolvedValueOnce(response(finalized));
    await controller.refresh();
    expect(q('btn-restore-apply').disabled).toBe(false);
    expect(ports.onApplied).not.toHaveBeenCalled();
    ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: pointer.id, mode: pointer.mode,
      files_written: [], idempotent_replay: true }));
    await controller.apply();
    const posts = ports.fetch.mock.calls.filter(([, o]) => o.method === 'POST');
    expect(posts.map(([url, o]) => [url, JSON.parse(o.body)])).toEqual(Array(2).fill([
      `${path}/apply`, { mode: pointer.mode, sha256: HASH, completion_only: true }
    ]));
    expect(ports.showConfirmDialog).toHaveBeenCalledTimes(2);
    expect(ports.onApplied).toHaveBeenCalledOnce();
    expect(saved()).toBeNull();
    held(false);
  });
});

it.each(['save', 'delete', 'late confirmation'])('blocks baseline %s during restore recovery', async action => {
  const { loadApp } = await import('./helpers/load-app.js');
  const app = await loadApp('?terrarium=synthetic-enclosure', { generated: true });
  app.__setSettingsReadyForTest('synthetic-enclosure');
  const { appState } = await import('../../public/app/app-state.js');
  const state = await import('../../public/app/features/settings/state.js');
  const { saveBaseline, populateBaselineForm } = await import('../../public/app/features/settings/baseline.js');
  const { runCareProfileAction } = await import('../../public/app/features/residents/care-profile-actions.js');
  const profiles = await import('../../public/app/features/residents/care-profiles.js');
  const { createStagedRestoreController: mountRestore } = await import('../../public/app/features/backup-restore/staged-restore.js');
  const escapes = await import('../../public/app/domain/html-escape.js');
  const ctx = {
    state: appState, deps: { document, ...escapes, fetch: vi.fn(), showConfirmDialog: vi.fn(async () => true),
      apiPathForTerrarium: (url, id) => `${url}?terrarium=${encodeURIComponent(id)}` },
    actions: { populateBaselineForm, showToast: vi.fn() }
  };
  profiles.init(ctx);
  const original = {
    context_epoch: '1'.repeat(64), enclosure: { door: 'Sliding' }, residents: [], primary_resident_id: null, resident: null,
    care_profiles: [{ id: 'unused', common_name: 'Unused guidance', source: 'keeper', care_sheet: 'Synthetic draft' }]
  };
  ctx.state.currentBaseline = original;
  populateBaselineForm(original, original.context_epoch);
  state.markSettingsFormClean('enclosureBaseline');
  const remove = () => runCareProfileAction(ctx, document.querySelector('[data-care-profile-id="unused"] [data-care-profile-action="delete"]'));
  const decision = Promise.withResolvers();
  const late = action === 'late confirmation';
  if (late) ctx.deps.showConfirmDialog.mockReturnValueOnce(decision.promise);
  const started = late ? remove() : null;
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledTimes(Number(late));
  const job = stagedJob({ mode: 'overwrite', status: 'interrupted', recovery_required: true });
  const restore = mountRestore({ state: ownerContextState() }, {
    document, window, fetch: vi.fn(async () => response(job)), currentRole: () => 'owner',
    isExperimentalEnabled: () => true, isRecoveryAllowed: () => true, isProtectedActive: () => false,
    showConfirmDialog: vi.fn(), showToast: vi.fn(), syncExport: vi.fn(), anySettingsFormDirty: () => false,
    confirmDiscardSettingsChanges: vi.fn(), onApplied: vi.fn(), adoptProtectedJob: vi.fn(),
    getManagedRestoreSelections: () => [], confirmRestoreMaterial: vi.fn(), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn()
  });
  dispose = restore.bind();
  save(pointer);
  await restore.recover();
  expect(document.querySelector('#baseline-form[data-restore-held][inert]')).not.toBeNull();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({}, false, 409)));
  ctx.deps.fetch.mockResolvedValue(response({}, false, 409));
  decision.resolve(true);
  if (action === 'save') {
    q('enc-door').value = 'Hinged';
    await saveBaseline();
  } else await (started ?? remove());
  expect(window.fetch).not.toHaveBeenCalled();
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledTimes(Number(late));
});
