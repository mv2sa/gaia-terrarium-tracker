'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBackupRecoveryService } = require('../lib/services/backup-recovery');

test.each([undefined, null, 'serialized-token', true])('invalid live capture session is refused before staging: %p', async session => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-session-required-'));
  fs.chmodSync(root, 0o700);
  try {
    const paths = Object.fromEntries(['N', 'R', 'T', 'A'].map(key => [key, path.join(root, key)]));
    const repos = {
      binaryPath: path.join(root, 'unused-binary'), appRepoDir: path.join(root, 'app'),
      mediaRepoDir: path.join(root, 'media'), passwordFile: path.join(root, 'key'), scratchDir: path.join(root, 'scratch')
    };
    for (const directory of [...Object.values(paths), repos.appRepoDir, repos.mediaRepoDir, repos.scratchDir]) fs.mkdirSync(directory, { mode: 0o700 });
    const staging = jest.fn(() => { throw Object.assign(new Error('uncoordinated stage entered'), { code: 'UNCOORDINATED_STAGE_REACHED' }); });
    const repository = jest.fn(() => ({ initialize() {}, verify() {}, backup() {}, restore() {}, inspectSnapshot() {}, readAppManifest() {} }));
    const service = createBackupRecoveryService({ createResticRepository: repository, stageApplicationRecoveryDataset: staging });
    await expect(service.capture({ session, paths, repos })).rejects.toMatchObject({ code: 'CAPTURE_SESSION_REQUIRED' });
    expect(staging).not.toHaveBeenCalled();
    expect(repository).not.toHaveBeenCalled();
    expect(fs.readdirSync(repos.scratchDir)).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true }); }
});

test('cut callbacks cannot substitute other roots or an unverified cutoff', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-cut-binding-'));
  fs.chmodSync(root, 0o700);
  try {
    const paths = Object.fromEntries(['N', 'R', 'T', 'A'].map(key => [key, path.join(root, key)]));
    const other = path.join(root, 'other');
    const repos = {
      binaryPath: path.join(root, 'unused'), appRepoDir: path.join(root, 'app'), mediaRepoDir: path.join(root, 'media'),
      passwordFile: path.join(root, 'key'), scratchDir: path.join(root, 'scratch')
    };
    for (const directory of [...Object.values(paths), other, repos.appRepoDir, repos.mediaRepoDir, repos.scratchDir]) fs.mkdirSync(directory, { mode: 0o700 });
    const cases = [
      [{ cutoff: 1700000000000 }, 'CAPTURE_CUT_INVALID'],
      [{ sourcePaths: paths, cutoff: '2026-10-16T12:00:00.000Z' }, 'CAPTURE_CUT_INVALID'],
      [{ sourcePaths: paths, cutoff: -1 }, 'CAPTURE_CUT_INVALID'],
      ...['N', 'R', 'T', 'A'].map(key => [{ sourcePaths: { ...paths, [key]: other }, cutoff: 1700000000000 }, 'CAPTURE_SOURCE_ROOT_MISMATCH'])
    ];
    for (const [cut, code] of cases) {
      const staged = jest.fn();
      const service = createBackupRecoveryService({
        createResticRepository: () => ({ initialize() {}, verify() {}, backup() {}, restore() {}, inspectSnapshot() {}, readAppManifest() {} }),
        withCoherentSourceCut: (_options, callback) => callback(cut), stageApplicationRecoveryDataset: staged
      });
      await expect(service.capture({ session: { unitFake: true }, paths, repos })).rejects.toMatchObject({ code });
      expect(staged).not.toHaveBeenCalled();
      expect(fs.readdirSync(repos.scratchDir)).toEqual([]);
    }
  } finally { fs.rmSync(root, { recursive: true }); }
});
