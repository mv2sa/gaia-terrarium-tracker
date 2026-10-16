'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { ReconstructionError, IntegrationContractError, canonicalJson, validatePublicationWire } = require('./contracts');
const { assertRegularFileAndPermissions } = require('./file-admission');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../bw-c20-synthetic-evaluation/engines');

const reconstructionOrigins = new WeakMap();

function isPathOverlapping(pathA, pathB) {
  if (!pathA || !pathB) return false;
  const pA = path.resolve(pathA);
  const pB = path.resolve(pathB);
  const rel1 = path.relative(pA, pB);
  if (rel1 === '' || (!rel1.startsWith('..') && !path.isAbsolute(rel1))) {
    return true;
  }
  const rel2 = path.relative(pB, pA);
  if (rel2 === '' || (!rel2.startsWith('..') && !path.isAbsolute(rel2))) {
    return true;
  }
  return false;
}

function isBwrapAvailable() {
  try {
    const args = ['--unshare-all', '--new-session', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib'];
    if (fs.existsSync('/lib64')) args.push('--ro-bind', '/lib64', '/lib64');
    args.push('--proc', '/proc', '--dev', '/dev', '/usr/bin/true');
    const res = spawnSync('bwrap', args, { encoding: 'utf8', timeout: 3000, env: { PATH: '/usr/bin:/bin' } });
    return res.status === 0;
  } catch (_) {
    return false;
  }
}

async function runChildReconstructionCore({
  publicationRecord,
  restoredAppArtifacts = null,
  restoredMediaArtifacts = null,
  engineDetails = null,
  freshTarget,
  denyPaths = [],
  limits = {},
  simulated = false,
  expected = null,
  descriptorDigest = null
}, reconstructModulePath) {
  const startTime = Date.now();
  if (!freshTarget || typeof freshTarget !== 'string') {
    throw new IntegrationContractError('TARGET_REQUIRED', 'freshTarget is required');
  }
  const resolvedTarget = fs.existsSync(freshTarget) ? fs.realpathSync(freshTarget) : path.resolve(freshTarget);

  // Verify that all denyPaths POSITIVELY exist outside the namespace first
  for (const p of denyPaths) {
    if (!p || typeof p !== 'string' || !fs.existsSync(p)) {
      throw new IntegrationContractError(
        'DENIAL_PROBE_PATH_MISSING',
        `Source path for denial verification must positively exist outside before testing namespace: ${p}`
      );
    }
  }
  const canonicalDenyPaths = Object.freeze(denyPaths.map(p => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p))).sort());

  const workspaceRoot = path.resolve(__dirname, '../../..');

  if (engineDetails) {
    if (!['restic', 'borg'].includes(engineDetails.engineName)) {
      throw new IntegrationContractError('UNKNOWN_ENGINE', `Unknown engine: ${engineDetails.engineName}`);
    }
    if (!engineDetails.appNativeId || typeof engineDetails.appNativeId !== 'string' ||
        !engineDetails.mediaNativeId || typeof engineDetails.mediaNativeId !== 'string') {
      throw new IntegrationContractError('MISSING_ARCHIVE_ID', 'appNativeId and mediaNativeId are required');
    }
    if (!/^[0-9a-f]{64}$/.test(engineDetails.appNativeId) || !/^[0-9a-f]{64}$/.test(engineDetails.mediaNativeId)) {
      throw new IntegrationContractError('INVALID_ARCHIVE_ID', `Native archive IDs must be 64-hex strings, got: ${engineDetails.appNativeId}, ${engineDetails.mediaNativeId}`);
    }

    if (reconstructModulePath !== RECONSTRUCT_SNAPSHOT_B) {
      if (!publicationRecord || typeof publicationRecord !== 'object') {
        throw new IntegrationContractError('PUBLICATION_RECORD_REQUIRED', 'publicationRecord is required for engine extraction');
      }
      validatePublicationWire(publicationRecord);

      const receipts = publicationRecord.engine_receipts;
      if (!Array.isArray(receipts) || receipts.length === 0) {
        throw new IntegrationContractError('PUBLICATION_RECEIPTS_REQUIRED', 'publicationRecord must contain engine_receipts');
      }

      const engineReceipts = receipts.filter(r => r.engine === engineDetails.engineName);
      if (engineReceipts.length !== 1) {
        throw new IntegrationContractError('ENGINE_RECEIPT_DUPLICATE_OR_MISSING', `Expected exactly 1 receipt for engine ${engineDetails.engineName}, found ${engineReceipts.length}`);
      }
      const engineReceipt = engineReceipts[0];
      if (engineReceipt.receipt_status !== 'VERIFIED_NATIVE' || engineReceipt.simulated === true) {
        throw new IntegrationContractError('NATIVE_RECEIPT_REQUIRED', `Receipt for engine ${engineDetails.engineName} is not verified native`);
      }

      if (engineReceipt.app?.native_id !== engineDetails.appNativeId || engineReceipt.media?.native_id !== engineDetails.mediaNativeId) {
        throw new IntegrationContractError(
          'ARCHIVE_ID_MISMATCH',
          `engineDetails IDs do not match publication receipts for ${engineDetails.engineName}`
        );
      }
    }

    if (engineDetails.binPath) {
      const expectedSha = engineDetails.engineName === 'restic' ? RESTIC_SHA256 : BORG_SHA256;
      verifyBinary(engineDetails.binPath, expectedSha);
    }
  }

  const parentNodeModules = fs.realpathSync(path.resolve(path.dirname(require.resolve('jsonc-parser/package.json')), '..'));
  if (!fs.statSync(parentNodeModules).isDirectory()) throw new Error('Required dependency tree is unavailable');
  const admittedNode = fs.realpathSync(process.execPath);

  const preflightBoundSources = [
    '/usr',
    '/lib',
    fs.existsSync('/lib64') ? '/lib64' : null,
    fs.existsSync('/bin') && !fs.lstatSync('/bin').isSymbolicLink() ? '/bin' : null,
    path.join(workspaceRoot, 'lib'),
    __dirname,
    resolvedTarget,
    parentNodeModules,
    admittedNode,
    engineDetails?.binPath ? path.resolve(engineDetails.binPath) : null,
    engineDetails?.appRepo ? path.resolve(engineDetails.appRepo) : null,
    engineDetails?.mediaRepo ? path.resolve(engineDetails.mediaRepo) : null,
    restoredAppArtifacts ? path.resolve(restoredAppArtifacts) : null,
    restoredMediaArtifacts ? path.resolve(restoredMediaArtifacts) : null
  ].filter(Boolean);

  const canonicalBoundSources = preflightBoundSources.map(bp => (fs.existsSync(bp) ? fs.realpathSync(bp) : path.resolve(bp)));

  for (const p of denyPaths) {
    const resolvedP = path.resolve(p);
    const canonicalP = fs.realpathSync(p);
    for (let i = 0; i < preflightBoundSources.length; i++) {
      const boundRaw = preflightBoundSources[i];
      const boundCanon = canonicalBoundSources[i];
      if (isPathOverlapping(canonicalP, boundRaw) || isPathOverlapping(canonicalP, boundCanon) ||
          isPathOverlapping(resolvedP, boundRaw) || isPathOverlapping(resolvedP, boundCanon)) {
        throw new IntegrationContractError(
          'DENIED_PATH_IN_BOUND_TREE',
          `DENIED_PATH_IN_BOUND_TREE: Denied source path ${p} (${canonicalP}) overlaps with bound container path ${boundRaw}`
        );
      }
    }
  }

  const bwrapReady = isBwrapAvailable();
  if (!simulated && !bwrapReady) {
    throw new IntegrationContractError(
      'BWRAP_UNAVAILABLE',
      'Native proof requires bubblewrap (bwrap) for source-inaccessible isolation; falling back to unisolated process is forbidden.'
    );
  }

  // Delay all target creation until the denial set and fixed decoder are admitted.
  fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o700 });

  let recoveryDir = null;
  if (engineDetails) {
    recoveryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-independent-recovery-'));
    fs.chmodSync(recoveryDir, 0o700);
    const files = [['app-password', engineDetails.appKeyHolder], ['media-password', engineDetails.mediaKeyHolder],
      ...(engineDetails.engineName === 'borg' ? [['app-exported-key', engineDetails.appExportKeyHolder], ['media-exported-key', engineDetails.mediaExportKeyHolder]] : [])];
    try {
      for (const [name, source] of files) {
        if (!source) throw new Error('Separately retained recovery material is missing');
        assertRegularFileAndPermissions(source);
        fs.copyFileSync(source, path.join(recoveryDir, name), fs.constants.COPYFILE_EXCL);
        fs.chmodSync(path.join(recoveryDir, name), 0o600);
      }
    } catch (error) { fs.rmSync(recoveryDir, { recursive: true }); throw error; }
  }

  const probeDenyPaths = simulated && !bwrapReady ? [] : Array.from(new Set([
    ...canonicalDenyPaths,
    ...denyPaths.map(p => path.resolve(p))
  ]));

  const childScriptPayload = {
    publicationRecord,
    denyPaths: probeDenyPaths,
    targetDir: resolvedTarget,
    limits,
    reconstructModulePath,
    expected,
    descriptorDigest,
    engineDetails: engineDetails ? {
      engineName: engineDetails.engineName,
      binPath: engineDetails.binPath ? path.resolve(engineDetails.binPath) : null,
      appRepo: engineDetails.appRepo ? path.resolve(engineDetails.appRepo) : null,
      mediaRepo: engineDetails.mediaRepo ? path.resolve(engineDetails.mediaRepo) : null,
      appNativeId: engineDetails.appNativeId,
      appSnapshotTag: engineDetails.appSnapshotTag,
      mediaNativeId: engineDetails.mediaNativeId,
      mediaSnapshotTag: engineDetails.mediaSnapshotTag,
      appKeyHolder: '/recovery/app-password',
      mediaKeyHolder: '/recovery/media-password',
      appExportKeyHolder: '/recovery/app-exported-key',
      mediaExportKeyHolder: '/recovery/media-exported-key'
    } : null,
    directAppDir: restoredAppArtifacts ? path.resolve(restoredAppArtifacts) : null,
    directMediaDir: restoredMediaArtifacts ? path.resolve(restoredMediaArtifacts) : null
  };

  const childScript = `
    'use strict';
    const fs = require('fs');
    const path = require('path');
    const { execFileSync } = require('child_process');
    const payload = ${JSON.stringify(childScriptPayload)};
    const { reconstructFromArtifacts } = require(payload.reconstructModulePath);

    // 1. Rigorous denial proof: verify child cannot access any denied source path
    const denyEvidence = [];
    for (const p of payload.denyPaths) {
      if (fs.existsSync(p)) {
        throw new Error('DENIAL_VERIFICATION_FAILED: denied source path was accessible: ' + p);
      }
      try {
        fs.statSync(p);
        throw new Error('DENIAL_VERIFICATION_FAILED: stat succeeded on denied source path: ' + p);
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'EACCES') {
          throw err;
        }
        denyEvidence.push({ path: p, code: err.code });
      }
    }

    let finalAppDir = payload.directAppDir;
    let finalMediaDir = payload.directMediaDir;

    // 2. Perform in-namespace vendor extraction if engine details provided
    if (payload.engineDetails) {
      const ed = payload.engineDetails;
      finalAppDir = '/tmp/vendor-extracted-app';
      finalMediaDir = '/tmp/vendor-extracted-media';
      fs.mkdirSync(finalAppDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(finalMediaDir, { recursive: true, mode: 0o700 });

      if (ed.engineName === 'restic') {
        const envApp = { ...process.env, RESTIC_PASSWORD_FILE: ed.appKeyHolder, RESTIC_CACHE_DIR: '/tmp/restic-cache' };
        if (ed.appKeyHolder && fs.existsSync(ed.appKeyHolder)) {
          envApp.RESTIC_PASSWORD_FILE = ed.appKeyHolder;
        }
        execFileSync(ed.binPath, ['restore', ed.appNativeId, '--repo', ed.appRepo, '--target', finalAppDir, '--no-lock'], { env: envApp, stdio: 'pipe' });

        const envMedia = { ...process.env, RESTIC_PASSWORD_FILE: ed.mediaKeyHolder, RESTIC_CACHE_DIR: '/tmp/restic-cache' };
        if (ed.mediaKeyHolder && fs.existsSync(ed.mediaKeyHolder)) {
          envMedia.RESTIC_PASSWORD_FILE = ed.mediaKeyHolder;
        }
        execFileSync(ed.binPath, ['restore', ed.mediaNativeId, '--repo', ed.mediaRepo, '--target', finalMediaDir, '--no-lock'], { env: envMedia, stdio: 'pipe' });
      } else if (ed.engineName === 'borg') {
        // Import requires a lock. Work only on disposable ciphertext copies in
        // the namespace; the original protected repositories remain read-only.
        fs.mkdirSync('/tmp/recovery-repositories', { mode: 0o700 });
        fs.cpSync(ed.appRepo, '/tmp/recovery-repositories/app', { recursive: true, preserveTimestamps: true });
        fs.cpSync(ed.mediaRepo, '/tmp/recovery-repositories/media', { recursive: true, preserveTimestamps: true });
        ed.appRepo = '/tmp/recovery-repositories/app';
        ed.mediaRepo = '/tmp/recovery-repositories/media';
        const cleanHome = '/tmp/borg-home';
        fs.mkdirSync(cleanHome, { recursive: true, mode: 0o700 });
        const cleanCache = '/tmp/borg-cache';
        fs.mkdirSync(cleanCache, { recursive: true, mode: 0o700 });
        const cleanSecurity = '/tmp/borg-security';
        fs.mkdirSync(cleanSecurity, { recursive: true, mode: 0o700 });

        const keysParentDir = '/tmp/fresh-borg-recovery-keys';

        const baseBorgEnv = {
          ...process.env,
          HOME: cleanHome,
          TMPDIR: cleanHome,
          BORG_CACHE_DIR: cleanCache,
          BORG_SECURITY_DIR: cleanSecurity,
          BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK: 'no',
          BORG_RELOCATED_REPO_ACCESS_IS_OK: 'yes'
        };

        const envApp = {
          ...baseBorgEnv,
          BORG_PASSCOMMAND: '/usr/bin/cat ' + ed.appKeyHolder,
          BORG_KEYS_DIR: path.join(keysParentDir, 'app-keys')
        };
        fs.mkdirSync(envApp.BORG_KEYS_DIR, { recursive: true, mode: 0o700 });
        execFileSync(ed.binPath, ['key', 'import', ed.appRepo, ed.appExportKeyHolder], { env: envApp, stdio: 'pipe' });
        const checkBorgSelection = (repo, name, id, env) => {
          if (!/^[0-9a-f]{64}$/.test(id || '')) throw new Error('Exact native Borg archive ID is required');
          const listing = JSON.parse(execFileSync(ed.binPath, ['--bypass-lock', 'list', '--json', repo], { env, encoding: 'utf8', stdio: 'pipe' }));
          const matches = listing.archives.filter(archive => archive.name === name);
          if (matches.length !== 1 || matches[0].id !== id) throw new Error('Borg tag does not resolve to the pinned archive ID');
        };
        checkBorgSelection(ed.appRepo, ed.appSnapshotTag, ed.appNativeId, envApp);
        execFileSync(ed.binPath, ['--bypass-lock', 'extract', ed.appRepo + '::' + ed.appSnapshotTag], {
          cwd: finalAppDir,
          env: envApp,
          stdio: 'pipe'
        });
        checkBorgSelection(ed.appRepo, ed.appSnapshotTag, ed.appNativeId, envApp);

        const envMedia = {
          ...baseBorgEnv,
          BORG_PASSCOMMAND: '/usr/bin/cat ' + ed.mediaKeyHolder,
          BORG_KEYS_DIR: path.join(keysParentDir, 'media-keys')
        };
        fs.mkdirSync(envMedia.BORG_KEYS_DIR, { recursive: true, mode: 0o700 });
        execFileSync(ed.binPath, ['key', 'import', ed.mediaRepo, ed.mediaExportKeyHolder], { env: envMedia, stdio: 'pipe' });
        checkBorgSelection(ed.mediaRepo, ed.mediaSnapshotTag, ed.mediaNativeId, envMedia);
        execFileSync(ed.binPath, ['--bypass-lock', 'extract', ed.mediaRepo + '::' + ed.mediaSnapshotTag], {
          cwd: finalMediaDir,
          env: envMedia,
          stdio: 'pipe'
        });
        checkBorgSelection(ed.mediaRepo, ed.mediaSnapshotTag, ed.mediaNativeId, envMedia);
      }
    }

    // 3. Execute strict reconstruction from restored artifacts
    Promise.resolve().then(async () => {
      const result = await reconstructFromArtifacts({
        publicationRecord: payload.publicationRecord,
        restoredAppArtifacts: finalAppDir,
        restoredMediaArtifacts: finalMediaDir,
        freshTarget: payload.targetDir,
        limits: payload.limits,
        denyPaths: payload.denyPaths,
        expected: payload.expected,
        descriptorDigest: payload.descriptorDigest
      });
      const output = {
        ...result,
        sourceDenied: denyEvidence.length > 0,
        denyEvidence
      };
      console.log(JSON.stringify(output));
    }).catch(err => {
      console.error(err && err.stack ? err.stack : err);
      process.exit(1);
    });
  `;

  if (bwrapReady) {
    const setupStart = Date.now();
    const tmpChildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-bwrap-child-'));
    fs.chmodSync(tmpChildDir, 0o700);

    const scriptFile = path.join(tmpChildDir, 'child-reconstruct.js');
    fs.writeFileSync(scriptFile, childScript, { mode: 0o600 });

    const bwrapArgs = [
      '--unshare-all',
      '--new-session',
      '--die-with-parent',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/lib', '/lib',
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--ro-bind', path.join(workspaceRoot, 'lib'), path.join(workspaceRoot, 'lib'),
      '--ro-bind', __dirname, __dirname,
      '--bind', resolvedTarget, resolvedTarget,
      '--ro-bind', scriptFile, '/tmp/child-reconstruct.js'
    ];

    if (fs.existsSync('/lib64')) {
      bwrapArgs.push('--ro-bind', '/lib64', '/lib64');
    }
    if (fs.existsSync('/bin') && !fs.lstatSync('/bin').isSymbolicLink()) {
      bwrapArgs.push('--ro-bind', '/bin', '/bin');
    }

    // Add node_modules from parent if outside workspace
    // Resolve the actual admitted dependency tree; no personal checkout fallback.
    bwrapArgs.push('--ro-bind', parentNodeModules, parentNodeModules);
    // The full gate uses its fingerprinted Node distribution, not /usr/bin/node.
    // Admit that exact executable, not its surrounding private toolset/cache.
    bwrapArgs.push('--ro-bind', admittedNode, admittedNode);

    // Mount engine binary, repositories and keys read-only if native
    if (engineDetails) {
      bwrapArgs.push('--ro-bind', recoveryDir, '/recovery');
      if (engineDetails.binPath && fs.existsSync(engineDetails.binPath)) {
        bwrapArgs.push('--ro-bind', path.resolve(engineDetails.binPath), path.resolve(engineDetails.binPath));
      }
      if (engineDetails.appRepo && fs.existsSync(engineDetails.appRepo)) {
        bwrapArgs.push('--ro-bind', path.resolve(engineDetails.appRepo), path.resolve(engineDetails.appRepo));
      }
      if (engineDetails.mediaRepo && fs.existsSync(engineDetails.mediaRepo)) {
        bwrapArgs.push('--ro-bind', path.resolve(engineDetails.mediaRepo), path.resolve(engineDetails.mediaRepo));
      }
    } else {
      if (restoredAppArtifacts && fs.existsSync(restoredAppArtifacts)) {
        bwrapArgs.push('--ro-bind', path.resolve(restoredAppArtifacts), path.resolve(restoredAppArtifacts));
      }
      if (restoredMediaArtifacts && fs.existsSync(restoredMediaArtifacts)) {
        bwrapArgs.push('--ro-bind', path.resolve(restoredMediaArtifacts), path.resolve(restoredMediaArtifacts));
      }
    }

    bwrapArgs.push(process.execPath, '/tmp/child-reconstruct.js');

    const setupMs = Date.now() - setupStart;

    let res;
    try {
      res = spawnSync('bwrap', bwrapArgs, {
        env: {
          HOME: '/tmp', TMPDIR: '/tmp', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8',
          NODE_PATH: parentNodeModules
        },
        encoding: 'utf8',
        timeout: 90000,
        maxBuffer: 8 * 1024 * 1024
      });
    } finally {
      if (fs.existsSync(tmpChildDir)) {
        fs.rmSync(tmpChildDir, { recursive: true, force: true });
      }
      if (recoveryDir) fs.rmSync(recoveryDir, { recursive: true });
    }

    if (res.status !== 0 || res.error) {
      const errMsg = res.stderr || res.error?.message || `bwrap exited with status ${res.status}`;
      throw new ReconstructionError(`bwrap child reconstruction failed: ${errMsg}`, { status: res.status, stderr: res.stderr });
    }

    let parsed;
    try {
      const outLines = (res.stdout || '').trim().split('\n');
      const lastLine = outLines[outLines.length - 1];
      parsed = JSON.parse(lastLine);
    } catch (err) {
      throw new ReconstructionError(`Failed to parse bwrap child reconstruction output: ${err.message}`, { stdout: res.stdout, stderr: res.stderr });
    }

    const result = Object.freeze({
      ...parsed,
      namespaceType: 'bwrap',
      setupMs,
      executionMs: Date.now() - startTime
    });

    if (!simulated && engineDetails && publicationRecord && parsed.tablesReconstructed === 41 && canonicalDenyPaths.length > 0 && reconstructModulePath !== RECONSTRUCT_SNAPSHOT_B) {
      reconstructionOrigins.set(result, Object.freeze({
        qualifying: true,
        engine: engineDetails.engineName,
        appNativeId: engineDetails.appNativeId,
        mediaNativeId: engineDetails.mediaNativeId,
        targetDir: resolvedTarget,
        denyPaths: canonicalDenyPaths,
        publicationId: publicationRecord.publication_id,
        publicationSha256: publicationRecord.sha256,
        sealSha256: publicationRecord.seal_sha256,
        descriptorSha256: publicationRecord.descriptor_sha256,
        publicationRecordCanonical: canonicalJson(publicationRecord),
        childCanonicalResult: canonicalJson(result),
        namespaceType: 'bwrap',
        simulated: false,
        registeredAt: Date.now()
      }));
    }

    return result;
  }

  // Fallback ONLY permitted for explicit simulated mode
  const setupStart = Date.now();
  const tmpChildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-proc-child-'));
  fs.chmodSync(tmpChildDir, 0o700);

  const scriptFile = path.join(tmpChildDir, 'child-reconstruct.js');
  fs.writeFileSync(scriptFile, childScript, { mode: 0o600 });
  const setupMs = Date.now() - setupStart;

  let res;
  try {
    res = spawnSync(process.execPath, [scriptFile], {
      encoding: 'utf8',
      timeout: 60000,
      env: {
        HOME: tmpChildDir,
        TMPDIR: tmpChildDir,
        PATH: process.env.PATH,
        NODE_PATH: parentNodeModules
      }
    });
  } finally {
    if (fs.existsSync(tmpChildDir)) {
      fs.rmSync(tmpChildDir, { recursive: true, force: true });
    }
    if (recoveryDir) fs.rmSync(recoveryDir, { recursive: true });
  }

  if (res.status !== 0 || res.error) {
    const errMsg = res.stderr || res.error?.message || `Child process exited with status ${res.status}`;
    throw new ReconstructionError(`Child reconstruction failed: ${errMsg}`, { status: res.status, stderr: res.stderr });
  }

  let parsed;
  try {
    const outLines = (res.stdout || '').trim().split('\n');
    const lastLine = outLines[outLines.length - 1];
    parsed = JSON.parse(lastLine);
  } catch (err) {
    throw new ReconstructionError(`Failed to parse child reconstruction output: ${err.message}`, { stdout: res.stdout });
  }

  return Object.freeze({
    ...parsed,
    namespaceType: 'isolated-process',
    setupMs,
    executionMs: Date.now() - startTime
  });
}

const RECONSTRUCT_DEFAULT = path.resolve(__dirname, './reconstruct.js');
const RECONSTRUCT_V11_WEIGHT_PREFERENCE = path.resolve(__dirname, './reconstruct-v11.js');
const RECONSTRUCT_SNAPSHOT_B = path.resolve(__dirname, './reconstruct-snapshot.js');
const DECODER_SELECTOR_KEYS = Object.freeze([
  'modulePath', 'reconstructModulePath', 'reconstructionModulePath', 'decoderFamily',
  'allowWeightPreference', 'weightPreferenceEnabled'
]);

function assertNoCallerDecoderSelector(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new IntegrationContractError('RECONSTRUCTION_OPTIONS_INVALID', 'Reconstruction options must be an object');
  }
  for (const key of DECODER_SELECTOR_KEYS) {
    if (Object.prototype.hasOwnProperty.call(options, key)) {
      throw new IntegrationContractError('RECONSTRUCTION_DECODER_SELECTOR_FORBIDDEN',
        'Decoder selection is fixed by the authenticated entry point');
    }
  }
}

async function runChildReconstruction(options = {}) {
  assertNoCallerDecoderSelector(options);
  return runChildReconstructionCore(options, RECONSTRUCT_DEFAULT);
}

async function runV11QualifiedChildReconstruction(options = {}) {
  assertNoCallerDecoderSelector(options);
  const { comparisonProof, controlCutRecord, expectedCut, ...childOptions } = options;
  const proofReader = require('./pilot-component-comparison-proof');
  const candidate = proofReader.getAuthenticatedWeightPreferenceCandidate(comparisonProof, expectedCut);
  if (!controlCutRecord || !childOptions.publicationRecord ||
      canonicalJson(controlCutRecord.publication) !== canonicalJson(childOptions.publicationRecord)) {
    throw new IntegrationContractError('COMPARISON_PROOF_PUBLICATION_MISMATCH',
      'Publication must exactly match the authenticated control-cut record');
  }
  require('./pilot-control-comparison-binding').validateControlCutBinding({
    record: controlCutRecord,
    candidate,
    enrollment: comparisonProof.enrollment,
    expected: expectedCut
  });
  return runChildReconstructionCore(childOptions, RECONSTRUCT_V11_WEIGHT_PREFERENCE);
}

async function runSnapshotBChildReconstruction(options = {}) {
  assertNoCallerDecoderSelector(options);
  return runChildReconstructionCore(options, RECONSTRUCT_SNAPSHOT_B);
}

function getReconstructionOrigin(childResult) {
  if (!childResult || typeof childResult !== 'object') return null;
  const origin = reconstructionOrigins.get(childResult);
  if (!origin) return null;
  return Object.freeze({
    ...origin,
    denyPaths: Object.freeze([...origin.denyPaths])
  });
}

function hasReconstructionOrigin(childResult) {
  if (!childResult || typeof childResult !== 'object') return false;
  return reconstructionOrigins.has(childResult);
}

function assertReconstructionOriginMatches({ childReconstruction, engine, restoredTarget, seal, capture, requiredDenialPaths = [] }) {
  if (!childReconstruction || typeof childReconstruction !== 'object') {
    throw new IntegrationContractError('RECONSTRUCTION_RESULT_REQUIRED', 'RECONSTRUCTION_RESULT_REQUIRED: childReconstruction must be provided');
  }
  const origin = reconstructionOrigins.get(childReconstruction);
  if (!origin || !origin.qualifying) {
    throw new IntegrationContractError('UNREGISTERED_RECONSTRUCTION_ORIGIN', 'UNREGISTERED_RECONSTRUCTION_ORIGIN: childReconstruction has no registered qualifying bwrap origin');
  }

  if (origin.engine !== engine) {
    throw new IntegrationContractError('ENGINE_MISMATCH', `ENGINE_MISMATCH: Reconstruction engine (${origin.engine}) does not match expected engine (${engine})`);
  }

  const canonicalTarget = fs.existsSync(restoredTarget) ? fs.realpathSync(restoredTarget) : path.resolve(restoredTarget);
  if (origin.targetDir !== canonicalTarget) {
    throw new IntegrationContractError('TARGET_MISMATCH', `TARGET_MISMATCH: Reconstruction targetDir (${origin.targetDir}) does not match expected restoredTarget (${canonicalTarget})`);
  }

  if (seal && seal.sha256 && origin.sealSha256 !== seal.sha256) {
    throw new IntegrationContractError('SEAL_MISMATCH', `SEAL_MISMATCH: Reconstruction seal (${origin.sealSha256}) does not match expected seal (${seal.sha256})`);
  }

  if (capture?.manifest?.sha256 && origin.descriptorSha256 !== capture.manifest.sha256) {
    throw new IntegrationContractError('CAPTURE_MISMATCH', `CAPTURE_MISMATCH: Reconstruction descriptor (${origin.descriptorSha256}) does not match capture manifest (${capture.manifest.sha256})`);
  }

  if (Array.isArray(requiredDenialPaths) && requiredDenialPaths.length > 0) {
    const missing = requiredDenialPaths.filter(p => !origin.denyPaths.includes(p));
    if (missing.length > 0) {
      throw new IntegrationContractError('DENIAL_PATHS_INCOMPLETE', `DENIAL_PATHS_INCOMPLETE: Child reconstruction denyPaths missing required source context paths: ${missing.join(', ')}`);
    }
  }

  return Object.freeze({
    ...origin,
    denyPaths: Object.freeze([...origin.denyPaths])
  });
}

module.exports = {
  isBwrapAvailable,
  runChildReconstruction,
  runV11QualifiedChildReconstruction,
  runSnapshotBChildReconstruction,
  hasReconstructionOrigin,
  getReconstructionOrigin,
  assertReconstructionOriginMatches
};
