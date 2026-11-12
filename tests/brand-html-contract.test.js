'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { GAIA_COMPACT_INLINE_SVG } = require('../lib/generated/gaia-inline-mark');

const root = path.resolve(__dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

describe('Gaia browser identity contract', () => {
  test('main shell declares the explicit favicon family after the critical canvas', () => {
    const html = read('public/index.html');
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    expect(doc.title).toBe('Gaia Terrarium Tracker');

    const canvasAt = html.indexOf('<style>html,body{background:#050d05;color:#f1f8f1}</style>');
    const svgAt = html.indexOf('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(canvasAt).toBeGreaterThan(-1);
    expect(svgAt).toBeGreaterThan(canvasAt);

    const svgIcon = doc.querySelector('link[rel="icon"][href="/favicon.svg"][type="image/svg+xml"]');
    const png32 = doc.querySelector('link[rel="icon"][href="/favicon-32x32.png"][sizes="32x32"]');
    const png16 = doc.querySelector('link[rel="icon"][href="/favicon-16x16.png"][sizes="16x16"]');
    const ico = doc.querySelector('link[rel="shortcut icon"][href="/favicon.ico"]');

    expect(svgIcon).not.toBeNull();
    expect(png32).not.toBeNull();
    expect(png16).not.toBeNull();
    expect(ico).not.toBeNull();
  });

  test('generated splash uses the exact compact inline module and Gaia accessible name', () => {
    const html = read('public/index.html');
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const splash = doc.querySelector('#app-loading-splash');
    expect(splash).not.toBeNull();
    expect(splash.getAttribute('role')).toBe('status');
    expect(splash.getAttribute('aria-label')).toBe('Gaia Terrarium Tracker is preparing your enclosure');

    const mark = splash.querySelector('#app-loading-splash-mark');
    expect(mark).not.toBeNull();
    const svgMark = splash.querySelector('svg.gaia-compact-mark');
    expect(svgMark).not.toBeNull();

    const eyebrow = splash.querySelector('#app-loading-splash-eyebrow');
    expect(eyebrow).not.toBeNull();
    expect(eyebrow.textContent.trim()).toBe('Gaia Terrarium Tracker');

    const splashCard = splash.querySelector('#app-loading-splash-card');
    expect(splashCard).not.toBeNull();

    // Verify critical style defines splash dimensions without brittle minified string locks
    const criticalStyle = doc.querySelector('#app-loading-splash-critical');
    expect(criticalStyle).not.toBeNull();
    expect(criticalStyle.textContent).toMatch(/#app-loading-splash-mark\s*\{[^}]*160px/);
    expect(criticalStyle.textContent).not.toMatch(/#app-loading-splash-mark\s*\{[^}]*72px/);
  });

  test('main app header uses one native Overview link with a larger decorative compact mark outside the picker', () => {
    const html = read('public/index.html');
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const header = doc.querySelector('header.app-header');
    expect(header).not.toBeNull();

    const overviewLink = header.querySelector('a#gaia-overview-link.gaia-overview-link.app-header-brand-link');
    expect(overviewLink).not.toBeNull();
    expect(overviewLink.getAttribute('href')).toBe('/?tab=tab-overview');
    expect(overviewLink.getAttribute('aria-label')).toBe('Gaia — Overview');

    const brandImg = overviewLink.querySelector('img.app-header-brand-mark');
    expect(brandImg).not.toBeNull();
    expect(brandImg.getAttribute('src')).toBe('/assets/brand/gaia-compact.svg');
    expect(Number(brandImg.getAttribute('width'))).toBeGreaterThan(48);
    expect(brandImg.getAttribute('height')).toBe(brandImg.getAttribute('width'));
    expect(brandImg.getAttribute('alt')).toBe('');
    expect(brandImg.getAttribute('aria-hidden')).toBe('true');

    // The native brand link is a direct header child before the logo container, not part of
    // the enclosure context or the picker. The context remains nested in the picker-bearing logo.
    expect(overviewLink.parentElement).toBe(header);
    const logoContainer = header.querySelector(':scope > .logo-container');
    expect(logoContainer).not.toBeNull();
    const headerChildren = [...header.children];
    expect(headerChildren.indexOf(overviewLink)).toBeGreaterThanOrEqual(0);
    expect(headerChildren.indexOf(logoContainer)).toBeGreaterThan(headerChildren.indexOf(overviewLink));
    expect(logoContainer.contains(overviewLink)).toBe(false);
    expect(overviewLink.closest('.header-enclosure-context')).toBeNull();
    expect(overviewLink.closest('#terrarium-picker-panel')).toBeNull();

    const context = logoContainer.querySelector('.header-enclosure-context');
    expect(context).not.toBeNull();
    expect(context.classList.contains('header-enclosure-context')).toBe(true);
    const switcher = context.querySelector('.terrarium-switcher-shell');
    expect(switcher).not.toBeNull();
    expect(switcher.classList.contains('terrarium-switcher-shell')).toBe(true);

    const logoName = header.querySelector('#terrarium-logo-name');
    expect(logoName).not.toBeNull();
    const trigger = header.querySelector('#terrarium-picker-trigger');
    expect(trigger).not.toBeNull();
    expect(trigger.getAttribute('aria-labelledby')).toContain('terrarium-switcher-label');
    expect(trigger.getAttribute('aria-labelledby')).toContain('terrarium-logo-name');
    const panel = doc.querySelector('#terrarium-picker-panel');
    expect(panel.parentElement).toBe(header);
    expect(panel.previousElementSibling.classList.contains('logo-container')).toBe(true);
    expect(panel.nextElementSibling.classList.contains('header-status')).toBe(true);
    const headerStatus = header.querySelector('.header-status');
    expect(headerStatus).not.toBeNull();
    expect([...headerStatus.children].map(child => child.className)).toEqual(['date-picker-container']);
    expect(header.querySelector('.status-item, .status-label, .status-indicator')).toBeNull();
    const datePicker = headerStatus.querySelector('.date-picker-container');
    expect(datePicker).not.toBeNull();
    const dateInput = datePicker.querySelector('input#date-select[type="date"]');
    expect(dateInput).not.toBeNull();
    expect(dateInput.getAttribute('aria-label')).toBe('Select date');
    expect(panel.querySelector('#terrarium-picker-list').getAttribute('role')).toBe('listbox');
    expect(panel.hidden).toBe(true);
  });

  test('style guide declares the favicon and exact three-tier identity samples', () => {
    const html = read('public/style-guide.html');
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const heading = doc.querySelector('h1');
    expect(heading).not.toBeNull();
    expect(heading.textContent).toBe('Gaia Terrarium Tracker Style Guide');

    const svgFavicon = doc.querySelector('link[rel="icon"][href="/favicon.svg"]');
    expect(svgFavicon).not.toBeNull();

    const hero = doc.querySelector('img.style-guide-hero-mark');
    expect(hero).not.toBeNull();
    expect(hero.getAttribute('src')).toBe('/assets/brand/gaia-full.svg');
    expect(hero.getAttribute('width')).toBe('160');
    expect(hero.getAttribute('height')).toBe('160');

    // Identity tier samples
    const full192 = doc.querySelector('img[src="/assets/brand/gaia-full.svg"][width="192"][height="192"]');
    const compact160 = doc.querySelector('img[src="/assets/brand/gaia-compact.svg"][width="160"][height="160"]');
    const compact64 = doc.querySelector('img[src="/assets/brand/gaia-compact.svg"][width="64"][height="64"]');
    const headerMark = doc.querySelector('.gaia-overview-link img[src="/assets/brand/gaia-compact.svg"]');
    const micro16 = doc.querySelector('img[src="/assets/brand/gaia-micro.svg"][width="16"][height="16"]');

    expect(full192).not.toBeNull();
    expect(compact160).not.toBeNull();
    expect(compact64).not.toBeNull();
    expect(Number(headerMark.getAttribute('width'))).toBeGreaterThan(48);
    expect(headerMark.getAttribute('height')).toBe(headerMark.getAttribute('width'));
    expect(micro16).not.toBeNull();

    // Rejection of non-canonical scale variants
    expect(doc.querySelector('img[src*="gaia-compact.svg"][width="16"]')).toBeNull();
    expect(doc.querySelector('img[src*="gaia-compact.svg"][width="32"]')).toBeNull();
    expect(doc.querySelector('img[src*="gaia-compact.svg"][width="128"]')).toBeNull();
  });
});
