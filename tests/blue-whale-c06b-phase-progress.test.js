'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPhaseProgress } = require('./helpers/blue-whale-c06b-phase-progress');

function makeWorkspace() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-phase-progress-'));
  fs.chmodSync(workspace, 0o700);
  return workspace;
}

test('phase progress preserves settled numeric evidence and an unfinished current phase', () => {
  const workspace = makeWorkspace();
  try {
    const progress = createPhaseProgress(workspace, 'entries-5000');
    const phases = [{ name: 'generate-independent-source-files', elapsedMs: 179123.5,
      limitMs: 180000, budgetMs: 180000, operationOutcome: 'completed', outcome: 'completed',
      passphrase: 'PRIVATE_PHASE_SECRET', sourcePath: '/private/source.zip' }];
    const ioDiagnostics = {
      phases: {
        'dataset-opening': {
          openingCalls: 1, openingSuccess: 1, openingFailure: 0, authenticatedEntries: 5000,
          openElapsedMs: 101234.5,
          stages: {
            datasetOpening: { fsyncCalls: 5000, fsyncTotalMs: 90000.25, fsyncMaxMs: 84.5,
              privateFilename: '/private/quarantine/000001' },
            verifiedSourceUse: { fsyncCalls: 0, fsyncTotalMs: 0, fsyncMaxMs: 0 }
          },
          rawError: 'PRIVATE_IO_ERROR'
        }
      },
      archivePath: '/private/archive.zip',
      passphrase: 'PRIVATE_IO_SECRET'
    };
    const memoryDiagnostics = {
      checkpoints: Array.from({ length: 6 }, (_unused, index) => ({
        stage: `entries-5000:phase-${index}`,
        rss: 100 + index,
        heapUsed: 200 + index,
        heapTotal: 300 + index,
        external: 400 + index,
        arrayBuffers: 500 + index,
        maxRssBytes: 600 + index,
        privateField: 'PRIVATE_MEMORY_SECRET'
      })),
      largeBufferAllocations: { 'private/path': { bytes: 999999 } }
    };
    const applyCosts = { phases: {
      'fresh-key-confirmed-apply': {
        journalPublication: { calls: 1, completed: 0, failed: 0, inFlight: 1, totalMs: 0, maxMs: 0,
          privateRecordPath: '/private/job.json' },
        atomicPublication: { calls: 0, completed: 0, failed: 0, inFlight: 0, totalMs: 0, maxMs: 0 }
      }
    }, privateError: 'PRIVATE_APPLY_ERROR' };

    expect(progress.write({ caseId: 'entries-5000', currentPhase: 'fresh-key-confirmed-apply',
      transition: 'start', limitMs: 900000, budgetMs: 900000, phases,
      peakNodeRssBytes: 274518016, peakFdSample: 31, ioDiagnostics, memoryDiagnostics, applyCosts,
      passphrase: 'PRIVATE_TOPLEVEL_SECRET', fullPath: '/private/top-level' })).toBe(true);

    const file = path.join(workspace, '.c06b-phase-metrics.json');
    const first = fs.readFileSync(file, 'utf8');
    const firstStat = fs.statSync(file);
    expect(firstStat.mode & 0o777).toBe(0o600);
    const report = JSON.parse(first);
    expect(report).toMatchObject({
      schemaVersion: 1,
      caseId: 'entries-5000',
      currentPhase: 'fresh-key-confirmed-apply',
      transition: 'start',
      currentLimitMs: 900000,
      currentBudgetMs: 900000,
      peakNodeRssBytes: 274518016,
      peakFdSample: 31,
      phaseBudgetPolicy: {
        defaultOperationMs: 120000,
        wholeCaseMs: 600000,
        overrides: [
          { caseId: 'entries-5000', phase: 'generate-independent-source-files', setupLimitMs: 180000 },
          { caseId: 'entries-5000', phase: 'fresh-key-confirmed-apply', operationLimitMs: 900000 }
        ],
        caseOverrides: [{ caseId: 'entries-5000', caseLimitMs: 1200000 }]
      },
      phases: [{ name: 'generate-independent-source-files', elapsedMs: 179123.5,
        limitMs: 180000, budgetMs: 180000, operationOutcome: 'completed', outcome: 'completed' }],
      ioPhases: [{ phase: 'dataset-opening', openingCalls: 1, openingSuccess: 1, openingFailure: 0,
        authenticatedEntries: 5000, openElapsedMs: 101234.5, openingFsyncCalls: 5000,
        openingFsyncTotalMs: 90000.25, openingFsyncMaxMs: 84.5 }],
      memoryCheckpoints: [
        { stage: 'entries-5000:phase-2', rss: 102, heapUsed: 202, heapTotal: 302, external: 402, arrayBuffers: 502, maxRssBytes: 602 },
        { stage: 'entries-5000:phase-3', rss: 103, heapUsed: 203, heapTotal: 303, external: 403, arrayBuffers: 503, maxRssBytes: 603 },
        { stage: 'entries-5000:phase-4', rss: 104, heapUsed: 204, heapTotal: 304, external: 404, arrayBuffers: 504, maxRssBytes: 604 },
        { stage: 'entries-5000:phase-5', rss: 105, heapUsed: 205, heapTotal: 305, external: 405, arrayBuffers: 505, maxRssBytes: 605 }
      ],
      applyCosts: { phases: [{ phase: 'fresh-key-confirmed-apply',
        journalPublication: { calls: 1, completed: 0, failed: 0, inFlight: 1, totalMs: 0, maxMs: 0 },
        atomicPublication: { calls: 0, completed: 0, failed: 0, inFlight: 0, totalMs: 0, maxMs: 0 } }] },
      advisoryOnly: true
    });
    for (const secret of ['PRIVATE_PHASE_SECRET', 'PRIVATE_IO_ERROR', 'PRIVATE_IO_SECRET',
      'PRIVATE_MEMORY_SECRET', 'PRIVATE_APPLY_ERROR', 'PRIVATE_TOPLEVEL_SECRET', '/private/']) {
      expect(first).not.toContain(secret);
    }
    expect(Buffer.byteLength(first)).toBeLessThan(64 * 1024);

    expect(progress.write({ caseId: 'entries-5000', currentPhase: 'confirmed-apply',
      transition: 'settled', limitMs: 120000, budgetMs: 120000, phases,
      peakNodeRssBytes: 275000000, peakFdSample: 32, ioDiagnostics, memoryDiagnostics })).toBe(true);
    const settled = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(settled.transition).toBe('settled');
    expect(settled.currentPhase).toBe('confirmed-apply');
    expect(settled.phases).toHaveLength(1);
    expect(fs.readdirSync(workspace)).toEqual(['.c06b-phase-metrics.json']);

    expect(progress.write({ caseId: 'entries-5000', currentPhase: 'fresh-key-confirmed-apply',
      transition: 'progress', limitMs: 900000, budgetMs: 900000, phases, ioDiagnostics, memoryDiagnostics,
      applyCosts, applyCostEvent: { phase: 'fresh-key-confirmed-apply', role: 'journalPublication',
        transition: 'start', failed: false, metrics: { calls: 1, completed: 0, failed: 0, inFlight: 1,
          totalMs: 0, maxMs: 0, privateSecret: 'PRIVATE_COST_EVENT_SECRET' } } })).toBe(true);
    const inProgress = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(inProgress.transition).toBe('progress');
    expect(inProgress.applyCostEvent).toEqual({ phase: 'fresh-key-confirmed-apply', role: 'journalPublication',
      transition: 'start', failed: false,
      metrics: { calls: 1, completed: 0, failed: 0, inFlight: 1, totalMs: 0, maxMs: 0 } });
    expect(JSON.stringify(inProgress)).not.toContain('PRIVATE_COST_EVENT_SECRET');
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
});

test('invalid phase material is projected to static other labels and bounded arrays', () => {
  const workspace = makeWorkspace();
  try {
    const progress = createPhaseProgress(workspace, 'entries-5000');
    const phases = Array.from({ length: 30 }, (_unused, index) => ({
      name: index === 29 ? '/private/phase/path' : `phase-${index}`,
      elapsedMs: index,
      limitMs: 120000,
      budgetMs: 120000,
      operationOutcome: index === 29 ? 'PRIVATE_FAILURE_TEXT' : 'completed',
      outcome: 'completed',
      path: '/private/path'
    }));
    const ioPhases = Object.fromEntries(Array.from({ length: 20 }, (_unused, index) => [`io-phase-${index}`, {
      openingCalls: 1, openingSuccess: 1, openingFailure: 0, authenticatedEntries: index,
      openElapsedMs: 1, stages: { datasetOpening: { fsyncCalls: index, fsyncTotalMs: index, fsyncMaxMs: index } }
    }]));
    expect(progress.write({ caseId: 'entries-5000', currentPhase: '/private/current-path',
      transition: 'unexpected', phases, ioDiagnostics: { phases: ioPhases },
      memoryDiagnostics: { checkpoints: Array(9).fill({ stage: '/private/stage', rss: 1 }) } })).toBe(true);
    const text = fs.readFileSync(path.join(workspace, '.c06b-phase-metrics.json'), 'utf8');
    const report = JSON.parse(text);
    expect(report.currentPhase).toBe('other');
    expect(report.transition).toBe('other');
    expect(report.phases).toHaveLength(16);
    expect(report.phases.at(-1)).toMatchObject({ name: 'other', operationOutcome: 'other' });
    expect(report.ioPhases).toHaveLength(16);
    expect(report.memoryCheckpoints).toHaveLength(4);
    expect(text).not.toContain('/private/');
    expect(text).not.toContain('PRIVATE_FAILURE_TEXT');
    expect(Buffer.byteLength(text)).toBeLessThan(16 * 1024);
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
});

test('diagnostic write failure is nonthrowing and preserves the previous complete record', () => {
  const workspace = makeWorkspace();
  let failWrite = false;
  const stableFs = {
    ...fs,
    writeFileSync(fd, bytes) {
      if (failWrite) throw Object.assign(new Error('private write failure'), { code: 'EACCES' });
      return fs.writeFileSync(fd, bytes);
    }
  };
  try {
    const progress = createPhaseProgress(workspace, 'entries-5000', stableFs);
    const first = { caseId: 'entries-5000', currentPhase: 'fixture-setup', transition: 'settled',
      phases: [], peakNodeRssBytes: 1, peakFdSample: 1 };
    expect(progress.write(first)).toBe(true);
    const file = path.join(workspace, '.c06b-phase-metrics.json');
    const before = fs.readFileSync(file);
    failWrite = true;
    expect(progress.write({ ...first, currentPhase: 'confirmed-apply', peakNodeRssBytes: 2 })).toBe(false);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readdirSync(workspace)).toEqual(['.c06b-phase-metrics.json']);
  } finally { fs.rmSync(workspace, { recursive: true, force: true }); }
});
