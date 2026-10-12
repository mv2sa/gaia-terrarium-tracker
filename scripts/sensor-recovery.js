#!/usr/bin/env node
'use strict';

const path = require('path');
const nodeFs = require('fs');
const Database = require('better-sqlite3');
const {
  openSensorRecoveryRuntime,
  getRecoveryEpoch,
  materializeR1,
  prepareRecovery,
  intakeAttestation,
  stageRecovery,
  activateRecovery,
  markReady,
  recoveryReadiness,
  assertTailReadiness,
  createR1Error,
  ERROR_CODES
} = require('../lib/sensor-recovery-runtime');
const { openDla, restoreDla } = require('../lib/sensor-authority-dla');
const { normalizeRecoveryProtectedRoots } = require('../lib/sensor-recovery-paths-guards');
const { exactKeys, canonicalBytes, sha256 } = require('../lib/sensor-recovery-canonical-types');
const {
  PROOF_VERSION,
  loadPinnedOwnerInput,
  readRecoveryProvenance,
  assertRecoveryProvenance
} = require('../lib/sensor-recovery-runtime/ledger');
const { assertPrivateDestination, writeExclusivePrivateFile } = require('../lib/sensor-recovery-runtime/files');
const {
  readVerifiedDlaIdentity,
  hashPrivateArtifactTree,
  deriveRestoreIdentity
} = require('../lib/sensor-recovery-runtime/provenance');

function parseArgs(argv) {
  const args = {
    subcommand: null,
    apply: false,
    confirm: null,
    r1Db: null,
    dlaDb: null,
    archiveDir: null,
    recoveryRoot: null,
    recoveryId: null,
    jobId: null,
    archiveSha256: null,
    dlaRootSha256: null,
    ownerInput: null,
    authDir: null,
    inPath: null,
    outPath: null,
    pairPath: null,
    attestationPath: null,
    authorizationPath: null,
    receiptPath: null,
    protectedRoots: null,
    json: false,
    isolatedLoopback: false
  };

  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      args.apply = true;
    } else if (arg.startsWith('--confirm=')) {
      args.confirm = arg.slice('--confirm='.length);
    } else if (arg === '--confirm') {
      args.confirm = argv[++i];
    } else if (arg.startsWith('--r1-db=')) {
      args.r1Db = arg.slice('--r1-db='.length);
    } else if (arg.startsWith('--dla-db=')) {
      args.dlaDb = arg.slice('--dla-db='.length);
    } else if (arg.startsWith('--archive-dir=')) {
      args.archiveDir = arg.slice('--archive-dir='.length);
    } else if (arg.startsWith('--recovery-root=')) {
      args.recoveryRoot = arg.slice('--recovery-root='.length);
    } else if (arg.startsWith('--recovery-id=')) {
      args.recoveryId = arg.slice('--recovery-id='.length);
    } else if (arg.startsWith('--job-id=')) {
      args.jobId = arg.slice('--job-id='.length);
    } else if (arg.startsWith('--archive-sha256=')) {
      args.archiveSha256 = arg.slice('--archive-sha256='.length);
    } else if (arg.startsWith('--dla-root-sha256=')) {
      args.dlaRootSha256 = arg.slice('--dla-root-sha256='.length);
    } else if (arg.startsWith('--owner-input=')) {
      args.ownerInput = arg.slice('--owner-input='.length);
    } else if (arg.startsWith('--auth-dir=')) {
      args.authDir = arg.slice('--auth-dir='.length);
    } else if (arg.startsWith('--in=')) {
      args.inPath = arg.slice('--in='.length);
    } else if (arg.startsWith('--out=')) {
      args.outPath = arg.slice('--out='.length);
    } else if (arg.startsWith('--pair=')) {
      args.pairPath = arg.slice('--pair='.length);
    } else if (arg.startsWith('--attestation=')) {
      args.attestationPath = arg.slice('--attestation='.length);
    } else if (arg.startsWith('--authorization=')) {
      args.authorizationPath = arg.slice('--authorization='.length);
    } else if (arg.startsWith('--receipt=')) {
      args.receiptPath = arg.slice('--receipt='.length);
    } else if (arg.startsWith('--protected-roots=')) {
      args.protectedRoots = JSON.parse(arg.slice('--protected-roots='.length));
    } else if (arg === '--json') {
      args.json = true;
    } else if (arg === '--isolated-loopback') {
      args.isolatedLoopback = true;
    } else if (!arg.startsWith('--')) {
      positional.push(arg);
    }
  }

  args.subcommand = positional[0] || null;
  return args;
}

function assertNoProtectedOverlap(targetPath, protectedRoots, fsImpl) {
  if (!targetPath || !protectedRoots) return;
  const roots = normalizeRecoveryProtectedRoots(protectedRoots);
  let resolvedTarget;
  try {
    resolvedTarget = fsImpl.realpathSync(targetPath);
  } catch (_) {
    resolvedTarget = path.resolve(targetPath);
  }

  for (const root of roots) {
    let resolvedRoot;
    try {
      resolvedRoot = fsImpl.realpathSync(root.path);
    } catch (_) {
      resolvedRoot = path.resolve(root.path);
    }
    if (resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      throw createR1Error(
        ERROR_CODES.R1_PROTECTED_PATH,
        `Refusing operation: path '${targetPath}' overlaps protected production authority storage '${root.path}'.`,
        403
      );
    }
  }
}

function assertValidConfirmation(apply, confirm, expectedBinding) {
  if (!apply) return;
  const { recoveryId, dlaRootSha256, archiveSha256 } = expectedBinding;
  const valid = typeof recoveryId === 'string' && /^[0-9a-f]{32}$/.test(recoveryId) &&
    typeof dlaRootSha256 === 'string' && /^[0-9a-f]{64}$/.test(dlaRootSha256) &&
    typeof archiveSha256 === 'string' && /^[0-9a-f]{64}$/.test(archiveSha256);
  const expectedConfirm = valid ? `${recoveryId}:${dlaRootSha256}:${archiveSha256}` : null;
  if (!expectedConfirm || typeof confirm !== 'string' || confirm !== expectedConfirm) {
    throw createR1Error(
      ERROR_CODES.R1_CLI_INVALID,
      'Apply requires an exact confirmation string with a complete verified recovery ID, DLA root, and archive SHA-256 binding.',
      400
    );
  }
}

function requireProtectedRootsForApply(apply, protectedRoots) {
  if (apply && (!protectedRoots || typeof protectedRoots !== 'object' || Array.isArray(protectedRoots))) {
    throw createR1Error(
      ERROR_CODES.R1_PROTECTED_PATH,
      'Apply requires explicit protected live, notes, and auth roots.',
      403
    );
  }
}

function readR1MaterializationBinding(r1) {
  const row = r1.prepare(
    'SELECT archive_sha256, dla_root_sha256, materialization_proof_blob, materialization_proof_sha256 FROM sensor_recovery_owner_input WHERE singleton=1'
  ).get();
  if (!row) throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'R1 has no verified materialization provenance.', 409);
  let proof;
  try { proof = JSON.parse(row.materialization_proof_blob); } catch (_) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'R1 materialization provenance is corrupt.', 409);
  }
  try {
    exactKeys(proof, [
      'contract_version', 'recovery_id', 'archive_sha256', 'dla_root_sha256', 'job_id', 'r1_identity_sha256'
    ], 'materialization_proof');
  } catch (_) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'R1 materialization provenance fields are invalid.', 409);
  }
  const proofBytes = canonicalBytes(proof);
  if (proof.contract_version !== PROOF_VERSION || proofBytes.toString('utf8') !== row.materialization_proof_blob ||
      sha256(proofBytes) !== row.materialization_proof_sha256 ||
      proof.archive_sha256 !== row.archive_sha256 || proof.dla_root_sha256 !== row.dla_root_sha256 ||
      !/^[0-9a-f]{64}$/.test(proof.r1_identity_sha256)) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'R1 materialization provenance verification failed.', 409);
  }
  if (typeof readRecoveryProvenance !== 'function' || typeof assertRecoveryProvenance !== 'function') {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'R1 source provenance ledger API is unavailable.', 500);
  }
  const sourceIdentity = readRecoveryProvenance(r1);
  assertRecoveryProvenance(r1, sourceIdentity);
  if (sourceIdentity.archiveSha256 !== proof.archive_sha256 ||
      sourceIdentity.dlaRootSha256 !== proof.dla_root_sha256 ||
      sourceIdentity.recoveryId !== proof.recovery_id ||
      sourceIdentity.jobId !== proof.job_id) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'R1 source identity differs from its materialization proof.', 409);
  }
  return sourceIdentity;
}

function readPinnedR1Binding(r1) {
  const materialization = readR1MaterializationBinding(r1);
  let owner;
  try { owner = loadPinnedOwnerInput(r1); } catch (_) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'R1 has no verified Owner recovery identity.', 409);
  }
  if (owner.value.recovery_id !== materialization.recoveryId ||
      owner.value.archive_sha256 !== materialization.archiveSha256 ||
      owner.value.dla_root_sha256 !== materialization.dlaRootSha256) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Pinned Owner input differs from R1 materialization provenance.', 409);
  }
  return materialization;
}

function writeOptionalArtifact(fsImpl, outPath, value) {
  if (!outPath) return false;
  writeExclusivePrivateFile(outPath, Buffer.from(JSON.stringify(value, null, 2), 'utf8'), fsImpl);
  return true;
}

function validateArtifactOutput(outPath, fsImpl) {
  if (outPath) assertPrivateDestination(outPath, fsImpl);
}

function closeOptionalDatabase(database) {
  if (!database) return false;
  database.close();
  return true;
}

function openOptionalDla(dbPath, { Database, fsImpl }) {
  return dbPath ? openDla({ dbPath, Database, fs: fsImpl }) : null;
}

function handleStatus(args, { Database, fsImpl }) {
  assertNoProtectedOverlap(args.r1Db, args.protectedRoots, fsImpl);
  const r1 = openSensorRecoveryRuntime({
    dbPath: args.r1Db,
    Database,
    fs: fsImpl,
    readonly: true
  });
  try {
    const readiness = recoveryReadiness(r1);
    const epoch = getRecoveryEpoch(r1);
    const nodes = r1.prepare('SELECT node_id, fresh_credential_id, operation_id FROM sensor_recovery_nodes ORDER BY node_id').all();
    const seals = r1.prepare('SELECT producer_id, generation_id, terrarium_id, label, final_sequence FROM sensor_recovery_tail_seals ORDER BY producer_id, generation_id').all();
    const attestations = r1.prepare('SELECT node_id, attestation_sha256 FROM sensor_recovery_attestations ORDER BY node_id').all();
    const activations = r1.prepare('SELECT node_id, receipt_sha256 FROM sensor_recovery_activations ORDER BY node_id').all();

    return {
      subcommand: 'status',
      readiness,
      epoch,
      nodes,
      seals,
      attestations,
      activations
    };
  } finally {
    r1.close();
  }
}

async function handleRestoreDla(args, { Database, fsImpl, restore = restoreDla }) {
  assertNoProtectedOverlap(args.recoveryRoot, args.protectedRoots, fsImpl);
  const artifact = hashPrivateArtifactTree(args.archiveDir, { fs: fsImpl });
  const manifestText = new TextDecoder('utf-8', { fatal: true }).decode(artifact.manifestBytes);
  const manifest = JSON.parse(manifestText);
  const subdocument = manifest.sensor_authority || manifest;
  const dlaRootSha256 = subdocument && subdocument.dla_root;
  if (typeof dlaRootSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(dlaRootSha256)) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Archive does not contain a verified DLA root.', 400);
  }
  const restoreIdentity = deriveRestoreIdentity(artifact.archiveSha256);
  if ((args.recoveryId && args.recoveryId !== restoreIdentity.recoveryId) ||
      (args.jobId && args.jobId !== restoreIdentity.jobId) ||
      (args.archiveSha256 && args.archiveSha256 !== artifact.archiveSha256) ||
      (args.dlaRootSha256 && args.dlaRootSha256 !== dlaRootSha256)) {
    throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Supplied restore identity differs from verified archive bytes.', 409);
  }

  const expectedBinding = {
    recoveryId: restoreIdentity.recoveryId,
    dlaRootSha256,
    archiveSha256: artifact.archiveSha256
  };

  assertValidConfirmation(args.apply, args.confirm, expectedBinding);

  if (!args.apply) {
    return {
      subcommand: 'restore-dla',
      dryRun: true,
      expectedBinding
    };
  }

  requireProtectedRootsForApply(args.apply, args.protectedRoots);

  const readChunk = async (chunkRelPath) => {
    return artifact.readChunk(chunkRelPath);
  };

  const result = await restore({
    manifest,
    readChunk,
    recoveryRoot: args.recoveryRoot,
    archiveSha256: expectedBinding.archiveSha256,
    jobId: restoreIdentity.jobId,
    recoveryId: expectedBinding.recoveryId,
    protectedRoots: args.protectedRoots,
    Database,
    fs: fsImpl
  });

  return {
    subcommand: 'restore-dla',
    dryRun: false,
    result
  };
}

function handleMaterialize(args, { Database, fsImpl }) {
  assertNoProtectedOverlap(args.r1Db, args.protectedRoots, fsImpl);
  assertNoProtectedOverlap(args.dlaDb, args.protectedRoots, fsImpl);

  const dla = openDla({ dbPath: args.dlaDb, Database, fs: fsImpl });
  try {
    const sourceIdentity = readVerifiedDlaIdentity(dla, args.dlaDb, { fs: fsImpl });
    if ((args.recoveryId && args.recoveryId !== sourceIdentity.recoveryId) ||
        (args.archiveSha256 && args.archiveSha256 !== sourceIdentity.archiveSha256) ||
        (args.dlaRootSha256 && args.dlaRootSha256 !== sourceIdentity.dlaRootSha256)) {
      throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Supplied DLA identity differs from verified private DLA provenance.', 409);
    }
    const expectedBinding = {
      recoveryId: sourceIdentity.recoveryId,
      dlaRootSha256: sourceIdentity.dlaRootSha256,
      archiveSha256: sourceIdentity.archiveSha256
    };

    if (!args.apply) {
      return {
        subcommand: 'materialize',
        dryRun: true,
        r1Db: args.r1Db,
        dlaDb: args.dlaDb,
        expectedBinding
      };
    }
    assertValidConfirmation(args.apply, args.confirm, expectedBinding);
    requireProtectedRootsForApply(args.apply, args.protectedRoots);

    const result = materializeR1({
      dla,
      dlaPath: args.dlaDb,
      r1Path: args.r1Db,
      Database,
      fs: fsImpl,
      sourceIdentity
    });
    result.r1.close();
    return {
      subcommand: 'materialize',
      dryRun: false,
      newRows: result.newRows,
      epoch: result.epoch
    };
  } finally {
    dla.close();
  }
}

function handlePrepare(args, { Database, fsImpl }) {
  assertNoProtectedOverlap(args.r1Db, args.protectedRoots, fsImpl);
  assertNoProtectedOverlap(args.authDir, args.protectedRoots, fsImpl);
  assertNoProtectedOverlap(args.outPath, args.protectedRoots, fsImpl);

  const ownerInputRaw = fsImpl.readFileSync(args.ownerInput, 'utf8');
  const ownerInput = JSON.parse(ownerInputRaw);

  const expectedBinding = {
    recoveryId: ownerInput.recovery_id,
    dlaRootSha256: ownerInput.dla_root_sha256,
    archiveSha256: ownerInput.archive_sha256
  };

  if (!args.apply) {
    return {
      subcommand: 'prepare',
      dryRun: true,
      nodeCount: ownerInput.nodes ? ownerInput.nodes.length : 0,
      expectedBinding
    };
  }

  requireProtectedRootsForApply(args.apply, args.protectedRoots);

  const r1 = openSensorRecoveryRuntime({
    dbPath: args.r1Db,
    Database,
    fs: fsImpl
  });
  let dla = null;

  try {
    if (!args.dlaDb) throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Prepare apply requires the verified source DLA database.', 400);
    const materialization = readR1MaterializationBinding(r1);
    dla = openDla({ dbPath: args.dlaDb, Database, fs: fsImpl });
    const verifiedDla = readVerifiedDlaIdentity(dla, args.dlaDb, { fs: fsImpl });
    if (verifiedDla.recoveryId !== materialization.recoveryId ||
        verifiedDla.jobId !== materialization.jobId ||
        verifiedDla.archiveSha256 !== materialization.archiveSha256 ||
        verifiedDla.dlaRootSha256 !== materialization.dlaRootSha256 ||
        ownerInput.recovery_id !== verifiedDla.recoveryId ||
        ownerInput.archive_sha256 !== verifiedDla.archiveSha256 ||
        ownerInput.dla_root_sha256 !== verifiedDla.dlaRootSha256) {
      throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Owner input and DLA do not match the pinned R1 materialization identity.', 409);
    }
    assertValidConfirmation(args.apply, args.confirm, verifiedDla);
    validateArtifactOutput(args.outPath, fsImpl);

    const result = prepareRecovery({
      r1,
      dla,
      ownerInput: ownerInputRaw,
      authDir: args.authDir,
      fs: fsImpl,
      isolatedLoopback: args.isolatedLoopback
    });

    writeOptionalArtifact(fsImpl, args.outPath, result.pairArtifacts);

    return {
      subcommand: 'prepare',
      dryRun: false,
      epoch: result.epoch,
      pairArtifacts: result.pairArtifacts,
      ownerInputSha256: result.ownerInputSha256
    };
  } finally {
    closeOptionalDatabase(dla);
    r1.close();
  }
}

function unwrapWireEnvelope(raw, nodeId) {
  if (!raw) return raw;
  const target = (nodeId && raw[nodeId]) ? raw[nodeId] : raw;
  if (target && typeof target === 'object') {
    if (target.value && typeof target.value === 'object' && typeof target.value.artifact === 'string') {
      return target.value;
    }
    if (typeof target.artifact === 'string' && typeof target.signature === 'string') {
      return target;
    }
    if (target.text && typeof target.text === 'string') {
      return target.text;
    }
    if (target.bytes && !Buffer.isBuffer(target.bytes)) {
      if (Array.isArray(target.bytes.data)) {
        target.bytes = Buffer.from(target.bytes.data);
      } else {
        delete target.bytes;
      }
    }
  }
  return target;
}

function handleStage(args, { Database, fsImpl }) {
  assertNoProtectedOverlap(args.r1Db, args.protectedRoots, fsImpl);
  assertNoProtectedOverlap(args.authDir, args.protectedRoots, fsImpl);
  assertNoProtectedOverlap(args.outPath, args.protectedRoots, fsImpl);

  const pairFile = args.pairPath || args.inPath;
  const pairRaw = JSON.parse(fsImpl.readFileSync(pairFile, 'utf8'));

  const attFile = args.attestationPath || args.inPath;
  const attestationRaw = JSON.parse(fsImpl.readFileSync(attFile, 'utf8'));

  const firstPair = pairRaw.contract_version
    ? pairRaw
    : ((pairRaw.value) || (Object.values(pairRaw)[0]?.value) || Object.values(pairRaw)[0] || pairRaw);

  const expectedBinding = {
    recoveryId: firstPair.recovery_id,
    dlaRootSha256: firstPair.dla_root_sha256,
    archiveSha256: firstPair.archive_sha256
  };

  if (!args.apply) {
    return {
      subcommand: 'stage',
      dryRun: true,
      expectedBinding
    };
  }

  requireProtectedRootsForApply(args.apply, args.protectedRoots);
  validateArtifactOutput(args.outPath, fsImpl);

  const dla = openOptionalDla(args.dlaDb, { Database, fsImpl });
  const r1 = openSensorRecoveryRuntime({
    dbPath: args.r1Db,
    Database,
    fs: fsImpl
  });

  try {
    if (!dla) throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Stage apply requires the verified source DLA database.', 400);
    const binding = readPinnedR1Binding(r1);
    const verifiedDla = readVerifiedDlaIdentity(dla, args.dlaDb, { fs: fsImpl });
    if (verifiedDla.recoveryId !== binding.recoveryId ||
        verifiedDla.jobId !== binding.jobId ||
        verifiedDla.archiveSha256 !== binding.archiveSha256 ||
        verifiedDla.dlaRootSha256 !== binding.dlaRootSha256) {
      throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'DLA identity differs from pinned R1 recovery provenance.', 409);
    }
    assertValidConfirmation(args.apply, args.confirm, binding);
    const nodes = r1.prepare('SELECT node_id FROM sensor_recovery_nodes ORDER BY node_id').all();
    const mappedAttestations = {};
    const mappedPairs = {};
    for (const node of nodes) {
      const pair = unwrapWireEnvelope(pairRaw, node.node_id);
      const att = unwrapWireEnvelope(attestationRaw, node.node_id);
      mappedAttestations[node.node_id] = att;
      mappedPairs[node.node_id] = pair;
      intakeAttestation({
        r1,
        dla,
        authDir: args.authDir,
        attestationEnvelope: att,
        pairArtifact: pair,
        fs: fsImpl,
        isolatedLoopback: args.isolatedLoopback
      });
    }

    const result = stageRecovery({
      r1,
      authDir: args.authDir,
      pairArtifacts: mappedPairs,
      attestations: mappedAttestations,
      fs: fsImpl,
      isolatedLoopback: args.isolatedLoopback
    });

    writeOptionalArtifact(fsImpl, args.outPath, result.authorizationEnvelopes);

    return {
      subcommand: 'stage',
      dryRun: false,
      epoch: result.epoch,
      authorizationEnvelopes: result.authorizationEnvelopes
    };
  } finally {
    closeOptionalDatabase(dla);
    r1.close();
  }
}

function handleActivate(args, { Database, fsImpl }) {
  assertNoProtectedOverlap(args.r1Db, args.protectedRoots, fsImpl);
  assertNoProtectedOverlap(args.authDir, args.protectedRoots, fsImpl);
  assertNoProtectedOverlap(args.outPath, args.protectedRoots, fsImpl);

  const pairRaw = JSON.parse(fsImpl.readFileSync(args.pairPath, 'utf8'));
  const attestationRaw = JSON.parse(fsImpl.readFileSync(args.attestationPath, 'utf8'));
  const authRaw = JSON.parse(fsImpl.readFileSync(args.authorizationPath, 'utf8'));
  const receiptFile = args.receiptPath || args.inPath;
  const receiptRaw = JSON.parse(fsImpl.readFileSync(receiptFile, 'utf8'));

  const firstPair = pairRaw.contract_version
    ? pairRaw
    : ((pairRaw.value) || (Object.values(pairRaw)[0]?.value) || Object.values(pairRaw)[0] || pairRaw);
  const expectedBinding = {
    recoveryId: firstPair.recovery_id,
    dlaRootSha256: firstPair.dla_root_sha256,
    archiveSha256: firstPair.archive_sha256
  };

  if (!args.apply) {
    return {
      subcommand: 'activate',
      dryRun: true,
      expectedBinding
    };
  }

  requireProtectedRootsForApply(args.apply, args.protectedRoots);
  validateArtifactOutput(args.outPath, fsImpl);

  const dla = openOptionalDla(args.dlaDb, { Database, fsImpl });
  const r1 = openSensorRecoveryRuntime({
    dbPath: args.r1Db,
    Database,
    fs: fsImpl
  });

  try {
    if (!dla) throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Activate apply requires the verified source DLA database.', 400);
    const binding = readPinnedR1Binding(r1);
    const verifiedDla = readVerifiedDlaIdentity(dla, args.dlaDb, { fs: fsImpl });
    if (verifiedDla.recoveryId !== binding.recoveryId ||
        verifiedDla.jobId !== binding.jobId ||
        verifiedDla.archiveSha256 !== binding.archiveSha256 ||
        verifiedDla.dlaRootSha256 !== binding.dlaRootSha256) {
      throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'DLA identity differs from pinned R1 recovery provenance.', 409);
    }
    assertValidConfirmation(args.apply, args.confirm, binding);
    const nodes = r1.prepare('SELECT node_id FROM sensor_recovery_nodes ORDER BY node_id').all();
    const mappedPairs = {};
    const mappedAtts = {};
    const mappedAuths = {};
    const mappedReceipts = {};
    for (const node of nodes) {
      mappedPairs[node.node_id] = unwrapWireEnvelope(pairRaw, node.node_id);
      mappedAtts[node.node_id] = unwrapWireEnvelope(attestationRaw, node.node_id);
      mappedAuths[node.node_id] = unwrapWireEnvelope(authRaw, node.node_id);
      mappedReceipts[node.node_id] = unwrapWireEnvelope(receiptRaw, node.node_id);
    }

    const result = activateRecovery({
      r1,
      dla,
      authDir: args.authDir,
      pairArtifacts: mappedPairs,
      attestations: mappedAtts,
      authorizations: mappedAuths,
      receiptEnvelopes: mappedReceipts,
      fs: fsImpl,
      isolatedLoopback: args.isolatedLoopback
    });

    writeOptionalArtifact(fsImpl, args.outPath, result.activationAcks);

    return {
      subcommand: 'activate',
      dryRun: false,
      epoch: result.epoch,
      activationAcks: result.activationAcks,
      nodeActivations: result.nodeActivations
    };
  } finally {
    closeOptionalDatabase(dla);
    r1.close();
  }
}

function handleReady(args, { Database, fsImpl }) {
  assertNoProtectedOverlap(args.r1Db, args.protectedRoots, fsImpl);

  const r1 = openSensorRecoveryRuntime({
    dbPath: args.r1Db,
    Database,
    fs: fsImpl,
    readonly: !args.apply
  });
  let dla = null;

  try {
    if (!args.apply) {
      assertTailReadiness(r1, { requireSeals: true });
      return {
        subcommand: 'ready',
        dryRun: true,
        tailReadiness: true
      };
    }

    const binding = readPinnedR1Binding(r1);
    if ((args.recoveryId && args.recoveryId !== binding.recoveryId) ||
        (args.dlaRootSha256 && args.dlaRootSha256 !== binding.dlaRootSha256) ||
        (args.archiveSha256 && args.archiveSha256 !== binding.archiveSha256)) {
      throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Supplied READY binding differs from pinned R1 provenance.', 409);
    }
    assertValidConfirmation(args.apply, args.confirm, binding);
    requireProtectedRootsForApply(args.apply, args.protectedRoots);

    dla = openOptionalDla(args.dlaDb, { Database, fsImpl });
    if (!dla) throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'Ready apply requires the verified source DLA database.', 400);
    const verifiedDla = readVerifiedDlaIdentity(dla, args.dlaDb, { fs: fsImpl });
    if (verifiedDla.recoveryId !== binding.recoveryId || verifiedDla.jobId !== binding.jobId ||
        verifiedDla.archiveSha256 !== binding.archiveSha256 || verifiedDla.dlaRootSha256 !== binding.dlaRootSha256) {
      throw createR1Error(ERROR_CODES.R1_CLI_INVALID, 'DLA identity differs from pinned R1 recovery provenance.', 409);
    }

    const result = markReady({ r1, dla });
    return {
      subcommand: 'ready',
      dryRun: false,
      ready: true,
      epoch: result.epoch
    };
  } finally {
    closeOptionalDatabase(dla);
    r1.close();
  }
}

async function runCli(argv, deps = {}) {
  const fsImpl = deps.fs || nodeFs;
  const DatabaseConstructor = deps.Database || Database;
  const stdout = deps.stdout || process.stdout;
  const _stderr = deps.stderr || process.stderr;

  const args = parseArgs(argv);

  if (!args.subcommand) {
    throw createR1Error(
      ERROR_CODES.R1_CLI_INVALID,
      'Subcommand is required: status | restore-dla | materialize | prepare | stage | activate | ready',
      400
    );
  }

  let result;
  switch (args.subcommand) {
    case 'status':
      result = handleStatus(args, { Database: DatabaseConstructor, fsImpl });
      break;
    case 'restore-dla':
      result = await handleRestoreDla(args, { Database: DatabaseConstructor, fsImpl, restore: deps.restoreDla });
      break;
    case 'materialize':
      result = handleMaterialize(args, { Database: DatabaseConstructor, fsImpl });
      break;
    case 'prepare':
      result = handlePrepare(args, { Database: DatabaseConstructor, fsImpl });
      break;
    case 'stage':
      result = handleStage(args, { Database: DatabaseConstructor, fsImpl });
      break;
    case 'activate':
      result = handleActivate(args, { Database: DatabaseConstructor, fsImpl });
      break;
    case 'ready':
      result = handleReady(args, { Database: DatabaseConstructor, fsImpl });
      break;
    default:
      throw createR1Error(ERROR_CODES.R1_CLI_INVALID, `Unknown subcommand: ${args.subcommand}`, 400);
  }

  const jsonOut = JSON.stringify(result, null, 2);
  stdout.write(jsonOut + '\n');
  return result;
}

function launchCli(isMain, options = {}) {
  if (!isMain) return null;
  const {
    argv = process.argv.slice(2),
    run = runCli,
    stderr = process.stderr,
    exit = process.exit
  } = options;
  return run(argv).catch(error => {
    stderr.write(JSON.stringify({ error: error.message, code: error.code || 'ERROR' }) + '\n');
    exit(1);
  });
}

function launchCliFromContext(currentModule, mainModule, options = {}) {
  return launchCli(currentModule === mainModule, options);
}

launchCliFromContext(module, require.main);

module.exports = {
  parseArgs,
  assertNoProtectedOverlap,
  assertValidConfirmation,
  requireProtectedRootsForApply,
  unwrapWireEnvelope,
  writeOptionalArtifact,
  closeOptionalDatabase,
  openOptionalDla,
  launchCli,
  launchCliFromContext,
  runCli
};
