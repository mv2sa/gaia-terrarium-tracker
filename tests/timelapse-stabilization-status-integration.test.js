'use strict';

// Integration coverage for the stabilization status layer. The status module is included in the
// stabilization coverage surface but is not exercised by the runner/output/robustness suites, so
// this suite drives it end to end: the pure projection/sanitize helpers plus executePrepareRenderFrames
// wired to staged-frame and runner collaborators, including every cleanup and fallback branch.

const {
  ALLOWED_BYPASS_REASONS,
  sanitizeStabilization,
  parseStabilizeOption,
  assertMatchingFrames,
  projectStabilization,
  sanitizeStabilizeProgress,
  executePrepareRenderFrames
} = require('../lib/timelapse-stabilization-status');

const PROGRESS_NEUTRAL = { phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' };
const tPaths = { terrariumId: 'arbitrary-enclosure-99' };

describe('Timelapse stabilization status integration', () => {
  test('sanitizeStabilization handles off, non-object, aligned, bypassed, and unknown shapes', () => {
    expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 10, retainedArea: 0.9 }, false))
      .toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
    expect(sanitizeStabilization({ status: 'off' }, true))
      .toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });

    for (const bad of [null, 'invalid', 123]) {
      expect(sanitizeStabilization(bad, true)).toEqual({ status: 'bypassed', reason: 'worker_failed' });
    }

    expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 5, retainedArea: 0.88 }, true))
      .toEqual({ status: 'aligned', alignedFrames: 5, retainedArea: 0.88 });
    expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 5, retainedArea: 1.5 }, true))
      .toEqual({ status: 'aligned', alignedFrames: 5 });
    expect(sanitizeStabilization({ status: 'aligned', alignedFrames: -1, retainedArea: 0.9 }, true))
      .toEqual({ status: 'aligned', retainedArea: 0.9 });
    expect(sanitizeStabilization({ status: 'aligned', alignedFrames: '5', retainedArea: -0.1 }, true))
      .toEqual({ status: 'aligned' });
    expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 0, retainedArea: Infinity }, true))
      .toEqual({ status: 'aligned', alignedFrames: 0 });

    for (const reason of ALLOWED_BYPASS_REASONS) {
      expect(sanitizeStabilization({ status: 'bypassed', reason }, true)).toEqual({ status: 'bypassed', reason });
    }
    expect(sanitizeStabilization({ status: 'bypassed', reason: 'runner_busy', alignedFrames: 4, retainedArea: 0.95 }, true))
      .toEqual({ status: 'bypassed', reason: 'runner_busy', alignedFrames: 4, retainedArea: 0.95 });
    expect(sanitizeStabilization({ status: 'bypassed', reason: 'runner_busy', alignedFrames: -5, retainedArea: 2 }, true))
      .toEqual({ status: 'bypassed', reason: 'runner_busy' });
    expect(sanitizeStabilization({ status: 'bypassed', reason: 'unknown_vendor_code' }, true))
      .toEqual({ status: 'bypassed', reason: 'worker_failed' });
    expect(sanitizeStabilization({ status: 'bypassed', reason: 999 }, true))
      .toEqual({ status: 'bypassed', reason: 'worker_failed' });

    expect(sanitizeStabilization({ status: 'unrecognized_status' }, true))
      .toEqual({ status: 'bypassed', reason: 'worker_failed' });
  });

  test('parseStabilizeOption defaults, accepts, and rejects', () => {
    expect(parseStabilizeOption(null)).toEqual({ ok: true, stabilize: true });
    expect(parseStabilizeOption({})).toEqual({ ok: true, stabilize: true });
    expect(parseStabilizeOption({ stabilize: true })).toEqual({ ok: true, stabilize: true });
    expect(parseStabilizeOption({ stabilize: 'true' })).toEqual({ ok: true, stabilize: true });
    expect(parseStabilizeOption({ stabilize: false })).toEqual({ ok: true, stabilize: false });
    expect(parseStabilizeOption({ stabilize: 'false' })).toEqual({ ok: true, stabilize: false });

    for (const bad of ['yes', 1, 0, null, {}, []]) {
      expect(parseStabilizeOption({ stabilize: bad })).toEqual({ ok: false });
    }
  });

  test('assertMatchingFrames is a no-op when frames exist and coded when empty', () => {
    expect(() => assertMatchingFrames(['/1.jpg'])).not.toThrow();

    let caught;
    try {
      assertMatchingFrames([]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('TIMELAPSE_NO_MATCHING_FRAMES');
    expect(caught.message).toContain('No camera photos were found');
  });

  test('projectStabilization projects rendering, clears stale state, and returns matching identity', () => {
    expect(projectStabilization({ status: 'rendering', stabilize: true })).toEqual({ status: 'pending' });
    expect(projectStabilization({ status: 'rendering', stabilize: false }))
      .toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });

    const stats = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
    const identity = `/v.mp4:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;

    const errState = { status: 'error', stabilization: { status: 'aligned' }, stabilizationVideoIdentity: 'id' };
    expect(projectStabilization(errState, '/v.mp4', true, stats)).toBeNull();
    expect(errState.stabilization).toBeNull();
    expect(errState.stabilizationVideoIdentity).toBeNull();

    const cancelState = { status: 'idle', action: 'Generation cancelled.', stabilization: { status: 'aligned' } };
    expect(projectStabilization(cancelState, '/v.mp4', true, stats)).toBeNull();
    expect(cancelState.stabilization).toBeNull();

    const missingState = { status: 'idle', stabilization: { status: 'aligned' }, stabilizationVideoIdentity: identity };
    expect(projectStabilization(missingState, '/v.mp4', false, null)).toBeNull();
    expect(missingState.stabilization).toBeNull();

    const mismatchState = { status: 'idle', stabilization: { status: 'aligned' }, stabilizationVideoIdentity: identity };
    expect(projectStabilization(mismatchState, '/v.mp4', true, { ...stats, size: 999 })).toBeNull();
    expect(mismatchState.stabilization).toBeNull();
    expect(mismatchState.stabilizationVideoIdentity).toBeNull();

    const matchStab = { status: 'aligned', alignedFrames: 2, retainedArea: 0.95 };
    const matchState = { status: 'idle', stabilization: matchStab, stabilizationVideoIdentity: identity };
    expect(projectStabilization(matchState, '/v.mp4', true, stats)).toBe(matchStab);
  });

  test('sanitizeStabilizeProgress neutralizes invalid values and clamps valid ones', () => {
    for (const bad of [NaN, Infinity, -10, null, 'invalid']) {
      expect(sanitizeStabilizeProgress(bad)).toEqual(PROGRESS_NEUTRAL);
    }
    for (const bad of [{ pct: NaN }, { pct: -Infinity }, { pct: -5 }, { pct: 'garbage' }]) {
      expect(sanitizeStabilizeProgress(bad)).toEqual(PROGRESS_NEUTRAL);
    }

    expect(sanitizeStabilizeProgress(0).pct).toBe(5);
    expect(sanitizeStabilizeProgress(20).pct).toBe(20);
    expect(sanitizeStabilizeProgress(35).pct).toBe(35);
    expect(sanitizeStabilizeProgress(100).pct).toBe(35);
    expect(sanitizeStabilizeProgress({ pct: 150 }).pct).toBe(35);
  });

  describe('executePrepareRenderFrames integration', () => {
    const select = (photos = ['/1.jpg']) => async () => ({ photos, quality: {}, frameDuration: 0.1 });
    const stage = (photos = ['/stage/1.jpg'], cleanup = jest.fn()) => async () => ({ photos, cleanup });

    test('bypasses the runner when options.stabilize is false', async () => {
      const stagedCleanup = jest.fn();
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: false },
        selectRenderFrames: select(),
        stageFrames: stage(['/stage/1.jpg'], stagedCleanup),
        stabilizeStagedFrames: jest.fn()
      });

      expect(res.stabilization).toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
      await res.cleanup();
      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('returns worker_unavailable when no runner is provided', async () => {
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: select(),
        stageFrames: stage()
      });

      expect(res.stabilization).toEqual({
        status: 'bypassed',
        reason: 'worker_unavailable',
        alignedFrames: 0,
        retainedArea: 1
      });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
    });

    test('defaults options and forwards sanitized progress', async () => {
      const onProgress = jest.fn();
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true, onProgress },
        selectRenderFrames: select(),
        stageFrames: stage(),
        stabilizeStagedFrames: async (staged, opts) => {
          opts.onProgress({ pct: 25 });
          return { encodingPhotos: staged.photos, stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 } };
        }
      });
      expect(onProgress).toHaveBeenCalledWith({ phase: 'stabilizing', pct: 25, action: 'Stabilizing camera frames…' });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
    });

    test('defaults the whole options object when it is omitted', async () => {
      const res = await executePrepareRenderFrames({
        tPaths,
        selectRenderFrames: select(),
        stageFrames: stage(),
        stabilizeStagedFrames: async staged => ({
          encodingPhotos: staged.photos,
          stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 }
        })
      });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
    });

    test('rejects malformed runner results and awaits staged cleanup', async () => {
      for (const badReturn of [undefined, null, 'string', []]) {
        const stagedCleanup = jest.fn();
        await expect(executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: select(),
          stageFrames: stage(['/stage/1.jpg'], stagedCleanup),
          stabilizeStagedFrames: async () => badReturn
        })).rejects.toThrow('Invalid stabilization result');
        expect(stagedCleanup).toHaveBeenCalled();
      }
    });

    test('unexpected runner error rethrows and preserves cleanup retry and code semantics', async () => {
      const workerError = new Error('Runner crashed');
      const stagedCleanup = jest.fn();
      await expect(executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: select(),
        stageFrames: stage(['/stage/1.jpg'], stagedCleanup),
        stabilizeStagedFrames: async () => { throw workerError; }
      })).rejects.toThrow(workerError);
      expect(stagedCleanup).toHaveBeenCalledTimes(1);

      const cleanupErr = Object.assign(new Error('rm failed'), { code: 'TIMELAPSE_STAGING_SPACE' });
      const throwingCleanup = jest.fn(async () => { throw cleanupErr; });
      const plainErr = new Error('worker failed');
      let caught;
      try {
        await executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: select(),
          stageFrames: stage(['/stage/1.jpg'], throwingCleanup),
          stabilizeStagedFrames: async () => { throw plainErr; }
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBe(plainErr);
      expect(caught.cleanup).toBe(throwingCleanup);
      expect(caught.code).toBe('TIMELAPSE_STAGING_SPACE');

      const codedErr = Object.assign(new Error('aborted'), { code: 'TIMELAPSE_CANCELLED' });
      try {
        await executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: select(),
          stageFrames: stage(['/stage/1.jpg'], throwingCleanup),
          stabilizeStagedFrames: async () => { throw codedErr; }
        });
      } catch (err) {
        caught = err;
      }
      expect(caught.code).toBe('TIMELAPSE_CANCELLED');
      expect(caught.cleanup).toBe(throwingCleanup);
    });

    test('handles runner error when staged cleanup is not a function', async () => {
      const runnerErr = new Error('runner fail');
      await expect(executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: select(),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'] }),
        stabilizeStagedFrames: async () => { throw runnerErr; }
      })).rejects.toThrow(runnerErr);
    });

    test('bypassed result with derived photos falls back to staged photos and preserves reason', async () => {
      const runnerCleanup = jest.fn();
      const stagedCleanup = jest.fn();
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: select(),
        stageFrames: stage(['/stage/1.jpg'], stagedCleanup),
        stabilizeStagedFrames: async () => ({
          encodingPhotos: ['/derived/1.jpg'],
          stabilization: { status: 'bypassed', reason: 'crop_budget_exceeded' },
          cleanup: runnerCleanup,
          verifyEncodingPhotos: async () => { throw new Error('unused derived frames'); }
        })
      });

      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
      expect(res.verifyEncodingPhotos).toBeUndefined();
      expect(res.stabilization).toEqual({
        status: 'bypassed',
        reason: 'crop_budget_exceeded',
        alignedFrames: 0,
        retainedArea: 1
      });

      await res.cleanup();
      expect(runnerCleanup).toHaveBeenCalledTimes(1);
      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('aligned result with invalid encodingPhotos falls back to bypassed worker_failed', async () => {
      const badEncodings = [undefined, null, 'not-an-array', ['/only-one.jpg'], ['/1.jpg', '']];
      for (const badEncoding of badEncodings) {
        const res = await executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: select(['/1.jpg', '/2.jpg']),
          stageFrames: stage(['/stage/1.jpg', '/stage/2.jpg']),
          stabilizeStagedFrames: async () => ({
            encodingPhotos: badEncoding,
            stabilization: { status: 'aligned', alignedFrames: 2, retainedArea: 0.95 },
            verifyEncodingPhotos: async () => { throw new Error('unused derived frames'); }
          })
        });

        expect(res.encodingPhotos).toEqual(['/stage/1.jpg', '/stage/2.jpg']);
        expect(res.verifyEncodingPhotos).toBeUndefined();
        expect(res.stabilization).toEqual({
          status: 'bypassed',
          reason: 'worker_failed',
          alignedFrames: 0,
          retainedArea: 1
        });
      }
    });

    test('valid aligned result uses derived photos and calls both cleanups', async () => {
      const runnerCleanup = jest.fn();
      const stagedCleanup = jest.fn();
      const verifyEncodingPhotos = jest.fn();
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: select(['/1.jpg', '/2.jpg']),
        stageFrames: stage(['/stage/1.jpg', '/stage/2.jpg'], stagedCleanup),
        stabilizeStagedFrames: async () => ({
          encodingPhotos: ['/derived/1.jpg', '/derived/2.jpg'],
          stabilization: { status: 'aligned', alignedFrames: 2, retainedArea: 0.92 },
          cleanup: runnerCleanup,
          verifyEncodingPhotos
        })
      });

      expect(res.encodingPhotos).toEqual(['/derived/1.jpg', '/derived/2.jpg']);
      expect(res.stabilization).toEqual({ status: 'aligned', alignedFrames: 2, retainedArea: 0.92 });
      expect(res.verifyEncodingPhotos).toBe(verifyEncodingPhotos);

      await res.cleanup();
      expect(runnerCleanup).toHaveBeenCalledTimes(1);
      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('retains verification for a legitimate original-snapshot fallback', async () => {
      const verifyEncodingPhotos = jest.fn();
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: select(),
        stageFrames: stage(),
        stabilizeStagedFrames: async () => ({
          encodingPhotos: ['/stage/1.jpg'],
          stabilization: { status: 'bypassed', reason: 'unsupported_frames' },
          verifyEncodingPhotos
        })
      });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
      expect(res.verifyEncodingPhotos).toBe(verifyEncodingPhotos);
    });

    test('cleanup resolves when runner and staged cleanups are absent', async () => {
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: select(),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'] }),
        stabilizeStagedFrames: async () => ({
          encodingPhotos: ['/stage/1.jpg'],
          stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 }
        })
      });
      await expect(res.cleanup()).resolves.toBeUndefined();
    });
  });
});
