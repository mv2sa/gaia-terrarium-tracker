'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createPilotDbFixture,
  sha256Hex
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  exercisePilotIngestWorkflows,
  exercisePilotLogicalSeriesWorkflows,
  exercisePilotAssignmentWorkflows,
  exercisePilotProcessConcurrency,
  exercisePilotProcessSigkill,
  runPilotDbQualification
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-workflows');
const {
  assertCommitted,
  readSourceLineage,
  exercisePilotProcessReplayConcurrency
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-process');

describe('BW-C20 Pilot Native DB Workflows & Runtime Qualifications', () => {
  let tmpDir;
  let fixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-native-db-test-'));
    fixture = createPilotDbFixture({ scratchRoot: tmpDir, scale: 16, terrariumId: 'forest-1' });
  });

  afterEach(() => {
    if (fixture) {
      fixture.close();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Authority Ingest Workflows & Nested Ledger Savepoints', () => {
    test('exercises ingest lifecycle with strict registry, replay, conflict, draining, and savepoint nesting', async () => {
      const result = await exercisePilotIngestWorkflows({
        pilotFixture: fixture,
        scale: 16,
        terrariumId: 'forest-1'
      });

      expect(result.status).toBe('PASSED');
      expect(result.executed).toEqual([
        'strict-registry-unknown-reject',
        'admit-ingest',
        'gap-marker-ingest',
        'exact-replay',
        'conflict-reject',
        'draining-accepts-preadmitted',
        'draining-rejects-new',
        'hold-refuses-until-drained',
        'heartbeat',
        'release-maintenance',
        'nested-ledger-savepoint'
      ]);

      // Verify nested transaction was recorded in ledger
      const cur = fixture.ledger.cursor();
      expect(BigInt(cur.sequence)).toBeGreaterThan(0n);
    });
  });

  describe('2. Logical Series Domain Workflows', () => {
    test('exercises purpose update and logical series rename under ledger transaction', () => {
      const result = exercisePilotLogicalSeriesWorkflows({
        pilotFixture: fixture,
        terrariumId: 'forest-1'
      });

      expect(result.status).toBe('PASSED');
      expect(result.executed).toEqual([
        'purpose-update-ledger-tracked',
        'series-rename-ledger-tracked'
      ]);

      // Verify purpose and rename are visible in database
      const series = fixture.db.prepare('SELECT name, purpose FROM sensor_logical_series LIMIT 1').get();
      expect(series.purpose).toBe('ambient_temperature_pilot_verified');
      expect(series.name).toBe('Pilot Primary Temperature Sensor');
    });

    test('real native Purpose nested better-sqlite3 transaction still succeeds under the ledger guard', () => {
      const { createSensorLogicalPurposeDomain } = require('../lib/sensor-logical-purpose-domain');
      const opId = require('crypto').randomUUID();

      const tx = fixture.ledger.transact({
        transactionId: `tx-purpose-nested-${opId}`,
        writerId: 'sensor-authority',
        requestDigest: sha256Hex(`req-purpose-nested-${opId}`)
      }, txDb => {
        const purposeDomain = createSensorLogicalPurposeDomain({ database: txDb });
        const series = txDb.prepare('SELECT series_id, purpose_version FROM sensor_logical_series LIMIT 1').get();
        return purposeDomain.updatePurpose({
          contract_version: 'sensor-logical-purpose-update-v1',
          operation_id: opId,
          series_id: series.series_id,
          base_purpose_version: series.purpose_version,
          purpose: 'ambient_temperature_guard_verified'
        });
      });

      expect(tx.result.result).toBe('updated');
      expect(fixture.db.inTransaction).toBe(false);
      const series = fixture.db.prepare('SELECT purpose FROM sensor_logical_series LIMIT 1').get();
      expect(series.purpose).toBe('ambient_temperature_guard_verified');
    });
  });

  describe('3. Assignment Lifecycle & Preserved Phase Boundaries', () => {
    test('exercises assign, cancel, machine fetch, acknowledge, and preserved phase receipt commit', async () => {
      const result = await exercisePilotAssignmentWorkflows({
        pilotFixture: fixture,
        terrariumId: 'forest-1'
      });

      expect(result.status).toBe('PASSED');
      expect(result.executed).toEqual([
        'logical-assign-pre-state',
        'requested-cancel-post-state',
        'premature-commit-reject',
        'fetch-publication',
        'cancel-after-publish-reject',
        'machine-acknowledge-hmac',
        'preserved-phase-boundaries-receipt-commit',
        'insufficient-watermark-durably-blocked',
        'state-events-triggers-verified',
        'reopen-durability-verified'
      ]);
    });
  });

  describe('4. Multi-Process WAL Concurrency and SIGKILL Survival', () => {
    test('two concurrent native processes commit without deadlock in WAL mode', async () => {
      const result = await exercisePilotProcessConcurrency({ dbPath: fixture.dbPath });
      expect(result.status).toBe('PASSED');
      expect(result.processesSpawned).toBe(2);
      expect(result.bothAdmittedBeforeRelease).toBe(true);
      expect(result.committedSequences.length).toBe(2);
    });

    test('recovers safely after post-commit SIGKILL with committed identity intact', () => {
      const result = exercisePilotProcessSigkill({ dbPath: fixture.dbPath });
      expect(result.status).toBe('PASSED');
      expect(result.signal).toBe('SIGKILL');
      expect(result.retainedSequence).toBeDefined();
    });

    test('converges two bounded processes racing on the EXACT transaction id to a single witness record', async () => {
      const result = await exercisePilotProcessReplayConcurrency({ dbPath: fixture.dbPath });
      expect(result.status).toBe('PASSED');
      expect(result.processesSpawned).toBe(2);
      expect(result.witnessRecords).toBe(1);
      expect(result.committedSequences.length).toBe(1);
    });

    test('fails closed when a committed event is missing its durable witness record', async () => {
      const result = await exercisePilotProcessConcurrency({ dbPath: fixture.dbPath });
      const lineage = readSourceLineage(fixture.dbPath);
      const sequence = result.committedSequences[0];
      const txId = `tx-process-${sequence}`;

      // Confirm the witness is genuinely present before tampering
      assertCommitted(fixture.dbPath, lineage, [sequence]);

      const guardSql = fixture.db.prepare(
        "SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_del'"
      ).get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_del;');
      fixture.db.prepare('DELETE FROM _bw_journal WHERE transaction_id=?').run(txId);
      fixture.db.exec(guardSql);

      expect(fixture.db.prepare('SELECT count(*) as c FROM _bw_journal WHERE transaction_id=?').get(txId).c).toBe(0);
      expect(() => assertCommitted(fixture.dbPath, lineage, [sequence]))
        .toThrow(/witness record .* is missing after reopen despite committed event/);
    }, 15000);

    test('fails closed when a committed witness digest is tampered after reopen', async () => {
      const result = await exercisePilotProcessConcurrency({ dbPath: fixture.dbPath });
      const lineage = readSourceLineage(fixture.dbPath);
      const sequence = result.committedSequences[0];
      const txId = `tx-process-${sequence}`;

      const guardSql = fixture.db.prepare(
        "SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_upd'"
      ).get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_upd;');
      fixture.db.prepare('UPDATE _bw_journal SET digest=? WHERE transaction_id=?').run('f'.repeat(64), txId);
      fixture.db.exec(guardSql);

      expect(() => assertCommitted(fixture.dbPath, lineage, [sequence]))
        .toThrow(/not an authoritative source commitment|Witness journal metadata diverges/);
    }, 15000);

    test('fails closed when a committed witness postimage payload hash is tampered after reopen', async () => {
      const result = await exercisePilotProcessConcurrency({ dbPath: fixture.dbPath });
      const lineage = readSourceLineage(fixture.dbPath);
      const sequence = result.committedSequences[0];
      const txId = `tx-process-${sequence}`;

      const row = fixture.db.prepare('SELECT transaction_json FROM _bw_journal WHERE transaction_id=?').get(txId);
      const txWire = JSON.parse(row.transaction_json);
      const change = txWire.changes.find(c => c.table === 'sensor_events' && c.key.sequence === String(sequence));
      // Tamper the payload-hash cell (index 4) to a different encoded value
      change.cells[4] = ['T', Buffer.from('deadbeef'.repeat(8), 'utf8').toString('base64')];

      const guardSql = fixture.db.prepare(
        "SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_upd'"
      ).get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_upd;');
      fixture.db.prepare('UPDATE _bw_journal SET transaction_json=? WHERE transaction_id=?')
        .run(JSON.stringify(txWire), txId);
      fixture.db.exec(guardSql);

      expect(() => assertCommitted(fixture.dbPath, lineage, [sequence]))
        .toThrow(/Payload hash mismatch|Witness journal metadata diverges|Digest verification failed/);
    }, 15000);
  });

  describe('5. Overall Pilot DB Qualification and Admission Status', () => {
    test('runs end-to-end qualification: strictly BLOCKED native admission and component research disposition', async () => {
      const qualDir = path.join(tmpDir, 'full-qual');
      const qualResult = await runPilotDbQualification({
        scratchRoot: qualDir,
        scale: 16,
        terrariumId: 'forest-1'
      });

      expect(qualResult.status).toBe('PASSED');
      expect(qualResult.nativeAdmission).toBe('BLOCKED');
      expect(qualResult.roots).toEqual({
        A: 'BLOCKED',
        N: 'BLOCKED',
        T: 'BLOCKED',
        R: 'BLOCKED'
      });
      expect(qualResult.disposition).toBe('COMPONENT_RESEARCH_COUPLED');
      expect(qualResult.counters.noO1Claim).toBe(true);
      expect(qualResult.counters.totalJournalEntries).toBeGreaterThan(0);
    });
  });
});
