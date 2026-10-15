'use strict';

const fs = require('fs');
const path = require('path');
const { parseStrict } = require('./core-artifacts');
const { safeFdRead } = require('./pilot-component-authority-store');
const { validateDbTxWire, validateNativeFilePub } = require('./pilot-control-wire');
const { validatePublication } = require('./pilot-file-records');
const { validateTrustedSeedDescriptor } = require('./pilot-component-seed');
const { canonicalJson } = require('./db-projection');
const { readPrivateJson } = require('./pilot-file-security');
const { BlockedStateError } = require('./file-errors');
const {
  validateCandidateShape,
  computeCutSha256,
  sha256Hex
} = require('./pilot-component-cut');

function verifyCandidateDescriptor({ descBytes, candidate, expectedSeedSha }) {
  const desc = parseStrict(descBytes);

  if (desc.format !== 'bw-c20-component-descriptor' || desc.version !== 1) {
    throw new Error('Invalid descriptor format or version in candidate closure');
  }
  if (desc.ordinal !== candidate.ordinal) {
    throw new Error(`Descriptor ordinal mismatch: declared ${desc.ordinal}, candidate ${candidate.ordinal}`);
  }
  if (desc.seed_sha256 !== expectedSeedSha || desc.seed_sha256 !== candidate.seed.sha256) {
    throw new Error('Descriptor seed hash mismatch');
  }
  if (desc.scope_sha256 !== candidate.scope_sha256 || desc.basis_sha256 !== candidate.basis_sha256) {
    throw new Error('Descriptor scope or basis hash mismatch');
  }
  if (canonicalJson(desc.authorityThrough) !== canonicalJson(candidate.authority.through) ||
      canonicalJson(desc.authorityAfter) !== canonicalJson(candidate.authority.after)) {
    throw new Error('Descriptor authority cursors mismatch');
  }
  if (canonicalJson(desc.filesThrough) !== canonicalJson(candidate.files.through) ||
      canonicalJson(desc.filesAfter) !== canonicalJson(candidate.files.after)) {
    throw new Error('Descriptor file cursors mismatch');
  }

  const isCandidateIdle = candidate.authority.fragment === null && candidate.files.fragment === null;
  if (Boolean(desc.isIdle) !== isCandidateIdle) {
    throw new Error('Descriptor isIdle flag does not match candidate fragment presence');
  }

  return desc;
}

function verifyCandidateAuthorityFragment({ fragBytes, candidate }) {
  const frag = parseStrict(fragBytes);

  if (frag.format !== 'bw-c20-pilot-authority-fragment' || frag.ordinal !== candidate.ordinal) {
    throw new Error('Authority fragment format or ordinal mismatch');
  }
  if (!Array.isArray(frag.transactions) || frag.transactionCount !== frag.transactions.length) {
    throw new Error('Authority fragment transactionCount mismatch');
  }

  let prevDigest = candidate.authority.after.digest;
  let curSeq = BigInt(candidate.authority.after.sequence) + 1n;
  for (const tx of frag.transactions) {
    validateDbTxWire(tx, candidate.authority.through, String(curSeq), prevDigest);
    prevDigest = tx.digest;
    curSeq += 1n;
  }

  if (frag.transactions.length > 0) {
    const lastTx = frag.transactions[frag.transactions.length - 1];
    if (lastTx.digest !== candidate.authority.through.digest ||
        String(lastTx.sequence) !== String(candidate.authority.through.sequence)) {
      throw new Error('Authority fragment final cursor mismatch against candidate');
    }
  }

  return frag;
}

function verifyCandidateFileFragment({ fragBytes, candidate, allowLengthPreference = false, allowWeightPreference = false }) {
  const frag = parseStrict(fragBytes);

  if (frag.format !== 'bw-c20-pilot-file-fragment' || frag.ordinal !== candidate.ordinal) {
    throw new Error('File fragment format or ordinal mismatch');
  }
  if (!Array.isArray(frag.publications) || frag.publicationCount !== frag.publications.length) {
    throw new Error('File fragment publicationCount mismatch');
  }

  let prevDigest = candidate.files.after.digest;
  let curSeq = BigInt(candidate.files.after.sequence) + 1n;
  for (const pub of frag.publications) {
    validatePublication(pub, { allowLengthAppend: true, allowLengthPreference, allowWeightPreference });
    validateNativeFilePub(pub, String(curSeq), prevDigest, { weightPreferenceEnabled: allowWeightPreference });
    prevDigest = pub.digest;
    curSeq += 1n;
  }

  if (frag.publications.length > 0) {
    const lastPub = frag.publications[frag.publications.length - 1];
    if (lastPub.digest !== candidate.files.through.digest ||
        String(lastPub.sequence) !== String(candidate.files.through.sequence)) {
      throw new Error('File fragment final cursor mismatch against candidate');
    }
  }

  return frag;
}

function verifyBootstrapAncestralClosure({ authorityRoot, candidateChain, expectedSeedSha, state,
  lengthPreferenceEnabled = false, weightPreferenceEnabled = false }) {
  if (!Array.isArray(candidateChain) || candidateChain.length === 0) {
    throw new Error('Non-empty candidate chain required for bootstrap closure verification');
  }

  let seedDescriptorData = null;
  let seedRef = null;
  const allDbTransactions = [];
  const allFilePublications = [];

  for (let idx = 0; idx < candidateChain.length; idx++) {
    const candidate = candidateChain[idx];
    validateCandidateShape(candidate);

    const candPath = path.join(authorityRoot, 'retained', 'candidates', `cut-${candidate.ordinal}-${candidate.sha256}.json`);
    if (!fs.existsSync(candPath)) {
      throw new Error(`Retained candidate wire missing: ${candPath}`);
    }
    const statCand = fs.statSync(candPath);
    const candBytes = safeFdRead(candPath, statCand.size, sha256Hex(fs.readFileSync(candPath)));
    const parsedCand = parseStrict(candBytes);

    validateCandidateShape(parsedCand);
    const { sha256: _s, ...wSha } = parsedCand;
    const recomputedSha = computeCutSha256(wSha);
    if (recomputedSha !== candidate.sha256) {
      throw new Error(`Candidate wire digest mismatch for cut ${candidate.sha256}`);
    }

    // Linkage checks
    if (idx === 0) {
      if (candidate.ordinal !== '1' || candidate.parent !== null) {
        throw new Error('Root candidate in chain must have ordinal 1 and null parent');
      }
    } else {
      const prev = candidateChain[idx - 1];
      const expectedOrdinal = String(BigInt(prev.ordinal) + 1n);
      if (candidate.ordinal !== expectedOrdinal) {
        throw new Error(`Candidate ordinal sequence gap: expected ${expectedOrdinal}, found ${candidate.ordinal}`);
      }
      if (!candidate.parent || candidate.parent.cut_sha256 !== prev.sha256) {
        throw new Error('Candidate parent cut_sha256 mismatch against previous cut in chain');
      }
      const prevDescriptor = prev.new_objects.find(o => o.role === 'descriptor');
      if (!prevDescriptor || candidate.parent.descriptor.sha256 !== prevDescriptor.sha256) {
        throw new Error('Candidate parent descriptor mismatch');
      }
      if (canonicalJson(candidate.authority.after) !== canonicalJson(prev.authority.through)) {
        throw new Error('Candidate authority.after cursor mismatch against previous through cursor');
      }
      if (canonicalJson(candidate.files.after) !== canonicalJson(prev.files.through)) {
        throw new Error('Candidate files.after cursor mismatch against previous through cursor');
      }
    }

    if (candidate.seed.sha256 !== expectedSeedSha) {
      throw new Error(`Candidate seed commitment mismatch: expected ${expectedSeedSha}, found ${candidate.seed.sha256}`);
    }

    // Null fragment iff empty range
    const isDbRangeEmpty = candidate.authority.after.sequence === candidate.authority.through.sequence &&
      candidate.authority.after.digest === candidate.authority.through.digest;
    if (isDbRangeEmpty && candidate.authority.fragment !== null) {
      throw new Error('Empty authority range must have null fragment');
    }
    if (!isDbRangeEmpty && candidate.authority.fragment === null) {
      throw new Error('Non-empty authority range must have non-null fragment');
    }

    const isFileRangeEmpty = candidate.files.after.sequence === candidate.files.through.sequence &&
      candidate.files.after.digest === candidate.files.through.digest;
    if (isFileRangeEmpty && candidate.files.fragment !== null) {
      throw new Error('Empty file range must have null fragment');
    }
    if (!isFileRangeEmpty && candidate.files.fragment === null) {
      throw new Error('Non-empty file range must have non-null fragment');
    }

    // Verify all objects in candidate.new_objects
    for (const obj of candidate.new_objects) {
      const objPath = path.join(authorityRoot, 'retained', 'objects', obj.rel_path);
      if (!fs.existsSync(objPath)) {
        throw new Error(`Retained object file missing: ${objPath}`);
      }
      const objBytes = safeFdRead(objPath, obj.size, obj.sha256);

      if (obj.role === 'seed_descriptor') {
        const parsedSeed = parseStrict(objBytes);
        validateTrustedSeedDescriptor(parsedSeed);
        if (obj.sha256 !== expectedSeedSha) {
          throw new Error('Retained seed descriptor digest mismatch against expected seed');
        }
        if (!seedDescriptorData) {
          seedDescriptorData = parsedSeed;
          seedRef = obj;
        }
      } else if (obj.role === 'descriptor') {
        verifyCandidateDescriptor({ descBytes: objBytes, candidate, expectedSeedSha });
      } else if (obj.role === 'authority_fragment') {
        const frag = verifyCandidateAuthorityFragment({ fragBytes: objBytes, candidate });
        allDbTransactions.push(...frag.transactions);
      } else if (obj.role === 'file_fragment') {
        const frag = verifyCandidateFileFragment({ fragBytes: objBytes, candidate,
          allowLengthPreference: lengthPreferenceEnabled, allowWeightPreference: weightPreferenceEnabled });
        allFilePublications.push(...frag.publications);
      }
    }
  }

  const latest = candidateChain[candidateChain.length - 1];
  if (latest.ordinal !== state.ordinal || latest.sha256 !== state.cutSha256) {
    throw new Error('Latest candidate in chain does not match authenticated authority state head');
  }

  return {
    seedDescriptorData,
    seedRef,
    allDbTransactions,
    allFilePublications,
    latestCandidate: latest
  };
}

function validateExactLatestHistoryAndCheckpoints({
  pubsDir,
  stateDir,
  parsedLog,
  latestCandidate = null,
  careEnabled = false,
  lengthEnabled = false,
  lengthPreferenceEnabled = false,
  weightPreferenceEnabled = false
}) {
  const tipPath = path.join(pubsDir, 'publication-tip.json');
  const tip = readPrivateJson(tipPath);
  if (!tip || tip.format !== 'bw-c20-pilot-file-tip' || tip.version !== 1) {
    throw new BlockedStateError('Invalid publication tip format');
  }

  // 1. Tip must NOT be lagging behind publication log
  if (BigInt(tip.sequence) !== BigInt(parsedLog.lastSequence)) {
    if (careEnabled) throw Object.assign(new Error('Care publication tip sequence differs from its durable log'), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'PUBLICATION_TIP_LOG_MISMATCH'
    });
    throw new BlockedStateError(
      `Lagging publication tip rejected for cold bootstrap: tip seq ${tip.sequence} != log seq ${parsedLog.lastSequence}`
    );
  }
  if (tip.digest !== parsedLog.lastDigest) {
    if (careEnabled) throw Object.assign(new Error('Care publication tip digest differs from its durable log'), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'PUBLICATION_TIP_LOG_MISMATCH'
    });
    throw new BlockedStateError(
      `Lagging publication tip digest rejected for cold bootstrap: tip digest ${tip.digest} != log digest ${parsedLog.lastDigest}`
    );
  }

  // 2. Tip must match latest sealed candidate cut
  if (latestCandidate && latestCandidate.files?.through) {
    if (tip.sequence !== latestCandidate.files.through.sequence ||
        tip.digest !== latestCandidate.files.through.digest) {
      const message = `Publication tip does not match latest sealed cut through cursor: tip ${tip.sequence} vs cut ${latestCandidate.files.through.sequence}`;
      if (careEnabled) throw Object.assign(new Error(message), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'PUBLICATION_TIP_AHEAD_OF_SEALED_CUT'
      });
      throw new BlockedStateError(message);
    }
  }

  // 3. Find latest publication for every file in the publication log
  const latestPubByFile = new Map();
  for (const pub of parsedLog.publicationsMap.values()) {
    if (pub.kind === 'observation_append' || pub.root === 'N') {
      const key = `${pub.root}_${Buffer.from(pub.path).toString('hex')}`;
      latestPubByFile.set(key, pub);
    }
  }

  // 4. Verify per-file checkpoints in stateDir
  const stateFiles = fs.readdirSync(stateDir);
  const checkedKeys = new Set();

  for (const entry of stateFiles) {
    if (!entry.endsWith('.json')) continue;
    const full = path.join(stateDir, entry);
    const state = readPrivateJson(full);
    const fileKey = entry.replace(/\.json$/, '');
    checkedKeys.add(fileKey);

    const latestPub = latestPubByFile.get(fileKey);
    if (latestPub) {
      if (BigInt(state.publicationSequence) < BigInt(latestPub.sequence)) {
        throw new BlockedStateError(
          `Lagging private file checkpoint for ${state.path}: checkpoint seq ${state.publicationSequence} < latest pub seq ${latestPub.sequence}`
        );
      }
      if (state.publicationSequence !== latestPub.sequence || state.publicationDigest !== latestPub.digest) {
        throw new BlockedStateError(
          `Private file checkpoint mismatch for ${state.path}: checkpoint seq ${state.publicationSequence} vs pub seq ${latestPub.sequence}`
        );
      }
      if (latestPub.sourceRange) {
        if (state.capturedRawSize !== Number(latestPub.sourceRange.to)) {
          throw new BlockedStateError(
            `Private file checkpoint size mismatch for ${state.path}: state size ${state.capturedRawSize} vs pub range ${latestPub.sourceRange.to}`
          );
        }
      }
      if (latestPub.kind === 'care_preference_replace' &&
          (!lengthPreferenceEnabled || state.category !== 'care_preference' ||
           state.preferenceVersion !== latestPub.projectedOperation.toVersion ||
           state.rawSha256 !== latestPub.projectedOperation.postimageHash)) {
        throw Object.assign(new Error(`Preference checkpoint differs from its latest publication: ${state.path}`), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'PREFERENCE_CHECKPOINT_MISMATCH'
        });
      }
      if (latestPub.kind === 'care_weight_unit_preference_replace' &&
          (!weightPreferenceEnabled || state.category !== 'care_weight_unit_preference' ||
           state.preferenceVersion !== latestPub.projectedOperation.toVersion ||
           state.rawSha256 !== latestPub.projectedOperation.postimageHash)) {
        throw Object.assign(new Error(`Weight preference checkpoint differs from its latest publication: ${state.path}`), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'WEIGHT_PREFERENCE_CHECKPOINT_MISMATCH'
        });
      }
    }
  }

  // Check that every file that has publications in parsedLog has an existing checkpoint in stateDir
  for (const [fileKey, latestPub] of latestPubByFile.entries()) {
    if (!checkedKeys.has(fileKey)) {
      if (latestPub.kind === 'care_length_append') {
        throw Object.assign(new Error(`Missing private length checkpoint for ${latestPub.path}`), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'LENGTH_CHECKPOINT_MISSING'
        });
      }
      if (latestPub.kind === 'care_preference_replace') {
        throw Object.assign(new Error(`Missing private preference checkpoint for ${latestPub.path}`), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'PREFERENCE_CHECKPOINT_MISSING'
        });
      }
      if (latestPub.kind === 'care_weight_unit_preference_replace') {
        throw Object.assign(new Error(`Missing private weight preference checkpoint for ${latestPub.path}`), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'WEIGHT_PREFERENCE_CHECKPOINT_MISSING'
        });
      }
      throw new BlockedStateError(
        `Missing private file checkpoint for ${latestPub.path} in positive cold bootstrap`
      );
    }
  }

  return true;
}

function validateRawObservationsOnDisk({ roots, stateDir, parsedLog, latestCandidate, authority = null, enrollmentOrState = null, continuityEnabled = false, careEnabled = false, lengthEnabled = false, lengthPreferenceEnabled = false, weightPreferenceEnabled = false }) {
  const stateFiles = fs.readdirSync(stateDir);
  for (const entry of stateFiles) {
    if (!/^N_[0-9a-f]+\.json$/.test(entry)) throw new BlockedStateError('Unknown private observation checkpoint');
    const fullStatePath = path.join(stateDir, entry);
    const state = parseStrict(require('./pilot-file-security').readPrivateFile(fullStatePath));
    const relative = Buffer.from(entry.slice(2, -5), 'hex').toString('utf8');
    if (state.category === 'continuity') {
      if (!continuityEnabled) throw new BlockedStateError('Undeclared continuity checkpoint cannot grant admission');
      // Continuity is a distinct private-state kind; it is never an observation raw check.
      if (state.root !== 'N' || state.path !== relative || relative !== 'keeper-continuity/events.json' || state.presence !== true) {
        throw new BlockedStateError('Invalid private continuity checkpoint structure');
      }
      const contPubs = [...parsedLog.publicationsMap.values()]
        .filter(pub => pub.root === 'N' && pub.path === relative && pub.kind === 'continuity_merge');
      const latestCont = contPubs[contPubs.length - 1];
      if (!latestCont || state.publicationSequence !== latestCont.sequence ||
          state.publicationDigest !== latestCont.digest || state.eventCount !== Number(latestCont.projectedOperation.afterVersion) ||
          state.postimageHash !== latestCont.hash || !state.sourceIdentity ||
          canonicalJson(state.encoding) !== canonicalJson(latestCont.projectedOperation.encoding)) {
        throw new BlockedStateError('Private continuity checkpoint differs from authenticated publication');
      }
      const actual = require('./pilot-file-continuity').readAuthorityPresence(roots);
      const stat = fs.lstatSync(path.join(roots.N, relative), { bigint: true });
      if (!actual.present || sha256Hex(actual.bytes) !== latestCont.hash ||
          String(stat.dev) !== state.sourceIdentity.dev || String(stat.ino) !== state.sourceIdentity.ino ||
          sha256Hex(canonicalJson(actual.document.events)) !== state.eventsHash) {
        throw new BlockedStateError('Continuity poststate or native file incarnation differs from its checkpoint');
      }
      continue;
    }
    if (state.category === 'care') {
      if (!careEnabled) throw new BlockedStateError('Undeclared care checkpoint cannot grant admission');
      const isWeight = /^[a-zA-Z0-9_-]+\/care\/resident-weights\.jsonl$/.test(relative);
      const isLength = /^[a-zA-Z0-9_-]+\/care\/resident-lengths\.jsonl$/.test(relative);
      if (state.root !== 'N' || state.path !== relative || !(isWeight || lengthEnabled && isLength) ||
          !Number.isSafeInteger(state.capturedRawSize) || state.capturedRawSize < 0 ||
          !Number.isSafeInteger(state.completedLfOffset) || state.completedLfOffset < 0 ||
          !/^(?:[0-9a-f]{2})*$/.test(state.rawCarryHex || '') ||
          !Array.isArray(state.rawSegments) || !state.sourceIdentity) {
        throw new BlockedStateError('Invalid private care checkpoint structure');
      }
      const carePubs = [...parsedLog.publicationsMap.values()]
        .filter(pub => pub.root === 'N' && pub.path === relative &&
          pub.kind === (isLength ? 'care_length_append' : 'care_append'));
      const latestCare = carePubs[carePubs.length - 1];
      if (!latestCare || state.publicationSequence !== latestCare.sequence ||
          state.publicationDigest !== latestCare.digest ||
          String(state.completedLfOffset) !== latestCare.sourceRange.completedLfOffset ||
          String(state.capturedRawSize) !== latestCare.sourceRange.to ||
          state.lastEofFragmentHash !== latestCare.projectedOperation.eofHash) {
        throw new BlockedStateError('Private care checkpoint differs from authenticated publication boundary');
      }
      const careFilePath = path.join(roots.N, state.path);
      if (!fs.existsSync(careFilePath)) {
        throw new BlockedStateError(`Raw care file missing on disk: ${careFilePath}`);
      }
      if (authority && enrollmentOrState) {
        require('./pilot-component-authority').assertAuthenticatedAllocationFile({ authority, enrollmentOrState, filePath: careFilePath });
      }
      continue;
    }
    if (state.category === 'care_preference') {
      if (!lengthPreferenceEnabled || state.root !== 'N' || state.path !== relative ||
          !require('./pilot-length-preference-policy').isLengthPreferencePath(relative) ||
          typeof state.rawSize !== 'string' || !/^[1-9][0-9]*$/.test(state.rawSize) ||
          !Number.isSafeInteger(Number(state.rawSize)) || Number(state.rawSize) > 1024 * 1024 ||
          !/^[0-9a-f]{64}$/.test(state.rawSha256 || '') || !/^[1-9][0-9]*$/.test(state.preferenceVersion || '')) {
        throw new BlockedStateError('Invalid private length-preference checkpoint structure');
      }
      const prefPubs = [...parsedLog.publicationsMap.values()].filter(pub => pub.root === 'N' && pub.path === relative &&
        pub.kind === 'care_preference_replace');
      const latestPreference = prefPubs[prefPubs.length - 1];
      if (!latestPreference || state.publicationSequence !== latestPreference.sequence ||
          state.publicationDigest !== latestPreference.digest ||
          state.preferenceVersion !== latestPreference.projectedOperation?.toVersion ||
          state.rawSize !== latestPreference.projectedOperation?.postimageSize ||
          state.rawSha256 !== latestPreference.projectedOperation?.postimageHash) {
        throw Object.assign(new Error('Private preference checkpoint differs from its authenticated publication'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'PREFERENCE_CHECKPOINT_MISMATCH'
        });
      }
      if (!authority || !enrollmentOrState) throw new BlockedStateError('Preference source requires its private authority resolver');
      const bytes = require('./pilot-component-authority').readLengthPreferenceSource({
        authority, enrollmentOrState, filePath: path.join(roots.N, relative)
      });
      if (String(bytes.length) !== state.rawSize || sha256Hex(bytes) !== state.rawSha256) {
        throw Object.assign(new Error('Live preference bytes differ from the authenticated checkpoint'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'PREFERENCE_SOURCE_MISMATCH'
        });
      }
      continue;
    }
    if (state.category === 'care_weight_unit_preference') {
      const expectedPath = Buffer.from(relative, 'utf8').toString('hex');
      if (!weightPreferenceEnabled || state.root !== 'N' || state.path !== relative ||
          !require('./pilot-weight-preference-policy').isWeightPreferencePath(relative) ||
          entry !== `N_${expectedPath}.json` || typeof state.rawSize !== 'string' || !/^[1-9][0-9]*$/.test(state.rawSize) ||
          !Number.isSafeInteger(Number(state.rawSize)) || Number(state.rawSize) > 1024 * 1024 ||
          !/^[0-9a-f]{64}$/.test(state.rawSha256 || '') || !/^[1-9][0-9]*$/.test(state.preferenceVersion || '')) {
        throw new BlockedStateError('Invalid private weight-preference checkpoint structure');
      }
      const pubs = [...parsedLog.publicationsMap.values()].filter(pub => pub.root === 'N' && pub.path === relative &&
        pub.kind === 'care_weight_unit_preference_replace');
      const latest = pubs.at(-1);
      if (!latest || state.publicationSequence !== latest.sequence || state.publicationDigest !== latest.digest ||
          state.preferenceVersion !== latest.projectedOperation?.toVersion ||
          state.rawSize !== latest.projectedOperation?.postimageSize ||
          state.rawSha256 !== latest.projectedOperation?.postimageHash) {
        throw Object.assign(new Error('Private weight preference checkpoint differs from authenticated publication'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'WEIGHT_PREFERENCE_CHECKPOINT_MISMATCH'
        });
      }
      if (!authority || !enrollmentOrState) throw new BlockedStateError('Weight preference source requires its private authority resolver');
      const bytes = require('./pilot-component-authority').readWeightPreferenceSource({
        authority, enrollmentOrState, filePath: path.join(roots.N, relative)
      });
      if (String(bytes.length) !== state.rawSize || sha256Hex(bytes) !== state.rawSha256) {
        throw Object.assign(new Error('Live weight preference bytes differ from authenticated checkpoint'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'WEIGHT_PREFERENCE_SOURCE_MISMATCH'
        });
      }
      continue;
    }
    if (state.category !== 'observations' || state.root !== 'N' || state.path !== relative ||
        !/^[a-zA-Z0-9_-]+\/observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(relative) ||
        !Number.isSafeInteger(state.capturedRawSize) || state.capturedRawSize < 0 ||
        !Number.isSafeInteger(state.completedLfOffset) || state.completedLfOffset < 0 ||
        !/^(?:[0-9a-f]{2})*$/.test(state.rawCarryHex || '') ||
        !Array.isArray(state.rawSegments) || !state.sourceIdentity) {
      throw new BlockedStateError('Invalid private observation checkpoint structure');
    }
    const publications = [...parsedLog.publicationsMap.values()].filter(pub => pub.root === 'N' && pub.path === relative);
    const latest = publications[publications.length - 1];
    if (latest && state.lastEofFragmentHash !== latest.projectedOperation.eofHash) {
      throw new BlockedStateError('EOF fragment hash mismatch against authenticated publication');
    }
    if (!latest || state.publicationSequence !== latest.sequence || state.publicationDigest !== latest.digest ||
        String(state.completedLfOffset) !== latest.sourceRange.completedLfOffset ||
        String(state.capturedRawSize) !== latest.sourceRange.to) {
      throw new BlockedStateError('Private checkpoint differs from authenticated publication boundary');
    }

    const rawFilePath = path.join(roots.N, state.path);
    if (!fs.existsSync(rawFilePath)) {
      throw new BlockedStateError(`Raw observation file missing on disk: ${rawFilePath}`);
    }
    if (authority && enrollmentOrState) {
      require('./pilot-component-authority').assertAuthenticatedAllocationFile({ authority, enrollmentOrState, filePath: rawFilePath });
    } else require('./pilot-file-security').privateFile(rawFilePath);
    const stat = fs.lstatSync(rawFilePath);

    if (stat.size !== state.capturedRawSize) {
      throw new BlockedStateError(
        `Raw observation file size (${stat.size}) does not match private checkpoint raw size (${state.capturedRawSize}) for ${state.path}`
      );
    }

    const fd = fs.openSync(rawFilePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const identity = fs.fstatSync(fd, { bigint: true });
      if (String(identity.ino) !== state.sourceIdentity.ino || String(identity.dev) !== state.sourceIdentity.dev ||
          identity.size !== BigInt(state.capturedRawSize) || identity.nlink !== 2n) {
        throw new BlockedStateError('Observation checkpoint source allocation differs');
      }
      const buf = Buffer.alloc(stat.size);
      let bytesRead = 0;
      while (bytesRead < stat.size) {
        const n = fs.readSync(fd, buf, bytesRead, stat.size - bytesRead, bytesRead);
        if (n === 0) break;
        bytesRead += n;
      }
      if (bytesRead !== stat.size) {
        throw new BlockedStateError(`Incomplete read of raw observation file: ${state.path}`);
      }

      if (state.completedLfOffset > stat.size) {
        throw new BlockedStateError(`Invalid completedLfOffset in checkpoint for ${state.path}`);
      }
      if (state.completedLfOffset > 0 && buf[state.completedLfOffset - 1] !== 10) {
        throw new BlockedStateError(`Missing trailing LF at completedLfOffset for ${state.path}`);
      }

      const carryLength = (state.rawCarryHex || '').length / 2;
      if (stat.size - state.completedLfOffset !== carryLength) {
        throw new BlockedStateError(`Raw carry length mismatch for ${state.path}`);
      }
      if (carryLength > 0) {
        const actualCarryHex = buf.slice(state.completedLfOffset).toString('hex');
        if (actualCarryHex !== state.rawCarryHex) {
          throw new BlockedStateError(`Raw carry content mismatch for ${state.path}`);
        }
      }

      const projected = require('./file-jsonl').seedProjection({ sourceBuf: buf, category: 'observations' });
      if (projected.state.lastEofFragmentHash !== state.lastEofFragmentHash ||
          projected.state.completedLfOffset !== state.completedLfOffset ||
          state.lastByte !== (buf.length ? buf[buf.length - 1] : null)) {
        throw new BlockedStateError(`EOF fragment hash or raw boundary mismatch for ${state.path}`);
      }
      let expected = 0;
      for (const segment of state.rawSegments) {
        if (segment.from !== expected || !Number.isSafeInteger(segment.to) || segment.to <= expected ||
            segment.to > buf.length || !/^[0-9a-f]{64}$/.test(segment.hash) ||
            sha256Hex(buf.subarray(segment.from, segment.to)) !== segment.hash) {
          throw new BlockedStateError('Private observation raw-prefix proof is inconsistent');
        }
        expected = segment.to;
      }
      if (expected !== buf.length) throw new BlockedStateError('Incomplete observation raw-prefix proof');
    } finally {
      fs.closeSync(fd);
    }
  }
}

module.exports = {
  verifyBootstrapAncestralClosure,
  verifyCandidateDescriptor,
  verifyCandidateAuthorityFragment,
  verifyCandidateFileFragment,
  validateExactLatestHistoryAndCheckpoints,
  validateRawObservationsOnDisk
};
