'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isBwrapAvailable } = require('../tools/blue-whale/bw-c20-durable-admission/restore-child');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../tools/blue-whale/bw-c20-synthetic-evaluation/engines');
const { INCLUDED_TABLES, DROPPED_TABLES } = require('../lib/sensor-authority-dla/source-spec');
const {
  runPilotComponentComparison
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
const { captureSourceProvenance } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-source-provenance');

const TOOLS_DIR = process.env.BW_C20_TEST_ENGINE_DIR || '';
const hasEngineEnv = Boolean(TOOLS_DIR);

// When the engine environment is declared, positive native proof cannot be skipped:
// missing prerequisites are a hard failure, not a silent skip.
if (hasEngineEnv) {
  if (!fs.existsSync(path.join(TOOLS_DIR, 'restic'))) {
    throw new Error(`Prerequisite restic binary missing from ${TOOLS_DIR}`);
  }
  if (!fs.existsSync(path.join(TOOLS_DIR, 'borg'))) {
    throw new Error(`Prerequisite borg binary missing from ${TOOLS_DIR}`);
  }
  verifyBinary(path.join(TOOLS_DIR, 'restic'), RESTIC_SHA256);
  verifyBinary(path.join(TOOLS_DIR, 'borg'), BORG_SHA256);
  if (!isBwrapAvailable()) {
    throw new Error('Prerequisite bubblewrap (bwrap) is not available for native isolation');
  }
}

const nativeTest = hasEngineEnv ? test : test.skip;
jest.setTimeout(240000);

// Frozen provenance for the live multi-writer checkout: the parent's frozen
// execution uses the live capture; here we snapshot once so concurrent sibling
// writers cannot inject spurious drift into this bounded native proof.
function stableProvenance() {
  const live = captureSourceProvenance();
  const frozen = { sourceDigest: live.sourceDigest, fileCount: live.fileCount, algorithm: live.algorithm };
  return () => frozen;
}

describe('BW-C20 Pilot Comparison Native: V11 component + legacy control proof (both engines)', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-comp-native-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  nativeTest('Genuine V11 component comparison: C1, C2, idle lineage, and C1 AGAIN after C2 via Restic and Borg', async () => {
    const scratch = path.join(tmpRoot, 'scratch');
    const result = await runPilotComponentComparison({
      scratchRoot: scratch,
      toolsDir: TOOLS_DIR,
      scales: [8],
      cuts: 2,
      engines: ['restic', 'borg'],
      terrariumId: 'forest-1',
      unitMode: true,
      skipCostGrid: true,
      dependencies: {
        captureProvenance: stableProvenance(),
        mockHead: 'native-frozen-head'
      }
    });

    // Component caps genuinely verified from real staged deltas
    expect(result.componentCapsVerified).toBe(true);
    expect(result.verifiedCutsCount).toBe(3);
    expect(result.cuts.C1.verified).toBe(true);
    expect(result.cuts.C2.verified).toBe(true);
    expect(result.cuts.Idle.verified).toBe(true);
    expect(result.cuts.Idle.isIdle).toBe(true);
    expect(result.cuts.C1.componentCutSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.cuts.C2.componentCutSha256).toMatch(/^[0-9a-f]{64}$/);

    // Native admission remains explicitly blocked; no full point admission
    expect(result.nativeBlocked).toBe(true);
    expect(result.fullPointAdmission).toBe(false);
    expect(result.nativeAdmissionStatus).toBe('BLOCKED');

    // Functional proofs pass, but this injected-source unit run is NONQUALIFYING:
    // no frozen-source qualified pipeline and no full point is claimed.
    expect(result.procedureSuccess).toBe(true);
    expect(result.qualifiedPipeline).toBe(false);
    expect(result.sourceQualified).toBe(false);
    expect(result.provenanceDisposition).toBe('NONQUALIFYING_PROVENANCE');
    expect(result.unitMode).toBe(true);
    expect(result.sourceProvenance.injected).toBe(true);
    // Injected/unit provenance must NOT advertise a frozen-source claim.
    expect(result.sourceProvenance.codeUnchanged).toBe(false);
    expect(result.status).toBe('DIAGNOSTIC_NONQUALIFYING');
    expect(result.pairedCostGrid.status).toBe('UNQUALIFIED_COSTS');

    // Legacy control comparison: both engines, all 41 typed tables, Class A roots, files
    const control = result.controlComparison;
    expect(control.tablesChecked41).toBe(41);
    expect(control.typedBytesMatched).toBe(true);
    expect(control.legacyClassARootsMatched).toBe(true);
    expect(control.earlierCutVerifiedAfterLaterCut).toBe(true);
    expect(control.engine).toEqual(['restic', 'borg']);
    expect(control.registeredOriginIdentity.namespaceType).toBe('bwrap');
    expect(control.registeredOriginIdentity.simulated).toBe(false);
    // Genuine C1+C2 source-bound component caps: component qualification is real,
    // but the PIPELINE is still non-qualifying (injected provenance / unit mode).
    expect(control.registeredOriginIdentity.componentCapsGenuine).toBe(true);
    expect(control.registeredOriginIdentity.componentProofVerified).toBe(true);
    expect(control.registeredOriginIdentity.admissionDisposition).toBe('QUALIFYING_COMPONENT');
    expect(control.registeredOriginIdentity.proofReason).toBe('GENUINE_SOURCE_BOUND_C1_C2');
    expect(control.registeredOriginIdentity.fullPointAdmission).toBe(false);
    expect(control.registeredOriginIdentity.currentNativeRoots).toBe('BLOCKED');
    expect(result.sourceQualified).toBe(false);
    expect(result.qualifiedPipeline).toBe(false);
    expect(result.provenanceDisposition).toBe('NONQUALIFYING_PROVENANCE');

    // Exact original archive IDs retained for both engines and both cuts
    for (const engine of ['restic', 'borg']) {
      expect(control.exactIDs[engine].c1AppNativeId).toMatch(/^[0-9a-f]{64}$/);
      expect(control.exactIDs[engine].c1MediaNativeId).toMatch(/^[0-9a-f]{64}$/);
      expect(control.exactIDs[engine].c2AppNativeId).toMatch(/^[0-9a-f]{64}$/);
      expect(control.exactIDs[engine].c2MediaNativeId).toMatch(/^[0-9a-f]{64}$/);
    }

    // 6 dropped tables strictly absent and 41 included tables present in each reconstruction
    for (const cutDir of ['cut-1-restic', 'cut-2-restic', 'cut-1-again-restic', 'cut-1-borg', 'cut-2-borg', 'cut-1-again-borg']) {
      const authDir = path.join(scratch, 'comparison', 'reconstructed', cutDir, 'sensor-authority');
      expect(fs.existsSync(authDir)).toBe(true);
      for (const dropped of DROPPED_TABLES) {
        expect(fs.existsSync(path.join(authDir, `${dropped}.jsonl`))).toBe(false);
      }
      for (const table of INCLUDED_TABLES) {
        expect(fs.existsSync(path.join(authDir, `${table}.jsonl`))).toBe(true);
      }
      // Restored media root stays EMPTY: the neutral control media namespace marker
      // is transport-only and never folds into a source-T artifact.
      const restoredRootsT = path.join(scratch, 'comparison', 'reconstructed', cutDir, 'roots', 'T');
      const tEntries = fs.existsSync(restoredRootsT) ? fs.readdirSync(restoredRootsT) : [];
      expect(tEntries).toEqual([]);
    }

    // Source T root was never fabricated with a media writer payload.
    const sourceRootsT = path.join(scratch, 'source-fixture', 'files', 'T');
    const sourceTEntries = fs.existsSync(sourceRootsT) ? fs.readdirSync(sourceRootsT) : [];
    expect(sourceTEntries.filter(n => n !== '.bw-research-incarnation')).toEqual([]);

    // Sanitized receipt must not leak absolute host paths, keys, or raw records
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(scratch);
    expect(serialized).not.toContain(TOOLS_DIR);
    expect(serialized).not.toContain('passphrase');
    expect(serialized).not.toContain('keyHolder');

    // Raw private report stored with restrictive permissions, receipt is public
    const rawReport = path.join(scratch, 'component-comparison.raw.json');
    expect(fs.existsSync(rawReport)).toBe(true);
    expect(fs.statSync(rawReport).mode & 0o777).toBe(0o600);
  }, 240000);

  nativeTest('Native preflight: reduced scope and missing tools dir fail closed (no simulation fallback)', async () => {
    const scratch = path.join(tmpRoot, 'preflight');
    await expect(runPilotComponentComparison({
      scratchRoot: scratch,
      toolsDir: TOOLS_DIR,
      scales: [8],
      engines: ['restic']
    })).rejects.toThrow(/both engines/);

    await expect(runPilotComponentComparison({
      scratchRoot: scratch,
      toolsDir: path.join(tmpRoot, 'no-such-tools'),
      scales: [8],
      engines: ['restic', 'borg']
    })).rejects.toThrow(/does not exist/);
  }, 30000);

  nativeTest('Snapshot-first Strategy B native comparison: C1, C2, C1_after_C2 readback, and Idle', async () => {
    const { runSnapshotBComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
    const scratch = path.join(tmpRoot, 'scratch-b');
    const result = await runSnapshotBComparison({
      scratchRoot: scratch,
      toolsDir: TOOLS_DIR,
      scales: [128],
      cuts: 2,
      engines: ['restic'],
      simulated: false
    });

    expect(result.strategy).toBe('B');
    expect(result.status).toBe('COMPLETED');
    expect(result.fixtureVerified).toBe(true);
    expect(result.exactNativeIdReadbacks).toBe(true);
    expect(result.sourceDenied).toBe(true);
    expect(result.procedureSuccess).toBe(true);
    expect(result.sourceProvenance.injected).toBe(false);
    expect(result.cuts.C1.verified).toBe(true);
    expect(result.cuts.C2.verified).toBe(true);
    expect(result.cuts.C1_after_C2.verified).toBe(true);
    expect(result.cuts.C1_after_C2.readOriginalC1Ids).toBe(true);
    expect(result.cuts.Idle.verified).toBe(true);
    expect(result.cuts.Idle.isIdle).toBe(true);
    expect(result.cuts.Idle.durablePayloadUnchanged).toBe(true);
    expect(result.nativeBlocked).toBe(true);
    expect(result.fullPointAdmission).toBe(false);
  }, 240000);

  nativeTest('Snapshot-first Strategy B diagnostic mode: injected dependencies return DIAGNOSTIC_NONQUALIFYING', async () => {
    const { runSnapshotBComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-comparison-runner');
    const scratch = path.join(tmpRoot, 'scratch-b-diag');
    const result = await runSnapshotBComparison({
      scratchRoot: scratch,
      toolsDir: TOOLS_DIR,
      scales: [128],
      cuts: 2,
      engines: ['restic'],
      simulated: false,
      dependencies: {
        captureProvenance: stableProvenance(),
        mockHead: 'native-frozen-head'
      }
    });

    expect(result.strategy).toBe('B');
    expect(result.status).toBe('DIAGNOSTIC_NONQUALIFYING');
    expect(result.fixtureVerified).toBe(false);
    expect(result.exactNativeIdReadbacks).toBe(false);
    expect(result.procedureSuccess).toBe(true);
    expect(result.sourceProvenance.injected).toBe(true);
    expect(result.cuts.C1.verified).toBe(true);
  }, 240000);
});
