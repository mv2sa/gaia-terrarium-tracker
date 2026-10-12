import { beforeEach, describe, expect, it } from 'vitest';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import {
  applyTerrariumSettings,
  setControlCapability
} from '../../public/app/features/terrarium-manager/index.js';

const STATUS_ID = 'timelapse-render-status';

function resetAppState() {
  Object.assign(appState, createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') }));
}

function timelapseControlsMarkup() {
  return `
    <div id="timelapse-settings-section" class="settings-section">
      <div id="timelapse-controls-container">
        <select id="timelapse-mode" aria-describedby="timelapse-auto-quality-note">
          <option value="daily-best" selected>Daily best</option>
        </select>
        <input id="timelapse-start-date" type="date">
        <button id="btn-generate-timelapse" type="button">Generate</button>
        <a id="link-ffmpeg-list" href="/api/timelapse-candidates/ffmpeg-list">FFmpeg list</a>
        <span id="${STATUS_ID}" class="timelapse-render-status" role="status" hidden></span>
      </div>
    </div>
  `;
}

function activateTerrarium({ id, name, hasCamera }) {
  appState.activeTerrarium = id;
  appState.terrariumsRegistry = [{ id, name, theme: 'tropical', has_camera: hasCamera }];
}

describe('setControlCapability accessibility contract', () => {
  beforeEach(() => {
    resetAppState();
    document.body.innerHTML = '';
  });

  it('never writes a native title and points disabled controls at the reason', () => {
    document.body.innerHTML = '<p id="cap-reason">Camera not configured.</p><button id="btn" type="button">Generate</button>';
    const button = document.getElementById('btn');

    setControlCapability(button, false, 'Camera not configured.', true, 'cap-reason');

    expect(button.hasAttribute('title')).toBe(false);
    expect(button.classList.contains('capability-disabled')).toBe(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-describedby')).toBe('cap-reason');
  });

  it('preserves pre-existing aria-describedby tokens exactly and restores them on enable', () => {
    document.body.innerHTML = '<button id="btn" aria-describedby="first second">Go</button>';
    const button = document.getElementById('btn');

    setControlCapability(button, false, 'Unavailable', true, 'cap-reason');
    expect(button.getAttribute('aria-describedby')).toBe('first second cap-reason');

    setControlCapability(button, true, '');
    expect(button.getAttribute('aria-describedby')).toBe('first second');
    expect(button.classList.contains('capability-disabled')).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('false');
  });

  it('removes aria-describedby entirely when the control had none before', () => {
    document.body.innerHTML = '<button id="btn">Go</button>';
    const button = document.getElementById('btn');

    setControlCapability(button, false, 'Unavailable', true, 'cap-reason');
    expect(button.getAttribute('aria-describedby')).toBe('cap-reason');

    setControlCapability(button, true, '');
    expect(button.hasAttribute('aria-describedby')).toBe(false);
  });

  it('does not duplicate a reason id that is already present', () => {
    document.body.innerHTML = '<button id="btn" aria-describedby="cap-reason">Go</button>';
    const button = document.getElementById('btn');

    setControlCapability(button, false, 'Unavailable', true, 'cap-reason');
    expect(button.getAttribute('aria-describedby')).toBe('cap-reason');

    setControlCapability(button, true, '');
    expect(button.getAttribute('aria-describedby')).toBe('cap-reason');
  });

  it('rebuilds from the original tokens when the capability reason changes', () => {
    document.body.innerHTML = '<button id="btn" aria-describedby="first">Go</button>';
    const button = document.getElementById('btn');

    setControlCapability(button, false, 'Unavailable', true, 'reason-a');
    expect(button.getAttribute('aria-describedby')).toBe('first reason-a');

    setControlCapability(button, false, 'Unavailable', true, 'reason-b');
    expect(button.getAttribute('aria-describedby')).toBe('first reason-b');

    setControlCapability(button, true, '');
    expect(button.getAttribute('aria-describedby')).toBe('first');
  });

  it('leaves aria-describedby and title untouched when no reason id is supplied', () => {
    document.body.innerHTML = '<button id="btn" title="legacy copy" aria-describedby="first">Go</button>';
    const button = document.getElementById('btn');

    setControlCapability(button, false, 'Unavailable');

    expect(button.getAttribute('aria-describedby')).toBe('first');
    expect(button.getAttribute('title')).toBe('legacy copy');
    expect(button.classList.contains('capability-disabled')).toBe(true);
  });

  it('skips capability wiring when native disabling is turned off', () => {
    document.body.innerHTML = '<div id="dropzone" aria-describedby="first"></div>';
    const dropzone = document.getElementById('dropzone');

    setControlCapability(dropzone, false, 'Unavailable', false, 'cap-reason');

    expect(dropzone.classList.contains('capability-disabled')).toBe(false);
    expect(dropzone.hasAttribute('aria-disabled')).toBe(false);
    expect(dropzone.getAttribute('aria-describedby')).toBe('first');
  });
});

describe('applyTerrariumSettings timelapse capability help', () => {
  beforeEach(() => {
    resetAppState();
    document.body.innerHTML = timelapseControlsMarkup();
  });

  it('links disabled timelapse controls to the visible camera message', () => {
    activateTerrarium({ id: 'gaia-camless', name: 'Gaia', hasCamera: false });

    applyTerrariumSettings();

    const container = document.getElementById('timelapse-controls-container');
    const status = document.getElementById(STATUS_ID);
    expect(container.classList.contains('capability-disabled')).toBe(true);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Camera not configured for Gaia yet.');

    const select = document.getElementById('timelapse-mode');
    expect(select.getAttribute('aria-describedby')).toBe(`timelapse-auto-quality-note ${STATUS_ID}`);
    expect(select.hasAttribute('title')).toBe(false);

    const button = document.getElementById('btn-generate-timelapse');
    expect(button.getAttribute('aria-describedby')).toBe(STATUS_ID);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('title')).toBe(false);

    const link = document.getElementById('link-ffmpeg-list');
    expect(link.getAttribute('aria-describedby')).toBe(STATUS_ID);
    expect(link.hasAttribute('href')).toBe(false);
    expect(link.hasAttribute('title')).toBe(false);
  });

  it('restores the original described-by tokens and re-enables controls when a camera exists', () => {
    activateTerrarium({ id: 'gaia-camless', name: 'Gaia', hasCamera: false });
    applyTerrariumSettings();

    activateTerrarium({ id: 'gaia-cam', name: 'Gaia', hasCamera: true });
    applyTerrariumSettings();

    const container = document.getElementById('timelapse-controls-container');
    const status = document.getElementById(STATUS_ID);
    expect(container.classList.contains('capability-disabled')).toBe(false);
    expect(status.hidden).toBe(true);
    expect(status.textContent).toBe('');

    const select = document.getElementById('timelapse-mode');
    expect(select.getAttribute('aria-describedby')).toBe('timelapse-auto-quality-note');
    expect(select.disabled).toBe(false);

    const button = document.getElementById('btn-generate-timelapse');
    expect(button.hasAttribute('aria-describedby')).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(button.disabled).toBe(false);

    const link = document.getElementById('link-ffmpeg-list');
    expect(link.hasAttribute('aria-describedby')).toBe(false);
    expect(link.getAttribute('href')).toContain('/api/timelapse-candidates/ffmpeg-list');
  });
});
