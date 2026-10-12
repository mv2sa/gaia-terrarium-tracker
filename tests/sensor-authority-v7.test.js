'use strict';

const Database = require('better-sqlite3');
const { V6_SCHEMA, V7_SCHEMA, classifySchemaState, ensureCurrentSchema, validateSchema } = require('../lib/sensor-authority-schema');

const hex = character => character.repeat(64);
const reject = message => { throw new Error(message); };

function v6Database() {
  const db = new Database(':memory:');
  db.exec(V6_SCHEMA); db.pragma('user_version = 6');
  db.prepare("INSERT INTO sensor_writer_coordinator VALUES (1,'operation','bw07-pr3b-importer','import','all','held',1,2,NULL)").run();
  db.prepare("INSERT INTO sensor_node_credentials VALUES ('credential','node','active',1,NULL)").run();
  db.prepare("INSERT INTO sensor_activation_authorizations VALUES ('activation','node',9999999999,'{}',?,?, 'credential',1)").run(hex('c'),hex('e'));
  db.prepare("INSERT INTO sensor_activation_transitions VALUES ('activation','node',?,1,1,'receipt',?,?, 'credential',2)").run(hex('c'),hex('d'),hex('e'));
  const insert = db.prepare(`INSERT INTO sensor_migration_checkpoints VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const common = [hex('1'),hex('2'),hex('3'),'terra-pi','America/Los_Angeles','ambiguous-reject_nonexistent-reject',hex('4'),hex('5'),hex('6'),hex('7'),hex('8'),hex('9'),1,0,hex('a'),0,hex('b'),1];
  insert.run('operation','premap-retired',null,'prefence_rehearsal',...common,null,'activation',hex('c'),null,null,1);
  insert.run('operation','epoch-transitioned','premap-retired','prefence_rehearsal',...common,null,'activation',hex('c'),hex('d'),null,2);
  insert.run('operation','pre-apply','epoch-transitioned','postfence_final',...common,500,'activation',hex('c'),hex('d'),null,3);
  return db;
}

test('creates exact v7 with widened chunk evidence and append-only mapped baseline', () => {
  const db = new Database(':memory:'); ensureCurrentSchema(db, reject);
  expect(db.pragma('user_version', { simple: true })).toBe(7);
  expect(classifySchemaState(db, reject)).toBe('v7'); validateSchema(db, V7_SCHEMA, reject);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sensor_migration_mapped_baseline'").get()).toBeTruthy();
  db.close();
});

test('migrates held v6 pre-apply state to v7 without changing it', () => {
  const db = v6Database(); const coordinator = db.prepare('SELECT * FROM sensor_writer_coordinator').get(); const checkpoint = db.prepare('SELECT * FROM sensor_migration_checkpoints').get();
  ensureCurrentSchema(db, reject);
  expect(classifySchemaState(db, reject)).toBe('v7');
  expect(db.prepare('SELECT * FROM sensor_writer_coordinator').get()).toEqual(coordinator);
  expect(db.prepare('SELECT * FROM sensor_migration_checkpoints').get()).toEqual(checkpoint);
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_migration_chunk_checkpoints').get().count).toBe(0);
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_migration_lineage').get().count).toBe(0);
  expect(db.prepare('SELECT COUNT(*) count FROM sensor_migration_mapped_baseline').get().count).toBe(0);
  db.close();
});

test('uses the default migration hook and reports injected migration phases', () => {
  const fresh = new Database(':memory:');
  expect(() => ensureCurrentSchema(fresh, reject)).not.toThrow();
  fresh.close();

  const db = v6Database();
  const phases = [];
  ensureCurrentSchema(db, reject, phase => phases.push(phase));
  expect(phases).toEqual(['v7-locked', 'v7-created', 'v7-before-commit', 'v7-after-commit']);
  db.close();
});

test('enforces mapped baseline identity, action, hashes, uniqueness, and append-only rules', () => {
  const db = v6Database(); ensureCurrentSchema(db, reject);
  const insert = db.prepare('INSERT INTO sensor_migration_mapped_baseline VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const row = ['operation','pre-apply',hex('1'),'producer','generation',1,hex('2'),'reading','compare_existing',hex('2'),hex('3'),hex('7')];
  insert.run(...row);
  expect(() => insert.run(...row.map((value,index)=>index===2?hex('6'):value))).toThrow();
  expect(() => insert.run('operation','pre-apply',hex('7'),'producer2','generation2',2,hex('2'),'reading','wrong',hex('2'),hex('3'),hex('7'))).toThrow();
  expect(() => insert.run('missing','pre-apply',hex('8'),'producer2','generation2',2,hex('2'),'reading','insert_missing',hex('2'),hex('3'),hex('7'))).toThrow();
  expect(() => insert.run('operation','pre-apply',hex('8'),'producer2','generation2',2,hex('2'),'reading','insert_missing',hex('9'),hex('3'),hex('7'))).toThrow();
  expect(() => db.prepare('UPDATE sensor_migration_mapped_baseline SET action=?').run('insert_missing')).toThrow('append-only');
  expect(() => db.prepare('DELETE FROM sensor_migration_mapped_baseline').run()).toThrow('append-only');
  db.close();
});

test('v7 chunk count permits mapped inserts but rejects counts outside entry bounds', () => {
  const db = v6Database(); ensureCurrentSchema(db, reject);
  const insert = db.prepare('INSERT INTO sensor_migration_chunk_checkpoints VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const base = ['operation','pre-apply',1,0,2,hex('1'),hex('2'),3,1,2,3,3,hex('3'),4];
  insert.run(...base);
  expect(() => db.prepare('UPDATE sensor_migration_chunk_checkpoints SET inserted_event_count=2').run()).toThrow('append-only');
  expect(() => insert.run(...base.map((value,index)=>index===2?2:index===3?3:index===4?5:index===10?0:value))).toThrow();
  db.close();
});

test.each(['v7-created','v7-before-commit'])('rolls v7 migration back to exact v6 at %s', point => {
  const db = v6Database(); const before = db.prepare('SELECT * FROM sensor_migration_checkpoints').get();
  expect(() => ensureCurrentSchema(db, reject, current => { if (current === point) throw new Error('injected'); })).toThrow('injected');
  expect(classifySchemaState(db, reject)).toBe('v6'); expect(db.prepare('SELECT * FROM sensor_migration_checkpoints').get()).toEqual(before);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sensor_migration_mapped_baseline'").get()).toBeUndefined();
  db.close();
});

test('rethrows an after-commit migration failure without rollback and restores pragmas', () => {
  const db = v6Database();
  const sentinel = new Error('v7-after-commit sentinel');
  let thrown;
  try {
    ensureCurrentSchema(db, reject, point => {
      if (point === 'v7-after-commit') throw sentinel;
    });
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(sentinel);
  expect(db.pragma('user_version', { simple: true })).toBe(7);
  expect(classifySchemaState(db, reject)).toBe('v7');
  validateSchema(db, V7_SCHEMA, reject);
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(db.pragma('legacy_alter_table', { simple: true })).toBe(0);
  db.close();
});
