'use strict';

// Pinned Better Auth 1.6.23 SQLite schema. Keep this CommonJS so the runtime adapter and the
// local-auth cleanup gate cannot drift apart.
const REQUIRED_SCHEMA = {
  user: { columns: { id: ['TEXT', 1, 1], name: ['TEXT', 1, 0], email: ['TEXT', 1, 0], emailVerified: ['INTEGER', 1, 0], image: ['TEXT', 0, 0], createdAt: ['date', 1, 0], updatedAt: ['date', 1, 0] }, unique: [['email']], indexes: [], indexNames: ['sqlite_autoindex_user_2','sqlite_autoindex_user_1'], foreignKeys: [] },
  session: { columns: { id: ['TEXT', 1, 1], expiresAt: ['date', 1, 0], token: ['TEXT', 1, 0], createdAt: ['date', 1, 0], updatedAt: ['date', 1, 0], ipAddress: ['TEXT', 0, 0], userAgent: ['TEXT', 0, 0], userId: ['TEXT', 1, 0] }, unique: [['token']], indexes: [['userId']], indexNames: ['session_userId_idx','sqlite_autoindex_session_2','sqlite_autoindex_session_1'], foreignKeys: [{ from: 'userId', table: 'user', to: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION', match: 'NONE' }] },
  account: { columns: { id: ['TEXT', 1, 1], accountId: ['TEXT', 1, 0], providerId: ['TEXT', 1, 0], userId: ['TEXT', 1, 0], accessToken: ['TEXT', 0, 0], refreshToken: ['TEXT', 0, 0], idToken: ['TEXT', 0, 0], accessTokenExpiresAt: ['date', 0, 0], refreshTokenExpiresAt: ['date', 0, 0], scope: ['TEXT', 0, 0], password: ['TEXT', 0, 0], createdAt: ['date', 1, 0], updatedAt: ['date', 1, 0] }, unique: [], indexes: [['userId']], indexNames: ['account_userId_idx','sqlite_autoindex_account_1'], foreignKeys: [{ from: 'userId', table: 'user', to: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION', match: 'NONE' }] },
  verification: { columns: { id: ['TEXT', 1, 1], identifier: ['TEXT', 1, 0], value: ['TEXT', 1, 0], expiresAt: ['date', 1, 0], createdAt: ['date', 1, 0], updatedAt: ['date', 1, 0] }, unique: [], indexes: [['identifier']], indexNames: ['verification_identifier_idx','sqlite_autoindex_verification_1'], foreignKeys: [] },
  passkey: { columns: { id: ['TEXT', 1, 1], name: ['TEXT', 0, 0], publicKey: ['TEXT', 1, 0], userId: ['TEXT', 1, 0], credentialID: ['TEXT', 1, 0], counter: ['INTEGER', 1, 0], deviceType: ['TEXT', 1, 0], backedUp: ['INTEGER', 1, 0], transports: ['TEXT', 0, 0], createdAt: ['date', 0, 0], aaguid: ['TEXT', 0, 0] }, unique: [], indexes: [['credentialID'], ['userId']], indexNames: ['passkey_credentialID_idx','passkey_userId_idx','sqlite_autoindex_passkey_1'], foreignKeys: [{ from: 'userId', table: 'user', to: 'id', onDelete: 'CASCADE', onUpdate: 'NO ACTION', match: 'NONE' }] }
};

const INVITATION_SCHEMA = {
  tt_auth_migration: ['id', 'applied_at_ms'],
  tt_auth_invitations: ['id', 'token_hash', 'recipient_email', 'role', 'issued_by_user_id',
    'lifecycle_status', 'delivery_status', 'created_at_ms', 'expires_at_ms', 'accepted_at_ms',
    'revoked_at_ms', 'superseded_at_ms'],
  tt_invited_accounts: ['id', 'invitation_id', 'email', 'role', 'status', 'created_at_ms',
    'activation_started_at_ms', 'activated_at_ms', 'local_auth_user_id'],
  tt_audit_outbox: ['id', 'event_data', 'created_at_ms']
};
const INVITATION_INDEXES = {
  tt_auth_migration: [
    { name: 'sqlite_autoindex_tt_auth_migration_1', origin: 'pk', unique: true, partial: false, columns: ['id'] }
  ],
  tt_auth_invitations: [
    { name: 'tt_auth_invitations_issuer_created', origin: 'c', unique: false, partial: false, columns: ['issued_by_user_id', 'created_at_ms'] },
    { name: 'tt_auth_invitations_expiry_state', origin: 'c', unique: false, partial: false, columns: ['expires_at_ms', 'lifecycle_status'] },
    { name: 'tt_auth_invitations_email_state', origin: 'c', unique: false, partial: false, columns: ['recipient_email', 'lifecycle_status'] },
    { name: 'sqlite_autoindex_tt_auth_invitations_2', origin: 'u', unique: true, partial: false, columns: ['token_hash'] },
    { name: 'sqlite_autoindex_tt_auth_invitations_1', origin: 'pk', unique: true, partial: false, columns: ['id'] }
  ],
  tt_invited_accounts: [
    { name: 'sqlite_autoindex_tt_invited_accounts_4', origin: 'u', unique: true, partial: false, columns: ['local_auth_user_id'] },
    { name: 'sqlite_autoindex_tt_invited_accounts_3', origin: 'u', unique: true, partial: false, columns: ['email'] },
    { name: 'sqlite_autoindex_tt_invited_accounts_2', origin: 'u', unique: true, partial: false, columns: ['invitation_id'] },
    { name: 'sqlite_autoindex_tt_invited_accounts_1', origin: 'pk', unique: true, partial: false, columns: ['id'] }
  ],
  tt_audit_outbox: []
};

function collectTableColumns(db, table) { return db.prepare(`PRAGMA table_info('${table}')`).all(); }
function collectTableIndexes(db, table) {
  return db.prepare(`PRAGMA index_list('${table}')`).all().map(index => ({ name: index.name, unique: index.unique === 1, origin: index.origin, partial: index.partial === 1,
    columns: db.prepare(`PRAGMA index_info('${index.name}')`).all().map(row => row.name) }));
}
function stripSqlComments(sql) {
  let result = ''; let quote = null;
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index]; const next = sql[index + 1];
    if (quote) {
      result += quote === "'" ? ' ' : char;
      if (char === quote && next === quote) {
        result += quote === "'" ? ' ' : next;
        index++;
      }
      else if (char === quote) quote = null;
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char; result += quote === "'" ? ' ' : char;
    }
    else if (char === '/' && next === '*') { index = sql.indexOf('*/', index + 2); if (index < 0) return result; index++; result += ' '; }
    else if (char === '-' && next === '-') { index = sql.indexOf('\n', index + 2); if (index < 0) return result; result += '\n'; }
    else result += char;
  }
  return result;
}
function collectTableForeignKeys(db, table) {
  const sql = stripSqlComments(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)?.sql || '');
  const references = /\bREFERENCES\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Z_][A-Z0-9_]*)\s*\([^)]*\)([^,]*)/gi;
  const matches = [...sql.matchAll(references)].map(item => {
    const operand = /\bMATCH\s+("[^"]*"|`[^`]*`|\[[^\]]*\]|[^\s,)]+)/i.exec(item[1]);
    return operand ? operand[1].toUpperCase() : 'NONE';
  });
  return db.prepare(`PRAGMA foreign_key_list('${table}')`).all().map((row, index) => ({
    ...row, declared_match: matches[index]
  }));
}
const sameColumns = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const sameColumnSets = (actual, expected) => actual.length === expected.length &&
  expected.every(columns => actual.some(item => sameColumns(item, columns)));
const foreignKeyShape = row => ({ from: row.from, table: row.table, to: row.to,
  onDelete: row.on_delete.toUpperCase(), onUpdate: row.on_update.toUpperCase(), match: row.declared_match });
function validateBetterAuthSchema(db, reject = message => { throw new Error(message); }) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
  const missing = Object.keys(REQUIRED_SCHEMA).filter(name => !names.includes(name));
  if (missing.length) return reject(`Auth v2 schema missing required tables (${missing.join(', ')})`);
  for (const [table, spec] of Object.entries(REQUIRED_SCHEMA)) {
    const columns = collectTableColumns(db, table); const expected = Object.keys(spec.columns);
    if (columns.length !== expected.length) return reject(`Auth v2 schema table ${table} missing column or has unexpected columns`);
    for (const column of columns) {
      const shape = spec.columns[column.name];
      if (!shape) return reject(`Auth v2 schema table ${table} has unexpected column ${column.name}`);
      if (column.type !== shape[0]) return reject(`Auth v2 schema table ${table} column ${column.name} has wrong type`);
      if (column.notnull !== shape[1]) return reject(`Auth v2 schema table ${table} column ${column.name} must be NOT NULL`);
      if (column.pk !== shape[2]) return reject(`Auth v2 schema table ${table} column ${column.name} must be PRIMARY KEY`);
    }
    const indexes = collectTableIndexes(db, table);
    const unique = indexes.filter(index => index.unique && index.origin === 'u' && !index.partial).map(index => index.columns);
    const regular = indexes.filter(index => index.origin === 'c' && !index.unique && !index.partial).map(index => index.columns);
    if (spec.unique.some(columns => !unique.some(item => sameColumns(item, columns)))) {
      return reject(`Auth v2 schema table ${table} missing unique constraint`);
    }
    if (!sameColumnSets(unique, spec.unique)) return reject(`Auth v2 schema table ${table} has invalid unique constraints`);
    if (spec.indexes.some(columns => !regular.some(item => sameColumns(item, columns)))) {
      return reject(`Auth v2 schema table ${table} missing index`);
    }
    if (!sameColumnSets(regular, spec.indexes)) return reject(`Auth v2 schema table ${table} has invalid indexes`);
    const pkColumns = Object.entries(spec.columns).filter(([, shape]) => shape[2] === 1).map(([name]) => name);
    const uniqueNames = spec.indexNames.filter(name => name.startsWith(`sqlite_autoindex_${table}_`) && !name.endsWith('_1'));
    const regularNames = spec.indexNames.filter(name => !name.startsWith('sqlite_autoindex_'));
    const pkName = spec.indexNames.find(name => name === `sqlite_autoindex_${table}_1`);
    const expectedIndexShapes = [
      ...spec.unique.map((columns, index) => ({ name: uniqueNames[index], origin: 'u', unique: true, partial: false, columns })),
      ...spec.indexes.map((columns, index) => ({ name: regularNames[index], origin: 'c', unique: false, partial: false, columns })),
      { name: pkName, origin: 'pk', unique: true, partial: false, columns: pkColumns }
    ];
    const actualIndexShapes = indexes.map(({ name, origin, unique: isUnique, partial, columns }) =>
      ({ name, origin, unique: isUnique, partial, columns }));
    const order = values => values.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (JSON.stringify(order(actualIndexShapes)) !== JSON.stringify(order(expectedIndexShapes))) {
      return reject(`Auth v2 schema table ${table} has unexpected index shape`);
    }
    const actualForeignKeys = collectTableForeignKeys(db, table).map(foreignKeyShape);
    if (spec.foreignKeys.some(expected => !actualForeignKeys.some(actual => JSON.stringify(actual) === JSON.stringify(expected)))) {
      return reject(`Auth v2 schema table ${table} missing foreign key`);
    }
    if (JSON.stringify(actualForeignKeys) !== JSON.stringify(spec.foreignKeys)) {
      return reject(`Auth v2 schema table ${table} has invalid foreign keys`);
    }
  }
}

function validateInvitationOnlySchema(db, reject = message => { throw new Error(message); }) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map(row => row.name).filter(name => !name.startsWith('sqlite_'));
  const expectedNames = Object.keys(INVITATION_SCHEMA);
  if (names.length !== expectedNames.length || expectedNames.some(name => !names.includes(name))) {
    return reject('Auth database is neither a complete Better Auth schema nor the invitation-only schema');
  }
  for (const [table, expectedColumns] of Object.entries(INVITATION_SCHEMA)) {
    const columns = collectTableColumns(db, table).map(column => column.name);
    if (JSON.stringify(columns) !== JSON.stringify(expectedColumns)) {
      return reject(`Invitation schema table ${table} has an invalid column shape`);
    }
  }
  const order = values => values.sort((a, b) => a.name.localeCompare(b.name));
  for (const [table, expectedIndexes] of Object.entries(INVITATION_INDEXES)) {
    const actualIndexes = collectTableIndexes(db, table)
      .map(({ name, origin, unique, partial, columns }) => ({ name, origin, unique, partial, columns }));
    if (JSON.stringify(order(actualIndexes)) !== JSON.stringify(order([...expectedIndexes]))) {
      return reject(`Invitation schema table ${table} has an invalid index shape`);
    }
  }
  const invitationFks = collectTableForeignKeys(db, 'tt_invited_accounts');
  const invitationFk = invitationFks.some(row => row.from === 'invitation_id' &&
    row.table === 'tt_auth_invitations' && row.to === 'id' &&
    row.on_delete.toUpperCase() === 'NO ACTION' && row.on_update.toUpperCase() === 'NO ACTION' &&
    row.declared_match === 'NONE');
  if (!invitationFk || invitationFks.length !== 1) {
    return reject('Invitation schema has an invalid account invitation foreign key');
  }
  const markers = new Set(db.prepare('SELECT id FROM tt_auth_migration').all().map(row => row.id));
  for (const marker of ['invitation_objects_v1', 'audit_outbox_v1', 'invited_account_activation_v1']) {
    if (!markers.has(marker)) return reject(`Invitation schema is missing migration marker ${marker}`);
  }
  if (markers.size !== 3) return reject('Invitation schema has unexpected migration markers');
}

module.exports = { REQUIRED_SCHEMA, validateBetterAuthSchema, validateInvitationOnlySchema };
