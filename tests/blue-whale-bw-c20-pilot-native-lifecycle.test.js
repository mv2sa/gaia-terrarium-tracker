'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
const {
  createPilotDbFixture,
  sha256Hex
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  DROPPED_TABLES
} = require('../lib/sensor-authority-dla/source-spec');
const {
  createDeterministicClock,
  exercisePilotCredentialLifecycleWorkflows
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-lifecycle-workflows');

describe('BW-C20 Pilot Native Credential & Coordinator Lifecycle Qualifications', () => {
  let tmpDir;
  let fixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-lifecycle-test-'));
    fs.chmodSync(tmpDir, 0o700);
    fixture = createPilotDbFixture({
      scratchRoot: tmpDir,
      scale: 16,
      terrariumId: 'habitat-forest-alpha'
    });
  });

  afterEach(() => {
    if (fixture) {
      fixture.close();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Native Credential & Coordinator Workflows Execution', () => {
    test('exercises complete public lifecycle and records all 6 dropped-table payload-free witnesses', async () => {
      const secretsExposed = [];
      const primaryTerrarium = 'habitat-forest-alpha';
      const secondaryTerrarium = 'habitat-canopy-beta';

      const result = await exercisePilotCredentialLifecycleWorkflows({
        pilotFixture: fixture,
        terrariumId: primaryTerrarium,
        secondaryTerrariumId: secondaryTerrarium,
        secretsExposed
      });

      expect(result.status).toBe('PASSED');
      expect(result.workflow).toBe('pilot-credential-coordinator-lifecycle');
      expect(result.executed).toEqual([
        'unknown-terrarium-rejected',
        'enroll-node',
        'register-credential-metadata-pending',
        'claim-nonce-batch',
        'replayed-nonce-rejected',
        'claim-authenticated-nonce',
        'proof-prepare',
        'unauthorized-proof-rejected',
        'proof-prove',
        'activate-pending-credential',
        'revoke-credential',
        'finalize-credential',
        'abort-pending-credential',
        'coordinator-begin-draining',
        'coordinator-hold',
        'coordinator-heartbeat',
        'coordinator-recover-stale-blocked',
        'coordinator-release-maintenance',
        'forced-rollback-no-advance'
      ]);

      // All 6 dropped tables must be touched and witnessed
      const sortedSpecDropped = [...DROPPED_TABLES].sort();
      expect(result.droppedTouches).toEqual(sortedSpecDropped);
      expect(result.droppedTouches).toHaveLength(6);

      // Redacted proof summary: zero raw secret or challenge payloads
      expect(result.proofSummary).toEqual({
        modesExercised: ['prepare', 'prove'],
        proofCompleted: true
      });
      expect(result.proofSummary.challenge).toBeUndefined();
      expect(result.proofSummary.secret).toBeUndefined();

      // Witness sequences are contiguous and match journal entries
      expect(result.witnessSequences.length).toBeGreaterThanOrEqual(16);
      const journalRows = fixture.db.prepare(
        'SELECT sequence, transaction_id, digest, parent_digest, transaction_json FROM _bw_journal ORDER BY sequence'
      ).all();
      expect(journalRows.length).toBe(result.witnessSequences.length);

      for (let i = 0; i < journalRows.length; i += 1) {
        expect(journalRows[i].sequence.toString()).toBe(result.witnessSequences[i]);
      }
    });
  });

  describe('2. Payload-Free Witnesses & Secret Zero-Leak Invariants', () => {
    test('ensures zero credential payload, private bytes, nonces, or challenges leak to journal wire', async () => {
      const secretsExposed = [];
      await exercisePilotCredentialLifecycleWorkflows({
        pilotFixture: fixture,
        terrariumId: 'habitat-forest-alpha',
        secondaryTerrariumId: 'habitat-canopy-beta',
        secretsExposed
      });

      expect(secretsExposed.length).toBeGreaterThan(0);
      const journalRows = fixture.db.prepare(
        'SELECT sequence, transaction_json FROM _bw_journal ORDER BY sequence'
      ).all();

      const specDroppedSet = new Set(DROPPED_TABLES);
      const protectedValues = [
        ...fixture.db.prepare('SELECT nonce FROM sensor_credential_nonces').all().map(row => row.nonce),
        ...fixture.db.prepare('SELECT challenge FROM sensor_credential_proofs').all().map(row => row.challenge)
      ];

      for (const row of journalRows) {
        const wire = JSON.parse(row.transaction_json);

        // 1. txWire.changes must NEVER contain any dropped table
        for (const change of wire.changes) {
          expect(specDroppedSet.has(change.table)).toBe(false);
        }

        // 2. txWire.droppedTouches must ONLY contain table names from DROPPED_TABLES
        for (const tableName of wire.droppedTouches) {
          expect(specDroppedSet.has(tableName)).toBe(true);
        }

        // 3. ZERO secret bytes (hex, base64url, or utf8) in journal text
        for (const { secret, base64url } of secretsExposed) {
          expect(row.transaction_json.includes(base64url)).toBe(false);
          expect(row.transaction_json.includes(secret.toString('hex'))).toBe(false);
        }
        for (const value of protectedValues) expect(row.transaction_json.includes(value)).toBe(false);

        // 4. Zero credential row payloads in changes
        const touchedDropped = wire.droppedTouches;
        if (touchedDropped.includes('sensor_node_credentials')) {
          expect(row.transaction_json.includes('"credentials"')).toBe(false);
        }
      }
    });

    test('recomputed journal digest chain is contiguous and unbroken', async () => {
      await exercisePilotCredentialLifecycleWorkflows({
        pilotFixture: fixture,
        terrariumId: 'habitat-forest-alpha',
        secondaryTerrariumId: 'habitat-canopy-beta'
      });

      const journalRows = fixture.db.prepare(
        'SELECT sequence, digest, parent_digest, transaction_json FROM _bw_journal ORDER BY sequence'
      ).all();

      let prevDigest = '0'.repeat(64);
      for (const row of journalRows) {
        expect(row.parent_digest).toBe(prevDigest);
        const wire = JSON.parse(row.transaction_json);
        expect(wire.digest).toBe(row.digest);
        const { digest: _digest, ...unsigned } = wire;
        expect(sha256Hex(canonicalJson(unsigned))).toBe(row.digest);
        prevDigest = row.digest;
      }
    });
  });

  describe('3. Independent Database State & Read Query Assertions', () => {
    test('confirms physical table mutations and phase transitions match service expectations', async () => {
      await exercisePilotCredentialLifecycleWorkflows({
        pilotFixture: fixture,
        terrariumId: 'habitat-forest-alpha',
        secondaryTerrariumId: 'habitat-canopy-beta'
      });

      // 1. Node credentials: active, overlap, revoked exist
      const credStates = fixture.db.prepare(
        'SELECT DISTINCT state FROM sensor_node_credentials'
      ).all().map(r => r.state);
      expect(credStates).toContain('active');
      expect(credStates).toContain('revoked');

      // 2. Credential terrarium scopes properly linked to arbitrary terrariums
      const terrariums = fixture.db.prepare(
        'SELECT DISTINCT terrarium_id FROM sensor_credential_terrariums ORDER BY terrarium_id'
      ).all().map(r => r.terrarium_id);
      expect(terrariums).toContain('habitat-canopy-beta');
      expect(terrariums).toContain('habitat-forest-alpha');

      // 3. Nonces recorded
      const nonceCount = fixture.db.prepare(
        'SELECT count(*) as c FROM sensor_credential_nonces'
      ).get().c;
      expect(nonceCount).toBeGreaterThan(0);

      // 4. Proof challenge consumed
      const consumedProofs = fixture.db.prepare(
        'SELECT count(*) as c FROM sensor_credential_proofs WHERE consumed_at_ms IS NOT NULL'
      ).get().c;
      expect(consumedProofs).toBeGreaterThanOrEqual(1);

      // 5. Finalization row exists
      const finalizations = fixture.db.prepare(
        'SELECT count(*) as c FROM sensor_assignment_credential_finalizations'
      ).get().c;
      expect(finalizations).toBeGreaterThanOrEqual(1);

      // 6. Coordinator row was released cleanly
      const coordRows = fixture.db.prepare(
        'SELECT count(*) as c FROM sensor_writer_coordinator'
      ).get().c;
      expect(coordRows).toBe(0);
    });
  });

  describe('4. Rollback Boundaries and Negative Preconditions', () => {
    test('cursor sequence increments ONLY on successful transactions, never on rollback', () => {
      const curBefore = fixture.ledger.cursor();
      const journalBefore = fixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-test-failing-rollback',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-test-failing-rollback')
        }, () => {
          const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
          const service = createSensorAuthorityService({
            config: { enabled: true, runtimeSchema: 'v11', dbPath: fixture.dbPath },
            openStore: () => fixture.db, now: () => 1760000000000
          });
          service.registerCredentialMetadata({ credentialId: 'rollback-credential', nodeId: 'rollback-node',
            state: 'pending', allowedTerrariumIds: ['habitat-forest-alpha'] });
          expect(fixture.db.prepare('SELECT state FROM sensor_node_credentials WHERE credential_id=?').get('rollback-credential').state).toBe('pending');
          throw new Error('Forced failure to trigger rollback');
        });
      }).toThrow('Forced failure to trigger rollback');

      const curAfter = fixture.ledger.cursor();
      const journalAfter = fixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
      const touchResidual = fixture.db.prepare('SELECT count(*) as c FROM _bw_tx_touches').get().c;

      expect(curAfter.sequence).toBe(curBefore.sequence);
      expect(journalAfter).toBe(journalBefore);
      expect(touchResidual).toBe(0);
      expect(fixture.db.inTransaction).toBe(false);

      const coordCheck = fixture.db.prepare('SELECT count(*) as c FROM sensor_writer_coordinator').get().c;
      expect(coordCheck).toBe(0);
      expect(fixture.db.prepare('SELECT 1 FROM sensor_node_credentials WHERE credential_id=?').get('rollback-credential')).toBeUndefined();
      expect(fixture.db.prepare('SELECT 1 FROM sensor_credential_terrariums WHERE credential_id=?').get('rollback-credential')).toBeUndefined();
    });

    test('replayed nonces throw SENSOR_AUTH_NONCE_REPLAY without advancing cursor or journal', async () => {
      const secretStore = new Map();
      const clock = createDeterministicClock(1760000000000);
      let capturedEnrolled;

      // First transaction: enroll
      fixture.ledger.transact({
        transactionId: 'tx-enroll-for-nonce',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-enroll-for-nonce')
      }, () => {
        const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
        const service = createSensorAuthorityService({
          config: { enabled: true, runtimeSchema: 'v11', dbPath: fixture.dbPath },
          openStore: () => fixture.db,
          hashPayload: () => '0'.repeat(64),
          writeCredentialSecret: ({ credentialId, secret }) => secretStore.set(credentialId, secret),
          readCredentialSecret: ({ credentialId }) => secretStore.get(credentialId),
          deleteCredentialSecret: ({ credentialId }) => secretStore.delete(credentialId),
          validateTerrarium: id => id === 'habitat-forest-alpha',
          now: clock.now,
          randomBytes: require('crypto').randomBytes
        });
        capturedEnrolled = service.enrollNode({ allowedTerrariumIds: ['habitat-forest-alpha'] });
      });

      const nonceVal = 'a'.repeat(64);
      const curBefore = fixture.ledger.cursor();

      // Second transaction: valid nonce claim
      fixture.ledger.transact({
        transactionId: 'tx-first-nonce-claim',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-first-nonce-claim')
      }, () => {
        const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
        const service = createSensorAuthorityService({
          config: { enabled: true, runtimeSchema: 'v11', dbPath: fixture.dbPath },
          openStore: () => fixture.db,
          hashPayload: () => '0'.repeat(64),
          validateTerrarium: id => id === 'habitat-forest-alpha',
          now: clock.now
        });
        const rel = service.admitIngest();
        try {
          service.claimNonce({
            credentialId: capturedEnrolled.credentialId,
            nodeId: capturedEnrolled.nodeId,
            nonce: nonceVal,
            expiresAtMs: clock.now() + 60000,
            timestampSeconds: Math.floor(clock.now() / 1000),
            route: 'batch',
            terrariumId: 'habitat-forest-alpha',
            lease: rel.lease
          });
        } finally {
          rel();
        }
      });

      const curAfterFirst = fixture.ledger.cursor();
      expect(BigInt(curAfterFirst.sequence)).toBe(BigInt(curBefore.sequence) + 1n);

      // Third transaction: replay same nonce
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-second-nonce-replay',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-second-nonce-replay')
        }, () => {
          const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
          const service = createSensorAuthorityService({
            config: { enabled: true, runtimeSchema: 'v11', dbPath: fixture.dbPath },
            openStore: () => fixture.db,
            hashPayload: () => '0'.repeat(64),
            validateTerrarium: id => id === 'habitat-forest-alpha',
            now: clock.now
          });
          const rel = service.admitIngest();
          try {
            service.claimNonce({
              credentialId: capturedEnrolled.credentialId,
              nodeId: capturedEnrolled.nodeId,
              nonce: nonceVal,
              expiresAtMs: clock.now() + 60000,
              timestampSeconds: Math.floor(clock.now() / 1000),
              route: 'batch',
              terrariumId: 'habitat-forest-alpha',
              lease: rel.lease
            });
          } finally {
            rel();
          }
        });
      }).toThrow(/already been used/);

      const curAfterReplay = fixture.ledger.cursor();
      expect(curAfterReplay.sequence).toBe(curAfterFirst.sequence);
    });

    test('coordinator recoverStale succeeds only when monotonic clock exceeds staleAfterMs', () => {
      const clock = createDeterministicClock(1760000000000);
      const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
      const service = createSensorAuthorityService({
        config: { enabled: true, runtimeSchema: 'v11', dbPath: fixture.dbPath },
        openStore: () => fixture.db,
        hashPayload: () => '0'.repeat(64),
        validateTerrarium: () => true,
        now: clock.now,
        staleAfterMs: 60000
      });

      const opId = '00000000-0000-4000-8000-000000000055';
      fixture.ledger.transact({
        transactionId: 'tx-coord-stale-test-begin',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-coord-stale-test-begin')
      }, () => {
        service.beginMaintenance({
          operationId: opId,
          owner: 'test-owner',
          type: 'restore',
          scope: 'all'
        });
      });

      // Attempt recoverStale immediately (< 60000ms): must fail SENSOR_COORDINATOR_NOT_STALE
      expect(() => {
        service.recoverStale({
          operationId: '00000000-0000-4000-8000-000000000056',
          owner: 'recovery-agent'
        });
      }).toThrow(/Writer coordinator is not stale/);

      // Advance monotonic clock past staleAfterMs
      clock.advance(60001);

      const recOpId = '00000000-0000-4000-8000-000000000057';
      const recoverRes = fixture.ledger.transact({
        transactionId: 'tx-coord-stale-test-recover',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-coord-stale-test-recover')
      }, () => {
        return service.recoverStale({
          operationId: recOpId,
          owner: 'recovery-agent'
        });
      });

      expect(recoverRes.result.phase).toBe('blocked');
      expect(recoverRes.result.recoveredFrom).toBe(opId);

      // Release using returned id
      fixture.ledger.transact({
        transactionId: 'tx-coord-stale-test-release',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-coord-stale-test-release')
      }, () => {
        service.releaseMaintenance(recOpId);
      });

      expect(fixture.db.prepare('SELECT count(*) as c FROM sensor_writer_coordinator').get().c).toBe(0);
    });
  });

  test('owned secret cleanup retains unrelated caller entries and repeated runs do not replay old transactions', async () => {
    const secretStore = new Map([['unrelated-caller-key', Buffer.from('fixture-only-unrelated-value')]]);
    const args = { pilotFixture: fixture, terrariumId: 'habitat-forest-alpha', secondaryTerrariumId: 'habitat-canopy-beta', secretStore };
    const first = await exercisePilotCredentialLifecycleWorkflows(args);
    expect([...secretStore.keys()]).toEqual(['unrelated-caller-key']);
    const second = await exercisePilotCredentialLifecycleWorkflows(args);
    expect(BigInt(second.witnessSequences[0])).toBeGreaterThan(BigInt(first.witnessSequences.at(-1)));
    expect(second.droppedTouches).toEqual([...DROPPED_TABLES].sort());
    expect(secretStore.get('unrelated-caller-key').toString()).toBe('fixture-only-unrelated-value');
  });
});
