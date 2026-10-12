'use strict';

// Focused Jest tests for Project Evergreen EV-04's three logo concept SVGs and their neutral
// review sheet, under docs/projects/assets/evergreen-logo/. These are design-review assets, not
// shipped app files: nothing here is imported by the app, favicon, splash, or build scripts.
//
// Scope: parse safety (well-formed SVG XML, no scripts/external refs/external fonts), equal
// canvas/dimensions/viewBox/presentation across all three concepts, required accessible
// title/desc, and a review sheet that presents the three concepts with equal prominence/order
// plus None/Revise and no preselected/default choice.

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ASSET_DIR = path.join(__dirname, '..', 'docs', 'projects', 'assets', 'evergreen-logo');
const CONCEPT_FILES = [
  'concept-a-coiled-tail.svg',
  'concept-b-branch-perch.svg',
  'concept-c-plated-chevron.svg'
];
const REVIEW_SHEET = 'review-sheet.html';

const domParser = new JSDOM().window.DOMParser;

function parseXml(content) {
  const doc = new domParser().parseFromString(content, 'image/svg+xml');
  const parserErrors = doc.getElementsByTagName('parsererror');
  return { doc, parserErrors };
}

function readConcept(fileName) {
  return fs.readFileSync(path.join(ASSET_DIR, fileName), 'utf8');
}

function elementText(doc, id) {
  const el = doc.getElementById(id);
  return el ? el.textContent.trim() : null;
}

// --- WCAG relative-luminance contrast helpers, used to machine-check the badge's contrast
// findings (foliage/branch fill, eye fill, and ring stroke-opacity) against every gradient stop.
function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return [0, 2, 4].map(i => parseInt(clean.slice(i, i + 2), 16));
}
function relativeLuminance([r, g, b]) {
  const channel = c => {
    const normalized = c / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
  };
  const [R, G, B] = [channel(r), channel(g), channel(b)];
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}
function contrastRatio(hexA, hexB) {
  const lumA = relativeLuminance(hexToRgb(hexA));
  const lumB = relativeLuminance(hexToRgb(hexB));
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}
function blendOverBackground(fgHex, bgHex, alpha) {
  const fg = hexToRgb(fgHex);
  const bg = hexToRgb(bgHex);
  return fg.map((channel, i) => (1 - alpha) * bg[i] + alpha * channel);
}
function contrastOfBlended(fgHex, bgHex, alpha) {
  const blended = blendOverBackground(fgHex, bgHex, alpha);
  const lumBlended = relativeLuminance(blended);
  const lumBg = relativeLuminance(hexToRgb(bgHex));
  const lighter = Math.max(lumBlended, lumBg);
  const darker = Math.min(lumBlended, lumBg);
  return (lighter + 0.05) / (darker + 0.05);
}

const MIN_CONTRAST = 3.0;
const BADGE_GRADIENT_STOPS = ['#173a25', '#0b1b12', '#050d05']; // inner, mid, outer
const HEAD_PLATE_FILL = '#1b5e20'; // shared head/plate fill color in every concept

describe('EV-04 logo concept directory', () => {
  it('contains exactly the three concept SVGs plus the review sheet and README', () => {
    const entries = fs.readdirSync(ASSET_DIR).sort();
    expect(entries).toEqual(
      [...CONCEPT_FILES, 'README.md', REVIEW_SHEET].sort()
    );
  });
});

describe.each(CONCEPT_FILES)('EV-04 concept SVG: %s', fileName => {
  let content;
  let doc;

  beforeAll(() => {
    content = readConcept(fileName);
    const parsed = parseXml(content);
    expect(parsed.parserErrors).toHaveLength(0);
    doc = parsed.doc;
  });

  it('parses as well-formed XML with an <svg> root', () => {
    expect(doc.documentElement.tagName).toBe('svg');
    expect(doc.documentElement.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg');
  });

  it('declares role="img" and accessible title/desc referenced by aria-labelledby', () => {
    const root = doc.documentElement;
    expect(root.getAttribute('role')).toBe('img');
    const labelledBy = root.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    const ids = labelledBy.split(/\s+/);
    expect(ids.length).toBe(2);

    const titleEls = doc.getElementsByTagName('title');
    const descEls = doc.getElementsByTagName('desc');
    expect(titleEls).toHaveLength(1);
    expect(descEls).toHaveLength(1);
    expect(ids).toContain(titleEls[0].getAttribute('id'));
    expect(ids).toContain(descEls[0].getAttribute('id'));

    for (const id of ids) {
      const text = elementText(doc, id);
      expect(text).toBeTruthy();
      expect(text.length).toBeGreaterThan(10);
    }
  });

  it('names Abronia graminea and states it is one of three unranked concepts (no default/winner)', () => {
    const desc = doc.getElementsByTagName('desc')[0].textContent.replace(/\s+/g, ' ').trim();
    expect(desc).toMatch(/Abronia graminea/);
    expect(desc).toMatch(/not a default or recommended mark/i);
  });

  it('has no <script>, <foreignObject>, or <image> elements', () => {
    expect(doc.getElementsByTagName('script')).toHaveLength(0);
    expect(doc.getElementsByTagName('foreignObject')).toHaveLength(0);
    expect(doc.getElementsByTagName('image')).toHaveLength(0);
  });

  it('has no external references (only the required xmlns URI and local #fragment refs)', () => {
    // The xmlns declaration is a required namespace identifier, not a loaded resource; strip it
    // before checking that no other http(s)/protocol-relative reference is present anywhere.
    const withoutNamespaceDeclaration = content.replace(
      /xmlns\s*=\s*"http:\/\/www\.w3\.org\/2000\/svg"/,
      ''
    );
    expect(withoutNamespaceDeclaration).not.toMatch(/javascript:/i);
    expect(withoutNamespaceDeclaration).not.toMatch(/\bhttps?:\/\//i);

    // Any href/xlink:href present must be a local fragment reference.
    const hrefPattern = /(?:xlink:href|href)\s*=\s*"([^"]*)"/gi;
    let match;
    while ((match = hrefPattern.exec(content))) {
      expect(match[1].startsWith('#')).toBe(true);
    }

    // Any url(...) reference (gradient fills) must point at a local fragment id.
    const urlPattern = /url\(\s*['"]?([^'")]+)['"]?\s*\)/gi;
    while ((match = urlPattern.exec(content))) {
      expect(match[1].startsWith('#')).toBe(true);
    }
  });

  it('has no inline event-handler attributes', () => {
    expect(content).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('has no <text>/<tspan> elements or font-family declarations (no font dependency)', () => {
    expect(doc.getElementsByTagName('text')).toHaveLength(0);
    expect(doc.getElementsByTagName('tspan')).toHaveLength(0);
    expect(content).not.toMatch(/font-family/i);
  });

  it('uses only literal hex colors from the current DESIGN.md palette', () => {
    const allowedHex = new Set([
      '#050d05', // canonical darkest forest canvas (DESIGN.md first-paint contract)
      '#0b1b12', // existing loading-splash gradient mid-tone
      '#173a25', // existing loading-splash gradient inner tone
      '#4caf50', // --forest-light
      '#1b5e20', // --forest-primary
      '#f1f8f1' // --text-primary (eye highlight only; see README's contrast rationale)
    ]);
    const hexPattern = /#[0-9a-fA-F]{6}\b/g;
    const found = content.match(hexPattern) || [];
    expect(found.length).toBeGreaterThan(0);
    for (const hex of found) {
      expect(allowedHex.has(hex.toLowerCase())).toBe(true);
    }
  });

  it('gives the shared badge ring enough stroke-opacity to clear 3:1 at every gradient stop', () => {
    const ring = doc.querySelector('.ev04-ring');
    expect(ring).toBeTruthy();
    const strokeColor = ring.getAttribute('stroke');
    const opacity = parseFloat(ring.getAttribute('stroke-opacity'));
    expect(opacity).toBeGreaterThan(0);
    for (const stop of BADGE_GRADIENT_STOPS) {
      const ratio = contrastOfBlended(strokeColor, stop, opacity);
      expect(ratio).toBeGreaterThanOrEqual(MIN_CONTRAST);
    }
    // The ring must also sit fully inside the background fill circle (not straddling its outer
    // edge), so its visible contrast never depends on whatever page/context embeds this SVG.
    const bgFill = doc.getElementsByTagName('circle')[0];
    const ringOuterEdge = parseFloat(ring.getAttribute('r')) + parseFloat(ring.getAttribute('stroke-width')) / 2;
    expect(ringOuterEdge).toBeLessThan(parseFloat(bgFill.getAttribute('r')));
  });

  it('gives every foliage shape (class="ev04-foliage") a fill that clears 3:1 at every gradient stop', () => {
    const foliageEls = Array.from(doc.querySelectorAll('.ev04-foliage'));
    expect(foliageEls.length).toBeGreaterThan(0);
    for (const el of foliageEls) {
      const fill = el.getAttribute('fill');
      expect(fill).toBeTruthy();
      expect(fill).not.toBe('none');
      for (const stop of BADGE_GRADIENT_STOPS) {
        expect(contrastRatio(fill, stop)).toBeGreaterThanOrEqual(MIN_CONTRAST);
      }
    }
  });

  it('gives any branch element (class="ev04-branch", Concept B only) a stroke that clears 3:1 at every gradient stop', () => {
    const branchEls = Array.from(doc.querySelectorAll('.ev04-branch'));
    for (const el of branchEls) {
      const stroke = el.getAttribute('stroke');
      expect(stroke).toBeTruthy();
      for (const stop of BADGE_GRADIENT_STOPS) {
        expect(contrastRatio(stroke, stop)).toBeGreaterThanOrEqual(MIN_CONTRAST);
      }
    }
  });

  it('gives any eye element (class="ev04-eye", Concepts A/B only) a fill that clearly contrasts the head plate', () => {
    const eyeEls = Array.from(doc.querySelectorAll('.ev04-eye'));
    for (const el of eyeEls) {
      const fill = el.getAttribute('fill');
      expect(fill).toBeTruthy();
      expect(contrastRatio(fill, HEAD_PLATE_FILL)).toBeGreaterThanOrEqual(MIN_CONTRAST);
      // Also confirm it is not the previous low-contrast dark-on-dark treatment.
      expect(fill.toLowerCase()).not.toBe('#050d05');
    }
  });
});

describe('EV-04 concept SVGs: equal canvas/dimensions/viewBox/presentation', () => {
  const parsedDocs = CONCEPT_FILES.map(fileName => parseXml(readConcept(fileName)).doc);

  it('share identical width, height, and viewBox across all three concepts', () => {
    const dims = parsedDocs.map(doc => ({
      width: doc.documentElement.getAttribute('width'),
      height: doc.documentElement.getAttribute('height'),
      viewBox: doc.documentElement.getAttribute('viewBox')
    }));
    expect(new Set(dims.map(d => d.width)).size).toBe(1);
    expect(new Set(dims.map(d => d.height)).size).toBe(1);
    expect(new Set(dims.map(d => d.viewBox)).size).toBe(1);
    expect(dims[0].width).toBe('64');
    expect(dims[0].height).toBe('64');
    expect(dims[0].viewBox).toBe('0 0 64 64');
  });

  it('share the identical badge frame (same background circle, ring, and gradient stops)', () => {
    for (const doc of parsedDocs) {
      const circles = doc.getElementsByTagName('circle');
      // First two circles are the shared badge background + ring in every concept.
      expect(circles.length).toBeGreaterThanOrEqual(2);
      expect(circles[0].getAttribute('cx')).toBe('32');
      expect(circles[0].getAttribute('cy')).toBe('32');
      expect(circles[0].getAttribute('r')).toBe('29');

      const ring = circles[1];
      expect(ring.getAttribute('class')).toBe('ev04-ring');
      expect(ring.getAttribute('cx')).toBe('32');
      expect(ring.getAttribute('cy')).toBe('32');
      expect(ring.getAttribute('r')).toBe('28');
      expect(ring.getAttribute('stroke')).toBe('#4caf50');
      expect(ring.getAttribute('stroke-opacity')).toBe('0.85');
      expect(ring.getAttribute('stroke-width')).toBe('1.2');

      const stops = doc.getElementsByTagName('stop');
      expect(stops).toHaveLength(3);
      expect(stops[0].getAttribute('stop-color')).toBe('#173a25');
      expect(stops[1].getAttribute('stop-color')).toBe('#0b1b12');
      expect(stops[2].getAttribute('stop-color')).toBe('#050d05');
    }
  });

  it('each declares role="img" with its own title/desc (equal accessibility contract)', () => {
    for (const doc of parsedDocs) {
      expect(doc.documentElement.getAttribute('role')).toBe('img');
      expect(doc.getElementsByTagName('title')).toHaveLength(1);
      expect(doc.getElementsByTagName('desc')).toHaveLength(1);
    }
  });

  it('have materially distinct interior marks (no two concepts share the same drawing commands)', () => {
    function interiorSignature(doc) {
      // Everything except the shared <defs>/background circles is the concept-specific mark.
      const parts = [];
      for (const el of Array.from(doc.documentElement.children)) {
        if (el.tagName === 'defs' || el.tagName === 'circle' || el.tagName === 'title' || el.tagName === 'desc') continue;
        parts.push(el.outerHTML);
      }
      return parts.join('');
    }
    const signatures = parsedDocs.map(interiorSignature);
    expect(new Set(signatures).size).toBe(signatures.length);
    // Guard against near-duplicate geometry: no concept's interior markup contains another's.
    for (let i = 0; i < signatures.length; i += 1) {
      for (let j = 0; j < signatures.length; j += 1) {
        if (i === j) continue;
        expect(signatures[i]).not.toBe(signatures[j]);
      }
    }
  });
});

describe('EV-04 review sheet', () => {
  let content;
  let doc;

  beforeAll(() => {
    content = fs.readFileSync(path.join(ASSET_DIR, REVIEW_SHEET), 'utf8');
    doc = new JSDOM(content).window.document;
  });

  it('has no external stylesheet, font, or script references', () => {
    expect(doc.querySelectorAll('script').length).toBe(0);
    expect(doc.querySelectorAll('link[rel="stylesheet"]').length).toBe(0);
    expect(content).not.toMatch(/https?:\/\//i);
    expect(content).not.toMatch(/@import/i);
    expect(content).not.toMatch(/font-face/i);
  });

  it('presents exactly three concept cards, in order, with equal image dimensions', () => {
    const cards = Array.from(doc.querySelectorAll('.concept-card'));
    expect(cards).toHaveLength(3);

    const letters = cards.map(card => card.querySelector('.letter').textContent.trim());
    expect(letters).toEqual(['Concept A', 'Concept B', 'Concept C']);

    const imgs = cards.map(card => card.querySelector('img'));
    for (const img of imgs) {
      expect(img.getAttribute('width')).toBe('128');
      expect(img.getAttribute('height')).toBe('128');
      expect(img.getAttribute('alt').length).toBeGreaterThan(10);
    }
    const srcs = imgs.map(img => img.getAttribute('src'));
    expect(srcs).toEqual(CONCEPT_FILES);
  });

  it('gives every concept card identical structure (equal prominence: no featured/highlighted card)', () => {
    const cards = Array.from(doc.querySelectorAll('.concept-card'));
    const shapes = cards.map(card => Array.from(card.children).map(child => child.tagName).join(','));
    expect(new Set(shapes).size).toBe(1);
    // No card carries a distinguishing "featured"/"recommended"/"default" class or marker.
    for (const card of cards) {
      expect(card.className).not.toMatch(/featured|recommended|default|winner|best/i);
    }
  });

  it('offers exactly Concept A/B/C plus None and Revise, in that order, with nothing preselected', () => {
    const radios = Array.from(doc.querySelectorAll('input[name="ev04-decision"]'));
    expect(radios).toHaveLength(5);
    expect(radios.map(r => r.value)).toEqual(['concept-a', 'concept-b', 'concept-c', 'none', 'revise']);
    for (const radio of radios) {
      expect(radio.hasAttribute('checked')).toBe(false);
      expect(radio.checked).toBe(false);
    }
  });

  it('states plainly that no concept is wired into the app and nothing is preselected', () => {
    const normalized = content.replace(/\s+/g, ' ');
    expect(normalized).toMatch(/no concept is wired into the app/i);
    expect(normalized).toMatch(/no ranking or highlighted/i);
  });
});
