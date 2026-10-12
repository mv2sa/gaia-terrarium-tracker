'use strict';

const {
  ALLOWED_BYPASS_REASONS,
  sanitizeStabilization,
  parseStabilizeOption,
  assertMatchingFrames,
  projectStabilization,
  projectCoverage,
  videoArtifactIdentity,
  sanitizeStabilizeProgress,
  executePrepareRenderFrames
} = require('../lib/timelapse-stabilization-status');

describe('lib/timelapse-stabilization-status.js unit contract', () => {
  const tPaths = { terrariumId: 'arbitrary-enclosure-99' };

  describe('ALLOWED_BYPASS_REASONS', () => {
    test('contains expected standard bypass reasons', () => {
      expect(ALLOWED_BYPASS_REASONS.has('unsupported_frames')).toBe(true);
      expect(ALLOWED_BYPASS_REASONS.has('crop_budget_exceeded')).toBe(true);
      expect(ALLOWED_BYPASS_REASONS.has('runner_busy')).toBe(true);
      expect(ALLOWED_BYPASS_REASONS.has('timed_out')).toBe(true);
      expect(ALLOWED_BYPASS_REASONS.has('worker_unavailable')).toBe(true);
      expect(ALLOWED_BYPASS_REASONS.has('worker_failed')).toBe(true);
      expect(ALLOWED_BYPASS_REASONS.has('budget_exceeded')).toBe(true);
      expect(ALLOWED_BYPASS_REASONS.size).toBe(7);
    });
  });

  describe('sanitizeStabilization', () => {
    test('returns off with coded 0/1 metrics when isStabilize is false or status is off', () => {
      expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 10, retainedArea: 0.9 }, false))
        .toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
      expect(sanitizeStabilization({ status: 'off' }, true))
        .toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
    });

    test('returns bypassed worker_failed with omitted metrics for null or non-object result', () => {
      expect(sanitizeStabilization(null, true))
        .toEqual({ status: 'bypassed', reason: 'worker_failed' });
      expect(sanitizeStabilization('invalid', true))
        .toEqual({ status: 'bypassed', reason: 'worker_failed' });
      expect(sanitizeStabilization(123, true))
        .toEqual({ status: 'bypassed', reason: 'worker_failed' });
    });

    test('sanitizes aligned status: includes valid metrics, omits invalid or missing metrics', () => {
      // Both valid
      expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 5, retainedArea: 0.88 }, true))
        .toEqual({ status: 'aligned', alignedFrames: 5, retainedArea: 0.88 });

      // Valid alignedFrames, invalid retainedArea -> retainedArea omitted
      expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 5, retainedArea: 1.5 }, true))
        .toEqual({ status: 'aligned', alignedFrames: 5 });

      // Invalid alignedFrames, valid retainedArea -> alignedFrames omitted
      expect(sanitizeStabilization({ status: 'aligned', alignedFrames: -1, retainedArea: 0.9 }, true))
        .toEqual({ status: 'aligned', retainedArea: 0.9 });

      // Non-integer alignedFrames, negative retainedArea -> both omitted
      expect(sanitizeStabilization({ status: 'aligned', alignedFrames: '5', retainedArea: -0.1 }, true))
        .toEqual({ status: 'aligned' });

      // Non-finite retainedArea -> omitted
      expect(sanitizeStabilization({ status: 'aligned', alignedFrames: 0, retainedArea: Infinity }, true))
        .toEqual({ status: 'aligned', alignedFrames: 0 });
    });

    test('sanitizes bypassed status: allowlisted reasons preserved, unknown reasons map to worker_failed, invalid metrics omitted', () => {
      for (const reason of ALLOWED_BYPASS_REASONS) {
        expect(sanitizeStabilization({ status: 'bypassed', reason }, true))
          .toEqual({ status: 'bypassed', reason });
      }

      // Valid metrics preserved on bypassed
      expect(sanitizeStabilization({ status: 'bypassed', reason: 'runner_busy', alignedFrames: 4, retainedArea: 0.95 }, true))
        .toEqual({ status: 'bypassed', reason: 'runner_busy', alignedFrames: 4, retainedArea: 0.95 });

      // Invalid metrics omitted on bypassed
      expect(sanitizeStabilization({ status: 'bypassed', reason: 'runner_busy', alignedFrames: -5, retainedArea: 2.0 }, true))
        .toEqual({ status: 'bypassed', reason: 'runner_busy' });

      // Unknown reason becomes worker_failed with omitted metrics
      expect(sanitizeStabilization({ status: 'bypassed', reason: 'unknown_vendor_code' }, true))
        .toEqual({ status: 'bypassed', reason: 'worker_failed' });
      expect(sanitizeStabilization({ status: 'bypassed', reason: 999 }, true))
        .toEqual({ status: 'bypassed', reason: 'worker_failed' });
    });

    test('sanitizes unknown status to bypassed worker_failed with omitted metrics', () => {
      expect(sanitizeStabilization({ status: 'unrecognized_status' }, true))
        .toEqual({ status: 'bypassed', reason: 'worker_failed' });
    });
  });

  describe('parseStabilizeOption', () => {
    test('defaults to true when body is missing or stabilize property is absent', () => {
      expect(parseStabilizeOption(null)).toEqual({ ok: true, stabilize: true });
      expect(parseStabilizeOption({})).toEqual({ ok: true, stabilize: true });
    });

    test('accepts boolean and string true', () => {
      expect(parseStabilizeOption({ stabilize: true })).toEqual({ ok: true, stabilize: true });
      expect(parseStabilizeOption({ stabilize: 'true' })).toEqual({ ok: true, stabilize: true });
    });

    test('accepts boolean and string false', () => {
      expect(parseStabilizeOption({ stabilize: false })).toEqual({ ok: true, stabilize: false });
      expect(parseStabilizeOption({ stabilize: 'false' })).toEqual({ ok: true, stabilize: false });
    });

    test('rejects invalid stabilize values with ok: false', () => {
      expect(parseStabilizeOption({ stabilize: 'yes' })).toEqual({ ok: false });
      expect(parseStabilizeOption({ stabilize: 1 })).toEqual({ ok: false });
      expect(parseStabilizeOption({ stabilize: 0 })).toEqual({ ok: false });
      expect(parseStabilizeOption({ stabilize: null })).toEqual({ ok: false });
      expect(parseStabilizeOption({ stabilize: {} })).toEqual({ ok: false });
      expect(parseStabilizeOption({ stabilize: [] })).toEqual({ ok: false });
    });
  });

  describe('projectStabilization', () => {
    test('returns pending or off when status is rendering', () => {
      expect(projectStabilization({ status: 'rendering', stabilize: true }))
        .toEqual({ status: 'pending' });
      expect(projectStabilization({ status: 'rendering', stabilize: false }))
        .toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
    });

    test('returns null and clears state on error status or cancelled action', () => {
      const errState = { status: 'error', stabilization: { status: 'aligned' }, stabilizationVideoIdentity: 'id' };
      expect(projectStabilization(errState, '/v.mp4', true, { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 })).toBeNull();
      expect(errState.stabilization).toBeNull();
      expect(errState.stabilizationVideoIdentity).toBeNull();

      const cancelState = { status: 'idle', action: 'Generation cancelled.', stabilization: { status: 'aligned' } };
      expect(projectStabilization(cancelState, '/v.mp4', true, { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 })).toBeNull();
      expect(cancelState.stabilization).toBeNull();
    });

    test('returns null and clears state when video does not exist or stats missing', () => {
      const state = { status: 'idle', stabilization: { status: 'aligned' }, stabilizationVideoIdentity: '/v.mp4:1:2:3:4:5' };
      expect(projectStabilization(state, '/v.mp4', false, null)).toBeNull();
      expect(state.stabilization).toBeNull();
    });

    test('returns null and clears state on identity mismatch', () => {
      const state = { status: 'idle', stabilization: { status: 'aligned' }, stabilizationVideoIdentity: '/v.mp4:1:2:3:4:5' };
      expect(projectStabilization(state, '/v.mp4', true, { dev: 1, ino: 2, size: 999, mtimeMs: 4, ctimeMs: 5 })).toBeNull();
      expect(state.stabilization).toBeNull();
      expect(state.stabilizationVideoIdentity).toBeNull();
    });

    test('returns stabilization on identity match', () => {
      const stab = { status: 'aligned', alignedFrames: 2, retainedArea: 0.95 };
      const stats = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
      const identity = `/v.mp4:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
      const state = { status: 'idle', stabilization: stab, stabilizationVideoIdentity: identity };
      expect(projectStabilization(state, '/v.mp4', true, stats)).toBe(stab);
    });
  });

  describe('projectCoverage', () => {
    const stats = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
    const coverage = { clock: 'camera_filename_wall_time', encodedFrameCount: 12 };
    const bound = (extra = {}) => ({
      status: 'idle', coverage, coverageVideoIdentity: videoArtifactIdentity('/v.mp4', stats), ...extra
    });

    test('exposes current-job coverage only while rendering', () => {
      expect(projectCoverage({ status: 'rendering', coverage: { encodedFrameCount: null } }))
        .toEqual({ encodedFrameCount: null });
      expect(projectCoverage({ status: 'rendering' })).toBeNull();
    });

    test('returns bound coverage only for the exact published artifact', () => {
      expect(projectCoverage(bound(), '/v.mp4', true, stats)).toBe(coverage);
      expect(projectCoverage(bound({ coverage: null }), '/v.mp4', true, stats)).toBeNull();
    });

    test.each([
      ['error', { status: 'error' }, '/v.mp4', true, stats],
      ['cancelled', { action: 'Generation cancelled.' }, '/v.mp4', true, stats],
      ['deleted', {}, '/v.mp4', false, null],
      ['replaced', {}, '/v.mp4', true, { ...stats, size: 99 }],
      ['different latest output', {}, '/other.mp4', true, stats],
      ['restart (never bound)', { coverageVideoIdentity: null }, '/v.mp4', true, stats]
    ])('returns null and clears state: %s', (_name, extra, videoPath, exists, fileStats) => {
      const state = bound(extra);
      expect(projectCoverage(state, videoPath, exists, fileStats)).toBeNull();
      expect(state.coverage).toBeNull();
      expect(state.coverageVideoIdentity).toBeNull();
    });
  });

  describe('assertMatchingFrames', () => {
    test('is a no-op for a non-empty frame list', () => {
      expect(() => assertMatchingFrames(['/1.jpg'])).not.toThrow();
    });

    test('throws TIMELAPSE_NO_MATCHING_FRAMES for an empty frame list', () => {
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
  });

  describe('sanitizeStabilizeProgress', () => {
    test('sanitizes NaN, Infinity, negative, and invalid values to neutral 20 in 5..35', () => {
      expect(sanitizeStabilizeProgress(NaN)).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress({ pct: NaN })).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress(Infinity)).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress({ pct: -Infinity })).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress(-10)).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress({ pct: -5 })).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress(null)).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress('invalid')).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
      expect(sanitizeStabilizeProgress({ pct: 'garbage' })).toEqual({ phase: 'stabilizing', pct: 20, action: 'Stabilizing camera frames…' });
    });

    test('scales and clamps valid progress numbers into [5, 35]', () => {
      expect(sanitizeStabilizeProgress(0).pct).toBe(5);
      expect(sanitizeStabilizeProgress(20).pct).toBe(20);
      expect(sanitizeStabilizeProgress(35).pct).toBe(35);
      expect(sanitizeStabilizeProgress(100).pct).toBe(35);
      expect(sanitizeStabilizeProgress(150).pct).toBe(35);
    });
  });

  describe('executePrepareRenderFrames', () => {
    test.each([
      [{ stabilize: false }],
      [{ stabilize: true }],
      [{ stabilize: true, aligned: true }]
    ])('explicitly opts into archive availability and tolerates null metadata: %j', async ({ stabilize, aligned }) => {
      const select = jest.fn(async () => ({
        photos: ['/1.jpg'], quality: {},
        coverage: { available: null, excludedRange: null, availabilityReason: 'archive_budget', encodedFrameCount: null }
      }));
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize, mode: 'daily-best' },
        selectRenderFrames: select,
        stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: jest.fn() }),
        stabilizeStagedFrames: aligned ? async () => ({
          encodingPhotos: ['/a/1.jpg'], stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 }
        }) : undefined
      });
      expect(select).toHaveBeenCalledWith(tPaths, expect.objectContaining({
        forEncoding: true, includeArchiveAvailability: true, mode: 'daily-best'
      }));
      expect(res.coverage).toMatchObject({ available: null, excludedRange: null, availabilityReason: 'archive_budget' });
      expect(res.photos).toEqual(['/1.jpg']);
    });

    test('passes selector coverage through off, bypass and aligned branches', async () => {
      const coverage = { clock: 'camera_filename_wall_time', selected: { count: 1 } };
      const base = {
        tPaths,
        selectRenderFrames: async () => ({ photos: ['/1.jpg'], quality: {}, coverage }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: jest.fn() })
      };
      expect((await executePrepareRenderFrames({ ...base, options: { stabilize: false } })).coverage).toBe(coverage);
      expect((await executePrepareRenderFrames({ ...base, options: { stabilize: true } })).coverage).toBe(coverage);
      const aligned = await executePrepareRenderFrames({
        ...base,
        options: { stabilize: true },
        stabilizeStagedFrames: async () => ({
          encodingPhotos: ['/aligned/1.jpg'], stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 }
        })
      });
      expect(aligned.coverage).toBe(coverage);
      expect(aligned.stabilization.status).toBe('aligned');
    });

    test('bypasses runner when options.stabilize is false', async () => {
      const stagedCleanup = jest.fn();
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: false },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'], quality: {}, frameDuration: 0.1 }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: stagedCleanup }),
        stabilizeStagedFrames: jest.fn()
      });

      expect(res.stabilization).toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
      await res.cleanup();
      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('returns worker_unavailable when stabilizeStagedFrames is not a function', async () => {
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'], quality: {} }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: jest.fn() })
      });

      expect(res.stabilization).toEqual({
        status: 'bypassed',
        reason: 'worker_unavailable',
        alignedFrames: 0,
        retainedArea: 1
      });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
    });

    test('defaults options to empty object when omitted', async () => {
      const res = await executePrepareRenderFrames({
        tPaths,
        selectRenderFrames: async () => ({ photos: ['/1.jpg'], quality: {} }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: jest.fn() }),
        stabilizeStagedFrames: async staged => ({
          encodingPhotos: staged.photos,
          stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 }
        })
      });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
    });

    test('forwards sanitized progress to options.onProgress', async () => {
      const onProgress = jest.fn();
      await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true, onProgress },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'] }),
        stabilizeStagedFrames: async (staged, opts) => {
          opts.onProgress({ pct: 25 });
          return {
            encodingPhotos: staged.photos,
            stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 1 }
          };
        }
      });
      expect(onProgress).toHaveBeenCalledWith({
        phase: 'stabilizing',
        pct: 25,
        action: 'Stabilizing camera frames…'
      });
    });

    test('malformed resolved returns (null, undefined, string, array) throw and await staged.cleanup', async () => {
      for (const badReturn of [undefined, null, 'string', []]) {
        const stagedCleanup = jest.fn();
        await expect(executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
          stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: stagedCleanup }),
          stabilizeStagedFrames: async () => badReturn
        })).rejects.toThrow('Invalid stabilization result');

        expect(stagedCleanup).toHaveBeenCalled();
      }
    });

    test('unexpected runner error calls staged.cleanup and rethrows without unverified fallback', async () => {
      const stagedCleanup = jest.fn();
      const workerError = new Error('Runner crashed');
      await expect(executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: stagedCleanup }),
        stabilizeStagedFrames: async () => {
          throw workerError;
        }
      })).rejects.toThrow(workerError);

      expect(stagedCleanup).toHaveBeenCalledTimes(1);
    });

    test('attaches staged cleanup retry handle and preserves space code if cleanup throws on error', async () => {
      const cleanupErr = Object.assign(new Error('rm failed'), { code: 'TIMELAPSE_STAGING_SPACE' });
      const stagedCleanup = jest.fn(async () => { throw cleanupErr; });
      const runnerErr = new Error('worker failed');

      let caught;
      try {
        await executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
          stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: stagedCleanup }),
          stabilizeStagedFrames: async () => { throw runnerErr; }
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBe(runnerErr);
      expect(caught.cleanup).toBe(stagedCleanup);
      expect(caught.code).toBe('TIMELAPSE_STAGING_SPACE');
    });

    test('preserves existing err.code when staged cleanup throws code', async () => {
      const cleanupErr = Object.assign(new Error('rm failed'), { code: 'TIMELAPSE_STAGING_SPACE' });
      const stagedCleanup = jest.fn(async () => { throw cleanupErr; });
      const runnerErr = Object.assign(new Error('aborted'), { code: 'TIMELAPSE_CANCELLED' });

      let caught;
      try {
        await executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
          stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: stagedCleanup }),
          stabilizeStagedFrames: async () => { throw runnerErr; }
        });
      } catch (err) {
        caught = err;
      }

      expect(caught.code).toBe('TIMELAPSE_CANCELLED');
      expect(caught.cleanup).toBe(stagedCleanup);
    });

    test('handles error cleanup when staged.cleanup is not a function', async () => {
      const runnerErr = new Error('runner fail');
      await expect(executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'] }),
        stabilizeStagedFrames: async () => { throw runnerErr; }
      })).rejects.toThrow(runnerErr);
    });

    test('bypassed result with derived photos falls back to staged.photos, preserves reason, and calls runner cleanup', async () => {
      const runnerCleanup = jest.fn();
      const stagedCleanup = jest.fn();
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'], cleanup: stagedCleanup }),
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

    test('aligned result with missing, non-array, wrong length, or empty encodingPhotos falls back to staged.photos and bypassed worker_failed', async () => {
      const badEncodings = [
        undefined,
        null,
        'not-an-array',
        ['/only-one.jpg'], // length 1 vs 2 staged
        ['/1.jpg', '']     // empty string in array
      ];

      for (const badEncoding of badEncodings) {
        const res = await executePrepareRenderFrames({
          tPaths,
          options: { stabilize: true },
          selectRenderFrames: async () => ({ photos: ['/1.jpg', '/2.jpg'] }),
          stageFrames: async () => ({ photos: ['/stage/1.jpg', '/stage/2.jpg'] }),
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

    test('valid aligned result uses derived encodingPhotos and calls both cleanups', async () => {
      const runnerCleanup = jest.fn();
      const stagedCleanup = jest.fn();
      const verifyEncodingPhotos = jest.fn();

      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: async () => ({ photos: ['/1.jpg', '/2.jpg'], quality: { included: 2 }, frameDuration: 0.2 }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg', '/stage/2.jpg'], cleanup: stagedCleanup }),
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
        tPaths, options: { stabilize: true },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
        stageFrames: async () => ({ photos: ['/stage/1.jpg'] }),
        stabilizeStagedFrames: async () => ({ encodingPhotos: ['/stage/1.jpg'],
          stabilization: { status: 'bypassed', reason: 'unsupported_frames' }, verifyEncodingPhotos })
      });
      expect(res.encodingPhotos).toEqual(['/stage/1.jpg']);
      expect(res.verifyEncodingPhotos).toBe(verifyEncodingPhotos);
    });

    test('cleanup handles cases when runner cleanup or staged cleanup is undefined', async () => {
      const res = await executePrepareRenderFrames({
        tPaths,
        options: { stabilize: true },
        selectRenderFrames: async () => ({ photos: ['/1.jpg'] }),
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
