'use strict';

const crypto = require('crypto');
const { resolveSensorAuthorityConfig } = require('../sensor-authority-config');
const { openSensorAuthorityRequestV10, openSensorAuthorityStoreReadOnlyV10, initSensorAuthorityStoreV10 } = require('../sensor-authority-store-v10');
const { createSensorLogicalProjectionResolver } = require('../sensor-logical-series-projection');
const { createSensorLogicalPurposeDomain } = require('../sensor-logical-purpose-domain');
const { createSensorLogicalSeriesV2Domain } = require('../sensor-logical-series-v2-domain');
const { OWNER: V10_IMPORT_OWNER } = require('../sensor-logical-series-import-recovery');
const { createSensorLogicalAuthorityExportRecovery } = require('../sensor-logical-authority-export-recovery');
const { createSensorLogicalAuthorityExportMaintenance } = require('../sensor-logical-authority-export-maintenance');
const { canonicalImportRecoveryMetadata } = require('../sensor-logical-series-v2-canonical');
const { createSensorAssignmentDomain } = require('../sensor-assignment-domain');
const { createSensorAssignmentMachine } = require('../services/sensor-assignment-machine');
const { createSensorAuthorityService } = require('../services/sensor-authority');
const { hashSensorPayload } = require('../sensor-authority-canonical');
const { deleteNodeCredentialSecret, readNodeCredentialSecret, writeNodeCredentialSecret } = require('../sensor-authority-credentials');

function createSensorAuthorityGroup({ env = process.env, notesDir, authDir, registryFile, referenceZoneId, loadRegistry, getRegistryTerrariums, fs, Database, now, randomBytes = crypto.randomBytes, runtimeLifecycle, mediaDir }) {
  const config = resolveSensorAuthorityConfig({ env, notesDir, fs });
  const validateTerrarium = id => {
    if (typeof id !== 'string' || !id) return false;
    if (typeof loadRegistry !== 'function' || typeof getRegistryTerrariums !== 'function') throw Object.assign(new Error('Strict registry validation is unavailable.'), { code: 'SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE' });
    const registry = loadRegistry({ strict: true });
    return getRegistryTerrariums(registry).some(item => item.id === id);
  };
  const serviceOptions = openStore => ({
    runtimeLifecycle,
    config,
    openStore,
    hashPayload: hashSensorPayload,
    readCredentialSecret: ({ credentialId }) => readNodeCredentialSecret({ authDir, credentialId, fs }),
    deleteCredentialSecret: ({ credentialId }) => deleteNodeCredentialSecret({ authDir, credentialId, fs }),
    writeCredentialSecret: ({ credentialId, secret }) => writeNodeCredentialSecret({ authDir, credentialId, secret, fs }),
    signActivationAuthorization: ({ nodeId, contractVersion, artifactSha256 }) => {
      const database = service.open();
      const signer = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(nodeId);
      if (!signer) throw Object.assign(new Error('Activation signer unavailable.'), { code: 'SENSOR_ACTIVATION_SIGNER_UNAVAILABLE' });
      const secret = readNodeCredentialSecret({ authDir, credentialId: signer.credential_id, fs });
      const length = value => { const prefix = Buffer.alloc(8); prefix.writeBigUInt64BE(BigInt(value.length)); return Buffer.concat([prefix, value]); };
      const base = Buffer.concat([length(Buffer.from(contractVersion, 'utf8')), length(Buffer.from(artifactSha256, 'ascii'))]);
      return { credentialId: signer.credential_id, signature: crypto.createHmac('sha256', secret).update(base).digest('hex') };
    },
    validateTerrarium,
    referenceZoneId,
    randomBytes,
    now,
    authorizeAssignmentInTransaction: (database, valid) => createSensorAssignmentDomain({ database, now }).authorizeIngestInTransaction(valid)
  });

  const opener = () => openSensorAuthorityRequestV10({ dbPath: config.dbPath, fs, Database });
  const service = createSensorAuthorityService(serviceOptions(opener));
  const logicalProjectionResolver = config.enabled
    ? createSensorLogicalProjectionResolver({ defaultVersion: 2, openDatabase: opener })
    : undefined;
  if (logicalProjectionResolver) service.logicalProjectionResolver = logicalProjectionResolver;

  if (config.enabled) {
    initSensorAuthorityStoreV10({ dbPath: config.dbPath, fs, Database }).close();
    const startup = opener();
    try { createSensorLogicalAuthorityExportRecovery({ database: startup }).recoverStartupCoordinator(); }
    finally { startup.close(); }
  }

  function withAssignmentRequest(fn, { admission = false } = {}) {
    if (!config.enabled) throw Object.assign(new Error('SENSOR_ASSIGNMENT_V8_UNAVAILABLE'), { code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE', status: 503, retryable: true });
    const database = opener();
    try {
      const assignmentDomain = createSensorAssignmentDomain({ database, now });

      const purposeDomain = createSensorLogicalPurposeDomain({ database, now });
      const v2Domain = createSensorLogicalSeriesV2Domain({ database, now });
      const projection = createSensorLogicalProjectionResolver({ database, defaultVersion: 2 });
      const domain = Object.freeze({
        ...assignmentDomain,
        listLogicalSeries: projection.listLogicalSeries,
        updatePurpose: purposeDomain.updatePurpose,
        exportLogicalSeriesMetadataV2: v2Domain.exportLogicalSeriesMetadataV2,
        previewLogicalSeriesMetadataV10: v2Domain.previewLogicalSeriesMetadataV10,
        applyLogicalSeriesMetadataV10: v2Domain.applyLogicalSeriesMetadataV10
      });
      // Keep fleet checks and the nested domain write on one transaction.
      return admission ? database.transaction(() => fn(domain, service)).immediate() : fn(domain, service);
    } finally { database.close(); }
  }

  function withAssignmentReadOnlyRequest(fn) {
    if (!config.enabled) throw Object.assign(new Error('SENSOR_ASSIGNMENT_V8_UNAVAILABLE'), { code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE', status: 503, retryable: true });
    const database = openSensorAuthorityStoreReadOnlyV10({ dbPath: config.dbPath, fs, Database });
    try {
      const domain = createSensorAssignmentDomain({ database, now });
      return fn(domain);
    } finally { database.close(); }
  }

  function withLogicalImportMaintenance({ operationId, documentSha256, archiveVersion }, callback) {
    if (!config.enabled) throw Object.assign(new Error('SENSOR_LOGICAL_SERIES_V10_REQUIRED'), { code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED', status: 409 });
    const metadata = canonicalImportRecoveryMetadata({
      contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
      operation_id: operationId,
      document_sha256: documentSha256,
      archive_version: archiveVersion
    });
    service.beginMaintenance({ operationId, owner: V10_IMPORT_OWNER, type: 'import', scope: 'all' });
    const coordinatorDb = service.open();
    const metadataText = metadata.bytes.toString('utf8');
    let held = false;
    let metadataBound = false;
    try {
      const metadataUpdated = coordinatorDb.prepare("UPDATE sensor_writer_coordinator SET recovery_metadata=? WHERE singleton=1 AND operation_id=? AND owner=? AND type='import' AND scope='all' AND phase='draining'").run(metadataText, operationId, V10_IMPORT_OWNER);
      if (metadataUpdated.changes !== 1) throw Object.assign(new Error('Import coordinator metadata could not be bound.'), { code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 });
      metadataBound = true;
      service.holdMaintenance(operationId);
      held = true;
      return callback();
    } finally {
      const release = coordinatorDb.transaction(() => {
        if (held) {
          return coordinatorDb.prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1 AND operation_id=? AND owner=? AND type='import' AND scope='all' AND phase='held' AND recovery_metadata=?").run(operationId, V10_IMPORT_OWNER, metadataText);
        }
        if (metadataBound) {
          return coordinatorDb.prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1 AND operation_id=? AND owner=? AND type='import' AND scope='all' AND phase='draining' AND recovery_metadata=?").run(operationId, V10_IMPORT_OWNER, metadataText);
        }
        return coordinatorDb.prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1 AND operation_id=? AND owner=? AND type='import' AND scope='all' AND phase='draining' AND recovery_metadata IS NULL").run(operationId, V10_IMPORT_OWNER);
      }).immediate();
      if (release.changes !== 1) throw Object.assign(new Error('Import coordinator changed before release.'), { code: 'SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', status: 503 });
    }
  }

  function snapshotLogicalAuthorityForExport(options = {}) {
    const snapshotParent = options.snapshotParent ?? config.snapshotParent;
    const resolvedMediaDir = options.mediaDir !== undefined
      ? options.mediaDir
      : (mediaDir !== undefined ? mediaDir : (env.MEDIA_DIR ?? env.SENSOR_MEDIA_DIR));
    return createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      now,
      notesDir,
      authDir,
      mediaDir: resolvedMediaDir
    }).snapshotLogicalAuthorityForExport({
      ...options,
      snapshotParent,
      mediaDir: resolvedMediaDir
    });
  }

  const machineService = createSensorAssignmentMachine({
    withAssignmentRequest,
    readSecret: ({ credentialId }) => readNodeCredentialSecret({ authDir, credentialId, fs }),
    resolveActiveSigner: ({ nodeId, domain }) => domain.activeSigner(nodeId),
    assignmentPublishEnabled: config.assignmentPublishEnabled,
    now,
    audit: fields => require('../auth-audit').appendAuditEvent(notesDir, fields),
    onAuditError: (error, fields) => console.error('[sensor-assignment] post-commit audit failed', { event: fields.event, operationId: fields.operationId, reason: error.message })
  });

  return Object.freeze({
    close: service.close,
    config,
    service,
    machineService,
    withAssignmentRequest,
    withAssignmentReadOnlyRequest,
    validateTerrarium,
    logicalProjectionResolver,
    withLogicalImportMaintenance,
    snapshotLogicalAuthorityForExport,
    assignmentControlsEnabled: config.enabled && config.assignmentControlsEnabled,
    assignmentPublishEnabled: config.enabled && config.assignmentPublishEnabled,
    purposeEditEnabled: config.enabled && config.purposeEditEnabled,
    runtimeSchema: config.runtimeSchema,
    authDir,
    fs,
    now
  });
}

module.exports = { createSensorAuthorityGroup };
