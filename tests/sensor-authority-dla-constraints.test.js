'use strict';

const {
  normalizeSql,
  skipStringOrComment,
  lexicalCheckCount,
  extractChecks,
  splitTableElements,
  parseTable,
  parseIndex
} = require('../lib/sensor-authority-dla/schema-constraint-parser');
const {
  DROPPED_CONSTRAINTS_ALLOWLIST,
  REWRITTEN_CHECKS_MAP,
  DROPPED_TABLES_SET,
  DROPPED_INDEXES_ALLOWLIST,
  DROPPED_COLUMNS_BY_TABLE,
  validateAllowlist,
  getStatement,
  hasStatement,
  auditConstraintParity
} = require('../lib/sensor-authority-dla/schema-constraints');
const {
  DLA_TABLE_STATEMENTS,
  DLA_INDEX_STATEMENTS,
  EXPECTED_DLA_OBJECTS
} = require('../lib/sensor-authority-dla/schema-ddl');
const { expectedV10Objects } = require('../lib/sensor-authority-schema-v10');

describe('sensor-authority-dla-constraints', () => {
  const v10Objects = expectedV10Objects();

  describe('schema-constraint-parser unit tests', () => {
    test('normalizeSql handles falsy, untrimmed, multi-space, and semicolon ending strings', () => {
      expect(normalizeSql(null)).toBe('');
      expect(normalizeSql(undefined)).toBe('');
      expect(normalizeSql('')).toBe('');
      expect(normalizeSql('  SELECT   *   FROM   t ;  ')).toBe('SELECT * FROM t');
    });

    test('skipStringOrComment parses single quotes, escaped quotes, double quotes, backticks, and comments', () => {
      // Non-quote, non-comment
      expect(skipStringOrComment('ABC', 0)).toBe(0);

      // Single-quoted string with escaped quote
      const s1 = "'test ''quoted'' str' trailing";
      const end1 = skipStringOrComment(s1, 0);
      expect(s1.slice(0, end1)).toBe("'test ''quoted'' str'");

      // Single-quoted with backslash escape
      const s1b = "'escape\\'quote' rest";
      const end1b = skipStringOrComment(s1b, 0);
      expect(s1b.slice(0, end1b)).toBe("'escape\\'quote'");

      // Double-quoted identifier
      const s2 = '"double \\"quoted\\"" rest';
      const end2 = skipStringOrComment(s2, 0);
      expect(s2.slice(0, end2)).toBe('"double \\"quoted\\""');

      // Backtick identifier
      const s3 = '`backtick identifier` rest';
      const end3 = skipStringOrComment(s3, 0);
      expect(s3.slice(0, end3)).toBe('`backtick identifier`');

      // Line comment with newline and without newline (EOF)
      const s4 = '-- line comment\nSELECT';
      const end4 = skipStringOrComment(s4, 0);
      expect(end4).toBe(16);
      const s4b = '-- eof comment';
      const end4b = skipStringOrComment(s4b, 0);
      expect(end4b).toBe(s4b.length);

      // Block comment
      const s5 = '/* block comment */ SELECT';
      const end5 = skipStringOrComment(s5, 0);
      expect(end5).toBe(19);
      const s5b = '/* unclosed block';
      const end5b = skipStringOrComment(s5b, 0);
      expect(end5b).toBe(s5b.length);
    });

    test('lexicalCheckCount accurately counts tokens honoring word boundaries and comments', () => {
      expect(lexicalCheckCount('CREATE TABLE t (x INT CHECK(x > 0), y TEXT CHECK (length(y) = 2))')).toBe(2);
      expect(lexicalCheckCount('CREATE TABLE t (x INT MYCHECK(x > 0))')).toBe(0);
      expect(lexicalCheckCount('CREATE TABLE t (x TEXT CHECK) -- no paren')).toBe(0);
      expect(lexicalCheckCount("CREATE TABLE t (x TEXT CHECK('not a check ('))")).toBe(1);
      expect(lexicalCheckCount("CREATE TABLE t (x TEXT, -- CHECK(ignored)\ny INT CHECK(y>0))")).toBe(1);
      expect(lexicalCheckCount('/* CHECK(ignored) */ CREATE TABLE t (x INT CHECK(x=1))')).toBe(1);
    });

    test('extractChecks extracts nested brackets and parentheses within string literals', () => {
      expect(lexicalCheckCount('CHECK(x>0)')).toBe(1);
      expect(extractChecks('CHECK(x>0)')).toEqual(['CHECK(x>0)']);
      expect(extractChecks('CREATE TABLE t (x INT CHECK (x > 0))')).toEqual(['CHECK (x > 0)']);

      const sql = "CREATE TABLE t (x TEXT CHECK(x NOT GLOB '*[()]*(foo)*' AND (length(x) > 2 OR (length(x) = 1 AND x != 'a'))))";
      const checks = extractChecks(sql);
      expect(checks.length).toBe(1);
      expect(checks[0]).toBe("CHECK(x NOT GLOB '*[()]*(foo)*' AND (length(x) > 2 OR (length(x) = 1 AND x != 'a')))");
    });

    test('extractChecks throws on lexical count mismatch or unbalanced tokens', () => {
      // Unclosed parenthesis causes lexical count (1) != extracted count (0)
      const brokenSql = 'CREATE TABLE t (x INT CHECK(x > 0';
      expect(() => extractChecks(brokenSql)).toThrow(/Lexical CHECK count \(1\) does not match parsed count \(0\)/);
    });

    test('splitTableElements throws on missing or invalid parentheses and handles trailing commas and spaces', () => {
      expect(() => splitTableElements('CREATE TABLE')).toThrow(/missing parentheses/);
      expect(() => splitTableElements('CREATE TABLE t )(')).toThrow(/missing parentheses/);
      expect(splitTableElements('CREATE TABLE t (x INT,)')).toEqual(['x INT']);
      expect(splitTableElements('CREATE TABLE t (x INT,   )')).toEqual(['x INT']);
      expect(() => splitTableElements('CREATE TABLE t (x INT, y TEXT)')).not.toThrow();
    });

    test('parseTable rejects invalid SQL and extracts column metadata and table constraints', () => {
      expect(() => parseTable('SELECT 1')).toThrow(/Could not parse table name/);

      const tableSql = `CREATE TABLE IF NOT EXISTS test_tbl (
        id TEXT PRIMARY KEY,
        num INTEGER NOT NULL UNIQUE CHECK(num > 0),
        parent_id TEXT REFERENCES parent_tbl(id) ON DELETE CASCADE,
        UNIQUE(id, parent_id),
        FOREIGN KEY(parent_id) REFERENCES parent_tbl(id),
        PRIMARY KEY(id, num),
        CHECK(num < 100)
      )`;
      const parsed = parseTable(tableSql);
      expect(parsed.tableName).toBe('test_tbl');
      expect(parsed.columns.length).toBe(3);
      expect(parsed.columns[0]).toMatchObject({ name: 'id', primaryKey: true });
      expect(parsed.columns[1]).toMatchObject({ name: 'num', notNull: true, unique: true });
      expect(parsed.columns[2].inlineReferences).toBe('REFERENCES parent_tbl(id) ON DELETE CASCADE');
      expect(parsed.tableChecks.length).toBe(1);
      expect(parsed.tableUniques.length).toBe(1);
      expect(parsed.tableForeignKeys.length).toBe(1);
      expect(parsed.primaryKeys.length).toBe(1);
      expect(parsed.allChecks.length).toBe(2);
    });

    test('parseIndex extracts unique flag, name, table, columns, and WHERE clause', () => {
      expect(() => parseIndex('NOT AN INDEX')).toThrow(/Could not parse index from SQL/);

      const idx1 = parseIndex("CREATE UNIQUE INDEX idx_test ON test_tbl(col1, col2) WHERE col1 = 'active'");
      expect(idx1.isUnique).toBe(true);
      expect(idx1.name).toBe('idx_test');
      expect(idx1.tableName).toBe('test_tbl');
      expect(idx1.columns).toEqual(['col1', 'col2']);
      expect(idx1.where).toBe("col1 = 'active'");

      const idx2 = parseIndex('CREATE INDEX idx_simple ON test_tbl(col1)');
      expect(idx2.isUnique).toBe(false);
      expect(idx2.where).toBeNull();
    });
  });

  describe('parsed CHECK count equals lexical CHECK token count per source table', () => {
    test('all 47 V10 tables have parsed CHECK count matching lexical CHECK token count', () => {
      let totalV10Checked = 0;
      for (const [name, sql] of v10Objects) {
        if (!sql.startsWith('CREATE TABLE')) continue;
        const checks = extractChecks(sql);
        const lexCount = lexicalCheckCount(sql);
        expect(checks.length).toBe(lexCount);
        totalV10Checked += 1;
      }
      expect(totalV10Checked).toBe(47);
    });

    test('all 41 DLA tables have parsed CHECK count matching lexical CHECK token count', () => {
      let totalDlaChecked = 0;
      for (const [name, sql] of Object.entries(DLA_TABLE_STATEMENTS)) {
        const checks = extractChecks(sql);
        const lexCount = lexicalCheckCount(sql);
        expect(checks.length).toBe(lexCount);
        totalDlaChecked += 1;
      }
      expect(totalDlaChecked).toBe(41);
    });
  });

  describe('source CHECK token inventory and allowlist accounting', () => {
    test('exact source CHECK token inventory accounts for all 217 V10 checks', () => {
      let v10TotalChecks = 0;
      let droppedTableChecks = 0;
      let retainedTableChecks = 0;

      for (const [name, sql] of v10Objects) {
        if (!sql.startsWith('CREATE TABLE')) continue;
        const count = lexicalCheckCount(sql);
        v10TotalChecks += count;
        if (DROPPED_TABLES_SET.has(name)) {
          droppedTableChecks += count;
        } else {
          retainedTableChecks += count;
        }
      }

      expect(v10TotalChecks).toBe(217);
      expect(droppedTableChecks).toBe(5);
      expect(retainedTableChecks).toBe(212);

      // In retained tables:
      // 14 dropped checks (exact allowlist entries)
      // 1 rewritten check (sensor_assignment_operations phase check)
      // 197 verbatim checks
      // Total retained in DLA: 197 + 1 = 198
      const droppedChecksInAllowlist = DROPPED_CONSTRAINTS_ALLOWLIST.filter(
        e => e.constraintType === 'CHECK'
      );
      expect(droppedChecksInAllowlist.length).toBe(14);

      let totalDlaChecks = 0;
      for (const [, sql] of Object.entries(DLA_TABLE_STATEMENTS)) {
        totalDlaChecks += lexicalCheckCount(sql);
      }
      expect(totalDlaChecks).toBe(198);
      expect(retainedTableChecks - droppedChecksInAllowlist.length).toBe(totalDlaChecks);
    });

    test('all allowlist exemptions are tied to genuinely dropped columns or tables absent from DLA', () => {
      for (const entry of DROPPED_CONSTRAINTS_ALLOWLIST) {
        if (entry.constraintType === 'ALL' || entry.constraintType === 'INDEX') {
          expect(DROPPED_TABLES_SET.has(entry.table)).toBe(true);
          expect(DLA_TABLE_STATEMENTS[entry.table]).toBeUndefined();
        } else {
          expect(DLA_TABLE_STATEMENTS[entry.table]).toBeDefined();
          const dlaSql = DLA_TABLE_STATEMENTS[entry.table];
          const colPattern = new RegExp(`\\b${entry.droppedColumnOrTable}\\b`);
          expect(colPattern.test(dlaSql)).toBe(false);
          expect(DROPPED_COLUMNS_BY_TABLE[entry.table]).toContain(entry.droppedColumnOrTable);
        }
      }
    });

    test('explicit operations phase CHECK rewrite removes ONLY dropped credential predicates', () => {
      const rewrite = REWRITTEN_CHECKS_MAP.sensor_assignment_operations;
      expect(rewrite).toBeDefined();

      const sourceSql = rewrite.source;
      const dlaSql = rewrite.dla;

      for (const pred of rewrite.removedPredicates) {
        expect(sourceSql.includes(pred)).toBe(true);
        expect(dlaSql.includes(pred)).toBe(false);
      }

      // Check all non-credential phase predicates are strictly preserved
      const nonCredentialPredicates = [
        "phase='requested'",
        "phase='published'",
        "phase='acknowledged'",
        "phase='switched'",
        "phase='committed'",
        "phase='cancelled'",
        'published_at_ms IS NULL',
        'published_at_ms IS NOT NULL',
        'acknowledged_at_ms IS NULL',
        'acknowledged_at_ms IS NOT NULL',
        'switched_at_ms IS NULL',
        'switched_at_ms IS NOT NULL',
        'committed_at_ms IS NULL',
        'committed_at_ms IS NOT NULL',
        'cancelled_at_ms IS NULL',
        'cancelled_at_ms IS NOT NULL'
      ];
      for (const pred of nonCredentialPredicates) {
        expect(dlaSql.includes(pred)).toBe(true);
      }
    });
  });

  describe('auditConstraintParity golden execution and interface flexibility', () => {
    test('passes on expectedV10Objects with DLA_TABLE_STATEMENTS and default indexes', () => {
      const result = auditConstraintParity(v10Objects, DLA_TABLE_STATEMENTS);
      expect(result.parity).toBe(true);
      expect(result.totalV10Checks).toBe(212);
      expect(result.totalRetainedChecks).toBe(198);
      expect(result.droppedChecksCount).toBe(14);
      expect(result.totalRetainedTables).toBe(41);
      expect(result.totalDroppedTables).toBe(6);
      expect(result.totalRetainedUniqueIndexes).toBe(13);
      expect(result.totalDroppedUniqueIndexes).toBe(2);
    });

    test('passes when dlaStatements is an object or Map containing both tables and indexes', () => {
      const combinedMap = new Map();
      for (const [k, v] of Object.entries(DLA_TABLE_STATEMENTS)) combinedMap.set(k, v);
      for (const [k, v] of Object.entries(DLA_INDEX_STATEMENTS)) combinedMap.set(k, v);

      const result1 = auditConstraintParity(v10Objects, combinedMap);
      expect(result1.parity).toBe(true);

      const combinedObj = { ...DLA_TABLE_STATEMENTS, ...DLA_INDEX_STATEMENTS };
      const result2 = auditConstraintParity(v10Objects, combinedObj);
      expect(result2.parity).toBe(true);
    });

    test('passes when v10Objects is a plain object or dlaIndexStatements is passed explicitly', () => {
      const v10Obj = Object.fromEntries(v10Objects);
      const result = auditConstraintParity(v10Obj, DLA_TABLE_STATEMENTS, DLA_INDEX_STATEMENTS);
      expect(result.parity).toBe(true);
    });
  });

  describe('acceptance attacks and parity failure modes', () => {
    test('invalid input arguments throw', () => {
      expect(() => auditConstraintParity(null, DLA_TABLE_STATEMENTS)).toThrow(/v10Objects must be an object or Map/);
      expect(() => auditConstraintParity('not-an-object', DLA_TABLE_STATEMENTS)).toThrow(/v10Objects must be an object or Map/);
      expect(() => auditConstraintParity(v10Objects, null)).toThrow(/dlaStatements must be an object or Map/);
      expect(() => auditConstraintParity(v10Objects, 'not-an-object')).toThrow(/dlaStatements must be an object or Map/);
    });

    test('attack: delete rewritten operations phase CHECK fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      const rewrite = REWRITTEN_CHECKS_MAP.sensor_assignment_operations;
      tampered.sensor_assignment_operations = tampered.sensor_assignment_operations.replace(rewrite.dla, '');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Rewritten CHECK constraint missing or invalid in sensor_assignment_operations/
      );
    });

    test('attack: alter rewritten operations phase CHECK fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      const rewrite = REWRITTEN_CHECKS_MAP.sensor_assignment_operations;
      tampered.sensor_assignment_operations = tampered.sensor_assignment_operations.replace(
        rewrite.dla,
        "CHECK(phase IN ('requested','published','acknowledged','switched','committed','cancelled'))"
      );
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Rewritten CHECK constraint missing or invalid in sensor_assignment_operations/
      );
    });

    test('attack: delete nested entries CHECK in sensor_assignment_entries fails audit', () => {
      const tampered1 = { ...DLA_TABLE_STATEMENTS };
      const check1 = 'CHECK((old_producer_id IS NULL)=(old_generation_id IS NULL AND old_fence IS NULL AND old_purpose IS NULL AND old_config_revision_id IS NULL AND old_config_hash IS NULL AND old_calibration_revision_id IS NULL AND old_calibration_hash IS NULL))';
      tampered1.sensor_assignment_entries = tampered1.sensor_assignment_entries.replace(`, ${check1}`, '');
      expect(() => auditConstraintParity(v10Objects, tampered1)).toThrow(
        /Unaccounted dropped CHECK constraint in sensor_assignment_entries/
      );

      const tampered2 = { ...DLA_TABLE_STATEMENTS };
      const check2 = 'CHECK((new_producer_id IS NULL)=(new_generation_id IS NULL AND new_fence IS NULL AND new_purpose IS NULL AND new_config_revision_id IS NULL AND new_config_hash IS NULL AND new_calibration_revision_id IS NULL AND new_calibration_hash IS NULL))';
      tampered2.sensor_assignment_entries = tampered2.sensor_assignment_entries.replace(`, ${check2}`, '');
      expect(() => auditConstraintParity(v10Objects, tampered2)).toThrow(
        /Unaccounted dropped CHECK constraint in sensor_assignment_entries/
      );

      const tampered3 = { ...DLA_TABLE_STATEMENTS };
      const check3 = "CHECK((kind='added' AND old_producer_id IS NULL AND new_producer_id IS NOT NULL) OR (kind='removed' AND old_producer_id IS NOT NULL AND new_producer_id IS NULL) OR (kind IN ('retained','replaced') AND old_producer_id IS NOT NULL AND new_producer_id IS NOT NULL))";
      tampered3.sensor_assignment_entries = tampered3.sensor_assignment_entries.replace(`, ${check3}`, '');
      expect(() => auditConstraintParity(v10Objects, tampered3)).toThrow(
        /Unaccounted dropped CHECK constraint in sensor_assignment_entries/
      );
    });

    test('attack: delete five-column premap FK in sensor_migration_premap_exclusions fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      const fk = 'FOREIGN KEY(producer_id,generation_id,sequence,payload_hash,event_type) REFERENCES sensor_events(producer_id,generation_id,sequence,payload_hash,event_type)';
      tampered.sensor_migration_premap_exclusions = tampered.sensor_migration_premap_exclusions.replace(`, ${fk}`, '');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Unaccounted dropped FOREIGN KEY in sensor_migration_premap_exclusions/
      );
    });

    test('attack: delete sensor_event_evidence unique index fails audit', () => {
      const tamperedIndexes = { ...DLA_INDEX_STATEMENTS };
      delete tamperedIndexes.sensor_event_evidence;
      expect(() => auditConstraintParity(v10Objects, DLA_TABLE_STATEMENTS, tamperedIndexes)).toThrow(
        /Missing expected unique index in DLA: sensor_event_evidence/
      );

      const combined = { ...DLA_TABLE_STATEMENTS, ...DLA_INDEX_STATEMENTS };
      delete combined.sensor_event_evidence;
      expect(() => auditConstraintParity(v10Objects, combined)).toThrow(
        /Missing expected unique index in DLA: sensor_event_evidence/
      );
    });

    test('attack: delete sensor_generation_lineage unique index fails audit', () => {
      const tamperedIndexes = { ...DLA_INDEX_STATEMENTS };
      delete tamperedIndexes.sensor_generation_lineage;
      expect(() => auditConstraintParity(v10Objects, DLA_TABLE_STATEMENTS, tamperedIndexes)).toThrow(
        /Missing expected unique index in DLA: sensor_generation_lineage/
      );
    });

    test('attack: mutate unique index definition fails audit', () => {
      const tamperedIndexes = { ...DLA_INDEX_STATEMENTS };
      tamperedIndexes.sensor_event_evidence = 'CREATE UNIQUE INDEX sensor_event_evidence ON sensor_events(producer_id, sequence)';
      expect(() => auditConstraintParity(v10Objects, DLA_TABLE_STATEMENTS, tamperedIndexes)).toThrow(
        /Unique index sensor_event_evidence definition does not match expected V10 SQL/
      );
    });

    test('attack: delete retained NOT NULL constraint fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_producers = tampered.sensor_producers.replace('label TEXT NOT NULL', 'label TEXT');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Retained column sensor_producers.label lost NOT NULL constraint in DLA/
      );
    });

    test('attack: delete retained table UNIQUE constraint fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_generations = tampered.sensor_generations.replace(', UNIQUE(producer_id,fence)', '');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Unaccounted dropped UNIQUE constraint in sensor_generations: UNIQUE\(producer_id,fence\)/
      );
    });

    test('attack: delete retained column UNIQUE constraint fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_activation_transitions = tampered.sensor_activation_transitions.replace('UNIQUE,', ',');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Retained column sensor_activation_transitions.receipt_sha256 lost UNIQUE constraint in DLA/
      );
    });

    test('attack: delete retained inline REFERENCES fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_generations = tampered.sensor_generations.replace(' REFERENCES sensor_producers(producer_id)', '');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Retained column sensor_generations.producer_id lost inline REFERENCES in DLA/
      );
    });

    test('attack: missing retained table in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      delete tampered.sensor_events;
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Missing retained table in DLA: sensor_events/
      );
    });

    test('attack: dropped table present in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_node_credentials = 'CREATE TABLE sensor_node_credentials (credential_id TEXT PRIMARY KEY)';
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Dropped table sensor_node_credentials must not be present in DLA/
      );
    });

    test('attack: unexpected table in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.rogue_table = 'CREATE TABLE rogue_table (id TEXT PRIMARY KEY)';
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Unexpected table in DLA: rogue_table/
      );
    });

    test('attack: dropped unique index present in DLA fails audit', () => {
      const tamperedIndexes = {
        ...DLA_INDEX_STATEMENTS,
        sensor_one_active_credential: "CREATE UNIQUE INDEX sensor_one_active_credential ON sensor_node_credentials(node_id) WHERE state='active'"
      };
      expect(() => auditConstraintParity(v10Objects, DLA_TABLE_STATEMENTS, tamperedIndexes)).toThrow(
        /Dropped unique index sensor_one_active_credential must not be present in DLA/
      );
    });

    test('attack: unexpected CHECK constraint in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_producers = tampered.sensor_producers.replace(/\)\s*$/, ', CHECK(created_at_ms > 0))');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Unexpected CHECK constraint in DLA sensor_producers/
      );
    });

    test('attack: allowlist exemption for CHECK references column still present in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_activation_authorizations = tampered.sensor_activation_authorizations.replace(
        'created_at_ms INTEGER NOT NULL,',
        'signature TEXT, created_at_ms INTEGER NOT NULL,'
      );
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Allowlist exemption for CHECK in sensor_activation_authorizations references column signature which is still present in DLA/
      );
    });

    test('attack: unaccounted dropped NOT NULL column in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_producers = DLA_TABLE_STATEMENTS.sensor_producers.replace('terrarium_id TEXT NOT NULL,', '');
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Unaccounted dropped NOT NULL column in sensor_producers: terrarium_id/
      );
    });

    test('attack: allowlist exemption for UNIQUE references column still present in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_assignment_operations = tampered.sensor_assignment_operations.replace(
        'UNIQUE(operation_id,node_id)',
        'pinned_credential_id TEXT, UNIQUE(operation_id,node_id)'
      );
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Allowlist exemption for UNIQUE in sensor_assignment_operations references column pinned_credential_id which is still present in DLA/
      );
    });

    test('attack: unaccounted dropped inline REFERENCES fails audit', () => {
      const mockV10 = new Map([
        ['mock_tbl', 'CREATE TABLE mock_tbl (id TEXT PRIMARY KEY, opt_parent TEXT REFERENCES parent_tbl(id))']
      ]);
      const mockDla = {
        mock_tbl: 'CREATE TABLE mock_tbl (id TEXT PRIMARY KEY)'
      };
      expect(() => auditConstraintParity(mockV10, mockDla)).toThrow(
        /Unaccounted dropped inline REFERENCES in mock_tbl.opt_parent: REFERENCES parent_tbl\(id\)/
      );
    });

    test('attack: allowlist exemption for FOREIGN KEY references column still present in DLA fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_assignment_operations = DLA_TABLE_STATEMENTS.sensor_assignment_operations.replace(
        'UNIQUE(operation_id,node_id)',
        'UNIQUE(operation_id,node_id), UNIQUE(operation_id,pinned_credential_id)'
      ).replace(
        'state_changed_at_ms INTEGER NOT NULL',
        'state_changed_at_ms INTEGER NOT NULL, pinned_credential_id TEXT'
      );
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Allowlist exemption for FOREIGN KEY in sensor_assignment_operations references column pinned_credential_id which is still present in DLA/
      );
    });

    test('attack: unaccounted dropped table composite FOREIGN KEY fails audit', () => {
      const tampered = { ...DLA_TABLE_STATEMENTS };
      tampered.sensor_assignment_scope_reservations = tampered.sensor_assignment_scope_reservations.replace(
        ', FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id) DEFERRABLE INITIALLY DEFERRED',
        ''
      );
      expect(() => auditConstraintParity(v10Objects, tampered)).toThrow(
        /Unaccounted dropped FOREIGN KEY in sensor_assignment_scope_reservations/
      );
    });
  });

  describe('helper and allowlist validation coverage', () => {
    test('parser unclosed quotes and comments hit edge branches', () => {
      expect(skipStringOrComment("'unclosed", 0)).toBe(9);
      expect(skipStringOrComment('"unclosed', 0)).toBe(9);
      expect(skipStringOrComment('`unclosed', 0)).toBe(9);
      expect(skipStringOrComment('unrelated', 0)).toBe(0);

      // Top level comments/strings before CHECK in extractChecks
      const extracted = extractChecks("/* top comment */ 'top string' CHECK(1 = 1)");
      expect(extracted).toEqual(['CHECK(1 = 1)']);

      // Malformed column definition
      expect(() => parseTable('CREATE TABLE t (!invalid)')).toThrow(/Could not parse column in t: !invalid/);
    });

    test('getStatement and hasStatement handle null, undefined, Map, and Object', () => {
      expect(getStatement(null, 'k')).toBeUndefined();
      expect(hasStatement(null, 'k')).toBe(false);

      const map = new Map([['a', 1]]);
      expect(getStatement(map, 'a')).toBe(1);
      expect(hasStatement(map, 'a')).toBe(true);
      expect(getStatement(map, 'b')).toBeUndefined();
      expect(hasStatement(map, 'b')).toBe(false);

      const obj = { a: 1 };
      expect(getStatement(obj, 'a')).toBe(1);
      expect(hasStatement(obj, 'a')).toBe(true);
      expect(getStatement(obj, 'b')).toBeUndefined();
      expect(hasStatement(obj, 'b')).toBe(false);
    });

    test('validateAllowlist enforces constraint integrity and rejects invalid exemptions', () => {
      // 0. Default parameters
      expect(() => validateAllowlist()).not.toThrow();

      // 1. ALL exemption for non-dropped table
      expect(() => validateAllowlist([
        { table: 'sensor_producers', constraintType: 'ALL' }
      ])).toThrow(/Allowlist ALL exemption for non-dropped table: sensor_producers/);

      // 2. INDEX exemption for non-dropped index and malformed name
      expect(() => validateAllowlist([
        { table: 'sensor_node_credentials', constraintType: 'INDEX', name: 'CREATE UNIQUE INDEX not_dropped ON sensor_node_credentials(x)' }
      ])).toThrow(/Allowlist INDEX exemption for non-dropped index/);
      expect(() => validateAllowlist([
        { table: 'sensor_node_credentials', constraintType: 'INDEX', name: 'NOT_AN_INDEX_NAME' }
      ])).toThrow(/Allowlist INDEX exemption for non-dropped index/);

      const v10MockTables = new Map([
        ['sensor_producers', 'CREATE TABLE sensor_producers (x INT)'],
        ['sensor_node_credentials', 'CREATE TABLE sensor_node_credentials (credential_id TEXT)']
      ]);

      // 3. Unknown table exemption
      expect(() => validateAllowlist([
        { table: 'unknown_tbl', constraintType: 'CHECK', droppedColumnOrTable: 'col' }
      ], v10MockTables)).toThrow(/Allowlist exemption for unknown table: unknown_tbl/);

      // 4. Specific constraint exemption for completely dropped table
      expect(() => validateAllowlist([
        { table: 'sensor_node_credentials', constraintType: 'CHECK', droppedColumnOrTable: 'credential_id' }
      ], v10MockTables)).toThrow(/Allowlist specific constraint exemption for completely dropped table: sensor_node_credentials/);

      // 5. Exemption referencing non-dropped column (including table with no dropped columns)
      expect(() => validateAllowlist([
        { table: 'sensor_activation_authorizations', constraintType: 'CHECK', droppedColumnOrTable: 'node_id' }
      ], v10Objects)).toThrow(/references non-dropped column: node_id/);
      expect(() => validateAllowlist([
        { table: 'sensor_producers', constraintType: 'CHECK', droppedColumnOrTable: 'foo' }
      ], v10Objects)).toThrow(/references non-dropped column: foo/);

      // 6. Exemption referencing column still present in DLA, or dlaStatements without the table
      const mockDla = {
        sensor_activation_authorizations: 'CREATE TABLE sensor_activation_authorizations (signature TEXT)'
      };
      expect(() => validateAllowlist([
        { table: 'sensor_activation_authorizations', constraintType: 'CHECK', droppedColumnOrTable: 'signature' }
      ], v10Objects, mockDla)).toThrow(/references column signature which is still present in DLA/);

      // dlaStatements provided but table not in dlaStatements
      expect(() => validateAllowlist([
        { table: 'sensor_activation_authorizations', constraintType: 'CHECK', droppedColumnOrTable: 'signature' }
      ], v10Objects, { other_table: 'CREATE TABLE other_table (id TEXT)' })).not.toThrow();
    });
  });
});
