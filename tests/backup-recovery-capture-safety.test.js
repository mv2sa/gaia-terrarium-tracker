'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { stageApplicationRecoveryDataset, stageResidentProfiles } = require('../lib/backup-recovery/capture');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../lib/sensor-authority-store-v10');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { setupTestInstallation } = require('./helpers/backup-recovery-installation');

test('the maintained second Backup API copy enforces the actual private page-byte ceiling', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-private-budget-'));
  fs.chmodSync(root, 0o700);
  try {
    const fixture = setupTestInstallation(root);
    const source = new Database(fixture.dbPath, { readonly: true, fileMustExist: true });
    const maximum = source.pragma('page_size', { simple: true }) * source.pragma('page_count', { simple: true });
    source.close();
    const app = path.join(root, 'app'), media = path.join(root, 'media'), scratch = path.join(root, 'work');
    for (const directory of [app, media, scratch]) fs.mkdirSync(directory, { mode: 0o700 });
    await expect(stageApplicationRecoveryDataset({
      sourcePaths: fixture.roots, sourceCutoff: '2026-10-16T12:00:00.000Z',
      appStagingDir: app, mediaStagingDir: media, scratchDir: scratch,
      Database, fs, createSensorAuthorityService, createKeeperContinuityService,
      limits: { maxPrivateSnapshotBytes: maximum }, check: () => {},
      ports: { openSensorAuthorityStoreSnapshotReadOnlyV10: async options => {
        const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10(options);
        // Deliberately enlarge only the owned private copy after the genuine first
        // snapshot. The maintained export must not exceed its separately bound cap.
        const owned = new Database(snapshot.name);
        owned.exec('CREATE TABLE budget_fault (bytes BLOB); INSERT INTO budget_fault VALUES (zeroblob(131072))');
        owned.close();
        return snapshot;
      } }
    })).rejects.toMatchObject({ code: 'BACKUP_V2_LIMIT_EXCEEDED' });
    expect(fs.existsSync(path.join(app, 'backup-manifest.json'))).toBe(false);
    expect(fs.readdirSync(path.join(scratch, 'v10-snapshot-parent'))).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true }); }
}, 15000);

test('an asynchronous private authority close failure is awaited and both failures are retained', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-close-failure-'));
  fs.chmodSync(root, 0o700);
  try {
    const fixture = setupTestInstallation(root);
    const app = path.join(root, 'app'), media = path.join(root, 'media'), scratch = path.join(root, 'work');
    for (const directory of [app, media, scratch]) fs.mkdirSync(directory, { mode: 0o700 });
    const closeFailure = Object.assign(new Error('private close failed'), { code: 'PRIVATE_CLOSE_FAILED' });
    let failure;
    try {
      await stageApplicationRecoveryDataset({
        sourcePaths: fixture.roots, sourceCutoff: '2026-10-16T12:00:00.000Z',
        appStagingDir: app, mediaStagingDir: media, scratchDir: scratch,
        Database, fs, createKeeperContinuityService, check: () => {},
        createSensorAuthorityService: dependencies => {
          const service = createSensorAuthorityService(dependencies);
          const originalClose = service.close.bind(service);
          service.close = async () => { await originalClose(); throw closeFailure; };
          return service;
        }
      });
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors).toEqual([closeFailure, closeFailure]);
    expect(failure.code).toBe('PRIVATE_CLOSE_FAILED');
    expect(fs.existsSync(path.join(app, 'backup-manifest.json'))).toBe(false);
    expect(fs.readdirSync(path.join(scratch, 'v10-snapshot-parent'))).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true }); }
}, 15000);

test.each([
  { maximum: 32768, bytes: 32769 },
  { maximum: 2 * 1024 * 1024, bytes: 1024 * 1024 + 1 }
])('oversized profile bytes are rejected before parsing or copying: %j', ({ maximum, bytes }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-profile-budget-'));
  fs.chmodSync(root, 0o700);
  try {
    const fixture = setupTestInstallation(root);
    const source = path.join(fixture.roots.R, 'terra-1', 'resident-1.json');
    const content = Buffer.alloc(bytes, 0x61);
    fs.writeFileSync(source, content);
    const output = path.join(root, 'profile-output');
    fs.mkdirSync(output, { mode: 0o700 });
    const admit = jest.fn();
    expect(() => stageResidentProfiles({
      rootR: fixture.roots.R, registry: fixture.registry, notesDir: fixture.roots.N,
      appStagingDir: output, fsImpl: fs, check: () => {}, maxFileBytes: maximum, admitFile: admit
    })).toThrow(expect.objectContaining({ code: 'QUOTA_EXCEEDED' }));
    expect(admit).not.toHaveBeenCalled();
    expect(fs.readFileSync(source)).toEqual(content);
    expect(fs.readdirSync(output)).toEqual([]);
    fixture.session.close();
    fixture.workspace.close();
  } finally { fs.rmSync(root, { recursive: true }); }
}, 15000);
