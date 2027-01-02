import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { openSettingsSection, setupSettingsCollapsibles } from '../../public/app/features/settings/state.js';

afterEach(() => { document.body.replaceChildren(); });

describe('Keeper Settings accordion sizing preserves the shared disclosure contract', () => {
  it.each([
    ['no-preference', 'color var(--duration-base) var(--ease-standard)'],
    ['reduce', 'none']
  ])('keeps Data Protection spacing immediate through rapid reversals with %s motion', (motion, transition) => {
    document.body.innerHTML = `<style>${readFileSync('public/css/10-settings-layout-forms.css', 'utf8')}</style>
      ${readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8')}`;
    // jsdom does not evaluate motion preferences. Apply the matching production rules.
    const style = document.querySelector('style');
    const preference = [...style.sheet.cssRules].filter(rule =>
      rule.media?.mediaText === `(prefers-reduced-motion: ${motion})`);
    for (const group of preference) {
      style.append([...group.cssRules].map(rule => rule.cssText).join('\n'));
    }
    const section = document.getElementById('data-protection-section');
    section.hidden = false;
    section.dataset.defaultExpanded = 'true';
    setupSettingsCollapsibles();
    const toggle = section.querySelector(':scope > h3 > .settings-section-toggle');
    const content = document.getElementById(toggle.getAttribute('aria-controls'));
    const marker = toggle.querySelector('.experimental-badge');
    const summary = content.querySelector('.backup-coverage-details > summary');
    expect(marker.textContent).toBe('Experimental');
    toggle.focus();
    for (const expanded of [false, true, false, true]) {
      toggle.click();
      expect(toggle.getAttribute('aria-expanded')).toBe(String(expanded));
      expect(content.hidden).toBe(!expanded);
      expect(document.activeElement).toBe(toggle);
      expect(toggle.querySelector('.experimental-badge')).toBe(marker);
      expect(getComputedStyle(toggle).transition).toBe(transition);
    }
    summary.focus();
    summary.click();
    expect(document.activeElement).toBe(summary);
    expect(summary.parentElement.open).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it.each(['ltr', 'rtl'])('tracks the native disclosure state on activation and guided opening in %s', dir => {
    document.body.innerHTML = `<style>${readFileSync('public/css/10-settings-layout-forms.css', 'utf8')}</style>
      <section dir="${dir}" id="sample-settings" class="settings-section"><h3>Sample</h3><p>Contents</p></section>`;
    setupSettingsCollapsibles();
    const toggle = document.querySelector('.settings-section-toggle');
    const caret = toggle.querySelector('.settings-section-caret');
    const panel = document.getElementById(toggle.getAttribute('aria-controls'));
    toggle.focus();
    function check(expanded) {
      expect(toggle.getAttribute('aria-expanded')).toBe(String(expanded));
      expect(panel.hidden).toBe(!expanded);
      expect(getComputedStyle(caret).transform || 'none').toBe(expanded ? 'rotate(180deg)' : 'none');
      expect(document.activeElement).toBe(toggle);
    }
    check(false);
    toggle.click();
    check(true);
    toggle.click();
    check(false);
    openSettingsSection('sample-settings');
    check(true);
  });

  it('keeps its name, decorative sprout, caret and controlled content when collapsed', () => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    const section = document.getElementById('keeper-ai-settings-section');
    section.hidden = false;
    const icon = section.querySelector('[data-icon="keeper-ai"]');
    const marker = section.querySelector('h3 .experimental-badge');
    const children = [...section.children].slice(1);
    setupSettingsCollapsibles();
    const toggle = section.querySelector('.settings-section-toggle');
    const content = section.querySelector('.settings-section-content');
    expect(toggle.textContent.trim()).toBe('Keeper AI Settings Experimental');
    expect(toggle.type).toBe('button');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe(content.id);
    expect(content.hidden).toBe(true);
    expect([...content.children]).toEqual(children);
    expect(toggle.querySelector('[data-icon="keeper-ai"]')).toBe(icon);
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(toggle.querySelectorAll('.experimental-badge')).toHaveLength(1);
    expect(toggle.querySelector('.experimental-badge')).toBe(marker);
    expect(marker.textContent).toBe('Experimental');
    expect(marker.hasAttribute('aria-hidden')).toBe(false);
    expect(toggle.lastElementChild.classList.contains('settings-section-caret')).toBe(true);
    expect(toggle.lastElementChild.getAttribute('aria-hidden')).toBe('true');
  });

  it('retains the full Experimental word on every marked setup action', () => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    document.getElementById('keeper-ai-settings-section').hidden = false;
    setupSettingsCollapsibles();
    for (const id of ['keeper-save-key', 'keeper-refresh-models', 'keeper-save-limit']) {
      const marker = document.getElementById(id).querySelector('.experimental-badge-action');
      expect(marker.textContent).toBe('Experimental');
      expect(marker.hasAttribute('aria-hidden')).toBe(false);
      expect(marker.closest('button').type).toMatch(/^(button|submit)$/);
    }
  });

  it('preserves every expanded content node, form value and action through a collapse round trip', () => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    document.getElementById('keeper-ai-settings-section').hidden = false;
    setupSettingsCollapsibles();
    const section = document.getElementById('keeper-ai-settings-section');
    const toggle = section.querySelector('.settings-section-toggle');
    const content = section.querySelector('.settings-section-content');
    const nodes = [...content.querySelectorAll('*')];
    const limit = document.getElementById('keeper-daily-limit');
    limit.value = '37';
    for (let cycle = 0; cycle < 2; cycle++) {
      toggle.click();
      expect(content.hidden).toBe(false);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect([...content.querySelectorAll('*')]).toEqual(nodes);
      expect(limit.value).toBe('37');
      toggle.click();
      expect(content.hidden).toBe(true);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
    }
    setupSettingsCollapsibles();
    expect(section.querySelectorAll('.settings-section-toggle')).toHaveLength(1);
    expect(section.querySelectorAll('.settings-section-content')).toHaveLength(1);
  });
});
