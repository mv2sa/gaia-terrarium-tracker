'use strict';

const fs = require('fs');
const path = require('path');
const { createFileFixtureFactory } = require('./file-fixtures');
const { makeProfile } = require('../../../lib/resident-profile-schema');
const { contextEpoch, validateOccupancyAuthority } = require('../../../lib/occupancy-authority');
const { runNativeQualification } = require('./native-qualification');
const { getSupportedModelMatrix } = require('./native-source-support');

const SUPPORTED_SCALES = Object.freeze(new Set([16, 128, 512, 2048]));

function validateFreshExclusiveRoot(root) {
  if (!root || typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new TypeError('Absolute fixture root required');
  }

  // 1. Parent canonical ancestry validation
  const parentDir = path.dirname(root);
  let parentStat;
  try {
    parentStat = fs.lstatSync(parentDir);
  } catch (err) {
    throw new Error(`Parent directory inaccessible: ${err.message}`);
  }

  if (parentStat.isSymbolicLink()) {
    throw new Error('Parent directory cannot be a symlink');
  }
  if (!parentStat.isDirectory()) {
    throw new Error('Parent directory is not a directory');
  }
  if (parentStat.uid !== process.getuid()) {
    throw new Error('Parent directory must be owned by current user');
  }
  if ((parentStat.mode & 0o002) !== 0) {
    throw new Error('Parent directory has unsafe permissions');
  }

  const realParent = fs.realpathSync(parentDir);
  const resolved = path.resolve(root);
  if (!resolved.startsWith(realParent + path.sep)) {
    throw new Error('Root path cannot escape parent directory');
  }

  // 2. Positive lstat: ONLY ENOENT permits exclusive mkdir 0700
  let rootStat;
  try {
    rootStat = fs.lstatSync(resolved);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // Unknown errors fail closed
      throw err;
    }
    rootStat = null;
  }

  if (rootStat !== null) {
    // ANY existing root (empty directory, non-empty, file, symlink, dangling symlink) is strictly rejected.
    // Do NOT delete the foreign root on failure.
    throw new Error(`Fresh exclusive allocation required; existing path ${resolved} cannot be adopted`);
  }

  // Only ENOENT reaches here; exclusive mkdir with mode 0o700:
  fs.mkdirSync(resolved, { mode: 0o700 });
  return resolved;
}

function createNativeQualificationFileFixture({
  root,
  scale = 16,
  terrariumId = 'terra',
  fixtureId = null
} = {}) {
  if (!SUPPORTED_SCALES.has(scale)) {
    throw new RangeError(`Unsupported scale ${scale}. Supported scales are: 16, 128, 512, 2048`);
  }

  const resolvedRoot = validateFreshExclusiveRoot(root);

  // Initialize file fixture factory
  const fileFixture = createFileFixtureFactory({
    root: resolvedRoot,
    scale,
    terrariumIds: [terrariumId]
  });

  // Construction setup: provide active + archived resident with correct context epoch
  const bFile = path.join(fileFixture.roots.N, terrariumId, 'enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(bFile, 'utf8'));

  const residentIdActive = `resident-${terrariumId}-1`;
  const residentIdArchived = `resident-${terrariumId}-archived`;

  baseline.residents = [
    { id: residentIdActive, active: true },
    {
      id: residentIdArchived,
      active: false,
      arrival_date: '2019-01-01',
      departure_date: '2019-12-31',
      archive_reason: 'other'
    }
  ];

  baseline.periods = [
    {
      resident_id: residentIdActive,
      start_at: '2020-01-01T00:00:00Z',
      end_at: null,
      arrival_date: '2020-01-01',
      departure_date: null,
      recognition_namespace: `generated-${terrariumId}-active`,
      primary: true
    },
    {
      resident_id: residentIdArchived,
      start_at: '2019-01-01T00:00:00Z',
      end_at: '2020-01-01T00:00:00Z',
      arrival_date: '2019-01-01',
      departure_date: '2019-12-31',
      archive_reason: 'other',
      recognition_namespace: `generated-${terrariumId}-archived`,
      primary: false
    }
  ];

  baseline.context_epoch = contextEpoch(baseline);
  if (!validateOccupancyAuthority(baseline).valid) {
    throw new Error('Updated baseline occupancy authority invalid');
  }

  // Persist baseline authority using actual baseline persistence
  fileFixture.baselinePersistence({
    jsonFile: bFile,
    markdownFile: path.join(fileFixture.roots.N, terrariumId, 'enclosure_baseline.txt'),
    baseline,
    markdown: `Baseline qualification markdown ${JSON.stringify(baseline)}\n`
  });
  fileFixture.registry.contexts[terrariumId] = baseline.context_epoch;

  // Setup valid archived profile in root R
  const profileDir = path.join(fileFixture.roots.R, terrariumId);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const profileFile = path.join(profileDir, `${residentIdArchived}.json`);
  const profile = makeProfile({
    terrariumId,
    residentId: residentIdArchived,
    story: `Initial archived story for ${residentIdArchived}`,
    highlights: []
  });
  fs.writeFileSync(profileFile, JSON.stringify(profile), { mode: 0o600 });

  // Validate exact modes
  for (const r of ['N', 'T', 'R']) {
    const rStat = fs.lstatSync(fileFixture.roots[r]);
    if ((rStat.mode & 0o777) !== 0o700) {
      throw new Error(`Root ${r} mode must be private 0700`);
    }
  }

  const assignedFixtureId = fixtureId || `fix-native-${scale}-${Date.now()}`;

  return {
    root: resolvedRoot,
    roots: fileFixture.roots,
    scale,
    terrariumId,
    fixtureId: assignedFixtureId,
    fileFixture,
    cleanup() {
      try {
        fileFixture.cleanup();
      } catch (_) {}
    }
  };
}

function summarizeScaleResults(rawResult, scale) {
  const modelMatrix = getSupportedModelMatrix();

  return {
    scale,
    success: Boolean(rawResult.success),
    workflows: {
      ingest: {
        status: String(rawResult.workflows?.ingest?.status || 'UNKNOWN'),
        checkpointsCount: Number(rawResult.workflows?.ingest?.executed?.length || 0)
      },
      assignment: {
        status: String(rawResult.workflows?.assignment?.status || 'UNKNOWN'),
        checkpointsCount: Number(rawResult.workflows?.assignment?.executed?.length || 0)
      },
      concurrency: {
        status: String(rawResult.workflows?.concurrency?.status || 'UNKNOWN'),
        processesSpawned: Number(rawResult.workflows?.concurrency?.processesSpawned || 0)
      },
      sigkill: {
        status: String(rawResult.workflows?.sigkill?.status || 'UNKNOWN'),
        signal: rawResult.workflows?.sigkill?.signal ? String(rawResult.workflows.sigkill.signal) : null
      },
      incompatibility: {
        incompatibilityProven: Boolean(rawResult.workflows?.incompatibility?.incompatibilityProven)
      },
      negativeCuts: {
        status: String(rawResult.workflows?.negativeCuts?.status || 'UNKNOWN'),
        checksCount: Number(rawResult.workflows?.negativeCuts?.executed?.length || 0),
        actualCoordinatorRefusal: rawResult.workflows?.negativeCuts?.actualCoordinatorRefusal || null
      },
      fileCohorts: {
        functionalSuccess: Boolean(rawResult.workflows?.fileCohorts?.functionalSuccess),
        admissionDispositions: {
          N: String(rawResult.workflows?.fileCohorts?.admissionDispositions?.N || 'BLOCKED'),
          T: String(rawResult.workflows?.fileCohorts?.admissionDispositions?.T || 'BLOCKED'),
          R: String(rawResult.workflows?.fileCohorts?.admissionDispositions?.R || 'BLOCKED')
        },
        missingContractsCount: Number(rawResult.workflows?.fileCohorts?.missingContractsBlocked?.length || 0)
      }
    },
    disposition: {
      rootA: String(rawResult.disposition?.rootA || 'BLOCKED'),
      reason: String(rawResult.disposition?.reason || 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE'),
      positiveAdmittedCut: String(rawResult.disposition?.positiveAdmittedCut || 'UNMET/HELD'),
      negativeBlockedCut: String(rawResult.disposition?.negativeBlockedCut || 'ENFORCED')
    },
    supportedModelMatrix: {
      total: Number(modelMatrix.total),
      active: Number(modelMatrix.active),
      blocked: Number(modelMatrix.blocked),
      dropped: Number(modelMatrix.dropped)
    }
  };
}

async function runNativeQualificationEvidence({
  scratchRoot,
  scales = [128, 512, 2048],
  terrariumId = 'terra',
  includePrivate = false
} = {}) {
  const resolvedScratch = validateFreshExclusiveRoot(scratchRoot);
  const scaleEvidence = [];
  const privateRawRecords = [];

  for (const scale of scales) {
    if (!SUPPORTED_SCALES.has(scale)) {
      throw new RangeError(`Unsupported scale ${scale}`);
    }

    const scaleBase = path.join(resolvedScratch, `scale-${scale}`);
    fs.mkdirSync(scaleBase, { mode: 0o700 });

    const authorityRoot = scaleBase;
    const filesRoot = path.join(scaleBase, 'files');

    const fileFixture = createNativeQualificationFileFixture({
      root: filesRoot,
      scale,
      terrariumId
    });

    try {
      // Thread terrariumId to pristine native DB fixture
      const rawResult = await runNativeQualification({
        scratchRoot: authorityRoot,
        scale,
        roots: fileFixture.roots,
        terrariumId
      });

      const sanitizedSummary = summarizeScaleResults(rawResult, scale);
      scaleEvidence.push(sanitizedSummary);

      if (includePrivate) {
        privateRawRecords.push({
          scale,
          rawResult
        });
      }
    } finally {
      fileFixture.cleanup();
    }
  }

  const modelMatrix = getSupportedModelMatrix();

  const publicSummary = {
    nature: 'bounded-native-qualification-evidence',
    scalesEvaluated: scales,
    scaleEvidence,
    disposition: {
      rootA: 'BLOCKED',
      positiveAdmittedCut: 'UNMET/HELD',
      negativeBlockedCut: 'ENFORCED'
    },
    supportedModelMatrix: {
      total: modelMatrix.total,
      active: modelMatrix.active,
      blocked: modelMatrix.blocked,
      dropped: modelMatrix.dropped
    }
  };

  return {
    publicSummary,
    ...(includePrivate ? { privateResults: privateRawRecords } : {})
  };
}

module.exports = {
  SUPPORTED_SCALES,
  validateFreshExclusiveRoot,
  createNativeQualificationFileFixture,
  runNativeQualificationEvidence
};
