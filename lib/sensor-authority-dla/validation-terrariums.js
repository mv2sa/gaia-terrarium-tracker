'use strict';

const { createGenericValidationError } = require('./errors');
const { SPEC } = require('./source-spec');

function deriveTerrariumColumns() {
  const columns = [];
  for (const [tableName, tableSpec] of Object.entries(SPEC.tables)) {
    if (tableSpec.action !== 'include') continue;
    for (const [colName, colDef] of Object.entries(tableSpec.columns)) {
      if (colDef.action === 'drop') continue;
      if (colName.includes('terrarium')) {
        columns.push({ table: tableName, col: colName });
      }
    }
  }
  return Object.freeze(columns);
}

const TERRARIUM_COLUMNS = deriveTerrariumColumns();

function checkKnownTerrariums(db, knownTerrariums) {
  if (knownTerrariums === undefined || knownTerrariums === null) {
    throw createGenericValidationError({
      check: 'known_terrariums',
      table: null,
      message: 'knownTerrariums option is mandatory'
    });
  }

  if (typeof knownTerrariums !== 'object' || typeof knownTerrariums[Symbol.iterator] !== 'function') {
    throw createGenericValidationError({
      check: 'known_terrariums',
      table: null,
      message: 'knownTerrariums must be an iterable collection'
    });
  }

  const set = knownTerrariums instanceof Set ? knownTerrariums : new Set(knownTerrariums);

  for (const { table, col } of TERRARIUM_COLUMNS) {
    const stmt = db.prepare(`SELECT DISTINCT ${col} AS t_id FROM ${table} WHERE ${col} IS NOT NULL`).safeIntegers(true);
    for (const row of stmt.iterate()) {
      if (!set.has(row.t_id)) {
        throw createGenericValidationError({
          check: 'known_terrariums',
          table,
          message: `Unknown terrarium ID found in ${table}`,
          ids: { terrariumId: row.t_id }
        });
      }
    }
  }
}

module.exports = {
  TERRARIUM_COLUMNS,
  deriveTerrariumColumns,
  checkKnownTerrariums
};
