'use strict';

const { main } = require('../scripts/local-ci/cli');
const { acquireHeavyRunLease, assertHeavyRunAdmission, heavyRunAdmissionReleased } = require('../scripts/local-ci/resource-readiness');
const fs = require('fs');
const os = require('os');
const path = require('path');

function logger() {
  return { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

describe('local-CI resource admission ownership', () => {
  it('rejects a second same-process coordinator instead of borrowing the active lease', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-admission-exclusive-'));
    const leasePath = path.join(parent, 'heavy-run');
    try {
      const release = acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) });
      expect(assertHeavyRunAdmission(release.admission)).toBe(true);
      expect(heavyRunAdmissionReleased(release.admission)).toBe(false);
      expect(heavyRunAdmissionReleased({ ...release.admission })).toBe(false);
      expect(() => acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) }))
        .toThrow('blocks snapshot admission');
      expect(fs.existsSync(leasePath)).toBe(true);
      release();
      expect(heavyRunAdmissionReleased(release.admission)).toBe(true);
      expect(() => assertHeavyRunAdmission(release.admission)).toThrow('unavailable or released');
    } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  });

  it('does not run bootstrap installers or stages after tier-1 resource refusal', () => {
    const output = logger(), exit = jest.fn(), bootstrap = jest.fn(), stage = jest.fn();
    main({
      argv: ['--bootstrap', 'python'],
      cwd: '/unused',
      baseEnv: {},
      logger: output,
      exit,
      getCommitShaImpl: () => 'a'.repeat(40),
      nowIso: () => '2026-11-09T00:00:00.000Z',
      prepareScratchImpl: jest.fn(),
      runTier1ChecksImpl: () => ({ ok: false, findings: [
        { level: 'error', stage: 'resources', message: 'SSD capacity unavailable.' }
      ] }),
      runTier2BootstrapImpl: bootstrap,
      runStageImpl: stage,
      writeFailureSummaryImpl: jest.fn(),
      readLastRunImpl: () => null
    });

    expect(bootstrap).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(output.error).toHaveBeenCalledWith(expect.stringContaining('bootstrap installers and expensive stages were not started'));
  });

  it('preserves prerequisite bootstrap when the tier-1 error is bootstrappable, not resource-related', () => {
    const output = logger(), exit = jest.fn(), bootstrap = jest.fn(() => ({ ok: true, results: [] }));
    const preflight = jest.fn()
      .mockReturnValueOnce({ ok: false, findings: [
        { level: 'error', stage: 'preflight', message: 'node_modules is missing', bootstrappable: true }
      ] })
      .mockReturnValueOnce({ ok: true, findings: [] });
    const stage = jest.fn(() => ({ stage: 'python', status: 'pass', commands: [] }));
    main({
      argv: ['--bootstrap', 'python'],
      cwd: '/unused',
      baseEnv: {},
      logger: output,
      exit,
      getCommitShaImpl: () => 'b'.repeat(40),
      nowIso: () => '2026-11-09T00:00:00.000Z',
      prepareScratchImpl: jest.fn(),
      runTier1ChecksImpl: preflight,
      runTier2BootstrapImpl: bootstrap,
      runStageImpl: stage,
      writeSummaryImpl: jest.fn(),
      writeFailureSummaryImpl: jest.fn(),
      readLastRunImpl: () => null
    });

    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenCalledTimes(2);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
