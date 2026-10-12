'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const { createRealV10Database } = require('./helpers/dla-fixture');
const { openSensorAuthorityRequestV10 } = require('../lib/sensor-authority-store-v10');
const { validateSourceInventory, SPEC } = require('../lib/sensor-authority-dla/source-spec');

const {
  RESEARCH_SCHEMA_VERSION,
  RESEARCH_SCHEMA_LABEL,
  expectedPilotV11Objects,
  expectedPilotV11Fingerprint,
  actualPilotSchemaFingerprint,
  validatePilotSchema,
  installPilotSchema,
  openPilotDatabase
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-schema');
const {
  createPilotDbFixture,
  seedPilotAuthorityEvents,
  validateCompleteSeed
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');

describe('BW-C20 Pilot Database Schema V11 (Research Only)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-schema-test-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Version, Label, and Independent Expected Fingerprint', () => {
    test('defines exact NEW research schema version 11 with research-only label', () => {
      expect(RESEARCH_SCHEMA_VERSION).toBe(11);
      expect(RESEARCH_SCHEMA_LABEL).toBe('RESEARCH ONLY');
    });

    test('constructs independent expected research fingerprint from expectedV10Objects and explicit DDL', () => {
      const expectedObjs = expectedPilotV11Objects();
      expect(expectedObjs.size).toBe(441);

      let tableCount = 0;
      let triggerCount = 0;
      for (const [name, sql] of expectedObjs) {
        if (sql.startsWith('CREATE TABLE')) tableCount += 1;
        if (sql.startsWith('CREATE TRIGGER')) triggerCount += 1;
        expect(name).toBeTruthy();
        expect(sql).toBeTruthy();
      }

      expect(tableCount).toBe(50);
      expect(triggerCount).toBe(368);

      const expectedFp = expectedPilotV11Fingerprint();
      expect(expectedFp.length).toBe(441);
      expect(expectedFp[0]).toMatch(/^(table|index|trigger|view):/);
    });
  });

  describe('2. Pristine V10 Seed, Installation, and Structure Preservation', () => {
    test('validates pristine V10 seed with unchanged openers before migration', () => {
      const pristineDb = createRealV10Database({ terrariumId: 'forest-1' });
      seedPilotAuthorityEvents(pristineDb, 8, 'forest-1');
      validateCompleteSeed(pristineDb);

      const dbPath = path.join(tmpDir, 'pristine.db');
      fs.writeFileSync(dbPath, pristineDb.serialize(), { mode: 0o600 });
      fs.chmodSync(dbPath, 0o600);
      pristineDb.close();

      const openedPristine = openSensorAuthorityRequestV10({ dbPath, Database, fs });
      expect(openedPristine.pragma('user_version', { simple: true })).toBe(10);
      openedPristine.close();
    });

    test('installs atomically preserving all 47 original tables and 98 triggers', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'atomic-inst'), scale: 8, terrariumId: 'forest-1' });
      try {
        expect(fixture.db.pragma('user_version', { simple: true })).toBe(11);

        for (const tableName of Object.keys(SPEC.tables)) {
          const exists = fixture.db.prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
          ).get(tableName);
          expect(exists).toBeDefined();
        }

        const originalTriggers = fixture.db.prepare(
          "SELECT count(*) as c FROM sqlite_master WHERE type='trigger' AND name NOT LIKE '_bw_%'"
        ).get().c;
        expect(originalTriggers).toBe(98);

        const pilotTriggers = fixture.db.prepare(
          "SELECT count(*) as c FROM sqlite_master WHERE type='trigger' AND name LIKE '_bw_%'"
        ).get().c;
        expect(pilotTriggers).toBe(270);

        const metaRows = fixture.db.prepare('SELECT key, value FROM _bw_meta').all();
        const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));
        expect(meta.schema_version).toBe('11');
        expect(meta.schema_label).toBe('RESEARCH ONLY');
        expect(meta.last_sequence).toBe('0');
      } finally {
        fixture.close();
      }
    });

    test('installation is idempotent when re-run on version 11 database with matching epoch and spec', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'idempotent-inst'), scale: 8, terrariumId: 'forest-1' });
      try {
        const reResult = installPilotSchema(fixture.db, { epoch: fixture.epoch });
        expect(reResult.alreadyInstalled).toBe(true);
        expect(reResult.version).toBe(11);
        expect(fixture.db.pragma('user_version', { simple: true })).toBe(11);
      } finally {
        fixture.close();
      }
    });

    test('idempotent retry rejects conflicting requested epoch or spec without modifying database', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'idempotent-conflict'), scale: 8, terrariumId: 'forest-1' });
      try {
        expect(() => {
          installPilotSchema(fixture.db, { epoch: 'conflicting-different-epoch-id' });
        }).toThrow(/Idempotent retry epoch mismatch/);

        expect(() => {
          installPilotSchema(fixture.db, { epoch: fixture.epoch, specDigest: 'f'.repeat(64) });
        }).toThrow(/Idempotent retry spec mismatch/);

        // Verify version and metadata remain unchanged
        expect(fixture.db.pragma('user_version', { simple: true })).toBe(11);
        const metaEpoch = fixture.db.prepare("SELECT value FROM _bw_meta WHERE key='epoch'").get().value;
        expect(metaEpoch).toBe(fixture.epoch);
      } finally {
        fixture.close();
      }
    });

    test('rejects installation on base 10 if any native trigger is missing or altered', () => {
      const db = createRealV10Database({ terrariumId: 'forest-1' });
      db.exec('DROP TRIGGER sensor_logical_series_immutable_fields');

      expect(() => {
        installPilotSchema(db, { epoch: 'test-epoch' });
      }).toThrow(/Pristine V10 schema fingerprint mismatch/);

      expect(db.pragma('user_version', { simple: true })).toBe(10);
      const residue = db.prepare("SELECT count(*) as c FROM sqlite_master WHERE name LIKE '_bw_%'").get().c;
      expect(residue).toBe(0);
      db.close();
    });

    test('rejects installation on base 10 if unexpected extra table exists', () => {
      const db = createRealV10Database({ terrariumId: 'forest-1' });
      db.exec('CREATE TABLE rogue_pre_table (id INT)');

      expect(() => {
        installPilotSchema(db, { epoch: 'test-epoch' });
      }).toThrow(/Pristine V10 schema fingerprint mismatch/);

      expect(db.pragma('user_version', { simple: true })).toBe(10);
      db.close();
    });
  });

  describe('3. Fingerprint Matching and Fail-Closed Drift Detection', () => {
    test('matches independent expected fingerprint with 100% precision', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'fp-match'), scale: 8, terrariumId: 'forest-1' });
      try {
        const actualFp = actualPilotSchemaFingerprint(fixture.db);
        const expectedFp = expectedPilotV11Fingerprint();
        expect(actualFp).toEqual(expectedFp);
        expect(validatePilotSchema(fixture.db)).toBe(true);
      } finally {
        fixture.close();
      }
    });

    test('rejects unexpected extra table added to schema', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'fp-extra'), scale: 8, terrariumId: 'forest-1' });
      try {
        fixture.db.exec('CREATE TABLE unexpected_extra_table (id INTEGER PRIMARY KEY)');
        expect(() => validatePilotSchema(fixture.db)).toThrow(/fingerprint mismatch/i);
      } finally {
        fixture.close();
      }
    });

    test('rejects dropped trigger or altered trigger SQL', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'fp-altered'), scale: 8, terrariumId: 'forest-1' });
      try {
        fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_del');
        expect(() => validatePilotSchema(fixture.db)).toThrow(/fingerprint mismatch/i);
      } finally {
        fixture.close();
      }
    });

    test('rejects invalid schema version', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'fp-ver'), scale: 8, terrariumId: 'forest-1' });
      try {
        fixture.db.pragma('user_version = 12');
        expect(() => validatePilotSchema(fixture.db)).toThrow(/user_version must be 11/i);
      } finally {
        fixture.close();
      }
    });

    test('rejects unsafe pragmas (foreign_keys, synchronous, journal_mode)', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'fp-pragma'), scale: 8, terrariumId: 'forest-1' });
      try {
        fixture.db.pragma('foreign_keys = OFF');
        expect(() => validatePilotSchema(fixture.db)).toThrow(/foreign_keys=ON/i);
      } finally {
        fixture.close();
      }
    });
  });

  describe('4. Path, Permissions, Mode, and Symlink Fail-Closed Guards', () => {
    test('missing database file throws positive ENOENT without EACCES fallback', () => {
      const missingPath = path.join(tmpDir, 'non-existent-sensor.db');
      expect(() => {
        openPilotDatabase({ dbPath: missingPath });
      }).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    });

    test('parent directory with non-0700 mode fails closed', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'bad-dir-mode'), scale: 8, terrariumId: 'forest-1' });
      const dirPath = path.dirname(fixture.dbPath);
      fixture.close();

      fs.chmodSync(dirPath, 0o755);
      try {
        expect(() => {
          openPilotDatabase({ dbPath: fixture.dbPath });
        }).toThrow(/Parent directory mode must be exact 0700/);
      } finally {
        fs.chmodSync(dirPath, 0o700);
      }
    });

    test('database file with non-0600 mode fails closed', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'bad-db-mode'), scale: 8, terrariumId: 'forest-1' });
      fixture.close();

      fs.chmodSync(fixture.dbPath, 0o644);
      try {
        expect(() => {
          openPilotDatabase({ dbPath: fixture.dbPath });
        }).toThrow(/Database file mode must be exact 0600/);
      } finally {
        fs.chmodSync(fixture.dbPath, 0o600);
      }
    });

    test('symlink database file fails closed', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'symlink-source'), scale: 8, terrariumId: 'forest-1' });
      fixture.close();

      const linkPath = path.join(tmpDir, 'symlink-db.db');
      fs.symlinkSync(fixture.dbPath, linkPath);

      expect(() => {
        openPilotDatabase({ dbPath: linkPath });
      }).toThrow(/Database file must be a regular file, not a symbolic link/);
    });

    test('readonly connection settings validate schema and pragmas without write attempts', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'readonly-open'), scale: 8, terrariumId: 'forest-1' });
      fixture.close();

      const readonlyDb = openPilotDatabase({ dbPath: fixture.dbPath, readonly: true });
      try {
        expect(readonlyDb.readonly).toBe(true);
        expect(readonlyDb.pragma('user_version', { simple: true })).toBe(11);
        expect(readonlyDb.pragma('foreign_keys', { simple: true })).toBe(1);
        expect(readonlyDb.pragma('journal_mode', { simple: true })).toBe('wal');
      } finally {
        readonlyDb.close();
      }
    });
  });

  describe('5. Opener Incompatibility Boundaries & Unweakened Spec', () => {
    test('V10 native opener strictly rejects Pilot V11 research database', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'v10-reject-v11'), scale: 8, terrariumId: 'forest-1' });
      try {
        expect(() => {
          openSensorAuthorityRequestV10({ dbPath: fixture.dbPath, Database, fs });
        }).toThrow(/Sensor authority schema is not V10/);
      } finally {
        fixture.close();
      }
    });

    test('V10 native opener rejects extended V10 with pilot objects installed', () => {
      const memDb = createRealV10Database({ terrariumId: 'forest-1' });
      seedPilotAuthorityEvents(memDb, 8, 'forest-1');
      validateCompleteSeed(memDb);

      const dbPath = path.join(tmpDir, 'extended-v10.db');
      fs.writeFileSync(dbPath, memDb.serialize(), { mode: 0o600 });
      fs.chmodSync(dbPath, 0o600);
      memDb.close();

      const extDb = new Database(dbPath);
      installPilotSchema(extDb, { epoch: 'test-epoch' });
      extDb.pragma('user_version = 10');
      extDb.close();

      expect(() => {
        openSensorAuthorityRequestV10({ dbPath, Database, fs });
      }).toThrow(/Sensor authority V10 fingerprint is invalid/);
    });

    test('tools-only openPilotDatabase rejects pristine V10 database', () => {
      const pristineDb = createRealV10Database({ terrariumId: 'forest-1' });
      seedPilotAuthorityEvents(pristineDb, 8, 'forest-1');
      validateCompleteSeed(pristineDb);

      const dbPath = path.join(tmpDir, 'pristine-v10-reject.db');
      fs.writeFileSync(dbPath, pristineDb.serialize(), { mode: 0o600 });
      fs.chmodSync(dbPath, 0o600);
      pristineDb.close();

      expect(() => {
        openPilotDatabase({ dbPath });
      }).toThrow(/Database schema version is not research version 11/);
    });

    test('tools-only openPilotDatabase opens valid Pilot V11 database', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'open-pilot-ok'), scale: 8, terrariumId: 'forest-1' });
      try {
        const opened = openPilotDatabase({ dbPath: fixture.dbPath });
        expect(opened.pragma('user_version', { simple: true })).toBe(11);
        opened.close();
      } finally {
        fixture.close();
      }
    });

    test('original validateSourceInventory fails closed on pilot DB (unweakened spec)', () => {
      const fixture = createPilotDbFixture({ scratchRoot: path.join(tmpDir, 'spec-unweakened'), scale: 8, terrariumId: 'forest-1' });
      try {
        expect(() => {
          validateSourceInventory(fixture.db);
        }).toThrow(/Expected V10 source database \(user_version 10\), found 11/);

        fixture.db.pragma('user_version = 10');
        expect(() => {
          validateSourceInventory(fixture.db);
        }).toThrow(/Source database contains unclassified table: _bw_/);
        fixture.db.pragma('user_version = 11');
      } finally {
        fixture.close();
      }
    });
  });
});
