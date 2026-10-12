'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const {
  createPilotDbFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  createPilotFileCohort
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const {
  mintPilotDbContext,
  mintPilotFileContext,
  validatePilotContext,
  isPilotContext
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  sealCandidate
} = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { createRealV10Database } = require('./helpers/dla-fixture');

function createTestFileCohortFixture({
  root,
  terrariumId = 'forest-1',
  incarnations = { N: 'inc-n-pilot-1', T: 'inc-t-pilot-1', R: 'inc-r-pilot-1' }
} = {}) {
  const roots = {
    N: path.join(root, 'N'),
    T: path.join(root, 'T'),
    R: path.join(root, 'R')
  };
  const journalRoot = path.join(root, 'pilot-journal');
  const registry = {
    version: 1,
    terrariums: [
      { id: terrariumId, name: `Generated ${terrariumId}`, has_camera: false, has_sensors: false }
    ],
    contexts: {}
  };

  const cohort = createPilotFileCohort({
    roots,
    journalRoot,
    registry,
    terrariumId,
    incarnations
  });

  return {
    root,
    roots,
    journalRoot,
    incarnations,
    registry,
    cohort,
    cleanup: () => {
      cohort.close();
      if (fs.existsSync(root)) {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  };
}

describe('BW-C20 Pilot Research Context: Binding, WeakMap Provenance, and Rejection Boundaries', () => {
  let tmpDir;
  let dbFixture;
  let fileFixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-context-test-'));
    fs.chmodSync(tmpDir, 0o700);

    dbFixture = createPilotDbFixture({
      scratchRoot: path.join(tmpDir, 'db-root'),
      scale: 8,
      terrariumId: 'forest-1'
    });

    fileFixture = createTestFileCohortFixture({
      root: path.join(tmpDir, 'file-root'),
      terrariumId: 'forest-1'
    });
  });

  afterEach(() => {
    if (dbFixture) dbFixture.close();
    if (fileFixture) fileFixture.cleanup();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Minting Pilot DB Context with Approved Ledger Seams', () => {
    test('successfully mints pilot DB context with enrolled approved ledger instance', () => {
      const ctx = mintPilotDbContext({
        ledger: dbFixture.ledger,
        dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch,
        registry: dbFixture.registry
      });

      expect(ctx.kind).toBe('db');
      expect(ctx.nature).toBe('pilot-research-db');
      expect(ctx.nativeAdmission).toBe('BLOCKED');
      expect(ctx.epoch).toBe(dbFixture.epoch);
      expect(ctx.terrariumId).toBe('forest-1');
      expect(isPilotContext(ctx)).toBe(true);

      const binding = validatePilotContext(ctx, 'db', dbFixture);
      expect(binding.db).toBe(dbFixture.db);
      expect(binding.ledger).toBe(dbFixture.ledger);
    });

    test('rejects minting if raw database handle is passed without enrolled ledger', () => {
      expect(() => {
        mintPilotDbContext({
          db: dbFixture.db, // raw database handle alone, not enrolled ledger
          dbPath: dbFixture.dbPath,
          epoch: dbFixture.epoch,
          registry: dbFixture.registry
        });
      }).toThrow(/Approved enrolled pilot ledger instance required/);
    });

    test('rejects minting if fake ducktyped wrapper is passed', () => {
      const fakeLedger = {
        db: dbFixture.db,
        transact: () => {},
        cursor: () => {}
      };
      expect(() => {
        mintPilotDbContext({
          ledger: fakeLedger,
          dbPath: dbFixture.dbPath,
          epoch: dbFixture.epoch,
          registry: dbFixture.registry
        });
      }).toThrow(/Approved enrolled pilot ledger instance required/);
    });

    test('rejects minting if db.name does not match canonical dbPath', () => {
      const otherDbPath = path.join(tmpDir, 'non-matching-path.db');
      expect(() => {
        mintPilotDbContext({
          ledger: dbFixture.ledger,
          dbPath: otherDbPath,
          epoch: dbFixture.epoch,
          registry: dbFixture.registry
        });
      }).toThrow(/does not match canonical dbPath/);
    });

    test('rejects minting if epoch does not match persisted metadata', () => {
      expect(() => {
        mintPilotDbContext({
          ledger: dbFixture.ledger,
          dbPath: dbFixture.dbPath,
          epoch: 'wrong-epoch-id',
          registry: dbFixture.registry
        });
      }).toThrow(/(?:Ledger epoch mismatch|Database metadata epoch mismatch)/);
    });

    test('rejects minting on closed database handle before cursor spies', () => {
      dbFixture.close();
      expect(() => {
        mintPilotDbContext({
          ledger: dbFixture.ledger,
          dbPath: dbFixture.dbPath,
          epoch: dbFixture.epoch,
          registry: dbFixture.registry
        });
      }).toThrow(/Database handle bound to ledger is closed/);
    });

    test('normalizes arbitrary registered terrarium strictly without forest-1 fallback', () => {
      const customFixture = createPilotDbFixture({
        scratchRoot: path.join(tmpDir, 'db-custom'),
        scale: 8,
        terrariumId: 'desert-custom-42'
      });
      try {
        const ctx = mintPilotDbContext({
          ledger: customFixture.ledger,
          dbPath: customFixture.dbPath,
          epoch: customFixture.epoch,
          registry: { terrariumId: 'desert-custom-42' }
        });
        expect(ctx.terrariumId).toBe('desert-custom-42');

        // Mismatched or missing registry throws
        expect(() => {
          mintPilotDbContext({
            ledger: customFixture.ledger,
            dbPath: customFixture.dbPath,
            epoch: customFixture.epoch,
            registry: {}
          });
        }).toThrow(/Strict terrarium normalization failed/);
      } finally {
        customFixture.close();
      }
    });

    test('rejects minting on pristine base 10 database without pilot schema', () => {
      const v10Db = createRealV10Database({ terrariumId: 'forest-1' });
      const v10Path = path.join(tmpDir, 'v10-pure.db');
      fs.writeFileSync(v10Path, v10Db.serialize(), { mode: 0o600 });
      v10Db.close();

      const openedV10 = new Database(v10Path);
      try {
        expect(() => {
          mintPilotDbContext({
            ledger: openedV10,
            dbPath: v10Path,
            epoch: 'some-epoch',
            registry: dbFixture.registry
          });
        }).toThrow(/Approved enrolled pilot ledger instance required/);
      } finally {
        openedV10.close();
      }
    });
  });

  describe('2. Minting Pilot File Context with Private Cohort Instance', () => {
    test('successfully mints pilot file context and validates persisted bindings', () => {
      const ctx = mintPilotFileContext({
        cohort: fileFixture.cohort,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        journalRoot: fileFixture.journalRoot,
        incarnations: fileFixture.incarnations
      });

      expect(ctx.kind).toBe('file');
      expect(ctx.nature).toBe('pilot-research-file');
      expect(ctx.nativeAdmission).toBe('BLOCKED');
      expect(ctx.terrariumId).toBe('forest-1');
      expect(isPilotContext(ctx)).toBe(true);

      const binding = validatePilotContext(ctx, 'file', fileFixture);
      expect(binding.cohort).toBe(fileFixture.cohort);
    });

    test('rejects ducktyped fake cohort function wrapper', () => {
      const fakeCohort = {
        isOpen: () => true,
        cursor: () => ({ sequence: '0', digest: '0'.repeat(64) }),
        readRange: () => []
      };
      expect(() => {
        mintPilotFileContext({
          cohort: fakeCohort,
          roots: fileFixture.roots,
          registry: fileFixture.registry,
          journalRoot: fileFixture.journalRoot,
          incarnations: fileFixture.incarnations
        });
      }).toThrow(/Approved enrolled pilot file cohort instance required/);
    });

    test('rejects minting if persisted bindings do not match incarnations', () => {
      expect(() => {
        mintPilotFileContext({
          cohort: fileFixture.cohort,
          roots: fileFixture.roots,
          registry: fileFixture.registry,
          journalRoot: fileFixture.journalRoot,
          incarnations: { N: 'inc-wrong', T: 'inc-wrong', R: 'inc-wrong' }
        });
      }).toThrow(/Cohort incarnation .* mismatch/);
    });

    test('rejects minting if cohort is closed before cursor spies', () => {
      fileFixture.cohort.close();
      expect(() => {
        mintPilotFileContext({
          cohort: fileFixture.cohort,
          roots: fileFixture.roots,
          registry: fileFixture.registry,
          journalRoot: fileFixture.journalRoot,
          incarnations: fileFixture.incarnations
        });
      }).toThrow(/File cohort handle bound to context is closed/);
    });

    test('recheck of persisted binding is readonly and fails if binding is removed or tampered', () => {
      const ctx = mintPilotFileContext({
        cohort: fileFixture.cohort,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        journalRoot: fileFixture.journalRoot,
        incarnations: fileFixture.incarnations
      });

      // Tamper binding file on disk
      const bindingPath = path.join(fileFixture.journalRoot, 'binding.json');
      fs.unlinkSync(bindingPath);

      expect(() => {
        validatePilotContext(ctx, 'file', fileFixture);
      }).toThrow(/Persisted file cohort bindings file missing/);
    });
  });

  describe('3. Validation Boundaries, Forged Objects, and Borrowed Instances', () => {
    test('rejects fabricated or foreign context object without private WeakMap entry', () => {
      const forged = Object.freeze({
        kind: 'db',
        nature: 'pilot-research-db',
        dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch,
        nativeAdmission: 'BLOCKED'
      });

      expect(isPilotContext(forged)).toBe(false);
      expect(() => {
        validatePilotContext(forged, 'db', dbFixture);
      }).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'FORGED_SOURCE_CONTEXT' }));
    });

    test('rejects borrowed context when source database instance differs', () => {
      const ctx = mintPilotDbContext({
        ledger: dbFixture.ledger,
        dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch,
        registry: dbFixture.registry
      });

      const otherFixture = createPilotDbFixture({
        scratchRoot: path.join(tmpDir, 'db-other'),
        scale: 8,
        terrariumId: 'forest-1'
      });

      try {
        expect(() => {
          validatePilotContext(ctx, 'db', otherFixture);
        }).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'INSTANCE_MISMATCH' }));
      } finally {
        otherFixture.close();
      }
    });

    test('rejects context when underlying database has been closed after minting', () => {
      const ctx = mintPilotDbContext({
        ledger: dbFixture.ledger,
        dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch,
        registry: dbFixture.registry
      });

      dbFixture.close();

      expect(() => {
        validatePilotContext(ctx, 'db', dbFixture);
      }).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'HANDLE_CLOSED' }));
    });

    test('rejects kind mismatch between db and file', () => {
      const ctx = mintPilotDbContext({
        ledger: dbFixture.ledger,
        dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch,
        registry: dbFixture.registry
      });

      expect(() => {
        validatePilotContext(ctx, 'file', fileFixture);
      }).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_NATIVE_SOURCE', reason: 'KIND_MISMATCH' }));
    });

    test('attempting to mutate context object throws TypeError due to deepFreeze', () => {
      const ctx = mintPilotDbContext({
        ledger: dbFixture.ledger,
        dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch,
        registry: dbFixture.registry
      });

      expect(() => {
        ctx.epoch = 'tampered-epoch';
      }).toThrow(TypeError);

      expect(() => {
        ctx.registry.nodeId = 'tampered-node';
      }).toThrow(TypeError);
    });
  });

  describe('4. Legacy Coordinator Protection: Native Admission Stays BLOCKED', () => {
    test('legacy sealCandidate rejects pilot context before barrier drain or oracle call', async () => {
      const ctx = mintPilotDbContext({
        ledger: dbFixture.ledger,
        dbPath: dbFixture.dbPath,
        epoch: dbFixture.epoch,
        registry: dbFixture.registry
      });

      const drainSpy = jest.fn();
      const freezeOracleSpy = jest.fn();

      await expect(sealCandidate({
        candidate: { sourceContext: ctx },
        barrier: { drain: drainSpy },
        sealRoot: path.join(tmpDir, 'seals'),
        freezeOracle: freezeOracleSpy
      })).rejects.toMatchObject({
        code: 'UNSUPPORTED_NATIVE_SOURCE',
        reason: 'FORGED_SOURCE_CONTEXT'
      });

      expect(drainSpy).not.toHaveBeenCalled();
      expect(freezeOracleSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(tmpDir, 'seals'))).toBe(false);
    });
  });
});
