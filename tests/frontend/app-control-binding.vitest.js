import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as unloadGuardModule from '../../public/app/core/unload-guard.js';
import * as shellListenersModule from '../../public/app/features/core/event-listeners.js';
import * as settingsModule from '../../public/app/features/settings/index.js';
import * as terrariumManagerModule from '../../public/app/features/terrarium-manager/index.js';
import * as onboardingModule from '../../public/app/features/onboarding/index.js';
import * as backupRestoreModule from '../../public/app/features/backup-restore/index.js';
import * as residentsModule from '../../public/app/features/residents/index.js';
import * as diagnosticsModule from '../../public/app/features/diagnostics/index.js';
import * as observationsModule from '../../public/app/features/observations/index.js';
import * as caretakerControlsModule from '../../public/app/features/observations/caretaker-controls.js';
import * as uploadsModule from '../../public/app/features/uploads/index.js';
import * as trendsModule from '../../public/app/features/trends/index.js';
import * as timelapseControlsModule from '../../public/app/features/core/timelapse-controls.js';
import * as uiPrimitives from '../../public/app/core/ui-primitives.js';
import {
  bindAppControls,
  initializeAppShell
} from '../../public/app.js';
import { appContext } from '../../public/app/runtime-context.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');

describe('app-control-binding composition root contract', () => {
  it('keeps chart capabilities registered even when their consumers have lossy fallbacks', () => {
    for (const name of ['readThemeColor', 'hexToRgba', 'convertDeltaC', 'formatTargetInputValue']) {
      expect(typeof appContext.deps[name], name).toBe('function');
    }
    expect(appContext.deps.hexToRgba('#ff0000', 0.25)).toBe('rgba(255, 0, 0, 0.25)');
    expect(appContext.deps.formatTargetInputValue(22.24)).toBe('22.2');
  });

  let testController;

  beforeEach(() => {
    testController = new AbortController();
    document.body.innerHTML = `
      <input id="date-select" value="2026-07-08">
      <div id="caretaker-modal" hidden></div>
      <div id="lightbox" hidden></div>
      <button id="close-lightbox"></button>
    `;
    window.scrollTo = vi.fn();
  });

  afterEach(() => {
    testController.abort();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('enforces production once-only singleton and resets via signal abort lifecycle', () => {
    const bindSettingsSpy = vi.spyOn(settingsModule, 'bindSettingsControls');

    // First call binds
    bindAppControls(appContext, { signal: testController.signal });
    expect(bindSettingsSpy).toHaveBeenCalledTimes(1);

    // Second call without abort is a no-op (production once-only)
    bindAppControls(appContext, { signal: testController.signal });
    expect(bindSettingsSpy).toHaveBeenCalledTimes(1);

    // Aborting signal releases the lifetime binding
    testController.abort();

    // New controller allows clean rebinding
    const newController = new AbortController();
    bindAppControls(appContext, { signal: newController.signal });
    expect(bindSettingsSpy).toHaveBeenCalledTimes(2);

    newController.abort();
  });

  it('an already-aborted signal does not set the bound flag', () => {
    const bindSettingsSpy = vi.spyOn(settingsModule, 'bindSettingsControls');
    const abortedSignal = AbortSignal.abort();

    // Calling with already-aborted signal returns without binding or setting flag
    bindAppControls(appContext, { signal: abortedSignal });
    expect(bindSettingsSpy).not.toHaveBeenCalled();

    // Subsequent normal call successfully binds
    bindAppControls(appContext, { signal: testController.signal });
    expect(bindSettingsSpy).toHaveBeenCalledTimes(1);
  });

  it('an initialization exception cleans up partial listeners and does not mark boot complete', () => {
    vi.spyOn(terrariumManagerModule, 'bindTerrariumManagerControls').mockImplementationOnce(() => {
      throw new Error('Simulated terrarium init failure');
    });

    const bindSettingsSpy = vi.spyOn(settingsModule, 'bindSettingsControls');

    // First call throws
    expect(() => bindAppControls(appContext, { signal: testController.signal }))
      .toThrow('Simulated terrarium init failure');

    // Bound flag was not marked complete, so retry succeeds
    expect(() => bindAppControls(appContext, { signal: testController.signal }))
      .not.toThrow();
    expect(bindSettingsSpy).toHaveBeenCalledTimes(2);
  });

  it('binds controls in exact sequence: settings, shell, terrarium, onboarding, backup, residents, diagnostics, observations, caretaker, uploads, trends, timelapse', () => {
    const sequence = [];

    vi.spyOn(settingsModule, 'bindSettingsControls').mockImplementation(() => {
      sequence.push('settings');
    });
    vi.spyOn(shellListenersModule, 'bindShellListeners').mockImplementation(() => {
      sequence.push('shell');
    });
    vi.spyOn(terrariumManagerModule, 'bindTerrariumManagerControls').mockImplementation(() => {
      sequence.push('terrarium');
    });
    vi.spyOn(onboardingModule, 'bindOnboardingControls').mockImplementation(() => {
      sequence.push('onboarding');
    });
    vi.spyOn(backupRestoreModule, 'bindBackupRestoreControls').mockImplementation(() => {
      sequence.push('backup');
    });
    vi.spyOn(residentsModule, 'bindResidentsControls').mockImplementation(() => {
      sequence.push('residents');
    });
    vi.spyOn(diagnosticsModule, 'setupSupportDiagnosticsControls').mockImplementation(() => {
      sequence.push('diagnostics');
    });
    vi.spyOn(observationsModule, 'bind').mockImplementation(() => {
      sequence.push('observations');
    });
    vi.spyOn(caretakerControlsModule, 'bindCaretakerControls').mockImplementation(() => {
      sequence.push('caretaker');
    });
    vi.spyOn(uploadsModule, 'bind').mockImplementation(() => {
      sequence.push('uploads');
    });
    vi.spyOn(trendsModule, 'bind').mockImplementation(() => {
      sequence.push('trends');
    });
    vi.spyOn(timelapseControlsModule, 'bindTimelapseControls').mockImplementation(() => {
      sequence.push('timelapse');
    });

    bindAppControls(appContext, { signal: testController.signal });

    expect(sequence).toEqual([
      'settings',
      'shell',
      'terrarium',
      'onboarding',
      'backup',
      'residents',
      'diagnostics',
      'observations',
      'caretaker',
      'uploads',
      'trends',
      'timelapse'
    ]);
  });

  it('registers unload guards in exact order: settings-unsaved, caretaker-note, timelapse-render', () => {
    const guardsRegistered = [];
    vi.spyOn(unloadGuardModule, 'registerUnloadGuard').mockImplementation((name) => {
      guardsRegistered.push(name);
    });

    bindAppControls(appContext, { signal: testController.signal });

    const relevantGuards = guardsRegistered.filter(g =>
      ['settings-unsaved', 'caretaker-note', 'timelapse-render'].includes(g)
    );

    expect(relevantGuards).toEqual([
      'settings-unsaved',
      'caretaker-note',
      'timelapse-render'
    ]);
  });

  it('passes genuine function ports to shell, caretaker, and timelapse and does not auto-approve dialogs', () => {
    let capturedShellPorts = null;
    let capturedCaretakerPorts = null;
    let capturedTimelapsePorts = null;

    vi.spyOn(shellListenersModule, 'bindShellListeners').mockImplementation((ctx, ports) => {
      capturedShellPorts = ports;
    });
    vi.spyOn(caretakerControlsModule, 'bindCaretakerControls').mockImplementation((ctx, ports) => {
      capturedCaretakerPorts = ports;
    });
    vi.spyOn(timelapseControlsModule, 'bindTimelapseControls').mockImplementation((ctx, ports) => {
      capturedTimelapsePorts = ports;
    });

    bindAppControls(appContext, { signal: testController.signal });

    expect(typeof capturedShellPorts.getActiveTabId).toBe('function');
    expect(typeof capturedShellPorts.showConfirmDialog).toBe('function');
    expect(typeof capturedCaretakerPorts.lockBodyScroll).toBe('function');
    expect(typeof capturedCaretakerPorts.showConfirmDialog).toBe('function');
    expect(typeof capturedTimelapsePorts.checkRenderStatus).toBe('function');
    expect(typeof capturedTimelapsePorts.showConfirmDialog).toBe('function');

    // Confirm that showConfirmDialog routes through window override when present
    const customConfirm = vi.fn().mockResolvedValue(false);
    window.showConfirmDialog = customConfirm;

    capturedShellPorts.showConfirmDialog({ title: 'Test' });
    expect(customConfirm).toHaveBeenCalledWith({ title: 'Test' });

    delete window.showConfirmDialog;
  });

  it('keeps role fetched first during initializeAppShell before bindAppControls runs', async () => {
    const order = [];

    vi.stubGlobal('fetch', vi.fn(async input => {
      const path = new URL(input, window.location.origin).pathname;
      const reply = value => ({ ok: true, json: async () => value });
      if (path === '/api/auth/status') {
        order.push('account');
        return reply({ enabled: false, configured: false, authenticated: false, user: null });
      }
      if (path === '/api/terrariums') return reply({ scope: 'real', default_terrarium: null, needs_setup: false,
        terrariums: [{ id: 'garden', name: 'Garden', role: 'animal' }] });
      if (path === '/api/experimental-features') return reply({ features: { keeper_ai: false, blue_whale: false } });
      return reply({});
    }));

    vi.spyOn(settingsModule, 'bindSettingsControls').mockImplementation(() => {
      order.push('bindControls');
    });

    await initializeAppShell({ signal: testController.signal });

    expect(order).toContain('bindControls');
    expect(order[0]).toBe('account');
    expect(appContext.state.defaultTerrarium).toBe('garden');
  });

  it('binds twice on real full public/index.html body fixture producing one reload toast and one modal open', async () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    document.body.innerHTML = bodyMatch ? bodyMatch[1] : '';

    const original = Object.getOwnPropertyDescriptor(window, 'showToast');
    vi.useFakeTimers();
    try {
      delete window.showToast;
      expect(appContext.actions.showToast).toBe(uiPrimitives.showToast);
      bindAppControls(appContext, { signal: testController.signal });
      bindAppControls(appContext, { signal: testController.signal });

      const btnReload = document.getElementById('btn-reload-timelapse');
      expect(btnReload).toBeTruthy();
      const message = 'Timelapse player reloaded.';
      const reloadToasts = () => [...document.querySelectorAll('#toast-container .toast')]
        .filter(node => node.textContent === message);
      expect(reloadToasts()).toHaveLength(0);
      btnReload.click();
      const hub = document.getElementById('toast-container');
      expect(hub.querySelectorAll('.toast')).toHaveLength(1);
      const toast = hub.querySelector('.toast');
      expect(toast.isConnected).toBe(true);
      expect(toast.textContent).toBe('');
      expect(toast.getAttribute('role')).toBe('status');
      expect(toast.closest('[hidden], [aria-hidden="true"], [inert]')).toBeNull();
      expect(getComputedStyle(toast).display).not.toBe('none');
      expect(getComputedStyle(toast).visibility).not.toBe('hidden');
      const observer = new MutationObserver(() => {});
      observer.observe(toast, { childList: true, characterData: true, subtree: true });
      vi.advanceTimersToNextFrame();
      expect(toast.textContent).toBe('');
      vi.advanceTimersToNextFrame();
      expect(reloadToasts()).toHaveLength(1);
      expect(reloadToasts()[0]).toBe(toast);
      expect(observer.takeRecords()).toHaveLength(1);

      const override = vi.fn();
      window.showToast = override;
      btnReload.click();
      expect(override).toHaveBeenCalledExactlyOnceWith(message, 'info');
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      expect(observer.takeRecords()).toHaveLength(0);
      observer.disconnect();
      expect(hub.querySelectorAll('.toast')).toHaveLength(1);
      expect(override).toHaveBeenCalledExactlyOnceWith(message, 'info');
      expect(reloadToasts()).toEqual([toast]);
    } finally {
      if (original) Object.defineProperty(window, 'showToast', original);
      else delete window.showToast;
      vi.clearAllTimers();
      vi.useRealTimers();
    }

    // 2. One modal open: click #btn-caretaker-toggle
    const btnCaretaker = document.getElementById('btn-caretaker-toggle');
    const caretakerModal = document.getElementById('caretaker-modal');
    expect(btnCaretaker).toBeTruthy();
    expect(caretakerModal).toBeTruthy();

    expect(caretakerModal.hidden).toBe(true);
    btnCaretaker.click();
    expect(caretakerModal.hidden).toBe(false);
  });
});
