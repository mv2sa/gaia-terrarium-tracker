'use strict';

const { SPEC } = require('../../../lib/sensor-authority-dla/source-spec');

const FORBIDDEN_DDL_VERBS = new Set([
  'CREATE',
  'DROP',
  'ALTER',
  'VACUUM',
  'ATTACH',
  'DETACH'
]);

function tokenizeSql(sql) {
  if (typeof sql !== 'string') return [];
  const len = sql.length;
  let i = 0;
  const tokens = [];

  while (i < len) {
    const ch = sql[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i += 1;
      continue;
    }

    if (ch === '-' && i + 1 < len && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && i + 1 < len && sql[i + 1] === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && i + 1 < len && sql[i + 1] === '/')) {
        i += 1;
      }
      if (i < len) i += 2;
      continue;
    }

    if (ch === "'") {
      i += 1;
      let str = '';
      while (i < len) {
        if (sql[i] === "'") {
          if (i + 1 < len && sql[i + 1] === "'") {
            str += "'";
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          str += sql[i];
          i += 1;
        }
      }
      tokens.push({ type: 'STRING', value: str });
      continue;
    }

    if (ch === '"' || ch === '`') {
      const quoteChar = ch;
      i += 1;
      let ident = '';
      while (i < len) {
        if (sql[i] === quoteChar) {
          if (i + 1 < len && sql[i + 1] === quoteChar) {
            ident += quoteChar;
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          ident += sql[i];
          i += 1;
        }
      }
      tokens.push({ type: 'IDENT', value: ident });
      continue;
    }

    if (ch === '[') {
      i += 1;
      let ident = '';
      while (i < len && sql[i] !== ']') {
        ident += sql[i];
        i += 1;
      }
      if (i < len) i += 1;
      tokens.push({ type: 'IDENT', value: ident });
      continue;
    }

    if (ch === ';') {
      tokens.push({ type: 'SEMI', value: ';' });
      i += 1;
      continue;
    }

    if (/[a-zA-Z_]/.test(ch)) {
      let word = '';
      while (i < len && /[a-zA-Z0-9_$]/.test(sql[i])) {
        word += sql[i];
        i += 1;
      }
      tokens.push({ type: 'WORD', value: word, upper: word.toUpperCase() });
      continue;
    }

    tokens.push({ type: 'OTHER', value: ch });
    i += 1;
  }

  return tokens;
}

function splitSqlStatements(tokens) {
  const statements = [];
  let current = [];
  for (const token of tokens) {
    if (token.type === 'SEMI') {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) {
    statements.push(current);
  }
  return statements;
}

function checkStatementReplace(words) {
  for (let idx = 0; idx < words.length; idx += 1) {
    if (words[idx] === 'REPLACE') {
      if (idx === 0) {
        const err = new Error('REPLACE is forbidden in supported writer contract: ambiguous delete/insert semantics');
        err.code = 'REPLACE_FORBIDDEN';
        throw err;
      }
      if (idx > 1 && words[idx - 1] === 'OR' && (words[idx - 2] === 'INSERT' || words[idx - 2] === 'UPDATE')) {
        const err = new Error('REPLACE is forbidden in supported writer contract: ambiguous delete/insert semantics');
        err.code = 'REPLACE_FORBIDDEN';
        throw err;
      }
    }
  }
}

function isSavepointRollback(words) {
  if (words.length >= 3 && words[0] === 'ROLLBACK' && words[1] === 'TO') {
    return true;
  }
  if (words.length >= 4 && words[0] === 'ROLLBACK' && words[1] === 'TRANSACTION' && words[2] === 'TO') {
    return true;
  }
  return false;
}

function checkStatementForbiddenEscapes(words, inActiveTransact) {
  if (words.length === 0) return;

  const firstWord = words[0];

  if (!inActiveTransact) return;

  if (FORBIDDEN_DDL_VERBS.has(firstWord)) {
    const err = new Error('DDL statements or schema modifications are forbidden within transact callback');
    err.code = 'DDL_FORBIDDEN';
    throw err;
  }

  if (firstWord === 'END') {
    const err = new Error('Direct transaction control command (END) is forbidden within transact callback');
    err.code = 'DIRECT_TRANSACTION_CONTROL_FORBIDDEN';
    throw err;
  }

  if (firstWord === 'BEGIN' || firstWord === 'COMMIT') {
    const err = new Error('Direct transaction control commands (COMMIT/ROLLBACK/BEGIN) are forbidden within transact callback');
    err.code = 'DIRECT_TRANSACTION_CONTROL_FORBIDDEN';
    throw err;
  }

  if (firstWord === 'ROLLBACK') {
    if (!isSavepointRollback(words)) {
      const err = new Error('Direct transaction control commands (COMMIT/ROLLBACK/BEGIN) are forbidden within transact callback; only ROLLBACK TO savepoint is permitted');
      err.code = 'DIRECT_TRANSACTION_CONTROL_FORBIDDEN';
      throw err;
    }
  }
}

function assertNoForbiddenPilotCommands(sql, inActiveTransact = false) {
  const tokens = tokenizeSql(sql);
  const statements = splitSqlStatements(tokens);

  for (const stmt of statements) {
    const words = stmt
      .filter(t => t.type === 'WORD')
      .map(t => t.upper || t.value.toUpperCase());

    checkStatementReplace(words);
    checkStatementForbiddenEscapes(words, inActiveTransact);
  }
}

function wrapPreparedStatement(stmt, sql, getActiveContext) {
  if (!stmt || typeof stmt !== 'object') return stmt;

  const origRun = stmt.run.bind(stmt);
  const origGet = stmt.get.bind(stmt);
  const origAll = stmt.all.bind(stmt);
  const origIterate = stmt.iterate.bind(stmt);
  const origBind = typeof stmt.bind === 'function' ? stmt.bind.bind(stmt) : null;

  function guardExecution() {
    const ctx = typeof getActiveContext === 'function' ? getActiveContext() : null;
    assertNoForbiddenPilotCommands(sql, Boolean(ctx && ctx.inTransaction));
  }

  stmt.run = function (...args) {
    guardExecution();
    return origRun(...args);
  };
  stmt.get = function (...args) {
    guardExecution();
    return origGet(...args);
  };
  stmt.all = function (...args) {
    guardExecution();
    return origAll(...args);
  };
  stmt.iterate = function (...args) {
    guardExecution();
    return origIterate(...args);
  };
  if (origBind) {
    stmt.bind = function (...args) {
      const bound = origBind(...args);
      if (bound && bound !== stmt) {
        return wrapPreparedStatement(bound, sql, getActiveContext);
      }
      return bound;
    };
  }

  return stmt;
}

function tokenizeSqlStatements(sql) {
  return splitSqlStatements(tokenizeSql(sql));
}

function setupLedgerConnection(db, getActiveContext, allowedWriters) {
  db.function('_bw_check_write', (tableName, op) => {
    const ctx = getActiveContext();
    if (!ctx || !ctx.inTransaction) {
      return 0;
    }
    if (tableName === '_bw_tx_touches') {
      if (op === 'insert') return 1;
      return ctx.internalRecorderAllowed ? 1 : 0;
    }
    if (tableName === '_bw_journal' || tableName === '_bw_meta') {
      return ctx.internalRecorderAllowed ? 1 : 0;
    }
    if (!allowedWriters.has(ctx.writerId)) {
      return 0;
    }
    if (tableName.startsWith('sensor_migration_')) {
      return 0;
    }
    return 1;
  });

  const origPrepare = db.prepare.bind(db);
  const origExec = db.exec.bind(db);

  db.prepare = function (sql) {
    const ctx = getActiveContext();
    assertNoForbiddenPilotCommands(sql, Boolean(ctx && ctx.inTransaction));
    const stmt = origPrepare(sql);
    return wrapPreparedStatement(stmt, sql, getActiveContext);
  };

  db.exec = function (sql) {
    const ctx = getActiveContext();
    assertNoForbiddenPilotCommands(sql, Boolean(ctx && ctx.inTransaction));
    return origExec(sql);
  };

  return { origPrepare, origExec };
}

function validateCursorObject(cursor, { epoch, specDigest, schemaDigest, isThrough = false }) {
  if (!cursor || typeof cursor !== 'object') {
    const err = new Error(isThrough ? 'through cursor is required' : 'after cursor must be an object');
    err.code = 'INVALID_CURSOR';
    throw err;
  }
  const cursorEpoch = cursor.epoch || cursor.incarnation;
  if (cursorEpoch !== epoch) {
    const err = new Error(`Cursor epoch mismatch: expected ${epoch}, found ${cursorEpoch}`);
    err.code = 'EPOCH_MISMATCH';
    throw err;
  }
  if (cursor.specDigest && cursor.specDigest !== specDigest) {
    const err = new Error('Cursor specDigest mismatch');
    err.code = 'SPEC_MISMATCH';
    throw err;
  }
  if (cursor.schemaDigest && cursor.schemaDigest !== schemaDigest) {
    const err = new Error('Cursor schemaDigest mismatch');
    err.code = 'SCHEMA_MISMATCH';
    throw err;
  }
  if (!/^(0|[1-9]\d*)$/.test(cursor.sequence || '') || !/^[0-9a-f]{64}$/.test(cursor.digest || '')) {
    const err = new Error('Cursor sequence or digest format is invalid');
    err.code = 'INVALID_CURSOR';
    throw err;
  }
}

function validateParsedTransactionEnvelope(parsed, row, context, currentSeq) {
  const { epoch, specDigest, schemaDigest, descriptors } = context;

  if (parsed.sequence !== row.sequence.toString(10) ||
      parsed.transactionId !== row.transaction_id ||
      parsed.writerId !== row.writer_id ||
      parsed.requestDigest !== row.request_digest ||
      parsed.parentDigest !== row.parent_digest ||
      parsed.digest !== row.digest) {
    const err = new Error(`Journal row column mismatch with parsed transaction JSON at sequence ${currentSeq}`);
    err.code = 'JOURNAL_ENVELOPE_MISMATCH';
    throw err;
  }

  const parsedEpoch = parsed.epoch || parsed.incarnation;
  if (parsedEpoch !== epoch || parsed.specDigest !== specDigest || parsed.schemaDigest !== schemaDigest) {
    const err = new Error(`Transaction at sequence ${currentSeq} belongs to different epoch or schema`);
    err.code = 'JOURNAL_CONTEXT_MISMATCH';
    throw err;
  }

  if (!Array.isArray(parsed.changes)) {
    const err = new Error(`Transaction at sequence ${currentSeq} has invalid changes shape`);
    err.code = 'INVALID_CHANGES_SHAPE';
    throw err;
  }
  for (const change of parsed.changes) {
    if (!change || !descriptors[change.table]) {
      const err = new Error(`Transaction change refers to unknown or unclassified table: ${change?.table}`);
      err.code = 'UNKNOWN_TABLE_CHANGE';
      throw err;
    }
    if (!change.key || typeof change.key !== 'object') {
      const err = new Error(`Transaction change key must be an object in table ${change.table}`);
      err.code = 'INVALID_KEY_SHAPE';
      throw err;
    }
    if (change.cells !== null && !Array.isArray(change.cells)) {
      const err = new Error(`Transaction change cells must be array or null in table ${change.table}`);
      err.code = 'INVALID_CELLS_SHAPE';
      throw err;
    }
  }

  if (!Array.isArray(parsed.droppedTouches)) {
    const err = new Error(`Transaction at sequence ${currentSeq} has invalid droppedTouches shape`);
    err.code = 'INVALID_DROPPED_TOUCHES_SHAPE';
    throw err;
  }
  for (const dt of parsed.droppedTouches) {
    if (typeof dt !== 'string' || !SPEC.tables[dt] || SPEC.tables[dt].action !== 'drop') {
      const err = new Error(`Transaction dropped touch must be dropped table name string: ${dt}`);
      err.code = 'INVALID_DROPPED_TOUCH';
      throw err;
    }
  }
}

module.exports = {
  tokenizeSql,
  tokenizeSqlStatements,
  splitSqlStatements,
  assertNoForbiddenPilotCommands,
  assertPilotSqlAllowed: assertNoForbiddenPilotCommands,
  wrapPreparedStatement,
  setupLedgerConnection,
  validateCursorObject,
  validateParsedTransactionEnvelope
};
