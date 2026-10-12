'use strict';

const COLUMNS = Object.freeze({
  authority_meta: 'key,value',
  authority_head: 'id,head_sha256,ordinal,fence_token,epoch,terrarium_id,cut_sha256,signed_head_json,updated_at_ms',
  authority_enrollments: 'terrarium_id,enrollment_sha256,signed_enrollment_json,allocation_record_json,epoch,db_path,db_dev,db_ino,roots_json,journal_root,seed_sha256,enrolled_at_ms',
  authority_cuts: 'cut_sha256,ordinal,terrarium_id,signed_handoff_json,head_sha256,parent_cut_sha256,committed_at_ms',
  authority_objects: 'sha256,rel_path,size,role,stored_path,retained_at_ms',
  authority_fences: 'id,fence_token,active_session_id,terrarium_id,pid,owner_boot_id,owner_start_ticks,issued_at_ms'
});

const INTEGER_COLUMNS = new Set(['authority_head.id', 'authority_head.updated_at_ms',
  'authority_enrollments.enrolled_at_ms', 'authority_cuts.committed_at_ms',
  'authority_objects.size', 'authority_objects.retained_at_ms',
  'authority_fences.id', 'authority_fences.pid', 'authority_fences.issued_at_ms']);

function expectedSql(name) {
  const columns = COLUMNS[name].split(',').map((column, index) => {
    const type = INTEGER_COLUMNS.has(`${name}.${column}`) ? 'INTEGER' : 'TEXT';
    if (index === 0) return `${column} ${type} PRIMARY KEY${column === 'id' ? ' CHECK (id = 1)' : ''}`;
    if (name === 'authority_cuts' && column === 'parent_cut_sha256') return `${column} ${type}`;
    const defaultValue = name === 'authority_fences' && column.startsWith('owner_') ? " DEFAULT ''" : '';
    return `${column} ${type} NOT NULL${defaultValue}`;
  });
  return `CREATE TABLE ${name} (${columns.join(',')})`;
}

// This private schema has no nonempty SQL string literals: normalization cannot
// change the meaning of literal data. Constraints and types remain in the check.
function normalizeSql(sql) { return sql.replace(/\s+/g, '').toLowerCase(); }

function validateAuthoritySchema(db) {
  const objects = db.prepare("SELECT name,type,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite@_%' ESCAPE '@' ORDER BY name").all();
  const expected = Object.keys(COLUMNS).sort();
  if (objects.length !== expected.length || objects.some((object, index) =>
    object.type !== 'table' || object.name !== expected[index] ||
    normalizeSql(object.sql) !== normalizeSql(expectedSql(expected[index])))) {
    throw Object.assign(new Error('Unknown or incomplete component authority schema'), { code: 'INVALID_AUTHORITY_SCHEMA' });
  }
  for (const name of expected) {
    const columns = db.prepare(`PRAGMA table_info("${name}")`).all();
    if (columns.map(column => column.name).join(',') !== COLUMNS[name]) {
      throw Object.assign(new Error('Component authority column contract changed'), { code: 'INVALID_AUTHORITY_SCHEMA' });
    }
  }
}

module.exports = { validateAuthoritySchema };
