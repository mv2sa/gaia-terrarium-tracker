'use strict';

const { parseArgs, resolveRequestedStages, computeDisclosure, formatDisclosureBanner, main } = require('../scripts/local-ci/cli');
const { STAGE_ORDER } = require('../scripts/local-ci/command-manifest');
const { formatResourceReadiness } = require('../scripts/local-ci/resource-readiness');

function makeLogger() {
  return { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
}

function readyResourceReadiness() {
  return { version: 1, status: 'ready',
    disk: { status: 'sufficient', freeBytes: 16 * 1024 ** 3, requiredBytes: 512 * 1024 ** 2 },
    inodes: { status: 'sufficient', freeInodes: 100000, requiredInodes: 1 },
    storage: { status: 'available', performanceClass: 'solid-state' },
    quota: { visibility: 'mount-options', status: 'within-limit' }, admission: { status: 'clear' } };
}

describe('local-ci cli — parseArgs', () => {
  it('parses --bootstrap and --keep-going as boolean flags', () => {
    const { flags } = parseArgs(['--bootstrap', '--keep-going']);
    expect(flags.bootstrap).toBe(true);
    expect(flags.keepGoing).toBe(true);
  });

  it('parses --only <stage> (space form), consuming the next argv element', () => {
    const { flags, positional } = parseArgs(['--only', 'lint']);
    expect(flags.only).toBe('lint');
    expect(positional).toEqual([]);
  });

  it('parses --only=<stage> (equals form)', () => {
    const { flags } = parseArgs(['--only=lint']);
    expect(flags.only).toBe('lint');
  });

  it('parses --from <stage> and --from=<stage> the same way as --only', () => {
    expect(parseArgs(['--from', 'python']).flags.from).toBe('python');
    expect(parseArgs(['--from=python']).flags.from).toBe('python');
  });

  it('collects unrecognized -- flags as errors instead of throwing', () => {
    const { errors } = parseArgs(['--nonsense']);
    expect(errors).toEqual(['Unknown flag: --nonsense']);
  });

  describe('missing/empty --only and --from values (A2-03 refinement)', () => {
    it('rejects --only with no following argv element at all', () => {
      const { flags, errors } = parseArgs(['--only']);
      expect(flags.only).toBeNull();
      expect(errors).toEqual(['--only requires a non-empty value.']);
    });

    it('rejects --only= (equals form with an empty value)', () => {
      const { flags, errors } = parseArgs(['--only=']);
      expect(flags.only).toBeNull();
      expect(errors).toEqual(['--only requires a non-empty value.']);
    });

    it('rejects --only followed by another flag, without swallowing that flag as the value', () => {
      const { flags, errors } = parseArgs(['--only', '--keep-going']);
      expect(flags.only).toBeNull();
      expect(errors).toEqual(['--only requires a non-empty value.']);
      // The critical regression check: --keep-going must still be recognized as its own flag,
      // not silently consumed as --only's (invalid) value.
      expect(flags.keepGoing).toBe(true);
    });

    it('rejects --from with no following argv element at all', () => {
      const { flags, errors } = parseArgs(['--from']);
      expect(flags.from).toBeNull();
      expect(errors).toEqual(['--from requires a non-empty value.']);
    });

    it('rejects --from= (equals form with an empty value)', () => {
      const { flags, errors } = parseArgs(['--from=']);
      expect(flags.from).toBeNull();
      expect(errors).toEqual(['--from requires a non-empty value.']);
    });

    it('rejects --from followed by another flag, without swallowing that flag as the value', () => {
      const { flags, errors } = parseArgs(['--from', '--bootstrap']);
      expect(flags.from).toBeNull();
      expect(errors).toEqual(['--from requires a non-empty value.']);
      expect(flags.bootstrap).toBe(true);
    });

    it('a valid --only value immediately followed by another real flag is unaffected', () => {
      const { flags, errors } = parseArgs(['--only', 'lint', '--keep-going']);
      expect(flags.only).toBe('lint');
      expect(flags.keepGoing).toBe(true);
      expect(errors).toEqual([]);
    });
  });

  it('collects bare words as positional stage arguments', () => {
    const { positional } = parseArgs(['lint', 'node']);
    expect(positional).toEqual(['lint', 'node']);
  });

  it('handles a realistic mixed invocation', () => {
    const { flags, positional, errors } = parseArgs(['--keep-going', 'lint', '--only=python']);
    expect(flags.keepGoing).toBe(true);
    expect(flags.only).toBe('python');
    expect(positional).toEqual(['lint']);
    expect(errors).toEqual([]);
  });
});

describe('local-ci cli — resolveRequestedStages', () => {
  it('rejects combining --only and --from', () => {
    const { stages, errors } = resolveRequestedStages({ flags: { only: 'lint', from: 'node' }, positional: [] });
    expect(stages).toEqual([]);
    expect(errors).toEqual(['--only and --from cannot be combined.']);
  });

  it('--only <valid stage> resolves to a single-stage list', () => {
    const { stages, errors } = resolveRequestedStages({ flags: { only: 'lint', from: null }, positional: [] });
    expect(stages).toEqual(['lint']);
    expect(errors).toEqual([]);
  });

  it('--only <invalid stage> reports an actionable error naming the valid stages', () => {
    const { stages, errors } = resolveRequestedStages({ flags: { only: 'bogus', from: null }, positional: [] });
    expect(stages).toEqual([]);
    expect(errors[0]).toContain('unknown stage "bogus"');
    expect(errors[0]).toContain(STAGE_ORDER.join(', '));
  });

  it('--from <valid stage> resolves to that stage through the end, in canonical order', () => {
    const { stages } = resolveRequestedStages({ flags: { only: null, from: 'frontend' }, positional: [] });
    expect(stages).toEqual(['frontend', 'python', 'browser', 'visual']);
  });

  it('--from <invalid stage> reports an actionable error', () => {
    const { stages, errors } = resolveRequestedStages({ flags: { only: null, from: 'bogus' }, positional: [] });
    expect(stages).toEqual([]);
    expect(errors[0]).toContain('unknown stage "bogus"');
  });

  it('no positional args resolves to every stage, canonically ordered', () => {
    const { stages } = resolveRequestedStages({ flags: { only: null, from: null }, positional: [] });
    expect(stages).toEqual(STAGE_ORDER);
  });

  it('the single positional "all" resolves to every stage', () => {
    const { stages } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['all'] });
    expect(stages).toEqual(STAGE_ORDER);
  });

  it('reports unknown positional stage names with an actionable error', () => {
    const { stages, errors } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['lint', 'bogus'] });
    expect(stages).toEqual([]);
    expect(errors[0]).toContain('Unknown stage(s): bogus');
  });

  it('reorders scrambled positional stages into canonical STAGE_ORDER', () => {
    const { stages } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['visual', 'lint', 'node'] });
    expect(stages).toEqual(['lint', 'node', 'visual']);
  });

  it('deduplicates a repeated positional stage', () => {
    const { stages } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['lint', 'lint'] });
    expect(stages).toEqual(['lint']);
  });

  describe('positional "all" combined with a specific stage (A2-03 refinement)', () => {
    it('rejects "all" followed by a specific stage', () => {
      const { stages, errors } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['all', 'lint'] });
      expect(stages).toEqual([]);
      expect(errors).toEqual(['"all" cannot be combined with specific stage names (lint). Pass "all" alone, or list only the specific stages you want.']);
    });

    it('rejects a specific stage followed by "all" (order-independent)', () => {
      const { stages, errors } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['lint', 'all'] });
      expect(stages).toEqual([]);
      expect(errors[0]).toContain('"all" cannot be combined with specific stage names (lint)');
    });

    it('rejects "all" combined with multiple specific stages, naming all of them', () => {
      const { stages, errors } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['all', 'lint', 'node'] });
      expect(stages).toEqual([]);
      expect(errors[0]).toContain('lint, node');
    });

    it('still resolves to every stage for a duplicated "all" ("all" repeated, not combined with a different stage)', () => {
      const { stages, errors } = resolveRequestedStages({ flags: { only: null, from: null }, positional: ['all', 'all'] });
      expect(stages).toEqual(STAGE_ORDER);
      expect(errors).toEqual([]);
    });
  });
});

describe('local-ci cli — computeDisclosure', () => {
  it('discloses nothing when every canonical stage is requested ("all")', () => {
    expect(computeDisclosure(STAGE_ORDER, null)).toEqual([]);
  });

  it('discloses every earlier stage (as "unknown") when only the last stage is requested and there is no last-run', () => {
    const disclosure = computeDisclosure(['visual'], null);
    expect(disclosure.map(item => item.stage)).toEqual(['structure', 'lint', 'node', 'frontend', 'python', 'browser']);
    disclosure.forEach(item => expect(item.lastKnownStatus).toBe('unknown'));
    disclosure.forEach(item => expect(item.lastKnownCommit).toBe('unknown'));
  });

  it('discloses interleaved gaps, not just a single contiguous prefix, for a non-contiguous request', () => {
    // Requesting [node, visual] must disclose everything strictly before visual (the max
    // requested index) that was not itself explicitly requested — including the "frontend" and
    // "python" gap between node and visual, and "browser" too (design section 9).
    const disclosure = computeDisclosure(['node', 'visual'], null);
    expect(disclosure.map(item => item.stage)).toEqual(['structure', 'lint', 'frontend', 'python', 'browser']);
  });

  it('surfaces each disclosed stage\'s last-known status from a prior run summary', () => {
    const lastRun = {
      commitSha: 'abc123',
      stages: [{ name: 'structure', status: 'pass' }, { name: 'lint', status: 'fail' }]
    };
    const disclosure = computeDisclosure(['node'], lastRun);
    const byStage = Object.fromEntries(disclosure.map(item => [item.stage, item.lastKnownStatus]));
    expect(byStage.structure).toBe('pass');
    expect(byStage.lint).toBe('fail');
    disclosure.forEach(item => expect(item.lastKnownCommit).toBe('abc123'));
  });
});

describe('local-ci cli — formatDisclosureBanner', () => {
  it('returns null when there is nothing to disclose', () => {
    expect(formatDisclosureBanner([], ['structure'])).toBeNull();
  });

  it('names the requested stages, the omitted stages, and their last-known status', () => {
    const banner = formatDisclosureBanner([
      { stage: 'structure', lastKnownStatus: 'pass', lastKnownCommit: 'abc123' }
    ], ['lint']);
    expect(banner).toContain('Resuming with stages: lint.');
    expect(banner).toContain('structure (last known: pass @ abc123)');
    expect(banner.toLowerCase()).toContain('not being re-verified now');
  });
});

// --- main(): full end-to-end sequencing, entirely with injected fakes — no real disk I/O, no
// real subprocess spawns, no real clock. Every scenario below is a scenario a human running
// `node scripts/local-ci.js ...` could actually hit.
describe('local-ci cli — main()', () => {
  function baseDeps(overrides = {}) {
    return {
      argv: [],
      logger: makeLogger(),
      exit: jest.fn(),
      cwd: '/fake/cwd',
      baseEnv: { FAKE_ENV: '1' },
      scratchOpts: { root: '/fake/scratch-root' },
      runTier1ChecksImpl: jest.fn(() => ({ ok: true, findings: [] })),
      runTier2BootstrapImpl: jest.fn(() => ({ ok: true, results: [] })),
      runStageImpl: jest.fn(stage => ({ stage, status: 'pass', commands: [] })),
      getCommitShaImpl: jest.fn(() => 'deadbeef'),
      cleanVisionBasetempImpl: jest.fn(),
      prepareScratchImpl: jest.fn(),
      writeSummaryImpl: jest.fn(),
      writeFailureSummaryImpl: jest.fn(),
      readLastRunImpl: jest.fn(() => null),
      nowIso: () => '2024-01-01T00:00:00.000Z',
      ensureFullGateImpl: jest.fn(async () => ({ success: true, reused: false })),
      ...overrides
    };
  }

  it('reports an argv parsing error and exits 1 without touching preflight/stages', () => {
    const deps = baseDeps({ argv: ['--nonsense'] });
    main(deps);
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('Unknown flag: --nonsense'));
    expect(deps.exit).toHaveBeenCalledWith(1);
    expect(deps.prepareScratchImpl).not.toHaveBeenCalled();
    expect(deps.runTier1ChecksImpl).not.toHaveBeenCalled();
    // Evidence: an argv failure is still persisted + summarized, not just logged and forgotten.
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'argv', messages: ['Unknown flag: --nonsense'], commitSha: 'deadbeef' }),
      { opts: deps.scratchOpts }
    );
    expect(deps.logger.log).toHaveBeenCalledWith(expect.stringContaining('phase: argv'));
  });

  it('reports an unknown-stage error and exits 1 without touching preflight/stages', () => {
    const deps = baseDeps({ argv: ['bogus-stage'] });
    main(deps);
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('Unknown stage(s): bogus-stage'));
    expect(deps.exit).toHaveBeenCalledWith(1);
    expect(deps.runTier1ChecksImpl).not.toHaveBeenCalled();
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(expect.objectContaining({ phase: 'stage-resolution' }), { opts: deps.scratchOpts });
  });

  it('reports a missing --only value error and exits 1 without touching preflight/stages', () => {
    const deps = baseDeps({ argv: ['--only'] });
    main(deps);
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('--only requires a non-empty value.'));
    expect(deps.exit).toHaveBeenCalledWith(1);
    expect(deps.prepareScratchImpl).not.toHaveBeenCalled();
    expect(deps.runTier1ChecksImpl).not.toHaveBeenCalled();
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'argv', messages: ['--only requires a non-empty value.'] }),
      { opts: deps.scratchOpts }
    );
  });

  it('reports a rejected "all"+stage combination and exits 1 without touching preflight/stages', () => {
    const deps = baseDeps({ argv: ['all', 'lint'] });
    main(deps);
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('"all" cannot be combined with specific stage names'));
    expect(deps.exit).toHaveBeenCalledWith(1);
    expect(deps.runTier1ChecksImpl).not.toHaveBeenCalled();
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(expect.objectContaining({ phase: 'stage-resolution' }), { opts: deps.scratchOpts });
  });

  it('always cleans (prepares) scratch before preflight, exactly once per invocation', () => {
    const deps = baseDeps({ argv: ['lint'] });
    main(deps);
    expect(deps.prepareScratchImpl).toHaveBeenCalledTimes(1);
    expect(deps.prepareScratchImpl).toHaveBeenCalledWith({ opts: deps.scratchOpts });
  });

  it('reports and persists an unexpected scratch-preparation failure without running preflight', () => {
    const deps = baseDeps({
      argv: ['structure'],
      prepareScratchImpl: jest.fn(() => {
        throw new Error('ENOTEMPTY after retries');
      })
    });

    expect(() => main(deps)).not.toThrow();
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'scratch-setup',
        messages: ['Unable to prepare local-CI scratch directories: ENOTEMPTY after retries']
      }),
      { opts: deps.scratchOpts }
    );
    expect(deps.runTier1ChecksImpl).not.toHaveBeenCalled();
    expect(deps.runStageImpl).not.toHaveBeenCalled();
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  it('keeps a clean failure message when persistence itself is unavailable', () => {
    const deps = baseDeps({
      argv: ['--nonsense'],
      writeFailureSummaryImpl: jest.fn(() => {
        throw new Error('scratch root is a symlink');
      })
    });

    expect(() => main(deps)).not.toThrow();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining('unable to persist failure evidence: scratch root is a symlink')
    );
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  it('blocks with exit 1 when tier-1 preflight fails and --bootstrap was not passed, running zero stages', () => {
    const deps = baseDeps({
      argv: ['lint'],
      runTier1ChecksImpl: jest.fn(() => ({
        ok: false,
        findings: [{ level: 'error', stage: 'preflight', message: 'node_modules missing', bootstrappable: true }]
      }))
    });
    main(deps);
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('node_modules missing'));
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('preflight failed'));
    expect(deps.exit).toHaveBeenCalledWith(1);
    expect(deps.runStageImpl).not.toHaveBeenCalled();
    expect(deps.runTier1ChecksImpl).toHaveBeenCalledTimes(1); // no --bootstrap: no recheck happens
    // Evidence: the full finding text AND the actionable summary sentence are both persisted.
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'preflight',
        messages: expect.arrayContaining(['node_modules missing', expect.stringContaining('Re-run with --bootstrap')])
      }),
      { opts: deps.scratchOpts }
    );
  });

  it('with --bootstrap: runs tier-2 bootstrap, re-checks preflight, and proceeds to run stages when both succeed', () => {
    const deps = baseDeps({
      argv: ['--bootstrap', 'lint'],
      runTier1ChecksImpl: jest
        .fn()
        .mockReturnValueOnce({ ok: false, findings: [{ level: 'error', stage: 'preflight', message: 'node_modules missing', bootstrappable: true }] })
        .mockReturnValueOnce({ ok: true, findings: [] }),
      runTier2BootstrapImpl: jest.fn(() => ({ ok: true, results: [{ id: 'bootstrap-npm-ci', status: 'pass' }] }))
    });
    main(deps);
    expect(deps.runTier2BootstrapImpl).toHaveBeenCalledWith(['lint'], expect.objectContaining({ baseEnv: deps.baseEnv, cwd: deps.cwd }));
    // Preflight is re-run (not just trusted) after a successful bootstrap.
    expect(deps.runTier1ChecksImpl).toHaveBeenCalledTimes(2);
    expect(deps.runStageImpl).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledWith(0);
    expect(deps.writeFailureSummaryImpl).not.toHaveBeenCalled();
  });

  it('with --bootstrap: exits 1 without running any stage when tier-2 bootstrap itself fails', () => {
    const deps = baseDeps({
      argv: ['--bootstrap', 'lint'],
      runTier2BootstrapImpl: jest.fn(() => ({ ok: false, results: [{ id: 'bootstrap-npm-ci', status: 'fail', exitCode: 1 }] }))
    });
    main(deps);
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('bootstrap install failed'));
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('bootstrap-npm-ci (fail, exit 1)'));
    expect(deps.exit).toHaveBeenCalledWith(1);
    expect(deps.runStageImpl).not.toHaveBeenCalled();
    // A bootstrap failure never triggers the tier-1 recheck (there is nothing to recheck yet).
    expect(deps.runTier1ChecksImpl).toHaveBeenCalledTimes(1);
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(expect.objectContaining({ phase: 'bootstrap' }), { opts: deps.scratchOpts });
  });

  it('with --bootstrap: exits 1 without running any stage when tier-1 still fails after a successful bootstrap (non-bootstrappable finding)', () => {
    const deps = baseDeps({
      argv: ['--bootstrap', 'lint'],
      runTier1ChecksImpl: jest
        .fn()
        .mockReturnValueOnce({ ok: false, findings: [{ level: 'error', stage: 'preflight', message: 'node_modules missing', bootstrappable: true }] })
        .mockReturnValueOnce({
          ok: false,
          findings: [{ level: 'error', stage: 'lint', message: 'ruff was not found on PATH.', bootstrappable: false }]
        }),
      runTier2BootstrapImpl: jest.fn(() => ({ ok: true, results: [{ id: 'bootstrap-npm-ci', status: 'pass' }] }))
    });
    main(deps);
    expect(deps.runTier1ChecksImpl).toHaveBeenCalledTimes(2);
    // The second (post-bootstrap) finding is logged even though bootstrap itself succeeded.
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('ruff was not found on PATH.'));
    expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining('--bootstrap does not install external lint tools'));
    expect(deps.exit).toHaveBeenCalledWith(1);
    expect(deps.runStageImpl).not.toHaveBeenCalled();
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'preflight-after-bootstrap',
        messages: expect.arrayContaining(['ruff was not found on PATH.'])
      }),
      { opts: deps.scratchOpts }
    );
  });

  it('fail-fast (default): a failing stage marks every later requested stage skipped-by-fail-fast, and exits 1', () => {
    const runStageImpl = jest.fn(stage => ({ stage, status: stage === 'lint' ? 'fail' : 'pass', commands: [] }));
    const deps = baseDeps({ argv: ['structure', 'lint', 'node'], runStageImpl });
    main(deps);
    expect(runStageImpl).toHaveBeenCalledTimes(2); // structure, lint — node is skipped, never invoked
    expect(deps.writeSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({ stages: expect.arrayContaining([expect.objectContaining({ name: 'node', status: 'skipped-by-fail-fast', commands: [] })]) }),
      expect.anything()
    );
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  it('--keep-going: a failing stage does not skip later requested stages, but still exits 1 overall', () => {
    const runStageImpl = jest.fn(stage => ({ stage, status: stage === 'lint' ? 'fail' : 'pass', commands: [] }));
    const deps = baseDeps({ argv: ['--keep-going', 'structure', 'lint', 'node'], runStageImpl });
    main(deps);
    expect(runStageImpl).toHaveBeenCalledTimes(3); // every requested stage still runs
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  it('reports and persists an unexpected stage-runner exception', () => {
    const deps = baseDeps({
      argv: ['node'],
      runStageImpl: jest.fn(() => {
        throw new Error('spawn wrapper crashed');
      })
    });

    expect(() => main(deps)).not.toThrow();
    expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'stage-execution',
        messages: ['Stage "node" crashed before returning a result: spawn wrapper crashed']
      }),
      { opts: deps.scratchOpts }
    );
    expect(deps.exit).toHaveBeenCalledWith(1);
  });

  it('a visual-only "warn" outcome (non-blocking failure) still exits 0', () => {
    const deps = baseDeps({ argv: ['visual'], runStageImpl: jest.fn(stage => ({ stage, status: 'warn', commands: [] })) });
    main(deps);
    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  it('logs the disclosure banner for a subset request, but not for a full "all" request', () => {
    const subsetDeps = baseDeps({ argv: ['visual'] });
    main(subsetDeps);
    expect(subsetDeps.logger.log).toHaveBeenCalledWith(expect.stringContaining('NOT re-run in this invocation'));

    const allDeps = baseDeps({ argv: [] });
    main(allDeps);
    expect(allDeps.logger.log).not.toHaveBeenCalledWith(expect.stringContaining('NOT re-run in this invocation'));
  });

  it('writes the run summary and prints the human summary, wiring through commit SHA / invokedAt / raw argv', () => {
    const deps = baseDeps({ argv: ['structure'] });
    main(deps);
    expect(deps.writeSummaryImpl).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: 'deadbeef', invokedAt: '2024-01-01T00:00:00.000Z', args: ['structure'] }),
      { opts: deps.scratchOpts }
    );
    expect(deps.logger.log).toHaveBeenCalledWith(expect.stringContaining('deadbeef'));
  });

  it('runs the python stage with vision-basetemp cleanup callbacks wired to the injected cleanup impl, and no other stage', () => {
    let capturedCallbacks = null;
    const runStageImpl = jest.fn((stage, options) => {
      if (stage === 'python') {
        capturedCallbacks = options;
      }
      return { stage, status: 'pass', commands: [] };
    });
    const deps = baseDeps({ argv: ['python'], runStageImpl });
    main(deps);
    expect(capturedCallbacks.onCommandStart).toBeInstanceOf(Function);
    capturedCallbacks.onCommandStart({ id: 'test-vision-pytest' });
    expect(deps.cleanVisionBasetempImpl).toHaveBeenCalledWith(deps.scratchOpts);

    // A non-python stage gets no cleanup callbacks at all.
    const nodeCallbacksSeen = [];
    const runStageImpl2 = jest.fn((stage, options) => {
      nodeCallbacksSeen.push(options.onCommandStart);
      return { stage, status: 'pass', commands: [] };
    });
    main(baseDeps({ argv: ['node'], runStageImpl: runStageImpl2 }));
    expect(nodeCallbacksSeen[0]).toBeUndefined();
  });

  it('only fires the vision-basetemp cleanup for the test-vision-pytest command, not other python commands', () => {
    let capturedCallbacks = null;
    const runStageImpl = jest.fn((stage, options) => {
      capturedCallbacks = options;
      return { stage, status: 'pass', commands: [] };
    });
    const deps = baseDeps({ argv: ['python'], runStageImpl });
    main(deps);
    capturedCallbacks.onCommandStart({ id: 'vision-import-check' });
    expect(deps.cleanVisionBasetempImpl).not.toHaveBeenCalled();
  });

  it('all routes exclusively through ensureFullGate and propagates reuse and failure', async () => {
    const readiness = readyResourceReadiness();
    const ensureFullGateImpl = jest.fn(async ({ onResourceReadiness }) => {
      onResourceReadiness(readiness);
      return { success: true, reused: false };
    });
    const deps = baseDeps({ argv: ['all'], ensureFullGateImpl });
    expect(await main(deps)).toEqual({ success: true, reused: false });
    const forwarded = deps.ensureFullGateImpl.mock.calls[0][0];
    expect(Object.keys(forwarded).sort()).toEqual(['cwd', 'onResourceReadiness']);
    expect(forwarded.cwd).toBe(deps.cwd);
    expect(forwarded.onResourceReadiness).toEqual(expect.any(Function));
    expect(deps.logger.log).toHaveBeenCalledWith(`local-ci ${formatResourceReadiness(readiness)}`);
    expect(deps.runStageImpl).not.toHaveBeenCalled();
    expect(deps.runTier2BootstrapImpl).not.toHaveBeenCalled();
    expect(deps.writeSummaryImpl).not.toHaveBeenCalled();
    deps.ensureFullGateImpl.mockResolvedValueOnce({ success: true, reused: true });
    expect((await main(deps)).reused).toBe(true);
    deps.ensureFullGateImpl.mockResolvedValueOnce({ success: false, error: 'dirty candidate' });
    await main(deps); expect(deps.exit).toHaveBeenLastCalledWith(1);
    deps.ensureFullGateImpl.mockRejectedValueOnce(new Error('failure'));
    expect((await main(deps)).success).toBe(false);
  });

  it('partial/from runs never issue full receipts and full bootstrap cannot bypass candidate checks', () => {
    const deps = baseDeps({ argv: ['--from', 'lint'] }); main(deps);
    expect(deps.ensureFullGateImpl).not.toHaveBeenCalled();
    const bootstrap = baseDeps({ argv: ['all', '--bootstrap'] }); main(bootstrap);
    expect(bootstrap.exit).toHaveBeenCalledWith(1);
    expect(bootstrap.ensureFullGateImpl).not.toHaveBeenCalled();
  });

  it.each([['--bootstrap'], ['--keep-going'], ['all', '--keep-going'], ['all', 'all', '--bootstrap']])(
    'rejects diagnostic flags on full requests %j before any dispatch', (...argv) => {
      const deps = baseDeps({ argv });
      expect(main(deps)).toBeUndefined();
      expect(deps.exit).toHaveBeenCalledWith(1);
      expect(deps.ensureFullGateImpl).not.toHaveBeenCalled();
      expect(deps.runStageImpl).not.toHaveBeenCalled();
      expect(deps.writeFailureSummaryImpl).toHaveBeenCalledWith(expect.objectContaining({ phase: 'argv' }), expect.anything());
    }
  );

  it('preserves synchronous coordinator throws without converting them into async results', () => {
    const error = new Error('synchronous coordinator failure');
    const deps = baseDeps({ argv: ['all'], ensureFullGateImpl: jest.fn(() => { throw error; }) });
    expect(() => main(deps)).toThrow(error);
    expect(deps.exit).not.toHaveBeenCalled();
    expect(deps.runStageImpl).not.toHaveBeenCalled();
  });

  it('full --force and explicit absolute scratch parent reach the coordinator without bootstrap', async () => {
    const readiness = readyResourceReadiness();
    const ensureFullGateImpl = jest.fn(async ({ onResourceReadiness }) => {
      onResourceReadiness(readiness);
      return { success: true, reused: false };
    });
    const deps = baseDeps({ argv: ['all', '--force', '--scratch-parent', '/reviewed/scratch'], ensureFullGateImpl });
    await main(deps);
    const forwarded = deps.ensureFullGateImpl.mock.calls[0][0];
    expect(Object.keys(forwarded).sort()).toEqual(['cwd', 'force', 'onResourceReadiness', 'scratchParent']);
    expect(forwarded).toMatchObject({ cwd: deps.cwd, force: true, scratchParent: '/reviewed/scratch' });
    expect(forwarded.onResourceReadiness).toEqual(expect.any(Function));
    expect(deps.logger.log).toHaveBeenCalledWith(`local-ci ${formatResourceReadiness(readiness)}`);
    expect(deps.runTier2BootstrapImpl).not.toHaveBeenCalled();
    expect(deps.runStageImpl).not.toHaveBeenCalled();
    expect(deps.writeSummaryImpl).not.toHaveBeenCalled();
    expect(parseArgs(['--scratch-parent=/reviewed/scratch']).flags.scratchParent).toBe('/reviewed/scratch');
    expect(parseArgs(['--scratch-parent=relative']).errors).toHaveLength(1);
    expect(parseArgs(['--scratch-parent']).errors).toHaveLength(1);
    for (const argv of [['--from', 'structure', '--force'], ['--only', 'lint', '--scratch-parent', '/reviewed/scratch']]) {
      const partial = baseDeps({ argv }); main(partial);
      expect(partial.exit).toHaveBeenCalledWith(1);
      expect(partial.ensureFullGateImpl).not.toHaveBeenCalled();
      expect(partial.runStageImpl).not.toHaveBeenCalled();
    }
  });
});
