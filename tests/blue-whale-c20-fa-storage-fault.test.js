'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { restrictResticSnapshotPublication, SNAPSHOT_DIRECTORY, REFUSAL_MODE } =
  require('./helpers/blue-whale-c20-fa-storage-fault');

const tempRoots = [];

function makePrivateRepository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c20-fa-storage-fault-'));
  fs.chmodSync(root, 0o700);
  tempRoots.push(root);
  const repository = path.join(root, 'media-repository');
  const snapshots = path.join(repository, SNAPSHOT_DIRECTORY);
  fs.mkdirSync(repository, { mode: 0o700 });
  fs.mkdirSync(snapshots, { mode: 0o700 });
  fs.writeFileSync(path.join(snapshots, 'existing-point.json'), 'existing point bytes\n', { mode: 0o600 });
  return { root, repository, snapshots };
}

afterEach(() => {
  while (tempRoots.length) fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
});

test('refuses Restic snapshot publication only at the owned snapshots leaf and restores after settlement', () => {
  const fixture = makePrivateRepository();
  const repositoryStatBefore = fs.lstatSync(fixture.repository, { bigint: true });
  const snapshotStatBefore = fs.lstatSync(fixture.snapshots, { bigint: true });
  const sentinelPath = path.join(fixture.snapshots, 'existing-point.json');
  const sentinelBefore = fs.readFileSync(sentinelPath);
  const restoration = restrictResticSnapshotPublication(fixture.repository);
  const repositoryDuring = fs.lstatSync(fixture.repository, { bigint: true });
  const snapshotDuring = fs.lstatSync(fixture.snapshots, { bigint: true });

  expect(restoration.leaf).toBe('snapshots');
  expect(restoration.refusalMode).toBe(REFUSAL_MODE);
  expect(repositoryDuring.mode & 0o777n).toBe(0o700n);
  expect(snapshotDuring.mode & 0o777n).toBe(0o500n);
  expect(String(snapshotDuring.dev)).toBe(String(snapshotStatBefore.dev));
  expect(String(snapshotDuring.ino)).toBe(String(snapshotStatBefore.ino));
  expect(fs.readFileSync(sentinelPath)).toEqual(sentinelBefore);
  expect(() => restoration.restore({ operationSettled: false })).toThrow(
    expect.objectContaining({ code: 'C20_FA_STORAGE_FAULT_UNOBSERVED' }));
  expect(fs.lstatSync(fixture.snapshots).mode & 0o777).toBe(0o500);

  expect(restoration.restore({ operationSettled: true })).toEqual(expect.objectContaining({
    restored: true, leaf: 'snapshots', originalMode: 0o700, refusalMode: 0o500
  }));
  const repositoryAfter = fs.lstatSync(fixture.repository, { bigint: true });
  const snapshotAfter = fs.lstatSync(fixture.snapshots, { bigint: true });
  expect(String(repositoryAfter.dev)).toBe(String(repositoryStatBefore.dev));
  expect(String(repositoryAfter.ino)).toBe(String(repositoryStatBefore.ino));
  expect(String(snapshotAfter.dev)).toBe(String(snapshotStatBefore.dev));
  expect(String(snapshotAfter.ino)).toBe(String(snapshotStatBefore.ino));
  expect(snapshotAfter.mode & 0o777n).toBe(0o700n);
  expect(fs.readFileSync(sentinelPath)).toEqual(sentinelBefore);
});

test('does not chmod a replaced snapshots directory during owned restoration', () => {
  const fixture = makePrivateRepository();
  const restoration = restrictResticSnapshotPublication(fixture.repository);
  const displaced = path.join(fixture.repository, 'snapshots-owned-refusal');
  fs.renameSync(fixture.snapshots, displaced);
  fs.mkdirSync(fixture.snapshots, { mode: 0o700 });
  try {
    expect(() => restoration.restore({ operationSettled: true })).toThrow(
      expect.objectContaining({ code: 'C20_FA_STORAGE_FAULT_UNOBSERVED' }));
    expect(fs.lstatSync(fixture.snapshots).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(displaced).mode & 0o777).toBe(0o500);
  } finally { fs.chmodSync(displaced, 0o700); }
});
