'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { createSourceRetentionTestRepository } = require('./helpers/source-retention-test-repository');
const { initializeSourceHistoryControl, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING } =
  require('../scripts/delivery/source-history-control');
const { writeExclusivePrivateFile } = require('../scripts/delivery/admin-store-private');
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { recordedHistoryOperation, recordedHistoryUnbound } = require('./helpers/source-history-native-fixture');

describe('isolated source history coordinator', () => {
  let handle;
  beforeEach(() => {
    handle = createSourceRetentionTestRepository();
    initializeSourceHistoryControl(handle, { retentionDays: 1 });
  });
  afterEach(() => handle.cleanup());

  test('exposes only scoped history methods and refuses forged tokens without writing intent', () => {
    const coordinator = createIsolatedSourceHistoryCoordinator(handle);
    expect(coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expect(coordinator.readArchive('a'.repeat(32))).toBeNull();
    expect(Object.keys(coordinator).sort()).toEqual([
      'apply', 'inspectLegacyExpiry', 'inspectPending', 'planArchive', 'planExpiry', 'planLegacyArchiveBatch',
      'planLegacyExpiry', 'planLegacyRestoreBatch', 'readArchive'
    ]);
    expect(() => coordinator.planArchive({ requestId: 'bad' })).toThrow();
    const forged = Object.freeze({});
    expect(() => coordinator.planLegacyArchiveBatch({ cohort: forged })).toThrow();
    expect(() => coordinator.planLegacyRestoreBatch({ receipt: forged })).toThrow();
    expect(() => coordinator.apply(forged)).toThrow();
    expect(fs.existsSync(path.join(handle.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING))).toBe(false);
  });

  test('rejects unowned fixture handles without mutation', () => {
    expect(() => createIsolatedSourceHistoryCoordinator({ ...handle })).toThrow();
    expect(fs.existsSync(path.join(handle.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING))).toBe(false);
  });

  test('plans and applies an archive in its branded common despite inherited Git overrides', () => {
    // The probe runs outside Jest's virtual process.env and proves the override before using the coordinator.
    const report = execFileSync(process.execPath, [require.resolve('./helpers/source-history-git-override-probe')], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: os.tmpdir() },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 35000
    });
    expect(JSON.parse(report)).toEqual({ inheritedScopeRedirected: true, archivedInBrandedScope: true, otherScopeUnchanged: true });
  }, 45000);

  test('reports a pending transaction as blocked and refuses new plans', () => {
    const coordinator = createIsolatedSourceHistoryCoordinator(handle);
    writeExclusivePrivateFile(path.join(handle.common, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING),
      JSON.stringify({ version: 2, action: 'archive', requestId: 'a'.repeat(32), scopeId: 'b'.repeat(64) }));
    expect(coordinator.inspectPending()).toEqual({ state: 'blocked', count: 1, action: 'archive' });
    expect(() => coordinator.planArchive({ requestId: 'a'.repeat(32) })).toThrow();
  });

  test('real unbound archive and exact configured expiry preserve an unrelated verified merge', async () => {
    const merge = await recordedHistoryOperation(handle, 'merge');
    const { requestId } = await recordedHistoryUnbound(handle);
    const journal = createSourceJournal({ cwd: handle.cwd });
    const original = journal.read(merge.operationId);
    let now = 1000;
    const coordinator = createIsolatedSourceHistoryCoordinator(handle, { clock: () => now });
    const archivePlan = coordinator.planArchive({ requestId });
    expect(coordinator.apply(archivePlan)).toEqual({ state: 'archived' });
    expect(coordinator.readArchive(requestId)).toMatchObject({ readOnly: true, authority: false });
    now += 86400000 - 1;
    expect(() => coordinator.planExpiry(requestId)).toThrow();
    now++;
    const writes = jest.spyOn(fs, 'mkdirSync');
    let expiry;
    try { expiry = coordinator.planExpiry(requestId); expect(writes).not.toHaveBeenCalled(); }
    finally { writes.mockRestore(); }
    expect(coordinator.apply(expiry)).toEqual({ state: 'expired' });
    expect(coordinator.readArchive(requestId)).toBeNull();
    expect(journal.read(merge.operationId)).toEqual(original);
    expect(() => coordinator.apply(expiry)).toThrow();
  }, 25000);

  test('archives and expires a recorded ordinary PR with its exact generation scope', async () => {
    const operation = await recordedHistoryOperation(handle, 'pr');
    const requestId = operation.requestId;
    let now = 2000;
    const coordinator = createIsolatedSourceHistoryCoordinator(handle, { clock: () => now });
    expect(coordinator.apply(coordinator.planArchive({ requestId, operationId: operation.operationId })))
      .toEqual({ state: 'archived' });
    now += 86400000;
    expect(coordinator.apply(coordinator.planExpiry(requestId))).toEqual({ state: 'expired' });
  }, 25000);

});
