'use strict';

// Private authority-owned resolver for one enrolled preference chain. It consumes only
// authenticated genesis/catalogue inputs and never treats a matching filename/hash as authority.

const nodeFs = require('fs');
const nodePath = require('path');
const records = require('./pilot-care-preference-records');
const policy = require('./pilot-length-preference-policy');
const { canonicalJson } = require('./db-projection');
const { parsePilotPublicationsLogStrict } = require('./pilot-file-journal');
const { validateHistoryCheckpoint } = require('./pilot-file-checkpoints');
const { parseStrict } = require('./core-artifacts');
const { sha256Hex } = require('./pilot-component-cut');

const fileMode = 0o600n;
const prefRelative = tid => `${tid}/care/resident-length-preferences.json`;

function fail(reason, detail) { throw records.mismatch(reason, detail); }

function freezeSnapshot(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (Array.isArray(value)) return Object.freeze(value.map(freezeSnapshot));
  if (value && typeof value === 'object') {
    const copy = Object.create(null);
    for (const [key, child] of Object.entries(value)) copy[key] = freezeSnapshot(child);
    return Object.freeze(copy);
  }
  return value;
}

function authenticatedPreferenceFileResult(resolved, filePath) {
  const target = nodePath.resolve(filePath);
  const latest = resolved.versionRecord.allocation;
  if (target === latest.sourcePath || target === latest.retainedPath) return Object.freeze({
    authenticated: true, role: 'care_preference_current', filePath: target,
    linkPath: latest.retainedPath, version: resolved.current.preferenceVersion
  });
  for (const item of resolved.cataloguePayloads) {
    if (target === item.allocation.retainedPath) return Object.freeze({
      authenticated: true,
      role: item.preferenceVersion === resolved.current.preferenceVersion ? 'care_preference_current' : 'care_preference_history',
      filePath: target, linkPath: target, version: item.preferenceVersion
    });
  }
  return null;
}

function createCarePreferenceResolver({ fsImpl = nodeFs, pathImpl = nodePath, custody,
  validateOrdinaryAllocation, verifyCatalogueEnvelope,
  computeRecordDigest } = {}) {
  for (const [name, fn] of Object.entries({
    validateOrdinaryAllocation, verifyCatalogueEnvelope
  })) if (typeof fn !== 'function') throw new TypeError(`Preference resolver requires ${name}`);
  if (typeof computeRecordDigest !== 'function') throw new TypeError('Preference resolver requires the pinned catalogue digest');
  if (!custody || typeof custody.verifyHistory !== 'function') {
    throw new TypeError('Preference resolver requires the concrete preference custody store');
  }

  function metadata(inst, key) {
    const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
    if (!row) fail('METADATA_MISSING', key);
    let value;
    try { value = parseStrict(Buffer.from(row.value, 'utf8')); } catch (_) { fail('METADATA_CORRUPT', key); }
    if (canonicalJson(value) !== row.value) fail('METADATA_NOT_CANONICAL', key);
    return value;
  }

  function catalogueRows(inst, scope) {
    const prefix = `care-preference-version-v1:${scope}:`;
    const rows = inst.db.prepare('SELECT key,value FROM authority_meta').all().filter(row => row.key.startsWith(prefix));
    const byOrdinal = new Map();
    for (const row of rows) {
      const ordinal = row.key.slice(prefix.length);
      if (!records.isOrdinal(ordinal) || byOrdinal.has(ordinal)) fail('CATALOGUE_KEY_INVALID', row.key);
      let envelope;
      try { envelope = parseStrict(Buffer.from(row.value, 'utf8')); } catch (_) { fail('CATALOGUE_CORRUPT', row.key); }
      if (canonicalJson(envelope) !== row.value) fail('CATALOGUE_NOT_CANONICAL', row.key);
      byOrdinal.set(ordinal, envelope);
    }
    return byOrdinal;
  }

  function validateEnvelope(envelope, auth) {
    const checked = records.validateEnvelope(envelope,
      (payload, signature) => verifyCatalogueEnvelope(auth.inst, payload, signature));
    const payload = checked.payload;
    if (payload.authorityId !== auth.inst.authorityId || payload.keyId !== auth.inst.keyId ||
        payload.terrariumId !== auth.enrollment.terrariumId || payload.epoch !== auth.enrollment.epoch ||
        payload.enrollmentSha256 !== auth.enrollmentSha256 ||
        payload.allocationCommitmentSha256 !== auth.enrollment.allocationCommitmentSha256) {
      fail('CATALOGUE_ENROLLMENT_BINDING');
    }
    return { payload, recordDigest: computeRecordDigest(auth.inst, payload) };
  }

  function verifyPhysicalAnchor(payload, current) {
    const pair = payload.allocation;
    const sourceParent = custody.parentAllocation(pathImpl.dirname(pair.sourcePath));
    const retainedParent = custody.parentAllocation(pathImpl.dirname(pair.retainedPath));
    if (canonicalJson(sourceParent) !== canonicalJson(payload.parentAllocation) ||
        canonicalJson(retainedParent) !== canonicalJson(payload.retainedParentAllocation)) fail('DIRECTORY_ALLOCATION');
    if (current) {
      custody.checkPair({ ...pair, sourceNlink: 2, retainedNlink: 2 });
      return;
    }
    const retained = custody.assertPrivateFile(pair.retainedPath, 1);
    if (String(retained.dev) !== pair.dev || String(retained.ino) !== pair.ino) fail('HISTORICAL_ANCHOR_IDENTITY', pair.retainedPath);
  }

  function stableReadCurrent(pair, bytesLength) {
    const before = fsImpl.lstatSync(pair.sourcePath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== BigInt(process.getuid()) ||
        (before.mode & 0o777n) !== fileMode || before.nlink !== 2n ||
        String(before.dev) !== pair.dev || String(before.ino) !== pair.ino || Number(before.size) !== bytesLength) {
      fail('CURRENT_SOURCE_IDENTITY', pair.sourcePath);
    }
    const fd = fsImpl.openSync(pair.sourcePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    let primary = null;
    try {
      const pinned = fsImpl.fstatSync(fd, { bigint: true });
      if (pinned.dev !== before.dev || pinned.ino !== before.ino || pinned.nlink !== 2n ||
          pinned.mode !== before.mode || pinned.uid !== before.uid || pinned.size !== before.size) fail('CURRENT_SOURCE_FD');
      const bytes = Buffer.from(fsImpl.readFileSync(fd));
      const after = fsImpl.fstatSync(fd, { bigint: true });
      if (bytes.length !== bytesLength || after.dev !== before.dev || after.ino !== before.ino ||
          after.nlink !== before.nlink || after.size !== before.size || after.ctimeNs !== before.ctimeNs ||
          after.mtimeNs !== before.mtimeNs) fail('CURRENT_SOURCE_CHANGED');
      const named = fsImpl.lstatSync(pair.sourcePath, { bigint: true });
      if (named.dev !== before.dev || named.ino !== before.ino || named.nlink !== before.nlink) fail('CURRENT_SOURCE_NAME_CHANGED');
      return bytes;
    } catch (error) { primary = error; throw error; }
    finally {
      try { fsImpl.closeSync(fd); } catch (error) { if (!primary) throw error; }
    }
  }

  function publicationIndex(auth, payloads) {
    const pubLog = pathImpl.join(auth.enrollment.journalRoot, 'publications', 'publications.jsonl');
    const parsed = parsePilotPublicationsLogStrict(pubLog);
    validateHistoryCheckpoint(pathImpl.join(auth.enrollment.journalRoot, 'publications'),
      pathImpl.join(auth.enrollment.journalRoot, 'state'), parsed);
    const prefPubs = [...parsed.publicationsMap.values()].filter(pub => pub.kind === 'care_preference_replace');
    if (prefPubs.some(pub => pub.root !== 'N' || pub.path !== prefRelative(auth.enrollment.terrariumId))) {
      fail('PREFERENCE_PUBLICATION_SCOPE');
    }
    const byTransaction = new Map();
    for (const pub of prefPubs) {
      if (byTransaction.has(pub.transactionId)) fail('PREFERENCE_PUBLICATION_ID_DUPLICATE', pub.transactionId);
      byTransaction.set(pub.transactionId, pub);
    }
    const publicationMap = new Map(prefPubs.map(pub => [pub.transactionId, pub]));
    for (let index = 1; index < payloads.length; index += 1) {
      const payload = payloads[index];
      const prior = payloads[index - 1];
      const request = payload.request;
      const pub = publicationMap.get(request.operationId);
      if (!pub) fail('PREFERENCE_PUBLICATION_MISSING', request.operationId);
      const verified = policy.validateLengthPreferencePublication(pub);
      if (pub.requestDigest !== payload.requestDigest || pub.transactionId !== request.operationId ||
          pub.sourceIncarnation !== auth.enrollment.rootIncarnations?.N ||
          verified.operation.fromVersion !== prior.preferenceVersion ||
          verified.operation.toVersion !== payload.preferenceVersion ||
          verified.operation.preimageSize !== String(prior.bytes.length) ||
           verified.operation.preimageHash !== sha256Hex(prior.bytes) ||
           verified.operation.postimageHash !== payload.history.manifest.objectHash ||
           verified.postimageBytes.length !== payload.history.manifest.byteLength ||
           !verified.postimageBytes.equals(payload.bytes)) fail('PREFERENCE_PUBLICATION_POSTIMAGE', request.operationId);
      const doc = JSON.parse(verified.postimageBytes.toString('utf8'));
      if (doc.residents?.[request.residentId]?.unit !== request.body.unit) fail('PREFERENCE_REQUEST_POSTIMAGE', request.operationId);
      const checkpointBytes = custody.readCheckpoint({ scopeKey: payload.scopeKey, version: payload.preferenceVersion });
      const checkpoint = parseStrict(checkpointBytes);
       if (!checkpoint || checkpoint.format !== 'bw-c20-pilot-preference-checkpoint' || checkpoint.version !== 1 ||
          checkpoint.root !== 'N' || checkpoint.path !== payload.path || checkpoint.category !== 'care_preference' ||
          checkpoint.preferenceVersion !== payload.preferenceVersion || checkpoint.publicationSequence !== pub.sequence ||
          checkpoint.publicationDigest !== pub.digest || checkpoint.rawSize !== String(verified.postimageBytes.length) ||
          checkpoint.rawSha256 !== verified.operation.postimageHash) fail('PREFERENCE_HISTORICAL_CHECKPOINT', payload.preferenceVersion);
      payload.checkpointSha256 = sha256Hex(checkpointBytes);
      payload.publication = Object.freeze({
        sequence: pub.sequence, digest: pub.digest, checkpointSha256: payload.checkpointSha256
      });
    }
    if (prefPubs.length !== payloads.length - 1) fail('PREFERENCE_PUBLICATION_CATALOGUE_CARDINALITY');
    return { parsed, publicationMap };
  }

  function resolve({ inst, enrollment, enrollmentSha256, enrollmentSignature, allocationRecord,
    mode = 'live', headPayload = null } = {}) {
    if (!['live', 'sealed'].includes(mode)) throw new TypeError('Preference resolution mode is invalid');
    const crypto = require('./pilot-component-authority-crypto');
    if (!enrollment || enrollment.authorityId !== inst.authorityId || !records.isSha(enrollmentSha256) ||
        !crypto.verifyFramedAttestation({ publicKey: inst.publicKey, domain: crypto.DOMAIN_ENROLLMENT,
          payload: enrollment, signatureHex: enrollmentSignature }) ||
        crypto.computeAttestationSha256(crypto.DOMAIN_ENROLLMENT, enrollment) !== enrollmentSha256 ||
        crypto.computeAttestationSha256(crypto.DOMAIN_ENROLLMENT, allocationRecord) !== enrollment.allocationCommitmentSha256) {
      fail('ENROLLMENT_BINDING');
    }
    const auth = { inst, enrollment, enrollmentSha256, allocationRecord };
    if ((auth.enrollment.contractVersion !== 9 && !(auth.enrollment.contractVersion === 10 &&
      require('./pilot-care-continuity-contract').isCareContinuityEnrollment(auth.enrollment))) ||
        !auth.enrollment.enabledCohorts?.includes('care_preference_replace') ||
        !auth.enrollment.enabledCohorts.includes('care_length_append')) fail('SIGNED_PREFERENCE_V9_REQUIRED');
    const record = records.validateAllocationV2(auth.allocationRecord, {
      authorityId: inst.authorityId, terrariumId: auth.enrollment.terrariumId,
      epoch: auth.enrollment.epoch, seedSha256: auth.enrollment.seed.sha256
    });
    const genesis = record.preferenceGenesis;
    const scope = genesis.scopeKey;
    const current = records.validateCurrent(metadata(inst, `care-preference-current-v1:${scope}`), scope);
    const catalogue = catalogueRows(inst, scope);
    const count = Number(BigInt(current.preferenceVersion));
    if (!Number.isSafeInteger(count) || count < 1 || catalogue.size !== count) fail('CATALOGUE_ORDINAL_SET');
    const verifiedHistory = custody.verifyHistory({ scopeKey: scope,
      expectedTipVersion: current.preferenceVersion, expectedTipDigest: current.manifestDigest });
    if (verifiedHistory.versions.length !== count) fail('HISTORY_TIP');
    const payloads = [];
    let predecessorDigest = null;
    let predecessorHistory = null;
    for (let n = 1; n <= count; n += 1) {
      const ordinal = String(n);
      const envelope = catalogue.get(ordinal);
      if (!envelope) fail('CATALOGUE_GAP', ordinal);
      const checked = validateEnvelope(envelope, auth);
      const payload = records.validateCataloguePayload(checked.payload);
      if (payload.preferenceVersion !== ordinal || payload.predecessorRecordDigest !== predecessorDigest ||
          payload.path !== genesis.path || payload.scopeKey !== scope || payload.root !== 'N' ||
          payload.nativeContextEpoch !== genesis.nativeContextEpoch ||
          (n === 1 && canonicalJson({
            scopeKey: payload.scopeKey, root: payload.root, path: payload.path,
            preferenceVersion: payload.preferenceVersion, nativeDocumentVersion: payload.nativeDocumentVersion,
            nativeContextEpoch: payload.nativeContextEpoch, allocation: payload.allocation,
            parentAllocation: payload.parentAllocation, retainedParentAllocation: payload.retainedParentAllocation,
            history: payload.history
          }) !== canonicalJson({
            scopeKey: genesis.scopeKey, root: genesis.root, path: genesis.path,
            preferenceVersion: genesis.preferenceVersion, nativeDocumentVersion: genesis.nativeDocumentVersion,
            nativeContextEpoch: genesis.nativeContextEpoch, allocation: genesis.allocation,
            parentAllocation: genesis.parentAllocation, retainedParentAllocation: genesis.retainedParentAllocation,
            history: genesis.history
          }))) fail('CATALOGUE_GENESIS_OR_LINEAGE', ordinal);
      if (n > 1 && payload.history.manifest.predecessorDigest !== predecessorHistory) fail('HISTORY_LINEAGE', ordinal);
      const version = verifiedHistory.versions[n - 1];
      if (version.version !== ordinal) fail('HISTORY_ORDINAL', ordinal);
      if (version.manifestDigest !== payload.history.manifestDigest ||
          canonicalJson(version.manifest) !== canonicalJson(payload.history.manifest)) fail('CATALOGUE_HISTORY_MISMATCH', ordinal);
       policy.assertNativePreferenceBytes(version.bytes);
       const digest = computeRecordDigest(inst, payload);
      payloads.push({ ...payload, recordDigest: digest, bytes: version.bytes, manifestDigest: version.manifestDigest });
      predecessorDigest = digest;
      predecessorHistory = version.manifestDigest;
    }
    const tip = payloads[payloads.length - 1];
    if (!tip || tip.recordDigest !== current.recordDigest || tip.manifestDigest !== current.manifestDigest ||
        tip.preferenceVersion !== current.preferenceVersion || tip.allocation.sourcePath !== genesis.allocation.sourcePath) fail('CURRENT_CATALOGUE_TIP');
    if (!verifiedHistory.versions[count - 1].bytes.equals(tip.bytes)) fail('HISTORY_TIP');
    const publicationEvidence = publicationIndex(auth, payloads);
    const { parsed } = publicationEvidence;
    if (current.publication === null) {
      if (current.preferenceVersion !== '1' ||
          [...parsed.publicationsMap.values()].some(pub => pub.kind === 'care_preference_replace')) fail('GENESIS_PUBLICATION');
    } else {
      const last = payloads[payloads.length - 1];
      if (current.publication.sequence !== last.publication.sequence || current.publication.digest !== last.publication.digest ||
          current.publication.checkpointSha256 !== last.checkpointSha256) fail('CURRENT_PUBLICATION_TIP');
    }
    if (mode === 'sealed') {
      if (!headPayload || canonicalJson(headPayload.lengthPreferenceTip) !== canonicalJson(current)) fail('PUBLICATION_TIP_AHEAD_OF_SEALED_CUT');
    }
    for (const payload of payloads) {
      const currentVersion = payload.preferenceVersion === current.preferenceVersion;
      const anchorBytes = custody.readAnchorBytes(payload.allocation, currentVersion ? 2 : 1);
      if (!anchorBytes.equals(payload.bytes)) fail('PREFERENCE_ANCHOR_HISTORY_BYTES', payload.preferenceVersion);
      verifyPhysicalAnchor(payload, currentVersion);
    }
    const bytes = stableReadCurrent(tip.allocation, tip.bytes.length);
    if (!bytes.equals(tip.bytes)) fail('CURRENT_BYTES');
    const nativeDoc = JSON.parse(bytes.toString('utf8'));
    if (nativeDoc.version !== 1 || !nativeDoc.residents || typeof nativeDoc.residents !== 'object') fail('NATIVE_DOCUMENT');
    validateOrdinaryAllocation(inst, record);
    return Object.freeze({
      scopeKey: scope, current: freezeSnapshot(current), allocationRecord: freezeSnapshot(record),
      preferenceGenesis: freezeSnapshot(genesis), versionRecord: freezeSnapshot(tip),
      bytes: Buffer.from(bytes), cataloguePayloads: Object.freeze(payloads.map(freezeSnapshot))
    });
  }

  return Object.freeze({ resolve });
}

module.exports = { createCarePreferenceResolver, authenticatedPreferenceFileResult };
