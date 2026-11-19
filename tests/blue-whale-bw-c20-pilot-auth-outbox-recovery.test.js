'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  ACTOR_ID,
  ACTOR_PASSWORD,
  CRASH_OPERATION_ID,
  CRASH_TARGET_ID,
  TARGET_ID,
  fileIdentity,
  parseLastJson,
  readAuthorityMeta,
  readSignedEnrollmentPayload,
  runWorkerPhase,
  spawnP2Crash
} = require('./helpers/bw-auth-live-fixture');
const { scanCanariesInPayloads } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-custody');
const { openAuthOutboxRecovery } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-recovery');
const { loadState } = require('../lib/local-auth-store');
const { runWithRetainedSourceView } = require('./helpers/blue-whale-c20-retained-source-view');
const { EXPERIMENTAL_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-experimental-source-descendant');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

const HISTORICAL_V6_AUTH_DIGEST = EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections.v6.authContractDigest;

function withSignedChildSource(config, callback) {
  if (!retainedFixtureMode(config)) return callback();
  const enrollment = readSignedEnrollmentPayload(config.authorityRoot, config.terrariumId);
  if (enrollment?.authContractDigest !== HISTORICAL_V6_AUTH_DIGEST) return callback();

  const currentDigest = computeSourceContractBindings({
    continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true
  }).authContractDigest;
  const historicalDigest = runWithRetainedSourceView(() => computeSourceContractBindings({
    continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true
  }).authContractDigest);
  if (historicalDigest !== HISTORICAL_V6_AUTH_DIGEST) {
    throw new Error('Retained auth source does not match the signed historical child tuple');
  }
  return currentDigest === HISTORICAL_V6_AUTH_DIGEST ? callback() : runWithRetainedSourceView(callback);
}

function previewSignedChildRecovery(recovery, config) {
  const enrollment = readSignedEnrollmentPayload(config.authorityRoot, config.terrariumId);
  const currentDigest = computeSourceContractBindings({
    continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true
  }).authContractDigest;
  if (enrollment?.authContractDigest === HISTORICAL_V6_AUTH_DIGEST &&
      currentDigest !== HISTORICAL_V6_AUTH_DIGEST) {
    expect(() => recovery.preview()).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
  }
  return withSignedChildSource(config, () => recovery.preview());
}

function retainedFixtureMode(config, env = process.env) {
  return config.simulated === true && config.toolsDir === undefined &&
    env.BW_C20_TEST_ENGINE_DIR === undefined && env.BW_V11_EVIDENCE_REQUIRED !== '1';
}

function expectChildAuthView(config, retained) {
  const expectedDigest = retained ? runWithRetainedSourceView(() => computeSourceContractBindings({
    continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true
  }).authContractDigest) : computeSourceContractBindings({
    continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true
  }).authContractDigest;
  expect(readSignedEnrollmentPayload(config.authorityRoot, config.terrariumId).authContractDigest).toBe(expectedDigest);
  if (retained) expect(expectedDigest).toBe(HISTORICAL_V6_AUTH_DIGEST);
}

function makeRoot(prefix) {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? path.resolve(process.env.TMPDIR) : os.tmpdir();
  const root = fs.mkdtempSync(path.join(base, prefix));
  fs.chmodSync(root, 0o700);
  return root;
}

describe('BW-C20:F v6 native auth outbox crash recovery', () => {
  jest.setTimeout(300000);
  let root;

  beforeEach(() => { root = makeRoot('bw-auth-rec-'); });
  afterEach(() => { if (root && fs.existsSync(root)) { try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) {} } });

  function baseConfig() {
    return {
      authOutbox: true,
      authorityRoot: path.join(root, 'authority'),
      comparisonRoot: path.join(root, 'comparison'),
      continuity: true,
      controlRoot: path.join(root, 'control'),
      dbDir: path.join(root, 'db'),
      filesRoot: path.join(root, 'files'),
      authDir: path.join(root, 'private-auth'),
      reservedPublication: true,
      simulated: true,
      stagingRoot: path.join(root, 'staging'),
      terrariumId: 'forest-1',
      toolsDir: process.env.BW_C20_TEST_ENGINE_DIR || undefined
    };
  }

  function openRecovery(config) {
    return openAuthOutboxRecovery({
      authDir: config.authDir,
      authorityRoot: config.authorityRoot,
      expectedHeadSha256: config.c1HeadSha256,
      expectedTerrariumId: 'forest-1',
      operationId: CRASH_OPERATION_ID,
      trustedPin: config.trustedPin
    });
  }

  test.each([
    [{ simulated: true }, {}, true],
    [{ simulated: true }, { BW_C20_TEST_ENGINE_DIR: '' }, false],
    [{ simulated: true }, { BW_C20_TEST_ENGINE_DIR: '/fixture/engines' }, false],
    [{ simulated: true }, { BW_V11_EVIDENCE_REQUIRED: '1' }, false],
    [{ simulated: true, toolsDir: '/fixture/engines' }, {}, false],
    [{ simulated: false }, {}, false]
  ])('retained auth view requires simulated mode (%j) and undeclared engines (%j)', (config, env, expected) => {
    expect(retainedFixtureMode(config, env)).toBe(expected);
  });

  test('P1 settles C1 with genuine native auth demotion; P2 crashes at the native checkpoint, a fresh restricted recoverer publishes exactly its event, acknowledges the outbox, seals C2 and returns to ordinary cold idle', () => {
    const config = baseConfig();
    const first = runWorkerPhase(root, 'p1', config);
    expect(first.c1HeadSha256).toBeDefined();
    expect(first.authDir).toBeDefined();

    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.c1HeadSha256 = first.c1HeadSha256;
    config.expectedHeadSha256 = first.c1HeadSha256;
    config.authDir = first.authDir;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'),
      path.join(config.filesRoot, 'N'), path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'),
      path.join(config.filesRoot, 'pilot-journal'), config.authorityRoot, config.stagingRoot];

    // P2 spawns the genuine crash child (exit 42 at the native checkpoint), recovers that exact
    // operation through the shared reserved executor, acknowledges the native outbox, seals C2
    // and completes the integrated engine comparison.
    const second = runWorkerPhase(root, 'p2', config);
    expect(second.comparisonResult.tablesChecked41).toBe(41);
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.legacyClassARootsMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);

    // Native source poststate: exact owned event published, outbox drained, operation complete
    // with its native audit acknowledged.
    const nativeState = loadState(path.join(config.authDir, 'local-auth.json'));
    expect(nativeState.continuityOutbox).toHaveLength(0);
    const operation = nativeState.operations.find(op => op.operation_id === CRASH_OPERATION_ID);
    expect(operation.phase).toBe('complete');
    expect(operation.audit_published_event_ids.slice().sort())
      .toEqual(operation.audit_events.map(event => event.eventId).sort());
    expect(nativeState.users.find(u => u.id === TARGET_ID).role).toBe('keeper');
    expect(nativeState.users.find(u => u.id === CRASH_TARGET_ID).role).toBe('keeper');

    // Reservation sidecar drained.
    const sidecar = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'reservations.json'), 'utf8'));
    expect(sidecar.reservations).toEqual([]);

    // Continuity events contain the genuine demotion event.
    const events = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).events;
    expect(events.some(e => e.transition === 'owner_demoted')).toBe(true);

    // No private auth canary is present in the portable comparison output (decoded payload bytes,
    // not filename-only): scan the raw buffer AND the parsed JSON for every artifact.
    const canaries = [ACTOR_PASSWORD, 'native-owner-target-pass-1', 'native-owner-actor-session', ACTOR_ID];
    const comparisonDir = path.join(config.comparisonRoot);
    if (fs.existsSync(comparisonDir)) {
      for (const entry of fs.readdirSync(comparisonDir, { recursive: true })) {
        const file = path.join(comparisonDir, entry);
        if (fs.statSync(file).isFile() && fs.statSync(file).size < 5 * 1024 * 1024) {
          const bytes = fs.readFileSync(file);
          expect(() => scanCanariesInPayloads(bytes, canaries)).not.toThrow();
          try {
            const parsed = JSON.parse(bytes.toString('utf8'));
            if (parsed && typeof parsed === 'object') {
              expect(() => scanCanariesInPayloads(parsed, canaries)).not.toThrow();
            }
          } catch (_) { /* non-JSON artifact is already covered by the buffer scan */ }
        }
      }
    }

    // Ordinary cold bootstrap into idle C3.
    config.expectedBaseSha256 = second.c2CutSha256;
    const third = runWorkerPhase(root, 'p3', config);
    expect(third.isIdle).toBe(true);
  }, 300000);

  test('crash child exits 42 at the native checkpoint and a fresh restricted recoverer previews the exact owned operation without mutation', async () => {
    const config = baseConfig();
    const retained = retainedFixtureMode(config);
    const first = runWorkerPhase(root, 'p1', config, 0, { retainedSourceView: retained });
    expectChildAuthView(config, retained);
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.c1HeadSha256 = first.c1HeadSha256;
    config.expectedHeadSha256 = first.c1HeadSha256;
    config.authDir = first.authDir;

    const crash = spawnP2Crash(root, config, 'after_authority_save', { retainedSourceView: retained });
    expect(crash.status).toBe(42);
    expect(parseLastJson(crash.stdout)?.point).toBe('after_authority_save');

    // Inspect actual protected custody recorded by production code (read-only).
    const pending = JSON.parse(readAuthorityMeta(config.authorityRoot, ['auth-outbox-pending-v1'])['auth-outbox-pending-v1']);
    expect(pending).toBeTruthy();
    expect(pending.phase).toBe('AUTHORITY_FINALIZED');
    expect(pending.operationId).toBe(CRASH_OPERATION_ID);
    expect(pending.witness).toBeTruthy();
    expect(pending.witness.targetPath).toBe(path.join(config.authDir, 'local-auth.json'));
    expect(pending.continuityEvent.event_id).toBeTruthy();
    expect(pending.continuityEvent.version).toBe(1);

    const recovery = openRecovery(config);
    try {
      const preview = previewSignedChildRecovery(recovery, config);
      expect(preview.phase).toBe('AUTHORITY_FINALIZED');
      expect(preview.status).toBe('RECOVERABLE');
      expect(preview.actionable).toBe(true);
      expect(preview.deadOwner).toBe(true);
      await expect(withSignedChildSource(config, () => recovery.resume({ apply: false })))
        .resolves.toMatchObject({ phase: 'AUTHORITY_FINALIZED' });
    } finally {
      recovery.close();
    }
  }, 300000);

  test('negative: unwitnessed native save window refuses adoption instead of matching-byte recovery', async () => {
    const config = baseConfig();
    const retained = retainedFixtureMode(config);
    const first = runWorkerPhase(root, 'p1', config, 0, { retainedSourceView: retained });
    expectChildAuthView(config, retained);
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.c1HeadSha256 = first.c1HeadSha256;
    config.expectedHeadSha256 = first.c1HeadSha256;
    config.authDir = first.authDir;

    // Genuine child crashes at the repository's native-write-before-witness hook: the native save
    // started but the post-allocation witness was never retained. Matching bytes after restart
    // must NOT be adopted.
    const crash = spawnP2Crash(root, config, 'auth-native-save-before-witness', { retainedSourceView: retained });
    expect(crash.status).toBe(42);
    const reported = parseLastJson(crash.stdout);
    expect(reported).toBeTruthy();
    expect(reported.point).toBe('auth-native-save-before-witness');

    // The interrupted native save is recorded as an un-witnessed prepared write (read-only).
    const pending = JSON.parse(readAuthorityMeta(config.authorityRoot, ['auth-outbox-pending-v1'])['auth-outbox-pending-v1']);
    expect(pending).toBeTruthy();
    expect(pending.phase).toBe('AUTH_SAVE_PREPARED');
    expect(pending.witness).toBeFalsy();
    expect(pending.writePrepared).toBeTruthy();

    const authFilePath = path.join(config.authDir, 'local-auth.json');
    const before = fileIdentity(authFilePath);

    const recovery = openRecovery(config);
    try {
      const preview = previewSignedChildRecovery(recovery, config);
      expect(preview.status).toBe('REFUSED_UNWITNESSED_SAVE');
      expect(preview.actionable).toBe(false);
      await expect(withSignedChildSource(config, () => recovery.resume({ apply: true })))
        .rejects.toMatchObject({ code: 'REFUSED_UNWITNESSED_SAVE' });
    } finally {
      recovery.close();
    }

    // The refused resume left the source byte-for-byte unchanged.
    expect(fileIdentity(authFilePath)).toEqual(before);
  }, 300000);
});
