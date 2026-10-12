'use strict';

function normalizeSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
}

function skipStringOrComment(sql, i) {
  const ch = sql[i];
  if (ch === "'" || ch === '"' || ch === '`') {
    const q = ch;
    let j = i + 1;
    while (j < sql.length) {
      if (sql[j] === q) {
        if (q === "'" && sql[j + 1] === "'") {
          j += 2;
          continue;
        }
        return j + 1;
      }
      if (sql[j] === '\\') {
        j += 2;
      } else {
        j += 1;
      }
    }
    return j;
  }
  if (ch === '-' && sql[i + 1] === '-') {
    let j = i + 2;
    while (j < sql.length && sql[j] !== '\n') j += 1;
    return j < sql.length ? j + 1 : j;
  }
  if (ch === '/' && sql[i + 1] === '*') {
    let j = i + 2;
    while (j < sql.length && !(sql[j] === '*' && sql[j + 1] === '/')) j += 1;
    return j < sql.length ? j + 2 : j;
  }
  return i;
}

function lexicalCheckCount(sql) {
  let count = 0;
  let i = 0;
  while (i < sql.length) {
    const skipped = skipStringOrComment(sql, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    if (sql.substr(i, 5).toUpperCase() === 'CHECK') {
      const before = i === 0 ? ' ' : sql[i - 1];
      if (/^[a-zA-Z0-9_]$/.test(before)) {
        i += 5;
        continue;
      }
      let j = i + 5;
      while (j < sql.length && /\s/.test(sql[j])) j += 1;
      if (sql[j] === '(') {
        count += 1;
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  return count;
}

function extractChecks(sql) {
  const checks = [];
  let i = 0;
  while (i < sql.length) {
    const skipped = skipStringOrComment(sql, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    if (sql.substr(i, 5).toUpperCase() === 'CHECK') {
      const before = i === 0 ? ' ' : sql[i - 1];
      if (/^[a-zA-Z0-9_]$/.test(before)) {
        i += 5;
        continue;
      }
      let j = i + 5;
      while (j < sql.length && /\s/.test(sql[j])) j += 1;
      if (sql[j] === '(') {
        let depth = 1;
        let k = j + 1;
        while (k < sql.length && depth > 0) {
          const s = skipStringOrComment(sql, k);
          if (s > k) {
            k = s;
            continue;
          }
          if (sql[k] === '(') depth += 1;
          else if (sql[k] === ')') depth -= 1;
          k += 1;
        }
        if (depth === 0) {
          checks.push(normalizeSql(sql.substring(i, k)));
        }
        i = k;
        continue;
      }
    }
    i += 1;
  }
  const expectedCount = lexicalCheckCount(sql);
  if (checks.length !== expectedCount) {
    throw new Error(`Lexical CHECK count (${expectedCount}) does not match parsed count (${checks.length})`);
  }
  return checks;
}

function splitTableElements(tableSql) {
  const openParen = tableSql.indexOf('(');
  const lastCloseParen = tableSql.lastIndexOf(')');
  if (openParen === -1 || lastCloseParen === -1 || lastCloseParen <= openParen) {
    throw new Error('Invalid CREATE TABLE SQL: missing parentheses');
  }
  const body = tableSql.substring(openParen + 1, lastCloseParen);

  const rawElements = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const skipped = skipStringOrComment(body, i);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    if (body[i] === '(') depth += 1;
    else if (body[i] === ')') depth -= 1;
    else if (body[i] === ',' && depth === 0) {
      rawElements.push(normalizeSql(body.substring(start, i)));
      start = i + 1;
    }
    i += 1;
  }
  if (start < body.length) {
    const last = normalizeSql(body.substring(start));
    if (last) rawElements.push(last);
  }
  return rawElements;
}

function parseTable(tableSql) {
  const norm = normalizeSql(tableSql);
  const nameMatch = norm.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)/i);
  if (!nameMatch) {
    throw new Error(`Could not parse table name from SQL: ${norm.slice(0, 50)}`);
  }
  const tableName = nameMatch[1];
  const elements = splitTableElements(norm);

  const columns = [];
  const tableChecks = [];
  const tableUniques = [];
  const tableForeignKeys = [];
  const primaryKeys = [];

  for (const el of elements) {
    if (/^CHECK\s*\(/i.test(el)) {
      tableChecks.push(el);
    } else if (/^UNIQUE\s*\(/i.test(el)) {
      tableUniques.push(el);
    } else if (/^FOREIGN\s+KEY\s*\(/i.test(el)) {
      tableForeignKeys.push(el);
    } else if (/^PRIMARY\s+KEY\s*\(/i.test(el)) {
      primaryKeys.push(el);
    } else {
      const colMatch = el.match(/^([a-zA-Z0-9_]+)\s*(.*)$/);
      if (!colMatch) {
        throw new Error(`Could not parse column in ${tableName}: ${el}`);
      }
      const colName = colMatch[1];
      const rest = colMatch[2];
      const notNull = /\bNOT\s+NULL\b/i.test(rest);
      const unique = /\bUNIQUE\b/i.test(rest) && !/\bUNIQUE\s*\(/i.test(rest);
      const primaryKey = /\bPRIMARY\s+KEY\b/i.test(rest) && !/\bPRIMARY\s+KEY\s*\(/i.test(rest);

      const refMatch = rest.match(/\bREFERENCES\s+([a-zA-Z0-9_]+)\s*\(([^)]+)\)(?:\s+(?:DEFERRABLE\s+INITIALLY\s+DEFERRED|ON\s+DELETE\s+[A-Za-z]+|ON\s+UPDATE\s+[A-Za-z]+))*/i);
      const inlineReferences = refMatch ? normalizeSql(refMatch[0]) : null;

      columns.push({
        name: colName,
        def: el,
        notNull,
        unique,
        primaryKey,
        inlineReferences
      });
    }
  }

  const allChecks = extractChecks(norm);

  return {
    tableName,
    columns,
    tableChecks,
    tableUniques,
    tableForeignKeys,
    primaryKeys,
    allChecks
  };
}

function parseIndex(indexSql) {
  const norm = normalizeSql(indexSql);
  const match = norm.match(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)\s+ON\s+([a-zA-Z0-9_]+)\s*\(([^)]+)\)(?:\s+WHERE\s+(.+))?$/i);
  if (!match) {
    throw new Error(`Could not parse index from SQL: ${norm}`);
  }
  return {
    isUnique: !!match[1],
    name: match[2],
    tableName: match[3],
    columns: match[4].split(',').map(c => c.trim()),
    where: match[5] ? match[5].trim() : null,
    sql: norm
  };
}

module.exports = {
  normalizeSql,
  skipStringOrComment,
  lexicalCheckCount,
  extractChecks,
  splitTableElements,
  parseTable,
  parseIndex
};
