/**
 *
 * Regression coverage for todo `basking-visibility`: confirms the Basking
 * Temp Min/Max fields stay present, correctly placed, and are not hidden
 * (beyond the same collapsible behavior applied to their sibling fields)
 * by markup changes, CSS, or setupSettingsCollapsibles().
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const INDEX_HTML_PATH = path.join(REPO_ROOT, 'public', 'index.html');
const INDEX_CSS_PATH = path.join(REPO_ROOT, 'public', 'index.css');
function readIndexHtml() {
  return fs.readFileSync(INDEX_HTML_PATH, 'utf8');
}

function extractEnvironmentTargetsSection(html) {
  const match = html.match(
    /<!-- Section: Environment Targets -->([\s\S]*?)<!-- Section: Lighting Schedules -->/
  );
  if (!match) {
    throw new Error('Could not locate the Environment Targets settings section in index.html');
  }
  return match[1];
}

// Minimal shell required by public/app.js's module-load-time DOM lookups
// (mirrors tests/public-app.test.js's loadApp()), so requiring the module
// doesn't throw before we can inject the Environment Targets markup and
// exercise the real setupSettingsCollapsibles().
async function loadApp() {
  vi.resetModules();
  document.body.innerHTML = `
    <input id="date-select">
    <form id="config-form"></form>
    <input id="file-input">
    <div id="timeline-upload-dropzone"></div>
    <button id="btn-analyze-latest"></button>
    <button id="btn-catch-up"></button>
    <div id="lightbox"></div>
    <img id="lightbox-img">
    <div id="lightbox-caption"></div>
    <button id="close-lightbox"></button>
    <div id="toast-container"></div>
    <button id="btn-generate-timelapse"></button>
    <a id="link-watch-timelapse"></a>
  `;
  window.fetch = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }));
  window.scrollTo = vi.fn();
  global.Chart = function MockChart() {};
  global.Chart.register = vi.fn();
  global.TerrariumUI = {};
  await import('../../public/app.js');
  return import('../../public/app/features/settings/index.js');
}

describe('Settings > Environment Targets: basking field visibility', () => {
  let sectionHtml;

  beforeAll(() => {
    sectionHtml = extractEnvironmentTargetsSection(readIndexHtml());
  });

  describe('Onboarding > Resident: gender fields', () => {
    it('keeps resident gender and confirmation controls on the onboarding Resident card', async () => {
      const html = readIndexHtml();
      const match = html.match(/<!-- Step 2: Resident -->([\s\S]*?)<!-- Step 3: Care Sheet -->/);
      expect(match).toBeTruthy();
      const residentStep = match[1];

      expect(residentStep).toContain('id="ob-gender"');
      expect(residentStep).toContain('value="unknown_unsexed"');
      expect(residentStep).toContain('value="female"');
      expect(residentStep).toContain('value="male"');
      expect(residentStep).toContain('id="ob-gender-confirmed"');
      expect(residentStep).toContain('Gender confirmed');
      expect(residentStep).toContain('id="ob-dob-confirmed"');
      expect(residentStep).toContain('Date of birth confirmed');
    });
  });

  it('keeps target-temp-basking-min/max markup in the Environment Targets section, alongside day/night/humidity fields', async () => {
    expect(sectionHtml).toMatch(/<h3><span class="icon ph ph-target" aria-hidden="true"><\/span> Environment Targets<\/h3>/);

    // Basking inputs must exist, be type=number (not hidden inputs), and not
    // carry an explicit `hidden` attribute or inline display:none.
    const baskingMinMatch = sectionHtml.match(/<input[^>]*id="target-temp-basking-min"[^>]*>/);
    const baskingMaxMatch = sectionHtml.match(/<input[^>]*id="target-temp-basking-max"[^>]*>/);
    expect(baskingMinMatch).toBeTruthy();
    expect(baskingMaxMatch).toBeTruthy();
    expect(baskingMinMatch[0]).toMatch(/type="number"/);
    expect(baskingMaxMatch[0]).toMatch(/type="number"/);
    expect(baskingMinMatch[0]).not.toMatch(/hidden/);
    expect(baskingMaxMatch[0]).not.toMatch(/hidden/);
    expect(baskingMinMatch[0]).not.toMatch(/display:\s*none/);
    expect(baskingMaxMatch[0]).not.toMatch(/display:\s*none/);

    // Labels must exist and be associated via `for`.
    expect(sectionHtml).toMatch(/<label for="target-temp-basking-min"[^>]*>Basking Temp Min/);
    expect(sectionHtml).toMatch(/<label for="target-temp-basking-max"[^>]*>Basking Temp Max/);

    // Basking fields must live in the same .form-grid as day/night/humidity
    // targets, not split into a separate (possibly hidden) container.
    const formGridMatch = sectionHtml.match(/<div class="form-grid">([\s\S]*?)<\/div>\s*<\/div>\s*$/);
    expect(formGridMatch).toBeTruthy();
    const formGrid = formGridMatch[1];
    expect(formGrid).toContain('target-temp-day-min');
    expect(formGrid).toContain('target-temp-night-min');
    expect(formGrid).toContain('target-temp-basking-min');
    expect(formGrid).toContain('target-temp-basking-max');
    expect(formGrid).toContain('target-humidity-min');
  });

  it('survives setupSettingsCollapsibles(): inputs remain queryable, in the same content wrapper as sibling target fields, and only hidden while collapsed (same as their siblings)', async () => {
    const { setupSettingsCollapsibles } = await loadApp();
    document.body.insertAdjacentHTML('beforeend', `
      <div class="settings-section glass-card" id="settings-environment-targets">
        <h3>🎯 Environment Targets</h3>
        ${sectionHtml.replace(/<!-- Section: Environment Targets -->/, '')}
      </div>
    `);
    setupSettingsCollapsibles();

    const baskingMin = document.getElementById('target-temp-basking-min');
    const baskingMax = document.getElementById('target-temp-basking-max');
    const dayMin = document.getElementById('target-temp-day-min');
    expect(baskingMin).not.toBeNull();
    expect(baskingMax).not.toBeNull();

    const section = document.getElementById('settings-environment-targets');
    expect(section).not.toBeNull();
    // Sections start collapsed by default to keep dense Settings pages scannable.
    expect(section.classList.contains('collapsed')).toBe(true);

    const content = section.querySelector('.settings-section-content');
    expect(content).not.toBeNull();
    // Basking fields must land in the *same* generated content wrapper as
    // their day/night siblings, not get orphaned or dropped during the DOM
    // restructuring setupSettingsCollapsibles() performs.
    expect(content.contains(baskingMin)).toBe(true);
    expect(content.contains(baskingMax)).toBe(true);
    expect(content.contains(dayMin)).toBe(true);

    const toggleButton = section.querySelector('.settings-section-toggle');
    expect(toggleButton).not.toBeNull();
    expect(section.querySelector(':scope > h3 .settings-section-toggle')).toBe(toggleButton);
    expect(toggleButton.textContent).toContain('Environment Targets');

    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');

    // Expanding the section must preserve the basking fields
    // exactly like every other target field.
    toggleButton.click();
    expect(section.classList.contains('collapsed')).toBe(false);
    expect(toggleButton.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById('target-temp-basking-min')).toBe(baskingMin);
    expect(document.getElementById('target-temp-basking-max')).toBe(baskingMax);
  });

  it('applies the real index.css collapse rule uniformly: basking fields are only display:none while collapsed, and visible once expanded, matching sibling target fields', async () => {
    const css = fs.readFileSync(INDEX_CSS_PATH, 'utf8');
    document.head.insertAdjacentHTML('beforeend', `<style>${css}</style>`);
    const { setupSettingsCollapsibles } = await loadApp();
    document.body.insertAdjacentHTML('beforeend', `
      <div class="settings-section glass-card" id="settings-environment-targets">
        <h3>🎯 Environment Targets</h3>
        ${sectionHtml.replace(/<!-- Section: Environment Targets -->/, '')}
      </div>
    `);
    setupSettingsCollapsibles();

    const baskingMin = document.getElementById('target-temp-basking-min');
    const dayMin = document.getElementById('target-temp-day-min');
    const section = document.getElementById('settings-environment-targets');
    const content = section.querySelector('.settings-section-content');

    // jsdom has no layout engine, so getComputedStyle() on a descendant does
    // not inherit an ancestor's display:none; assert on the wrapper that the
    // real CSS rule (`.settings-section.collapsed .settings-section-content`)
    // targets the shared content wrapper, and confirm both basking inputs live
    // inside it - identically to their day/night/humidity siblings.
    expect(content.contains(baskingMin)).toBe(true);
    expect(content.contains(dayMin)).toBe(true);
    expect(getComputedStyle(content).display).toBe('none');

    // Expanded: the shared wrapper becomes visible, revealing every target
    // field (basking included) at once - no field-specific hiding exists.
    section.querySelector('.settings-section-toggle').click();
    expect(getComputedStyle(content).display).not.toBe('none');
  });
});
