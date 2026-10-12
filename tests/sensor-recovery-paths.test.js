'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  LEDGER_CONTRACT_VERSION,
  TARGET_DB_FILENAME,
  TARGET_PARTIAL_FILENAME,
  TARGET_LEDGER_FILENAME,
  validateRecoveryRoot,
  resolveRecoveryTarget,
  allocateRecoveryPartial,
  publishRecoveryTarget,
  cleanTransientPartial,
  inspectRecoveryTarget,
  normalizeRecoveryProtectedRoots
} = require('../lib/sensor-recovery-paths');

describe('sensor-recovery-paths core', () => {
  let tempRoot;
  let validRecoveryRoot;
  let liveAuthDir;
  let notesDir;
  let authDir;
  let mediaDir;
  let webDir;
  let staticDir;

  const validRecoveryId = '11111111222233334444555566667777';
  const validArchiveSha = 'a'.repeat(64);
  const validJobId = '11111111-2222-4aaa-8bbb-555566667777';

  const makeValidProof = target => ({
    valid: true,
    recoveryId: target.recoveryId,
    jobId: target.jobId,
    archiveSha256: target.archiveSha256
  });

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-paths-test-'));
    fs.chmodSync(tempRoot, 0o700);

    validRecoveryRoot = path.join(tempRoot, 'sensor-recovery');
    fs.mkdirSync(validRecoveryRoot, { mode: 0o700 });

    liveAuthDir = path.join(tempRoot, 'authority');
    fs.mkdirSync(liveAuthDir, { mode: 0o700 });

    notesDir = path.join(tempRoot, 'notes');
    fs.mkdirSync(notesDir, { mode: 0o700 });

    authDir = path.join(notesDir, 'auth');
    fs.mkdirSync(authDir, { mode: 0o700 });

    mediaDir = path.join(tempRoot, 'media');
    fs.mkdirSync(mediaDir, { mode: 0o700 });

    webDir = path.join(tempRoot, 'web');
    fs.mkdirSync(webDir, { mode: 0o700 });

    staticDir = path.join(tempRoot, 'static');
    fs.mkdirSync(staticDir, { mode: 0o700 });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const getProtectedRoots = () => ({
    authorityDir: liveAuthDir,
    notesDir,
    authDir,
    mediaDir,
    webDir,
    staticDir
  });

  describe('normalizeRecoveryProtectedRoots', () => {
    test('handles valid array and object inputs', () => {
      const arr = normalizeRecoveryProtectedRoots([
        { path: liveAuthDir, required: true, isLiveAuthority: true },
        { name: 'notesDir', path: notesDir, optional: true },
        { name: 'authDir', path: authDir }
      ]);
      expect(arr).toHaveLength(3);
      expect(arr[0].name).toBe('protectedRoot');
      expect(arr[0].required).toBe(true);
      expect(arr[1].required).toBe(false);
      expect(arr[2].required).toBe(true);

      const obj = normalizeRecoveryProtectedRoots(getProtectedRoots());
      expect(obj.length).toBeGreaterThanOrEqual(5);

      const objWithOpt = normalizeRecoveryProtectedRoots({
        liveDir: liveAuthDir,
        notesDir: { path: notesDir, optional: true },
        authDir: { path: authDir, required: false },
        mediaDir: { path: mediaDir },
        optionalRoots: ['authDir']
      });
      expect(objWithOpt.find(r => r.name === 'liveDir').isLiveAuthority).toBe(true);
      expect(objWithOpt.find(r => r.name === 'notesDir').required).toBe(false);
      expect(objWithOpt.find(r => r.name === 'authDir').required).toBe(false);
      expect(objWithOpt.find(r => r.name === 'mediaDir').required).toBe(true);

      expect(() => normalizeRecoveryProtectedRoots({
        notesDir,
        authDir
      })).toThrow(/Protected roots configuration requires declared live, notes, and auth roots/);
    });

    test('rejects absent, null, empty, or malformed configurations', () => {
      for (const bad of [null, undefined, '', 123, {}, []]) {
        expect(() => normalizeRecoveryProtectedRoots(bad))
          .toThrow(expect.objectContaining({
            code: 'SENSOR_RECOVERY_STORAGE_INSECURE'
          }));
      }

      expect(() => normalizeRecoveryProtectedRoots([
        { name: 'authorityDir', path: liveAuthDir, isLiveAuthority: true },
        null
      ])).toThrow(/Protected roots configuration contains invalid entry/);

      expect(() => normalizeRecoveryProtectedRoots([
        { name: 'authorityDir', path: liveAuthDir, isLiveAuthority: true },
        { name: 'notesDir', path: '' }
      ])).toThrow(/Protected roots configuration contains invalid entry/);

      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir
      })).toThrow(/Protected roots configuration requires declared live, notes, and auth roots/);

      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: 123,
        authDir
      })).toThrow(/Invalid protected root entry for notesDir/);

      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: '   ',
        authDir
      })).toThrow(/Empty path for protected root notesDir/);

      // Unknown key in object config
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir,
        authDir,
        unsupportedKey: '/foo'
      })).toThrow(/unsupported key: unsupportedKey/);

      // optionalRoots not an array
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir,
        authDir,
        optionalRoots: 'notesDir'
      })).toThrow(/optionalRoots must be an array/);

      // optionalRoots with malformed entry
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir,
        authDir,
        optionalRoots: ['  notesDir  ']
      })).toThrow(/optionalRoots contains malformed entry/);

      // optionalRoots attempting to make live authority optional
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir,
        authDir,
        optionalRoots: ['authorityDir']
      })).toThrow(/Live sensor authority storage cannot be optional/);

      // optionalRoots naming undeclared entry
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir,
        authDir,
        optionalRoots: ['undeclaredDir']
      })).toThrow(/optionalRoots entry undeclaredDir is not declared/);

      // Whitespace in object path
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: ' ' + notesDir,
        authDir
      })).toThrow(/contains invalid whitespace/);

      // Object descriptor with unknown field
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: { path: notesDir, invalidField: true },
        authDir
      })).toThrow(/Invalid descriptor field invalidField/);

      // Object descriptor with whitespace in path
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: { path: ' ' + notesDir },
        authDir
      })).toThrow(/contains invalid whitespace/);

      // Object descriptor with string booleans
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: { path: notesDir, optional: 'true' },
        authDir
      })).toThrow(/Optional field for notesDir must be boolean/);

      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        notesDir: { path: notesDir, required: 'false' },
        authDir
      })).toThrow(/Required field for notesDir must be boolean/);

      // Contradictory live authority root alias config
      expect(() => normalizeRecoveryProtectedRoots({
        authorityDir: liveAuthDir,
        liveDir: path.join(tempRoot, 'different-live'),
        notesDir,
        authDir
      })).toThrow(/Contradictory live authority root alias configuration/);

      // Array descriptor validations: unknown field, whitespace path/name, string booleans
      expect(() => normalizeRecoveryProtectedRoots([
        { name: 'authorityDir', path: liveAuthDir, isLiveAuthority: true, unknownField: 1 }
      ])).toThrow(/Unknown field unknownField/);

      expect(() => normalizeRecoveryProtectedRoots([
        { name: 'authorityDir', path: ' ' + liveAuthDir, isLiveAuthority: true }
      ])).toThrow(/path contains invalid whitespace/);

      expect(() => normalizeRecoveryProtectedRoots([
        { name: ' authorityDir ', path: liveAuthDir, isLiveAuthority: true }
      ])).toThrow(/name contains invalid whitespace/);

      expect(() => normalizeRecoveryProtectedRoots([
        { name: 'notesDir', path: notesDir, optional: 'true' }
      ])).toThrow(/optional field must be boolean/);

      expect(() => normalizeRecoveryProtectedRoots([
        { name: 'notesDir', path: notesDir, required: 'false' }
      ])).toThrow(/required field must be boolean/);

      expect(() => normalizeRecoveryProtectedRoots([
        { name: 'authorityDir', path: liveAuthDir, isLiveAuthority: 'true' }
      ])).toThrow(/isLiveAuthority field must be boolean/);
    });
  });

  describe('validateRecoveryRoot', () => {
    test('rejects unset, empty, or non-string recoveryRoot with 503', () => {
      for (const bad of [undefined, null, '', '   ', 123, {}]) {
        expect(() => validateRecoveryRoot({ recoveryRoot: bad, protectedRoots: getProtectedRoots() }))
          .toThrow(expect.objectContaining({
            code: 'SENSOR_RECOVERY_ROOT_UNAVAILABLE',
            status: 503
          }));
      }

      expect(() => validateRecoveryRoot({
        recoveryRoot: ' ' + validRecoveryRoot + ' ',
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(/Recovery root path contains invalid whitespace/);
    });

    test('validates valid root and returns frozen identity object', () => {
      const id = validateRecoveryRoot({
        recoveryRoot: validRecoveryRoot,
        protectedRoots: getProtectedRoots(),
        fs
      });
      expect(id).toBeDefined();
      expect(id.rootPath).toBe(validRecoveryRoot);
      expect(id.dev).toBeDefined();
      expect(id.ino).toBeDefined();
      expect(Object.isFrozen(id)).toBe(true);
    });

    test('sanitizes and wraps storage errors with SENSOR_RECOVERY_STORAGE_INSECURE 500', () => {
      expect(() => validateRecoveryRoot({
        recoveryRoot: 'relative/path',
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_STORAGE_INSECURE',
        status: 500
      }));

      expect(() => validateRecoveryRoot({
        recoveryRoot: path.join(tempRoot, 'non-existent'),
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_STORAGE_INSECURE',
        status: 500
      }));

      expect(() => validateRecoveryRoot({
        recoveryRoot: liveAuthDir,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_STORAGE_INSECURE'
      }));

      const throwingFs = {
        ...fs,
        lstatSync: () => { throw new Error('custom failure'); }
      };
      expect(() => validateRecoveryRoot({
        recoveryRoot: validRecoveryRoot,
        protectedRoots: getProtectedRoots(),
        fs: throwingFs
      })).toThrow('custom failure');
    });

    test('optional protected roots missing with ENOENT succeed, while required roots fail', () => {
      const missingOptionalRoots = {
        authorityDir: liveAuthDir,
        notesDir: { path: path.join(tempRoot, 'missing-notes'), optional: true },
        authDir: { path: path.join(tempRoot, 'missing-auth'), optional: true },
        mediaDir: { path: path.join(tempRoot, 'missing-media'), optional: true }
      };
      const valid = validateRecoveryRoot({
        recoveryRoot: validRecoveryRoot,
        protectedRoots: missingOptionalRoots,
        fs
      });
      expect(valid.rootPath).toBe(validRecoveryRoot);

      const missingRequiredRoots = {
        authorityDir: path.join(tempRoot, 'missing-authority'),
        notesDir,
        authDir
      };
      expect(() => validateRecoveryRoot({
        recoveryRoot: validRecoveryRoot,
        protectedRoots: missingRequiredRoots,
        fs
      })).toThrow(/Live sensor authority storage is inaccessible/);
    });
  });

  describe('resolveRecoveryTarget', () => {
    test('validates recoveryId, archiveSha256, and jobId', () => {
      const base = {
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      };

      for (const badId of ['UPPERCASE111122223333444455556666', 'short', 'g'.repeat(32), 123]) {
        expect(() => resolveRecoveryTarget({ ...base, recoveryId: badId }))
          .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID', status: 400 }));
      }

      for (const badSha of ['A'.repeat(64), 'short', 'z'.repeat(64), null]) {
        expect(() => resolveRecoveryTarget({ ...base, archiveSha256: badSha }))
          .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID', status: 400 }));
      }

      for (const badJob of ['not-uuid', '11111111-2222-4333-8444-55556666777G', validJobId.toUpperCase(), {}]) {
        expect(() => resolveRecoveryTarget({ ...base, jobId: badJob }))
          .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_TARGET_INVALID', status: 400 }));
      }
    });

    test('creates target directory 0700 and durable 0600 binding ledger exclusively on first resolution', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      expect(target).toBeDefined();
      expect(target.recoveryId).toBe(validRecoveryId);
      expect(target.jobId).toBe(validJobId);
      expect(target.archiveSha256).toBe(validArchiveSha);
      expect(target.targetDir).toBe(path.join(validRecoveryRoot, validRecoveryId));
      expect(target.dbPath).toBe(path.join(target.targetDir, TARGET_DB_FILENAME));
      expect(target.partialPath).toBe(path.join(target.targetDir, TARGET_PARTIAL_FILENAME));
      expect(target.ledgerPath).toBe(path.join(target.targetDir, TARGET_LEDGER_FILENAME));

      const dirStat = fs.statSync(target.targetDir);
      expect(dirStat.mode & 0o777).toBe(0o700);

      const ledgerStat = fs.statSync(target.ledgerPath);
      expect(ledgerStat.mode & 0o777).toBe(0o600);
      expect(ledgerStat.nlink).toBe(1);

      const ledger = JSON.parse(fs.readFileSync(target.ledgerPath, 'utf8'));
      expect(ledger).toMatchObject({
        contract_version: LEDGER_CONTRACT_VERSION,
        recovery_id: validRecoveryId,
        job_id: validJobId,
        archive_sha256: validArchiveSha
      });
      expect(typeof ledger.bound_at_utc).toBe('string');

      const summary = target.publicSummary();
      expect(summary).toEqual({ recoveryId: validRecoveryId, status: 'resolved' });
      expect(summary.targetDir).toBeUndefined();
      expect(summary.dbPath).toBeUndefined();
    });

    test('preexisting directory with exact matching binding returns target idempotently', () => {
      const first = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      const second = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      expect(second.targetDir).toBe(first.targetDir);
      expect(second.ledgerPath).toBe(first.ledgerPath);
    });

    test('preexisting directory missing binding ledger throws SENSOR_RECOVERY_TARGET_DIVERGENT 409', () => {
      const targetDir = path.join(validRecoveryRoot, validRecoveryId);
      fs.mkdirSync(targetDir, { mode: 0o700 });

      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_TARGET_DIVERGENT',
        status: 409
      }));
    });

    test('preexisting directory with mismatched binding throws SENSOR_RECOVERY_TARGET_DIVERGENT 409', () => {
      resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      const diffJobId = '99999999-2222-4333-8444-555566667777';
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: diffJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_TARGET_DIVERGENT',
        status: 409
      }));

      const diffSha = 'b'.repeat(64);
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: diffSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(expect.objectContaining({
        code: 'SENSOR_RECOVERY_TARGET_DIVERGENT',
        status: 409
      }));
    });

    test('rejects unsafe preexisting directory or ledger mode/ownership', () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      fs.chmodSync(target.targetDir, 0o755);
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(/Recovery target directory permissions are not exact 0700/);
      fs.chmodSync(target.targetDir, 0o700);

      fs.chmodSync(target.ledgerPath, 0o644);
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(/Recovery target binding ledger file is unsafe/);
      fs.chmodSync(target.ledgerPath, 0o600);

      fs.writeFileSync(target.ledgerPath, '{not valid json', { mode: 0o600 });
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(/Recovery target binding ledger is corrupt/);

      const altDir = path.join(tempRoot, 'alt-dir');
      fs.mkdirSync(altDir, { mode: 0o700 });
      fs.rmSync(target.targetDir, { recursive: true, force: true });
      fs.symlinkSync(altDir, target.targetDir);
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(/Recovery target directory path is unsafe/);

      fs.rmSync(target.targetDir, { recursive: true, force: true });
      fs.mkdirSync(target.targetDir, { mode: 0o700 });
      const outsideFile = path.join(tempRoot, 'outside.json');
      fs.writeFileSync(outsideFile, '{}', { mode: 0o600 });
      fs.symlinkSync(outsideFile, target.ledgerPath);
      expect(() => resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      })).toThrow(/Recovery target binding ledger file is unsafe/);

      fs.rmSync(target.targetDir, { recursive: true, force: true });
    });
  });

  describe('allocateRecoveryPartial', () => {
    let target;

    beforeEach(() => {
      target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });
    });

    test('allocates partial file exclusively with mode 0600', () => {
      const alloc = allocateRecoveryPartial({ target, fs, content: 'initial-data' });
      expect(alloc).toBeDefined();
      expect(alloc.partialPath).toBe(target.partialPath);
      expect(typeof alloc.allocationToken).toBe('string');
      expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('initial-data');

      const stat = fs.statSync(target.partialPath);
      expect(stat.mode & 0o777).toBe(0o600);

      // Re-allocating same target idempotently returns existing allocation
      const second = allocateRecoveryPartial({ target, fs, allocationToken: alloc.allocationToken });
      expect(second.dev).toBe(alloc.dev);
      expect(second.ino).toBe(alloc.ino);
    });

    test('rejects if partial file is occupied by unowned or different allocation', () => {
      fs.writeFileSync(target.partialPath, 'unowned', { mode: 0o600 });
      expect(() => allocateRecoveryPartial({ target, fs }))
        .toThrow(expect.objectContaining({
          code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED',
          status: 409
        }));
    });
  });

  describe('publishRecoveryTarget', () => {
    let target;

    beforeEach(() => {
      target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });
    });

    test('publishes valid allocated partial with link, unlinks partial, directory fsyncs, and results in nlink 1', async () => {
      allocateRecoveryPartial({ target, fs, content: 'dla-sqlite-content' });

      const steps = [];
      let validatePartialCalled = false;
      const res = await publishRecoveryTarget({
        target,
        validatePartial: async p => {
          validatePartialCalled = true;
          expect(p).toBe(target.partialPath);
          return makeValidProof(target);
        },
        fs,
        step: name => steps.push(name)
      });

      expect(validatePartialCalled).toBe(true);
      expect(res.status).toBe('published');
      expect(res.recoveryId).toBe(validRecoveryId);
      expect(res.dbPath).toBe(target.dbPath);
      expect(res.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'published' });

      expect(fs.existsSync(target.partialPath)).toBe(false);

      const stat = fs.statSync(target.dbPath);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(stat.nlink).toBe(1);
      expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('dla-sqlite-content');

      expect(steps).toEqual(['before-fsync-partial', 'before-link', 'after-link', 'after-publish-link-fsync', 'after-partial-unlink', 'after-anchor-unlink', 'after-unlink', 'after-fsync']);
    });

    test('verifies existing target file idempotently when valid proof returned', async () => {
      fs.writeFileSync(target.dbPath, 'already-published', { mode: 0o600 });

      let validateExistingCalled = false;
      const res = await publishRecoveryTarget({
        target,
        validateExisting: async p => {
          validateExistingCalled = true;
          expect(p).toBe(target.dbPath);
          return makeValidProof(target);
        },
        fs
      });

      expect(validateExistingCalled).toBe(true);
      expect(res.status).toBe('verified_existing');
      expect(res.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'verified_existing' });
    });
  });

  describe('cleanTransientPartial', () => {
    let target;

    beforeEach(() => {
      target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });
    });

    test('returns false if partial does not exist', () => {
      expect(cleanTransientPartial({ target, fs })).toBe(false);
    });

    test('unlinks owned single-link regular partial safely', () => {
      const allocation = allocateRecoveryPartial({ target, fs, content: 'transient-content' });
      expect(fs.existsSync(target.partialPath)).toBe(true);

      expect(cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs })).toBe(true);
      expect(fs.existsSync(target.partialPath)).toBe(false);
    });

    test('refuses to delete partial if hardlinked to completed target', () => {
      const allocation = allocateRecoveryPartial({ target, fs, content: 'content' });
      fs.linkSync(target.partialPath, target.dbPath);

      expect(() => cleanTransientPartial({ target, allocationToken: allocation.allocationToken, fs }))
        .toThrow(/Published or foreign final target blocks allocation cleanup/);

      expect(fs.existsSync(target.dbPath)).toBe(true);
      expect(fs.existsSync(target.partialPath)).toBe(true);
    });
  });

  describe('inspectRecoveryTarget', () => {
    test('inspects target states accurately without exposing host paths in summary', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots(),
        fs
      });

      let ins = inspectRecoveryTarget({ target, fs });
      expect(ins.exists).toBe(true);
      expect(ins.status).toBe('empty');
      expect(ins.publicSummary()).toEqual({ recoveryId: validRecoveryId, status: 'empty' });

      allocateRecoveryPartial({ target, fs, content: 'partial' });
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('partial_present');

      fs.linkSync(target.partialPath, target.dbPath);
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('reconcile_required');

      fs.unlinkSync(target.partialPath);
      // dbPath exists without verified callback -> unverified
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('reconcile_required');

      // After trusted validation callback runs via publishRecoveryTarget -> published
      await publishRecoveryTarget({
        target,
        validateExisting: async () => makeValidProof(target),
        fs
      });
      ins = inspectRecoveryTarget({ target, fs });
      expect(ins.status).toBe('published');
    });

    test('default parameters for fs, allocationToken, content, step, proof work without explicit passing', async () => {
      const target = resolveRecoveryTarget({
        recoveryRoot: validRecoveryRoot,
        recoveryId: validRecoveryId,
        archiveSha256: validArchiveSha,
        jobId: validJobId,
        protectedRoots: getProtectedRoots()
      });

      const alloc1 = allocateRecoveryPartial({ target });
      expect(fs.existsSync(target.partialPath)).toBe(true);

      expect(cleanTransientPartial({ target, allocationToken: alloc1.allocationToken })).toBe(true);
      expect(fs.existsSync(target.partialPath)).toBe(false);

      allocateRecoveryPartial({
        target,
        content: Buffer.from('buffer-content')
      });
      expect(fs.readFileSync(target.partialPath, 'utf8')).toBe('buffer-content');

      const pub = await publishRecoveryTarget({
        target,
        validatePartial: async () => makeValidProof(target)
      });
      expect(pub.status).toBe('published');

      const ins = inspectRecoveryTarget({ target });
      expect(ins.status).toBe('published');
    });
  });
});
