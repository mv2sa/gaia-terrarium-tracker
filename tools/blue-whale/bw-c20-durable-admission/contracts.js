'use strict';

const crypto = require('crypto');

const FORMAT_SEAL = 'bw-c20-generated-seal';
const FORMAT_PUBLICATION = 'bw-c20-generated-publication';
const FORMAT_POINTER = 'bw-c20-publication-pointer';
const FORMAT_MANIFEST = 'bw-c20-capture-manifest';
const ZERO_DIGEST = '0'.repeat(64);

class IntegrationContractError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
  }
}

class BarrierTimeoutError extends IntegrationContractError {
  constructor(message, details) {
    super('BARRIER_TIMEOUT', message, details);
  }
}

class SealValidationError extends IntegrationContractError {
  constructor(message, details) {
    super('SEAL_VALIDATION_FAILED', message, details);
  }
}

class PublicationIntegrityError extends IntegrationContractError {
  constructor(message, details) {
    super('PUBLICATION_INTEGRITY_FAILED', message, details);
  }
}

class ReconstructionError extends IntegrationContractError {
  constructor(message, details) {
    super('RECONSTRUCTION_FAILED', message, details);
  }
}

class DependencyClosureError extends IntegrationContractError {
  constructor(message, details) {
    super('DEPENDENCY_CLOSURE_FAILED', message, details);
  }
}

class OracleVerificationError extends IntegrationContractError {
  constructor(message, details) {
    super('ORACLE_VERIFICATION_FAILED', message, details);
  }
}

class ArtifactValidationError extends IntegrationContractError {
  constructor(message, details) {
    super('ARTIFACT_VALIDATION_FAILED', message, details);
  }
}

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'bigint') {
      return JSON.stringify(obj.toString(10));
    }
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(item => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  const pairs = keys.map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k]));
  return '{' + pairs.join(',') + '}';
}

function sha256Hex(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function validateDbCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') {
    throw new SealValidationError('Database cursor missing or invalid', { cursor });
  }
  const { sequence, digest, incarnation, schemaDigest, specDigest } = cursor;
  if (typeof sequence !== 'string' || !/^(0|[1-9]\d*)$/.test(sequence)) {
    throw new SealValidationError('Database cursor sequence must be a decimal string', { sequence });
  }
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new SealValidationError('Database cursor digest must be a 64-char lowercase hex string', { digest });
  }
  if (!incarnation || typeof incarnation !== 'string') {
    throw new SealValidationError('Database cursor incarnation required', { incarnation });
  }
  if (!schemaDigest || typeof schemaDigest !== 'string') {
    throw new SealValidationError('Database cursor schemaDigest required', { schemaDigest });
  }
  if (!specDigest || typeof specDigest !== 'string') {
    throw new SealValidationError('Database cursor specDigest required', { specDigest });
  }
  return true;
}

function validateFileCursor(cursor) {
  if (!cursor || typeof cursor !== 'object') {
    throw new SealValidationError('File cursor missing or invalid', { cursor });
  }
  const { sequence, digest, rootIncarnations } = cursor;
  if (typeof sequence !== 'string' || !/^(0|[1-9]\d*)$/.test(sequence)) {
    throw new SealValidationError('File cursor sequence must be a decimal string', { sequence });
  }
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new SealValidationError('File cursor digest must be a 64-char lowercase hex string', { digest });
  }
  if (!rootIncarnations || typeof rootIncarnations !== 'object') {
    throw new SealValidationError('File cursor rootIncarnations required', { rootIncarnations });
  }
  for (const r of ['N', 'T', 'R']) {
    if (!rootIncarnations[r] || typeof rootIncarnations[r] !== 'string') {
      throw new SealValidationError(`File cursor missing required root incarnation for ${r}`, { root: r });
    }
  }
  return true;
}

function validateSealWire(seal) {
  if (!seal || typeof seal !== 'object') {
    throw new SealValidationError('Seal wire must be an object', { seal });
  }
  if (seal.format !== FORMAT_SEAL || seal.version !== 1) {
    throw new SealValidationError(`Invalid seal format or version: ${seal.format} v${seal.version}`, { seal });
  }
  if (!seal.seal_id || typeof seal.seal_id !== 'string') {
    throw new SealValidationError('seal_id is required', { seal });
  }
  if (!seal.parent_publication_sha256 || !/^[0-9a-f]{64}$/.test(seal.parent_publication_sha256)) {
    throw new SealValidationError('parent_publication_sha256 must be a 64-char hex string', { seal });
  }
  if (!seal.cutoff_utc || typeof seal.cutoff_utc !== 'string') {
    throw new SealValidationError('cutoff_utc is required', { seal });
  }
  if (!seal.fixture_id || typeof seal.fixture_id !== 'string') {
    throw new SealValidationError('fixture_id is required', { seal });
  }
  if (!seal.root_incarnations || typeof seal.root_incarnations !== 'object') {
    throw new SealValidationError('root_incarnations object required in seal', { seal });
  }
  for (const r of ['N', 'T', 'R', 'A']) {
    if (!seal.root_incarnations[r] || typeof seal.root_incarnations[r] !== 'string') {
      throw new SealValidationError(`Missing required root incarnation for ${r} in seal`, { seal, root: r });
    }
  }
  if (!seal.epoch_sha256 || !/^[0-9a-f]{64}$/.test(seal.epoch_sha256)) {
    throw new SealValidationError('epoch_sha256 must be a 64-char hex string', { seal });
  }

  validateDbCursor(seal.authority);
  validateFileCursor(seal.files);

  if (seal.registry_version === undefined || seal.registry_version === null) {
    throw new SealValidationError('registry_version required in seal', { seal });
  }
  if (!seal.dependency_index_sha256 || !/^[0-9a-f]{64}$/.test(seal.dependency_index_sha256)) {
    throw new SealValidationError('dependency_index_sha256 must be a 64-char hex string', { seal });
  }
  if (!Array.isArray(seal.missing_evidence)) {
    throw new SealValidationError('missing_evidence must be an array in seal', { seal });
  }
  if (!Array.isArray(seal.resolved_inventory) || !seal.resolved_inventory.length || !Array.isArray(seal.dependency_index)) {
    throw new SealValidationError('Complete resolved source inventory and dependency index are required');
  }

  const sealWithoutHash = { ...seal };
  delete sealWithoutHash.sha256;
  const expectedHash = sha256Hex(canonicalJson(sealWithoutHash));
  if (seal.sha256 !== expectedHash) {
    throw new SealValidationError(
      `Seal sha256 mismatch: expected ${expectedHash}, got ${seal.sha256}`,
      { expectedHash, actualHash: seal.sha256 }
    );
  }

  return true;
}

function validatePublicationWire(pub) {
  if (!pub || typeof pub !== 'object') {
    throw new PublicationIntegrityError('Publication wire must be an object', { pub });
  }
  if (pub.format !== FORMAT_PUBLICATION || pub.version !== 1) {
    throw new PublicationIntegrityError(`Invalid publication format or version: ${pub.format} v${pub.version}`, { pub });
  }
  if (!pub.ordinal || typeof pub.ordinal !== 'string' || !/^\d+$/.test(pub.ordinal)) {
    throw new PublicationIntegrityError('Publication ordinal must be a decimal string', { pub });
  }
  if (!pub.publication_id || typeof pub.publication_id !== 'string') {
    throw new PublicationIntegrityError('publication_id is required', { pub });
  }
  if (pub.parent !== null) {
    if (!pub.parent.publication_id || !pub.parent.sha256 || !/^[0-9a-f]{64}$/.test(pub.parent.sha256)) {
      throw new PublicationIntegrityError('Invalid publication parent reference', { parent: pub.parent });
    }
  }
  if (!pub.seal_sha256 || !/^[0-9a-f]{64}$/.test(pub.seal_sha256)) {
    throw new PublicationIntegrityError('seal_sha256 must be a 64-char hex string', { pub });
  }

  validateDbCursor(pub.authority);
  validateFileCursor(pub.files);

  if (!pub.descriptor_sha256 || !/^[0-9a-f]{64}$/.test(pub.descriptor_sha256)) {
    throw new PublicationIntegrityError('descriptor_sha256 must be a 64-char hex string', { pub });
  }
  if (!pub.closure_sha256 || !/^[0-9a-f]{64}$/.test(pub.closure_sha256)) {
    throw new PublicationIntegrityError('closure_sha256 must be a 64-char hex string', { pub });
  }
  if (!pub.coverage_sha256 || !/^[0-9a-f]{64}$/.test(pub.coverage_sha256)) {
    throw new PublicationIntegrityError('coverage_sha256 must be a 64-char hex string', { pub });
  }
  if (!Array.isArray(pub.engine_receipts)) {
    throw new PublicationIntegrityError('engine_receipts must be an array', { pub });
  }

  // Strict check: if verification_scope claims complete, receipts cannot be empty!
  if (pub.verification_scope?.new_payload_readback === 'complete') {
    if (pub.engine_receipts.length === 0) {
      throw new PublicationIntegrityError(
        'EMPTY_RECEIPTS_REJECTED',
        'Cannot publish with verification_scope.new_payload_readback="complete" while engine_receipts is empty'
      );
    }
  }

  for (const r of pub.engine_receipts) {
    if (!r.engine || (!['restic', 'borg'].includes(r.engine) && !['simulated-restic', 'simulated-borg'].includes(r.engine))) {
      throw new PublicationIntegrityError(`Invalid engine receipt engine name: ${r.engine}`, { receipt: r });
    }
    if (pub.verification_scope?.new_payload_readback === 'complete' && !['restic', 'borg'].includes(r.engine)) throw new PublicationIntegrityError('Simulation cannot issue a qualifying receipt');
    const cleanAppId = r.app?.native_id || '';
    if (!cleanAppId || !/^[0-9a-f]{64}$/.test(cleanAppId)) {
      throw new PublicationIntegrityError('Receipt app native_id must be 64-char hex string', { receipt: r });
    }
    const cleanMediaId = r.media?.native_id || '';
    if (!cleanMediaId || !/^[0-9a-f]{64}$/.test(cleanMediaId)) {
      throw new PublicationIntegrityError('Receipt media native_id must be 64-char hex string', { receipt: r });
    }
    if (!r.readback_sha256 || !/^[0-9a-f]{64}$/.test(r.readback_sha256)) {
      throw new PublicationIntegrityError('Receipt readback_sha256 must be 64-char hex string', { receipt: r });
    }
  }

  const pubWithoutHash = { ...pub };
  delete pubWithoutHash.sha256;
  const expectedHash = sha256Hex(canonicalJson(pubWithoutHash));
  if (pub.sha256 !== expectedHash) {
    throw new PublicationIntegrityError(
      `Publication sha256 mismatch: expected ${expectedHash}, got ${pub.sha256}`,
      { expectedHash, actualHash: pub.sha256 }
    );
  }

  return true;
}

function validateCurrentPointer(pointer) {
  if (!pointer || typeof pointer !== 'object') {
    throw new PublicationIntegrityError('CURRENT pointer must be an object', { pointer });
  }
  if (pointer.version !== 1) {
    throw new PublicationIntegrityError(`Invalid CURRENT pointer version: ${pointer.version}`, { pointer });
  }
  if (!pointer.publication_id || typeof pointer.publication_id !== 'string') {
    throw new PublicationIntegrityError('CURRENT pointer publication_id required', { pointer });
  }
  if (!pointer.publication_sha256 || !/^[0-9a-f]{64}$/.test(pointer.publication_sha256)) {
    throw new PublicationIntegrityError('CURRENT pointer publication_sha256 must be 64-char hex string', { pointer });
  }
  if (!pointer.ordinal || typeof pointer.ordinal !== 'string' || !/^\d+$/.test(pointer.ordinal)) {
    throw new PublicationIntegrityError('CURRENT pointer ordinal must be decimal string', { pointer });
  }
  return true;
}

function validateDependencyIndex(dependencies) {
  if (!Array.isArray(dependencies)) {
    throw new DependencyClosureError('Dependency index must be an array');
  }
  for (const dep of dependencies) {
    if (!dep || typeof dep !== 'object') {
      throw new DependencyClosureError('Dependency entry must be an object', { dep });
    }
    const { root, entity, version, owner_terrarium } = dep;
    if (!root || !['N', 'T', 'R', 'A'].includes(root)) {
      throw new DependencyClosureError(`Invalid dependency root: ${root}`, { dep });
    }
    if (typeof entity !== 'string' || !entity.trim()) {
      throw new DependencyClosureError('Dependency entity string required', { dep });
    }
    if (version === undefined || version === null || typeof version !== 'string') {
      throw new DependencyClosureError('Dependency version string required', { dep });
    }
    if (owner_terrarium !== null && typeof owner_terrarium !== 'string') {
      throw new DependencyClosureError('Dependency owner_terrarium must be string or null', { dep });
    }
  }
  return true;
}

function validateCaptureManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw new ArtifactValidationError('Capture manifest must be an object');
  }
  if (manifest.format !== FORMAT_MANIFEST || manifest.version !== 1) {
    throw new ArtifactValidationError(`Invalid capture manifest format/version: ${manifest.format}`);
  }
  if (!manifest.seal_sha256 || !/^[0-9a-f]{64}$/.test(manifest.seal_sha256)) {
    throw new ArtifactValidationError('Capture manifest seal_sha256 required');
  }
  if (!Array.isArray(manifest.app_payloads) || !Array.isArray(manifest.media_payloads)) {
    throw new ArtifactValidationError('Capture manifest payloads arrays required');
  }
  for (const field of ['seed_tables', 'db_shards', 'file_shards']) if (!Array.isArray(manifest[field]) || !manifest[field].length) throw new ArtifactValidationError(`Missing exact manifest ${field}`);
  validateDbCursor(manifest.authority);
  validateFileCursor(manifest.files);
  const { sha256, ...body } = manifest;
  if (sha256 !== sha256Hex(canonicalJson(body))) throw new ArtifactValidationError('Manifest commitment differs');
  const seen = new Set();
  for (const [root, objects] of [['app', manifest.app_payloads], ['media', manifest.media_payloads]]) {
    for (const object of objects) {
      if (!object || typeof object.path !== 'string' || !Number.isSafeInteger(object.size) || object.size < 0 || object.size > 52428800 || !/^[0-9a-f]{64}$/.test(object.sha256 || '')) throw new ArtifactValidationError('Invalid manifested object');
      const key = `${root}:${object.path}`;
      if (seen.has(key)) throw new ArtifactValidationError('Duplicate manifested object');
      seen.add(key);
    }
  }
  return true;
}

module.exports = {
  FORMAT_SEAL,
  FORMAT_PUBLICATION,
  FORMAT_POINTER,
  FORMAT_MANIFEST,
  ZERO_DIGEST,
  IntegrationContractError,
  BarrierTimeoutError,
  SealValidationError,
  PublicationIntegrityError,
  ReconstructionError,
  DependencyClosureError,
  OracleVerificationError,
  ArtifactValidationError,
  canonicalJson,
  sha256Hex,
  validateDbCursor,
  validateFileCursor,
  validateSealWire,
  validatePublicationWire,
  validateCurrentPointer,
  validateDependencyIndex,
  validateCaptureManifest
};
