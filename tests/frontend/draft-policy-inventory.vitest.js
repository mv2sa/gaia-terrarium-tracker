import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { resolveDraftPolicy } from '../../public/app/core/field-drafts.js';
import {
  openArchiveDialog,
  openCreateResidentDialog,
  openReactivateDialog,
  openSuccessionDialog
} from '../../public/app/features/residents/lifecycle-dialogs.js';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import { init as initResidents } from '../../public/app/features/residents/index.js';
import { setup as setupNotes } from './notes-fixture.js';
import { setupLengths } from './length-fixture.js';
import { createOverviewReadingSettings } from '../../public/app/features/settings/overview-reading.js';
import { enhanceRoster } from '../../public/app/features/settings/account-owner-roster.js';
import { createSelectiveExportController } from '../../public/app/features/backup-restore/selective-export.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import * as settings from '../../public/app/features/settings/state.js';

export const ALLOWED_DRAFT_POLICIES = new Set(['fields', 'semantic', 'ignore']);
export const ALLOWED_DRAFT_OWNERS = new Set([
  'settings',
  'sensors',
  'generic-field',
  'weights',
  'backup-restore',
  'reports',
  'residents',
  'observations',
  'timelapse'
]);
export const ALLOWED_DRAFT_SURFACES = new Set([
  'settings',
  'sensors',
  'overview',
  'trends',
  'observations',
  'residents',
  'weights',
  'account',
  'onboarding',
  'lifecycle',
  'reports',
  'timelapse',
  'backup-restore',
  'diagnostics',
  'uploads',
  'unknown'
]);

function assembleHtmlFragmentDom() {
  const htmlDir = path.resolve(process.cwd(), 'public/html');
  const files = fs.readdirSync(htmlDir)
    .filter(file => file.endsWith('.html'))
    .sort((a, b) => {
      const numA = Number.parseInt(a.match(/^\d+/)?.[0] || '0', 10);
      const numB = Number.parseInt(b.match(/^\d+/)?.[0] || '0', 10);
      return numA - numB;
    });

  const fullHtml = files.map(file => fs.readFileSync(path.join(htmlDir, file), 'utf8')).join('\n');
  const dom = new JSDOM(fullHtml);
  return { dom, doc: dom.window.document, files };
}

export function validateControlClassification(el) {
  const issues = [];
  const resolved = resolveDraftPolicy(el);

  if (!ALLOWED_DRAFT_POLICIES.has(resolved.policy) || resolved.policy === 'unclassified') {
    issues.push(`Unclassified draft policy "${resolved.policy}" on <${el.tagName.toLowerCase()} id="${el.id || ''}">`);
  }

  // Raw attribute validation on element and every ancestor for bogus overrides
  let curr = el;
  while (curr && curr.nodeType === 1) {
    if (curr.hasAttribute?.('data-draft-policy')) {
      const p = curr.getAttribute('data-draft-policy');
      if (!ALLOWED_DRAFT_POLICIES.has(p)) {
        issues.push(`Bogus raw data-draft-policy "${p}" on <${curr.tagName.toLowerCase()} id="${curr.id || ''}">`);
      }
    }
    if (curr.hasAttribute?.('data-draft-owner')) {
      const o = curr.getAttribute('data-draft-owner');
      if (!ALLOWED_DRAFT_OWNERS.has(o)) {
        issues.push(`Bogus raw data-draft-owner "${o}" on <${curr.tagName.toLowerCase()} id="${curr.id || ''}">`);
      }
    }
    if (curr.hasAttribute?.('data-draft-surface')) {
      const s = curr.getAttribute('data-draft-surface');
      if (!ALLOWED_DRAFT_SURFACES.has(s)) {
        issues.push(`Bogus raw data-draft-surface "${s}" on <${curr.tagName.toLowerCase()} id="${curr.id || ''}">`);
      }
    }
    curr = curr.parentElement;
  }

  if (resolved.policy === 'fields' || resolved.policy === 'semantic') {
    if (!ALLOWED_DRAFT_OWNERS.has(resolved.owner) || resolved.owner === 'generic-field') {
      issues.push(`Invalid draft owner "${resolved.owner}" for policy "${resolved.policy}" on <${el.tagName.toLowerCase()} id="${el.id || ''}">`);
    }
    if (!ALLOWED_DRAFT_SURFACES.has(resolved.surface) || resolved.surface === 'unknown') {
      issues.push(`Invalid draft surface "${resolved.surface}" for policy "${resolved.policy}" on <${el.tagName.toLowerCase()} id="${el.id || ''}">`);
    }
  }

  return {
    valid: issues.length === 0,
    resolved,
    issues
  };
}

describe('Draft policy inventory and classification (#969)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('assembles all public/html fragments in numeric order and validates every editable control', () => {
    const { doc, files } = assembleHtmlFragmentDom();
    expect(files.length).toBeGreaterThanOrEqual(16);

    const editableControls = Array.from(doc.querySelectorAll(
      'input:not([type="hidden"]), textarea, select, [contenteditable="true"]'
    ));
    expect(editableControls.length).toBeGreaterThanOrEqual(120);

    const failures = [];
    for (const el of editableControls) {
      const result = validateControlClassification(el);
      if (!result.valid) {
        failures.push({
          id: el.id || el.getAttribute('name') || el.tagName,
          issues: result.issues
        });
      }
    }

    expect(failures).toEqual([]);
  });

  it('scans generated public/index.html unconditionally and asserts parity with source fragments', () => {
    const indexPath = path.resolve(process.cwd(), 'public/index.html');
    expect(fs.existsSync(indexPath)).toBe(true);

    const indexHtml = fs.readFileSync(indexPath, 'utf8');
    const indexDom = new JSDOM(indexHtml);
    const indexDoc = indexDom.window.document;

    const { doc: fragmentDoc } = assembleHtmlFragmentDom();

    const indexControls = Array.from(indexDoc.querySelectorAll(
      'input:not([type="hidden"]), textarea, select, [contenteditable="true"]'
    ));
    const fragmentControls = Array.from(fragmentDoc.querySelectorAll(
      'input:not([type="hidden"]), textarea, select, [contenteditable="true"]'
    ));

    expect(indexControls.length).toBe(fragmentControls.length);

    for (let i = 0; i < indexControls.length; i++) {
      const idxEl = indexControls[i];
      const fragEl = fragmentControls[i];
      expect(idxEl.id || idxEl.name || idxEl.tagName).toBe(fragEl.id || fragEl.name || fragEl.tagName);

      const idxResult = validateControlClassification(idxEl);
      const fragResult = validateControlClassification(fragEl);

      expect(idxResult.valid).toBe(true);
      expect(fragResult.valid).toBe(true);
      expect(idxResult.resolved.policy).toBe(fragResult.resolved.policy);
      expect(idxResult.resolved.owner).toBe(fragResult.resolved.owner);
      expect(idxResult.resolved.surface).toBe(fragResult.resolved.surface);
    }
  });

  it('verifies template contents credential inputs deliberately declare ignore draft policy', () => {
    const { doc } = assembleHtmlFragmentDom();
    const templates = Array.from(doc.querySelectorAll('template'));
    expect(templates.length).toBeGreaterThanOrEqual(3);

    let templateControlsCount = 0;
    for (const tmpl of templates) {
      const controls = Array.from(tmpl.content.querySelectorAll('input, textarea, select, [contenteditable="true"]'));
      for (const ctrl of controls) {
        templateControlsCount++;
        expect(ctrl.getAttribute('data-draft-policy')).toBe('ignore');
      }
    }
    expect(templateControlsCount).toBeGreaterThanOrEqual(3);
  });

  it('rejects unclassified controls, bogus policies, bogus owners, and bogus surfaces', () => {
    const unclassified = document.createElement('input');
    unclassified.id = 'unclassified-input';
    expect(validateControlClassification(unclassified).valid).toBe(false);
    expect(validateControlClassification(unclassified).issues[0]).toContain('Unclassified draft policy');

    const bogusPolicy = document.createElement('input');
    bogusPolicy.id = 'bogus-policy-input';
    bogusPolicy.setAttribute('data-draft-policy', 'invalid-policy');
    expect(validateControlClassification(bogusPolicy).valid).toBe(false);
    expect(validateControlClassification(bogusPolicy).issues.some(i => i.includes('Bogus raw data-draft-policy'))).toBe(true);

    const bogusOwner = document.createElement('input');
    bogusOwner.id = 'bogus-owner-input';
    bogusOwner.setAttribute('data-draft-policy', 'fields');
    bogusOwner.setAttribute('data-draft-owner', 'invalid-owner');
    bogusOwner.setAttribute('data-draft-surface', 'settings');
    expect(validateControlClassification(bogusOwner).valid).toBe(false);
    expect(validateControlClassification(bogusOwner).issues.some(i => i.includes('Bogus raw data-draft-owner'))).toBe(true);

    const bogusSurface = document.createElement('input');
    bogusSurface.id = 'bogus-surface-input';
    bogusSurface.setAttribute('data-draft-policy', 'fields');
    bogusSurface.setAttribute('data-draft-owner', 'settings');
    bogusSurface.setAttribute('data-draft-surface', 'invalid-surface');
    expect(validateControlClassification(bogusSurface).valid).toBe(false);
    expect(validateControlClassification(bogusSurface).issues.some(i => i.includes('Bogus raw data-draft-surface'))).toBe(true);
  });

  it('fails when an unclassified new modal or unannotated control is added to the DOM', () => {
    const rogueModal = document.createElement('div');
    rogueModal.id = 'rogue-unclassified-modal';
    rogueModal.innerHTML = '<input id="rogue-control" type="text">';
    document.body.appendChild(rogueModal);

    const rogueControl = document.getElementById('rogue-control');
    const result = validateControlClassification(rogueControl);
    expect(result.valid).toBe(false);
    expect(result.resolved.policy).toBe('unclassified');
    rogueModal.remove();
  });

  describe('Real dynamic feature renderers inherit policy from annotated roots', () => {
    it('classifies dynamically opened #resident-notes-modal and verifies root policy tampering fails', async () => {
      const fixture = setupNotes();
      const feature = fixture.open();

      const modal = document.getElementById('resident-notes-modal');
      expect(modal).not.toBeNull();
      expect(modal.dataset.draftPolicy).toBe('semantic');
      expect(modal.dataset.draftOwner).toBe('residents');
      expect(modal.dataset.draftSurface).toBe('residents');

      const inputs = Array.from(modal.querySelectorAll('input:not([type="hidden"]), textarea, select, [contenteditable="true"]'));
      expect(inputs.map(input => input.id).sort()).toEqual([
        'notes-date', 'notes-filter-date', 'notes-search', 'notes-text'
      ]);
      const filterIds = new Set(['notes-filter-date', 'notes-search']);

      for (const input of inputs) {
        const filter = filterIds.has(input.id);
        const result = validateControlClassification(input);
        expect(input.getAttribute('data-dirty-ignore')).toBe(filter ? 'true' : null);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe(filter ? 'ignore' : 'semantic');
        expect(result.resolved.owner).toBe('residents');
        expect(result.resolved.surface).toBe('residents');
      }

      // Only the editor relies on the root policy; the filters opt out directly.
      modal.removeAttribute('data-draft-policy');
      for (const input of inputs) {
        const filter = filterIds.has(input.id);
        const result = validateControlClassification(input);
        expect(result.resolved.policy).toBe(filter ? 'ignore' : 'unclassified');
        expect(result.valid).toBe(filter);
      }
      feature?.dispose?.();
    });

    it('classifies dynamically opened #resident-weight-modal and verifies root policy tampering fails', async () => {
      const fixture = setupLengths();
      const feature = await fixture.open();

      const modal = document.getElementById('resident-weight-modal');
      expect(modal).not.toBeNull();
      expect(modal.dataset.draftPolicy).toBe('semantic');
      expect(modal.dataset.draftOwner).toBe('weights');
      expect(modal.dataset.draftSurface).toBe('weights');

      const inputs = Array.from(modal.querySelectorAll('input:not([type="hidden"]), textarea, select, [contenteditable="true"]'));
      expect(inputs.length).toBeGreaterThan(0);

      for (const input of inputs) {
        const result = validateControlClassification(input);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('semantic');
        expect(result.resolved.owner).toBe('weights');
        expect(result.resolved.surface).toBe('weights');
      }

      // Guarantee changing root markup leaves dynamic controls unclassified
      modal.removeAttribute('data-draft-policy');
      for (const input of inputs) {
        expect(resolveDraftPolicy(input).policy).toBe('unclassified');
      }
      feature?.dispose?.();
    });

    it('classifies dynamically rendered mean cohort checkboxes in overview-reading-form', async () => {
      Object.assign(appState, createInitialAppState(), { activeTerrarium: 'custom-a' });
      document.body.innerHTML = fs.readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');

      const latest = {
        probe_series: [
          { recorded_label: 'recorded-top', name: 'Upper canopy' },
          { recorded_label: 'recorded-bottom', name: 'Lower shelter' }
        ]
      };
      const response = data => ({ ok: true, json: async () => data });
      const ctx = {
        state: appState,
        deps: {
          document,
          captureRequestContext: () => ({ terrarium: appState.activeTerrarium, epoch: appState.evidenceEpoch }),
          requestContextIsCurrent: () => true,
          apiPathForTerrarium: (p, id) => `${p}?terrarium=${id}`,
          hasPendingSettingsWrite: settings.hasPendingSettingsWrite,
          fetch: vi.fn(async () => response(latest))
        },
        actions: {}
      };
      settings.init(ctx);
      const feature = createOverviewReadingSettings(ctx);
      await feature.load();

      const modeSelect = document.querySelector('[data-reading-mode]');
      modeSelect.value = 'mean';
      modeSelect.dispatchEvent(new Event('change'));

      const cohortCheckboxes = Array.from(document.querySelectorAll('div[data-reading-cohort] input[type="checkbox"]'));
      expect(cohortCheckboxes.length).toBe(2);

      for (const cb of cohortCheckboxes) {
        const result = validateControlClassification(cb);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('semantic');
        expect(result.resolved.owner).toBe('settings');
        expect(result.resolved.surface).toBe('overview');
      }

      // Guarantee changing form root markup leaves cohort checkboxes unclassified
      const form = document.getElementById('overview-reading-form');
      form.removeAttribute('data-draft-policy');
      for (const cb of cohortCheckboxes) {
        expect(resolveDraftPolicy(cb).policy).toBe('unclassified');
      }
      settings.registerDirtySnapshotProvider('overviewReading', null);
    });

    it('classifies dynamic dialog states in shipped resident lifecycle modal and guarantees root tampering fails', async () => {
      // Use shipped root source fragment public/html/15-overlays-lightbox-photo-picker.html directly
      document.body.innerHTML = fs.readFileSync('public/html/15-overlays-lightbox-photo-picker.html', 'utf8');

      const modal = document.getElementById('resident-lifecycle-modal');
      expect(modal).not.toBeNull();
      expect(modal.getAttribute('data-draft-policy')).toBe('fields');
      expect(modal.getAttribute('data-draft-owner')).toBe('residents');
      expect(modal.getAttribute('data-draft-surface')).toBe('lifecycle');

      initResidents({
        deps: {
          escapeHtml: str => String(str || ''),
          escapeAttr: str => String(str || ''),
          showToast: () => {},
          confirmDiscardSettingsChanges: () => Promise.resolve(true),
          lockBodyScroll: () => {},
          unlockBodyScroll: () => {}
        },
        actions: {}
      });

      appState.currentBaseline = {
        context_epoch: 'a'.repeat(64),
        primary_resident_id: 'res-1',
        residents: [{ id: 'res-1', name: 'Gaia', species: 'Abronia', active: true }]
      };

      await openCreateResidentDialog();
      const createControls = Array.from(document.querySelectorAll('#resident-lifecycle-modal-body input, #resident-lifecycle-modal-body select'));
      expect(createControls.length).toBeGreaterThan(0);
      for (const ctrl of createControls) {
        const result = validateControlClassification(ctrl);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('fields');
        expect(result.resolved.owner).toBe('residents');
        expect(result.resolved.surface).toBe('lifecycle');
      }

      await openArchiveDialog('res-1');
      const archiveControls = Array.from(document.querySelectorAll('#resident-lifecycle-modal-body select, #resident-lifecycle-modal-body input'));
      expect(archiveControls.length).toBeGreaterThan(0);
      for (const ctrl of archiveControls) {
        const result = validateControlClassification(ctrl);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('fields');
        expect(result.resolved.owner).toBe('residents');
        expect(result.resolved.surface).toBe('lifecycle');
      }

      appState.currentBaseline.residents.push({ id: 'res-2', name: 'Archived 1', species: 'Abronia', active: false });
      await openReactivateDialog('res-2');
      const reactivateControls = Array.from(document.querySelectorAll('#resident-lifecycle-modal-body input, #resident-lifecycle-modal-body select'));
      for (const ctrl of reactivateControls) {
        const result = validateControlClassification(ctrl);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('fields');
        expect(result.resolved.owner).toBe('residents');
        expect(result.resolved.surface).toBe('lifecycle');
      }

      await openSuccessionDialog();
      const successionControls = Array.from(document.querySelectorAll('#resident-lifecycle-modal-body input, #resident-lifecycle-modal-body select'));
      for (const ctrl of successionControls) {
        const result = validateControlClassification(ctrl);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('fields');
        expect(result.resolved.owner).toBe('residents');
        expect(result.resolved.surface).toBe('lifecycle');
      }

      // Guarantee root markup tampering fails
      modal.removeAttribute('data-draft-policy');
      for (const ctrl of successionControls) {
        expect(resolveDraftPolicy(ctrl).policy).toBe('unclassified');
      }
    });

    it('classifies dynamic manual pending operation input in account owner roster', () => {
      const list = document.createElement('div');
      list.innerHTML = `
        <div data-account-id="acc-target-1">
          <div class="setup-check-actions"></div>
        </div>
      `;
      document.body.appendChild(list);

      enhanceRoster(list, [{ id: 'acc-target-1', username: 'revoked-keeper', role: 'keeper', revocation_pending: true }], {
        openOwnerActionModal: vi.fn(),
        call: vi.fn()
      });

      const input = list.querySelector('.account-management-pending-op-input');
      expect(input).not.toBeNull();
      const classification = validateControlClassification(input);
      expect(classification.valid).toBe(true);
      expect(classification.resolved.policy).toBe('ignore');

      input.removeAttribute('data-draft-policy');
      expect(resolveDraftPolicy(input).policy).toBe('unclassified');
    });

    it('classifies dynamic selective backup export choices rendered into #backup-selective', async () => {
      document.body.innerHTML = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');

      const mockOptions = {
        format_version: 2,
        terrariums: [{ id: 'fern', name: 'Fern enclosure', role: 'animal' }],
        categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'].map(id => ({
          id,
          label: id,
          mandatory: id === 'core',
          available: id !== 'sensor_authority',
          selected_by_default: id !== 'sensor_authority'
        })),
        limits: { max_entries: 5000, max_entry_bytes: 52428800, max_total_bytes: 536870912 }
      };

      const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } }, terrariumsRegistry: [] } };
      const ports = {
        document,
        window,
        fetch: vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => mockOptions
        }),
        currentRole: vi.fn(() => 'owner'),
        isExperimentalEnabled: vi.fn(() => true),
        showToast: vi.fn(),
        isRestoreActive: vi.fn(() => false),
        syncRestore: vi.fn(),
        navigateProtectedProfile: vi.fn(),
        getManagedSelection: vi.fn(() => null),
        getManagedSelectionSummary: vi.fn(() => null)
      };

      const controller = createSelectiveExportController(ctx, ports);
      controller.bind();
      await controller.load();

      const exportCheckboxes = Array.from(document.querySelectorAll('#backup-selection-fields input[type="checkbox"]'));
      expect(exportCheckboxes.length).toBeGreaterThan(0);
      for (const cb of exportCheckboxes) {
        const result = validateControlClassification(cb);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('ignore');
      }

      // Without the root override, backup export choices would erroneously inherit 'fields' from #data-protection-section
      const root = document.getElementById('backup-selective');
      root.removeAttribute('data-draft-policy');
      for (const cb of exportCheckboxes) {
        expect(resolveDraftPolicy(cb).policy).toBe('fields');
      }
      const destinationAcknowledgement = document.getElementById('backup-destination-risk-ack');
      expect(destinationAcknowledgement).not.toBeNull();
      expect(validateControlClassification(destinationAcknowledgement).valid).toBe(true);
      expect(resolveDraftPolicy(destinationAcknowledgement).policy).toBe('ignore');
    });

    it('classifies controls managed by actual staged restore controller', () => {
      document.body.innerHTML = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');

      const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } }, evidenceEpoch: 0 } };
      const ports = {
        document,
        window,
        fetch: vi.fn(),
        currentRole: vi.fn(() => 'owner'),
        isExperimentalEnabled: vi.fn(() => true),
        isRecoveryAllowed: vi.fn(() => false),
        showToast: vi.fn(),
        showConfirmDialog: vi.fn().mockResolvedValue(true),
        anySettingsFormDirty: vi.fn(() => false),
        confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
        onApplied: vi.fn().mockResolvedValue(true),
        adoptProtectedJob: vi.fn(),
        isProtectedActive: vi.fn(() => false),
        syncExport: vi.fn(),
        getManagedRestoreSelections: vi.fn(() => []),
        confirmRestoreMaterial: vi.fn().mockResolvedValue(null),
        cancelRestoreMaterial: vi.fn(),
        refreshKeyStatus: vi.fn()
      };

      const controller = createStagedRestoreController(ctx, ports);
      controller.bind();
      controller.sync();

      const stagedControls = Array.from(document.querySelectorAll('#restore-archive-file, #restore-mode'));
      expect(stagedControls.length).toBe(2);
      for (const ctrl of stagedControls) {
        const result = validateControlClassification(ctrl);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('fields');
        expect(result.resolved.owner).toBe('backup-restore');
        expect(result.resolved.surface).toBe('backup-restore');
      }
    });

    it('classifies dynamic onboarding panes and inputs from annotated overlay', () => {
      document.body.innerHTML = fs.readFileSync('public/html/16-onboarding-wizard-scripts-close.html', 'utf8');
      const overlay = document.getElementById('onboarding-overlay');
      expect(overlay).not.toBeNull();
      expect(overlay.getAttribute('data-draft-policy')).toBe('fields');
      expect(overlay.getAttribute('data-draft-owner')).toBe('settings');
      expect(overlay.getAttribute('data-draft-surface')).toBe('onboarding');

      const onboardingInputs = Array.from(overlay.querySelectorAll('input:not([type="hidden"]), select, textarea'));
      expect(onboardingInputs.length).toBeGreaterThanOrEqual(10);
      for (const input of onboardingInputs) {
        const result = validateControlClassification(input);
        expect(result.valid).toBe(true);
        expect(result.resolved.policy).toBe('fields');
        expect(result.resolved.owner).toBe('settings');
        expect(result.resolved.surface).toBe('onboarding');
      }
    });
  });
});
