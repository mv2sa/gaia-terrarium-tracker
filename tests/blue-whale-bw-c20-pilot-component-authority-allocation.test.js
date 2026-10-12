'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const {
  createPilotFileFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  createPilotDbFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  mintPilotDbContext,
  mintPilotFileContext
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  captureTrustedSeed
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
const {
  provisionFixtureAuthority,
  enrollComponentSources,
  validateSourceAllocations,
  readAuthenticatedComponentState,
  commitComponentHandoff
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  stageComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage');
const {
  verifyComponentDelta
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const {
  createSourceAllocationRecord
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-source-allocation');

describe('BW-C20 Pilot Source Allocation: Inert Hardlink, Anchor Identity & Canonical SQLite Operations', () => {
  let tmpDir;
  let authorityRoot;
  let dbFixture;
  let fileFixture;
  let dbContext;
  let fileContext;
  let stagingDir;
  let initialSeed;
  let source;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-alloc-test-'));
    fs.chmodSync(tmpDir, 0o700);

    authorityRoot = path.join(tmpDir, 'authority');

    dbFixture = createPilotDbFixture({
      scratchRoot: path.join(tmpDir, 'db'),
      scale: 8,
      terrariumId: 'forest-1'
    });

    fileFixture = createPilotFileFixture({
      root: path.join(tmpDir, 'files'),
      terrariumId: 'forest-1',
      historyRows: 5
    });

    dbContext = mintPilotDbContext({
      ledger: dbFixture.ledger,
      dbPath: dbFixture.dbPath,
      epoch: dbFixture.epoch,
      registry: dbFixture.registry
    });

    fileContext = mintPilotFileContext({
      cohort: fileFixture.cohort,
      roots: fileFixture.roots,
      registry: fileFixture.registry,
      journalRoot: fileFixture.journalRoot,
      incarnations: fileFixture.incarnations
    });

    source = {
      dbLedger: dbFixture.ledger,
      fileCohort: fileFixture.cohort
    };

    stagingDir = path.join(tmpDir, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

    const seedRoot = path.join(tmpDir, 'captured-seed');
    fs.mkdirSync(seedRoot, { mode: 0o700 });
    initialSeed = captureTrustedSeed({
      db: dbFixture.db,
      dbContext,
      fileContext,
      source,
      stagingRoot: seedRoot
    }).seedRef;
  });

  afterEach(() => {
    if (dbFixture) dbFixture.close();
    if (fileFixture) fileFixture.cleanup();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Exact nlink=2 DB Allocation Pair & Inert Hardlink', () => {
    test('establishes exact nlink=2 allocation hardlink outside source/cache trees', () => {
      // Prior to enrollment, source DB has nlink=1
      const statBefore = fs.lstatSync(dbContext.dbPath);
      expect(statBefore.nlink).toBe(1);

      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // After enrollment, both source DB and inert hardlink have nlink=2
      const statDbAfter = fs.lstatSync(dbContext.dbPath);
      expect(statDbAfter.nlink).toBe(2);

      const linkPath = path.join(authorityRoot, 'allocations', 'forest-1-db.allocation');
      expect(fs.existsSync(linkPath)).toBe(true);

      const statLink = fs.lstatSync(linkPath);
      expect(statLink.nlink).toBe(2);
      expect(statLink.ino).toBe(statDbAfter.ino);
      expect(statLink.dev).toBe(statDbAfter.dev);

      // Validate allocations succeeds
      const binding = validateSourceAllocations({ authority, enrollmentOrState: enrollment });
      expect(binding).toBeDefined();
      expect(binding.format).toBe('bw-c20-source-allocation-binding');
      expect(binding.terrariumId).toBe('forest-1');
      expect(binding.dbPath).toBe(dbContext.dbPath);
      expect(binding.linkPath).toBe(linkPath);

      authority.close();
    });

    test('explicitly rejects cross-device fixture root allocations without fallback', () => {
      // 1. Device ID mismatch check
      const originalLstat = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation((filePath, options) => {
        const res = originalLstat(filePath, options);
        if (typeof filePath === 'string' && filePath.includes('allocations')) {
          return {
            ...res,
            dev: options?.bigint ? 999999n : 999999,
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
            mode: options?.bigint ? 0o700n : 0o700,
            uid: options?.bigint ? BigInt(process.getuid()) : process.getuid()
          };
        }
        return res;
      });

      try {
        expect(() => {
          createSourceAllocationRecord({
            authorityRoot,
            dbContext,
            fileContext,
            seedRef: initialSeed
          });
        }).toThrow(expect.objectContaining({ code: 'CROSS_DEVICE_ALLOCATION_UNSUPPORTED' }));
      } finally {
        fs.lstatSync.mockRestore();
      }

      // 2. EXDEV thrown by fs.linkSync
      jest.spyOn(fs, 'linkSync').mockImplementation(() => {
        const err = new Error('Cross-device link');
        err.code = 'EXDEV';
        throw err;
      });

      try {
        expect(() => {
          createSourceAllocationRecord({
            authorityRoot,
            dbContext,
            fileContext,
            seedRef: initialSeed
          });
        }).toThrow(expect.objectContaining({ code: 'CROSS_DEVICE_ALLOCATION_UNSUPPORTED' }));
      } finally {
        fs.linkSync.mockRestore();
      }
    });
  });

  describe('2. Rejection of Same-Path Cloned DB & Directory Replacements', () => {
    test('detects and rejects same-path cloned DB replacement with identical UUID markers', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // Verify baseline allocations pass
      expect(validateSourceAllocations({ authority, enrollmentOrState: enrollment })).toBeDefined();

      // Attacker replaces DB at same path with cloned copy (new inode)
      const dbBytes = fs.readFileSync(dbContext.dbPath);
      const clonedDb = path.join(path.dirname(dbContext.dbPath), 'cloned-db.sqlite');
      fs.writeFileSync(clonedDb, dbBytes, { mode: 0o600 });
      fs.renameSync(clonedDb, dbContext.dbPath);

      expect(() => {
        validateSourceAllocations({ authority, enrollmentOrState: enrollment });
      }).toThrow(expect.objectContaining({
        code: 'ALLOCATION_VALIDATION_FAILED',
        reason: 'CLONED_SOURCE_DETECTED'
      }));

      authority.close();
    });

    test('detects and rejects same-path copied journal directory with cloned binding.json', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // Attacker replaces journalRoot with copied directory at same path
      const journalCopy = path.join(tmpDir, 'journal-backup');
      fs.cpSync(fileContext.journalRoot, journalCopy, { recursive: true });
      fs.rmSync(fileContext.journalRoot, { recursive: true, force: true });
      fs.cpSync(journalCopy, fileContext.journalRoot, { recursive: true });
      fs.rmSync(journalCopy, { recursive: true, force: true });
      function makePrivateCopy(directory) {
        fs.chmodSync(directory, 0o700);
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const target = path.join(directory, entry.name);
          if (entry.isDirectory()) makePrivateCopy(target);
          else if (entry.isFile()) fs.chmodSync(target, 0o600);
        }
      }
      makePrivateCopy(fileContext.journalRoot);

      expect(() => {
        validateSourceAllocations({ authority, enrollmentOrState: enrollment });
      }).toThrow(expect.objectContaining({
        code: 'ALLOCATION_VALIDATION_FAILED',
        reason: 'CLONED_DIRECTORY_DETECTED'
      }));

      authority.close();
    });

    test('detects and rejects cloned sentinel marker in root N/T/R', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // Attacker replaces .bw-research-incarnation in root R with cloned file (distinct inode)
      const markerPath = path.join(fileContext.roots.R, '.bw-research-incarnation');
      const markerContent = fs.readFileSync(markerPath, 'utf8');
      const newMarker = path.join(fileContext.roots.R, '.cloned-marker');
      fs.writeFileSync(newMarker, markerContent, { mode: 0o600 });
      fs.renameSync(newMarker, markerPath);

      expect(() => {
        validateSourceAllocations({ authority, enrollmentOrState: enrollment });
      }).toThrow(expect.objectContaining({
        code: 'ALLOCATION_VALIDATION_FAILED',
        reason: 'CLONED_SENTINEL_DETECTED'
      }));

      authority.close();
    });

    test('detects truncated observation append file', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // Find an observation file in root N
      const obsDir = path.join(fileFixture.roots.N, 'forest-1', 'observations');
      const obsEntries = fs.readdirSync(obsDir).filter(f => f.endsWith('.jsonl'));
      expect(obsEntries.length).toBeGreaterThan(0);
      const obsPath = path.join(obsDir, obsEntries[0]);

      // Truncate the observation file
      fs.truncateSync(obsPath, 0);

      expect(() => {
        validateSourceAllocations({ authority, enrollmentOrState: enrollment });
      }).toThrow(expect.objectContaining({
        code: 'ALLOCATION_VALIDATION_FAILED',
        reason: 'OBSERVATION_FILE_TRUNCATED'
      }));

      authority.close();
    });

    test('detects same-path delete and recreate: authority hardlink retains original inode, defeating inode reuse', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      const dbPath = dbContext.dbPath;
      const dbBytes = fs.readFileSync(dbPath);

      // Unlink source DB file: authority hardlink keeps original allocation alive with nlink=1
      fs.unlinkSync(dbPath);

      // Recreate file at identical path
      fs.writeFileSync(dbPath, dbBytes, { mode: 0o600 });

      // The new file cannot reuse the original inode and nlink is 1, not 2
      expect(() => {
        validateSourceAllocations({ authority, enrollmentOrState: enrollment });
      }).toThrow(expect.objectContaining({
        code: 'ALLOCATION_VALIDATION_FAILED'
      }));

      authority.close();
    });

    test('validates authenticated allocation files via assertAuthenticatedAllocationFile metadata-only predicate', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      const { assertAuthenticatedAllocationFile } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

      // Database file assertion
      const dbCheck = assertAuthenticatedAllocationFile({
        authority,
        enrollmentOrState: enrollment,
        filePath: dbContext.dbPath
      });
      expect(dbCheck.authenticated).toBe(true);
      expect(dbCheck.role).toBe('db');

      // Journal sentinel assertion
      const journalSentinel = path.join(fileContext.journalRoot, 'binding.json');
      const journalCheck = assertAuthenticatedAllocationFile({
        authority,
        enrollmentOrState: enrollment,
        filePath: journalSentinel
      });
      expect(journalCheck.authenticated).toBe(true);
      expect(journalCheck.role).toBe('journal_sentinel');

      // Root N sentinel assertion
      const rootNSentinel = path.join(fileContext.roots.N, '.bw-research-incarnation');
      const rootNCheck = assertAuthenticatedAllocationFile({
        authority,
        enrollmentOrState: enrollment,
        filePath: rootNSentinel
      });
      expect(rootNCheck.authenticated).toBe(true);
      expect(rootNCheck.role).toBe('root_N_sentinel');

      // Unenrolled random file assertion throws UNENROLLED_ALLOCATION_FILE
      expect(() => {
        assertAuthenticatedAllocationFile({
          authority,
          enrollmentOrState: enrollment,
          filePath: path.join(tmpDir, 'random.json')
        });
      }).toThrow(expect.objectContaining({ code: 'UNENROLLED_ALLOCATION_FILE' }));

      authority.close();
    });

    test('rejects enrollment when authorityRoot overlaps with source roots', () => {
      const nestedAuthRoot = path.join(fileContext.roots.N, 'nested-authority');
      const { authority } = provisionFixtureAuthority({ authorityRoot: nestedAuthRoot });

      expect(() => {
        enrollComponentSources({
          source,
          authority,
          dbContext,
          fileContext,
          seedRef: initialSeed
        });
      }).toThrow(expect.objectContaining({ code: 'DISJOINT_PATH_VIOLATION' }));

      authority.close();
    });
  });

  describe('3. Bounded SQLite Canonical-Path Operations Evidence & Integration Seam', () => {
    test('qualifies inert DB allocation link: canonical writers, checkpoint, and reopen operate cleanly', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      const enrollment = enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      const canonicalPath = dbContext.dbPath;
      const linkPath = path.join(authorityRoot, 'allocations', 'forest-1-db.allocation');

      // 1. Reopen DB directly on canonical path via better-sqlite3 while inert hardlink exists
      const canonicalDb = new Database(canonicalPath);
      canonicalDb.pragma('journal_mode = WAL');
      canonicalDb.function('_bw_check_write', (table, op) => 1);

      // 2. Perform write transaction on canonical path
      const insert = canonicalDb.prepare(
        'INSERT INTO sensor_credential_nonces VALUES (?, ?, ?)'
      );
      insert.run('cred-canary-1', 'nonce-test-1', Date.now() + 60000);

      // 3. Perform WAL checkpoint on canonical path
      const checkpointRes = canonicalDb.pragma('wal_checkpoint(TRUNCATE)');
      expect(checkpointRes).toBeDefined();

      canonicalDb.close();

      // 4. Verify inert link was never opened via SQLite and still has exact nlink=2 and matching inode
      const statLink = fs.lstatSync(linkPath);
      const statDb = fs.lstatSync(canonicalPath);
      expect(statLink.nlink).toBe(2);
      expect(statDb.nlink).toBe(2);
      expect(statLink.ino).toBe(statDb.ino);

      // Allocations remain completely valid after canonical SQLite writes and checkpoint
      expect(validateSourceAllocations({ authority, enrollmentOrState: enrollment })).toBeDefined();

      authority.close();
    });

    test('evidences integration requirement: existing privateFile expects nlink=1, preventing mintPilotDbContext reopen', () => {
      const { authority } = provisionFixtureAuthority({ authorityRoot });
      enrollComponentSources({
        source,
        authority,
        dbContext,
        fileContext,
        seedRef: initialSeed
      });

      // The inert allocation link causes dbPath to have stat.nlink === 2
      const statDb = fs.lstatSync(dbContext.dbPath);
      expect(statDb.nlink).toBe(2);

      // Attempting to mint a fresh dbContext using existing mintPilotDbContext throws
      // because privateFile requires stat.nlink === 1.
      // This qualifies the exact integration seam requested for parent bootstrap.
      expect(() => {
        mintPilotDbContext({
          ledger: dbFixture.ledger,
          dbPath: dbContext.dbPath,
          epoch: dbContext.epoch,
          registry: dbFixture.registry
        });
      }).toThrow(/Pilot file must be private, owned and regular/);

      authority.close();
    });
  });
});
