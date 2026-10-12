import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requirePorts } from '../../public/app/core/ports.js';
import { bindShellListeners } from '../../public/app/features/core/event-listeners.js';
import { init as initRenderStatus } from '../../public/app/features/core/render-status.js';
import { bindCaretakerControls } from '../../public/app/features/observations/caretaker-controls.js';
import { bindTimelapseControls } from '../../public/app/features/core/timelapse-controls.js';
import { bindSettingsControls } from '../../public/app/features/settings/index.js';
import { bindTerrariumManagerControls } from '../../public/app/features/terrarium-manager/index.js';
import { bindOnboardingControls } from '../../public/app/features/onboarding/index.js';
import { bindBackupRestoreControls } from '../../public/app/features/backup-restore/index.js';
import { bindResidentsControls } from '../../public/app/features/residents/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');

describe('explicit ports freeze contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  describe('requirePorts helper', () => {
    it('returns a frozen object with only the requested ports', () => {
      const ports = {
        fetchData: vi.fn(),
        showToast: vi.fn(),
        extraPort: vi.fn()
      };
      const result = requirePorts('testOwner', ports, ['fetchData', 'showToast']);
      expect(Object.isFrozen(result)).toBe(true);
      expect(result.fetchData).toBe(ports.fetchData);
      expect(result.showToast).toBe(ports.showToast);
      expect(result.extraPort).toBeUndefined();
    });

    it('throws TypeError with descriptive message when a required port is missing or not a function', () => {
      expect(() => requirePorts('testModule', {}, ['missingFn']))
        .toThrow(new TypeError('testModule: missing required port missingFn'));

      expect(() => requirePorts('testModule', { notAFn: 'string' }, ['notAFn']))
        .toThrow(new TypeError('testModule: missing required port notAFn'));

      expect(() => requirePorts('testModule', null, ['anyFn']))
        .toThrow(new TypeError('testModule: missing required port anyFn'));
    });

    it('throws when multiple or all required ports are missing', () => {
      expect(() => requirePorts('allMissingOwner', {}, ['portA', 'portB']))
        .toThrow(new TypeError('allMissingOwner: missing required port portA'));
    });
  });

  describe('shell listeners explicit ports', () => {
    const ALL_SHELL_PORTS = [
      'getActiveTabId',
      'switchTab',
      'syncStateToUrl',
      'loadStateFromUrl',
      'fetchConfig',
      'fetchData',
      'loadTrends',
      'showConfirmDialog',
      'closeCaretakerModal',
      'confirmDiscardSettingsChanges',
      'confirmSettingsSubPageSwitch',
      'activateSettingsSubPage',
      'isValidSettingsSectionId',
      'resolveSettingsSubPageId',
      'settingsSubPageById',
      'openModal',
      'closeModal',
      'isModalOpen',
      'lockBodyScroll',
      'unlockBodyScroll',
      'setLightboxMedia',
      'closeImageLightbox'
    ];

    it('requires all 22 shell ports and throws when any port is omitted', () => {
      for (const missingPort of ALL_SHELL_PORTS) {
        const ports = {};
        for (const p of ALL_SHELL_PORTS) {
          if (p !== missingPort) ports[p] = vi.fn();
        }
        expect(() => bindShellListeners({ state: {} }, ports))
          .toThrow(new TypeError(`shell: missing required port ${missingPort}`));
      }
    });

    it('succeeds when all 22 required shell ports are provided', () => {
      const ports = {};
      for (const p of ALL_SHELL_PORTS) ports[p] = vi.fn();
      expect(() => bindShellListeners({ state: {} }, ports)).not.toThrow();
    });
  });

  describe('render-status explicit ports', () => {
    const REQUIRED_RENDER_PORTS = [
      'apiPathForTerrarium',
      'getActiveTerrarium',
      'getTerrariumName',
      'showToast',
      'showConfirmDialog'
    ];

    it('fails at init when any required render-status capability is missing', () => {
      for (const missing of REQUIRED_RENDER_PORTS) {
        const ports = {};
        for (const p of REQUIRED_RENDER_PORTS) {
          if (p !== missing) ports[p] = vi.fn();
        }
        expect(() => initRenderStatus({ state: {} }, ports))
          .toThrow(new TypeError(`render-status: missing required port ${missing}`));
      }
    });

    it('succeeds when all required render-status ports are functions', () => {
      const ports = {};
      for (const p of REQUIRED_RENDER_PORTS) ports[p] = vi.fn();
      expect(() => initRenderStatus({ state: {} }, ports)).not.toThrow();
    });
  });

  describe('caretaker-controls explicit ports', () => {
    const REQUIRED_CARETAKER_PORTS = [
      'lockBodyScroll',
      'showConfirmDialog',
      'showToast',
      'apiPathForTerrarium',
      'refreshTimeline'
    ];

    it('fails at init when any required caretaker capability is missing', () => {
      for (const missing of REQUIRED_CARETAKER_PORTS) {
        const ports = {};
        for (const p of REQUIRED_CARETAKER_PORTS) {
          if (p !== missing) ports[p] = vi.fn();
        }
        expect(() => bindCaretakerControls({ state: {} }, ports))
          .toThrow(new TypeError(`caretakerControls: missing required port ${missing}`));
      }
    });

    it('succeeds when all required caretaker ports are functions', () => {
      const ports = {};
      for (const p of REQUIRED_CARETAKER_PORTS) ports[p] = vi.fn();
      expect(() => bindCaretakerControls({ state: {} }, ports)).not.toThrow();
    });
  });

  describe('timelapse-controls explicit ports', () => {
    const REQUIRED_TIMELAPSE_PORTS = [
      'apiPathForTerrarium',
      'getActiveTerrarium',
      'getTerrariumName',
      'showToast',
      'showConfirmDialog',
      'checkRenderStatus',
      'reloadTimelapsePlayer'
    ];

    it('fails at init when any required timelapse capability is missing', () => {
      for (const missing of REQUIRED_TIMELAPSE_PORTS) {
        const ports = {};
        for (const p of REQUIRED_TIMELAPSE_PORTS) {
          if (p !== missing) ports[p] = vi.fn();
        }
        expect(() => bindTimelapseControls({ state: {} }, ports))
          .toThrow(new TypeError(`timelapse-controls: missing required port ${missing}`));
      }
    });

    it('succeeds when all required timelapse ports are functions', () => {
      const ports = {};
      for (const p of REQUIRED_TIMELAPSE_PORTS) ports[p] = vi.fn();
      expect(() => bindTimelapseControls({ state: {} }, ports)).not.toThrow();
    });
  });

  describe('settings and feature-writer control signatures', () => {
    it('bindSettingsControls requires setupAccountManagementControls port', () => {
      expect(() => bindSettingsControls({ state: {} }, {}))
        .toThrow(new TypeError('Settings: missing required port setupAccountManagementControls'));

      expect(() => bindSettingsControls({ state: {} }, { setupAccountManagementControls: vi.fn() }))
        .not.toThrow();
    });

    it('bindTerrariumManagerControls, bindOnboardingControls, bindBackupRestoreControls, bindResidentsControls accept (ctx, ports, { signal }) signature', () => {
      const ctx = { state: {}, deps: { document }, actions: {} };
      expect(() => bindTerrariumManagerControls(ctx, {}, {})).not.toThrow();
      expect(() => bindOnboardingControls(ctx, {}, {})).not.toThrow();
      expect(() => bindBackupRestoreControls(ctx, {}, {})).not.toThrow();
      expect(() => bindResidentsControls(ctx, {}, {})).not.toThrow();
    });
  });

  describe('migrated modules contain no string service locators', () => {
    const migratedFiles = [
      'public/app/features/core/event-listeners.js',
      'public/app/features/core/timelapse-controls.js',
      'public/app/features/observations/caretaker-controls.js',
      'public/app/features/core/render-status.js',
      'public/app/features/core/caretaker-modal.js'
    ];

    it('has zero call/dep/action string locators in migrated control files', () => {
      for (const relPath of migratedFiles) {
        const fullPath = path.join(REPO_ROOT, relPath);
        const source = fs.readFileSync(fullPath, 'utf8');
        const matches = [...source.matchAll(/\b(?:call|dep|action)\((['"`])([^'"`]+)\1/g)].map(m => m[2]);
        expect(matches, `Expected no service locator string calls in ${relPath}`).toEqual([]);
      }
    });
  });
});
