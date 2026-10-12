import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init, saveTerrariumBranding } from '../../public/app/features/settings/system.js';

// Project Redline (issue #286): Dashboard Configuration marks each invalid field inline, focuses
// the first, and blocks the network save — the same shared contract used elsewhere.
describe('Dashboard Configuration validation', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <form id="terrarium-branding-form" novalidate>
        <input id="terrarium-display-name" value="">
        <input id="terrarium-icon" value="">
        <select id="terrarium-theme"><option value="tropical" selected>Tropical</option><option value="bogus">Bogus</option></select>
        <input id="terrarium-camera-prefix" value="">
        <button type="submit">Save Dashboard Configuration</button>
      </form>`;
    init({ deps: { showToast: vi.fn() }, actions: {} });
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('marks the required name field, focuses it, and blocks the request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const form = document.getElementById('terrarium-branding-form');
    const nameInput = document.getElementById('terrarium-display-name');
    const focus = vi.spyOn(nameInput, 'focus');

    await saveTerrariumBranding({ preventDefault() {}, target: form });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
    expect(nameInput.classList.contains('field-invalid')).toBe(true);
    expect(document.getElementById('terrarium-display-name-error').textContent).toBe('Terrarium name is required.');
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('flags an unknown theme with an inline message', async () => {
    vi.stubGlobal('fetch', vi.fn());
    document.getElementById('terrarium-display-name').value = 'Cloud Forest';
    document.getElementById('terrarium-theme').value = 'bogus';
    const form = document.getElementById('terrarium-branding-form');

    await saveTerrariumBranding({ preventDefault() {}, target: form });

    const theme = document.getElementById('terrarium-theme');
    expect(theme.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById('terrarium-theme-error').textContent).toBe('Choose a valid color theme.');
  });
});
