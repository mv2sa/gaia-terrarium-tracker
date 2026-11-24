'use strict';

const fs = require('fs');
const path = require('path');
const { createSourceHistoryBundleStore } = require('../scripts/delivery/source-history-bundle');
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const { createSourceRetentionTestRepository } = require('./helpers/source-retention-test-repository');
const { initializeSourceHistoryControl, SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING } =
  require('../scripts/delivery/source-history-control');
const { recordedHistoryUnbound } = require('./helpers/source-history-native-fixture');

describe('source history bundle store', () => {
  let handle;
  beforeEach(() => { handle = createSourceRetentionTestRepository(); initializeSourceHistoryControl(handle, { retentionDays: 1 }); });
  afterEach(() => handle.cleanup());

  test('refuses raw pending digest authority for a recorded snapshot without moving members', async () => {
    const { requestId } = await recordedHistoryUnbound(handle);
    const store = createSourceHistoryBundleStore(handle);
    const snapshot = store.capture(requestId);
    expect(() => store.moveToArchive(snapshot, { intentDigest: 'a'.repeat(64), settledAtMs: null, adoptedAtMs: 1 })).toThrow();
    expect(fs.existsSync(path.join(handle.common, 'delivery-supervision-v1', requestId))).toBe(true);
  }, 25000);

  test('coordinator records the exact pending bytes and produces a cross-bound archive', async () => {
    const { requestId } = await recordedHistoryUnbound(handle);
    let now = 1000;
    const coordinator = createIsolatedSourceHistoryCoordinator(handle, { clock: () => now });
    expect(coordinator.apply(coordinator.planArchive({ requestId }))).toEqual({ state: 'archived' });
    const dir = path.join(handle.common, SOURCE_HISTORY_ROOT, 'records', requestId.slice(0, 2), requestId);
    expect(fs.readFileSync(path.join(dir, 'intent.json'), 'utf8')).toContain('"nativeProof"');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json')))).toMatchObject({ settledAtMs: null, adoptedAtMs: 1000 });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'completion.json')))).toMatchObject({ version: 2 });
    now += 86400000;
    expect(coordinator.apply(coordinator.planExpiry(requestId))).toEqual({ state: 'expired' });
    expect(coordinator.readArchive(requestId)).toBeNull();
  }, 25000);

  test('date-only manifest tampering makes an archive untrusted', async () => {
    const { requestId } = await recordedHistoryUnbound(handle);
    const coordinator = createIsolatedSourceHistoryCoordinator(handle, { clock: () => 1000 });
    coordinator.apply(coordinator.planArchive({ requestId }));
    const manifest = path.join(handle.common, SOURCE_HISTORY_ROOT, 'records', requestId.slice(0, 2), requestId, 'manifest.json');
    const value = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    value.adoptedAtMs++;
    fs.writeFileSync(manifest, JSON.stringify(value), { mode: 0o600 });
    expect(() => coordinator.planExpiry(requestId)).toThrow();
  }, 25000);
});
