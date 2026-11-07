'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  CONFIG_BYTES, IDS, createCaseRoot, prepareCaseRoot, openIntegrationFixture, cleanupCaseRoot,
  validatePrivateDirectory, validateNativeBinding, createTinyArchive, verifyTinyArchive
} = require('./helpers/backup-key-lifecycle-integration-fixtures');

function fixtureParent() {
  const configured = process.env.C07C_FIXTURE_ROOT;
  if (configured) return { root: validatePrivateDirectory(configured), owned: false };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c07c-integration-'));
  fs.chmodSync(root, 0o700);
  return { root: validatePrivateDirectory(root), owned: true };
}

async function execute(fixture, type, fields, opId) {
  const status = fixture.status();
  return fixture.coordinator.execute({ opId, expectedRevision: status.head.modelRevision, type, ...fields },
    fixture.localAUTH);
}

async function promote(fixture, number) {
  const keyId = number === 1 ? IDS.key1 : IDS.key2;
  const exportId = number === 1 ? IDS.export1 : IDS.export2;
  const created = await execute(fixture, 'CREATE_CANDIDATE', { keyId }, number === 1 ? IDS.create1 : IDS.create2);
  const exported = await execute(fixture, 'EXPORT_RECOVERY', { keyId, exportId },
    number === 1 ? IDS.exportOp1 : IDS.exportOp2);
  const acknowledged = await execute(fixture, 'ACK_EXPORT', { binding: exported.binding },
    number === 1 ? IDS.ack1 : IDS.ack2);
  const activated = await execute(fixture, 'ACTIVATE_CANDIDATE', { keyId },
    number === 1 ? IDS.activate1 : IDS.activate2);
  return { created, exported, acknowledged, activated };
}

describe('real SQLite, C07-a/C07-b and C06 archive integration', () => {
  let parent, caseRoot, nativeBinding, fixture, currentEntry, completedPhase = 0;
  const opened = [], shared = {};
  function openFixture() {
    fixture = openIntegrationFixture(caseRoot, { nativeBinding, allowDefaultBinding: nativeBinding === undefined });
    currentEntry = { fixture, closeAttempted: false, closeKnown: false }; opened.push(currentEntry);
  }
  function closeFixture(entry) {
    if (entry.closeAttempted) {
      if (!entry.closeKnown) throw new Error('C07C_FIXTURE_CLOSE_UNKNOWN');
      return;
    }
    entry.closeAttempted = true;
    try { entry.fixture.close(); } catch { entry.closeKnown = entry.fixture.closed === true; throw new Error('C07C_FIXTURE_CLOSE_UNKNOWN'); }
    entry.closeKnown = entry.fixture.closed === true;
    if (!entry.closeKnown) throw new Error('C07C_FIXTURE_CLOSE_UNKNOWN');
  }
  beforeAll(() => {
    parent = fixtureParent(); nativeBinding = validateNativeBinding(process.env.C07C_NATIVE_BINDING, { optional: true });
    caseRoot = createCaseRoot(parent.root, 'case-integration'); prepareCaseRoot(caseRoot); openFixture();
  });
  afterAll(() => {
    let closeComplete = true;
    for (const entry of opened) {
      if (!entry.closeAttempted) {
        entry.closeAttempted = true;
        try { entry.fixture.close(); } catch { /* retain the owned case on uncertain close */ }
        entry.closeKnown = entry.fixture.closed === true;
      }
      if (!entry.closeKnown) closeComplete = false;
    }
    if (!closeComplete) throw new Error('C07C_FIXTURE_CLOSE_UNKNOWN');
    if (completedPhase === 5) {
      try { cleanupCaseRoot(caseRoot, parent.root, true); if (parent.owned && fs.readdirSync(parent.root).length === 0) fs.rmdirSync(parent.root); }
      catch { throw new Error('C07C_FIXTURE_CLEANUP_FAILED'); }
    }
  });
  test('phase 1: initialize, prove inert runtime and refuse wrong authority', async () => {
    expect(completedPhase).toBe(0);
    const initialized = fixture.initialize();
    expect(initialized.head.modelRevision).toBe(0);
    expect(initialized.head.snapshot.runtimeEnabled).toBe(false);
    await expect(fixture.coordinator.execute({ opId: IDS.create1, expectedRevision: 0,
      type: 'CREATE_CANDIDATE', keyId: IDS.key1 }, Object.freeze({ fixtureAuthority: true })))
      .rejects.toMatchObject({ code: 'C07C_AUTHORITY_REQUIRED' });
    expect(fixture.providerCalls).toEqual({ create: 0, describe: 0, publish: 0, borrow: 0 });
    expect(fixture.status().head.modelRevision).toBe(0);
    completedPhase = 1;
  });
  test('phase 2: promote K1 and create the tiny C06 archive', async () => {
    expect(completedPhase).toBe(1);
    const key1 = await promote(fixture, 1);
    expect(key1.created.identity).toMatchObject({ keyId: IDS.key1, modelId: fixture.modelId });
    expect(Object.keys(key1.exported.binding)).toEqual([
      'modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration', 'exportId', 'exportGeneration',
      'descriptorVersion', 'descriptorSha256'
    ]);
    expect(key1.activated.modelRevision).toBe(5);
    const archive = await createTinyArchive(fixture, IDS.key1, IDS.archive);
    expect(archive.size).toBeGreaterThan(0);
    expect(archive.sha256).toMatch(/^[0-9a-f]{64}$/);
    shared.key1 = key1;
    shared.archive = archive;
    completedPhase = 2;
  });
  test('phase 3: rotate K2, reopen, and check replay, conflict, roles and provider counts', async () => {
    expect(completedPhase).toBe(2);
    const key2 = await promote(fixture, 2);
    expect(key2.activated.modelRevision).toBe(10);
    expect(fixture.status().head.snapshot.keys.map(key => key.role)).toEqual(['decrypt-only', 'active']);
    closeFixture(currentEntry);
    openFixture();
    const restarted = fixture.status();
    expect(restarted.head.snapshot.runtimeEnabled).toBe(false);
    expect(restarted.head.snapshot.keys.map(key => key.role)).toEqual(['decrypt-only', 'active']);
    const createReplay = await fixture.coordinator.execute({ opId: IDS.create1, expectedRevision: 0,
      type: 'CREATE_CANDIDATE', keyId: IDS.key1 }, fixture.localAUTH);
    expect(createReplay).toEqual(shared.key1.created);
    await expect(fixture.coordinator.execute({ opId: IDS.create1, expectedRevision: 0,
      type: 'CREATE_CANDIDATE', keyId: IDS.key2 }, fixture.localAUTH))
      .rejects.toMatchObject({ code: 'C07C_CONFLICT' });
    expect(fixture.providerCalls).toEqual({ create: 0, describe: 0, publish: 0, borrow: 0 });
    completedPhase = 3;
  });
  test('phase 4: verify K1 plaintext fidelity, inventory exclusions and consumer isolation', async () => {
    expect(completedPhase).toBe(3);
    const archiveCheck = await verifyTinyArchive(fixture, IDS.key1, IDS.decrypt);
    const expectedPayloadHash = crypto.createHash('sha256')
      .update(Buffer.from('{"temperature":23.5,"fixture":"blue-whale-c07c"}', 'utf8')).digest('hex');
    expect(archiveCheck).toMatchObject({ verified: true, actualKeyBytesAbsent: true,
      publicInventoryCanariesPresent: true, privateInventoryExcluded: true, lifecycleDatabasePresent: true,
      protectedKeyCount: 2, recoveryArtifactCount: 2, quarantineEmpty: true,
      plaintextSha256: expectedPayloadHash });
    const consumerResult = await fixture.coordinator.withMaterial({ opId: IDS.consumer,
      expectedRevision: fixture.status().head.modelRevision, keyId: IDS.key1, usage: 'decrypt' },
    fixture.localAUTH, () => 'consumer-private-value');
    expect(consumerResult).toBeUndefined();
    expect(JSON.stringify(fixture.status())).not.toContain('consumer-private-value');
    completedPhase = 4;
  });
  test('phase 5: lost active K2 has no fallback and both encryptions refuse without borrowing', async () => {
    expect(completedPhase).toBe(4);
    const lost = await execute(fixture, 'REPORT_LOST', { keyId: IDS.key2 }, IDS.lose2);
    const afterLoss = fixture.status();
    expect(lost.identity).toBeNull();
    expect(afterLoss.head.snapshot.runtimeEnabled).toBe(false);
    expect(afterLoss.head.snapshot.keys.map(key => key.role)).toEqual(['decrypt-only', 'retired']);
    const borrowsAfterLoss = fixture.providerCalls.borrow;
    await expect(fixture.coordinator.withMaterial({ opId: IDS.lostEncrypt1,
      expectedRevision: lost.modelRevision, keyId: IDS.key1, usage: 'encrypt' }, fixture.localAUTH, () => {}))
      .rejects.toMatchObject({ code: 'C07C_INVALID_TRANSITION' });
    await expect(fixture.coordinator.withMaterial({ opId: IDS.lostEncrypt2,
      expectedRevision: lost.modelRevision, keyId: IDS.key2, usage: 'encrypt' }, fixture.localAUTH, () => {}))
      .rejects.toMatchObject({ code: 'C07C_INVALID_TRANSITION' });
    expect(fixture.providerCalls.borrow).toBe(borrowsAfterLoss);
    completedPhase = 5;
  });
});
