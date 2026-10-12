'use strict';

const {
  PATH_FIELD_NAMES,
  isPathFieldPath,
  replacementForPath,
  collectStringValueEdits,
  correctLegacyJsonPaths
} = require('../lib/legacy-path-correction');

describe('legacy-path-correction', () => {
  const rewrites = [{ from: '/old/timelapse', to: '/data/timelapse' }];

  test('recognizes only known path field names', () => {
    expect(PATH_FIELD_NAMES.has('image')).toBe(true);
    expect(isPathFieldPath(['observation', 'image'])).toBe(true);
    expect(isPathFieldPath(['observation', 'notes'])).toBe(false);
    expect(isPathFieldPath(null)).toBe(false);
    expect(isPathFieldPath([])).toBe(false);
  });

  test('computes replacements only for exact path prefixes', () => {
    expect(replacementForPath('/old/timelapse/2026/a.jpg', rewrites)).toBe('/data/timelapse/2026/a.jpg');
    expect(replacementForPath('/old/timelapse', rewrites)).toBe('/data/timelapse');
    expect(replacementForPath('/old/timelapse-other/a.jpg', rewrites)).toBeNull();
    expect(replacementForPath(123, rewrites)).toBeNull();
    expect(replacementForPath('/old/timelapse/a.jpg')).toBeNull();
    expect(replacementForPath('/old/timelapse/a.jpg', [{ from: '/old/timelapse' }])).toBeNull();
  });

  test('rewrites only known JSON string value fields and preserves prose', () => {
    const source = JSON.stringify({
      image: '/old/timelapse/2026/07/05/cam.jpg',
      observation: {
        narrative: 'Do not rewrite prose mentioning /old/timelapse/2026/07/05/cam.jpg',
        path: '/old/timelapse/report/path.jpg'
      },
      nested: [{ photo_of_the_month_path: '/old/timelapse/best.jpg' }],
      unknown_path_like: '/old/timelapse/should-not-change.jpg'
    }, null, 2);
    const result = correctLegacyJsonPaths(source, rewrites);
    expect(result.parseErrors).toEqual([]);
    expect(result.corrections.map(item => item.path)).toEqual([
      'image',
      'observation.path',
      'nested.0.photo_of_the_month_path'
    ]);
    const parsed = JSON.parse(result.text);
    expect(parsed.image).toBe('/data/timelapse/2026/07/05/cam.jpg');
    expect(parsed.observation.path).toBe('/data/timelapse/report/path.jpg');
    expect(parsed.nested[0].photo_of_the_month_path).toBe('/data/timelapse/best.jpg');
    expect(parsed.observation.narrative).toContain('/old/timelapse/2026/07/05/cam.jpg');
    expect(parsed.unknown_path_like).toBe('/old/timelapse/should-not-change.jpg');
  });

  test('returns original text for invalid JSON without throwing', () => {
    const result = correctLegacyJsonPaths('{bad json', rewrites);
    expect(result.text).toBe('{bad json');
    expect(result.corrections).toEqual([]);
    expect(result.parseErrors.length).toBeGreaterThan(0);
  });

  test('handles blank input and no-op rewrites', () => {
    expect(() => collectStringValueEdits(null, rewrites, [], [])).not.toThrow();
    expect(correctLegacyJsonPaths('', rewrites)).toMatchObject({ text: '', corrections: [] });
    expect(correctLegacyJsonPaths('{}').text).toBe('{}');
    const unchanged = correctLegacyJsonPaths('{"image":"/new/path.jpg"}', rewrites);
    expect(unchanged.text).toBe('{"image":"/new/path.jpg"}');
    expect(unchanged.corrections).toEqual([]);
  });
});
