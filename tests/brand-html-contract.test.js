'use strict';

const fs = require('fs');
const path = require('path');
const { GAIA_COMPACT_INLINE_SVG } = require('../lib/generated/gaia-inline-mark');

const root = path.resolve(__dirname, '..');

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

describe('Gaia browser identity contract', () => {
  test('main shell declares the explicit favicon family after the critical canvas', () => {
    const html = read('public/index.html');
    const canvasAt = html.indexOf('<style>html,body{background:#050d05;color:#f1f8f1}</style>');
    const svgAt = html.indexOf('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
    expect(canvasAt).toBeGreaterThan(-1);
    expect(svgAt).toBeGreaterThan(canvasAt);
    expect(html).toContain('<link rel="icon" href="/favicon-32x32.png" type="image/png" sizes="32x32">');
    expect(html).toContain('<link rel="icon" href="/favicon-16x16.png" type="image/png" sizes="16x16">');
    expect(html).toContain('<link rel="shortcut icon" href="/favicon.ico">');
    expect(html).toContain('<title>Gaia Terrarium Tracker</title>');
  });

  test('generated splash uses the exact compact inline module and Gaia accessible name', () => {
    const html = read('public/index.html');
    expect(html).toContain(GAIA_COMPACT_INLINE_SVG);
    expect(html.split('class="gaia-compact-mark"')).toHaveLength(2);
    expect(html).toContain('#app-loading-splash-card{flex-shrink:0;max-width:360px;width:100%}');
    expect(html).toContain('#app-loading-splash-mark{height:160px;margin:0 auto 20px;width:160px}');
    expect(html).not.toContain('#app-loading-splash-mark{height:72px');
    expect(html).toContain('aria-label="Gaia Terrarium Tracker is preparing your enclosure"');
    expect(html).toContain('<p id="app-loading-splash-eyebrow">Gaia Terrarium Tracker</p>');
  });

  test('main app header uses one native Overview link with a decorative 48px compact mark outside the picker', () => {
    const html = read('public/index.html');
    const header = html.match(/<header class="app-header">[\s\S]*?<\/header>/)?.[0] || '';
    const compactMark = '<img class="app-header-brand-mark" src="/assets/brand/gaia-compact.svg" width="48" height="48" alt="" aria-hidden="true">';
    expect(header).toContain(compactMark);
    expect(header).toMatch(/<a id="gaia-overview-link" class="gaia-overview-link app-header-brand-link" href="\/\?tab=tab-overview" aria-label="Gaia — Overview">\s*<img[^>]+>\s*<\/a>\s*<div class="terrarium-switcher-shell">/);
    expect(header.split('/assets/brand/gaia-compact.svg')).toHaveLength(2);
    expect(header).not.toMatch(/\/assets\/brand\/gaia-(?:full|micro)\.svg/);
    expect(header).toContain('<span class="logo-emoji">🏡</span><span id="terrarium-logo-name">');
    expect(header).toContain('aria-labelledby="terrarium-switcher-label terrarium-logo-name"');
  });

  test('style guide declares the favicon and exact three-tier identity samples', () => {
    const html = read('public/style-guide.html');
    const canvasAt = html.indexOf('<style>html,body{background:#050d05;color:#f1f8f1}</style>');
    expect(html.indexOf('<link rel="icon" href="/favicon.svg" type="image/svg+xml">')).toBeGreaterThan(canvasAt);
    expect(html).toContain('<h1>Gaia Terrarium Tracker Style Guide</h1>');
    expect(html).toContain('class="style-guide-hero-mark" src="/assets/brand/gaia-full.svg" width="160" height="160"');
    expect(html).toContain('use at 96px and above');
    expect(html.match(/src="\/assets\/brand\/gaia-full\.svg" width="192" height="192"/g)).toHaveLength(1);
    expect(html.match(/src="\/assets\/brand\/gaia-compact\.svg" width="160" height="160"/g)).toHaveLength(1);
    expect(html).toContain('160px splash · previously 108px');
    expect(html.match(/src="\/assets\/brand\/gaia-compact\.svg" width="64" height="64"/g)).toHaveLength(1);
    expect(html.match(/src="\/assets\/brand\/gaia-compact\.svg" width="48" height="48"/g)).toHaveLength(1);
    expect(html.match(/src="\/assets\/brand\/gaia-micro\.svg" width="16" height="16"/g)).toHaveLength(1);
    expect(html).not.toMatch(/gaia-compact\.svg" width="(?:16|32|128)" height="(?:16|32|128)"/);
    expect(html).not.toContain('128px source');
  });
});
