'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PROVENANCE_ALGORITHM, DEFAULT_BOUNDED_ROOTS } = require('./qualification-source-provenance');
const { validateWorkerDirectorySecurity, fingerprintSmallPrivateFile } = require('./qualification-evidence-identity');

function assertPublicReceiptPrivacy(receiptJsonString) {
  if (typeof receiptJsonString !== 'string') {
    throw new TypeError('receiptJsonString must be a string');
  }
  const forbiddenPatterns = [
    /\/home\//i,
    /\/tmp\//i,
    /\/usr\//i,
    /SECRET_CANARY/,
    /TEST_CANARY_SECRET_DO_NOT_EXPORT_9876543210/,
    /\b(app-password|media-password|BORG_PASSPHRASE|RESTIC_PASSWORD)\b/i,
    /\b(raw_source_value|calibrated_value|environment)\b/,
    /"pid"\s*:\s*\d+/,
    /"stdio"\s*:/
  ];
  for (const pat of forbiddenPatterns) {
    if (pat.test(receiptJsonString)) {
      throw new Error(`Public receipt privacy violation: matches ${pat}`);
    }
  }
}

function validateAndAllocateOutputRoot(outputRootPath) {
  if (!outputRootPath || typeof outputRootPath !== 'string') {
    throw new TypeError('outputRoot must be a non-empty string');
  }
  if (!path.isAbsolute(outputRootPath)) {
    throw new Error(`outputRoot must be an absolute path: ${outputRootPath}`);
  }
  const resolved = path.resolve(outputRootPath);
  if (fs.existsSync(resolved)) {
    throw new Error(`outputRoot already exists: ${resolved}. Exclusive allocation required; existing root adoption forbidden.`);
  }
  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent)) {
    throw new Error(`Parent directory of outputRoot does not exist: ${parent}`);
  }
  let curr = parent;
  while (curr !== path.dirname(curr)) {
    if (fs.existsSync(curr)) {
      const st = fs.lstatSync(curr);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink ancestor forbidden in outputRoot path: ${curr}`);
      }
      if (process.getuid && st.uid !== 0 && st.uid !== process.getuid()) {
        throw new Error(`outputRoot ancestry has an unrelated owner: ${curr} (uid ${st.uid})`);
      }
    }
    curr = path.dirname(curr);
  }
  fs.mkdirSync(resolved, { mode: 0o700 });
  return resolved;
}

function validateTrialConditionsUnique(trials) {
  if (!Array.isArray(trials)) {
    throw new TypeError('trials must be an array');
  }
  const conditionKeys = new Set();
  for (const t of trials) {
    if (!t || typeof t !== 'object') {
      throw new TypeError('Invalid trial entry in array');
    }
    if (!t.scale || !t.workload || !t.repeat || !t.condition) {
      throw new Error('Malformed trial condition missing required keys');
    }
    if (![128, 512, 2048].includes(t.scale) || !['fixed-change', 'idle'].includes(t.workload) ||
        ![1, 2].includes(t.repeat) || !['fresh-process', 'reused-process'].includes(t.condition)) {
      throw new Error('Trial condition outside the exact approved matrix');
    }
    const key = `${t.scale}-${t.workload}-${t.repeat}-${t.condition}`;
    if (conditionKeys.has(key)) {
      throw new Error(`Duplicate trial condition detected: ${key}`);
    }
    conditionKeys.add(key);
  }
  if (conditionKeys.size !== 24) {
    throw new Error(`Expected exactly 24 unique trial conditions, found: ${conditionKeys.size}`);
  }
  return conditionKeys;
}

function readEvidenceContext(evidenceRoot) {
  const root = validateWorkerDirectorySecurity(path.resolve(evidenceRoot));
  const context = JSON.parse(fingerprintSmallPrivateFile(path.join(root, 'run-context.json'), 1024 * 1024).content);
  if (context.sourceProvenance) {
    const manifestPath = path.join(root, 'source-manifest.json');
    if (!fs.existsSync(manifestPath)) throw new Error('Missing source manifest for declared source provenance');
    context.sourceManifest = JSON.parse(fingerprintSmallPrivateFile(manifestPath, 16 * 1024 * 1024).content);
  }
  return context;
}

function validateRecordedSource(context) {
  const p = context?.sourceProvenance;
  if (!p) return false;
  const m = context.sourceManifest;
  if (!m) throw new Error('Missing source manifest for declared source provenance');
  const fail = () => { throw new Error('Inconsistent recorded source provenance manifest'); };
  const scope = [...DEFAULT_BOUNDED_ROOTS].sort();
  if (m.injected || m.format !== 'bw-c20-source-manifest' || m.version !== 1 ||
      p.algorithm !== PROVENANCE_ALGORITHM || m.algorithm !== PROVENANCE_ALGORITHM ||
      JSON.stringify(p.scope) !== JSON.stringify(scope) || JSON.stringify(m.scope) !== JSON.stringify(scope) ||
      !Array.isArray(m.files) || m.files.length === 0 || p.fileCount !== m.files.length ||
      m.fileCount !== m.files.length || !/^[a-f0-9]{64}$/.test(p.sourceDigest || '') ||
      p.sourceDigest !== context.sourceDigest || p.sourceDigest !== context.harnessDigest ||
      p.sourceDigest !== m.sourceDigest) fail();
  const hash = crypto.createHash('sha256').update(`algorithm:${PROVENANCE_ALGORITHM}\nscope:${scope.join(',')}\n`);
  let previous = '';
  let bytes = 0;
  for (const file of m.files) {
    if (typeof file.path !== 'string' || file.path <= previous || file.path.includes('\0') ||
        file.path.split('/').some(part => !part || part === '.' || part === '..') ||
        !scope.some(root => file.path === root || file.path.startsWith(`${root}/`)) ||
        !['.js', '.json', '.sql'].includes(path.extname(file.path)) ||
        !/^[a-f0-9]{64}$/.test(file.sha256 || '') || !Number.isSafeInteger(file.size) || file.size < 0 ||
        !/^0[0-7]{3}$/.test(file.mode || '')) fail();
    previous = file.path;
    bytes += file.size;
    hash.update(`${file.path}\0${file.sha256}\0${file.size}\0${file.mode}\n`);
  }
  if (bytes !== m.totalBytes || hash.digest('hex') !== p.sourceDigest ||
      !scope.every(root => m.files.some(file => file.path === root || file.path.startsWith(`${root}/`)))) fail();
  return true;
}

function determineEvidenceQualification(contextA, contextC) {
  const hasFullA = validateRecordedSource(contextA);
  const hasFullC = validateRecordedSource(contextC);
  if (hasFullA && hasFullC) {
    if (contextA.sourceDigest !== contextC.sourceDigest) {
      return { status: 'PRELIMINARY_UNQUALIFIED', reason: 'MEASUREMENT_SOURCE_DIGEST_MISMATCH',
        measurementSourceDigests: [contextA.sourceDigest, contextC.sourceDigest] };
    }
    return {
      status: 'QUALIFIED',
      claimScope: 'Recorded source provenance only; workflow completeness and policy claims unchanged',
      algorithm: PROVENANCE_ALGORITHM,
      measurementSourceDigests: [contextA.sourceDigest, contextC.sourceDigest],
      scope: [...DEFAULT_BOUNDED_ROOTS].sort()
    };
  }

  return {
    status: 'PRELIMINARY_UNQUALIFIED',
    reason: 'MEASUREMENT_TIME_SOURCE_PROVENANCE_NOT_RECORDED',
    legacyHarnessDigestScope: 'Top-level durable harness JavaScript only; imported source bytes unbound'
  };
}

module.exports = {
  assertPublicReceiptPrivacy,
  validateAndAllocateOutputRoot,
  validateTrialConditionsUnique,
  determineEvidenceQualification,
  readEvidenceContext
};
