'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  buildRecoveredQualificationBundle,
  buildNativeSummaryFromWriters,
  assertPublicReceiptPrivacy,
  validateAndAllocateOutputRoot,
  summarizeScaleResults,
  loadOrRecoverWorkerAnalysis
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-evidence-bundle');
const {
  validateTrialConditionsUnique,
  determineEvidenceQualification,
  readEvidenceContext
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-bundle-validation');

describe('BW-C20 Qualification Evidence Bundle Policy and Validation', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-bundle-policy-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Privacy assertion strictly rejects private paths, keys, credentials, canaries, pids and stdio', () => {
    expect(() => assertPublicReceiptPrivacy('{"clean": true}')).not.toThrow();

    // Absolute system/user paths
    expect(() => assertPublicReceiptPrivacy('{"path": "/home/keeper/file"}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"path": "/tmp/scratch"}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"path": "/usr/bin/node"}')).toThrow(/privacy violation/);

    // Canaries and secrets
    expect(() => assertPublicReceiptPrivacy('{"canary": "SECRET_CANARY"}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"canary": "TEST_CANARY_SECRET_DO_NOT_EXPORT_9876543210"}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"pass": "app-password"}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"env": "BORG_PASSPHRASE"}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"raw": "raw_source_value"}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"pid": 12345}')).toThrow(/privacy violation/);
    expect(() => assertPublicReceiptPrivacy('{"stdio": "pipe"}')).toThrow(/privacy violation/);

    // Permitted words like 'node' or 'rootNodeOverall' are not broadly rejected
    expect(() => assertPublicReceiptPrivacy('{"rootNodeOverall": {"status": "COMPLETE"}}')).not.toThrow();
  });

  test('Exclusive outputRoot allocation rejects existing directories and verifies ancestry', () => {
    const existingDir = path.join(tmpRoot, 'already-exists');
    fs.mkdirSync(existingDir, { mode: 0o700 });

    expect(() => validateAndAllocateOutputRoot(existingDir)).toThrow(/already exists/);
    expect(() => validateAndAllocateOutputRoot('relative/path')).toThrow(/absolute path/);

    const freshDir = path.join(tmpRoot, 'fresh-output-0700');
    const allocated = validateAndAllocateOutputRoot(freshDir);
    expect(fs.existsSync(allocated)).toBe(true);
    expect(fs.statSync(allocated).mode & 0o777).toBe(0o700);
  });

  test('Mismatched base commit between evidence and completion contexts rejects before processing', async () => {
    const evRoot = path.join(tmpRoot, 'ev-mismatch');
    const compRoot = path.join(tmpRoot, 'comp-mismatch');
    fs.mkdirSync(evRoot, { mode: 0o700 });
    fs.mkdirSync(compRoot, { mode: 0o700 });

    fs.writeFileSync(path.join(evRoot, 'run-context.json'), JSON.stringify({
      status: 'STARTED',
      baseCommit: 'a'.repeat(40),
      harnessDigest: '1'.repeat(64)
    }), { mode: 0o600 });

    fs.writeFileSync(path.join(compRoot, 'run-context.json'), JSON.stringify({
      status: 'STARTED',
      baseCommit: 'b'.repeat(40), // Mismatched base commit!
      harnessDigest: '2'.repeat(64)
    }), { mode: 0o600 });

    await expect(buildRecoveredQualificationBundle({
      evidenceRoot: evRoot,
      completionRoot: compRoot,
      outputRoot: path.join(tmpRoot, 'out')
    })).rejects.toThrow(/Base commit mismatch/);
  });

  test('Cached analyzer B while D is requested invokes recoverWorker for D and binds D', async () => {
    const workerDir = path.join(tmpRoot, 'worker-analyzer-test');
    fs.mkdirSync(workerDir, { mode: 0o700 });

    fs.writeFileSync(path.join(workerDir, 'worker-output.json'), JSON.stringify({
      status: 'COMPLETE',
      kind: 'execute-scale-cuts',
      scale: 128
    }));

    // Pre-existing analysis cached with OLD analyzer B
    fs.writeFileSync(path.join(workerDir, 'analysis-old-b.json'), JSON.stringify({
      measurementHarnessDigest: 'a'.repeat(64),
      analysisHarnessDigest: 'b'.repeat(64), // Old analyzer B
      baseCommit: 'c'.repeat(40),
      traceAnalysis: { measurementStatus: 'COMPLETE' }
    }));

    let recoverWorkerInvoked = false;
    const mockRecoverWorker = async ({ workerDir: wDir, measurementHarnessDigest, analysisHarnessDigest, baseCommit }) => {
      recoverWorkerInvoked = true;
      return {
        status: 'RECOVERED',
        workerDir: wDir,
        analysisRecord: {
          measurementHarnessDigest,
          analysisHarnessDigest, // Fresh analyzer D
          baseCommit,
          traceAnalysis: { measurementStatus: 'COMPLETE', sourceReadsBytes: 100 }
        }
      };
    };

    const res = await loadOrRecoverWorkerAnalysis(
      workerDir,
      'a'.repeat(64),
      'd'.repeat(64), // Requesting current analyzer D
      'c'.repeat(40),
      mockRecoverWorker
    );

    expect(recoverWorkerInvoked).toBe(true);
    expect(res.streamedThisRun).toBe(true);
    expect(res.analysis.analysisHarnessDigest).toBe('d'.repeat(64));
  });

  test('Legacy metadata shows PRELIMINARY_UNQUALIFIED despite fresh analyzer; full source provenance qualifies', () => {
    // Legacy context without source provenance
    const legacyA = { baseCommit: 'a'.repeat(40), harnessDigest: '1'.repeat(64), status: 'STARTED' };
    const legacyC = { baseCommit: 'a'.repeat(40), harnessDigest: '2'.repeat(64), status: 'STARTED' };

    const legacyQual = determineEvidenceQualification(legacyA, legacyC);
    expect(legacyQual.status).toBe('PRELIMINARY_UNQUALIFIED');
    expect(legacyQual.reason).toBe('MEASUREMENT_TIME_SOURCE_PROVENANCE_NOT_RECORDED');
    expect(legacyQual.legacyHarnessDigestScope).toBeDefined();

    // Unit provenance uses a real bounded manifest, not invented zero-file evidence.
    const { captureSourceProvenance } = require('../tools/blue-whale/bw-c20-durable-admission/qualification-source-provenance');
    const captured = captureSourceProvenance();
    const { manifest, ...sourceProvenance } = captured;
    const fullA = { ...legacyA, harnessDigest: captured.sourceDigest, sourceDigest: captured.sourceDigest,
      sourceProvenance, sourceManifest: manifest };
    const fullC = { ...fullA };

    const fullQual = determineEvidenceQualification(fullA, fullC);
    expect(fullQual.status).toBe('QUALIFIED');
    expect(fullQual.measurementSourceDigests).toEqual([captured.sourceDigest, captured.sourceDigest]);
    expect(fullQual.claimScope).toMatch(/source provenance only/);

    // Missing manifest when source provenance is declared rejects
    const missingManifestA = { ...fullA, sourceManifest: undefined };
    expect(() => determineEvidenceQualification(missingManifestA, fullC)).toThrow(/Missing source manifest/);

    const malformed = JSON.parse(JSON.stringify(fullA));
    malformed.sourceManifest.files[0].sha256 = '4'.repeat(64);
    expect(() => determineEvidenceQualification(malformed, fullC)).toThrow(/Inconsistent recorded/);
    malformed.sourceManifest = { ...manifest, files: [], fileCount: 50 };
    expect(() => determineEvidenceQualification(malformed, fullC)).toThrow(/Inconsistent recorded/);

    const recordedRoot = path.join(tmpRoot, 'recorded-context');
    fs.mkdirSync(recordedRoot, { mode: 0o700 });
    const { sourceManifest, ...runContext } = fullA;
    fs.writeFileSync(path.join(recordedRoot, 'run-context.json'), JSON.stringify(runContext), { mode: 0o600 });
    fs.writeFileSync(path.join(recordedRoot, 'source-manifest.json'), JSON.stringify(sourceManifest), { mode: 0o600 });
    expect(determineEvidenceQualification(readEvidenceContext(recordedRoot), fullC).status).toBe('QUALIFIED');

    const differentSource = JSON.parse(JSON.stringify(fullC));
    const changedManifest = differentSource.sourceManifest;
    changedManifest.files[0].sha256 = '0'.repeat(64);
    const hash = require('crypto').createHash('sha256')
      .update(`algorithm:${changedManifest.algorithm}\nscope:${changedManifest.scope.join(',')}\n`);
    for (const file of changedManifest.files) hash.update(`${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\n`);
    const changedDigest = hash.digest('hex');
    changedManifest.sourceDigest = changedDigest;
    differentSource.sourceDigest = differentSource.harnessDigest = differentSource.sourceProvenance.sourceDigest = changedDigest;
    expect(determineEvidenceQualification(fullA, differentSource)).toEqual({
      status: 'PRELIMINARY_UNQUALIFIED', reason: 'MEASUREMENT_SOURCE_DIGEST_MISMATCH',
      measurementSourceDigests: [fullA.sourceDigest, changedDigest]
    });
  });

  test('summarizeScaleResults removes favorable defaults: absent raw returns UNKNOWN or null', () => {
    // Minimal rawResult with missing dispositions and refusals
    const bareRawResult = {
      success: true,
      workflows: {}
    };

    const summarized = summarizeScaleResults(bareRawResult, 128);
    expect(summarized.disposition.negativeBlockedCut).toBe('UNKNOWN');
    expect(summarized.disposition.positiveAdmittedCut).toBe('UNKNOWN');
    expect(summarized.disposition.rootA).toBe('UNKNOWN');
    expect(summarized.workflows.negativeCuts.status).toBe('UNKNOWN');
    expect(summarized.workflows.negativeCuts.actualCoordinatorRefusal).toBeNull();

    // Raw refusal with missing fields does not inject favorable defaults
    const partialRefusalRaw = {
      success: true,
      workflows: {
        negativeCuts: {
          actualCoordinatorRefusal: {
            refused: ['refusal-1']
            // status, downstreamCalls, sealCreated, publicationCreated missing
          }
        }
      }
    };

    const summarizedRefusal = summarizeScaleResults(partialRefusalRaw, 128);
    const ref = summarizedRefusal.workflows.negativeCuts.actualCoordinatorRefusal;
    expect(ref.status).toBe('UNKNOWN');
    expect(ref.downstreamCalls).toBeNull();
    expect(ref.sealCreated).toBeNull();
    expect(ref.publicationCreated).toBeNull();
    expect(ref.positiveNativeAdmission).toBeNull();
    expect(ref.refused).toEqual(['refusal-1']);
  });

  test('Refusal preservation: actual 3 and 9 refusals preserved as observed without regex filtering', () => {
    // Case A: 3 actual refusals
    const raw3 = {
      success: true,
      workflows: {
        negativeCuts: {
          actualCoordinatorRefusal: {
            status: 'PASS',
            refused: ['actual-prepare-pristine-refused', 'actual-prepare-recorded-cohort-refused', 'actual-seal-before-drain-cursor-oracle-refused'],
            downstreamCalls: 0,
            sealCreated: false,
            publicationCreated: false
          }
        }
      }
    };
    const sum3 = summarizeScaleResults(raw3, 128);
    expect(sum3.workflows.negativeCuts.actualCoordinatorRefusal.refused).toHaveLength(3);

    // Case B: 9 actual refusals (including N/T/R observed)
    const raw9 = {
      success: true,
      workflows: {
        negativeCuts: {
          actualCoordinatorRefusal: {
            status: 'PASS',
            refused: [
              'actual-prepare-pristine-refused', 'actual-prepare-recorded-cohort-refused', 'actual-seal-before-drain-cursor-oracle-refused',
              'actual-prepare-N-refused', 'actual-seal-N-refused',
              'actual-prepare-T-refused', 'actual-seal-T-refused',
              'actual-prepare-R-refused', 'actual-seal-R-refused'
            ],
            downstreamCalls: 0,
            sealCreated: false,
            publicationCreated: false
          }
        }
      }
    };
    const sum9 = summarizeScaleResults(raw9, 128);
    expect(sum9.workflows.negativeCuts.actualCoordinatorRefusal.refused).toHaveLength(9);
  });

  test('validateTrialConditionsUnique enforces exactly 24 unique conditions and rejects duplicates', () => {
    const validTrials = [];
    for (const scale of [128, 512, 2048]) {
      for (const workload of ['fixed-change', 'idle']) {
        for (const repeat of [1, 2]) {
          for (const condition of ['fresh-process', 'reused-process']) {
            validTrials.push({ scale, workload, repeat, condition, trialId: `trial-${validTrials.length}` });
          }
        }
      }
    }
    expect(validTrials).toHaveLength(24);
    expect(() => validateTrialConditionsUnique(validTrials)).not.toThrow();

    // Incomplete trial set (< 24)
    expect(() => validateTrialConditionsUnique(validTrials.slice(0, 23))).toThrow(/Expected exactly 24/);

    // Duplicate trial condition
    const duplicateTrials = [...validTrials.slice(0, 23), validTrials[0]];
    expect(() => validateTrialConditionsUnique(duplicateTrials)).toThrow(/Duplicate trial condition detected/);
    const unsupportedTrials = validTrials.map(trial => ({ ...trial, scale: trial.scale === 2048 ? 999 : trial.scale }));
    expect(() => validateTrialConditionsUnique(unsupportedTrials)).toThrow(/outside the exact approved matrix/);
  });
});
