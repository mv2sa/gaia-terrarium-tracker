'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { openDla } = require('../../lib/sensor-authority-dla/open');
const { materializeR1 } = require('../../lib/sensor-recovery-runtime/materialize');
const files = require('../../lib/sensor-recovery-runtime/files');
const {
  validateRecoveryProvenance,
  readDlaRestoreBinding,
  readVerifiedDlaSourceIdentity,
  computeDlaRoot,
  hashPrivateArtifactTree,
  deriveRestoreIdentity
} = require('../../lib/sensor-recovery-runtime/provenance');

describe('R1 filesystem boundaries', () => {
  let root;
  let openedDlas;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-file-safety-'));
    fs.chmodSync(root, 0o700);
    openedDlas = [];
  });

  afterEach(() => {
    for (const db of openedDlas) if (db.open) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createVerifiedDla({ historicalPurpose = false } = {}) {
    const recoveryId = 'a'.repeat(32);
    const targetDir = path.join(root, recoveryId);
    fs.mkdirSync(targetDir, { mode: 0o700 });
    const dlaPath = path.join(targetDir, 'dla.sqlite');
    const created = new Database(dlaPath);
    createDlaSchema(created);
    if (historicalPurpose) {
      created.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run('series-1', 'terra-1', 'temp', 'Main Temp', 'Current purpose', 1, 'active', 10, 20, 2);
      created.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)')
        .run('purpose-op', 'series-1', 1, 'Current purpose', Buffer.from('historical request'), 'c'.repeat(64), 'updated', 2, 20);
      created.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run('purpose-event', 'purpose-op', 'series-1', 'Prior purpose', 'Current purpose', 1, 2, 'c'.repeat(64), 20, 'd'.repeat(64));
    }
    created.close();
    fs.chmodSync(dlaPath, 0o600);
    fs.writeFileSync(path.join(targetDir, 'target-binding.json'), JSON.stringify({
      contract_version: 'sensor-recovery-target-binding-v1',
      recovery_id: recoveryId,
      job_id: '11111111-2222-4333-8444-555555555555',
      archive_sha256: 'b'.repeat(64),
      bound_at_utc: '2026-10-04T12:00:00.000Z'
    }), { mode: 0o600, flag: 'wx' });
    const dla = openDla({ dbPath: dlaPath, Database, fs });
    openedDlas.push(dla);
    const sourceIdentity = readVerifiedDlaSourceIdentity(dla, dlaPath, { fs });
    return { dla, dlaPath, sourceIdentity };
  }

  function createForeignDb(filePath) {
    const db = new Database(filePath);
    createDlaSchema(db);
    db.close();
    fs.chmodSync(filePath, 0o600);
  }

  test('new R1 materialization is exclusive, private, hardened on reopen, and idempotent', () => {
    const source = createVerifiedDla();
    const target = path.join(root, 'r1.sqlite');
    expect(() => materializeR1({ dla: source.dla, dlaPath: source.dlaPath, r1Path: target, Database, fs }))
      .toThrow(/Verified DLA source identity is required/);
    expect(fs.existsSync(target)).toBe(false);
    expect(() => materializeR1({
      ...source,
      sourceIdentity: { ...source.sourceIdentity, recoveryId: 'd'.repeat(32) },
      r1Path: target,
      Database,
      fs
    })).toThrow(/does not match verified DLA provenance/);
    expect(fs.existsSync(target)).toBe(false);
    const first = materializeR1({ ...source, r1Path: target, Database, fs });
    expect(first.epoch.phase).toBe('materialized');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.lstatSync(target).nlink).toBe(1);
    first.r1.close();

    const retry = materializeR1({ ...source, r1Path: target, Database, fs });
    expect(retry.newRows).toBe(0);
    retry.r1.close();
  });

  test('an explicitly opened exclusive blank database is initialized as new R1 and then reopened hardened', () => {
    const source = createVerifiedDla();
    const target = path.join(root, 'opened-new.sqlite');
    const fd = fs.openSync(target, 'wx', 0o600);
    fs.closeSync(fd);
    const callerHandle = new Database(target, { fileMustExist: true });
    const result = materializeR1({ ...source, target: callerHandle, Database, fs });
    expect(result.r1.pragma('application_id', { simple: true })).toBe(require('../../lib/sensor-recovery-runtime/schema').RECOVERY_R1_APPLICATION_ID);
    expect(callerHandle.pragma('application_id', { simple: true })).toBe(result.r1.pragma('application_id', { simple: true }));
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    result.r1.close();
    callerHandle.close();
  });

  test('historical purpose evidence loads through forward-only guards and exact retry stays idempotent', () => {
    const source = createVerifiedDla({ historicalPurpose: true });
    const target = path.join(root, 'r1-purpose.sqlite');
    const first = materializeR1({ ...source, r1Path: target, Database, fs });
    expect(first.r1.prepare('SELECT purpose,purpose_version FROM sensor_logical_series WHERE series_id=?').get('series-1'))
      .toEqual({ purpose: 'Current purpose', purpose_version: 2 });
    expect(first.r1.prepare('SELECT count(*) AS c FROM sensor_logical_purpose_requests').get().c).toBe(1);
    expect(first.r1.prepare('SELECT count(*) AS c FROM sensor_logical_purpose_events').get().c).toBe(1);
    first.r1.close();

    const retry = materializeR1({ ...source, r1Path: target, Database, fs });
    expect(retry.newRows).toBe(0);
    expect(retry.r1.prepare('SELECT purpose,purpose_version FROM sensor_logical_series WHERE series_id=?').get('series-1'))
      .toEqual({ purpose: 'Current purpose', purpose_version: 2 });
    retry.r1.close();
  });

  test('existing DLA database is refused without changing any bytes or SQLite identity', () => {
    const source = createVerifiedDla();
    const target = path.join(root, 'dla.sqlite');
    createForeignDb(target);
    const before = fs.readFileSync(target);
    const db = new Database(target, { readonly: true, fileMustExist: true });
    const originalAppId = db.pragma('application_id', { simple: true });
    const originalUserVersion = db.pragma('user_version', { simple: true });
    db.close();

    expect(() => materializeR1({ ...source, r1Path: target, Database, fs })).toThrow();
    expect(fs.readFileSync(target)).toEqual(before);
    const after = new Database(target, { readonly: true, fileMustExist: true });
    expect(after.pragma('application_id', { simple: true })).toBe(originalAppId);
    expect(after.pragma('user_version', { simple: true })).toBe(originalUserVersion);
    after.close();
  });

  test('existing R1 candidates with unsafe mode, owner, or a check/open race are refused byte-for-byte', () => {
    const source = createVerifiedDla();
    const target = path.join(root, 'unsafe.sqlite');
    createForeignDb(target);
    const original = fs.readFileSync(target);
    fs.chmodSync(target, 0o640);
    expect(() => materializeR1({ ...source, r1Path: target, Database, fs })).toThrow(/mode 0600/);
    expect(fs.readFileSync(target)).toEqual(original);
    fs.chmodSync(target, 0o600);

    const wrongOwnerFs = Object.create(fs);
    wrongOwnerFs.lstatSync = candidate => {
      const stat = fs.lstatSync(candidate);
      if (candidate !== target) return stat;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: process.getuid() + 1 });
    };
    expect(() => materializeR1({ ...source, r1Path: target, Database, fs: wrongOwnerFs })).toThrow(/owned/);
    expect(fs.readFileSync(target)).toEqual(original);

    const raced = path.join(root, 'race.sqlite');
    let swaps = 0;
    const raceFs = Object.create(fs);
    raceFs.lstatSync = candidate => {
      if (candidate === raced && ++swaps === 1) {
        const stat = fs.lstatSync(candidate);
        fs.unlinkSync(candidate);
        fs.symlinkSync(target, candidate);
        return stat;
      }
      return fs.lstatSync(candidate);
    };
    createForeignDb(raced);
    const racedBefore = fs.readFileSync(target);
    expect(() => materializeR1({ ...source, r1Path: raced, Database, fs: raceFs })).toThrow();
    expect(fs.lstatSync(raced).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target)).toEqual(racedBefore);
  });

  test('existing symlink and hardlink aliases are rejected without mutation', () => {
    const source = createVerifiedDla();
    const foreign = path.join(root, 'foreign.sqlite');
    createForeignDb(foreign);
    const original = fs.readFileSync(foreign);
    const symlink = path.join(root, 'sym.sqlite');
    fs.symlinkSync(foreign, symlink);
    expect(() => materializeR1({ ...source, r1Path: symlink, Database, fs })).toThrow();
    expect(fs.readFileSync(foreign)).toEqual(original);
    expect(fs.lstatSync(symlink).isSymbolicLink()).toBe(true);

    const hardlink = path.join(root, 'hard.sqlite');
    fs.linkSync(foreign, hardlink);
    expect(() => materializeR1({ ...source, r1Path: foreign, Database, fs })).toThrow();
    expect(fs.lstatSync(foreign).nlink).toBe(2);
    expect(fs.readFileSync(foreign)).toEqual(original);
  });

  test('exclusive file helper rejects unsafe roots, modes, links, and existing names', () => {
    const file = path.join(root, 'exclusive');
    expect(files.assertPrivateDestination(path.join(root, 'new-target'), fs)).toBeTruthy();
    expect(() => files.assertPrivateDestination(file, fs)).not.toThrow();
    expect(() => files.assertPrivateDestination('relative-target', fs)).toThrow(/absolute and normalized/);
    const created = files.createExclusivePrivateFile(file, fs);
    fs.closeSync(created.fd);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.lstatSync(file).nlink).toBe(1);
    expect(() => files.assertPrivateDestination(file, fs)).toThrow(/must not already exist/);
    expect(() => files.createExclusivePrivateFile(file, fs)).toThrow();

    const hard = path.join(root, 'hard');
    fs.linkSync(file, hard);
    expect(() => files.assertPrivateRegularFile(file, fs)).toThrow(/single-link/);
    fs.unlinkSync(hard);
    fs.chmodSync(file, 0o644);
    expect(() => files.assertPrivateRegularFile(file, fs)).toThrow(/mode 0600/);
    fs.chmodSync(file, 0o600);

    const wrongOwnerFs = Object.create(fs);
    wrongOwnerFs.lstatSync = target => {
      const stat = fs.lstatSync(target);
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: process.getuid() + 1 });
    };
    expect(() => files.assertPrivateRegularFile(file, wrongOwnerFs)).toThrow(/owned/);
    expect(() => files.readFreshSecret(file, { fs: wrongOwnerFs })).toThrow(/owned/);
    expect(() => files.assertPrivateDirectory(root, {
      ...fs,
      lstatSync: target => {
        const stat = fs.lstatSync(target);
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mode: (stat.mode & ~0o777) | 0o755 });
      }
    })).toThrow(/private mode 0700/);
    expect(() => files.assertDirectoryIdentity(root, { dev: -1, ino: -1, uid: process.getuid() }, fs)).toThrow(/identity changed/);
    expect(() => files.assertPrivateDirectory(path.join(root, 'missing'), fs)).toThrow();
  });

  test('write helper is exclusive and cleans only its own partial on disk-full', () => {
    const target = path.join(root, 'artifact.json');
    expect(files.writeExclusivePrivateFile(target, Buffer.from('{"ok":true}'), fs)).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}');
    expect(files.writeExclusivePrivateFile(target, Buffer.from('{"ok":true}'), fs)).toBe(true);
    expect(() => files.writeExclusivePrivateFile(target, Buffer.from('different'), fs)).toThrow();
    expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}');

    const partial = path.join(root, 'diskfull');
    const diskFullFs = Object.create(fs);
    diskFullFs.writeFileSync = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
    expect(() => files.writeExclusivePrivateFile(partial, Buffer.from('secret'), diskFullFs)).toThrow(/full/);
    expect(fs.existsSync(partial)).toBe(false);
  });

  test('exclusive-create race preserves the foreign replacement', () => {
    const target = path.join(root, 'raced');
    let targetChecks = 0;
    const racingFs = Object.create(fs);
    racingFs.lstatSync = candidate => {
      if (candidate === target && ++targetChecks === 1) {
        const stat = fs.lstatSync(candidate);
        fs.unlinkSync(candidate);
        fs.symlinkSync(path.join(root, 'foreign-target'), candidate);
        return stat;
      }
      return fs.lstatSync(candidate);
    };
    expect(() => files.createExclusivePrivateFile(target, racingFs)).toThrow();
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  });

  test('fresh secret reads revalidate owner, mode, links, identity, and length on use', () => {
    const secretPath = path.join(root, 'fresh.key');
    fs.writeFileSync(secretPath, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
    expect(files.readFreshSecret(secretPath, { fs })).toHaveLength(32);
    expect(() => files.readFreshSecret(secretPath, { fs, expectedBytes: 31 })).toThrow(/invalid length/);
    fs.chmodSync(secretPath, 0o640);
    expect(() => files.readFreshSecret(secretPath, { fs })).toThrow(/mode 0600/);
    fs.chmodSync(secretPath, 0o600);
    const hard = path.join(root, 'secret-hardlink');
    fs.linkSync(secretPath, hard);
    expect(() => files.readFreshSecret(secretPath, { fs })).toThrow(/single-link/);
    fs.unlinkSync(hard);

    const link = path.join(root, 'secret-link');
    fs.symlinkSync(secretPath, link);
    expect(() => files.readFreshSecret(link, { fs })).toThrow();

    const changing = path.join(root, 'changing.key');
    fs.writeFileSync(changing, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
    const replacement = path.join(root, 'replacement.key');
    fs.writeFileSync(replacement, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
    const swappedFs = Object.create(fs);
    swappedFs.readFileSync = fd => {
      const bytes = fs.readFileSync(fd);
      fs.renameSync(replacement, changing);
      return bytes;
    };
    expect(() => files.readFreshSecret(changing, { fs: swappedFs })).toThrow(/identity|permissions|link/);
    expect(fs.statSync(changing).size).toBe(32);
  });

  test('provenance accepts only exact validated identities and reads a private restore binding', () => {
    const identity = {
      recoveryId: 'a'.repeat(32),
      archiveSha256: 'b'.repeat(64),
      dlaRootSha256: 'c'.repeat(64),
      jobId: '11111111-2222-4333-8444-555555555555'
    };
    expect(validateRecoveryProvenance(identity)).toEqual(identity);
    expect(() => validateRecoveryProvenance(null)).toThrow(/strict recovery\/archive\/DLA\/job binding/);
    expect(() => validateRecoveryProvenance({ ...identity, unexpected: true })).toThrow(/strict recovery\/archive\/DLA\/job binding/);
    expect(() => validateRecoveryProvenance({ ...identity, recoveryId: 'not-an-id' })).toThrow(/strict recovery\/archive\/DLA\/job binding/);

    const targetDir = path.join(root, identity.recoveryId);
    fs.mkdirSync(targetDir, { mode: 0o700 });
    const dlaPath = path.join(targetDir, 'dla.sqlite');
    createForeignDb(dlaPath);
    fs.writeFileSync(path.join(targetDir, 'target-binding.json'), JSON.stringify({
      contract_version: 'sensor-recovery-target-binding-v1',
      recovery_id: identity.recoveryId,
      job_id: identity.jobId,
      archive_sha256: identity.archiveSha256,
      bound_at_utc: '2026-10-04T12:00:00.000Z'
    }), { mode: 0o600, flag: 'wx' });
    expect(readDlaRestoreBinding(dlaPath, { fs })).toEqual({
      recoveryId: identity.recoveryId,
      archiveSha256: identity.archiveSha256,
      jobId: identity.jobId
    });
    const validatedDla = openDla({ dbPath: dlaPath, Database, fs });
    const verifiedIdentity = readVerifiedDlaSourceIdentity(validatedDla, dlaPath, { fs });
    expect(verifiedIdentity).toEqual({
      recoveryId: identity.recoveryId,
      archiveSha256: identity.archiveSha256,
      dlaRootSha256: computeDlaRoot(validatedDla),
      jobId: identity.jobId
    });
    expect(validateRecoveryProvenance({ ...verifiedIdentity })).toEqual(verifiedIdentity);
    validatedDla.close();

    const ledger = path.join(targetDir, 'target-binding.json');
    fs.chmodSync(ledger, 0o640);
    expect(() => readDlaRestoreBinding(dlaPath, { fs })).toThrow(/mode 0600/);
    fs.chmodSync(ledger, 0o600);
    fs.unlinkSync(ledger);
    fs.symlinkSync(dlaPath, ledger);
    expect(() => readDlaRestoreBinding(dlaPath, { fs })).toThrow();
    expect(() => readDlaRestoreBinding(path.join(targetDir, 'missing.sqlite'), { fs })).toThrow();
  });

  test('DLA root uses projected TEXT bytes, typed values, spec order, and preserved event rowid', () => {
    const createRoot = (eventRowid, rawValue = 20) => {
      const db = new Database(':memory:');
      createDlaSchema(db);
      const config = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
      const calibration = '{"temp_offset_c":0}';
      const digest = value => crypto.createHash('sha256').update(value).digest('hex');
      db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
      db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg', 'terra-1', 'temp', config, digest(config), 1);
      db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal', 'terra-1', 'temp', calibration, digest(calibration), 1);
      db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p1', 'g1', 'terra-1', 'temp', 1, 'active', 'capture', 1);
      db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p1', 'g1', 'cfg', 'cal', 1);
      db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run('series-1', 'terra-1', 'temp', 'Main Temp', 'Tracking', 1, 'active', 1, 1, 1);
      db.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?,?,?,?,?,?,?,?,?)')
        .run('request-1', 'series-1', 1, 'Tracking', Buffer.from('typed-blob'), 'b'.repeat(64), 'no_change', 1, 1);
      db.prepare('INSERT INTO sensor_events (event_rowid,producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(eventRowid, 'p1', 'g1', 1, 'a'.repeat(64), 'reading', 'terra-1', 'temp', 'cfg', 'cal',
          '2026-10-04T00:00:00Z', '2026-10-04T00:00:00Z', 'UTC', '2026-10-04T00:00:00Z', rawValue, 'C', 20, 'C', null, null);
      db.pragma('query_only = ON');
      return db;
    };
    const writable = new Database(':memory:');
    createDlaSchema(writable);
    expect(() => computeDlaRoot(writable)).toThrow(/read-only database handle/);
    writable.close();
    const first = createRoot(50);
    const second = createRoot(51);
    const invalidStorage = createRoot(52, 'not-a-real');
    const firstRoot = computeDlaRoot(first);
    expect(firstRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(computeDlaRoot(second)).not.toBe(firstRoot);
    expect(() => computeDlaRoot(invalidStorage)).toThrow(/unexpected SQLite storage type/);
    first.close();
    second.close();
    invalidStorage.close();
  });

  test('artifact identity hashes actual private files and rejects path swaps and aliases', () => {
    const artifactDir = path.join(root, 'archive-tree');
    const nested = path.join(artifactDir, 'sensor-authority');
    fs.mkdirSync(artifactDir, { mode: 0o700 });
    fs.mkdirSync(nested, { mode: 0o700 });
    const manifest = path.join(artifactDir, 'archive-manifest.json');
    const chunk = path.join(nested, 'chunk.ndjson');
    fs.writeFileSync(manifest, '{"sensor_authority":{}}', { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(chunk, 'canonical bytes', { mode: 0o600, flag: 'wx' });
    const tree = hashPrivateArtifactTree(artifactDir, { fs });
    expect(tree.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(tree.manifestBytes.toString('utf8')).toBe('{"sensor_authority":{}}');
    expect(tree.readChunk('sensor-authority/chunk.ndjson')).toEqual(Buffer.from('canonical bytes'));
    expect(() => tree.readChunk('../archive-manifest.json')).toThrow(/path is invalid/);
    expect(() => tree.readChunk('missing')).toThrow(/absent from the verified file tree/);
    expect(deriveRestoreIdentity(tree.archiveSha256).jobId).toMatch(/-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-/);
    expect(() => deriveRestoreIdentity('bad')).toThrow(/Archive SHA-256 is invalid/);

    fs.writeFileSync(chunk, 'mutated bytes');
    expect(() => tree.readChunk('sensor-authority/chunk.ndjson')).toThrow(/identity changed|bytes changed/);

    const alias = path.join(nested, 'alias');
    fs.linkSync(manifest, alias);
    expect(() => hashPrivateArtifactTree(artifactDir, { fs })).toThrow(/linked/);
    fs.unlinkSync(alias);
    const symlink = path.join(nested, 'symbolic');
    fs.symlinkSync(chunk, symlink);
    expect(() => hashPrivateArtifactTree(artifactDir, { fs })).toThrow(/symbolic links/);
    expect(() => hashPrivateArtifactTree('relative-tree', { fs })).toThrow(/absolute normalized/);
  });
});
