'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { validateV10 } = require('../lib/sensor-authority-schema-v10');
const { createV9Fixture } = require('./helpers/sensor-authority-v10-fixture');
const { resolveSensorAuthorityConfig } = require('../lib/sensor-authority-config');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const {
  CONTRACT_VERSION,
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE,
  normalizeUuid,
  canonicalExportRecoveryMetadata,
  parseCanonicalExportRecoveryMetadata
} = require('../lib/sensor-logical-authority-export-canonical');
const {
  createSensorLogicalAuthorityExportMaintenance,
  snapshotLogicalAuthorityForExport
} = require('../lib/sensor-logical-authority-export-maintenance');

function fixture() {
  const value = createV9Fixture();
  const db = new Database(value.dbPath);
  migrateV9ToV10(db);
  db.close();
  fs.chmodSync(value.dbPath, 0o600);
  const root = fs.mkdtempSync(path.join(path.dirname(value.tempDir), 'authority-export-mnt-'));
  const authorityDir = path.join(root, 'authority');
  fs.renameSync(value.tempDir, authorityDir);
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  const snapshotParent = fs.mkdtempSync(path.join(root, 'snap-parent-'));
  fs.chmodSync(snapshotParent, 0o700);
  return {
    tempDir: root,
    authorityDir,
    dbPath: path.join(authorityDir, path.basename(value.dbPath)),
    notesDir,
    authDir: path.join(notesDir, 'auth'),
    snapshotParent
  };
}

function createTestService(fix, { enabled = true, runtimeSchema = 'v10' } = {}) {
  const config = {
    enabled,
    runtimeSchema,
    authorityDir: fix.authorityDir,
    dbPath: fix.dbPath
  };
  const service = createSensorAuthorityService({
    config,
    openStore: () => new Database(fix.dbPath),
    hashPayload: hashSensorPayload,
    readCredentialSecret: () => Buffer.alloc(32),
    randomBytes: size => Buffer.alloc(size, 1),
    validateTerrarium: () => true,
    now: () => 1000
  });
  return { config, service };
}

describe('sensor logical authority export canonical metadata', () => {
  const validOp = '11111111-1111-4111-a111-111111111111';
  const validJob = '22222222-2222-4222-b222-222222222222';

  test('normalizes lowercase UUID v4 and rejects invalid formats', () => {
    expect(normalizeUuid(validOp)).toBe(validOp);
    expect(() => normalizeUuid(123)).toThrow(/must be lowercase UUID v4/);
    expect(() => normalizeUuid('NOT-A-UUID')).toThrow(/must be lowercase UUID v4/);
    expect(() => normalizeUuid(validOp.toUpperCase())).toThrow(/must be lowercase UUID v4/);
  });

  test('canonicalExportRecoveryMetadata validates schema, keys, and values', () => {
    const canonical = canonicalExportRecoveryMetadata({
      contract_version: CONTRACT_VERSION,
      operation_id: validOp,
      job_id: validJob
    });
    expect(canonical.value).toEqual({
      contract_version: CONTRACT_VERSION,
      operation_id: validOp,
      job_id: validJob
    });
    expect(canonical.text).toBe(`{"contract_version":"${CONTRACT_VERSION}","operation_id":"${validOp}","job_id":"${validJob}"}`);
    expect(canonical.bytes).toEqual(Buffer.from(canonical.text, 'utf8'));
    expect(canonical.sha256).toMatch(/^[0-9a-f]{64}$/);

    expect(() => canonicalExportRecoveryMetadata(null)).toThrow(/must be a JSON object/);
    expect(() => canonicalExportRecoveryMetadata([])).toThrow(/must be a JSON object/);
    expect(() => canonicalExportRecoveryMetadata({ contract_version: CONTRACT_VERSION, operation_id: validOp })).toThrow(/unexpected keys/);
    expect(() => canonicalExportRecoveryMetadata({
      contract_version: CONTRACT_VERSION,
      operation_id: validOp,
      job_id: validJob,
      extra: true
    })).toThrow(/unexpected keys/);
    expect(() => canonicalExportRecoveryMetadata({
      contract_version: 'wrong-contract',
      operation_id: validOp,
      job_id: validJob
    })).toThrow(/contract_version must be/);
  });

  test('parseCanonicalExportRecoveryMetadata accepts valid string or Buffer and rejects malformed/non-canonical input', () => {
    const validCanonical = canonicalExportRecoveryMetadata({
      contract_version: CONTRACT_VERSION,
      operation_id: validOp,
      job_id: validJob
    });
    expect(parseCanonicalExportRecoveryMetadata(validCanonical.text).value).toEqual(validCanonical.value);
    expect(parseCanonicalExportRecoveryMetadata(validCanonical.bytes).value).toEqual(validCanonical.value);

    expect(() => parseCanonicalExportRecoveryMetadata(null)).toThrow(/is required/);
    expect(() => parseCanonicalExportRecoveryMetadata(undefined)).toThrow(/is required/);
    expect(() => parseCanonicalExportRecoveryMetadata(123)).toThrow(/must be a string or Buffer/);
    expect(() => parseCanonicalExportRecoveryMetadata('not-json')).toThrow(/not valid JSON/);

    const nonCanonical = JSON.stringify({
      job_id: validJob,
      operation_id: validOp,
      contract_version: CONTRACT_VERSION
    }, null, 2);
    expect(() => parseCanonicalExportRecoveryMetadata(nonCanonical)).toThrow(/not canonical JSON/);
  });
});

describe('sensor logical authority export maintenance', () => {
  let fix;
  const validOp = '33333333-3333-4333-8333-333333333333';
  const validJob = '44444444-4444-4444-8444-444444444444';

  beforeEach(() => {
    fix = fixture();
  });

  afterEach(() => {
    fs.rmSync(fix.tempDir, { recursive: true, force: true });
  });

  test('gate checks reject disabled authority and non-V10 runtime schema', async () => {
    const disabled = createTestService(fix, { enabled: false });
    const maintenanceDisabled = createSensorLogicalAuthorityExportMaintenance({
      config: disabled.config,
      service: disabled.service,
      Database,
      fs
    });
    await expect(maintenanceDisabled.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED', status: 503, retryable: true }));

    const v9 = createTestService(fix, { enabled: true, runtimeSchema: 'v9' });
    const maintenanceV9 = createSensorLogicalAuthorityExportMaintenance({
      config: v9.config,
      service: v9.service,
      Database,
      fs
    });
    await expect(maintenanceV9.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_V10_REQUIRED', status: 409 }));
  });

  test('validates operationId and jobId before accessing storage', async () => {
    const { config, service } = createTestService(fix);
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: 'bad-op',
      jobId: validJob
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_INVALID', status: 400 }));

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: 'bad-job'
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_INVALID', status: 400 }));
  });

  test('snapshotParent validation rejects relative paths and overlap with notes or authority directory', async () => {
    const { config, service } = createTestService(fix);
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      notesDir: fix.notesDir
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: 'relative/scratch'
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.notesDir
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.authorityDir
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
  });

  test('takes readonly snapshot after held, verifies captured coordinator row, and releases source lock before returning handle', async () => {
    const { config, service } = createTestService(fix);
    const privateParent = fs.mkdtempSync(path.join(fix.tempDir, 'export-parent-'));
    fs.chmodSync(privateParent, 0o700);

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      notesDir: fix.notesDir
    });

    const snapshot = await maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: privateParent
    });

    expect(snapshot).toBeDefined();
    expect(snapshot.pragma('query_only', { simple: true })).toBe(1);
    validateV10(snapshot);

    // Snapshot database preserves the coordinator lock captured when held
    const snapCoordinator = snapshot.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(snapCoordinator).toMatchObject({
      singleton: 1,
      operation_id: validOp,
      owner: EXPORT_OWNER,
      type: EXPORT_TYPE,
      scope: EXPORT_SCOPE,
      phase: 'held'
    });
    expect(JSON.parse(snapCoordinator.recovery_metadata)).toEqual({
      contract_version: CONTRACT_VERSION,
      operation_id: validOp,
      job_id: validJob
    });

    // Source live database has 0 coordinator locks (lock was released before snapshot returned)
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);

    // Snapshot handle close cleans up private snapshot files
    snapshot.close();
    liveDb.close();
  });

  test('bounded async hold retries while accepted writes drain, updates heartbeat, and succeeds', async () => {
    const { config, service } = createTestService(fix);
    let holdAttempts = 0;
    const heartbeats = [];
    const origHold = service.holdMaintenance.bind(service);
    const origHeartbeat = service.heartbeat.bind(service);

    service.holdMaintenance = id => {
      holdAttempts += 1;
      if (holdAttempts < 3) {
        const err = new Error('Accepted writes have not drained.');
        err.code = 'SENSOR_COORDINATOR_DRAINING';
        throw err;
      }
      return origHold(id);
    };

    service.heartbeat = id => {
      heartbeats.push(id);
      return origHeartbeat(id);
    };

    const waits = [];
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      wait: ms => { waits.push(ms); return Promise.resolve(); },
      drainBudgetMs: 5000,
      pollIntervalMs: 25
    });

    const snapshot = await maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    });

    expect(holdAttempts).toBe(3);
    expect(heartbeats.length).toBe(2);
    expect(waits).toEqual([25, 25]);
    snapshot.close();
    service.open().close();
  });

  test('drain timeout throws SENSOR_COORDINATOR_DRAIN_TIMEOUT and safely releases owned draining lock', async () => {
    const { config, service } = createTestService(fix);
    service.holdMaintenance = () => {
      const err = new Error('Accepted writes have not drained.');
      err.code = 'SENSOR_COORDINATOR_DRAINING';
      throw err;
    };

    let fakeClock = 1000;
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      now: () => fakeClock,
      wait: ms => { fakeClock += ms + 100; return Promise.resolve(); },
      drainBudgetMs: 200,
      pollIntervalMs: 50
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_COORDINATOR_DRAIN_TIMEOUT',
      status: 503,
      retryable: true
    }));

    // Owned lock has been safely released
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('preserves foreign coordinator lock when busy and does not remove foreign row', async () => {
    const { config, service } = createTestService(fix);
    const liveDb = service.open();
    liveDb.prepare(`
      INSERT INTO sensor_writer_coordinator (singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata)
      VALUES (1,'foreign-op','foreign-owner','restore','all','held',100,100,NULL)
    `).run();

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_BUSY' }));

    // Foreign lock is preserved intact
    const lock = liveDb.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(lock.operation_id).toBe('foreign-op');
    expect(lock.owner).toBe('foreign-owner');
    liveDb.close();
  });

  test('cleans up snapshot and releases source lock on snapshot coordinator mismatch', async () => {
    const { config, service } = createTestService(fix);

    // Wrap Database to tamper with the snapshot database's coordinator row
    let snapshotOpened = false;
    class TamperingDatabase extends Database {
      constructor(...args) {
        super(...args);
        if (args[0] && args[0].includes('sensor-authority-v10-snapshot-') && !args[1]?.readonly) {
          snapshotOpened = true;
          this.prepare("UPDATE sensor_writer_coordinator SET owner='tampered' WHERE singleton=1").run();
        }
      }
    }

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database: TamperingDatabase,
      fs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH',
      status: 500
    }));

    expect(snapshotOpened).toBe(true);

    // Live coordinator row is cleaned up on failure
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('cleans up snapshot and throws SENSOR_LOGICAL_EXPORT_RELEASE_FAILED if source lock was tampered before release', async () => {
    const { config, service } = createTestService(fix);

    let snapshotCount = 0;
    class TamperingSourceDatabase extends Database {
      constructor(...args) {
        super(...args);
        if (args[0] && args[0].includes('sensor-authority-v10-snapshot-') && !args[1]?.readonly) {
          snapshotCount += 1;
          // While holding the lock, tamper with source coordinator row before maintenance can release it
          const live = new Database(fix.dbPath);
          live.prepare("UPDATE sensor_writer_coordinator SET owner='foreign-usurper' WHERE singleton=1").run();
          live.close();
        }
      }
    }

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database: TamperingSourceDatabase,
      fs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED',
      status: 503
    }));

    expect(snapshotCount).toBe(1);

    // Foreign row is preserved and NOT deleted by cleanup
    const liveDb = service.open();
    const lock = liveDb.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(lock.owner).toBe('foreign-usurper');
    liveDb.close();
  });

  test('standalone snapshotLogicalAuthorityForExport function delegates cleanly', async () => {
    const { config, service } = createTestService(fix);
    const snap = await snapshotLogicalAuthorityForExport({
      config,
      service,
      Database,
      fs,
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    });
    expect(snap.pragma('query_only', { simple: true })).toBe(1);
    snap.close();
    service.open().close();
  });

  test('holdMaintenance rethrows non-draining errors and remaining budget zero triggers timeout', async () => {
    const { config, service } = createTestService(fix);

    // Non-draining error
    service.holdMaintenance = () => {
      const err = new Error('ownership mismatch');
      err.code = 'SENSOR_COORDINATOR_OWNERSHIP';
      throw err;
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_OWNERSHIP' }));

    // Remaining budget zero path
    let calls = 0;
    service.holdMaintenance = () => {
      const err = new Error('draining');
      err.code = 'SENSOR_COORDINATOR_DRAINING';
      throw err;
    };
    const timingMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      now: () => {
        calls += 1;
        // 1st call: startTime = 100
        // 2nd call: elapsed = 150 - 100 = 50 < timeout(100)
        // 3rd call: elapsed = 200 - 100 = 100 => remaining = 0 => triggers line 127
        if (calls === 1) return 100;
        if (calls === 2) return 150;
        return 200;
      },
      drainBudgetMs: 100,
      pollIntervalMs: 50
    });

    await expect(timingMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_DRAIN_TIMEOUT' }));

    // Stalled clock triggering maxAttempts exceeded
    service.holdMaintenance = () => {
      const err = new Error('draining');
      err.code = 'SENSOR_COORDINATOR_DRAINING';
      throw err;
    };
    const stalledClockMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      now: () => 1000, // Stalled clock
      drainBudgetMs: 1000,
      pollIntervalMs: 50,
      wait: () => Promise.resolve()
    });

    await expect(stalledClockMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_COORDINATOR_DRAIN_TIMEOUT',
      message: expect.stringMatching(/attempt budget/)
    }));
  });

  test('realpath failure on snapshotParent in checkSnapshotParentOverlap throws SENSOR_AUTHORITY_STORAGE_INSECURE', async () => {
    const { config, service } = createTestService(fix);
    const failRealParentFs = {
      ...fs,
      realpathSync: p => {
        if (p === '/scratch-fail-realpath') throw new Error('realpath failure');
        return fs.realpathSync(p);
      }
    };
    const failRealParentMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: failRealParentFs,
      notesDir: fix.notesDir
    });
    await expect(failRealParentMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: '/scratch-fail-realpath'
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
  });

  test('snapshotParent realpath overlap with notesDir is rejected', async () => {
    const { config, service } = createTestService(fix);
    const symlinkNotes = path.join(fix.tempDir, 'symlink-notes');
    fs.symlinkSync(fix.notesDir, symlinkNotes);

    const trackingFs = {
      ...fs,
      realpathSync: p => {
        if (p === symlinkNotes) return fix.notesDir;
        if (p === '/isolated-scratch') return fix.notesDir;
        return fs.realpathSync(p);
      }
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: trackingFs,
      notesDir: symlinkNotes
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: '/isolated-scratch'
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));
  });

  test('default arguments for options and factory fallbacks are exercised', async () => {
    const { config, service } = createTestService(fix);
    const defaultMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    // Calling without options object triggers ({ ... } = {})
    await expect(defaultMaintenance.snapshotLogicalAuthorityForExport())
      .rejects.toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_INVALID', status: 400 }));

    // Realpath resolution failure on optional notesDir with ENOENT uses lexical guard
    const enoentNotesFs = {
      ...fs,
      realpathSync: p => {
        if (p === '/missing-notes-root') {
          const err = new Error('not found');
          err.code = 'ENOENT';
          throw err;
        }
        return fs.realpathSync(p);
      }
    };
    const enoentNotesMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: enoentNotesFs,
      notesDir: '/missing-notes-root'
    });
    const snapEnoent = await enoentNotesMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    });
    expect(snapEnoent).toBeDefined();
    snapEnoent.close();

    // Permission error on protected storage fails closed before beginMaintenance
    const eaccesNotesFs = {
      ...fs,
      realpathSync: p => {
        if (p === fix.notesDir) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.realpathSync(p);
      }
    };
    const eaccesNotesMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: eaccesNotesFs,
      notesDir: fix.notesDir
    });
    const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-eacces-'));
    fs.chmodSync(scratchParent, 0o700);

    await expect(eaccesNotesMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: scratchParent
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' }));

    // Verifies no coordinator row was created
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
    fs.rmSync(scratchParent, { recursive: true, force: true });
    service.open().close();
  });

  test('validates drain budget, poll interval, and wait function parameters', async () => {
    const { config, service } = createTestService(fix);
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    for (const badBudget of [NaN, Infinity, -100, 0, 300001, 1.5, '5000']) {
      await expect(maintenance.snapshotLogicalAuthorityForExport({ operationId: validOp, jobId: validJob, snapshotParent: fix.snapshotParent, drainBudgetMs: badBudget })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_INVALID', status: 400 }));
    }

    for (const badPoll of [NaN, Infinity, -10, 0, 10000, 1.5, '50']) {
      await expect(maintenance.snapshotLogicalAuthorityForExport({ operationId: validOp, jobId: validJob, snapshotParent: fix.snapshotParent, drainBudgetMs: 5000, pollIntervalMs: badPoll })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_INVALID', status: 400 }));
    }

    await expect(maintenance.snapshotLogicalAuthorityForExport({ operationId: validOp, jobId: validJob, snapshotParent: fix.snapshotParent, wait: 'not-a-function' })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_EXPORT_INVALID', status: 400 }));

    // Verify no lock was created by invalid budget parameters
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('stalled and backward clock are bounded by attempt budget and release exact draining row', async () => {
    const { config, service } = createTestService(fix);
    service.holdMaintenance = () => {
      const err = new Error('draining');
      err.code = 'SENSOR_COORDINATOR_DRAINING';
      throw err;
    };

    // Stalled / backward clock: time flows backward
    let clockTicks = 10000;
    const backwardClockMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      now: () => {
        clockTicks -= 10; // Clock goes backward!
        return clockTicks;
      },
      drainBudgetMs: 100,
      pollIntervalMs: 50,
      wait: () => Promise.resolve()
    });

    await expect(backwardClockMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_DRAIN_TIMEOUT', status: 503 }));

    // Exact lock was released on timeout
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('exact CAS identity on started_at_ms protects against row replacement during export', async () => {
    const { config, service } = createTestService(fix);

    // Snapshot database with mismatched started_at_ms is rejected
    class MismatchedStartDatabase extends Database {
      constructor(...args) {
        super(...args);
        if (args[0] && args[0].includes('sensor-authority-v10-snapshot-') && !args[1]?.readonly) {
          this.prepare("UPDATE sensor_writer_coordinator SET started_at_ms=9999999 WHERE singleton=1").run();
        }
      }
    }

    const mismatchMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database: MismatchedStartDatabase,
      fs
    });

    await expect(mismatchMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH',
      status: 500
    }));

    // Replaced row in live database with DIFFERENT started_at_ms is NOT deleted by cleanup
    class RowReplacementDatabase extends Database {
      constructor(...args) {
        super(...args);
        if (args[0] && args[0].includes('sensor-authority-v10-snapshot-') && !args[1]?.readonly) {
          // Live coordinator row is replaced with a new operation row (or same operationId with different started_at_ms)
          const live = new Database(fix.dbPath);
          live.prepare("UPDATE sensor_writer_coordinator SET started_at_ms=8888888 WHERE singleton=1").run();
          live.close();
        }
      }
    }

    const replacementMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database: RowReplacementDatabase,
      fs
    });

    await expect(replacementMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toMatchObject({
      code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED',
      status: 503,
      cause: { code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED' },
      cleanupCause: {
        code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED',
        message: expect.stringMatching(/Export coordinator cleanup ownership changed/)
      }
    });

    // The mutated row with different started_at_ms remains in live database (NOT deleted)
    const liveDb = service.open();
    const retainedLock = liveDb.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(retainedLock).toBeDefined();
    expect(retainedLock.started_at_ms).toBe(8888888);
    liveDb.close();
  });

  test('checkSnapshotParentOverlap validates spelling, bind alias dev:ino, and missing authority dir', async () => {
    const { config, service } = createTestService(fix);
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      notesDir: fix.notesDir
    });

    // Unsafe path segments in spelling
    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: '/tmp/./scratch'
    })).rejects.toThrow(/Snapshot parent path spelling must be canonical/);

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: '/tmp/scratch/'
    })).rejects.toThrow(/Snapshot parent path spelling must be canonical/);

    // Bind alias dev:ino match between parent and protected root
    const scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-bind-'));
    fs.chmodSync(scratchParent, 0o700);

    const mockBindFs = {
      ...fs,
      statSync: p => {
        const s = fs.statSync(p);
        if (p === scratchParent) return { ...s, dev: 1234, ino: 5678 };
        if (p === fix.authorityDir) return { ...s, dev: 1234, ino: 5678 };
        return s;
      }
    };

    const bindMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: mockBindFs,
      notesDir: fix.notesDir
    });

    await expect(bindMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: scratchParent
    })).rejects.toThrow(/Snapshot parent overlaps protected storage/);

    // Stat throws during dev:ino comparison
    const mockStatFailFs = {
      ...fs,
      statSync: p => {
        if (p === fix.notesDir) throw new Error('EIO');
        return fs.statSync(p);
      }
    };
    const statFailMaintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: mockStatFailFs,
      notesDir: fix.notesDir
    });
    await expect(statFailMaintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: scratchParent
    })).rejects.toThrow(/Protected storage verification failed/);

    fs.rmSync(scratchParent, { recursive: true, force: true });
  });

  test('failure to capture start identity throws SENSOR_LOGICAL_EXPORT_RELEASE_FAILED and retains state', async () => {
    const { config, service } = createTestService(fix);
    const origBegin = service.beginMaintenance.bind(service);
    service.beginMaintenance = opts => {
      origBegin(opts);
      return { operationId: opts.operationId, phase: 'draining' };
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED',
      status: 503
    }));

    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(1);
    liveDb.close();
  });

  test('returned start identity is used directly with no readback query', async () => {
    const { config, service } = createTestService(fix);
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    const origOpen = service.open.bind(service);
    let selectStartedAtCalled = false;
    service.open = () => {
      const db = origOpen();
      const origPrepare = db.prepare.bind(db);
      db.prepare = sql => {
        if (typeof sql === 'string' && sql.includes('started_at_ms') && sql.toLowerCase().includes('select')) {
          selectStartedAtCalled = true;
        }
        return origPrepare(sql);
      };
      return db;
    };

    const snapshot = await maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    });
    expect(snapshot).toBeDefined();
    expect(selectStartedAtCalled).toBe(false);
    snapshot.close();
  });

  test('missing snapshotParent throws typed 400 error before beginMaintenance with no hold or temp write', async () => {
    const { config, service } = createTestService(fix);
    let beginCalled = false;
    const origBegin = service.beginMaintenance.bind(service);
    service.beginMaintenance = opts => {
      beginCalled = true;
      return origBegin(opts);
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob
    })).rejects.toThrow(expect.objectContaining({
      code: 'SENSOR_LOGICAL_EXPORT_INVALID',
      status: 400
    }));

    expect(beginCalled).toBe(false);
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('notes bind descendant alias is detected and rejected', async () => {
    const { config, service } = createTestService(fix);
    const scratchBase = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-notes-alias-'));
    fs.chmodSync(scratchBase, 0o700);
    const scratchSub = path.join(scratchBase, 'sub');
    fs.mkdirSync(scratchSub, { mode: 0o700 });

    const notesStat = fs.statSync(fix.notesDir);
    const mockBindFs = {
      ...fs,
      statSync: p => {
        if (p === scratchBase) return Object.assign(Object.create(notesStat), { dev: notesStat.dev, ino: notesStat.ino });
        return fs.statSync(p);
      }
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: mockBindFs,
      notesDir: fix.notesDir
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: scratchSub
    })).rejects.toThrow(/Snapshot parent overlaps protected storage/);

    fs.rmSync(scratchBase, { recursive: true, force: true });
  });

  test('parent inode change during allocation fails closed with no unrelated deletion', async () => {
    const { config, service } = createTestService(fix);
    const changingParent = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-inode-change-'));
    fs.chmodSync(changingParent, 0o700);

    let lstatCalls = 0;
    const mockChangingFs = {
      ...fs,
      lstatSync: p => {
        const s = fs.lstatSync(p);
        if (p === changingParent) {
          lstatCalls += 1;
          if (lstatCalls > 1) {
            return Object.assign(Object.create(s), { ino: s.ino + 9999 });
          }
        }
        return s;
      }
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: mockChangingFs
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: changingParent
    })).rejects.toThrow(/Snapshot parent identity changed during allocation/);

    expect(fs.existsSync(changingParent)).toBe(true);
    fs.rmSync(changingParent, { recursive: true, force: true });
  });

  test('cleanup failure attaches original error as cause without masking', async () => {
    const { config, service } = createTestService(fix);

    class CloseFailingDatabase extends Database {
      constructor(...args) {
        super(...args);
        if (args[0] && args[0].includes('sensor-authority-v10-snapshot-') && !args[1]?.readonly) {
          this.prepare("UPDATE sensor_writer_coordinator SET owner='tampered' WHERE singleton=1").run();
          this.close = () => { throw new Error('snapshot close simulated failure'); };
        }
      }
    }

    const maintenance = createSensorLogicalAuthorityExportMaintenance({ config, service, Database: CloseFailingDatabase, fs });
    await expect(maintenance.snapshotLogicalAuthorityForExport({ operationId: validOp, jobId: validJob, snapshotParent: fix.snapshotParent }))
      .rejects.toMatchObject({
        code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED',
        status: 503,
        cause: { code: 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH' },
        cleanupCause: { message: 'snapshot close simulated failure' }
      });
  });

  test('both close failure and coordinator release failure chain both cleanup causes', async () => {
    const { config, service } = createTestService(fix);

    class BothFailingDatabase extends Database {
      constructor(...args) {
        super(...args);
        if (args[0] && args[0].includes('sensor-authority-v10-snapshot-') && !args[1]?.readonly) {
          const live = new Database(fix.dbPath);
          live.prepare("UPDATE sensor_writer_coordinator SET owner='foreign-tamper' WHERE singleton=1").run();
          live.close();
          this.close = () => { throw new Error('snapshot close simulated failure'); };
        }
      }
    }

    const maintenance = createSensorLogicalAuthorityExportMaintenance({ config, service, Database: BothFailingDatabase, fs });
    await expect(maintenance.snapshotLogicalAuthorityForExport({ operationId: validOp, jobId: validJob, snapshotParent: fix.snapshotParent }))
      .rejects.toMatchObject({
        code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED',
        cleanupCause: expect.any(Error),
        closeCause: { message: 'snapshot close simulated failure' }
      });
  });

  test('snapshot parent notes bind alias changed between outer validation and allocation blocked by store recheck', async () => {
    const { config, service } = createTestService(fix);
    const parent = fs.mkdtempSync(path.join(fix.tempDir, 'recheck-parent-'));
    fs.chmodSync(parent, 0o700);

    let beginCalled = false;
    const origBegin = service.beginMaintenance.bind(service);
    service.beginMaintenance = opts => {
      beginCalled = true;
      return origBegin(opts);
    };

    const parentStat = fs.statSync(parent);
    const trackingFs = {
      ...fs,
      statSync: p => {
        if (beginCalled && p === fix.notesDir) {
          return Object.assign(Object.create(parentStat), { dev: parentStat.dev, ino: parentStat.ino });
        }
        return fs.statSync(p);
      }
    };

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs: trackingFs,
      notesDir: fix.notesDir
    });

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: parent
    })).rejects.toThrow(/Snapshot parent overlaps protected storage/);

    expect(beginCalled).toBe(true);
    const liveDb = service.open();
    expect(liveDb.prepare('SELECT COUNT(*) count FROM sensor_writer_coordinator').get().count).toBe(0);
    liveDb.close();
  });

  test('supports optional mediaDir in factory and override and rejects overlap', async () => {
    const { config, service } = createTestService(fix);
    const mediaDir = fs.mkdtempSync(path.join(fix.tempDir, 'media-root-'));
    fs.chmodSync(mediaDir, 0o700);

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      notesDir: fix.notesDir,
      mediaDir
    });

    const snap = await maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent
    });
    expect(snap).toBeDefined();
    snap.close();

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: mediaDir
    })).rejects.toThrow(/Snapshot parent overlaps protected storage/);

    await expect(maintenance.snapshotLogicalAuthorityForExport({
      operationId: validOp,
      jobId: validJob,
      snapshotParent: fix.snapshotParent,
      mediaDir: fix.snapshotParent
    })).rejects.toThrow(/Snapshot parent overlaps protected storage/);
  });
});
