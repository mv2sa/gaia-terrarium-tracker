'use strict';

const fs = require('fs');
const path = require('path');
const { IntegrationContractError } = require('./contracts');
const { SPEC } = require('../../../lib/sensor-authority-dla/source-spec');

class UnsupportedNativeSourceError extends IntegrationContractError {
  constructor(message, details = {}) {
    super('UNSUPPORTED_NATIVE_SOURCE', message, details);
    this.root = details.root || 'A';
    this.writerId = details.writerId || details.writer || 'sensor-authority';
    this.cutOrdinal = details.cutOrdinal ?? details.cut ?? 1;
    this.disposition = details.disposition || 'BLOCKED';
    this.reason = details.reason || 'PRISTINE_NATIVE_UNSUPPORTED';
  }
}

// Nonforgeable source context registry using WeakMap
const sourceContextRegistry = new WeakMap();

function isPathContained(targetPath, rootDir) {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realTarget = fs.realpathSync(targetPath);
    const rel = path.relative(realRoot, realTarget);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
  } catch (_) {
    return false;
  }
}

function createNativeSourceContext({
  root = 'A',
  db = null,
  dbPath = null,
  roots = null,
  category = null,
  filePath = null,
  nature = 'pristine-native'
} = {}) {
  const context = {
    nature,
    root,
    createdAt: Date.now()
  };

  if (root === 'A' || db) {
    if (!db || typeof db.prepare !== 'function') {
      throw new TypeError('Valid database handle required for native database source context');
    }
    const resolvedDbPath = dbPath || db.name;
    if (!resolvedDbPath || typeof resolvedDbPath !== 'string') {
      throw new TypeError('Valid database path required for native source context');
    }
    const realDbPath = fs.existsSync(resolvedDbPath) ? fs.realpathSync(resolvedDbPath) : path.resolve(resolvedDbPath);
    const dbNameReal = fs.existsSync(db.name) ? fs.realpathSync(db.name) : path.resolve(db.name);
    if (dbNameReal !== realDbPath) {
      throw new Error(`Database handle name ${db.name} does not match provided path ${resolvedDbPath}`);
    }

    context.db = db;
    context.dbPath = resolvedDbPath;
    context.realDbPath = realDbPath;
    context.dbName = db.name;
  }

  if (['N', 'T', 'R'].includes(root) || category) {
    context.category = category ? String(category).toLowerCase() : null;
    context.filePath = filePath;
    context.roots = roots;
  }

  Object.freeze(context);
  sourceContextRegistry.set(context, {
    nature,
    root,
    db: context.db || null,
    realDbPath: context.realDbPath || null,
    dbName: context.dbName || null,
    category: context.category || null,
    filePath: context.filePath || null
  });

  return context;
}

const SUPPORTED_FILE_CATEGORIES = Object.freeze([
  'obs',
  'care',
  'continuity',
  'profile',
  'media'
]);

const EXPLICIT_BLOCKED_FILE_CATEGORIES = Object.freeze([
  'nonfsync',
  'external',
  'unclassified',
  'safe-unclassified',
  'temporary',
  'ephemeral',
  'arbitrary'
]);

function getSupportedModelMatrix() {
  const tables = SPEC.tables;
  const rows = [];
  let activeCount = 0;
  let blockedCount = 0;
  let droppedCount = 0;

  for (const [tableName, tableSpec] of Object.entries(tables)) {
    let status;
    let reason;
    if (tableName.startsWith('sensor_migration_')) {
      status = 'blocked';
      reason = 'historical migration table write blocked: no active V10 writer';
      blockedCount += 1;
    } else if (tableSpec.action === 'drop') {
      status = 'dropped';
      reason = 'dropped table: payload-free table-touch marker only';
      droppedCount += 1;
    } else {
      status = 'active';
      reason = 'active canonical authority table';
      activeCount += 1;
    }
    rows.push({
      tableName,
      status,
      action: tableSpec.action,
      digestClass: tableSpec.digest_class,
      reason
    });
  }

  return {
    total: rows.length, // 47
    active: activeCount, // 34
    blocked: blockedCount, // 7
    dropped: droppedCount, // 6
    rows
  };
}

function assertSourceContextEligible({
  sourceContext = null,
  candidate = null,
  dbRecorder = null,
  filePublisher = null,
  cutOrdinal = 1,
  writerId = 'sensor-authority'
} = {}) {
  const ctx = sourceContext || candidate?.sourceContext || null;
  if (!ctx) {
    // Standard generated recorder flows without native context remain intact
    return true;
  }

  // 1. Nonforgeable origin verification
  if (!sourceContextRegistry.has(ctx)) {
    throw new UnsupportedNativeSourceError(
      `Forged or unregistered source context rejected for cut ${cutOrdinal}`,
      {
        root: ctx.root || 'A',
        writerId,
        cutOrdinal,
        disposition: 'BLOCKED',
        reason: 'FORGED_SOURCE_CONTEXT'
      }
    );
  }

  const bound = sourceContextRegistry.get(ctx);

  // 2. Pristine native DB is ALWAYS BLOCKED
  if (bound.root === 'A' || bound.db) {
    // Borrowed recorder binding check: any recorder supplied for pristine native DB is borrowed
    const activeRecorder = dbRecorder || candidate?.dbRecorder;
    if (activeRecorder) {
      throw new UnsupportedNativeSourceError(
        `Borrowed recorder rejected for root A (writer ${writerId}, cut ${cutOrdinal}): ` +
        'borrowing another cohort recorder or cursor cannot clear pristine native disposition',
        {
          root: 'A',
          writerId,
          cutOrdinal,
          disposition: 'BLOCKED',
          reason: 'BORROWED_RECORDER_BINDING_MISMATCH'
        }
      );
    }

    throw new UnsupportedNativeSourceError(
      `Incremental admission blocked for pristine native DB (root A, writer ${writerId}, cut ${cutOrdinal}): ` +
      'persistent recorder alters schema fingerprint and TEMP witness is not durable or enforced on independent handles',
      {
        root: 'A',
        writerId,
        cutOrdinal,
        disposition: 'BLOCKED',
        reason: 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE'
      }
    );
  }

  // 3. File source categories and containment check
  if (bound.category) {
    const cat = bound.category;
    if (EXPLICIT_BLOCKED_FILE_CATEGORIES.includes(cat)) {
      throw new UnsupportedNativeSourceError(
        `Explicitly blocked file category "${cat}" for cut ${cutOrdinal}`,
        {
          root: bound.root || 'N',
          writerId,
          cutOrdinal,
          disposition: 'BLOCKED',
          reason: 'UNSUPPORTED_FILE_CATEGORY'
        }
      );
    }
    if (!SUPPORTED_FILE_CATEGORIES.includes(cat)) {
      throw new UnsupportedNativeSourceError(
        `Unrecognized unsupported file category "${cat}" for cut ${cutOrdinal}`,
        {
          root: bound.root || 'N',
          writerId,
          cutOrdinal,
          disposition: 'BLOCKED',
          reason: 'UNSUPPORTED_FILE_CATEGORY'
        }
      );
    }
  }

  if (bound.filePath && ctx.roots && ctx.roots[bound.root]) {
    const rootDir = ctx.roots[bound.root];
    const fullPath = path.resolve(rootDir, bound.filePath);
    if (!isPathContained(fullPath, rootDir)) {
      throw new UnsupportedNativeSourceError(
        `External file path out of bounds for root ${bound.root}: ${bound.filePath}`,
        {
          root: bound.root,
          writerId,
          cutOrdinal,
          disposition: 'BLOCKED',
          reason: 'EXTERNAL_PATH_OUT_OF_BOUNDS'
        }
      );
    }
  }

  // A recognized path/category is not evidence of durable publisher coupling.
  // This module describes pristine native sources only; the separately recorded
  // generated cohort retains its existing publisher/admission implementation.
  throw new UnsupportedNativeSourceError(
    `Native file source ${bound.root} has no qualified publication/version witness`,
    { root: bound.root, writerId, cutOrdinal, disposition: 'BLOCKED', reason: 'NATIVE_FILE_WITNESS_NOT_IMPLEMENTED' }
  );
}

function bindCoordinatorSeam({ prepareCandidate, sealCandidate }) {
  if (typeof prepareCandidate !== 'function' || typeof sealCandidate !== 'function') {
    throw new TypeError('prepareCandidate and sealCandidate functions required');
  }

  function wrappedPrepareCandidate(options) {
    const cutOrdinal = options?.parentPublication ? BigInt(options.parentPublication.ordinal) + 1n : 1n;
    assertSourceContextEligible({
      sourceContext: options?.sourceContext,
      dbRecorder: options?.dbRecorder,
      filePublisher: options?.filePublisher,
      cutOrdinal
    });

    const candidate = prepareCandidate(options);
    if (options?.sourceContext) {
      candidate.sourceContext = options.sourceContext;
    }
    return candidate;
  }

  async function wrappedSealCandidate(options) {
    const candidate = options?.candidate;
    const cutOrdinal = candidate?.parentPublication ? BigInt(candidate.parentPublication.ordinal) + 1n : 1n;
    assertSourceContextEligible({
      sourceContext: options?.sourceContext || candidate?.sourceContext,
      candidate,
      dbRecorder: options?.dbRecorder || candidate?.dbRecorder,
      filePublisher: options?.filePublisher || candidate?.filePublisher,
      cutOrdinal
    });

    return sealCandidate(options);
  }

  return {
    prepareCandidate: wrappedPrepareCandidate,
    sealCandidate: wrappedSealCandidate
  };
}

module.exports = {
  UnsupportedNativeSourceError,
  createNativeSourceContext,
  assertSourceContextEligible,
  bindCoordinatorSeam,
  getSupportedModelMatrix,
  SUPPORTED_FILE_CATEGORIES,
  EXPLICIT_BLOCKED_FILE_CATEGORIES
};
