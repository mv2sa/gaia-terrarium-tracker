'use strict';

const fs = require('fs');
const path = require('path');
const {
  FilePublisherError,
  IntentNotFoundError,
  TruncatedSourceError,
  IntegrityViolationError,
  InvalidRangeError,
  SealFailedError,
  IncarnationMismatchError,
  BlockedStateError
} = require('./file-errors');
const {
  assertValidOperationId,
  normalizeAndAssertPath,
  assertNoSymlinkAncestors,
  assertPathContained,
  assertRootRequirements
} = require('./file-path-security');
const {
  checkCaps,
  assertNotSecretPath,
  validateWriter,
  assertRegularFileAndPermissions,
  assertDirectoryPermissions,
  validateBasis,
  validateDependencies,
  assertNoPendingJournalsOrReservations,
  createAccountingTracker
} = require('./file-admission');
const { appendProjection, seedProjection, readExactBounded, sha256 } = require('./file-jsonl');
const { continuityReplaceProjection } = require('./file-continuity');
const { writeIntent, finishCommittedIntent, recoverFileState } = require('./file-state');
const {
  ZERO_DIGEST,
  canonicalJson,
  syncFileAndDirectory,
  syncDirectory,
  acquirePublisherLock,
  verifyOrPersistBinding,
  savePrivateJsonlState,
  loadPrivateJsonlState,
  parsePublicationsLogStrict
} = require('./file-journal');

function createFilePublisher({
  journalRoot,
  roots,
  incarnations,
  writers = {},
  registry = { terrariums: [] },
  fault = () => {},
  validateWriterLease = null
}) {
  if (!journalRoot || typeof journalRoot !== 'string') {
    throw new TypeError('journalRoot string required');
  }

  // 1. Assert root requirements fail-closed (roots must already exist and not overlap)
  assertRootRequirements(roots, journalRoot);

  const resolvedJournalRoot = path.resolve(journalRoot);
  const resolvedRoots = {
    N: path.resolve(roots.N),
    T: path.resolve(roots.T),
    R: path.resolve(roots.R)
  };

  // 2. Ensure journal directories exist with mode 0o700
  fs.mkdirSync(resolvedJournalRoot, { recursive: true, mode: 0o700 });
  const intentsDir = path.join(resolvedJournalRoot, 'intents');
  const pubsDir = path.join(resolvedJournalRoot, 'publications');
  const retainedDir = path.join(resolvedJournalRoot, 'retained');
  const stateDir = path.join(resolvedJournalRoot, 'state');

  fs.mkdirSync(intentsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(pubsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(retainedDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  assertDirectoryPermissions(resolvedJournalRoot);
  assertDirectoryPermissions(intentsDir);
  assertDirectoryPermissions(pubsDir);
  assertDirectoryPermissions(retainedDir);
  assertDirectoryPermissions(stateDir);

  // 3. Acquire exclusive publisher lease to prevent concurrent process collisions
  const lockHandle = acquirePublisherLock(resolvedJournalRoot);

  // 4. Verify or persist binding.json (roots and incarnations)
  const publicationsLogPath = path.join(pubsDir, 'publications.jsonl');
  let recovered;
  let parsed;
  try {
    verifyOrPersistBinding(resolvedJournalRoot, resolvedRoots, incarnations);
    parsed = parsePublicationsLogStrict(publicationsLogPath);
    recovered = recoverFileState({ publicationsMap: parsed.publicationsMap, intentsDir, stateDir });
  } catch (error) { lockHandle.release(); throw error; }
  const { publicationsMap, lastSequence: parsedLastSeq, lastDigest: parsedLastDigest } = parsed;

  let lastSequence = parsedLastSeq;
  let lastDigest = parsedLastDigest;

  const accounting = createAccountingTracker();
  const jsonlStates = recovered.states;
  const lastByEntity = recovered.lastByEntity;
  const activeIntentsByPath = recovered.activeIntentsByPath;
  let busy = false;
  let closed = false;
  let leaseValidator = validateWriterLease;
  function bindWriterLease(check) {
    if (typeof check !== 'function' || leaseValidator) throw new TypeError('Writer lease validator must be bound once');
    leaseValidator = check;
  }
  const assertOpen = () => { if (closed) throw new BlockedStateError('Publisher lease is closed'); };

  function checkIncarnationsComplete(candidateIncarnations) {
    if (!candidateIncarnations || typeof candidateIncarnations !== 'object') {
      throw new IncarnationMismatchError('Cursor incarnations object missing or not an object');
    }
    for (const r of ['N', 'T', 'R']) {
      const expected = incarnations[r];
      const actual = candidateIncarnations[r];
      if (!actual || actual !== expected) {
        throw new IncarnationMismatchError(
          `Root ${r} incarnation mismatch or omitted: expected ${expected}, got ${actual}`,
          { root: r, expected, actual }
        );
      }
    }
  }

  function getTargetFullPath(rootKey, relPath) {
    if (!resolvedRoots[rootKey]) {
      throw new FilePublisherError('UNKNOWN_ROOT', `Unknown root: ${rootKey}`, { root: rootKey });
    }
    const safeRel = normalizeAndAssertPath(relPath);
    const full = path.join(resolvedRoots[rootKey], safeRel);
    assertPathContained(resolvedRoots[rootKey], full);
    return full;
  }

  function prepare(intent) {
    assertOpen();
    if (busy) throw new BlockedStateError('Publisher operation is active');
    if (!intent || typeof intent !== 'object') {
      throw new TypeError('Intent object required');
    }

    const {
      operationId,
      writerId,
      root,
      path: relPath,
      category,
      operation,
      beforeVersion,
      afterVersion,
      expectedBytes,
      basis,
      dependencies,
      media
    } = intent;

    assertValidOperationId(operationId);
    if (leaseValidator) leaseValidator(writerId, intent.lease);
    if (!operation || !['append', 'replace', 'delete'].includes(operation)) {
      throw new TypeError(`Invalid operation: ${operation}`);
    }

    const safeRelPath = normalizeAndAssertPath(relPath);

    // Validate exclusions BEFORE opening any source file
    assertNotSecretPath(safeRelPath, expectedBytes);

    validateWriter({ writerId, category, customWriters: writers });
    validateBasis({ basis, root, relativePath: safeRelPath, registry, media });
    validateDependencies(dependencies, registry);

    const fullPath = getTargetFullPath(root, safeRelPath);
    const parentDir = path.dirname(fullPath);

    assertNoSymlinkAncestors(parentDir);
    if (fs.existsSync(parentDir)) {
      assertDirectoryPermissions(parentDir);
    }
    if (fs.existsSync(fullPath)) {
      assertNoSymlinkAncestors(fullPath);
      assertRegularFileAndPermissions(fullPath);
    }

    // Concurrency guard: reject concurrent active intent on same (root, path)
    const activeKey = `${root}:${safeRelPath}`;
    const prior = lastByEntity.get(activeKey);
    if (prior && String(beforeVersion) !== prior.afterVersion) throw new BlockedStateError('Entity version conflicts with committed parent');
    if ([...publicationsMap.values()].some(pub => pub.operationId === operationId)) throw new FilePublisherError('DUPLICATE_INTENT', 'Operation identity was already committed');
    const existingOp = activeIntentsByPath.get(activeKey);
    if (existingOp && existingOp !== operationId) {
      const existingFile = path.join(intentsDir, `${existingOp}.json`);
      if (fs.existsSync(existingFile)) {
        throw new FilePublisherError(
          'CONCURRENT_INTENT_CONFLICT',
          `Active intent ${existingOp} already prepared for ${root}:${safeRelPath}`,
          { activeOperationId: existingOp, path: safeRelPath }
        );
      } else {
        activeIntentsByPath.delete(activeKey);
      }
    }

    const intentFilePath = path.join(intentsDir, `${operationId}.json`);
    if (fs.existsSync(intentFilePath)) {
      throw new FilePublisherError('DUPLICATE_INTENT', `Intent ${operationId} already prepared`, { operationId });
    }

    let beforeSize = 0;
    let beforeSha256 = null;

    if (operation === 'append') {
      if (!expectedBytes || !Buffer.isBuffer(expectedBytes)) {
        throw new TypeError('append operation requires expectedBytes Buffer');
      }
      if (fs.existsSync(fullPath)) {
        const st = fs.statSync(fullPath);
        beforeSize = st.size;
        // Do NOT re-read or hash full completed prefix on routine append!
        const jKey = `${root}:${safeRelPath}`;
        const existingState = jsonlStates.get(jKey);
        if (beforeSize > 0 && category !== 'care' && !existingState) throw new BlockedStateError('Existing observation source requires explicit seed');
        if (existingState && existingState.capturedRawSize !== beforeSize) {
          throw new FilePublisherError(
            'SOURCE_SIZE_DRIFT',
            `Source file size (${beforeSize}) drifted from last captured size (${existingState.capturedRawSize})`,
            { beforeSize, capturedRawSize: existingState.capturedRawSize }
          );
        }
      }
    } else if (operation === 'replace') {
      if (!expectedBytes || !Buffer.isBuffer(expectedBytes)) {
        throw new TypeError('replace operation requires expectedBytes Buffer');
      }
      checkCaps({ category, path: safeRelPath, size: expectedBytes.length });
      if (fs.existsSync(fullPath)) {
        const st = fs.statSync(fullPath);
        beforeSize = st.size;
        const preimage = fs.readFileSync(fullPath);
        beforeSha256 = sha256(preimage);
        accounting.recordRealReadBytes(preimage.length);
        if (category === 'continuity') accounting.recordWriterWork(preimage.length, 'continuity-full-preimage-validation');
      }
    } else if (operation === 'delete') {
      if (!fs.existsSync(fullPath)) {
        throw new FilePublisherError('TARGET_MISSING', `File to delete does not exist: ${fullPath}`, { path: fullPath });
      }
      const st = fs.statSync(fullPath);
      beforeSize = st.size;
      const preimage = fs.readFileSync(fullPath);
      beforeSha256 = sha256(preimage);
      accounting.recordRealReadBytes(preimage.length);
    }

    const preparedRecord = {
      operationId,
      status: 'PREPARED',
      writerId,
      root,
      path: safeRelPath,
      category,
      operation,
      beforeVersion: String(beforeVersion !== undefined ? beforeVersion : ''),
      afterVersion: String(afterVersion !== undefined ? afterVersion : ''),
      beforeSize,
      beforeExists: fs.existsSync(fullPath),
      beforeSha256,
      expectedBytesHex: expectedBytes ? Buffer.from(expectedBytes).toString('hex') : null,
      expectedSize: expectedBytes ? Buffer.byteLength(expectedBytes) : null,
      seed: intent.seed === true,
      basis,
      dependencies: dependencies || [],
      media: media || null,
      createdAt: new Date().toISOString()
    };

    const recordJson = JSON.stringify(preparedRecord, null, 2);
    writeIntent(intentFilePath, preparedRecord);

    activeIntentsByPath.set(activeKey, operationId);
    accounting.recordMetadataBytes(Buffer.byteLength(recordJson, 'utf8'));
    accounting.recordValidation('prepare-validation');

    fault('after-prepare', { intentId: operationId, intent: preparedRecord });

    return { intentId: operationId, status: 'PREPARED' };
  }

  async function commitOnce(intentId, nativeOperation, lease) {
    assertValidOperationId(intentId);

    // If already committed, return existing publication without duplicate append
    for (const pub of publicationsMap.values()) {
      if (pub.operationId === intentId) {
        if (leaseValidator) leaseValidator(pub.writerId, lease);
        finishCommittedIntent({ publication: pub, intentsDir, stateDir });
        activeIntentsByPath.delete(`${pub.root}:${pub.path}`);
        return pub;
      }
    }

    const intentFilePath = path.join(intentsDir, `${intentId}.json`);
    if (!fs.existsSync(intentFilePath)) {
      throw new IntentNotFoundError(`Prepared intent ${intentId} does not exist`, { intentId });
    }

    const intent = JSON.parse(fs.readFileSync(intentFilePath, 'utf8'));
    if (leaseValidator) leaseValidator(intent.writerId, lease);
    const fullPath = getTargetFullPath(intent.root, intent.path);

    if (typeof nativeOperation === 'function') {
      const res = nativeOperation();
      if (res && typeof res.then === 'function') {
        await res;
      }
    }

    fault('after-native-operation', { intentId, intent });
    if (leaseValidator) leaseValidator(intent.writerId, lease);

    // Enforce native durability
    if (intent.operation !== 'delete' && fs.existsSync(fullPath)) {
      assertRegularFileAndPermissions(fullPath);
      syncFileAndDirectory(fullPath);
    } else if (fs.existsSync(path.dirname(fullPath))) {
      syncDirectory(path.dirname(fullPath));
    }

    let range = null;
    let payloads = [];
    let nextState;
    let continuityEncoding;
    const nextSeq = String(BigInt(lastSequence) + 1n);

    function stageRetained(name, bytes, role) {
      const full = path.join(retainedDir, name);
      fs.writeFileSync(full, bytes, { mode: 0o600 });
      syncFileAndDirectory(full);
      return [{ path: path.posix.join('retained', name), sha256: sha256(bytes), size: bytes.length, role }];
    }

    // VERIFY EXACT INTENDED BYTES/SIZE BEFORE ANY COMMITTED PUBLICATION
    if (intent.operation === 'append') {
      if (!fs.existsSync(fullPath)) {
        throw new BlockedStateError(`Source file missing after append: ${fullPath}`, { path: fullPath });
      }
      assertRegularFileAndPermissions(fullPath);
      const st = fs.statSync(fullPath);
      const currentSize = st.size;
      const expectedTotalSize = intent.beforeSize + intent.expectedSize;

      if (currentSize !== expectedTotalSize) {
        throw new BlockedStateError(
          `Append size mismatch: actual size ${currentSize} !== expected ${expectedTotalSize}`,
          { currentSize, expectedTotalSize, beforeSize: intent.beforeSize, expectedSize: intent.expectedSize }
        );
      }

      // Verify exact newly appended bytes on disk match expectedBytes
      const expectedBytes = Buffer.from(intent.expectedBytesHex, 'hex');
      const actualAppended = Buffer.alloc(intent.expectedSize);
      const fd = fs.openSync(fullPath, 'r');
      try {
        readExactBounded({
          fd,
          buffer: actualAppended,
          offset: 0,
          length: intent.expectedSize,
          position: intent.beforeSize
        });
      } finally {
        fs.closeSync(fd);
      }

      if (!actualAppended.equals(expectedBytes)) {
        throw new BlockedStateError(
          'Append bytes mismatch: bytes on disk do not match expectedBytes',
          { path: intent.path }
        );
      }

      const jKey = `${intent.root}:${intent.path}`;
      const prevJState = jsonlStates.get(jKey) || {
        capturedRawSize: intent.beforeSize,
        completedLfOffset: intent.beforeSize,
        rawCarry: Buffer.alloc(0),
        lastEofFragmentHash: null
      };

      const proj = appendProjection({
        sourcePath: fullPath,
        fromOffset: intent.beforeSize,
        currentSize,
        rawCarry: prevJState.rawCarry,
        category: intent.category,
        lastEofFragmentHash: prevJState.lastEofFragmentHash
      });

      nextState = proj.nextState;
      payloads = intent.category === 'care'
        ? stageRetained(`${intent.operationId}-range-${nextSeq}.bin`, proj.projectedBytes, 'complete')
        : [...stageRetained(`${intent.operationId}-complete-${nextSeq}.bin`, proj.completeBytes, 'complete'),
          ...(proj.eofBytes.length ? stageRetained(`${intent.operationId}-eof-${nextSeq}.bin`, proj.eofBytes, 'eof') : [])];
      range = proj.range;

      accounting.recordCaptureBytes(proj.projectedBytes.length);
      accounting.recordRealReadBytes(intent.expectedSize * 2);
    } else if (intent.operation === 'replace') {
      if (!fs.existsSync(fullPath)) {
        throw new BlockedStateError(`Target file missing after replace: ${fullPath}`, { path: fullPath });
      }
      assertRegularFileAndPermissions(fullPath);
      const contentBuf = fs.readFileSync(fullPath);
      checkCaps({ category: intent.category, path: intent.path, size: contentBuf.length });
      assertNotSecretPath(intent.path, contentBuf);

      if (intent.expectedBytesHex !== null) {
        const expectedBytes = Buffer.from(intent.expectedBytesHex, 'hex');
        if (!contentBuf.equals(expectedBytes)) {
          throw new BlockedStateError(
            'Replacement bytes mismatch: bytes on disk do not match expectedBytes',
            { path: intent.path }
          );
        }
      }

      if (['obs', 'observations', 'care'].includes(intent.category)) {
        if (!intent.seed) throw new BlockedStateError('Whole JSONL capture is seed-only');
        const proj = seedProjection({ sourceBuf: contentBuf, category: intent.category });
        nextState = proj.state;
        range = proj.range;
        payloads = intent.category === 'care' ? stageRetained(`${intent.operationId}-seed-${nextSeq}.bin`, proj.projectedBytes, 'complete')
          : [...stageRetained(`${intent.operationId}-seed-${nextSeq}.bin`, proj.completeBytes, 'complete'),
            ...(proj.eofBytes.length ? stageRetained(`${intent.operationId}-seed-eof-${nextSeq}.bin`, proj.eofBytes, 'eof') : [])];
      } else if (intent.category === 'continuity') {
        const priorEvents = jsonlStates.get(`${intent.root}:${intent.path}`)?.events || [];
        const proj = continuityReplaceProjection({ contentBuf, priorEvents });
        continuityEncoding = proj.continuityEncoding;
        nextState = proj.nextState;
        payloads = stageRetained(`${intent.operationId}-events-${nextSeq}.bin`, proj.deltaBytes, 'events');
        accounting.recordWriterWork(contentBuf.length, 'continuity-full-source-validation');
      } else payloads = stageRetained(`${intent.operationId}-postimage-${nextSeq}.bin`, contentBuf, 'postimage');
      accounting.recordCaptureBytes(payloads.reduce((sum, payload) => sum + payload.size, 0));
      accounting.recordRealReadBytes(contentBuf.length);
    } else if (intent.operation === 'delete') {
      if (fs.existsSync(fullPath)) {
        throw new BlockedStateError(`File still exists on disk after delete: ${fullPath}`, { path: fullPath });
      }
      payloads = [];
      range = null;
    }

    fault('before-fsync-committed', { intentId, intent });

    const pubWithoutDigest = {
      sequence: nextSeq,
      operationId: intent.operationId,
      writerId: intent.writerId,
      root: intent.root,
      path: intent.path,
      category: intent.category,
      operation: intent.operation,
      beforeVersion: String(intent.beforeVersion),
      afterVersion: String(intent.afterVersion),
      basis: intent.basis,
      dependencies: intent.dependencies || [],
      range,
      payloads,
      media: intent.media || null,
      parentDigest: lastDigest
    };
    if (intent.seed) pubWithoutDigest.seed = true;
    if (continuityEncoding) pubWithoutDigest.continuity_encoding = continuityEncoding;

    const pubDigest = sha256(canonicalJson(pubWithoutDigest));
    const publication = { ...pubWithoutDigest, digest: pubDigest };
    intent.pendingPublication = publication;
    if (nextState) intent.pendingState = { ...nextState, rawCarryHex: nextState.rawCarry.toString('hex') };
    if (intent.pendingState) delete intent.pendingState.rawCarry;
    writeIntent(intentFilePath, intent);
    fault('before-publication-log', { intentId, publication });

    const pubLine = JSON.stringify(publication) + '\n';
    fs.appendFileSync(publicationsLogPath, pubLine, { mode: 0o600 });
    syncFileAndDirectory(publicationsLogPath);

    lastSequence = nextSeq;
    lastDigest = pubDigest;
    publicationsMap.set(nextSeq, publication);
    lastByEntity.set(`${intent.root}:${intent.path}`, publication);
    fault('after-publication-log', { intentId, publication });
    finishCommittedIntent({ publication, intentsDir, stateDir });
    if (nextState) jsonlStates.set(`${intent.root}:${intent.path}`, { ...nextState,
      publicationSequence: publication.sequence, publicationDigest: publication.digest });
    activeIntentsByPath.delete(`${intent.root}:${intent.path}`);

    accounting.recordMetadataBytes(Buffer.byteLength(pubLine, 'utf8'));
    accounting.recordValidation('commit-durability');

    fault('after-commit', { publication });

    return publication;
  }

  async function commit(intentId, nativeOperation, { lease } = {}) {
    assertOpen();
    if (busy) throw new BlockedStateError('Publisher operation is active');
    busy = true;
    try { return await commitOnce(intentId, nativeOperation, lease); } finally { busy = false; }
  }

  async function reconcilePrepared(intentId, { lease } = {}) {
    assertOpen();
    assertValidOperationId(intentId);

    // If already committed, return it idempotently
    for (const pub of publicationsMap.values()) {
      if (pub.operationId === intentId) {
        if (leaseValidator) leaseValidator(pub.writerId, lease);
        finishCommittedIntent({ publication: pub, intentsDir, stateDir });
        activeIntentsByPath.delete(`${pub.root}:${pub.path}`);
        return { intentId, status: 'COMMITTED', resolution: 'already-committed', publication: pub };
      }
    }

    const intentFilePath = path.join(intentsDir, `${intentId}.json`);
    if (!fs.existsSync(intentFilePath)) {
      throw new IntentNotFoundError(`Prepared intent ${intentId} not found for reconciliation`, { intentId });
    }

    const intent = JSON.parse(fs.readFileSync(intentFilePath, 'utf8'));
    const fullPath = getTargetFullPath(intent.root, intent.path);

    if (!fs.existsSync(fullPath)) {
      if (intent.operation === 'delete' && intent.beforeExists === true) {
        const pub = await commit(intentId, () => {}, { lease });
        return { intentId, status: 'COMMITTED', resolution: 'exact-postimage-finalized', publication: pub };
      }
      if (intent.beforeExists === false) {
        fs.unlinkSync(intentFilePath);
        syncDirectory(intentsDir);
        activeIntentsByPath.delete(`${intent.root}:${intent.path}`);
        return { intentId, status: 'ABORTED', resolution: 'exact-preimage-unchanged' };
      }
      return {
        intentId,
        status: 'BLOCKED',
        reason: 'target-file-missing-unexpectedly',
        details: { beforeSize: intent.beforeSize }
      };
    }

    assertRegularFileAndPermissions(fullPath);
    const st = fs.statSync(fullPath);
    const currentSize = st.size;

    // Exact unchanged preimage => ABORTED
    if (currentSize === intent.beforeSize) {
      let isPreimage = true;
      if (intent.beforeSha256 !== null) {
        const currentHash = sha256(fs.readFileSync(fullPath));
        isPreimage = (currentHash === intent.beforeSha256);
      }
      if (isPreimage) {
        fs.unlinkSync(intentFilePath);
        syncDirectory(intentsDir);
        activeIntentsByPath.delete(`${intent.root}:${intent.path}`);
        return { intentId, status: 'ABORTED', resolution: 'exact-preimage-unchanged' };
      }
    }

    // Exact intended postimage => finalize to COMMITTED
    if (intent.operation === 'append' && intent.expectedSize !== null) {
      const expectedTotalSize = intent.beforeSize + intent.expectedSize;
      if (currentSize === expectedTotalSize) {
        const expectedBytes = Buffer.from(intent.expectedBytesHex, 'hex');
        const actualAppended = Buffer.alloc(intent.expectedSize);
        const fd = fs.openSync(fullPath, 'r');
        try {
          readExactBounded({
            fd,
            buffer: actualAppended,
            offset: 0,
            length: intent.expectedSize,
            position: intent.beforeSize
          });
        } finally {
          fs.closeSync(fd);
        }
        if (actualAppended.equals(expectedBytes)) {
          const pub = await commit(intentId, () => {}, { lease });
          return { intentId, status: 'COMMITTED', resolution: 'exact-postimage-finalized', publication: pub };
        }
      }
    } else if (intent.operation === 'replace' && intent.expectedSize !== null) {
      if (currentSize === intent.expectedSize) {
        const expectedBytes = Buffer.from(intent.expectedBytesHex, 'hex');
        const actualContent = fs.readFileSync(fullPath);
        if (actualContent.equals(expectedBytes)) {
          const pub = await commit(intentId, () => {}, { lease });
          return { intentId, status: 'COMMITTED', resolution: 'exact-postimage-finalized', publication: pub };
        }
      }
    }

    // Otherwise conflicting, partial, or unknown state => BLOCKED
    return {
      intentId,
      status: 'BLOCKED',
      reason: 'conflicting-or-partial-state',
      details: {
        currentSize,
        beforeSize: intent.beforeSize,
        expectedSize: intent.expectedSize
      }
    };
  }

  function cursor() {
    assertOpen();
    return {
      sequence: lastSequence,
      digest: lastDigest,
      rootIncarnations: { ...incarnations }
    };
  }

  function readRange({ after, through }) {
    assertOpen();
    if (!after || typeof after !== 'object' || !through || typeof through !== 'object') {
      throw new TypeError('after and through cursor objects required');
    }

    // Require complete exact incarnations matching current binding
    checkIncarnationsComplete(after.rootIncarnations);
    checkIncarnationsComplete(through.rootIncarnations);

    const startSeq = BigInt(after.sequence);
    const endSeq = BigInt(through.sequence);

    if (startSeq > endSeq) {
      throw new InvalidRangeError(
        `Invalid sequence range: after (${after.sequence}) > through (${through.sequence})`,
        { after: after.sequence, through: through.sequence }
      );
    }

    if (startSeq === 0n) {
      if (after.digest !== ZERO_DIGEST) {
        throw new IntegrityViolationError('Initial cursor digest must be zero hex digest', { expected: ZERO_DIGEST, actual: after.digest });
      }
    } else {
      const pubAtAfter = publicationsMap.get(after.sequence);
      if (!pubAtAfter || pubAtAfter.digest !== after.digest) {
        throw new IntegrityViolationError(
          `Cursor "after" digest mismatch at sequence ${after.sequence}`,
          { sequence: after.sequence, expected: pubAtAfter?.digest, actual: after.digest }
        );
      }
    }

    if (endSeq === 0n) {
      if (through.digest !== ZERO_DIGEST) {
        throw new IntegrityViolationError(`Through digest at sequence 0 must be zero digest`, { actual: through.digest });
      }
      return [];
    }

    const pubAtThrough = publicationsMap.get(through.sequence);
    if (!pubAtThrough || pubAtThrough.digest !== through.digest) {
      throw new IntegrityViolationError(
        `Cursor "through" digest mismatch at sequence ${through.sequence}`,
        { sequence: through.sequence, expected: pubAtThrough?.digest, actual: through.digest }
      );
    }

    const records = [];
    let expectedSeq = startSeq + 1n;
    let expectedParentDigest = startSeq === 0n ? ZERO_DIGEST : after.digest;

    while (expectedSeq <= endSeq) {
      const seqStr = String(expectedSeq);
      const pub = publicationsMap.get(seqStr);
      if (!pub) {
        throw new IntegrityViolationError(`Missing contiguous publication sequence ${seqStr}`, { sequence: seqStr });
      }
      if (pub.parentDigest !== expectedParentDigest) {
        throw new IntegrityViolationError(
          `Cryptographic chain violation at sequence ${seqStr}: parentDigest mismatch`,
          { sequence: seqStr, expectedParent: expectedParentDigest, actualParent: pub.parentDigest }
        );
      }

      const pubWithoutDigest = { ...pub };
      delete pubWithoutDigest.digest;
      const expectedDigest = sha256(canonicalJson(pubWithoutDigest));
      if (pub.digest !== expectedDigest) {
        throw new IntegrityViolationError(
          `Digest corruption in publication ${seqStr}`,
          { sequence: seqStr, expected: expectedDigest, actual: pub.digest }
        );
      }

      records.push(pub);
      expectedParentDigest = pub.digest;
      expectedSeq += 1n;
    }

    accounting.recordValidation('read-range-validation');
    return records;
  }

  function assertSealable() {
    assertOpen();
    assertRootRequirements(resolvedRoots, resolvedJournalRoot);
    verifyOrPersistBinding(resolvedJournalRoot, resolvedRoots, incarnations);
    const intentFiles = fs.readdirSync(intentsDir).filter(f => f.endsWith('.json'));
    if (intentFiles.length > 0) {
      throw new SealFailedError(
        `Cannot seal publisher: ${intentFiles.length} unresolved prepared intents exist`,
        { pendingIntents: intentFiles }
      );
    }
    assertNoPendingJournalsOrReservations(resolvedRoots.N);
    accounting.recordValidation('assert-sealable');
    return true;
  }

  function retainedPayload(publication, payloadIndex = 0) {
    assertOpen();
    if (!publication || !Array.isArray(publication.payloads) || publication.payloads.length === 0) {
      return null;
    }

    const payload0 = publication.payloads[payloadIndex];
    if (!payload0) throw new IntegrityViolationError('Payload index is invalid');
    const fullRetainedPath = path.join(resolvedJournalRoot, payload0.path);

    assertPathContained(retainedDir, fullRetainedPath);
    assertNoSymlinkAncestors(fullRetainedPath);
    if (!fs.existsSync(fullRetainedPath)) {
      throw new FilePublisherError('RETAINED_PAYLOAD_MISSING', `Retained payload missing: ${fullRetainedPath}`, { path: fullRetainedPath });
    }

    assertRegularFileAndPermissions(fullRetainedPath);
    const buf = fs.readFileSync(fullRetainedPath);
    const hash = sha256(buf);
    if (buf.length !== payload0.size || hash !== payload0.sha256) {
      throw new IntegrityViolationError(
        `Retained payload size or hash mismatch: expected (${payload0.size}, ${payload0.sha256}), got (${buf.length}, ${hash})`,
        { expected: payload0, actual: { size: buf.length, sha256: hash } }
      );
    }
    return buf;
  }

  function close() {
    if (closed) return;
    if (busy) throw new BlockedStateError('Cannot close an active publisher operation');
    lockHandle.release();
    closed = true;
  }

  return {
    bindWriterLease,
    catalog() { assertOpen(); return JSON.parse(JSON.stringify([...lastByEntity.values()].filter(pub => pub.operation !== 'delete'))); },
    journalRoot: resolvedJournalRoot,
    roots: resolvedRoots,
    incarnations: { ...incarnations },
    accounting,
    prepare,
    commit,
    reconcilePrepared,
    cursor,
    readRange,
    assertSealable,
    retainedPayload,
    close
  };
}

module.exports = {
  ZERO_DIGEST,
  canonicalJson,
  createFilePublisher
};
