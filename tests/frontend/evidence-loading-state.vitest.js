import { describe, expect, it } from 'vitest';
import { evidenceLoading } from '../../public/app/features/evidence/view-state.js';

describe('evidence loading state', () => {
  it('keeps the shared spinner-only markup for callers that pass no options', () => {
    const html = evidenceLoading('Loading timeline…');
    expect(html).toContain('class="evidence-loading"');
    expect(html).not.toContain('evidence-loading-branded');
    expect(html).not.toContain('evidence-loading-mark');
    expect(html).toContain('<span class="chart-state-spinner" aria-hidden="true"></span>');
    expect(html).toContain('Loading timeline…');
  });

  it('renders the large decorative Gaia mark for the Overview loading affordance', () => {
    const html = evidenceLoading('Loading enclosures…', { mark: true });
    expect(html).toContain('class="evidence-loading evidence-loading-branded"');
    expect(html).toContain('src="/assets/brand/gaia-full.svg"');
    expect(html).toContain('class="evidence-loading-mark"');
    const imgMatch = html.match(/<img[^>]+class="evidence-loading-mark"[^>]*>/);
    expect(imgMatch).not.toBeNull();
    expect(imgMatch[0]).toContain('alt=""');
    expect(imgMatch[0]).not.toContain('aria-hidden');
    expect(html).toContain('<span class="chart-state-spinner" aria-hidden="true"></span>');
    expect(html).toContain('width="128"');
    expect(html).toContain('height="128"');
    // The loading copy stays the single announced message; the mark is decorative only.
    expect(html).toContain('class="evidence-loading-caption"');
    expect(html).toContain('Loading enclosures…');
  });

  it('escapes the loading copy in both variants', () => {
    const unsafe = '<script>alert(1)</script>';
    expect(evidenceLoading(unsafe)).not.toContain('<script>');
    expect(evidenceLoading(unsafe, { mark: true })).not.toContain('<script>');
  });
});
