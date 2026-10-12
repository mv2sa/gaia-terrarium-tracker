'use strict';

const { REQUIRED_SCHEMA, validateBetterAuthSchema } = require('../lib/auth-v2/auth-schema');

function schemaDb(mutate = () => {}) {
  const columns = {}; const indexes = {}; const foreignKeys = {};
  for (const [table, spec] of Object.entries(REQUIRED_SCHEMA)) {
    columns[table] = Object.entries(spec.columns).map(([name, shape], index) => ({
      cid: index, name, type: shape[0], notnull: shape[1], dflt_value: null, pk: shape[2]
    }));
    indexes[table] = [];
    const uniqueNames = spec.indexNames.filter(name => name.startsWith(`sqlite_autoindex_${table}_`) && !name.endsWith('_1'));
    const regularNames = spec.indexNames.filter(name => !name.startsWith('sqlite_autoindex_'));
    spec.unique.forEach((names, index) => indexes[table].push({ name: uniqueNames[index], unique: 1, origin: 'u', partial: 0, columns: [...names] }));
    spec.indexes.forEach((names, index) => indexes[table].push({ name: regularNames[index], unique: 0, origin: 'c', partial: 0, columns: [...names] }));
    const pk = Object.entries(spec.columns).filter(([, shape]) => shape[2] === 1).map(([name]) => name);
    if (pk.length) indexes[table].push({ name: `sqlite_autoindex_${table}_1`, unique: 1, origin: 'pk', partial: 0, columns: pk });
    foreignKeys[table] = spec.foreignKeys.map(item => ({ from: item.from, table: item.table, to: item.to,
      on_delete: item.onDelete, on_update: item.onUpdate, match: 'NONE' }));
  }
  const tableSql = Object.fromEntries(Object.entries(foreignKeys).map(([table, items]) => [table,
    items.map(item => `FOREIGN KEY(${item.from}) REFERENCES ${item.table}(${item.to}) ON DELETE ${item.on_delete} ON UPDATE ${item.on_update}${item.match !== 'NONE' ? ` MATCH ${item.match}` : ''}`).join(',')]));
  const data = { tables: Object.keys(REQUIRED_SCHEMA), columns, indexes, foreignKeys, tableSql };
  mutate(data);
  return { prepare(sql) {
    if (sql.includes("SELECT sql FROM sqlite_master")) return { get: table => ({ sql: data.tableSql[table] }) };
    if (sql.includes('sqlite_master')) return { all: () => data.tables.map(name => ({ name })) };
    const table = /table_info\('([^']+)'\)/.exec(sql)?.[1];
    if (table) return { all: () => data.columns[table] };
    const indexTable = /index_list\('([^']+)'\)/.exec(sql)?.[1];
    if (indexTable) return { all: () => data.indexes[indexTable].map(({ columns: _columns, ...item }) => item) };
    const indexName = /index_info\('([^']+)'\)/.exec(sql)?.[1];
    if (indexName) return { all: () => Object.values(data.indexes).flat().find(item => item.name === indexName).columns.map(name => ({ name })) };
    const fkTable = /foreign_key_list\('([^']+)'\)/.exec(sql)?.[1];
    if (fkTable) return { all: () => data.foreignKeys[fkTable] };
    throw new Error(`Unexpected SQL: ${sql}`);
  } };
}

test('shared Better Auth validator accepts the complete pinned schema', () => {
  expect(() => validateBetterAuthSchema(schemaDb())).not.toThrow();
});

test('SQL comment stripping ignores comments but preserves quoted comment markers', () => {
  expect(() => validateBetterAuthSchema(schemaDb(data => {
    data.tableSql.session = `CHECK('it''s -- MATCH FULL'), /* MATCH FULL */\n-- MATCH FULL\n${data.tableSql.session}`;
  }))).not.toThrow();
  expect(() => validateBetterAuthSchema(schemaDb(data => { data.tableSql.session = '/* unterminated'; }))).toThrow();
  expect(() => validateBetterAuthSchema(schemaDb(data => { data.tableSql.session = '-- unterminated'; }))).toThrow();
});

test.each([
  ['unexpected column count', data => data.columns.user.push({ name: 'extra', type: 'TEXT', notnull: 0, pk: 0 })],
  ['unexpected column name', data => { data.columns.user[0].name = 'other'; }],
  ['wrong type', data => { data.columns.user[0].type = 'INTEGER'; }],
  ['wrong nullability', data => { data.columns.user[0].notnull = 0; }],
  ['wrong primary key', data => { data.columns.user[0].pk = 0; }],
  ['missing unique', data => { data.indexes.user = []; }],
  ['extra unique', data => { data.indexes.user.push({ name: 'extra_unique', unique: 1, origin: 'u', columns: ['name'] }); }],
  ['missing index', data => { data.indexes.session = data.indexes.session.filter(item => item.origin !== 'c'); }],
  ['unique regular index drift', data => { data.indexes.session.find(item => item.origin === 'c').unique = 1; }],
  ['partial regular index drift', data => { data.indexes.session.find(item => item.origin === 'c').partial = 1; }],
  ['custom unique index', data => { data.indexes.user.push({ name: 'user_name_extra', unique: 1, origin: 'c', partial: 0, columns: ['name'] }); }],
  ['renamed required index', data => { data.indexes.session.find(item => item.origin === 'c').name = 'renamed_userId'; }],
  ['expression column added', data => { data.indexes.session.find(item => item.origin === 'c').columns.push(null); }],
  ['swapped required names', data => {
    const userId = data.indexes.passkey.find(item => item.columns[0] === 'userId');
    const credential = data.indexes.passkey.find(item => item.columns[0] === 'credentialID');
    [userId.name, credential.name] = [credential.name, userId.name];
  }],
  ['extra index', data => { data.indexes.session.push({ name: 'extra_index', unique: 0, origin: 'c', columns: ['token'] }); }],
  ['missing foreign key', data => { data.foreignKeys.session = []; }],
  ['extra foreign key', data => { data.foreignKeys.session.push({ from: 'id', table: 'user', to: 'id', on_delete: 'CASCADE', on_update: 'NO ACTION', match: 'NONE' }); }],
  ['foreign key without cascade', data => { delete data.foreignKeys.session[0].on_delete; }],
  ['foreign key update cascade', data => { data.foreignKeys.session[0].on_update = 'CASCADE'; }],
  ['foreign key match drift', data => { data.tableSql.session += ' MATCH FULL'; }]
])('shared Better Auth validator rejects %s', (_name, mutate) => {
  expect(() => validateBetterAuthSchema(schemaDb(mutate))).toThrow();
});
