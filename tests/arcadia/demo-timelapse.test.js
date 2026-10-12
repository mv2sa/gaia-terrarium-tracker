'use strict';

jest.mock('../../lib/arcadia/asset-resolver', () => {
  const real = jest.requireActual('../../lib/arcadia/asset-resolver');
  return {
    ...real,
    resolveDemoAsset: jest.fn(real.resolveDemoAsset)
  };
});

const { resolveDemoAsset } = require('../../lib/arcadia/asset-resolver');
const {
  TIMELAPSE_CLIP_ASSET_ID,
  TIMELAPSE_POSTER_ASSET_ID,
  DEMO_VIDEO_URL,
  demoTimelapseClipReference,
  demoTimelapsePosterReference,
  buildDemoRenderState,
  resolveDemoTimelapseClipStats
} = require('../../lib/arcadia/demo-timelapse');

describe('lib/arcadia/demo-timelapse', () => {
  afterEach(() => {
    resolveDemoAsset.mockClear();
  });

  test('demoTimelapseClipReference/demoTimelapsePosterReference build demo:// URLs for the expected asset ids', () => {
    expect(demoTimelapseClipReference()).toBe(`demo://assets/${TIMELAPSE_CLIP_ASSET_ID}`);
    expect(demoTimelapsePosterReference()).toBe(`demo://assets/${TIMELAPSE_POSTER_ASSET_ID}`);
  });

  describe('buildDemoRenderState', () => {
    test('returns a fully-idle, always-succeeded render state pointing at the committed clip/poster', () => {
      const dateFactory = () => new Date('2026-04-01T00:00:00.000Z');
      const state = buildDemoRenderState({ dateFactory });
      expect(state).toEqual({
        status: 'idle',
        error: null,
        videoUrl: DEMO_VIDEO_URL,
        outputPath: demoTimelapseClipReference(),
        posterUrl: demoTimelapsePosterReference(),
        downscaleHd: false,
        darkEnabled: true,
        blurEnabled: true,
        fogEnabled: true,
        lastCompleted: '2026-04-01T00:00:00.000Z'
      });
    });

    test('never reports an error or an in-progress/queued status', () => {
      const state = buildDemoRenderState({ dateFactory: () => new Date() });
      expect(state.error).toBeNull();
      expect(state.status).toBe('idle');
    });

    test('scopes the committed video URL when a demo terrarium id is supplied', () => {
      expect(buildDemoRenderState({ terrariumId: 'demo-arcadia' }).videoUrl)
        .toBe('/timelapse.mp4?terrarium=demo-arcadia');
    });

    test('uses the real Date-based default dateFactory when none is injected', () => {
      const state = buildDemoRenderState();
      expect(typeof state.lastCompleted).toBe('string');
      expect(new Date(state.lastCompleted).toString()).not.toBe('Invalid Date');
    });

    test('called with no options object at all', () => {
      expect(() => buildDemoRenderState()).not.toThrow();
    });
  });

  describe('resolveDemoTimelapseClipStats', () => {
    test('returns exists:true with mtime/size when the committed clip resolves successfully', () => {
      const statImpl = jest.fn(() => ({ mtime: new Date('2026-01-01T00:00:00.000Z'), size: 12345 }));
      const result = resolveDemoTimelapseClipStats({ statImpl });
      expect(result.exists).toBe(true);
      expect(result.stats).toEqual({ mtime: new Date('2026-01-01T00:00:00.000Z'), size: 12345 });
      expect(statImpl).toHaveBeenCalled();
    });

    test('returns exists:false when the asset resolver reports the reference is not ok', () => {
      resolveDemoAsset.mockReturnValueOnce({ ok: false, reason: 'unknown_asset_id', id: TIMELAPSE_CLIP_ASSET_ID });
      const statImpl = jest.fn();
      const result = resolveDemoTimelapseClipStats({ statImpl });
      expect(result).toEqual({ exists: false, stats: null });
      expect(statImpl).not.toHaveBeenCalled();
    });

    test('returns exists:false when statImpl throws (e.g. the file disappeared after resolution)', () => {
      const statImpl = jest.fn(() => { throw new Error('ENOENT'); });
      const result = resolveDemoTimelapseClipStats({ statImpl });
      expect(result).toEqual({ exists: false, stats: null });
    });

    test('uses the real fs.statSync default when no statImpl is injected, against the real committed asset', () => {
      const result = resolveDemoTimelapseClipStats();
      expect(result.exists).toBe(true);
      expect(result.stats.size).toBeGreaterThan(0);
    });

    test('called with no options object at all behaves the same as the real-default case', () => {
      expect(() => resolveDemoTimelapseClipStats()).not.toThrow();
    });
  });
});
