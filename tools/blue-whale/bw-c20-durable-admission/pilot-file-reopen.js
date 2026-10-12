'use strict';

const fs = require('fs');
const path = require('path');
const {
  BlockedStateError,
  IncarnationMismatchError,
  IntegrityViolationError,
  FilePublisherError
} = require('./file-errors');
const { assertRootRequirements } = require('./file-path-security');
const {
  privateDirectory,
  privateFile,
  readPrivateFile
} = require('./pilot-file-security');

function verifyPilotFileCohortReopen({
  roots,
  journalRoot,
  terrariumId,
  registry,
  incarnations
}) {
  const { assertTerrariumInRegistry } = require('./pilot-file-cohort');
  assertTerrariumInRegistry(registry, terrariumId);

  if (!roots || typeof roots !== 'object') {
    throw new FilePublisherError('INVALID_ROOTS', 'Roots object required');
  }
  if (!journalRoot || typeof journalRoot !== 'string') {
    throw new FilePublisherError('ROOT_MISSING', 'journalRoot required');
  }

  // 1. Root requirements (must exist, no symlinks, safe permissions, no overlap)
  assertRootRequirements(roots, journalRoot);

  for (const r of ['N', 'T', 'R']) {
    try {
      privateDirectory(roots[r], false);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new FilePublisherError(
          'ROOT_MISSING',
          `Required root directory ${r} does not exist: ${roots[r]}. Automatic creation rejected (fail-closed).`,
          { root: r, path: roots[r] }
        );
      }
      throw err;
    }
  }

  // 2. Journal root must exist as a private directory
  try {
    privateDirectory(journalRoot, false);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new BlockedStateError(`Journal root does not exist: ${journalRoot}`);
    }
    throw err;
  }

  // Journal subdirectories: intents, publications, retained, state
  const intentsDir = path.join(journalRoot, 'intents');
  const pubsDir = path.join(journalRoot, 'publications');
  const retainedDir = path.join(journalRoot, 'retained');
  const stateDir = path.join(journalRoot, 'state');

  for (const [name, dir] of [
    ['intents', intentsDir],
    ['publications', pubsDir],
    ['retained', retainedDir],
    ['state', stateDir]
  ]) {
    try {
      privateDirectory(dir, false);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new BlockedStateError(`Required journal directory ${name} does not exist: ${dir}`);
      }
      throw err;
    }
  }

  // 3. Root incarnation markers must already exist and match incarnations
  if (!incarnations || Object.keys(incarnations).sort().join(',') !== 'N,R,T' ||
      Object.values(incarnations).some(value => typeof value !== 'string' || !value)) {
    throw new IncarnationMismatchError('Exact N/T/R incarnation binding is required');
  }

  for (const r of ['N', 'T', 'R']) {
    const marker = path.join(roots[r], '.bw-research-incarnation');
    if (!fs.existsSync(marker)) {
      throw new IncarnationMismatchError(`Bound root incarnation marker is missing: ${marker}`);
    }
    const stat = privateFile(marker, false);
    if (!stat) {
      throw new IncarnationMismatchError(`Bound root incarnation marker is missing: ${marker}`);
    }
    const content = readPrivateFile(marker, 'utf8');
    if (content !== incarnations[r]) {
      throw new IncarnationMismatchError(
        `Root ${r} incarnation marker mismatch on reopen: expected ${incarnations[r]}, found ${content}`
      );
    }
  }

  // 4. Binding file must already exist and match roots and incarnations
  const bindingFile = path.join(journalRoot, 'binding.json');
  if (!fs.existsSync(bindingFile)) {
    throw new BlockedStateError(`Binding file is missing; cannot reopen cohort without existing binding: ${bindingFile}`);
  }
  privateFile(bindingFile, false);

  let binding;
  try {
    const raw = readPrivateFile(bindingFile, 'utf8');
    binding = JSON.parse(raw);
  } catch (err) {
    throw new IntegrityViolationError(`Corrupt binding file in journal: ${err.message}`, { path: bindingFile });
  }

  if (!binding || typeof binding !== 'object') {
    throw new IntegrityViolationError('Corrupt binding file in journal: root object expected', { path: bindingFile });
  }

  for (const r of ['N', 'T', 'R']) {
    const expectedRoot = path.resolve(roots[r]);
    const storedRoot = binding.roots ? path.resolve(binding.roots[r]) : null;
    if (expectedRoot !== storedRoot) {
      throw new FilePublisherError(
        'ROOT_BINDING_MISMATCH',
        `Root ${r} path mismatch on reopen: expected ${expectedRoot}, stored was ${storedRoot}`,
        { root: r, expected: expectedRoot, stored: storedRoot }
      );
    }

    const expectedInc = incarnations[r];
    const storedInc = binding.incarnations ? binding.incarnations[r] : null;
    if (!storedInc || expectedInc !== storedInc) {
      throw new IncarnationMismatchError(
        `Root ${r} incarnation mismatch on reopen: current is ${expectedInc}, bound was ${storedInc}`,
        { root: r, current: expectedInc, stored: storedInc }
      );
    }
  }

  // 5. Terrarium baseline artifacts
  const tDirN = path.join(roots.N, terrariumId);
  if (!fs.existsSync(tDirN)) {
    throw new BlockedStateError(`Terrarium baseline directory in N does not exist: ${tDirN}`);
  }
  privateDirectory(tDirN, false);

  const baselineJson = path.join(tDirN, 'enclosure_baseline.json');
  if (!fs.existsSync(baselineJson)) {
    throw new BlockedStateError(`Terrarium baseline json does not exist: ${baselineJson}`);
  }
  privateFile(baselineJson, false);

  let bDoc;
  try {
    bDoc = JSON.parse(readPrivateFile(baselineJson, 'utf8'));
  } catch (err) {
    throw new IntegrityViolationError(`Corrupt enclosure_baseline.json: ${err.message}`);
  }

  if (!bDoc || typeof bDoc !== 'object') {
    throw new BlockedStateError(`Invalid enclosure_baseline.json: ${baselineJson}`);
  }

  if (bDoc.provenance?.source !== 'pilot-test-fixture') {
    throw new BlockedStateError('Non-generated source baseline is outside the research pilot');
  }

  if (bDoc.context_epoch && registry?.contexts && !Object.isFrozen(registry.contexts)) {
    registry.contexts[terrariumId] = bDoc.context_epoch;
  }

  const obsDir = path.join(tDirN, 'observations');
  if (!fs.existsSync(obsDir)) {
    throw new BlockedStateError(`Observations directory in N does not exist: ${obsDir}`);
  }
  privateDirectory(obsDir, false);

  const tDirR = path.join(roots.R, terrariumId);
  if (!fs.existsSync(tDirR)) {
    throw new BlockedStateError(`Terrarium profile directory in R does not exist: ${tDirR}`);
  }
  privateDirectory(tDirR, false);

  // 6. Publications log and tip
  const pubsLogPath = path.join(pubsDir, 'publications.jsonl');
  if (!fs.existsSync(pubsLogPath)) {
    throw new BlockedStateError('Missing publication history or tip; existing state cannot be reseeded');
  }
  privateFile(pubsLogPath, false);

  const tipPath = path.join(pubsDir, 'publication-tip.json');
  if (!fs.existsSync(tipPath)) {
    throw new BlockedStateError('Missing publication history or tip; existing state cannot be reseeded');
  }
  privateFile(tipPath, false);

  let tip;
  try {
    tip = JSON.parse(readPrivateFile(tipPath, 'utf8'));
  } catch (err) {
    throw new IntegrityViolationError(`Corrupt publication tip checkpoint: ${err.message}`);
  }
  if (!tip || typeof tip !== 'object' || tip.format !== 'bw-c20-pilot-file-tip' || tip.version !== 1 ||
      typeof tip.sequence !== 'string' || !/^(0|[1-9]\d*)$/.test(tip.sequence) || !/^[0-9a-f]{64}$/.test(tip.digest)) {
    throw new BlockedStateError('Invalid publication tip checkpoint');
  }

  // 7. Check private state files in stateDir
  const stateFiles = fs.readdirSync(stateDir);
  for (const entry of stateFiles) {
    const full = path.join(stateDir, entry);
    privateFile(full, false);
    try {
      JSON.parse(readPrivateFile(full, 'utf8'));
    } catch (err) {
      throw new IntegrityViolationError(`Corrupt private state file ${entry}: ${err.message}`);
    }
  }

  return {
    intentsDir,
    pubsDir,
    stateDir,
    pubsLogPath,
    tipPath,
    bDoc,
    binding,
    tip
  };
}

module.exports = {
  verifyPilotFileCohortReopen
};
