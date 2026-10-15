'use strict';

const {
  SPEC,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  getSourceProjectDescriptors
} = require('../../../lib/sensor-authority-dla/source-spec');
const {
  canonicalJson,
  sha256Hex,
  IntegrationContractError,
  ZERO_DIGEST
} = require('./contracts');
const { parseStrict } = require('./core-artifacts');
const { validateRow, keyForChange } = require('./core-table-fold');
const { convertCareAppendNative, resolveCareSeed } = require('./pilot-care-wire');
const { convertLengthAppendNative } = require('./pilot-length-wire');
const { normalizeAndAssertPath } = require('./file-path-security');
const { assertNotSecretPath } = require('./file-admission');
const { validateProfile } = require('../../../lib/resident-profile-schema');
const {
  AUTHORITY_FORMAT,
  AUTHORITY_VERSION,
  MAX_EVENTS,
  isSorted,
  validateEvent,
  validateAuthorityDocument
} = require('../../../lib/keeper-continuity-schema');

const HISTORICAL_TABLES = Object.freeze(
  Object.keys(SPEC.tables).filter(t => t.startsWith('sensor_migration_'))
);

function validateSeedTableObjects(tableObjects) {
  if (!Array.isArray(tableObjects) || tableObjects.length !== INCLUDED_TABLES.length) {
    throw new IntegrationContractError(
      'INVALID_SEED_TABLES',
      `Seed must contain exactly ${INCLUDED_TABLES.length} positive SPEC table descriptors, got ${tableObjects?.length}`
    );
  }
  const descriptors = getSourceProjectDescriptors();
  const seenTables = new Set();
  const resultMap = new Map();

  for (const obj of tableObjects) {
    if (!obj || typeof obj !== 'object') {
      throw new IntegrationContractError('INVALID_SEED_TABLE_OBJECT', 'Seed table descriptor must be an object');
    }
    const { table, bytes, sha256, size } = obj;
    if (!table || !INCLUDED_TABLES.includes(table)) {
      throw new IntegrationContractError('UNKNOWN_SEED_TABLE', `Seed table '${table}' is unknown or dropped`);
    }
    if (seenTables.has(table)) {
      throw new IntegrationContractError('DUPLICATE_SEED_TABLE', `Duplicate seed table descriptor: ${table}`);
    }
    seenTables.add(table);
    if (!Buffer.isBuffer(bytes)) {
      throw new IntegrationContractError('INVALID_SEED_BYTES', `Seed table '${table}' bytes must be a Buffer`);
    }
    if (bytes.length !== size) {
      throw new IntegrationContractError('SEED_SIZE_MISMATCH', `Seed table '${table}' size mismatch: expected ${bytes.length}, got ${size}`);
    }
    const digest = sha256Hex(bytes);
    if (digest !== sha256) {
      throw new IntegrationContractError('SEED_DIGEST_MISMATCH', `Seed table '${table}' sha256 mismatch: expected ${digest}, got ${sha256}`);
    }
    const descriptor = descriptors[table];
    if (bytes.length > 0) {
      if (bytes.at(-1) !== 10) {
        throw new IntegrationContractError('TORN_SEED_TABLE', `Torn typed seed table: ${table}`);
      }
      const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).slice(0, -1).split('\n');
      for (const line of lines) {
        if (!line) throw new IntegrationContractError('BLANK_SEED_LINE', `Blank line in seed table '${table}'`);
        const cells = parseStrict(Buffer.from(line));
        validateRow(cells, descriptor);
      }
    }
    resultMap.set(table, { table, bytes, sha256, size });
  }

  return resultMap;
}

function validateDbTxWire(tx, throughCursor, expectedSeq, expectedParentDigest) {
  if (!tx || typeof tx !== 'object') {
    throw new IntegrationContractError('INVALID_TX_WIRE', 'Database transaction must be an object');
  }
  const { sequence, transactionId, writerId, requestDigest, incarnation,
    schemaDigest, specDigest, parentDigest, changes, droppedTouches, digest } = tx;

  if (sequence !== expectedSeq) {
    throw new IntegrationContractError('TX_SEQUENCE_MISMATCH', `Expected tx sequence ${expectedSeq}, got ${sequence}`);
  }
  if (parentDigest !== expectedParentDigest) {
    throw new IntegrationContractError('TX_PARENT_DIGEST_MISMATCH', `Expected tx parentDigest ${expectedParentDigest}, got ${parentDigest}`);
  }
  if (incarnation !== throughCursor.incarnation || schemaDigest !== throughCursor.schemaDigest || specDigest !== throughCursor.specDigest) {
    throw new IntegrationContractError('TX_CURSOR_EPOCH_MISMATCH', 'Transaction epoch does not match through cursor');
  }

  const { digest: _, ...body } = tx;
  const calculatedDigest = sha256Hex(canonicalJson(body));
  if (digest !== calculatedDigest) {
    throw new IntegrationContractError('TX_DIGEST_MISMATCH', `Tx digest mismatch: expected ${calculatedDigest}, got ${digest}`);
  }

  if (!Array.isArray(changes) || !Array.isArray(droppedTouches)) {
    throw new IntegrationContractError('INVALID_TX_PROJECTIONS', 'Changes and droppedTouches must be arrays');
  }

  const descriptors = getSourceProjectDescriptors();
  for (const change of changes) {
    if (!change || typeof change !== 'object') {
      throw new IntegrationContractError('INVALID_CHANGE', 'Change must be an object');
    }
    if (HISTORICAL_TABLES.includes(change.table)) {
      throw new IntegrationContractError('HISTORICAL_TABLE_MUTATION', `Historical table '${change.table}' permits no new delta`);
    }
    if (DROPPED_TABLES.includes(change.table)) {
      throw new IntegrationContractError('DROPPED_TABLE_MUTATION', `Dropped table '${change.table}' cannot have changes`);
    }
    const descriptor = descriptors[change.table];
    if (!descriptor || !INCLUDED_TABLES.includes(change.table)) {
      throw new IntegrationContractError('UNKNOWN_CHANGE_TABLE', `Unknown table '${change.table}' in transaction`);
    }
    const key = keyForChange(change.key, descriptor);
    if (change.cells !== null) {
      const validated = validateRow(change.cells, descriptor);
      if (validated.key !== key) {
        throw new IntegrationContractError('CHANGE_KEY_MISMATCH', 'Changed PK differs from typed row PK');
      }
    }
  }

  for (const droppedTable of droppedTouches) {
    if (!DROPPED_TABLES.includes(droppedTable)) {
      throw new IntegrationContractError('INVALID_DROPPED_TOUCH', `Table '${droppedTable}' is not a declared dropped table`);
    }
  }

  return true;
}

function validateNativeFilePub(pub, expectedSeq, expectedParentDigest, { weightPreferenceEnabled = false } = {}) {
  if (!pub || typeof pub !== 'object') {
    throw new IntegrationContractError('INVALID_NATIVE_FILE_PUB', 'Native file publication must be an object');
  }
  const { sequence, parentDigest, digest, kind, root, path: relPath } = pub;
  if (sequence !== expectedSeq) {
    throw new IntegrationContractError('FILE_SEQUENCE_MISMATCH', `Expected file sequence ${expectedSeq}, got ${sequence}`);
  }
  if (parentDigest !== expectedParentDigest) {
    throw new IntegrationContractError('FILE_PARENT_DIGEST_MISMATCH', `Expected parentDigest ${expectedParentDigest}, got ${parentDigest}`);
  }
  const { digest: _, ...body } = pub;
  const cleanBody = { ...body };
  if (Array.isArray(cleanBody.payloads)) {
    cleanBody.payloads = cleanBody.payloads.map(({ bytes, ...p }) => p);
  }
  const expectedHash = sha256Hex(canonicalJson(cleanBody));
  if (digest !== expectedHash) {
    throw new IntegrationContractError('FILE_DIGEST_MISMATCH', `File pub digest mismatch: expected ${expectedHash}, got ${digest}`);
  }
  if (pub.kind) {
    if (!['observation_append', 'profile_put', 'profile_delete', 'continuity_merge', 'care_append', 'care_length_append',
      'care_preference_replace', ...(weightPreferenceEnabled ? ['care_weight_unit_preference_replace'] : []),
      'append', 'replace', 'delete'].includes(pub.kind)) {
      throw new IntegrationContractError('UNKNOWN_FILE_PUB_KIND', `Unknown native file publication kind: ${kind}`);
    }
  } else if (pub.operation) {
    if (!['append', 'replace', 'delete'].includes(pub.operation)) {
      throw new IntegrationContractError('UNKNOWN_FILE_PUB_KIND', `Unknown file publication operation: ${pub.operation}`);
    }
  } else {
    throw new IntegrationContractError('UNKNOWN_FILE_PUB_KIND', 'Missing kind or operation in file publication');
  }
  if (!['N', 'T', 'R'].includes(root)) {
    throw new IntegrationContractError('UNKNOWN_FILE_PUB_ROOT', `Unknown native file publication root: ${root}`);
  }
  const normalized = normalizeAndAssertPath(relPath);
  assertNotSecretPath(normalized);
  if (pub.kind === 'continuity_merge') {
    const op = pub.projectedOperation;
    if (normalized !== 'keeper-continuity/events.json' || root !== 'N' || pub.sourceRange !== null ||
        !op || op.kind !== 'continuity-merge' || !Array.isArray(op.deltaEvents) ||
        !op.encoding || ![null, 2].includes(op.encoding.indent) || typeof op.encoding.newline !== 'boolean') {
      throw new IntegrationContractError('INVALID_CONTINUITY_PUB', 'Invalid native continuity merge publication');
    }
    for (const event of op.deltaEvents) validateEvent(event, 'continuity delta event');
    const merged = parseStrict(Buffer.from(pub.projectedBytes, 'base64'));
    validateAuthorityDocument(merged);
  }
  if (pub.kind === 'care_append' || pub.kind === 'care_length_append') {
    // Strict care wire validation (exact field set, canonical base64 fragments,
    // exact raw range, no birth/tombstone/postimage) before any conversion.
    require('./pilot-file-records').validatePublication(pub, { allowLengthAppend: pub.kind === 'care_length_append' });
  }
  if (pub.kind === 'care_preference_replace') {
    try { require('./pilot-file-records').validatePublication(pub, { allowLengthPreference: true }); }
    catch (error) { throw new IntegrationContractError('INVALID_LENGTH_PREFERENCE_PUB', error.message); }
  }
  if (pub.kind === 'care_weight_unit_preference_replace') {
    if (!weightPreferenceEnabled) throw new IntegrationContractError('INVALID_WEIGHT_PREFERENCE_PUB', 'Weight preference publication is outside the explicit v11 decoder');
    try { require('./pilot-file-records').validatePublication(pub, { allowWeightPreference: true }); }
    catch (error) { throw new IntegrationContractError('INVALID_WEIGHT_PREFERENCE_PUB', error.message); }
  }
  return true;
}

function convertObsAppendNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  const sRange = nativePub.sourceRange;
  if (!sRange || typeof sRange.from !== 'string' || typeof sRange.to !== 'string') {
    throw new IntegrationContractError('INVALID_SOURCE_RANGE', 'Missing or invalid source range in observation append');
  }
  if (!prior && sRange.from !== '0') {
    throw new IntegrationContractError(
      'RANGE_PREDECESSOR_MISMATCH',
      `Absent observation predecessor requires source range from '0', got '${sRange.from}'`
    );
  }
  const isBirth = Boolean(nativePub.birth || nativePub.birthCommitment);
  if (isBirth) {
    if (prior) {
      throw new IntegrationContractError(
        'INVALID_BIRTH_ON_EXISTING',
        'Present observation predecessor cannot declare birth'
      );
    }
    if (sRange.from !== '0' || sRange.supersedesEof !== null) {
      throw new IntegrationContractError(
        'INVALID_BIRTH_RANGE',
        'Birth observation must start at offset 0 without predecessor EOF'
      );
    }
    const bc = nativePub.birthCommitment;
    if (!bc || bc.presence !== true || !/^[0-9a-f]{64}$/.test(bc.commitmentHash || '')) {
      throw new IntegrationContractError(
        'INVALID_BIRTH_COMMITMENT',
        'Invalid birth commitment in observation publication'
      );
    }
  }
  if (prior && prior.rawSize !== sRange.from) {
    throw new IntegrationContractError('RANGE_PREDECESSOR_MISMATCH', `JSONL range from (${sRange.from}) does not follow prior size (${prior.rawSize})`);
  }
  if ((sRange.supersedesEof || null) !== (prior?.eofHash || null)) {
    throw new IntegrationContractError('EOF_MISMATCH', 'EOF_MISMATCH: supersession differs from prior EOF identity');
  }
  const range = {
    from: sRange.from,
    to: sRange.to,
    completedLfOffset: sRange.completedLfOffset || sRange.to,
    supersedesEof: sRange.supersedesEof || null
  };
  const projOp = nativePub.projectedOperation || {};
  const completeBuf = projOp.completeBytes ? Buffer.from(projOp.completeBytes, 'base64') : Buffer.alloc(0);
  const completeRelPath = `file-payloads/${sealSha256}/${nativePub.sequence}-complete.bin`;
  const payloads = [{
    path: completeRelPath,
    size: completeBuf.length,
    sha256: sha256Hex(completeBuf),
    role: 'complete'
  }];
  const payloadBuffers = [{ path: completeRelPath, bytes: completeBuf, root: nativePub.root }];

  let eofBuf = Buffer.alloc(0);
  if (projOp.eofBytes) {
    eofBuf = Buffer.from(projOp.eofBytes, 'base64');
    const eofRelPath = `file-payloads/${sealSha256}/${nativePub.sequence}-eof.bin`;
    payloads.push({
      path: eofRelPath,
      size: eofBuf.length,
      sha256: sha256Hex(eofBuf),
      role: 'eof'
    });
    payloadBuffers.push({ path: eofRelPath, bytes: eofBuf, root: nativePub.root });
  }

  const priorComplete = prior?.completeBytes || Buffer.alloc(0);
  const newComplete = Buffer.concat([priorComplete, completeBuf]);
  fileState.set(key, {
    root: nativePub.root,
    path: normalized,
    version: afterVersion,
    completeBytes: newComplete,
    eofHash: eofBuf.length > 0 ? sha256Hex(eofBuf) : null,
    rawSize: sRange.to,
    bytes: Buffer.concat([newComplete, eofBuf]),
    media: null
  });

  return { operation: 'append', category: 'obs', payloads, payloadBuffers, range, media: null, seed: !prior, creation: !prior };
}

function convertProfilePutNative(nativePub, fileState, sealSha256, key, normalized, afterVersion) {
  let postimageBuf;
  if (typeof nativePub.projectedBytes === 'string') {
    postimageBuf = Buffer.from(nativePub.projectedBytes, 'base64');
  } else if (Buffer.isBuffer(nativePub.projectedBytes)) {
    postimageBuf = nativePub.projectedBytes;
  } else if (Buffer.isBuffer(nativePub.postimage)) {
    postimageBuf = nativePub.postimage;
  } else if (typeof nativePub.postimage === 'string') {
    postimageBuf = Buffer.from(nativePub.postimage, 'utf8');
  } else if (nativePub.postimage && typeof nativePub.postimage === 'object') {
    postimageBuf = Buffer.from(JSON.stringify(nativePub.postimage), 'utf8');
  } else {
    throw new IntegrationContractError('MISSING_PROFILE_POSTIMAGE', 'Profile put requires postimage payload');
  }

  if (nativePub.root === 'R' && normalized.endsWith('.json')) {
    const parts = normalized.split('/');
    if (parts.length >= 2) {
      const tid = parts[0];
      const resId = parts[1].replace('.json', '');
      const parsed = JSON.parse(postimageBuf.toString('utf8'));
      const check = validateProfile(parsed, { terrariumId: tid, residentId: resId });
      if (!check.valid) {
        throw new IntegrationContractError('INVALID_PROFILE_SCHEMA', `Profile schema invalid: ${check.error}`);
      }
    }
  }

  const postimagePath = `file-payloads/${sealSha256}/${nativePub.sequence}-profile.json`;
  const payloads = [{
    path: postimagePath,
    size: postimageBuf.length,
    sha256: sha256Hex(postimageBuf),
    role: 'postimage'
  }];
  const payloadBuffers = [{ path: postimagePath, bytes: postimageBuf, root: nativePub.root }];

  fileState.set(key, {
    root: nativePub.root,
    path: normalized,
    version: afterVersion,
    bytes: postimageBuf,
    media: null
  });

  return { operation: 'replace', category: 'profile', payloads, payloadBuffers, range: null, media: null };
}

function convertFixtureOperation(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  const operation = nativePub.operation;
  const category = nativePub.category || 'obs';
  const range = nativePub.range || null;
  let media = nativePub.media || null;
  const rawPayloads = nativePub.payloads || [];
  let payloads = rawPayloads.map(({ bytes: _b, ...p }) => ({ ...p }));
  const payloadBuffers = [];

  if (operation === 'delete') {
    if (!prior) throw new IntegrationContractError('MISSING_DELETE_PREDECESSOR', `MISSING_DELETE_PREDECESSOR: Delete requires predecessor for ${key}`);
    fileState.delete(key);
  } else if (category === 'continuity') {
    const eventPayload = rawPayloads.find(p => p.role === 'events') || rawPayloads[0];
    const eventBuf = eventPayload?.bytes || Buffer.from('[]');
    const eventRel = `file-payloads/${sealSha256}/${nativePub.sequence}-events.bin`;
    payloads = [{ path: eventRel, size: eventBuf.length, sha256: sha256Hex(eventBuf), role: 'events' }];
    payloadBuffers.push({ path: eventRel, bytes: eventBuf, root: nativePub.root });
    let newEvents = [];
    try { const parsed = JSON.parse(eventBuf.toString('utf8')); newEvents = Array.isArray(parsed) ? parsed : (parsed.events || []); } catch (_) {}
    let existingEvents = [];
    try { if (prior?.bytes) existingEvents = JSON.parse(prior.bytes.toString('utf8')).events || []; } catch (_) {}
    const eventMap = new Map(existingEvents.map(e => [e.event_id, e]));
    for (const ev of newEvents) eventMap.set(ev.event_id, ev);
    const combined = [...eventMap.values()].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : a.event_id < b.event_id ? -1 : 1));
    const encoding = nativePub.continuity_encoding || { indent: null, newline: false };
    const document = { format: 'terrarium-tracker-keeper-continuity', version: 1, events: combined };
    const docBytes = Buffer.from(JSON.stringify(document, null, encoding.indent) + (encoding.newline ? '\n' : ''));
    fileState.set(key, { root: nativePub.root, path: normalized, version: afterVersion, bytes: docBytes, media: null });
    media = null;
  } else if (['obs', 'observations', 'care'].includes(category)) {
    if ((range?.supersedesEof || null) !== (prior?.eofHash || null)) {
      throw new IntegrationContractError('EOF_MISMATCH', `EOF_MISMATCH: EOF supersession mismatch for ${key}`);
    }
    const compPayload = rawPayloads.find(p => p.role === 'complete');
    const eofPayload = rawPayloads.find(p => p.role === 'eof');
    const compBuf = compPayload?.bytes || Buffer.alloc(0);
    const eofBuf = eofPayload?.bytes || Buffer.alloc(0);
    for (const p of rawPayloads) {
      if (p.bytes) payloadBuffers.push({ path: p.path, bytes: p.bytes, root: nativePub.root });
    }
    const priorComplete = prior?.completeBytes || Buffer.alloc(0);
    const newComplete = Buffer.concat([priorComplete, compBuf]);
    fileState.set(key, {
      root: nativePub.root,
      path: normalized,
      version: afterVersion,
      completeBytes: newComplete,
      eofHash: eofPayload ? eofPayload.sha256 : null,
      rawSize: range?.to || String(newComplete.length + eofBuf.length),
      bytes: Buffer.concat([newComplete, eofBuf]),
      media: null
    });
  } else {
    const postPayload = rawPayloads.find(p => p.role === 'postimage') || rawPayloads[0];
    const postimageBuf = postPayload?.bytes || Buffer.alloc(0);
    for (const p of rawPayloads) {
      if (p.bytes) payloadBuffers.push({ path: p.path, bytes: p.bytes, root: nativePub.root });
    }
    fileState.set(key, { root: nativePub.root, path: normalized, version: afterVersion, bytes: postimageBuf, media });
  }

  return { operation, category, payloads, payloadBuffers, range, media };
}

function convertContinuityMergeNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  require('./pilot-file-records').validatePublication(nativePub);
  const op = nativePub.projectedOperation || {};
  if (!Array.isArray(op.deltaEvents)) {
    throw new IntegrationContractError('MISSING_CONTINUITY_DELTA', 'Continuity merge requires a delta events array');
  }
  for (const event of op.deltaEvents) validateEvent(event, 'continuity delta event');
  const encoding = op.encoding;
  const postimage = require('./core-artifacts').parseStrict(Buffer.from(nativePub.projectedBytes, 'base64'));
  const deltaIds = new Set(op.deltaEvents.map(event => event.event_id));
  const orderedDelta = postimage.events.filter(event => deltaIds.has(event.event_id));
  const eventBuf = Buffer.from(JSON.stringify(orderedDelta), 'utf8');
  const eventRel = `file-payloads/${sealSha256}/${nativePub.sequence}-events.bin`;

  const existingEvents = prior ? require('./core-artifacts').parseStrict(prior.bytes).events : [];
  if (op.beforeVersion !== String(existingEvents.length) || op.presenceBefore !== Boolean(prior)) {
    throw new IntegrationContractError('CONTINUITY_PREDECESSOR_MISMATCH', 'Continuity predecessor presence or event count differs');
  }
  const eventMap = new Map(existingEvents.map(e => [e.event_id, e]));
  for (const event of orderedDelta) {
    if (eventMap.has(event.event_id)) throw new IntegrationContractError('CONTINUITY_EVENT_CONFLICT', 'Continuity delta repeats a predecessor event');
    eventMap.set(event.event_id, event);
  }
  const combined = [...eventMap.values()].sort((a, b) =>
    (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : a.event_id < b.event_id ? -1 : 1));
  const document = { format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: combined };
  validateAuthorityDocument(document);
  const docBytes = Buffer.from(JSON.stringify(document, null, encoding.indent) + (encoding.newline ? '\n' : ''));
  if (!docBytes.equals(Buffer.from(nativePub.projectedBytes, 'base64'))) {
    throw new IntegrationContractError('CONTINUITY_POSTIMAGE_MISMATCH', 'Continuity event fold differs from retained native postimage');
  }
  fileState.set(key, { root: 'N', path: normalized, version: afterVersion, bytes: docBytes, media: null });

  return {
    operation: 'replace',
    category: 'continuity',
    payloads: [{ path: eventRel, size: eventBuf.length, sha256: sha256Hex(eventBuf), role: 'events' }],
    payloadBuffers: [{ path: eventRel, bytes: eventBuf, root: 'N' }],
    range: null,
    media: null,
    continuity_encoding: encoding
  };
}

function convertNativeFilePubToLegacy(nativePub, fileState, sealSha256, legacySeq, legacyParentDigest, { weightPreferenceEnabled = false } = {}) {
  const normalized = normalizeAndAssertPath(nativePub.path);
  const key = `${nativePub.root}:${normalized}`;
  const prior = fileState.get(key);
  const beforeVersion = prior?.version || '0';
  const afterVersion = String(BigInt(beforeVersion) + 1n);
  const operationId = nativePub.transactionId || `op-${nativePub.sequence}`;

  let converted;
  if (nativePub.kind === 'care_preference_replace') {
    converted = require('./pilot-length-preference-wire').convertLengthPreferenceNative(
      nativePub, fileState, nativePub.digest, key, normalized, prior, afterVersion
    );
  } else if (nativePub.kind === 'care_weight_unit_preference_replace') {
    if (!weightPreferenceEnabled) throw new IntegrationContractError('UNKNOWN_FILE_PUB_KIND', 'Weight preference publication requires v11 decoding');
    converted = require('./pilot-weight-preference-wire').convertWeightPreferenceNative(
      nativePub, fileState, nativePub.digest, key, normalized, prior, afterVersion
    );
  } else if (nativePub.kind === 'care_length_append') {
    converted = convertLengthAppendNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion);
  } else if (nativePub.kind === 'care_append') {
    converted = convertCareAppendNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion);
  } else if (nativePub.kind === 'observation_append' || nativePub.kind === 'append') {
    converted = convertObsAppendNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion);
  } else if (nativePub.kind === 'continuity_merge') {
    converted = convertContinuityMergeNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion);
  } else if (nativePub.kind === 'profile_put' || nativePub.kind === 'replace') {
    converted = convertProfilePutNative(nativePub, fileState, sealSha256, key, normalized, afterVersion);
  } else if (nativePub.kind === 'profile_delete' || nativePub.kind === 'delete' || nativePub.tombstone) {
    if (!prior) throw new IntegrationContractError('MISSING_DELETE_PREDECESSOR', `MISSING_DELETE_PREDECESSOR: Delete requires predecessor for ${key}`);
    fileState.delete(key);
    converted = { operation: 'delete', category: 'profile', payloads: [], payloadBuffers: [], range: null, media: null };
  } else if (nativePub.operation) {
    converted = convertFixtureOperation(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion);
  } else {
    throw new IntegrationContractError('UNKNOWN_FILE_PUB_KIND', 'Cannot convert unrecognized file publication');
  }

  const legacyRow = {
    sequence: legacySeq,
    parentDigest: legacyParentDigest,
    root: nativePub.root,
    path: normalized,
    operation: converted.operation,
    operationId,
    beforeVersion,
    afterVersion,
    category: converted.category,
    payloads: converted.payloads,
    originalPubDigest: nativePub.digest
  };
  if (converted.range) legacyRow.range = converted.range;
  if (converted.media) legacyRow.media = converted.media;
  if (converted.continuity_encoding) legacyRow.continuity_encoding = converted.continuity_encoding;
  if (converted.preferenceTransition) legacyRow.preferenceTransition = converted.preferenceTransition;
  if (nativePub.continuity_encoding) legacyRow.continuity_encoding = nativePub.continuity_encoding;
  if (nativePub.seed || converted.seed) legacyRow.seed = nativePub.seed || converted.seed;
  if (converted.creation) legacyRow.creation = converted.creation;

  const { digest: _, ...body } = legacyRow;
  legacyRow.digest = sha256Hex(canonicalJson(body));
  return { legacyRow, payloadBuffers: converted.payloadBuffers };
}

// Explicit legacy continuity seed contract: the retained payload is the event
// delta ARRAY (role "events"), never a fabricated or permissively-emptied value.
// It is validated strictly (exact fields, unique ids, canonical order, cap) and
// the canonical authority document is rebuilt with the declared encoding.
function validateLegacyContinuitySeedEvents(events) {
  if (events.length > MAX_EVENTS) {
    throw new IntegrationContractError('CONTINUITY_SEED_CAP', `Legacy continuity seed exceeds ${MAX_EVENTS} events`);
  }
  const ids = new Set();
  for (let i = 0; i < events.length; i++) {
    validateEvent(events[i], `continuity seed events[${i}]`);
    const id = events[i].event_id;
    if (ids.has(id)) {
      throw new IntegrationContractError('CONTINUITY_SEED_DUPLICATE_EVENT', `Duplicate legacy continuity seed event_id "${id}"`);
    }
    ids.add(id);
  }
  if (!isSorted(events)) {
    throw new IntegrationContractError('CONTINUITY_SEED_ORDER', 'Legacy continuity seed events are not in canonical order');
  }
  return events;
}

function convertContinuitySeed(seedFile, normalized, key, bytes, fileState, legacySeq, legacyParentDigest) {
  const parsed = require('./core-artifacts').parseStrict(bytes);
  const isLegacyArray = Array.isArray(parsed);
  const declaredEncoding = seedFile.continuity_encoding;
  if (isLegacyArray &&
      (!declaredEncoding || ![null, 2].includes(declaredEncoding.indent) || typeof declaredEncoding.newline !== 'boolean')) {
    throw new IntegrationContractError('CONTINUITY_SEED_ENCODING', 'Legacy continuity seed requires an explicit declared encoding');
  }
  const encoding = declaredEncoding || { indent: 2, newline: true };

  let events;
  let document;
  if (isLegacyArray) {
    events = validateLegacyContinuitySeedEvents(parsed);
    document = { format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events };
  } else {
    // Native typed descriptor: the payload is the ordinary authority document.
    validateAuthorityDocument(parsed);
    events = parsed.events;
    // Frozen keeper-continuity wire identity retained for existing-reader compatibility.
    document = { format: 'terrarium-tracker-keeper-continuity', version: 1, events };
  }

  const eventsBuf = Buffer.from(JSON.stringify(events));
  const eventsRel = `file-payloads/seed/N-${normalized.replace(/[/.]/g, '_')}-events.bin`;
  const payloads = [{
    path: eventsRel,
    size: eventsBuf.length,
    sha256: sha256Hex(eventsBuf),
    role: 'events'
  }];
  const payloadBuffers = [{ path: eventsRel, bytes: eventsBuf, root: 'N' }];
  const docBytes = Buffer.from(JSON.stringify(document, null, encoding.indent) + (encoding.newline ? '\n' : ''));
  // Native documents must preserve their exact retained bytes; legacy arrays are
  // deltas, so only the canonical authority document they imply is emitted.
  if (!isLegacyArray && !docBytes.equals(bytes)) {
    throw new IntegrationContractError('CONTINUITY_SEED_MISMATCH', 'Continuity seed encoding does not preserve its exact bytes');
  }
  fileState.set(key, { root: 'N', path: normalized, version: '1', bytes: docBytes, media: null });

  const legacyRow = {
    sequence: legacySeq,
    parentDigest: legacyParentDigest,
    root: 'N',
    path: normalized,
    operation: 'replace',
    operationId: `seed-op-N-${normalized}`,
    beforeVersion: '0',
    afterVersion: '1',
    category: 'continuity',
    payloads,
    continuity_encoding: encoding,
    originalPubDigest: sha256Hex(`seed:N:${normalized}`)
  };
  const { digest: _, ...body } = legacyRow;
  legacyRow.digest = sha256Hex(canonicalJson(body));
  return { legacyRow, payloadBuffers };
}

function convertObsSeed(seedFile, normalized, key, bytes, fileState, legacySeq, legacyParentDigest, category) {
  let completeBytes;
  let eofBytes;
  let completedLfOffset;
  let eofHash;
  let totalSize;

  if (category === 'care') {
    // Care is raw byte identity. Every explicit offset/range/raw-size/EOF-hash
    // declaration is validated against the actual raw buffer and completed-LF
    // split before any payload or fileState effect; the shared observation seed
    // path below is left unchanged.
    ({ completeBytes, eofBytes, completedLfOffset, eofHash, totalSize } = resolveCareSeed(seedFile, bytes));
  } else if (seedFile.projection) {
    const proj = seedFile.projection;
    completeBytes = Buffer.isBuffer(proj.completeBytes)
      ? proj.completeBytes
      : (typeof proj.completeBytes === 'string' ? Buffer.from(proj.completeBytes, 'base64') : Buffer.alloc(0));
    eofBytes = Buffer.isBuffer(proj.eofBytes)
      ? proj.eofBytes
      : (typeof proj.eofBytes === 'string' ? Buffer.from(proj.eofBytes, 'base64') : Buffer.alloc(0));
    completedLfOffset = Number(proj.completedLfOffset ?? completeBytes.length);
    eofHash = proj.eofHash || (eofBytes.length > 0 ? sha256Hex(eofBytes) : null);
    totalSize = String(proj.to ?? (completeBytes.length + eofBytes.length));
  } else {
    completedLfOffset = Number(seedFile.completedLfOffset ?? bytes.length);
    if (seedFile.completedLfOffset === undefined && bytes.lastIndexOf(0x0a) >= 0 && bytes.lastIndexOf(0x0a) < bytes.length - 1) {
      completedLfOffset = bytes.lastIndexOf(0x0a) + 1;
    }
    completeBytes = seedFile.completeBuffer || (seedFile.eofBytes ? bytes : bytes.subarray(0, completedLfOffset));
    eofBytes = seedFile.eofBuffer || seedFile.eofBytes || (completedLfOffset < bytes.length ? bytes.subarray(completedLfOffset) : Buffer.alloc(0));
    eofHash = eofBytes.length > 0 ? sha256Hex(eofBytes) : null;
    totalSize = String(seedFile.rawSize || (completeBytes.length + eofBytes.length));
  }

  const compRel = `file-payloads/seed/${seedFile.root}-${normalized.replace(/[/.]/g, '_')}-complete.bin`;
  const payloads = [{
    path: compRel,
    size: completeBytes.length,
    sha256: sha256Hex(completeBytes),
    role: 'complete'
  }];
  const payloadBuffers = [{ path: compRel, bytes: completeBytes, root: seedFile.root }];

  if (eofBytes.length > 0) {
    const eofRel = `file-payloads/seed/${seedFile.root}-${normalized.replace(/[/.]/g, '_')}-eof.bin`;
    payloads.push({ path: eofRel, size: eofBytes.length, sha256: eofHash, role: 'eof' });
    payloadBuffers.push({ path: eofRel, bytes: eofBytes, root: seedFile.root });
  }

  fileState.set(key, {
    root: seedFile.root,
    path: normalized,
    version: '1',
    completeBytes,
    eofHash,
    rawSize: totalSize,
    bytes: Buffer.concat([completeBytes, eofBytes]),
    media: null
  });

  const legacyRow = {
    sequence: legacySeq,
    parentDigest: legacyParentDigest,
    root: seedFile.root,
    path: normalized,
    operation: 'append',
    operationId: `seed-op-${seedFile.root}-${normalized}`,
    beforeVersion: '0',
    afterVersion: '1',
    category,
    payloads,
    range: {
      from: '0',
      to: totalSize,
      completedLfOffset: String(completedLfOffset),
      supersedesEof: null
    },
    seed: true,
    originalPubDigest: sha256Hex(`seed:${seedFile.root}:${normalized}`)
  };
  const { digest: _, ...body } = legacyRow;
  legacyRow.digest = sha256Hex(canonicalJson(body));
  return { legacyRow, payloadBuffers };
}

function convertStaticSeed(seedFile, normalized, key, bytes, fileState, legacySeq, legacyParentDigest, media, category) {
  const postRel = `file-payloads/seed/${seedFile.root}-${normalized.replace(/[/.]/g, '_')}-postimage.bin`;
  const payloads = [{
    path: postRel,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    role: 'postimage'
  }];
  const payloadBuffers = [{ path: postRel, bytes, root: seedFile.root }];
  fileState.set(key, {
    root: seedFile.root,
    path: normalized,
    version: '1',
    bytes,
    media
  });

  const legacyRow = {
    sequence: legacySeq,
    parentDigest: legacyParentDigest,
    root: seedFile.root,
    path: normalized,
    operation: 'replace',
    operationId: `seed-op-${seedFile.root}-${normalized}`,
    beforeVersion: '0',
    afterVersion: '1',
    category,
    payloads,
    originalPubDigest: sha256Hex(`seed:${seedFile.root}:${normalized}`)
  };
  if (media) legacyRow.media = media;
  const { digest: _, ...body } = legacyRow;
  legacyRow.digest = sha256Hex(canonicalJson(body));
  return { legacyRow, payloadBuffers };
}

function buildPreferenceSeedPostimage(seedFile, normalized, key, bytes, fileState, legacySeq,
  legacyParentDigest, category) {
  const postRel = `file-payloads/seed/${seedFile.root}-${normalized.replace(/[/.]/g, '_')}-postimage.bin`;
  const payloads = [{ path: postRel, size: bytes.length, sha256: sha256Hex(bytes), role: 'postimage' }];
  const payloadBuffers = [{ path: postRel, bytes: Buffer.from(bytes), root: seedFile.root }];
  fileState.set(key, { root: 'N', path: normalized, version: '1', preferenceVersion: '1',
    rawSize: String(bytes.length), bytes: Buffer.from(bytes), media: null });
  const legacyRow = {
    sequence: legacySeq, parentDigest: legacyParentDigest, root: 'N', path: normalized,
    operation: 'replace', operationId: `seed-op-${seedFile.root}-${normalized}`,
    beforeVersion: '0', afterVersion: '1', category, seed: true, payloads,
    originalPubDigest: sha256Hex(`seed:${seedFile.root}:${normalized}`)
  };
  const { digest: _, ...body } = legacyRow;
  legacyRow.digest = sha256Hex(canonicalJson(body));
  return { legacyRow, payloadBuffers };
}

function convertSeedFileToLegacy(seedFile, sealSha256, legacySeq, legacyParentDigest, fileState, { weightPreferenceEnabled = false } = {}) {
  const normalized = normalizeAndAssertPath(seedFile.path);
  const key = `${seedFile.root}:${normalized}`;
  let bytes;
  if (Buffer.isBuffer(seedFile.bytes)) {
    bytes = seedFile.bytes;
  } else if (typeof seedFile.bytes === 'string') {
    if (seedFile.sha256 && sha256Hex(Buffer.from(seedFile.bytes, 'base64')) === seedFile.sha256) {
      bytes = Buffer.from(seedFile.bytes, 'base64');
    } else {
      bytes = Buffer.from(seedFile.bytes, 'utf8');
    }
  } else {
    bytes = Buffer.alloc(0);
  }
  const category = seedFile.category || (normalized.endsWith('.jsonl') ? 'obs' : 'baseline');
  const media = seedFile.root === 'T' ? (seedFile.media || {
    mtimeMs: seedFile.mtimeMs ?? 0,
    ownerTerrarium: seedFile.ownerTerrarium || 'terra'
  }) : null;

  if (category === 'continuity' || normalized === 'keeper-continuity/events.json') {
    return convertContinuitySeed(seedFile, normalized, key, bytes, fileState, legacySeq, legacyParentDigest);
  }
  if (category === 'care_preference') {
    if (seedFile.root !== 'N' || !require('./pilot-length-preference-policy').isLengthPreferencePath(normalized)) {
      throw new IntegrationContractError('INVALID_LENGTH_PREFERENCE_SEED', 'Preference seed has an invalid scope');
    }
    try { require('./pilot-length-preference-policy').assertNativePreferenceBytes(bytes); }
    catch (error) { throw new IntegrationContractError('INVALID_LENGTH_PREFERENCE_SEED', error.message); }
    return buildPreferenceSeedPostimage(seedFile, normalized, key, bytes, fileState, legacySeq,
      legacyParentDigest, 'care_preference');
  }
  if (category === 'care_weight_unit_preference') {
    if (!weightPreferenceEnabled || seedFile.root !== 'N' ||
        !require('./pilot-weight-preference-policy').isWeightPreferencePath(normalized)) {
      throw new IntegrationContractError('INVALID_WEIGHT_PREFERENCE_SEED', 'Weight preference seed requires the explicit v11 decoder and exact scope');
    }
    try { require('./pilot-weight-preference-policy').assertNativeWeightPreferenceBytes(bytes); }
    catch (error) { throw new IntegrationContractError('INVALID_WEIGHT_PREFERENCE_SEED', error.message); }
    return buildPreferenceSeedPostimage(seedFile, normalized, key, bytes, fileState, legacySeq,
      legacyParentDigest, 'care_weight_unit_preference');
  }
  if (['obs', 'observations', 'care'].includes(category)) {
    return convertObsSeed(seedFile, normalized, key, bytes, fileState, legacySeq, legacyParentDigest, category);
  }
  return convertStaticSeed(seedFile, normalized, key, bytes, fileState, legacySeq, legacyParentDigest, media, category);
}

module.exports = {
  HISTORICAL_TABLES,
  validateSeedTableObjects,
  validateDbTxWire,
  validateNativeFilePub,
  convertNativeFilePubToLegacy,
  convertSeedFileToLegacy
};
