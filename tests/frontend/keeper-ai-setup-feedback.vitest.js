import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { revealSetupOutcome, setupStatus, setupError, clearSetupFeedback } from '../../public/app/features/keeper-ai/setup-feedback.js';
import { installScopedFetch } from '../../public/app/core/browser-compatibility.js';

describe('Keeper AI Setup Feedback and Outcome Reveal', () => {
  let ctx;

  beforeEach(() => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    document.getElementById('keeper-settings-controls').hidden = false;
    ctx = { state: {}, deps: { document } };
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['reveal', 'already-visible', 'scrolled-away', 'focus-moved', 'collapsed', 'modal', 'toast'])('reveals only the current concise outcome when appropriate: %s', async scenario => {
    setupStatus(ctx, 'Daily provider request limit saved.', false, 'limit');
    const button = document.getElementById('keeper-save-limit');
    const outcome = document.getElementById('keeper-limit-status').querySelector('[data-keeper-outcome]');
    button.focus();
    outcome.style.fontSize = '32px';
    vi.stubGlobal('innerHeight', 900);
    vi.stubGlobal('scrollY', scenario === 'scrolled-away' ? 100 : 0);
    vi.stubGlobal('scrollX', 0);
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({ top: 600, bottom: 680, left: 40, right: 280, height: 80 });
    vi.spyOn(outcome, 'getBoundingClientRect').mockReturnValue({ top: 700, bottom: scenario === 'already-visible' ? 800 : 1000, left: 40, right: 280, height: 300 });
    const header = document.createElement('header');
    header.className = 'app-header';
    header.style.position = 'sticky';
    document.body.prepend(header);
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 250, left: 0, right: 320, height: 250 });
    if (scenario === 'focus-moved') {
      const outside = document.createElement('button');
      document.body.append(outside);
      outside.focus();
    }
    if (scenario === 'collapsed') {
      document.getElementById('keeper-ai-settings-section').classList.add('collapsed');
    }
    if (scenario === 'modal') {
      const modal = document.createElement('div');
      modal.className = 'system-dialog-modal';
      document.body.append(modal);
    }
    if (scenario === 'toast') {
      const toasts = document.createElement('div');
      toasts.className = 'toast-container';
      toasts.append(document.createElement('div'));
      document.body.append(toasts);
      vi.spyOn(toasts, 'getBoundingClientRect').mockReturnValue({ top: 800, bottom: 880, left: 0, right: 320, height: 80 });
    }
    revealSetupOutcome(ctx, 'limit', button, { x: 0, y: 0 });
    if (['reveal', 'toast'].includes(scenario)) {
      expect(scroll).toHaveBeenCalledWith({ top: scenario === 'toast' ? 216 : 116, left: 0, behavior: 'instant' });
    } else {
      expect(scroll).not.toHaveBeenCalled();
    }
  });

  it('formats setupError without unconditional AI off claims', () => {
    const validationErr = setupError({ code: 'TEST_FAILED' }, 'test', 'Test failed');
    expect(validationErr.message).toBe('Response validation failed.');
    expect(validationErr.detail).toContain('synthetic response failed validation');
    expect(validationErr.detail).toContain('does not mean the saved key is invalid');
    expect(validationErr.detail).not.toMatch(/AI is off|remains off/i);

    const genericErr = setupError(new Error('Network drop'), 'test', 'Test failed');
    expect(genericErr.message).toBe('Test could not complete.');
    expect(genericErr.message).not.toMatch(/AI is off|remains off/i);
  });

  it('clears all setup feedback areas via clearSetupFeedback', () => {
    setupStatus(ctx, 'Key status', false, 'key');
    setupStatus(ctx, 'Model error', true, 'model');
    expect(document.getElementById('keeper-key-status').hidden).toBe(false);
    expect(document.getElementById('keeper-model-error').hidden).toBe(false);

    clearSetupFeedback(ctx);
    expect(document.getElementById('keeper-key-status').hidden).toBe(true);
    expect(document.getElementById('keeper-model-error').hidden).toBe(true);
  });

  it('keeps installation setup endpoints unscoped while preserving an explicit review scope through the global wrapper', async () => {
    const fetch = vi.fn(async () => ({ ok: true }));
    const windowObj = { fetch };
    installScopedFetch({ state: { activeTerrarium: 'other' }, deps: { apiPathForTerrarium: (url, id) => url.includes('terrarium=') ? url : `${url}?terrarium=${id}` } }, windowObj);
    for (const path of ['status', 'settings', 'key', 'models', 'test']) {
      await windowObj.fetch(`/api/keeper-ai/${path}`);
      expect(fetch).toHaveBeenLastCalledWith(`/api/keeper-ai/${path}`, undefined);
    }
    await windowObj.fetch('/api/keeper-ai/reviews/prepare?terrarium=orchard', { method: 'POST' });
    expect(fetch).toHaveBeenLastCalledWith('/api/keeper-ai/reviews/prepare?terrarium=orchard', { method: 'POST' });
  });
});
