import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';

// Issue #241: a keeper can permanently dismiss an incomplete, purely-optional checklist item
// (never a consent/manual-ack item and never a needs_review item) via a neutral secondary
// compact "Dismiss" control that POSTs /api/onboarding-checklist/dismiss and re-renders the
// checklist the server returns, using the same request/toast pattern as the existing "Accept"/
// "Acknowledge" action.

let onboardingModule;

async function boot(search = '') {
  const app = await loadApp(search);
  onboardingModule = await import('../../public/app/features/onboarding/index.js');
  const { appState } = await import('../../public/app/app-state.js');
  const { captureRequestContext } = await import('../../public/app/features/core/request-context.js');
  appState.activeTerrarium = 'gaia';
  appState.terrariumsRegistry = [];
  appState.registryReadinessKnown = true;
  appState.registryNeedsSetup = true;
  appState.registryReadinessScope = 'real';
  appState.registryReadinessGeneration += 1;
  const render = onboardingModule.renderOnboardingChecklist;
  onboardingModule = { ...onboardingModule, renderOnboardingChecklist: data => {
    appState.checklistGeneration = (appState.checklistGeneration || 0) + 1;
    render(data, {
      request: captureRequestContext(['terrarium']), generation: appState.checklistGeneration,
      registryGeneration: appState.registryReadinessGeneration, registryScope: appState.registryReadinessScope
    });
  } };
  onboardingModule.renderOnboardingChecklist({ items: [{ id: 'recovery-path', label: 'Review recovery path', status: 'optional', complete: false }] });
  return app;
}

describe('onboarding checklist dismiss control', () => {
  let originalToast;

  beforeEach(() => {
    originalToast = global.showToast;
  });

  afterEach(() => {
    global.showToast = originalToast;
    delete global.showToast;
  });

  describe('visibility', () => {
    it('renders Dismiss only for an incomplete, optional item', async () => {
      await boot('');
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 1, complete: 0, status: 'in_progress' },
        items: [{
          id: 'recovery-path',
          label: 'Review recovery path',
          action: 'Setup-token recovery remains available.',
          source: 'setup_validation',
          status: 'optional',
          complete: false
        }]
      });
      const btn = document.querySelector('[data-action="dismiss-onboarding-checklist"][data-item-id="recovery-path"]');
      expect(btn).not.toBeNull();
      expect(btn.textContent).toBe('Dismiss');
      expect(btn.className).toBe('btn secondary small');
    });

    it('omits Dismiss for a manual-ack consent item even if somehow marked optional', async () => {
      await boot('');
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 1, complete: 0, status: 'in_progress' },
        items: [{
          id: 'safety-language-reviewed',
          label: 'Review the safety language',
          action: 'Review it.',
          source: 'manual_ack',
          status: 'optional',
          complete: false
        }]
      });
      expect(document.querySelector('[data-action="dismiss-onboarding-checklist"]')).toBeNull();
    });

    it('omits Dismiss for a needs_ack manual-ack item', async () => {
      await boot('');
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 1, complete: 0, status: 'in_progress' },
        items: [{
          id: 'safety-language-reviewed',
          label: 'Accept AI safety language',
          action: 'Accept before using AI features.',
          source: 'manual_ack',
          status: 'needs_ack',
          complete: false
        }]
      });
      expect(document.querySelector('[data-action="dismiss-onboarding-checklist"]')).toBeNull();
    });

    it('omits Dismiss for a needs_review item', async () => {
      await boot('');
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 1, complete: 0, status: 'in_progress' },
        items: [{
          id: 'storage-ready',
          label: 'Confirm storage is writable',
          action: 'Review Notes storage in Setup Validation.',
          source: 'setup_validation',
          status: 'needs_review',
          complete: false
        }]
      });
      expect(document.querySelector('[data-action="dismiss-onboarding-checklist"]')).toBeNull();
    });

    it('omits Dismiss for a complete optional item (already filtered from the visible list)', async () => {
      await boot('');
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 1, complete: 1, status: 'complete' },
        items: [{
          id: 'recovery-path',
          label: 'Review recovery path',
          action: 'Setup-token recovery remains available.',
          source: 'setup_validation',
          status: 'optional',
          complete: true
        }]
      });
      expect(document.querySelector('[data-action="dismiss-onboarding-checklist"]')).toBeNull();
    });

    it('shows Dismiss alongside Acknowledge/Accept badges for a mixed checklist without duplicating controls', async () => {
      await boot('');
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 2, complete: 0, status: 'needs_review' },
        items: [
          {
            id: 'recovery-path',
            label: 'Review recovery path',
            action: 'Setup-token recovery remains available.',
            source: 'setup_validation',
            status: 'optional',
            complete: false
          },
          {
            id: 'safety-language-reviewed',
            label: 'Accept AI safety language',
            action: 'Accept before using AI features.',
            source: 'manual_ack',
            status: 'needs_ack',
            complete: false
          }
        ]
      });
      expect(document.querySelectorAll('[data-action="dismiss-onboarding-checklist"]')).toHaveLength(1);
      expect(document.querySelectorAll('[data-action="ack-onboarding-checklist"]')).toHaveLength(1);
    });
  });

  describe('request behavior', () => {
    it('POSTs the item id and re-renders the returned checklist on success', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({
          summary: { total: 0, complete: 0, status: 'complete' },
          items: []
        })
      });
      global.showToast = vi.fn();

      await onboardingModule.dismissOnboardingChecklistItem('recovery-path');

      expect(fetchMock).toHaveBeenCalledWith('/api/onboarding-checklist/dismiss?terrarium=gaia', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'recovery-path' })
      });
      expect(global.showToast).toHaveBeenCalledWith('Checklist item dismissed.', 'success');
      // Card hides once the server reports every item complete/gone.
      expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
    });

    it('shows an error toast and does not throw when the server rejects the dismiss request', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      fetchMock.mockResolvedValueOnce({
        ok: false,
        json: () => Promise.resolve({ error: 'Checklist item cannot be dismissed.' })
      });
      global.showToast = vi.fn();

      await onboardingModule.dismissOnboardingChecklistItem('recovery-path');

      expect(global.showToast).toHaveBeenCalledWith('Checklist item cannot be dismissed.', 'error');
    });

    it('shows an error toast when the request itself fails (network error)', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      fetchMock.mockRejectedValueOnce(new Error('network down'));
      global.showToast = vi.fn();

      await onboardingModule.dismissOnboardingChecklistItem('recovery-path');

      expect(global.showToast).toHaveBeenCalledWith('network down', 'error');
    });

    it('does nothing for a blank itemId', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      fetchMock.mockClear();

      await onboardingModule.dismissOnboardingChecklistItem('');

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('invokes dismissal through the delegated click handler on the rendered button', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      onboardingModule.setupOnboardingChecklistControls();
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 1, complete: 0, status: 'in_progress' },
        items: [{
          id: 'recovery-path',
          label: 'Review recovery path',
          action: 'Setup-token recovery remains available.',
          source: 'setup_validation',
          status: 'optional',
          complete: false
        }]
      });
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ summary: { total: 0, complete: 0, status: 'complete' }, items: [] })
      });
      global.showToast = vi.fn();

      document.querySelector('[data-action="dismiss-onboarding-checklist"]').click();
      await Promise.resolve();
      await Promise.resolve();

      expect(fetchMock).toHaveBeenCalledWith('/api/onboarding-checklist/dismiss?terrarium=gaia', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'recovery-path' })
      });
    });

    it('does not invoke dismissal when clicking the Acknowledge/Accept button (delegation stays scoped to its own action)', async () => {
      await boot('?terrarium=gaia');
      const fetchMock = lastLoadedFetchMock;
      onboardingModule.setupOnboardingChecklistControls();
      onboardingModule.renderOnboardingChecklist({
        summary: { total: 1, complete: 0, status: 'in_progress' },
        items: [{
          id: 'safety-language-reviewed',
          label: 'Accept AI safety language',
          action: 'Accept before using AI features.',
          source: 'manual_ack',
          status: 'needs_ack',
          complete: false
        }]
      });
      global.showToast = vi.fn();
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ summary: { total: 0, complete: 0, status: 'complete' }, items: [] })
      });

      document.querySelector('[data-action="ack-onboarding-checklist"]').click();
      await Promise.resolve();
      await Promise.resolve();

      expect(fetchMock).toHaveBeenCalledWith('/api/onboarding-checklist/ack?terrarium=gaia', expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith('/api/onboarding-checklist/dismiss?terrarium=gaia', expect.anything());
    });
  });
});
