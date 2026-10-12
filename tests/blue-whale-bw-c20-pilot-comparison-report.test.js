'use strict';

// BW-C20:F comparison report profile unit tests.
//
// Cost receipts are produced by the REAL pilot paired-cost runner using injected
// workers, so the report is exercised against the actual producer format
// (cells[].bare/coupled.writeWindow.*, records, startupHealth, parentSetup,
// traceArtifacts). They are diagnostic fixtures only: no test claims a benchmark or
// genuine native admission. Hand-built cells mirror the exact producer field names
// for boundary cases that the injected runner cannot easily emit (negative deltas,
// partial metrics, complete syscall traces).

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  PROFILE_TYPE,
  PROFILE_VERSION,
  UNMEASURED,
  SUPPORTED_ENGINES,
  EXPLICITLY_UNMEASURED,
  BOARD_SUPPORT,
  buildComparisonProfile,
  stableJson,
  deepFreeze
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-report');
const { runPairedPilotCosts } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-costs');

const HEX40 = 'a'.repeat(40);
const hex64 = ch => ch.repeat(64);

function controlCut(ordinal, sha) {
  return {
    ordinal,
    componentCutSha256: sha,
    engines: {
      restic: { tablesChecked: 41, filesChecked: 3, matched: true, sourceDenied: true },
      borg: { tablesChecked: 41, filesChecked: 3, matched: true, sourceDenied: true }
    }
  };
}

function comparisonReceipt(overrides = {}) {
  return {
    comparisonType: 'PILOT_COMPONENT_LEGACY_CONTROL_COMPARISON',
    status: 'COMPLETED',
    nativeAdmissionStatus: 'BLOCKED',
    nativeAdmissionReason: 'UNMET_HELD: Control comparison establishes legacy fold/oracle/transport equivalence only; not routine native candidate admission',
    fullPointAdmission: false,
    componentCapsVerified: true,
    provenanceDisposition: 'QUALIFYING_PROVENANCE',
    unitMode: false,
    controlComparison: {
      comparisonType: 'COMPONENT_LEGACY_CONTROL_COMPARISON',
      status: 'COMPLETED',
      engine: ['restic', 'borg'],
      exactIDs: {
        restic: { c1AppNativeId: hex64('1'), c1MediaNativeId: hex64('2'), c2AppNativeId: hex64('3'), c2MediaNativeId: hex64('4') },
        borg: { c1AppNativeId: hex64('5'), c1MediaNativeId: hex64('6'), c2AppNativeId: hex64('7'), c2MediaNativeId: hex64('8') }
      },
      tablesChecked41: 41,
      typedBytesMatched: true,
      legacyClassARootsMatched: true,
      earlierCutVerifiedAfterLaterCut: true,
      cuts: { C1: controlCut('1', hex64('1')), C2: controlCut('2', hex64('2')) }
    },
    sourceProvenance: {
      headCommit: HEX40,
      sourceDigest: hex64('b'),
      fileCount: 100,
      injected: false,
      dirty: false,
      codeUnchanged: true,
      disposition: 'QUALIFYING_PROVENANCE'
    },
    ...overrides
  };
}

// Exact producer variant-metric shape from pilot-costs.extractVariantMetrics.
function variantMetrics(kind, writeWindow = {}, extra = {}) {
  return {
    variant: kind,
    pid: 1234,
    cumulativeMaxRssKb: 65000,
    writeWindow: {
      wallDurationMs: null,
      userCpuMs: null,
      systemCpuMs: null,
      rootCpuMs: null,
      logicalBytes: null,
      logicalHashedBytes: null,
      syscallSourceReadsBytes: null,
      syscallWitnessReadsBytes: null,
      syscallSourceWritesBytes: null,
      syscallWitnessWritesBytes: null,
      syscallSharedAuthorityDbReadsBytes: null,
      syscallSharedAuthorityDbWritesBytes: null,
      syscallStagingWritesBytes: null,
      syscallStatus: 'NOT_MEASURED',
      ...writeWindow
    },
    startupHealth: { durationMs: 2, rootCpuMs: 2 },
    witnessRead: null,
    idleWindow: { wallDurationMs: 1, userCpuMs: 0.1, systemCpuMs: 0, rootCpuMs: 0.1, logicalBytes: 0, syscallStatus: 'NOT_MEASURED' },
    records: {
      deltaOperations: 1, dbEventsAdded: 32, fileAppended: 1, purposeUpdated: 0,
      profilePut: 0, publicIntentBytes: 1500, witnessBytesRead: 0
    },
    ...extra
  };
}

function cell(scale, condition, opts = {}) {
  return {
    cellId: `${scale}-${condition}`,
    scale,
    processCondition: condition,
    status: opts.status || 'NONQUALIFYING',
    ioQualification: opts.ioQualification || 'NOT_MEASURED',
    traceMode: 'untraced',
    publicSeedDigest: hex64('e'),
    parentSetup: opts.parentSetup || { wallMs: 5, userCpuMs: 3, systemCpuMs: 1, syscall: 'UNKNOWN' },
    bare: opts.bare,
    coupled: opts.coupled,
    signedDelta: opts.signedDelta,
    traceArtifacts: opts.traceArtifacts
  };
}

function costReceipt(cells) {
  return {
    kind: 'bw-c20-pilot-paired-cost-receipt',
    version: 1,
    generatedAt: '2026-10-10T00:00:00.000Z',
    runId: 'run-abc-123',
    cellsCount: cells.length,
    cells,
    sourceProvenance: {
      head: { commit: HEX40, dirty: false },
      sourceDigest: hex64('b'),
      algorithm: 'sha256-root-relative-v2+scope',
      fileCount: 100,
      codeUnchanged: true,
      authoritativeIdentity: 'HEAD_AND_CODE_TREE'
    },
    candidateEngines: {
      restic: { retained: true, performanceRanking: 'NOT_RANKED' },
      borg: { retained: true, performanceRanking: 'NOT_RANKED' }
    },
    limitations: { defaultRuntimeIo: 'NOT_MEASURED', physicalSourceIo: 'NOT_MEASURED' },
    summary: { totalCells: cells.length, qualifyingCells: 0, observedMatchedWritePairs: 0 }
  };
}

describe('BW-C20:F comparison report profile builder', () => {
  let scratchRoot;
  let realCostReceipt;

  beforeAll(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-comp-report-'));
    fs.chmodSync(scratchRoot, 0o700);
    let pidCounter = 9000;
    const mockWorker = async ({ config }) => {
      const isCoupled = config.variant === 'coupled';
      const pid = config.processCondition === 'fresh' ? ++pidCounter : 9000;
      const writePhase = isCoupled ? 'coupled_native_write' : 'bare_native_write';
      return {
        kind: 'pilot-component-cost',
        status: 'COMPLETE',
        variant: config.variant,
        scale: config.scale,
        processCondition: config.processCondition,
        pid,
        resourceUsage: { maxRSS: 65000 },
        records: {
          deltaOperations: 1, dbEventsAdded: 32, fileAppended: 1, purposeUpdated: 0,
          profilePut: 0, publicIntentBytes: 1500, witnessBytesRead: isCoupled ? 500 : 0
        },
        phases: [
          { phase: 'startup-openhealth', durationMs: 2.0, cpu: { userMs: 1.5, systemMs: 0.5 }, logical: { bytes: 0 } },
          { phase: writePhase, durationMs: isCoupled ? 12.0 : 10.0, cpu: { userMs: isCoupled ? 9.0 : 8.0, systemMs: 1.0 }, logical: { bytes: isCoupled ? 2000 : 1500, hashedBytes: isCoupled ? 900 : 700 } },
          ...(isCoupled ? [{ phase: 'witness-read', durationMs: 3.0, cpu: { userMs: 2.0, systemMs: 0.5 }, logical: { bytes: 500 } }] : []),
          { phase: 'idle-window', durationMs: 1.0, cpu: { userMs: 0.1, systemMs: 0.0 }, logical: { bytes: 0 } }
        ]
      };
    };
    realCostReceipt = await runPairedPilotCosts({
      scratchRoot,
      scales: [128, 2048],
      processConditions: ['fresh', 'reused'],
      runInstrumentedWorker: mockWorker,
      dependencies: { mock: true, mockFixtures: true }
    });
  });

  afterAll(() => {
    if (scratchRoot && fs.existsSync(scratchRoot)) fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  test('projects the real producer paired-cost shape with per-field coverage', () => {
    const profile = buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), costReceipt: realCostReceipt });

    expect(profile.profileType).toBe(PROFILE_TYPE);
    expect(profile.version).toBe(PROFILE_VERSION);
    expect(profile.disposition).toBe('DIAGNOSTIC');
    expect(profile.qualification.nativeAdmissionStatus).toBe('BLOCKED');
    expect(profile.qualification.fullPointAdmission).toBe(false);
    expect(profile.correctness.reported).toBe(true);
    expect(profile.correctness.verification).toBe('NOT_INDEPENDENTLY_VERIFIED');

    expect(profile.workflow.granularity).toBe('WORKFLOW_X_SCALE');
    expect(profile.workflow.cells).toHaveLength(4);
    expect(profile.workflow.scales).toEqual([128, 2048]);

    const cell128 = profile.workflow.cells.find(c => c.cellId === '128-fresh');
    expect(cell128.bare.fields.wallDurationMs).toBe(10);
    expect(cell128.bare.fields.userCpuMs).toBe(8);
    expect(cell128.bare.startupHealth).toEqual({ durationMs: 2, rootCpuMs: 2 });
    expect(cell128.bare.idleWindow.durationMs).toBe(1);
    expect(cell128.bare.idleWindow.coverage.wallDurationMs).toBe('MEASURED');
    expect(cell128.bare.records.dbEventsAdded).toBe(32);
    expect(cell128.parentSetup.wallMs).toBeGreaterThanOrEqual(0);
    expect(cell128.bare.coverage.wallDurationMs).toBe('MEASURED');
    expect(cell128.bare.coverage.sourceReadsBytes).toBe(UNMEASURED);
    expect(cell128.bare.measurement).toBe('MEASURED');
    // Signed delta recomputed from bare/coupled, IO fields gated off (no syscall trace).
    expect(cell128.signedDelta.wallDurationMs).toBe(2);
    expect(cell128.signedDelta.userCpuMs).toBe(1);
    expect(cell128.signedDelta.sourceReadsBytes).toBeNull();
    expect(cell128.signedDelta.clamped).toBe(false);
    expect(cell128.signedDelta.source).toBe('RECOMPUTED_FROM_BARE_COUPLED');
    expect(cell128.pairedFieldCoverage.measured).toBe(6);
    expect(cell128.measurement).toBe('PARTIAL');

    // Per-cell startup/setup/trace scope; no independent namespace closure.
    expect(profile.startupUnassigned.cells).toHaveLength(4);
    expect(profile.startupUnassigned.rootTotals).toBe(UNMEASURED);
    expect(profile.startupUnassigned.unassignedIo).toBe(UNMEASURED);
    expect(profile.startupUnassigned.namespaceCoverage).toBe(UNMEASURED);
    expect(profile.startupUnassigned.namespaceClosure).toBe('NOT_INDEPENDENTLY_ESTABLISHED');

    // Metadata aggregates are not in the pilot receipt; left UNMEASURED, not zero.
    expect(profile.portableMetadata.accountedMetadataBytesIncludingSeed).toBe(UNMEASURED);
    expect(profile.portableMetadata.availability).toBe('NOT_PRESENT_IN_PILOT_PAIRED_COST_RECEIPT');

    expect(profile.engineCost.measurement).toBe(UNMEASURED);
    expect(profile.engineCost.perEngine.map(e => e.engine)).toEqual(SUPPORTED_ENGINES);
    expect(profile.retention.engines.every(e => e.performanceRanking === 'NOT_RANKED')).toBe(true);
    expect(BOARD_SUPPORT.boardClass).toBe('Raspberry Pi 3B/4-class');
    expect(Object.isFrozen(profile)).toBe(true);
    expect(Object.isFrozen(profile.workflow.cells[0].bare)).toBe(true);
  });

  test('preserves valid negative signed deltas and reports partial pairs per field', () => {
    const profile = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt(),
      costReceipt: costReceipt([
        cell(128, 'fresh', {
          bare: variantMetrics('bare', { wallDurationMs: 15.5, rootCpuMs: 15, userCpuMs: 12, systemCpuMs: 3 }),
          coupled: variantMetrics('coupled', { wallDurationMs: 14.0, rootCpuMs: 18.5, userCpuMs: 14.5, systemCpuMs: 4 })
        })
      ])
    });
    const c = profile.workflow.cells[0];
    // Negative difference preserved (coupled faster); not dropped to null.
    expect(c.signedDelta.wallDurationMs).toBe(-1.5);
    expect(c.signedDelta.rootCpuMs).toBe(3.5);
    expect(c.signedDelta.userCpuMs).toBe(2.5);
    expect(c.signedDelta.clamped).toBe(false);

    // One numeric wall on both is NOT a complete pair of all metrics.
    const partial = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt(),
      costReceipt: costReceipt([
        cell(128, 'fresh', {
          bare: variantMetrics('bare', { wallDurationMs: 10 }),
          coupled: variantMetrics('coupled', { wallDurationMs: 12 })
        })
      ])
    });
    const p = partial.workflow.cells[0];
    expect(p.signedDelta.wallDurationMs).toBe(2);
    expect(p.signedDelta.rootCpuMs).toBeNull();
    expect(p.pairedFieldCoverage).toEqual({ measured: 1, total: 13 });
    expect(p.measurement).toBe('PARTIAL');
    expect(p.fieldCoverage.rootCpuMs).toBe(UNMEASURED);
  });

  test('IO signed fields require complete syscall traces AND CLASSIC_TRACED_COMPLETE', () => {
    const completeIo = { syscallStatus: 'COMPLETE', syscallSourceReadsBytes: 100, syscallWitnessReadsBytes: 20 };
    const completeIoCoupled = { syscallStatus: 'COMPLETE', syscallSourceReadsBytes: 150, syscallWitnessReadsBytes: 30 };
    const profile = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt(),
      costReceipt: costReceipt([
        cell(128, 'fresh', { bare: variantMetrics('bare', completeIo), coupled: variantMetrics('coupled', completeIoCoupled), ioQualification: 'CLASSIC_TRACED_COMPLETE' }),
        cell(128, 'reused', { bare: variantMetrics('bare', completeIo), coupled: variantMetrics('coupled', completeIoCoupled), ioQualification: 'INCOMPLETE' }),
        cell(2048, 'fresh', { bare: variantMetrics('bare', completeIo), coupled: variantMetrics('coupled', { syscallStatus: 'INCOMPLETE', syscallSourceReadsBytes: 150 }), ioQualification: 'CLASSIC_TRACED_COMPLETE' })
      ])
    });
    const [gated, wrongQualification, oneSideIncomplete] = profile.workflow.cells;
    expect(gated.signedDelta.sourceReadsBytes).toBe(50);
    expect(gated.signedDelta.witnessReadsBytes).toBe(10);
    expect(wrongQualification.signedDelta.sourceReadsBytes).toBeNull();
    expect(oneSideIncomplete.signedDelta.sourceReadsBytes).toBeNull();
    expect(oneSideIncomplete.coupled.fields.sourceReadsBytes).toBeNull();
    expect(oneSideIncomplete.coupled.coverage.sourceReadsBytes).toBe(UNMEASURED);
  });

  test('recomputes signed deltas and does not trust an inconsistent receipt delta', () => {
    const profile = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt(),
      costReceipt: costReceipt([
        cell(128, 'fresh', {
          bare: variantMetrics('bare', { wallDurationMs: 10 }),
          coupled: variantMetrics('coupled', { wallDurationMs: 12 }),
          signedDelta: { wallDurationMs: 999, clamped: true }
        })
      ])
    });
    const c = profile.workflow.cells[0];
    expect(c.signedDelta.wallDurationMs).toBe(2);
    expect(c.signedDelta.clamped).toBe(false);
    expect(c.signedDelta.source).toBe('RECOMPUTED_FROM_BARE_COUPLED');
  });

  test('unknown engines and unsafe cut/status/reason labels never leak raw strings', () => {
    const comparison = comparisonReceipt();
    comparison.controlComparison.engine = ['restic', 'borg', '/home/keeper/private/key', 'resticCANARY'];
    // JSON.parse creates genuine own __proto__/constructor keys, unlike an object literal.
    comparison.controlComparison.cuts = JSON.parse(
      `{"C1":${JSON.stringify(controlCut('1', hex64('1')))},` +
      `"__proto__":{"ordinal":"1","engines":{"/etc/passwd":{"matched":true}}},` +
      `"constructor":{"ordinal":"2","engines":{"restic":{"matched":true}}}}`
    );
    comparison.status = '/home/keeper/status';
    comparison.nativeAdmissionReason = 'CANARY /etc/passwd secret';
    comparison.controlComparison.cuts.C1.engines['/etc/passwd'] = { matched: true };
    const profile = buildComparisonProfile({ comparisonReceipt: comparison });

    expect(profile.correctness.engines).toEqual(['restic', 'borg']);
    expect(profile.correctness.refusedEngineCount).toBe(2);
    expect(profile.correctness.cuts.C1.refusedEngineCount).toBe(1);
    expect(Object.keys(profile.correctness.cuts)).toEqual(['C1']);
    expect(Object.prototype.hasOwnProperty.call(profile.correctness.cuts, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(profile.correctness.cuts, 'constructor')).toBe(false);
    expect(profile.provenance.comparison.status).toBeNull();
    expect(profile.qualification.reason).toBeNull();

    const serialized = stableJson(profile);
    expect(serialized).not.toContain('/home/keeper');
    expect(serialized).not.toContain('/etc/passwd');
    expect(serialized).not.toContain('CANARY');
    expect(serialized).not.toContain('private/key');
  });

  test('malicious fullPointAdmission/nativeAdmissionStatus input cannot promote admission', () => {
    const profile = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt({ fullPointAdmission: true, nativeAdmissionStatus: 'ADMITTED' })
    });
    expect(profile.qualification.nativeAdmissionStatus).toBe('BLOCKED');
    expect(profile.qualification.fullPointAdmission).toBe(false);
    expect(profile.qualification.qualifiedPipeline).toBe(false);
    expect(profile.qualification.sourceQualified).toBe(false);
    expect(profile.qualification.incomingClaimIgnored).toBe(true);
  });

  test('missing/invalid metrics are UNMEASURED or null, never fabricated', () => {
    const profile = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt({ controlComparison: { comparisonType: 'COMPONENT_LEGACY_CONTROL_COMPARISON', engine: ['restic', 'borg'], tablesChecked41: NaN, typedBytesMatched: 'yes' } }),
      costReceipt: costReceipt([
        cell(128, 'fresh', { bare: variantMetrics('bare', { wallDurationMs: NaN, userCpuMs: -3, systemCpuMs: 'x', rootCpuMs: Infinity }), coupled: variantMetrics('coupled', { wallDurationMs: 12 }) })
      ])
    });
    expect(profile.correctness.tablesChecked41).toBeNull();
    expect(profile.correctness.typedBytesMatched).toBeNull();
    const c = profile.workflow.cells[0];
    expect(c.signedDelta.wallDurationMs).toBeNull();
    expect(c.signedDelta.userCpuMs).toBeNull();
    expect(c.bare.coverage.wallDurationMs).toBe(UNMEASURED);
    expect(c.bare.cumulativeMaxRssKb).toBe(65000);
  });

  test('invalid and duplicate cells are counted and classified without raw label leaks', () => {
    const profile = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt(),
      costReceipt: costReceipt([
        { ...cell(128, 'fresh'), scale: 0, cellId: '0-fresh' },
        { ...cell(128, 'fresh'), cellId: '999-fresh' },
        cell(128, 'fresh', { bare: variantMetrics('bare', { wallDurationMs: 10 }), coupled: variantMetrics('coupled', { wallDurationMs: 12 }) }),
        cell(128, 'fresh', { bare: variantMetrics('bare', { wallDurationMs: 10 }), coupled: variantMetrics('coupled', { wallDurationMs: 12 }) })
      ])
    });
    expect(profile.workflow.invalidCellCount).toBe(2);
    expect(profile.workflow.duplicateCellCount).toBe(1);
    expect(profile.workflow.scales).toEqual([128]);
    expect(profile.startupUnassigned.cells).toHaveLength(1);
    expect(profile.startupUnassigned.cells[0]).toMatchObject({ scale: 128, condition: 'fresh' });
    const invalid = profile.workflow.cells.find(c => c.status === 'INVALID_CELL');
    expect(invalid.index).toBe(0);
    expect(invalid.cellId).toBeUndefined();
    expect(stableJson(profile.workflow)).not.toContain('999-fresh');
  });

  test('unavailable memory, idle fields and foreign metadata keep explicit evidence labels', () => {
    const profile = buildComparisonProfile({
      comparisonReceipt: comparisonReceipt(),
      costReceipt: {
        ...costReceipt([cell(128, 'fresh', {
          bare: variantMetrics('bare', {}, { cumulativeMaxRssKb: 'NOT_MEASURED', idleWindow: {} }),
          coupled: variantMetrics('coupled')
        })]),
        accountedMetadataBytesIncludingSeed: 1024
      }
    });
    const bare = profile.workflow.cells[0].bare;
    expect(bare.cumulativeMaxRssKb).toBe(UNMEASURED);
    expect(bare.idleWindow.durationMs).toBeNull();
    expect(bare.idleWindow.coverage.wallDurationMs).toBe(UNMEASURED);
    expect(profile.portableMetadata.measurement).toBe('REPORTED');
    expect(profile.portableMetadata.accountedMetadataBytesIncludingSeed).toBe(1024);
  });

  test('targetContext allows MTU 1280 or lower and never hardcodes a host', () => {
    const ok = buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { mtu: 1024, architecture: 'x86_64', docsReference: 'docs/hardware/bom.md' } });
    expect(ok.target.mtu).toBe(1024);
    expect(ok.target.architecture).toBe('x86_64');
    expect(ok.target.docsReference).toBe('docs/hardware/bom.md');
    // Host identity is UNMEASURED unless actually supplied; never hardcoded.
    expect(ok.target.measurementHost).toBe(UNMEASURED);
    expect(ok.target.measurementHostProvenance).toBe(UNMEASURED);
    expect(ok.target.receiptMeasurementHost).toBe(UNMEASURED);
    expect(ok.target.targetPerformance).toBe(UNMEASURED);
    expect(typeof ok.target.currentProcessArchitecture).toBe('string');

    const declared = buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { sourceHostArchitecture: 'arm64' } });
    expect(declared.target.measurementHost).toBe('arm64');
    expect(declared.target.measurementHostProvenance).toBe('DECLARED_INPUT');

    const defaulted = buildComparisonProfile({ comparisonReceipt: comparisonReceipt() });
    expect(defaulted.target.mtu).toBe(1280);

    expect(() => buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { mtu: 1281 } })).toThrow(/<= 1280/);
    expect(() => buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { mtu: 0 } })).toThrow(/<= 1280/);
    expect(() => buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { mtu: '1280' } })).toThrow(/<= 1280/);
    expect(() => buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { architecture: 'pentium' } })).toThrow(/known architecture/);
    expect(() => buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { referenceBoard: 'Other Board' } })).toThrow(/documented reference board/);
    expect(() => buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { docsReference: '/home/keeper/secret.md' } })).toThrow(/relative docs/);
    expect(() => buildComparisonProfile({ comparisonReceipt: comparisonReceipt(), targetContext: { sourcePath: '/home/keeper/src' } })).toThrow(/non-allowlisted key/);
  });

  test('accepts a raw control comparison receipt without promoting it to trust', () => {
    const rawControl = {
      comparisonType: 'COMPONENT_LEGACY_CONTROL_COMPARISON',
      nativeAdmissionStatus: 'BLOCKED',
      fullPointAdmission: false,
      engine: ['restic', 'borg'],
      tablesChecked41: 41,
      typedBytesMatched: true,
      cuts: { C1: controlCut('1', hex64('1')), C2: controlCut('2', hex64('2')) }
    };
    const profile = buildComparisonProfile({ comparisonReceipt: rawControl });
    expect(profile.correctness.tablesChecked41).toBe(41);
    expect(profile.correctness.cuts.C1.engines.borg.matched).toBe(true);
    expect(profile.qualification.nativeAdmissionStatus).toBe('BLOCKED');

    const arbitrary = buildComparisonProfile({ comparisonReceipt: { comparisonType: 'SOMETHING_ELSE', tablesChecked41: 41, engine: ['restic', 'borg'] } });
    expect(arbitrary.correctness.tablesChecked41).toBeNull();
    expect(arbitrary.correctness.cuts).toEqual({});
  });

  test('does not mutate inputs, freezes output, and serializes deterministically', () => {
    const comparison = comparisonReceipt();
    const cost = costReceipt([cell(128, 'fresh', { bare: variantMetrics('bare', { wallDurationMs: 10 }), coupled: variantMetrics('coupled', { wallDurationMs: 12 }) })]);
    const comparisonBefore = JSON.parse(JSON.stringify(comparison));
    const costBefore = JSON.parse(JSON.stringify(cost));
    const a = buildComparisonProfile({ comparisonReceipt: comparison, costReceipt: cost });
    const b = buildComparisonProfile({ comparisonReceipt: comparison, costReceipt: cost });
    expect(comparison).toEqual(comparisonBefore);
    expect(cost).toEqual(costBefore);
    expect(stableJson(a)).toBe(stableJson(b));
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.workflow.cells)).toBe(true);
    expect(EXPLICITLY_UNMEASURED.defaultRuntimeIo).toBe(UNMEASURED);
    expect(EXPLICITLY_UNMEASURED.authOutboxWorkflowCost).toBe(UNMEASURED);
    expect(EXPLICITLY_UNMEASURED.assignmentMachineWorkflowCost).toBe(UNMEASURED);
    const frozen = deepFreeze({ nested: { value: 1 } });
    expect(Object.isFrozen(frozen.nested)).toBe(true);
  });

  test('rejects non-object and non-plain comparisonReceipt inputs', () => {
    expect(() => buildComparisonProfile({})).toThrow(/comparisonReceipt plain object is required/);
    expect(() => buildComparisonProfile({ comparisonReceipt: 'receipt' })).toThrow(/comparisonReceipt plain object is required/);
    expect(() => buildComparisonProfile({ comparisonReceipt: Buffer.from('x') })).toThrow(/comparisonReceipt plain object is required/);
    expect(() => buildComparisonProfile({ comparisonReceipt: new Date() })).toThrow(/comparisonReceipt plain object is required/);
  });
});
