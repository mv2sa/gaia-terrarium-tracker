'use strict';

const Database = require('better-sqlite3');
const {
  validateDlaClosure,
  checkMigrationCheckpoints
} = require('../lib/sensor-authority-dla/validate');
const {
  DlaError,
  ERROR_CODES,
  createDlaError,
  createGenericValidationError,
  dlaSpecError,
  dlaCodecError,
  dlaSchemaError,
  dlaEvidenceError,
  dlaValidationError,
  isDlaError
} = require('../lib/sensor-authority-dla/errors');
const {
  verifyRecomputableContentHash
} = require('../lib/sensor-authority-dla/evidence');
const {
  V8_V10_GUARDS_REGISTRY,
  verifyGuardsInventory
} = require('../lib/sensor-authority-dla/validation-guards-registry');
const {
  TERRARIUM_COLUMNS,
  deriveTerrariumColumns,
  checkKnownTerrariums
} = require('../lib/sensor-authority-dla/validation-terrariums');
const {
  checkMembershipsResidue
} = require('../lib/sensor-authority-dla/validation-memberships');
const {
  checkNameEventsChain,
  checkPurposeEventsChain,
  checkPurposeRequestsAndEvents,
  checkNameReservations,
  checkRenameRequests,
  checkSeriesChains
} = require('../lib/sensor-authority-dla/validation-chains');
const {
  checkLogicalIntents,
  checkImportApplications
} = require('../lib/sensor-authority-dla/validation-intents');
const {
  checkUnresolvedOperations,
  checkStagedGenerationsAndSeries,
  checkSingleActiveGenerationsAndSeries,
  checkWatermarksAndEntries,
  checkPublicationsArtifactsReceipts,
  checkAssignmentScopeReservations,
  checkAssignmentValidation
} = require('../lib/sensor-authority-dla/validation-assignment');
const {
  checkTableContentHashes,
  streamAllIncludedTablesContentHashes
} = require('../lib/sensor-authority-dla/validation-content');
const {
  createDlaSchema
} = require('../lib/sensor-authority-dla/schema');
const {
  expectedV10Objects
} = require('../lib/sensor-authority-schema-v10');
const {
  createPositiveClosureFixture,
  rehashMembership,
  tamperOldFenceMismatch,
  tamperReceiptNullAcknowledgedAt,
  tamperWrongNameTip,
  tamperUpdatedRequestMissingEvent,
  tamperNonCanonicalIntentCorrectHash,
  tamperMixedCancelledCommittedOmittedMembership,
  tamperUnknownReservationTerrarium,
  tamperGapEventWithoutRow,
  checkGuardFailureFixture,
  checkStateBindingFixture,
  checkLogicalReplayFixture,
  checkFullMembershipFixture,
  checkSharedLogicalStateFixture,
  checkRetiredTailFixture
} = require('./helpers/dla-closure-fixture');
const { sha256 } = require('../lib/sensor-logical-series-canonical');

describe('sensor-authority-dla-closure', () => {
  describe('Positive Fixture with real migrations and domain APIs', () => {
    test('positive fixture passes validateDlaClosure cleanly with PRAGMA foreign_keys = ON', () => {
      const fixture = createPositiveClosureFixture();
      expect(fixture.dlaDb.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(fixture.v10Db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(fixture.v10Db.prepare('SELECT event_type, COUNT(*) AS count FROM sensor_events GROUP BY event_type ORDER BY event_type').all())
        .toEqual([
          { event_type: 'gap_marker', count: 1 },
          { event_type: 'heater_marker', count: 1 },
          { event_type: 'reading', count: 1 }
        ]);

      const isValid = validateDlaClosure(fixture.dlaDb, {
        knownTerrariums: fixture.knownTerrariums,
        companionMemberships: fixture.companionMemberships
      });
      expect(isValid).toBe(true);

      const fkErrors = fixture.dlaDb.prepare('PRAGMA foreign_key_check').all();
      expect(fkErrors.length).toBe(0);

      fixture.dlaDb.close();
      fixture.v10Db.close();
    });
  });

  describe('Exhaustive Nine Negative Tamper Cases', () => {
    function expectTamperFails(tamperFn, pattern, getOptions) {
      const fixture = createPositiveClosureFixture();
      try {
        tamperFn(fixture);
        const options = getOptions ? getOptions(fixture) : {
          knownTerrariums: fixture.knownTerrariums,
          companionMemberships: fixture.companionMemberships
        };
        expect(() => validateDlaClosure(fixture.dlaDb, options)).toThrow(pattern);
      } finally {
        fixture.dlaDb.close();
        fixture.v10Db.close();
      }
    }

    test('1. tamper case: old_fence mismatch fails closure validation', () => {
      expectTamperFails(f => tamperOldFenceMismatch(f.dlaDb), /lineage bindings mismatch/);
    });

    test('2. tamper case: receipt null acknowledgedAt fails closure validation', () => {
      expectTamperFails(f => tamperReceiptNullAcknowledgedAt(f.dlaDb), /Receipt operation requires non-null acknowledgedAt timestamp/);
    });

    test('3. tamper case: wrong name tip fails closure validation', () => {
      expectTamperFails(f => tamperWrongNameTip(f.dlaDb, f.seriesId), /Name event chain tip does not match series name_version/);
    });

    test('4. tamper case: updatedrequest missingevent fails closure validation', () => {
      expectTamperFails(f => tamperUpdatedRequestMissingEvent(f.dlaDb, f.seriesId), /Updated purpose request missing matching purpose event/);
    });

    test('5. tamper case: noncanonicalintent correcthash fails closure validation', () => {
      expectTamperFails(f => tamperNonCanonicalIntentCorrectHash(f.dlaDb, f.cancelledOpId), /Intent blob is not canonical/);
    });

    test('6. tamper case: mixed cancelled+committed omittedmembership cannot be excused as residue', () => {
      expectTamperFails(
        f => tamperMixedCancelledCommittedOmittedMembership(f.dlaDb, f.seriesId),
        /does not match the exporter projection/,
        f => ({ knownTerrariums: f.knownTerrariums, companionMemberships: f.companionMemberships.filter(m => m.producer_id === 'producer-a') })
      );
    });

    test('7. tamper case: unknown reservationterrarium fails closure validation', () => {
      expectTamperFails(f => tamperUnknownReservationTerrarium(f.dlaDb, f.seriesId), /Unknown terrarium ID found in sensor_logical_name_reservations/);
    });

    test('8. tamper case: gap event without row fails closure validation', () => {
      expectTamperFails(f => tamperGapEventWithoutRow(f.dlaDb), /Gap marker event without matching sensor_gap_markers row/);
    });

    test('9. tamper case: missing required inputs rejects validation', () => {
      expectTamperFails(() => {}, /knownTerrariums option is mandatory/, () => undefined);
      expectTamperFails(() => {}, /knownTerrariums option is mandatory/, f => ({ companionMemberships: f.companionMemberships }));
      expectTamperFails(() => {}, /companionMemberships option is mandatory/, f => ({ knownTerrariums: f.knownTerrariums }));
    });
  });

  describe('V8-V10 Guard Inventory Registry', () => {
    test('registers all 62 BEFORE INSERT/UPDATE triggers from V10 schema', () => {
      const v10Objects = Array.from(expectedV10Objects());
      const triggers = v10Objects
        .filter(([name, sql]) => sql.startsWith('CREATE TRIGGER'))
        .filter(([name, sql]) => /CREATE TRIGGER\s+\w+\s+BEFORE\s+(INSERT|UPDATE)/i.test(sql))
        .map(([name]) => name);

      expect(triggers.length).toBe(62);
      expect(Object.keys(V8_V10_GUARDS_REGISTRY).length).toBe(62);

      const audit = verifyGuardsInventory(triggers);
      expect(audit.valid).toBe(true);
      expect(audit.missingKeys).toEqual([]);
      expect(audit.unexpectedKeys).toEqual([]);
      expect(audit.totalRegistered).toBe(62);

      // Verification of missing / unexpected inventory checks
      const auditMissing = verifyGuardsInventory(triggers.slice(1));
      expect(auditMissing.valid).toBe(false);
      expect(auditMissing.missingKeys.length).toBe(1);

      const auditUnexpected = verifyGuardsInventory([...triggers, 'rogue_trigger_name']);
      expect(auditUnexpected.valid).toBe(false);
      expect(auditUnexpected.unexpectedKeys).toEqual(['rogue_trigger_name']);
    });
  });

  describe('Spec-derived Terrarium-bearing Fields', () => {
    test('dynamically derives all 18 terrarium-bearing columns from spec', () => {
      const cols = deriveTerrariumColumns();
      expect(cols.length).toBe(18);
      expect(TERRARIUM_COLUMNS.length).toBe(18);

      const tableNames = new Set(cols.map(c => c.table));
      expect(tableNames.has('sensor_producers')).toBe(true);
      expect(tableNames.has('sensor_generations')).toBe(true);
      expect(tableNames.has('sensor_events')).toBe(true);
      expect(tableNames.has('sensor_logical_series')).toBe(true);
      expect(tableNames.has('sensor_logical_memberships')).toBe(true);
      expect(tableNames.has('sensor_logical_name_reservations')).toBe(true);
      expect(tableNames.has('sensor_assignment_scope_reservations')).toBe(true);
      expect(tableNames.has('sensor_assignment_entries')).toBe(true);
      expect(tableNames.has('sensor_assignment_closing_watermarks')).toBe(true);
      expect(tableNames.has('sensor_migration_allocations')).toBe(true);
    });

    test('rejects missing or non-iterable knownTerrariums and accepts Set', () => {
      const db = new Database(':memory:');
      createDlaSchema(db);

      expect(() => checkKnownTerrariums(db, undefined)).toThrow(/knownTerrariums option is mandatory/);
      expect(() => checkKnownTerrariums(db, null)).toThrow(/knownTerrariums option is mandatory/);
      expect(() => checkKnownTerrariums(db, 123)).toThrow(/must be an iterable collection/);
      expect(() => checkKnownTerrariums(db, 'string-not-allowed-collection')).toThrow(/must be an iterable collection/);
      expect(() => checkKnownTerrariums(db, new Set(['terra']))).not.toThrow();

      db.close();
    });
  });

  describe('Memberships Residue and Exporter Filter Parity', () => {
    test('rejects missing or non-iterable companionMemberships', () => {
      const db = new Database(':memory:');
      createDlaSchema(db);

      expect(() => checkMembershipsResidue(db, undefined)).toThrow(/companionMemberships option is mandatory/);
      expect(() => checkMembershipsResidue(db, null)).toThrow(/companionMemberships option is mandatory/);
      expect(() => checkMembershipsResidue(db, 123)).toThrow(/must be an iterable collection/);
      expect(() => checkMembershipsResidue(db, 'string-not-allowed')).toThrow(/must be an iterable collection/);

      db.close();
    });

    test('companion extra unknown rows reject', () => {
      const fixture = createPositiveClosureFixture();
      const extraCompanion = [
        ...fixture.companionMemberships,
        rehashMembership({ ...fixture.companionMemberships[0], producer_id: 'non-existent-producer' })
      ];

      expect(() => {
        validateDlaClosure(fixture.dlaDb, {
          knownTerrariums: fixture.knownTerrariums,
          companionMemberships: extraCompanion
        });
      }).toThrow(/Companion membership does not exist in sensor_logical_memberships/);

      fixture.dlaDb.close();
      fixture.v10Db.close();
    });

    test('non-assignment residue cannot be excused and throws', () => {
      const fixture = createPositiveClosureFixture();
      // Insert non-assignment membership not in companion
      fixture.dlaDb.prepare(
        'INSERT INTO sensor_logical_memberships (series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(fixture.seriesId, 'seed-extra', 'terra', 'temp', 'v9_seed', 1);

      expect(() => {
        validateDlaClosure(fixture.dlaDb, {
          knownTerrariums: fixture.knownTerrariums,
          companionMemberships: fixture.companionMemberships
        });
      }).toThrow(/does not match the exporter projection/);

      fixture.dlaDb.close();
      fixture.v10Db.close();
    });

    test('assignment residue with no producer assignment entries throws', () => {
      const fixture = createPositiveClosureFixture();
      // Insert assignment membership with producer that has no assignment entries
      fixture.dlaDb.prepare(
        'INSERT INTO sensor_logical_memberships (series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(fixture.seriesId, 'orphan-producer', 'terra', 'temp', 'assignment', 1);

      expect(() => {
        validateDlaClosure(fixture.dlaDb, {
          knownTerrariums: fixture.knownTerrariums,
          companionMemberships: fixture.companionMemberships
        });
      }).toThrow(/does not match the exporter projection/);

      fixture.dlaDb.close();
      fixture.v10Db.close();
    });

    test('accepts only complete canonical membership objects, rejecting malformed items and duplicates', () => {
      const fixture = createPositiveClosureFixture();
      try {
        expect(validateDlaClosure(fixture.dlaDb, fixture)).toBe(true);
        for (const item of [null, undefined, 'series:producer', [], {},
          { series_id: fixture.seriesId, producer_id: 'producer-a' },
          { ...fixture.companionMemberships[0], entry_sha256: '0'.repeat(64) }]) {
          expect(() => checkMembershipsResidue(fixture.dlaDb, [...fixture.companionMemberships, item]))
            .toThrow(/complete canonical object/);
        }
        expect(() => checkMembershipsResidue(fixture.dlaDb, [...fixture.companionMemberships, { ...fixture.companionMemberships[0] }]))
          .toThrow(/Duplicate companion membership/);
      } finally {
        fixture.dlaDb.close();
        fixture.v10Db.close();
      }
    });
  });

  describe('Name and Purpose Chains Continuity and 1:1 Matching', () => {
    test('checkNameEventsChain checks prior_name !== new_name', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY, terrarium_id TEXT, recorded_label TEXT, name TEXT, purpose TEXT, name_version INTEGER, status TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, purpose_version INTEGER)');
      db.exec('CREATE TABLE sensor_logical_name_events (event_id TEXT PRIMARY KEY, operation_id TEXT, series_id TEXT, prior_name TEXT, new_name TEXT, prior_version INTEGER, new_version INTEGER, request_sha256 TEXT, created_at_ms INTEGER, entry_sha256 TEXT)');
      const seriesId = 's1';
      db.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        seriesId, 'terra', 'temp', 'Same Name', 'purpose', 2, 'active', 100, 200, 1
      );
      db.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'e1', '00000000-0000-4000-8000-000000000001', seriesId, 'Same Name', 'Same Name', 1, 2, 'a'.repeat(64), 200, 'b'.repeat(64)
      );

      expect(() => checkNameEventsChain(db, { series_id: seriesId, name_version: 2 })).toThrow(/prior_name cannot equal new_name/);
      db.close();
    });

    test('checkPurposeEventsChain checks prior_purpose !== new_purpose', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY, terrarium_id TEXT, recorded_label TEXT, name TEXT, purpose TEXT, name_version INTEGER, status TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, purpose_version INTEGER)');
      db.exec('CREATE TABLE sensor_logical_purpose_events (event_id TEXT PRIMARY KEY, operation_id TEXT, series_id TEXT, prior_purpose TEXT, new_purpose TEXT, prior_version INTEGER, new_version INTEGER, request_sha256 TEXT, created_at_ms INTEGER, entry_sha256 TEXT)');
      const seriesId = 's1';
      db.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        seriesId, 'terra', 'temp', 'name', 'Same Purpose', 1, 'active', 100, 200, 2
      );
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'e1', '00000000-0000-4000-8000-000000000001', seriesId, 'Same Purpose', 'Same Purpose', 1, 2, 'a'.repeat(64), 200, 'b'.repeat(64)
      );

      expect(() => checkPurposeEventsChain(db, { series_id: seriesId, purpose_version: 2 })).toThrow(/prior_purpose cannot equal new_purpose/);
      db.close();
    });

    test('purpose requests with no_change requires matching base_purpose_version and no events', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_purpose_requests (operation_id TEXT PRIMARY KEY, series_id TEXT, base_purpose_version INTEGER, purpose TEXT, request_blob BLOB, request_sha256 TEXT, result TEXT, purpose_version INTEGER, created_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_logical_purpose_events (event_id TEXT PRIMARY KEY, operation_id TEXT, series_id TEXT, prior_purpose TEXT, new_purpose TEXT, prior_version INTEGER, new_version INTEGER, request_sha256 TEXT, created_at_ms INTEGER, entry_sha256 TEXT)');
      const opId = '00000000-0000-4000-8000-000000000001';

      // Version mismatch on no_change
      db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        opId, 's1', 1, 'purpose', Buffer.from('b'), 'a'.repeat(64), 'no_change', 2, 100
      );
      expect(() => checkPurposeRequestsAndEvents(db)).toThrow(/must preserve purpose version/);

      // Event exists for no_change request
      db.prepare('UPDATE sensor_logical_purpose_requests SET purpose_version=1 WHERE operation_id=?').run(opId);
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'pe1', opId, 's1', 'p1', 'p2', 1, 2, 'a'.repeat(64), 100, 'b'.repeat(64)
      );
      expect(() => checkPurposeRequestsAndEvents(db)).toThrow(/no_change purpose request must not produce purpose event/);

      // Happy path for no_change purpose request without event
      db.prepare('DELETE FROM sensor_logical_purpose_events').run();
      expect(() => checkPurposeRequestsAndEvents(db)).not.toThrow();

      db.close();
    });

    test('purpose event fields mismatch with request throws', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_purpose_requests (operation_id TEXT PRIMARY KEY, series_id TEXT, base_purpose_version INTEGER, purpose TEXT, request_blob BLOB, request_sha256 TEXT, result TEXT, purpose_version INTEGER, created_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_logical_purpose_events (event_id TEXT PRIMARY KEY, operation_id TEXT, series_id TEXT, prior_purpose TEXT, new_purpose TEXT, prior_version INTEGER, new_version INTEGER, request_sha256 TEXT, created_at_ms INTEGER, entry_sha256 TEXT)');
      const opId = '00000000-0000-4000-8000-000000000001';
      db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        opId, 's1', 1, 'new_purpose', Buffer.from('b'), 'a'.repeat(64), 'updated', 2, 100
      );
      // Mismatched purpose in event
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'pe1', opId, 's1', 'old_purpose', 'different_new_purpose', 1, 2, 'a'.repeat(64), 100, 'b'.repeat(64)
      );
      expect(() => checkPurposeRequestsAndEvents(db)).toThrow(/Purpose event fields do not match purpose request/);

      db.close();
    });

    test('purpose events unmatched count throws', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_purpose_requests (operation_id TEXT PRIMARY KEY, series_id TEXT, base_purpose_version INTEGER, purpose TEXT, request_blob BLOB, request_sha256 TEXT, result TEXT, purpose_version INTEGER, created_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_logical_purpose_events (event_id TEXT PRIMARY KEY, operation_id TEXT, series_id TEXT, prior_purpose TEXT, new_purpose TEXT, prior_version INTEGER, new_version INTEGER, request_sha256 TEXT, created_at_ms INTEGER, entry_sha256 TEXT)');
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'pe1', '00000000-0000-4000-8000-000000000001', 's1', 'p1', 'p2', 1, 2, 'a'.repeat(64), 100, 'b'.repeat(64)
      );
      expect(() => checkPurposeRequestsAndEvents(db)).toThrow(/Purpose events count does not match/);
      db.close();
    });

    test('name reservations check missing series and terrarium mismatch', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY, terrarium_id TEXT)');
      db.exec('CREATE TABLE sensor_logical_name_reservations (terrarium_id TEXT, name TEXT, series_id TEXT, reserved_at_ms INTEGER)');

      // Missing series
      db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?, ?, ?, ?)').run(
        'terra', 'name', 'missing_series', 100
      );
      expect(() => checkNameReservations(db)).toThrow(/Name reservation references missing series/);

      // Terrarium mismatch: clear table first
      db.prepare('DELETE FROM sensor_logical_name_reservations').run();
      db.prepare('INSERT INTO sensor_logical_series VALUES (?, ?)').run('s1', 'terra-actual');
      db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?, ?, ?, ?)').run(
        'terra-mismatch', 'name2', 's1', 100
      );
      expect(() => checkNameReservations(db)).toThrow(/Name reservation terrarium does not match series terrarium/);

      db.close();
    });

    test('rename requests check no_change and renamed consistency', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_rename_requests (operation_id TEXT PRIMARY KEY, series_id TEXT, request_sha256 TEXT, result TEXT, name TEXT, name_version INTEGER, created_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_logical_name_events (event_id TEXT PRIMARY KEY, operation_id TEXT, series_id TEXT, new_name TEXT, new_version INTEGER, request_sha256 TEXT)');
      const opId = '00000000-0000-4000-8000-000000000001';

      // Event exists for no_change rename request
      db.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        opId, 's1', 'a'.repeat(64), 'no_change', 'name', 1, 100
      );
      db.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?)').run(
        'ne1', opId, 's1', 'n2', 2, 'a'.repeat(64)
      );
      expect(() => checkRenameRequests(db)).toThrow(/no_change rename request must not produce name event/);

      // Renamed request missing event: clear tables first
      db.prepare('DELETE FROM sensor_logical_rename_requests').run();
      db.prepare('DELETE FROM sensor_logical_name_events').run();

      const opId2 = '00000000-0000-4000-8000-000000000002';
      db.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        opId2, 's1', 'a'.repeat(64), 'renamed', 'name', 2, 100
      );
      expect(() => checkRenameRequests(db)).toThrow(/Renamed request missing matching name event/);

      // Renamed request event fields mismatch
      db.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?)').run(
        'ne2', opId2, 's1', 'mismatched_name', 2, 'a'.repeat(64)
      );
      expect(() => checkRenameRequests(db)).toThrow(/Name event fields do not match rename request/);

      // Happy path for no_change rename request without event
      db.prepare('DELETE FROM sensor_logical_rename_requests').run();
      db.prepare('DELETE FROM sensor_logical_name_events').run();
      db.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        opId, 's1', 'a'.repeat(64), 'no_change', 'name', 1, 100
      );
      expect(() => checkRenameRequests(db)).not.toThrow();

      db.close();
    });
  });

  describe('Canonical Intents and Import Applications Pure Parsers', () => {
    test('checkLogicalIntents strictly validates formats, JSON, parser execution, and digests', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_intents (operation_id TEXT PRIMARY KEY, contract_version TEXT, intent_blob BLOB, intent_hash TEXT, series_id TEXT, created_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY)');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT PRIMARY KEY, phase TEXT)');
      const opId = '00000000-0000-4000-8000-000000000001';

      // 1. Invalid blob / hash format
      db.prepare('INSERT INTO sensor_logical_intents VALUES (?, ?, ?, ?, ?, ?)').run(
        opId, 'sensor-logical-assignment-v1', 'not-a-buffer', 'bad-hash', 's1', 100
      );
      expect(() => checkLogicalIntents(db)).toThrow(/Invalid sensor_logical_intents BLOB or hash format/);

      // 2. Hash mismatch
      db.prepare('UPDATE sensor_logical_intents SET intent_blob=?, intent_hash=?').run(
        Buffer.from('{}'), '00'.repeat(32)
      );
      expect(() => checkLogicalIntents(db)).toThrow(/Invalid sensor_logical_intents BLOB hash/);

      // 3. Not valid JSON
      const invalidJsonBlob = Buffer.from('{not json');
      db.prepare('UPDATE sensor_logical_intents SET intent_blob=?, intent_hash=?').run(
        invalidJsonBlob, sha256(invalidJsonBlob)
      );
      expect(() => checkLogicalIntents(db)).toThrow(/Intent blob is not valid JSON/);

      // 4. Unknown contract version
      const jsonBlob = Buffer.from('{"hello":true}');
      db.prepare('UPDATE sensor_logical_intents SET contract_version=?, intent_blob=?, intent_hash=?').run(
        'unknown-contract-v99', jsonBlob, sha256(jsonBlob)
      );
      expect(() => checkLogicalIntents(db)).toThrow(/Unknown intent contract_version/);

      // 5. Committed intent references missing logical series
      const canonical = require('../lib/sensor-logical-series-canonical');
      const validAssignment = canonical.canonicalLogicalAssignment({
        contract_version: 'sensor-logical-assignment-v1',
        operation_id: opId,
        node_id: 'node-1',
        base_version: '0'.repeat(64),
        destination: { channel: 0, terrarium: 'terra', name: 'Temp', purpose: 'Ambient' },
        series_id: `series-${opId}`,
        recorded_label: `series-${opId}`
      });
      db.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?)').run(opId, 'committed');
      db.prepare('UPDATE sensor_logical_intents SET contract_version=?, intent_blob=?, intent_hash=?, series_id=?').run(
        'sensor-logical-assignment-v1', validAssignment.bytes, validAssignment.sha256, `series-${opId}`
      );
      expect(() => checkLogicalIntents(db)).toThrow(/Committed intent references missing logical series/);

      db.close();
    });

    test('checkImportApplications strictly validates canonical format and digests', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_import_applications (document_sha256 TEXT PRIMARY KEY, operation_id TEXT, archive_version INTEGER, result_blob BLOB, result_hash TEXT, applied_at_ms INTEGER)');
      const opId = '00000000-0000-4000-8000-000000000001';

      // 1. Invalid blob / hash format
      db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?, ?, ?, ?, ?, ?)').run(
        'a'.repeat(64), opId, 1, 'not-a-buffer', 'bad-hash', 100
      );
      expect(() => checkImportApplications(db)).toThrow(/Invalid import application result_blob format/);

      // 2. Hash mismatch
      db.prepare('UPDATE sensor_logical_import_applications SET result_blob=?, result_hash=?').run(
        Buffer.from('{}'), '00'.repeat(32)
      );
      expect(() => checkImportApplications(db)).toThrow(/Invalid import application result_blob hash/);

      // 3. Not valid JSON
      const invalidJson = Buffer.from('{not json');
      db.prepare('UPDATE sensor_logical_import_applications SET result_blob=?, result_hash=?').run(
        invalidJson, sha256(invalidJson)
      );
      expect(() => checkImportApplications(db)).toThrow(/Import application result_blob is not valid JSON/);

      // 4. Non-canonical result
      const nonCanonical = Buffer.from('{"invalid_structure":true}');
      db.prepare('UPDATE sensor_logical_import_applications SET result_blob=?, result_hash=?').run(
        nonCanonical, sha256(nonCanonical)
      );
      expect(() => checkImportApplications(db)).toThrow(/Import application result is not canonical/);

      // 5. Fields mismatch
      const { canonicalImportApplicationResult } = require('../lib/sensor-authority-schema-v10');
      const validResult = canonicalImportApplicationResult({
        contract_version: 'sensor-logical-series-import-application-v1',
        operation_id: opId,
        document_sha256: 'a'.repeat(64),
        archive_version: 1,
        result: 'no_change',
        series_added: 0,
        name_events_added: 0,
        rename_requests_added: 0,
        purpose_events_added: 0,
        purpose_requests_added: 0,
        reservations_added: 0,
        memberships_added: 0,
        detached_memberships: 0,
        applied_at_ms: 100
      });
      db.prepare('UPDATE sensor_logical_import_applications SET document_sha256=?, result_blob=?, result_hash=?').run(
        'b'.repeat(64), validResult.bytes, validResult.sha256
      );
      expect(() => checkImportApplications(db)).toThrow(/document_sha256 mismatch/);

      db.close();
    });
  });

  describe('Streaming Content-Hash Registry and 1:1 Gap Integrity', () => {
    test('checkTableContentHashes rejects unincluded tables', () => {
      const db = new Database(':memory:');
      createDlaSchema(db);

      expect(() => checkTableContentHashes(db, 'unincluded_table_xyz')).toThrow(/Cannot stream content hashes for unincluded table/);

      db.close();
    });

    test('sensor_events 1:1 gap integrity rejects non-gap events with gap range end', () => {
      const db = new Database(':memory:');
      createDlaSchema(db);
      db.pragma('foreign_keys = OFF');

      db.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1, 'p1', 'g1', 1, 'a'.repeat(64), 'reading', 't1', 'temp', 'c1', 'ca1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:01Z',
        20.0, 'C', 20.0, 'C', null, null
      );
      // Unexpected gap marker row for non-gap event
      db.prepare('INSERT INTO sensor_gap_markers VALUES (?, ?, ?, ?, ?)').run(
        'p1', 'g1', 1, 5, 'reason'
      );

      expect(() => checkTableContentHashes(db, 'sensor_events')).toThrow(/Non-gap event has unexpected sensor_gap_markers row/);

      db.close();
    });

    test('sensor_events total gap markers count mismatch throws', () => {
      const db = new Database(':memory:');
      createDlaSchema(db);
      db.pragma('foreign_keys = OFF');

      // 0 gap events in sensor_events, but 1 row in sensor_gap_markers
      db.prepare('INSERT INTO sensor_gap_markers VALUES (?, ?, ?, ?, ?)').run(
        'p1', 'g1', 10, 15, 'reason'
      );

      expect(() => checkTableContentHashes(db, 'sensor_events')).toThrow(/Gap marker row count does not match sensor_events gap marker count/);

      db.close();
    });

    test('recomputable content hash verification: migration tables return recomputable: false', () => {
      const validRow = { payload_hash: 'a'.repeat(64) };
      const premapRes = verifyRecomputableContentHash('sensor_migration_premap_exclusions', validRow);
      expect(premapRes.valid).toBe(true);
      expect(premapRes.recomputable).toBe(false);
      expect(premapRes.opaque).toBe(true);

      const lineageRes = verifyRecomputableContentHash('sensor_migration_lineage', validRow);
      expect(lineageRes.valid).toBe(true);
      expect(lineageRes.recomputable).toBe(false);
      expect(lineageRes.opaque).toBe(true);

      const baselineRes = verifyRecomputableContentHash('sensor_migration_mapped_baseline', validRow);
      expect(baselineRes.valid).toBe(true);
      expect(baselineRes.recomputable).toBe(false);
      expect(baselineRes.opaque).toBe(true);
    });

    test('streamAllIncludedTablesContentHashes streams all 41 tables without error on clean positive fixture', () => {
      const fixture = createPositiveClosureFixture();
      expect(() => streamAllIncludedTablesContentHashes(fixture.dlaDb)).not.toThrow();

      fixture.dlaDb.close();
      fixture.v10Db.close();
    });
  });

  describe('Errors Module and Non-enumerable Detailed IDs Contract', () => {
    test('createGenericValidationError attaches check and table as enumerable and ids as non-enumerable', () => {
      const err = createGenericValidationError({
        check: 'known_terrariums',
        table: 'sensor_producers',
        message: 'Unknown terrarium ID found in sensor_producers',
        ids: {
          terrariumId: 'terra-alien-secret',
          producerId: 'producer-secret-id',
          operationId: '00000000-0000-4000-8000-000000000099'
        }
      });

      expect(err.name).toBe('DlaError');
      expect(err.code).toBe(ERROR_CODES.DLA_VALIDATION_FAILED);
      expect(err.check).toBe('known_terrariums');
      expect(err.table).toBe('sensor_producers');

      // Message does not echo logical IDs
      expect(err.message).toBe('Unknown terrarium ID found in sensor_producers');
      expect(err.message).not.toContain('terra-alien-secret');
      expect(err.message).not.toContain('producer-secret-id');

      // Details keys are strictly enumerable { check, table }
      expect(Object.keys(err.details)).toEqual(['check', 'table']);

      // JSON serialization does not contain detailed IDs
      const serialized = JSON.stringify(err.details);
      expect(serialized).toBe('{"check":"known_terrariums","table":"sensor_producers"}');
      expect(serialized).not.toContain('terra-alien-secret');
      expect(serialized).not.toContain('producer-secret-id');

      // Detailed IDs can still be inspected directly if needed via non-enumerable properties
      expect(err.details.terrariumId).toBe('terra-alien-secret');
      expect(err.terrariumId).toBe('terra-alien-secret');
    });

    test('isDlaError helper handles types and expectedCodes correctly', () => {
      const dlaErr = createDlaError(ERROR_CODES.DLA_SPEC_INVALID, 'test spec');
      expect(isDlaError(dlaErr)).toBe(true);
      expect(isDlaError(dlaErr, ERROR_CODES.DLA_SPEC_INVALID)).toBe(true);
      expect(isDlaError(dlaErr, ERROR_CODES.DLA_CODEC_INVALID)).toBe(false);

      expect(isDlaError(null)).toBe(false);
      expect(isDlaError(new Error('plain'))).toBe(false);
      expect(isDlaError({})).toBe(false);
    });

    test('legacy error factory functions work correctly', () => {
      expect(dlaSpecError('msg').code).toBe(ERROR_CODES.DLA_SPEC_INVALID);
      expect(dlaCodecError('msg').code).toBe(ERROR_CODES.DLA_CODEC_INVALID);
      expect(dlaSchemaError('msg').code).toBe(ERROR_CODES.DLA_SCHEMA_INVALID);
      expect(dlaEvidenceError('msg').code).toBe(ERROR_CODES.DLA_EVIDENCE_MISMATCH);
      expect(dlaValidationError('msg').code).toBe(ERROR_CODES.DLA_VALIDATION_FAILED);
    });
  });

  describe('Watermark Lineage and Operations Validation Edge Cases', () => {
    test('checkAssignmentScopeReservations catches missing operation and scope mismatch', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT PRIMARY KEY, phase TEXT)');
      db.exec('CREATE TABLE sensor_assignment_scope_reservations (operation_id TEXT, terrarium TEXT, label TEXT, reserved_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_assignment_entries (operation_id TEXT, ordinal INTEGER, kind TEXT, terrarium TEXT, label TEXT)');

      // Missing operation
      db.prepare('INSERT INTO sensor_assignment_scope_reservations VALUES (?, ?, ?, ?)').run(
        'missing-op', 'terra', 'temp', 100
      );
      expect(() => checkAssignmentScopeReservations(db)).toThrow(/Scope reservation references missing operation/);

      // Scope mismatch with added entry
      const opId = '00000000-0000-4000-8000-000000000001';
      db.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?)').run(opId, 'committed');
      db.prepare('UPDATE sensor_assignment_scope_reservations SET operation_id=?, terrarium=?, label=?').run(
        opId, 'terra-scope', 'label-scope'
      );
      expect(() => checkAssignmentScopeReservations(db)).toThrow(/Scope reservation does not match added assignment entries/);

      // Happy path: matching added entry
      db.prepare("INSERT INTO sensor_assignment_entries VALUES (?, 0, 'added', 'terra-scope', 'label-scope')").run(opId);
      expect(() => checkAssignmentScopeReservations(db)).not.toThrow();

      db.close();
    });

    test('publications, artifacts, and receipts reject cancelled operations', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT PRIMARY KEY, phase TEXT, published_at_ms INTEGER, acknowledged_at_ms INTEGER, switched_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_assignment_publications (operation_id TEXT, publication_hash TEXT, published_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_assignment_artifacts (operation_id TEXT, authorization_hash TEXT, authorization_expires_at INTEGER, grant_hash TEXT, grant_expires_at INTEGER, created_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_assignment_receipts (operation_id TEXT, receipt_hash TEXT, accepted_at_ms INTEGER)');

      const opId = '00000000-0000-4000-8000-000000000001';
      db.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?, ?, ?, ?)').run(
        opId, 'cancelled', 100, 100, 100
      );

      // Cancelled publication
      db.prepare('INSERT INTO sensor_assignment_publications VALUES (?, ?, ?)').run(
        opId, 'a'.repeat(64), 100
      );
      expect(() => checkPublicationsArtifactsReceipts(db)).toThrow(/Publication cannot belong to cancelled operation/);

      // Cancelled artifact
      db.prepare('DELETE FROM sensor_assignment_publications').run();
      db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?, ?, ?, ?, ?, ?)').run(
        opId, 'a'.repeat(64), 999, 'b'.repeat(64), 999, 100
      );
      expect(() => checkPublicationsArtifactsReceipts(db)).toThrow(/Artifact cannot belong to cancelled operation/);

      // Cancelled receipt
      db.prepare('DELETE FROM sensor_assignment_artifacts').run();
      db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?, ?, ?)').run(
        opId, 'c'.repeat(64), 100
      );
      expect(() => checkPublicationsArtifactsReceipts(db)).toThrow(/Receipt cannot belong to cancelled operation/);

      // Null timestamp branches
      db.prepare('DELETE FROM sensor_assignment_receipts').run();
      db.prepare("UPDATE sensor_assignment_operations SET phase='committed', published_at_ms=NULL, acknowledged_at_ms=NULL, switched_at_ms=NULL").run();
      db.prepare('INSERT INTO sensor_assignment_publications VALUES (?, ?, ?)').run(opId, 'a'.repeat(64), null);
      expect(() => checkPublicationsArtifactsReceipts(db)).toThrow(/Publication requires non-null published timestamp/);

      db.prepare('DELETE FROM sensor_assignment_publications').run();
      db.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?, ?, ?, ?, ?, ?)').run(opId, 'a'.repeat(64), 1, 'b'.repeat(64), 1, null);
      expect(() => checkPublicationsArtifactsReceipts(db)).toThrow(/Artifact requires non-null acknowledged timestamp/);

      db.prepare('DELETE FROM sensor_assignment_artifacts').run();
      db.prepare('INSERT INTO sensor_assignment_receipts VALUES (?, ?, ?)').run(opId, 'c'.repeat(64), null);
      expect(() => checkPublicationsArtifactsReceipts(db)).toThrow(/Receipt operation requires non-null acknowledgedAt timestamp/);

      db.prepare('UPDATE sensor_assignment_operations SET acknowledged_at_ms=100').run();
      expect(() => checkPublicationsArtifactsReceipts(db)).toThrow(/Receipt requires non-null switched and accepted timestamps/);

      db.close();
    });

    test('watermark lineage edge cases: uncommitted operation, non-replaced kind, sequence bounds', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT PRIMARY KEY, node_id TEXT, desired_hash TEXT, committed_at_ms INTEGER, phase TEXT, blocked_code TEXT)');
      db.exec('CREATE TABLE sensor_assignment_entries (operation_id TEXT, ordinal INTEGER, kind TEXT, old_producer_id TEXT, old_generation_id TEXT, terrarium TEXT, label TEXT, old_fence INTEGER, old_purpose TEXT, old_config_revision_id TEXT, old_config_hash TEXT, old_calibration_revision_id TEXT, old_calibration_hash TEXT)');
      db.exec('CREATE TABLE sensor_assignment_closing_watermarks (operation_id TEXT, entry_ordinal INTEGER, producer_id TEXT, generation_id TEXT, terrarium TEXT, label TEXT, fence INTEGER, purpose TEXT, config_revision_id TEXT, config_hash TEXT, calibration_revision_id TEXT, calibration_hash TEXT, server_max_sequence INTEGER, final_sequence INTEGER)');
      db.exec('CREATE TABLE sensor_events (producer_id TEXT, generation_id TEXT, sequence INTEGER)');
      db.exec('CREATE TABLE sensor_gap_markers (producer_id TEXT, generation_id TEXT, range_end INTEGER)');

      const opId = '00000000-0000-4000-8000-000000000001';
      // 1. Uncommitted operation
      db.prepare("INSERT INTO sensor_assignment_operations VALUES (?, 'node-1', 'dh', 100, ?, ?)").run(opId, 'requested', null);
      db.prepare("INSERT INTO sensor_assignment_entries VALUES (?, 0, 'replaced', 'p1', 'g1', 't1', 'l1', 1, 'capture', 'c1', 'ch', 'ca1', 'cah')").run(opId);
      db.prepare("INSERT INTO sensor_assignment_closing_watermarks VALUES (?, 0, 'p1', 'g1', 't1', 'l1', 1, 'capture', 'c1', 'ch', 'ca1', 'cah', 5, 5)").run(opId);

      expect(() => checkWatermarksAndEntries(db)).toThrow(/Closing watermark must reference unblocked committed operation/);

      // 2. Blocked operation
      db.prepare("UPDATE sensor_assignment_operations SET phase='committed', blocked_code='TIMEOUT'").run();
      expect(() => checkWatermarksAndEntries(db)).toThrow(/Closing watermark must reference unblocked committed operation/);

      // 3. Entry kind not in ('replaced', 'removed')
      db.prepare('UPDATE sensor_assignment_operations SET blocked_code=NULL').run();
      db.prepare("UPDATE sensor_assignment_entries SET kind='added' WHERE ordinal=0").run();
      db.prepare("INSERT INTO sensor_assignment_entries VALUES (?, 1, 'replaced', 'p1', 'g1', 't1', 'l1', 1, 'capture', 'c1', 'ch', 'ca1', 'cah')").run(opId);
      expect(() => checkWatermarksAndEntries(db)).toThrow(/Closing watermark must match replaced or removed entry/);
      db.prepare('DELETE FROM sensor_assignment_entries WHERE ordinal=1').run();
      db.prepare("UPDATE sensor_assignment_entries SET kind='replaced' WHERE ordinal=0").run();

      // 4. server_max_sequence does not match events and gaps
      db.prepare("UPDATE sensor_assignment_entries SET kind='replaced'").run();
      db.prepare("INSERT INTO sensor_events VALUES ('p1', 'g1', 10)").run();
      expect(() => checkWatermarksAndEntries(db)).toThrow(/exceeds watermark final_sequence seal/);

      // 5. server_max_sequence exceeds final_sequence
      db.prepare('UPDATE sensor_assignment_closing_watermarks SET server_max_sequence=10, final_sequence=5').run();
      expect(() => checkWatermarksAndEntries(db)).toThrow(/server_max_sequence exceeds final_sequence/);

      // 6. Watermark count mismatch
      db.prepare('DELETE FROM sensor_assignment_closing_watermarks').run();
      expect(() => checkWatermarksAndEntries(db)).toThrow(/Committed operation watermark count/);

      // 7. Watermark happy path with 0 events and 0 gaps (covering null max_seq fallback branch)
      db.prepare('DELETE FROM sensor_assignment_entries').run();
      db.prepare('DELETE FROM sensor_events').run();
      db.prepare('DELETE FROM sensor_gap_markers').run();
      db.prepare("UPDATE sensor_assignment_operations SET phase='committed'").run();
      db.prepare("INSERT INTO sensor_assignment_entries VALUES (?, 0, 'replaced', 'p-zero', 'g-zero', 't1', 'l1', 1, 'capture', 'c1', 'ch', 'ca1', 'cah')").run(opId);
      db.prepare("INSERT INTO sensor_assignment_closing_watermarks VALUES (?, 0, 'p-zero', 'g-zero', 't1', 'l1', 1, 'capture', 'c1', 'ch', 'ca1', 'cah', 0, 0)").run(opId);
      expect(() => checkWatermarksAndEntries(db)).not.toThrow();

      db.close();
    });

    test('checkUnresolvedOperations, staged, and single active checks', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT PRIMARY KEY, phase TEXT, blocked_code TEXT)');
      db.exec('CREATE TABLE sensor_generations (producer_id TEXT, generation_id TEXT, terrarium_id TEXT, label TEXT, purpose TEXT, state TEXT)');
      db.exec('CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY, terrarium_id TEXT, recorded_label TEXT, status TEXT)');

      // Unresolved operation
      db.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?, ?)').run('op1', 'published', null);
      expect(() => checkUnresolvedOperations(db)).toThrow(/Unresolved or blocked assignment operation found/);

      db.prepare("UPDATE sensor_assignment_operations SET phase='committed', blocked_code='TIMEOUT'").run();
      expect(() => checkUnresolvedOperations(db)).toThrow(/Unresolved or blocked assignment operation found/);

      db.prepare('DELETE FROM sensor_assignment_operations').run();
      expect(() => checkUnresolvedOperations(db)).not.toThrow();

      // Staged generation
      db.prepare("INSERT INTO sensor_generations VALUES ('p1', 'g1', 't1', 'l1', 'capture', 'staged')").run();
      expect(() => checkStagedGenerationsAndSeries(db)).toThrow(/Staged capture generation found/);

      db.prepare("UPDATE sensor_generations SET state='active'").run();
      // Staged series
      db.prepare("INSERT INTO sensor_logical_series VALUES ('s1', 't1', 'l1', 'staged')").run();
      expect(() => checkStagedGenerationsAndSeries(db)).toThrow(/Staged series found/);

      db.prepare("UPDATE sensor_logical_series SET status='active'").run();
      expect(() => checkStagedGenerationsAndSeries(db)).not.toThrow();

      // Multiple active generations
      db.prepare("INSERT INTO sensor_generations VALUES ('p2', 'g2', 't1', 'l1', 'capture', 'active')").run();
      expect(() => checkSingleActiveGenerationsAndSeries(db)).toThrow(/Multiple active capture generations for scope/);

      db.prepare("DELETE FROM sensor_generations WHERE producer_id='p2'").run();
      // Multiple active series
      db.prepare("INSERT INTO sensor_logical_series VALUES ('s2', 't1', 'l1', 'active')").run();
      expect(() => checkSingleActiveGenerationsAndSeries(db)).toThrow(/Multiple active series for scope/);

      db.close();
    });
  });

  describe('Exhaustive Module Branch Coverage', () => {
    test('validateDlaClosure checks db and options validity and migration checkpoints', () => {
      expect(() => validateDlaClosure(null)).toThrow(/Database handle must be provided/);
      expect(() => validateDlaClosure({})).toThrow(/Database handle must be provided/);

      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_migration_checkpoints (operation_id TEXT, phase TEXT, parent_phase TEXT, committed_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_migration_chunk_checkpoints (chunk_ordinal INTEGER, entry_count INTEGER, legacy_entry_count INTEGER, mapped_entry_count INTEGER)');

      expect(() => validateDlaClosure(db, null)).toThrow(/Options object must be provided/);
      expect(() => validateDlaClosure(db, 'invalid')).toThrow(/Options object must be provided/);

      // Check migration checkpoints parent_phase mismatch via scratch table
      db.prepare('INSERT INTO sensor_migration_checkpoints VALUES (?, ?, ?, ?)').run(
        'op1', 'epoch-transitioned', 'invalid_parent', 100
      );
      expect(() => checkMigrationCheckpoints(db)).toThrow(/Invalid parent_phase invalid_parent/);

      // Chunk checkpoint entry count accounting mismatch via scratch table
      db.prepare('DELETE FROM sensor_migration_checkpoints').run();
      db.prepare('INSERT INTO sensor_migration_chunk_checkpoints VALUES (?, ?, ?, ?)').run(
        1, 10, 5, 4
      );
      expect(() => checkMigrationCheckpoints(db)).toThrow(/Chunk checkpoint 1 entry count accounting mismatch/);

      // Check migration checkpoints parent_phase match and unlisted phase
      db.prepare('DELETE FROM sensor_migration_chunk_checkpoints').run();
      db.prepare('INSERT INTO sensor_migration_checkpoints VALUES (?, ?, ?, ?)').run('op2', 'premap-retired', null, 100);
      db.prepare('INSERT INTO sensor_migration_checkpoints VALUES (?, ?, ?, ?)').run('op3', 'custom-phase', null, 100);
      expect(() => checkMigrationCheckpoints(db)).not.toThrow();

      db.close();
    });

    test('name and purpose chains version jump, hash mismatch, and tip checks', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_name_events (event_id TEXT, operation_id TEXT, series_id TEXT, prior_name TEXT, new_name TEXT, prior_version INTEGER, new_version INTEGER, request_sha256 TEXT, created_at_ms INTEGER, entry_sha256 TEXT)');
      db.exec('CREATE TABLE sensor_logical_purpose_events (event_id TEXT, operation_id TEXT, series_id TEXT, prior_purpose TEXT, new_purpose TEXT, prior_version INTEGER, new_version INTEGER, request_sha256 TEXT, created_at_ms INTEGER, entry_sha256 TEXT)');
      const seriesId = 's1';

      // Name events chain: name_version > 1 with 0 events
      expect(() => checkNameEventsChain(db, { series_id: seriesId, name_version: 2 })).toThrow(/has name_version 2 but no name events/);

      // Name events chain: version jump (1 -> 3)
      db.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'ne1', '00000000-0000-4000-8000-000000000001', seriesId, 'n1', 'n3', 1, 3, 'a'.repeat(64), 100, 'b'.repeat(64)
      );
      expect(() => checkNameEventsChain(db, { series_id: seriesId, name_version: 3 })).toThrow(/Name event chain broken/);

      // Name events chain: hash mismatch
      db.prepare('DELETE FROM sensor_logical_name_events').run();
      db.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'ne1', '00000000-0000-4000-8000-000000000001', seriesId, 'n1', 'n2', 1, 2, 'a'.repeat(64), 100, '00'.repeat(32)
      );
      expect(() => checkNameEventsChain(db, { series_id: seriesId, name_version: 2 })).toThrow(/Invalid name event entry_sha256/);

      // Purpose events chain: purpose_version > 1 with 0 events
      expect(() => checkPurposeEventsChain(db, { series_id: seriesId, purpose_version: 2 })).toThrow(/has purpose_version 2 but no purpose events/);

      // Purpose events chain: version jump
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'pe1', '00000000-0000-4000-8000-000000000001', seriesId, 'p1', 'p3', 1, 3, 'a'.repeat(64), 100, 'b'.repeat(64)
      );
      expect(() => checkPurposeEventsChain(db, { series_id: seriesId, purpose_version: 3 })).toThrow(/Purpose event chain broken/);

      // Purpose events chain: hash mismatch
      db.prepare('DELETE FROM sensor_logical_purpose_events').run();
      db.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'pe1', '00000000-0000-4000-8000-000000000001', seriesId, 'p1', 'p2', 1, 2, 'a'.repeat(64), 100, '00'.repeat(32)
      );
      expect(() => checkPurposeEventsChain(db, { series_id: seriesId, purpose_version: 2 })).toThrow(/Invalid purpose event entry_sha256/);

      // Purpose events chain: tip mismatch
      const { canonicalBytes } = require('../lib/sensor-logical-series-canonical');
      const validEvt = {
        event_id: 'pe1',
        operation_id: '00000000-0000-4000-8000-000000000001',
        series_id: seriesId,
        prior_purpose: 'p1',
        new_purpose: 'p2',
        prior_version: 1,
        new_version: 2,
        request_sha256: 'a'.repeat(64),
        created_at_ms: 100
      };
      const validHash = sha256(canonicalBytes(validEvt));
      db.prepare('UPDATE sensor_logical_purpose_events SET entry_sha256=?').run(validHash);
      expect(() => checkPurposeEventsChain(db, { series_id: seriesId, purpose_version: 4 })).toThrow(/Purpose event chain tip does not match/);

      db.close();
    });

    test('content hash validation for corrupted table rows', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_events (event_rowid INTEGER, producer_id TEXT, generation_id TEXT, sequence INTEGER, payload_hash TEXT, event_type TEXT, terrarium_id TEXT, label TEXT, config_revision_id TEXT, calibration_revision_id TEXT, observed_at_utc TEXT, original_timestamp TEXT, source_timezone TEXT, received_at_utc TEXT, raw_value REAL, raw_unit TEXT, calibrated_value REAL, calibrated_unit TEXT, heater_state TEXT, heater_reason TEXT)');
      db.exec('CREATE TABLE sensor_gap_markers (producer_id TEXT, generation_id TEXT, sequence INTEGER, range_end INTEGER, reason TEXT)');
      db.exec('CREATE TABLE sensor_config_revisions (revision_id TEXT, terrarium_id TEXT, label TEXT, payload_json TEXT, payload_hash TEXT, created_at_ms INTEGER)');

      // Corrupt event payload_hash with 64-char hex that fails hash computation
      db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1, 'p1', 'g1', 1, '00'.repeat(32), 'reading', 't1', 'temp', 'c1', 'ca1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:01Z',
        20.0, 'C', 20.0, 'C', null, null
      );
      expect(() => checkTableContentHashes(db, 'sensor_events')).toThrow(/payload_hash mismatch/);

      // Corrupt config revision payload_hash
      db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run(
        'c1', 't1', 'temp', '{}', '00'.repeat(32), 100
      );
      expect(() => checkTableContentHashes(db, 'sensor_config_revisions')).toThrow(/Hash mismatch/);

      db.close();
    });

    test('intents canonical digests and series ID mismatch checks', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_intents (operation_id TEXT, contract_version TEXT, intent_blob BLOB, intent_hash TEXT, series_id TEXT, created_at_ms INTEGER)');
      db.exec('CREATE TABLE sensor_logical_series (series_id TEXT)');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT, phase TEXT)');
      const canonical = require('../lib/sensor-logical-series-canonical');
      const opId = '00000000-0000-4000-8000-000000000001';

      const validDoc = canonical.canonicalLogicalAssignment({
        contract_version: 'sensor-logical-assignment-v1',
        operation_id: opId,
        node_id: 'node-1',
        base_version: '0'.repeat(64),
        destination: { channel: 0, terrarium: 'terra', name: 'Temp', purpose: 'Ambient' },
        series_id: `series-${opId}`,
        recorded_label: `series-${opId}`
      });

      // Series_id mismatch
      db.prepare('INSERT INTO sensor_logical_intents VALUES (?, ?, ?, ?, ?, ?)').run(
        opId, 'sensor-logical-assignment-v1', validDoc.bytes, validDoc.sha256, 'different-series-id', 100
      );
      expect(() => checkLogicalIntents(db)).toThrow(/Intent series_id mismatch/);

      // Non-canonical bytes mismatch with correct hash
      const nonCanonicalBlob = Buffer.from(JSON.stringify(validDoc.value, null, 2), 'utf8');
      const nonCanonicalHash = sha256(nonCanonicalBlob);
      db.prepare('UPDATE sensor_logical_intents SET intent_blob=?, intent_hash=?, series_id=?').run(
        nonCanonicalBlob, nonCanonicalHash, validDoc.value.series_id
      );
      expect(() => checkLogicalIntents(db)).toThrow(/Intent blob bytes mismatch canonical format/);

      db.close();
    });

    test('checkImportApplications non-canonical result bytes mismatch', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_logical_import_applications (document_sha256 TEXT PRIMARY KEY, operation_id TEXT, archive_version INTEGER, result_blob BLOB, result_hash TEXT, applied_at_ms INTEGER)');
      const opId = '00000000-0000-4000-8000-000000000001';
      const { canonicalImportApplicationResult } = require('../lib/sensor-authority-schema-v10');
      const validResult = canonicalImportApplicationResult({
        contract_version: 'sensor-logical-series-import-application-v1',
        operation_id: opId,
        document_sha256: 'a'.repeat(64),
        archive_version: 1,
        result: 'no_change',
        series_added: 0,
        name_events_added: 0,
        rename_requests_added: 0,
        purpose_events_added: 0,
        purpose_requests_added: 0,
        reservations_added: 0,
        memberships_added: 0,
        detached_memberships: 0,
        applied_at_ms: 100
      });

      const nonCanonicalResultBlob = Buffer.from(JSON.stringify(validResult.value, null, 2), 'utf8');
      const nonCanonicalResultHash = sha256(nonCanonicalResultBlob);
      db.prepare('INSERT INTO sensor_logical_import_applications VALUES (?, ?, ?, ?, ?, ?)').run(
        validResult.value.document_sha256, opId, 1, nonCanonicalResultBlob, nonCanonicalResultHash, 100
      );
      expect(() => checkImportApplications(db)).toThrow(/Import application result bytes mismatch canonical format/);

      // Valid canonical bytes matches columns (happy path)
      db.prepare('UPDATE sensor_logical_import_applications SET result_blob=?, result_hash=?').run(
        validResult.bytes, validResult.sha256
      );
      expect(() => checkImportApplications(db)).not.toThrow();

      // 1. operation_id mismatch
      db.prepare('UPDATE sensor_logical_import_applications SET operation_id=?').run('other-op-id');
      expect(() => checkImportApplications(db)).toThrow(/operation_id mismatch/);
      db.prepare('UPDATE sensor_logical_import_applications SET operation_id=?').run(opId);

      // 2. document_sha256 mismatch
      db.prepare('UPDATE sensor_logical_import_applications SET document_sha256=?').run('b'.repeat(64));
      expect(() => checkImportApplications(db)).toThrow(/document_sha256 mismatch/);
      db.prepare('UPDATE sensor_logical_import_applications SET document_sha256=?').run(validResult.value.document_sha256);

      // 3. archive_version mismatch
      db.prepare('UPDATE sensor_logical_import_applications SET archive_version=?').run(2);
      expect(() => checkImportApplications(db)).toThrow(/archive_version mismatch/);
      db.prepare('UPDATE sensor_logical_import_applications SET archive_version=?').run(1);

      // 4. applied_at_ms mismatch
      db.prepare('UPDATE sensor_logical_import_applications SET applied_at_ms=?').run(999);
      expect(() => checkImportApplications(db)).toThrow(/applied_at_ms mismatch/);

      db.close();
    });

    test('memberships residue check with uncancelled operation throws', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT, phase TEXT)');
      db.exec('CREATE TABLE sensor_assignment_entries (operation_id TEXT, ordinal INTEGER, kind TEXT, terrarium TEXT, label TEXT, new_producer_id TEXT)');
      db.exec('CREATE TABLE sensor_logical_memberships (series_id TEXT, producer_id TEXT, terrarium_id TEXT, recorded_label TEXT, reason TEXT, linked_at_ms INTEGER)');
      db.exec("CREATE TABLE sensor_logical_series (series_id TEXT, status TEXT); INSERT INTO sensor_logical_series VALUES ('s1','active')");

      const opId = '00000000-0000-4000-8000-000000000001';
      db.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?)').run(
        opId, 'requested'
      );
      db.prepare("INSERT INTO sensor_assignment_entries VALUES (?, 0, 'added', 'terra', 'temp', ?)").run(
        opId, 'prod-uncancelled'
      );
      db.prepare('INSERT INTO sensor_logical_memberships VALUES (?, ?, ?, ?, ?, ?)').run(
        's1', 'prod-uncancelled', 'terra', 'temp', 'assignment', 100
      );

      expect(() => checkMembershipsResidue(db, [])).toThrow(/only all-cancelled assignment entries may be omitted/);

      db.close();
    });

    test('guards inventory helper with objects as input', () => {
      const triggers = [
        { name: 'migration_checkpoints_append_only_update' },
        { name: 'sensor_assignment_immutable_requests' }
      ];
      const audit = verifyGuardsInventory(triggers);
      expect(audit.valid).toBe(false);
      expect(audit.missingKeys.length).toBeGreaterThan(0);
    });

    test('errors edge cases: table in details and undefined in ids', () => {
      const err = new DlaError(ERROR_CODES.DLA_VALIDATION_FAILED, 'msg', { check: 'chk', table: 'tbl' });
      expect(err.check).toBe('chk');
      expect(err.table).toBe('tbl');

      const errNull = new DlaError(ERROR_CODES.DLA_VALIDATION_FAILED, 'msg', null);
      expect(errNull.check).toBeUndefined();

      const errStr = new DlaError(ERROR_CODES.DLA_VALIDATION_FAILED, 'msg', 'not-object');
      expect(errStr.check).toBeUndefined();

      const err2 = createGenericValidationError({
        check: 'chk2',
        table: null,
        ids: { a: undefined, b: 42 }
      });
      expect(err2.details.table).toBeNull();
      expect(err2.details.a).toBeUndefined();
      expect(err2.details.b).toBe(42);

      const errDefault = createGenericValidationError({ check: 'chk3' });
      expect(errDefault.message).toBe('DLA closure validation failed');
    });

    test('checkWatermarksAndEntries throws when present coverage is less than recorded server_max_sequence', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE sensor_assignment_operations (operation_id TEXT PRIMARY KEY, node_id TEXT, desired_hash TEXT, committed_at_ms INTEGER, phase TEXT, blocked_code TEXT)');
      db.exec('CREATE TABLE sensor_assignment_entries (operation_id TEXT, ordinal INTEGER, kind TEXT, old_producer_id TEXT, old_generation_id TEXT, terrarium TEXT, label TEXT, old_fence INTEGER, old_purpose TEXT, old_config_revision_id TEXT, old_config_hash TEXT, old_calibration_revision_id TEXT, old_calibration_hash TEXT)');
      db.exec('CREATE TABLE sensor_assignment_closing_watermarks (operation_id TEXT, entry_ordinal INTEGER, producer_id TEXT, generation_id TEXT, terrarium TEXT, label TEXT, fence INTEGER, purpose TEXT, config_revision_id TEXT, config_hash TEXT, calibration_revision_id TEXT, calibration_hash TEXT, server_max_sequence INTEGER, final_sequence INTEGER)');
      db.exec('CREATE TABLE sensor_events (producer_id TEXT, generation_id TEXT, sequence INTEGER)');
      db.exec('CREATE TABLE sensor_gap_markers (producer_id TEXT, generation_id TEXT, range_end INTEGER)');

      const opId = '00000000-0000-4000-8000-000000000001';
      db.prepare("INSERT INTO sensor_assignment_operations VALUES (?, 'node-1', 'dh', 100, 'committed', NULL)").run(opId);
      db.prepare("INSERT INTO sensor_assignment_entries VALUES (?, 0, 'replaced', 'p1', 'g1', 't1', 'l1', 1, 'capture', 'c1', 'ch', 'ca1', 'cah')").run(opId);
      db.prepare("INSERT INTO sensor_assignment_closing_watermarks VALUES (?, 0, 'p1', 'g1', 't1', 'l1', 1, 'capture', 'c1', 'ch', 'ca1', 'cah', 5, 10)").run(opId);
      db.prepare("INSERT INTO sensor_events VALUES ('p1', 'g1', 2)").run();

      expect(() => checkWatermarksAndEntries(db)).toThrow(/Present telemetry coverage is less than watermark recorded server_max_sequence/);
      db.close();
    });

    test('auditGuardsRegistry functions test concrete guard failures', checkGuardFailureFixture);
    test('guard bindings execute retained pointer and state predicates', checkStateBindingFixture);
    test('logical guards bind historical requests and values', checkLogicalReplayFixture);
    test('membership projection compares every field and exact filter presence', checkFullMembershipFixture);
    test('DLA reuses source logical invariants without echoing private IDs', checkSharedLogicalStateFixture);

    test('legitimate retired-tail replay with seal > serverMax passes, while sequence > seal rejects', checkRetiredTailFixture);
  });
});
