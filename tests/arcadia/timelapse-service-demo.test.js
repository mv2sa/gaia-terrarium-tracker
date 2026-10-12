'use strict';

// Focused, dedicated tests for the Arcadia demo:// short-circuit behavior added to
// lib/services/timelapse.js (normalizeTimelapseImagePath, timelapseImageUrl).
// A demo:// asset reference never exists as a real file under
// timelapseDir, so every filesystem-existence/path-resolution helper needs its own explicit
// short-circuit -- these tests exist to pin that behavior down precisely, distinct from the
// service's much larger pre-existing (non-demo) test coverage elsewhere in the suite.
const { createTimelapseService } = require('../../lib/services/timelapse');

function makeService(overrides = {}) {
  return createTimelapseService({
    fs: { existsSync: jest.fn(() => false), readdirSync: jest.fn(() => []), readFileSync: jest.fn(() => '') },
    path: require('path'),
    timelapseDir: '/real/timelapse',
    legacyTimelapseDirs: [],
    skippedTimelapseImageCache: new Map(),
    renderStates: new Map(),
    isWithinPath: () => true,
    observationJsonlPath: jest.fn(),
    getTerrariumPaths: jest.fn(() => ({ observationsDir: '/demo/observations' })),
    pathInsideDir: () => true,
    resolveTerrarium: (id) => ({ id }),
    getTerrariumTimelapseOutputDir: () => '/real/timelapse/primary',
    getTerrariumTimelapseVideoPath: () => '/real/timelapse/primary/timelapse.mp4',
    getTerrariumTimelapseVideoUrl: () => '/timelapse/primary/timelapse.mp4',
    logger: { log: jest.fn(), error: jest.fn(), warn: jest.fn() },
    ...overrides
  });
}

describe('lib/services/timelapse.js Arcadia demo:// short-circuits', () => {
  describe('normalizeTimelapseImagePath', () => {
    test('a demo:// reference is returned unchanged, never resolved against the real filesystem', () => {
      const fs = { existsSync: jest.fn(() => { throw new Error('fs.existsSync must never be called for a demo:// reference'); }) };
      const service = makeService({ fs });
      const result = service.normalizeTimelapseImagePath('demo://assets/arcadia-overview-day');
      expect(result).toBe('demo://assets/arcadia-overview-day');
    });

    test('a real path is still resolved normally (unaffected by the demo short-circuit)', () => {
      const fs = { existsSync: jest.fn(() => true) };
      const service = makeService({ fs });
      const result = service.normalizeTimelapseImagePath('/real/timelapse/photo.jpg');
      expect(result).toBe(require('path').resolve('/real/timelapse/photo.jpg'));
    });
  });

  describe('timelapseImageUrl', () => {
    test('a demo:// reference resolves to the demo-asset route URL, not a real relative timelapse path', () => {
      const service = makeService();
      const url = service.timelapseImageUrl('demo://assets/arcadia-overview-night');
      expect(url).toBe('/api/images/timelapse/demo-asset/arcadia-overview-night');
    });

    test('a real path still resolves to the normal encoded relative-path URL', () => {
      const fs = { existsSync: jest.fn(() => true) };
      const service = makeService({ fs, timelapseDir: '/real/timelapse' });
      const url = service.timelapseImageUrl('/real/timelapse/2026-06-18/photo.jpg');
      expect(url).toContain('/api/images/timelapse/');
      expect(url).not.toContain('demo-asset');
      expect(service.timelapseImageUrl(
        '/real/timelapse/2026-06-18/photo.jpg',
        'arbitrary enclosure'
      )).toContain('?terrarium=arbitrary%20enclosure');
    });
  });

});
