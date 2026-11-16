import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Locks the owner-approved EV-02 media/export copy and the picker affordance contracts that
// issue #791 changed. The modal shell is a source partial (assembled into public/index.html by
// scripts/build-html.js), so these read the partial directly instead of the generated bundle.
const PARTIAL = 'public/html/15-overlays-lightbox-photo-picker.html';
const CSS = 'public/css/19-evergreen-legacy-profile.css';
const MEDIA_MODULE = 'public/app/features/residents/legacy-profile-media-export.js';

function partialHtml() {
  return readFileSync(PARTIAL, 'utf8');
}

function parsePartial() {
  return new DOMParser().parseFromString(
    `<!doctype html><html><body>${partialHtml()}</body></html>`,
    'text/html'
  );
}

describe('Legacy profile media copy and picker affordances (Evergreen EV-02 #791)', () => {
  it('uses the owner-approved Reference Images heading and helper copy', () => {
    const section = parsePartial().querySelector('.legacy-profile-media-section');
    expect(section).not.toBeNull();
    expect(section.querySelector('h4').textContent.trim()).toBe('Reference Images');
    expect(section.querySelector('.section-desc').textContent.trim())
      .toBe('Keeper-selected identity photos for this resident.');
  });

  it('uses the owner-approved protected-export helper copy', () => {
    const section = parsePartial().querySelector('.legacy-profile-export-section');
    expect(section).not.toBeNull();
    expect(section.querySelector('h4').textContent.trim()).toBe('Protected export Experimental');
    expect(section.querySelector('.section-desc').textContent.trim())
      .toBe('Creates a protected archive with this legacy profile and the reference images you selected.');
  });

  it('retires the old heading and helper wording', () => {
    const html = partialHtml();
    expect(html).not.toContain('Identity-reference media');
    expect(html).not.toMatch(/not telemetry or automatic memorial content/i);
    expect(html).not.toContain('Nothing is preselected');
  });

  it('keeps the media list empty and unchecked in markup so nothing is preselected', () => {
    const doc = parsePartial();
    const list = doc.getElementById('legacy-profile-media-list');
    expect(list).not.toBeNull();
    expect(list.children).toHaveLength(0);
    expect(partialHtml()).not.toMatch(/data-media-id/);
  });

  it('guarantees the modal close hit target and a token-driven picker rhythm', () => {
    const css = readFileSync(CSS, 'utf8');
    const closeRule = /\.legacy-profile-modal-header \.btn-close\s*\{[^}]*\}/s;
    expect(css).toMatch(closeRule);
    expect(css.match(closeRule)[0]).toMatch(/min-width:\s*var\(--touch-target-min\)/);
    expect(css.match(closeRule)[0]).toMatch(/min-height:\s*var\(--touch-target-min\)/);
    // Mobile picker collapses to single-column rows so each checkbox stays beside its thumbnail.
    expect(css).toMatch(/\.legacy-profile-media-list\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  });

  it('uses the Reference Images vocabulary in the dynamic picker messages, not the retired phrasing', () => {
    const module = readFileSync(MEDIA_MODULE, 'utf8');
    expect(module).toContain('Loading reference images…');
    expect(module).toContain('Could not load reference images.');
    expect(module).toContain('No reference images are on file for this resident yet.');
    expect(module).toContain('Failed to load reference images.');
    expect(module).not.toMatch(/identity-reference/i);
  });
});
