import { expect, it } from 'vitest';
import { photoCaption } from '../../public/app/domain/photo-caption.js';
const options = { locale: 'en-US', timeZone: 'UTC' };
const capturedAt = '2026-09-06T14:05:09Z';
function render(input, config = options) { const result = photoCaption(input, config); document.body.innerHTML = result.html; return result; }

it('renders a compact local date/time hierarchy with full accessible timestamp and unmodified datetime', () => {
  const result = render({ capturedAt });
  expect(document.querySelector('.photo-caption-date').textContent).toContain('Sep 6, 2026');
  expect(document.querySelector('.photo-caption-clock').textContent).toBe('2:05 PM');
  expect(document.querySelector('time').getAttribute('datetime')).toBe(capturedAt);
  expect(document.querySelector('.photo-caption-date').hasAttribute('title')).toBe(false);
  expect(document.querySelector('time .visually-hidden').textContent).toContain('September 6, 2026');
  expect(result.accessible).toContain('2:05:09 PM');
  expect(document.body.textContent).toContain('Captured · UTC');
  expect(document.body.textContent).not.toContain('Camera frame');
});
it('converts explicit offsets to the display timezone without changing raw timestamps', () => {
  render({ capturedAt: '2026-09-06T23:05:09-07:00' });
  expect(document.querySelector('.photo-caption-date').textContent).toContain('Sep 7, 2026');
  expect(document.querySelector('.photo-caption-clock').textContent).toBe('6:05 AM');
  expect(document.querySelector('time').getAttribute('datetime')).toBe('2026-09-06T23:05:09-07:00');
});
it.each([null, undefined, '', 'invalid', '2026-02-30T12:00:00Z', '2026-09-06', 0])('keeps capture time unavailable for %s, never substitutes upload time', capturedAt => {
  const result = render({ capturedAt, uploadedAt: '2026-09-07T09:30:00Z', upload: true });
  expect(document.querySelector('.photo-caption-date').textContent).toBe('Capture time unavailable');
  expect(document.body.textContent).toContain('Needs timestamp review');
  expect(document.body.textContent).toContain('Uploaded Sep 7, 2026');
  expect(result.accessible).toContain('Upload');
  expect(document.querySelectorAll('time')).toHaveLength(1);
});
it('keeps missing upload time distinct', () => {
  const result = render({ capturedAt, upload: true });
  expect(document.body.textContent).toContain('Upload time unavailable');
  expect(result.accessible).toContain('Upload');
});
it('keeps native titles out of the caption and timestamps free of tooltip tab stops', () => {
  render({ capturedAt, uploadedAt: '2026-09-07T09:30:00Z', upload: true });

  // No native title survives anywhere in the caption.
  expect(document.querySelectorAll('[title]')).toHaveLength(0);

  // Capture and upload timestamps keep their machine-readable instant and full accessible text
  // instead of becoming tab stops for a seconds-only tooltip; the timezone they would repeat is
  // already visible in the provenance/upload lines.
  const times = [...document.querySelectorAll('time')];
  expect(times).toHaveLength(2);
  for (const time of times) {
    expect(time.hasAttribute('data-tooltip')).toBe(false);
    expect(time.hasAttribute('tabindex')).toBe(false);
    expect(time.querySelector('.visually-hidden').textContent).toMatch(/^(Captured|Uploaded) /);
  }
});
it('does not surface a supplied filename in the caption or its accessible text', () => {
  // The filename tooltip branch was removed as unreachable; no served item carries a filename, so
  // even a supplied one must reach neither the rendered caption nor the announced string.
  const filename = 'uploaded_synthetic.jpg';
  const result = render({ capturedAt, uploadedAt: '2026-09-07T09:30:00Z', upload: true, filename });
  expect(result.html).not.toContain(filename);
  expect(result.accessible).not.toContain(filename);
  expect(document.querySelector('.photo-caption-filename')).toBeNull();
  expect(document.body.textContent).not.toContain('uploaded_synthetic');
});
it('does not claim a recorded timezone for an unzoned capture', () => {
  const result = render({ capturedAt: '2026-09-06T14:05:09' }, { locale: 'en-US' });
  expect(document.body.textContent).toContain('Timezone not recorded');
  expect(result.accessible).toContain('timezone not recorded');
});

it.each([capturedAt, '2026-09-06T14:05:09'])('labels filesystem time File modified without promoting it to capture time: %s', sourceTime => {
  const input = { sourceTime, sourceBasis: 'filesystem_mtime', sourcePrecision: 'second' };
  const result = render(input);
  expect(document.querySelector('.photo-caption-date').textContent).toBe('Capture time unavailable');
  expect(document.body.textContent).toContain('Needs timestamp review');
  expect(document.body.textContent).toContain('File modified ·');
  expect(result.accessible).toContain('File modified ·');
  expect(result.accessible).not.toMatch(/not capture time|Captured/);
  expect(document.querySelector('time')).toBeNull();
  expect(input).toEqual({ sourceTime, sourceBasis: 'filesystem_mtime', sourcePrecision: 'second' });
  if (!sourceTime.endsWith('Z')) expect(result.accessible).toContain('timezone not recorded');
});

it('keeps an explicit capture datetime separate from shortened filesystem provenance', () => {
  const result = render({ capturedAt, sourceTime: '2026-09-07T09:30:00Z', sourceBasis: 'filesystem_mtime' });
  expect(document.querySelector('time').getAttribute('datetime')).toBe(capturedAt);
  expect(result.accessible).toContain('Captured ');
  expect(result.accessible).toContain('File modified ·');
  expect(result.accessible).not.toContain('not capture time');
});
