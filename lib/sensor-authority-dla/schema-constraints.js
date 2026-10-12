'use strict';

const {
  normalizeSql,
  parseTable,
  parseIndex
} = require('./schema-constraint-parser');
const { DLA_INDEX_STATEMENTS } = require('./schema-ddl');

const DROPPED_TABLES_SET = Object.freeze(new Set([
  'sensor_node_credentials',
  'sensor_credential_terrariums',
  'sensor_credential_nonces',
  'sensor_credential_proofs',
  'sensor_assignment_credential_finalizations',
  'sensor_writer_coordinator'
]));

const DROPPED_INDEXES_ALLOWLIST = Object.freeze([
  'sensor_one_active_credential',
  'sensor_one_pending_credential'
]);

const DROPPED_COLUMNS_BY_TABLE = Object.freeze({
  sensor_activation_authorizations: Object.freeze(['artifact', 'signature', 'signing_credential_id']),
  sensor_activation_transitions: Object.freeze(['receipt', 'signature', 'signing_credential_id']),
  sensor_assignment_node_maps: Object.freeze(['map_blob']),
  sensor_assignment_requests: Object.freeze(['request_blob']),
  sensor_assignment_operations: Object.freeze(['desired_blob', 'operation_set_blob', 'pinned_credential_id']),
  sensor_assignment_publications: Object.freeze(['publication_blob', 'signature', 'signing_credential_id']),
  sensor_assignment_artifacts: Object.freeze([
    'authorization_blob',
    'authorization_signature',
    'grant_blob',
    'grant_signature',
    'signing_credential_id'
  ]),
  sensor_assignment_receipts: Object.freeze(['receipt_blob', 'accepted_transport_signer', 'signature'])
});

const REWRITTEN_CHECKS_MAP = Object.freeze({
  sensor_assignment_operations: Object.freeze({
    source: normalizeSql("CHECK((phase='requested' AND pinned_credential_id IS NULL AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='published' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='acknowledged' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='switched' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='committed' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NOT NULL AND cancelled_at_ms IS NULL) OR (phase='cancelled' AND pinned_credential_id IS NULL AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NOT NULL))"),
    dla: normalizeSql("CHECK((phase='requested' AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='published' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='acknowledged' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='switched' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='committed' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NOT NULL AND cancelled_at_ms IS NULL) OR (phase='cancelled' AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NOT NULL))"),
    removedPredicates: Object.freeze(['pinned_credential_id IS NULL', 'pinned_credential_id IS NOT NULL'])
  })
});

const DROPPED_CONSTRAINTS_ALLOWLIST = Object.freeze([
  // sensor_activation_authorizations
  {
    table: 'sensor_activation_authorizations',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(signing_credential_id) REFERENCES sensor_node_credentials(credential_id)',
    droppedColumnOrTable: 'signing_credential_id',
    reason: 'Credential table and credential identifiers dropped from DLA'
  },
  {
    table: 'sensor_activation_authorizations',
    constraintType: 'CHECK',
    name: 'CHECK(length(signature)=64)',
    droppedColumnOrTable: 'signature',
    reason: 'Signatures dropped from DLA'
  },

  // sensor_activation_transitions
  {
    table: 'sensor_activation_transitions',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(signing_credential_id) REFERENCES sensor_node_credentials(credential_id)',
    droppedColumnOrTable: 'signing_credential_id',
    reason: 'Credential table and credential identifiers dropped from DLA'
  },
  {
    table: 'sensor_activation_transitions',
    constraintType: 'CHECK',
    name: 'CHECK(length(signature)=64)',
    droppedColumnOrTable: 'signature',
    reason: 'Signatures dropped from DLA'
  },

  // sensor_assignment_node_maps
  {
    table: 'sensor_assignment_node_maps',
    constraintType: 'CHECK',
    name: "CHECK(typeof(map_blob)='blob' AND length(map_blob) BETWEEN 1 AND 16384)",
    droppedColumnOrTable: 'map_blob',
    reason: 'Node map assignment blob dropped from DLA'
  },

  // sensor_assignment_requests
  {
    table: 'sensor_assignment_requests',
    constraintType: 'CHECK',
    name: "CHECK(typeof(request_blob)='blob' AND length(request_blob) BETWEEN 1 AND 16384)",
    droppedColumnOrTable: 'request_blob',
    reason: 'Assignment request blob dropped from DLA'
  },

  // sensor_assignment_operations
  {
    table: 'sensor_assignment_operations',
    constraintType: 'CHECK',
    name: "CHECK(typeof(desired_blob)='blob' AND length(desired_blob) BETWEEN 1 AND 16384)",
    droppedColumnOrTable: 'desired_blob',
    reason: 'Desired map blob dropped from DLA'
  },
  {
    table: 'sensor_assignment_operations',
    constraintType: 'CHECK',
    name: "CHECK(typeof(operation_set_blob)='blob' AND length(operation_set_blob) BETWEEN 1 AND 16384)",
    droppedColumnOrTable: 'operation_set_blob',
    reason: 'Operation set blob dropped from DLA'
  },
  {
    table: 'sensor_assignment_operations',
    constraintType: 'UNIQUE',
    name: 'UNIQUE(operation_id,pinned_credential_id)',
    droppedColumnOrTable: 'pinned_credential_id',
    reason: 'Pinned credential column dropped from DLA'
  },
  {
    table: 'sensor_assignment_operations',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(pinned_credential_id) REFERENCES sensor_node_credentials(credential_id)',
    droppedColumnOrTable: 'pinned_credential_id',
    reason: 'Pinned credential column and sensor_node_credentials dropped from DLA'
  },

  // sensor_assignment_publications
  {
    table: 'sensor_assignment_publications',
    constraintType: 'CHECK',
    name: "CHECK(typeof(publication_blob)='blob' AND length(publication_blob) BETWEEN 1 AND 16384)",
    droppedColumnOrTable: 'publication_blob',
    reason: 'Publication blob dropped from DLA'
  },
  {
    table: 'sensor_assignment_publications',
    constraintType: 'CHECK',
    name: "CHECK(length(signature)=64 AND signature NOT GLOB '*[^0-9a-f]*')",
    droppedColumnOrTable: 'signature',
    reason: 'Publication signature dropped from DLA'
  },
  {
    table: 'sensor_assignment_publications',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(operation_id,signing_credential_id) REFERENCES sensor_assignment_operations(operation_id,pinned_credential_id) DEFERRABLE INITIALLY DEFERRED',
    droppedColumnOrTable: 'signing_credential_id',
    reason: 'Signing credential and pinned credential dropped from DLA'
  },
  {
    table: 'sensor_assignment_publications',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(signing_credential_id) REFERENCES sensor_node_credentials(credential_id)',
    droppedColumnOrTable: 'signing_credential_id',
    reason: 'Signing credential and credentials table dropped from DLA'
  },

  // sensor_assignment_artifacts
  {
    table: 'sensor_assignment_artifacts',
    constraintType: 'CHECK',
    name: "CHECK(typeof(authorization_blob)='blob' AND length(authorization_blob) BETWEEN 1 AND 16384)",
    droppedColumnOrTable: 'authorization_blob',
    reason: 'Authorization blob dropped from DLA'
  },
  {
    table: 'sensor_assignment_artifacts',
    constraintType: 'CHECK',
    name: "CHECK(length(authorization_signature)=64 AND authorization_signature NOT GLOB '*[^0-9a-f]*')",
    droppedColumnOrTable: 'authorization_signature',
    reason: 'Authorization signature dropped from DLA'
  },
  {
    table: 'sensor_assignment_artifacts',
    constraintType: 'CHECK',
    name: "CHECK(typeof(grant_blob)='blob' AND length(grant_blob) BETWEEN 1 AND 16384)",
    droppedColumnOrTable: 'grant_blob',
    reason: 'Grant blob dropped from DLA'
  },
  {
    table: 'sensor_assignment_artifacts',
    constraintType: 'CHECK',
    name: "CHECK(length(grant_signature)=64 AND grant_signature NOT GLOB '*[^0-9a-f]*')",
    droppedColumnOrTable: 'grant_signature',
    reason: 'Grant signature dropped from DLA'
  },
  {
    table: 'sensor_assignment_artifacts',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(operation_id,signing_credential_id) REFERENCES sensor_assignment_operations(operation_id,pinned_credential_id)',
    droppedColumnOrTable: 'signing_credential_id',
    reason: 'Signing credential and pinned credential dropped from DLA'
  },
  {
    table: 'sensor_assignment_artifacts',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(signing_credential_id) REFERENCES sensor_node_credentials(credential_id)',
    droppedColumnOrTable: 'signing_credential_id',
    reason: 'Signing credential and credentials table dropped from DLA'
  },

  // sensor_assignment_receipts
  {
    table: 'sensor_assignment_receipts',
    constraintType: 'CHECK',
    name: "CHECK(typeof(receipt_blob)='blob' AND length(receipt_blob) BETWEEN 1 AND 32768)",
    droppedColumnOrTable: 'receipt_blob',
    reason: 'Receipt blob dropped from DLA'
  },
  {
    table: 'sensor_assignment_receipts',
    constraintType: 'CHECK',
    name: "CHECK(length(signature)=64 AND signature NOT GLOB '*[^0-9a-f]*')",
    droppedColumnOrTable: 'signature',
    reason: 'Receipt signature dropped from DLA'
  },
  {
    table: 'sensor_assignment_receipts',
    constraintType: 'FOREIGN KEY',
    name: 'FOREIGN KEY(accepted_transport_signer) REFERENCES sensor_node_credentials(credential_id)',
    droppedColumnOrTable: 'accepted_transport_signer',
    reason: 'Accepted transport signer and credentials table dropped from DLA'
  },

  // 6 completely dropped tables (credentials + coordinator)
  {
    table: 'sensor_node_credentials',
    constraintType: 'ALL',
    name: 'sensor_node_credentials table dropped',
    droppedColumnOrTable: 'sensor_node_credentials',
    reason: 'Authentication credentials dropped entirely from DLA'
  },
  {
    table: 'sensor_credential_terrariums',
    constraintType: 'ALL',
    name: 'sensor_credential_terrariums table dropped',
    droppedColumnOrTable: 'sensor_credential_terrariums',
    reason: 'Credential terrarium grants dropped entirely from DLA'
  },
  {
    table: 'sensor_credential_nonces',
    constraintType: 'ALL',
    name: 'sensor_credential_nonces table dropped',
    droppedColumnOrTable: 'sensor_credential_nonces',
    reason: 'Credential replay nonces dropped entirely from DLA'
  },
  {
    table: 'sensor_credential_proofs',
    constraintType: 'ALL',
    name: 'sensor_credential_proofs table dropped',
    droppedColumnOrTable: 'sensor_credential_proofs',
    reason: 'Credential challenge proofs dropped entirely from DLA'
  },
  {
    table: 'sensor_assignment_credential_finalizations',
    constraintType: 'ALL',
    name: 'sensor_assignment_credential_finalizations table dropped',
    droppedColumnOrTable: 'sensor_assignment_credential_finalizations',
    reason: 'Credential finalizations dropped entirely from DLA'
  },
  {
    table: 'sensor_writer_coordinator',
    constraintType: 'ALL',
    name: 'sensor_writer_coordinator table dropped',
    droppedColumnOrTable: 'sensor_writer_coordinator',
    reason: 'Live writer coordinator state dropped entirely from DLA'
  },

  // Dropped unique indexes on credentials
  {
    table: 'sensor_node_credentials',
    constraintType: 'INDEX',
    name: "CREATE UNIQUE INDEX sensor_one_active_credential ON sensor_node_credentials(node_id) WHERE state='active'",
    droppedColumnOrTable: 'sensor_node_credentials',
    reason: 'Active credential index dropped with sensor_node_credentials table'
  },
  {
    table: 'sensor_node_credentials',
    constraintType: 'INDEX',
    name: "CREATE UNIQUE INDEX sensor_one_pending_credential ON sensor_node_credentials(node_id) WHERE state='pending'",
    droppedColumnOrTable: 'sensor_node_credentials',
    reason: 'Pending credential index dropped with sensor_node_credentials table'
  }
]);

function getStatement(obj, key) {
  if (!obj) return undefined;
  if (obj instanceof Map) {
    return obj.get(key);
  }
  return obj[key];
}

function hasStatement(obj, key) {
  if (!obj) return false;
  if (obj instanceof Map) {
    return obj.has(key);
  }
  return Object.hasOwn(obj, key);
}

function validateAllowlist(allowlist = DROPPED_CONSTRAINTS_ALLOWLIST, v10Tables = null, dlaStatements = null) {
  for (const entry of allowlist) {
    if (entry.constraintType === 'ALL') {
      if (!DROPPED_TABLES_SET.has(entry.table)) {
        throw new Error(`Allowlist ALL exemption for non-dropped table: ${entry.table}`);
      }
    } else if (entry.constraintType === 'INDEX') {
      const match = entry.name.match(/INDEX\s+([a-zA-Z0-9_]+)/i);
      const idxName = match ? match[1] : '';
      if (!DROPPED_INDEXES_ALLOWLIST.includes(idxName)) {
        throw new Error(`Allowlist INDEX exemption for non-dropped index: ${entry.name}`);
      }
    } else {
      if (v10Tables && !v10Tables.has(entry.table)) {
        throw new Error(`Allowlist exemption for unknown table: ${entry.table}`);
      }
      if (DROPPED_TABLES_SET.has(entry.table)) {
        throw new Error(`Allowlist specific constraint exemption for completely dropped table: ${entry.table}`);
      }
      const tableDroppedCols = DROPPED_COLUMNS_BY_TABLE[entry.table] || [];
      if (!tableDroppedCols.includes(entry.droppedColumnOrTable)) {
        throw new Error(
          `Allowlist exemption for table ${entry.table} references non-dropped column: ${entry.droppedColumnOrTable}`
        );
      }
      if (dlaStatements && hasStatement(dlaStatements, entry.table)) {
        const dlaSql = getStatement(dlaStatements, entry.table);
        const parsed = parseTable(dlaSql);
        if (parsed.columns.some(c => c.name === entry.droppedColumnOrTable)) {
          throw new Error(
            `Allowlist exemption for ${entry.constraintType} in ${entry.table} references column ${entry.droppedColumnOrTable} which is still present in DLA`
          );
        }
      }
    }
  }
}

function auditTableMembership(v10Tables, dlaStatements) {
  const retainedV10Tables = [];
  const droppedV10Tables = [];

  for (const [name] of v10Tables) {
    if (DROPPED_TABLES_SET.has(name)) {
      droppedV10Tables.push(name);
    } else {
      retainedV10Tables.push(name);
      if (!hasStatement(dlaStatements, name) || !getStatement(dlaStatements, name)) {
        throw new Error(`Missing retained table in DLA: ${name}`);
      }
    }
  }

  const dlaTableKeys = dlaStatements instanceof Map ? [...dlaStatements.keys()] : Object.keys(dlaStatements);
  for (const key of dlaTableKeys) {
    const val = getStatement(dlaStatements, key);
    if (typeof val === 'string' && val.startsWith('CREATE TABLE')) {
      if (DROPPED_TABLES_SET.has(key)) {
        throw new Error(`Dropped table ${key} must not be present in DLA`);
      }
      if (!v10Tables.has(key)) {
        throw new Error(`Unexpected table in DLA: ${key}`);
      }
    }
  }

  return { retainedV10Tables, droppedV10Tables };
}

function auditTableCheckConstraints(table, v10Parsed, dlaParsed) {
  const v10Checks = v10Parsed.allChecks;
  const dlaChecks = dlaParsed.allChecks;
  const dlaCheckSet = new Set(dlaChecks);
  let tableRetainedChecks = 0;

  for (const chk of v10Checks) {
    if (dlaCheckSet.has(chk)) {
      tableRetainedChecks += 1;
    } else if (REWRITTEN_CHECKS_MAP[table] && REWRITTEN_CHECKS_MAP[table].source === chk) {
      const expectedRewrite = REWRITTEN_CHECKS_MAP[table].dla;
      if (!dlaCheckSet.has(expectedRewrite)) {
        throw new Error(`Rewritten CHECK constraint missing or invalid in ${table}: ${expectedRewrite}`);
      }
      tableRetainedChecks += 1;
    } else {
      const match = DROPPED_CONSTRAINTS_ALLOWLIST.find(e =>
        e.table === table && e.constraintType === 'CHECK' && e.name === chk
      );
      if (!match) {
        throw new Error(`Unaccounted dropped CHECK constraint in ${table}: ${chk}`);
      }
      if (dlaParsed.columns.some(c => c.name === match.droppedColumnOrTable)) {
        throw new Error(
          `Allowlist exemption for CHECK in ${table} references column ${match.droppedColumnOrTable} which is still present in DLA`
        );
      }
    }
  }

  const v10CheckSet = new Set(v10Checks);
  const expectedRewrites = REWRITTEN_CHECKS_MAP[table] ? [REWRITTEN_CHECKS_MAP[table].dla] : [];
  for (const dChk of dlaChecks) {
    if (!v10CheckSet.has(dChk) && !expectedRewrites.includes(dChk)) {
      throw new Error(`Unexpected CHECK constraint in DLA ${table}: ${dChk}`);
    }
  }

  return {
    v10ChecksCount: v10Checks.length,
    retainedChecksCount: tableRetainedChecks
  };
}

function auditTableStructuralConstraints(table, v10Parsed, dlaParsed) {
  // NOT NULL constraints
  for (const col of v10Parsed.columns) {
    if (col.notNull) {
      const dlaCol = dlaParsed.columns.find(c => c.name === col.name);
      if (dlaCol) {
        if (!dlaCol.notNull) {
          throw new Error(`Retained column ${table}.${col.name} lost NOT NULL constraint in DLA`);
        }
      } else if (!(DROPPED_COLUMNS_BY_TABLE[table] || []).includes(col.name)) {
        throw new Error(`Unaccounted dropped NOT NULL column in ${table}: ${col.name}`);
      }
    }
  }

  // UNIQUE constraints
  for (const u of v10Parsed.tableUniques) {
    if (!dlaParsed.tableUniques.includes(u)) {
      const match = DROPPED_CONSTRAINTS_ALLOWLIST.find(e =>
        e.table === table && e.constraintType === 'UNIQUE' && e.name === u
      );
      if (!match) {
        throw new Error(`Unaccounted dropped UNIQUE constraint in ${table}: ${u}`);
      }
      if (dlaParsed.columns.some(c => c.name === match.droppedColumnOrTable)) {
        throw new Error(
          `Allowlist exemption for UNIQUE in ${table} references column ${match.droppedColumnOrTable} which is still present in DLA`
        );
      }
    }
  }
  for (const col of v10Parsed.columns) {
    if (col.unique) {
      const dlaCol = dlaParsed.columns.find(c => c.name === col.name);
      if (dlaCol && !dlaCol.unique) {
        throw new Error(`Retained column ${table}.${col.name} lost UNIQUE constraint in DLA`);
      }
    }
  }

  // Inline REFERENCES
  for (const col of v10Parsed.columns) {
    if (col.inlineReferences) {
      const dlaCol = dlaParsed.columns.find(c => c.name === col.name && c.inlineReferences === col.inlineReferences);
      if (!dlaCol) {
        if (dlaParsed.columns.some(c => c.name === col.name)) {
          throw new Error(`Retained column ${table}.${col.name} lost inline REFERENCES in DLA: ${col.inlineReferences}`);
        }
        const match = DROPPED_CONSTRAINTS_ALLOWLIST.find(e =>
          e.table === table &&
          e.constraintType === 'FOREIGN KEY' &&
          e.name === `FOREIGN KEY(${col.name}) ${col.inlineReferences}` &&
          e.droppedColumnOrTable === col.name
        );
        if (!match) {
          throw new Error(`Unaccounted dropped inline REFERENCES in ${table}.${col.name}: ${col.inlineReferences}`);
        }
      }
    }
  }

  // Table composite FOREIGN KEY
  for (const fk of v10Parsed.tableForeignKeys) {
    if (!dlaParsed.tableForeignKeys.includes(fk)) {
      const match = DROPPED_CONSTRAINTS_ALLOWLIST.find(e =>
        e.table === table && e.constraintType === 'FOREIGN KEY' && e.name === fk
      );
      if (!match) {
        throw new Error(`Unaccounted dropped FOREIGN KEY in ${table}: ${fk}`);
      }
      if (dlaParsed.columns.some(c => c.name === match.droppedColumnOrTable)) {
        throw new Error(
          `Allowlist exemption for FOREIGN KEY in ${table} references column ${match.droppedColumnOrTable} which is still present in DLA`
        );
      }
    }
  }
}

function auditUniqueIndexesParity(v10Indexes, dlaStatements, dlaIndexStatements) {
  let indexSource = dlaIndexStatements;
  if (!indexSource) {
    const hasAnyUniqueIndex = [...v10Indexes.keys()].some(idx => hasStatement(dlaStatements, idx));
    indexSource = hasAnyUniqueIndex ? dlaStatements : DLA_INDEX_STATEMENTS;
  }

  for (const [indexName, v10IndexSql] of v10Indexes) {
    const parsedV10Index = parseIndex(v10IndexSql);
    if (DROPPED_INDEXES_ALLOWLIST.includes(indexName)) {
      if (hasStatement(indexSource, indexName)) {
        throw new Error(`Dropped unique index ${indexName} must not be present in DLA`);
      }
    } else {
      if (!hasStatement(indexSource, indexName)) {
        throw new Error(`Missing expected unique index in DLA: ${indexName}`);
      }
      const dlaIndexSql = getStatement(indexSource, indexName);
      const parsedDlaIndex = parseIndex(dlaIndexSql);
      const sameTable = parsedDlaIndex.tableName === parsedV10Index.tableName;
      const sameUnique = parsedDlaIndex.isUnique === parsedV10Index.isUnique;
      const sameCols = parsedDlaIndex.columns.join(',') === parsedV10Index.columns.join(',');
      const sameWhere = (parsedDlaIndex.where || '') === (parsedV10Index.where || '');
      if (!sameTable || !sameUnique || !sameCols || !sameWhere) {
        throw new Error(`Unique index ${indexName} definition does not match expected V10 SQL`);
      }
    }
  }

  return {
    totalV10UniqueIndexes: v10Indexes.size,
    retainedUniqueIndexesCount: v10Indexes.size - DROPPED_INDEXES_ALLOWLIST.length,
    droppedUniqueIndexesCount: DROPPED_INDEXES_ALLOWLIST.length
  };
}

function buildAuditStatistics(counts) {
  return {
    parity: true,
    totalV10Checks: counts.totalV10Checks,
    totalRetainedChecks: counts.totalRetainedChecks,
    droppedChecksCount: counts.totalV10Checks - counts.totalRetainedChecks,
    totalV10Tables: counts.totalV10Tables,
    totalRetainedTables: counts.totalRetainedTables,
    totalDroppedTables: counts.totalDroppedTables,
    totalV10UniqueIndexes: counts.totalV10UniqueIndexes,
    totalRetainedUniqueIndexes: counts.totalRetainedUniqueIndexes,
    totalDroppedUniqueIndexes: counts.totalDroppedUniqueIndexes
  };
}

function auditConstraintParity(v10Objects, dlaStatements, dlaIndexStatements = null) {
  if (!v10Objects || typeof v10Objects !== 'object') {
    throw new Error('v10Objects must be an object or Map');
  }
  if (!dlaStatements || typeof dlaStatements !== 'object') {
    throw new Error('dlaStatements must be an object or Map');
  }

  const v10Entries = v10Objects instanceof Map ? [...v10Objects.entries()] : Object.entries(v10Objects);
  const v10Tables = new Map();
  const v10Indexes = new Map();

  for (const [name, sql] of v10Entries) {
    const norm = normalizeSql(sql);
    if (norm.startsWith('CREATE TABLE')) {
      v10Tables.set(name, norm);
    } else if (norm.startsWith('CREATE UNIQUE INDEX')) {
      v10Indexes.set(name, norm);
    }
  }

  const { retainedV10Tables, droppedV10Tables } = auditTableMembership(v10Tables, dlaStatements);

  let totalV10Checks = 0;
  let totalRetainedChecks = 0;

  for (const table of retainedV10Tables) {
    const v10Sql = v10Tables.get(table);
    const dlaSql = getStatement(dlaStatements, table);
    const v10Parsed = parseTable(v10Sql);
    const dlaParsed = parseTable(dlaSql);

    const checkStats = auditTableCheckConstraints(table, v10Parsed, dlaParsed);
    totalV10Checks += checkStats.v10ChecksCount;
    totalRetainedChecks += checkStats.retainedChecksCount;

    auditTableStructuralConstraints(table, v10Parsed, dlaParsed);
  }

  const indexStats = auditUniqueIndexesParity(v10Indexes, dlaStatements, dlaIndexStatements);

  validateAllowlist(DROPPED_CONSTRAINTS_ALLOWLIST, v10Tables, dlaStatements);

  return buildAuditStatistics({
    totalV10Checks,
    totalRetainedChecks,
    totalV10Tables: v10Tables.size,
    totalRetainedTables: retainedV10Tables.length,
    totalDroppedTables: droppedV10Tables.length,
    totalV10UniqueIndexes: indexStats.totalV10UniqueIndexes,
    totalRetainedUniqueIndexes: indexStats.retainedUniqueIndexesCount,
    totalDroppedUniqueIndexes: indexStats.droppedUniqueIndexesCount
  });
}

module.exports = {
  DROPPED_CONSTRAINTS_ALLOWLIST,
  REWRITTEN_CHECKS_MAP,
  DROPPED_TABLES_SET,
  DROPPED_INDEXES_ALLOWLIST,
  DROPPED_COLUMNS_BY_TABLE,
  validateAllowlist,
  getStatement,
  hasStatement,
  auditConstraintParity
};
