'use strict';

// BW-C20:F INDEPENDENT auth-outbox ADMISSION canaries (TEST-ONLY).
//
// These are independent refusal canaries for the boundary between the public generic v5
// reserved-continuity recovery / ordinary cold bootstrap and the signed v6 private auth
// source. Each canary asserts the CORRECT security behavior and fails on any implementation
// that leaves that admission boundary open; the canaries were authored while the
// review-rejected auth implementation was current and remain valid against a corrected one.
// No production, witness, fence, authority-JSON or schema code is modified. No fabricated
// owners/witnesses/fences/native ACKs and no raw keys or portable secret canaries.
//
// Priorities covered:
//   5  the private auth-recovery authorization registry must not expose a public mint, and
//      a publicly-minted token must never admit a signed v6 auth reservation through the
//      public generic reserved-continuity recovery
//   2  a genuine authority/cohort/context must refuse a forged/foreign enrollment cap
//   3  a byte-identical new-inode auth source clone must be refused by ordinary cold
//      bootstrap before any native authority admission
//   4  a replaced private-auth directory must be refused by the ordinary opener and by
//      ordinary cold bootstrap (directory identity binding)
//   5  a forged foreign native outbox entry must be refused by auth readiness before the
//      default native LocalAuth discards it or writes the source
//   6  an unqualified pending source-continuity reservation must be refused by ordinary
//      cold bootstrap (baseline positive guard control)
//
// The semantic residue is read-only: source bytes/inode, continuity events, publication
// log + tip checkpoint, private protected-authority meta allowlist, signed component head
// and the retained allocation inventory + hashes.

const fs = require('fs');
const os = require('os');
const path = require('path');

const authorityMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { bootstrapContinuityComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const { createPilotAuthService } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-factory');
const { loadState } = require('../lib/local-auth-store');
const {
  CRASH_OPERATION_ID,
  CRASH_TARGET_ID,
  diffResidue,
  isSpecificAuthRefusal,
  spawnP2Crash
} = require('./helpers/bw-auth-outbox-invariants-fixture');
const {
  appendForgedOutboxEvent,
  authFilePath,
  authSourceIdentity,
  cloneAuthSourceByteIdentical,
  readAuthFence,
  readAuthTopologyMeta,
  replaceAuthDirectory,
  residueOf,
  settleP1
} = require('./helpers/bw-auth-outbox-admission-fixture');

const TID = 'forest-1';
const FORGED_EVENT_ID = '00000000-0000-4000-8000-0000000000f0';

describe('BW-C20:F independent auth-outbox admission canaries', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-auth-admission-'));
    fs.chmodSync(root, 0o700);
  });

  afterEach(() => {
    if (root && fs.existsSync(root)) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    }
  });

  test('1 refusal: the public auth-recovery authorization registry exposes no mint, and a public token cannot admit a v6 reservation', async () => {
    const { config, crashConfig } = settleP1(root);
    const rawAuthz = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-recovery-authorization');

    const crash = spawnP2Crash(root, crashConfig, 'after_continuity_reservation');
    const problems = [];
    if (crash.status !== 42) problems.push(`child did not crash at after_continuity_reservation: exit ${crash.status}`);

    const before = residueOf(config);
    let handle = null;
    let refusal = null;
    let published = false;
    try {
      const authz = typeof rawAuthz.mint === 'function' ? rawAuthz.mint() : null;
      handle = authorityMod.openReservedContinuityRecovery({
        authorityRoot: config.authorityRoot,
        trustedPin: crashConfig.trustedPin,
        expectedTerrariumId: TID,
        transactionId: `tx-auth-${CRASH_OPERATION_ID}`,
        expectedHeadSha256: crashConfig.c1HeadSha256,
        authz
      });
      const result = await handle.resume({ apply: true });
      if (result && result.status === 'RESERVED' && result.ticket) {
        published = true;
        await handle.publish({ ticket: result.ticket, apply: true });
      }
    } catch (error) {
      refusal = error;
    } finally {
      try { handle?.close(); } catch (_) { /* best effort */ }
    }

    const effects = diffResidue(before, residueOf(config));
    if (typeof rawAuthz.mint === 'function') problems.push('public auth-recovery-authorization module exposes a callable mint');
    if (published) problems.push('a publicly-minted token admitted and published a signed v6 auth reservation');
    if (Object.keys(effects).length) problems.push(`public mint advanced semantic residue: ${JSON.stringify(effects)}`);
    if (refusal && !isSpecificAuthRefusal(refusal)) problems.push(`refusal was not a specific auth refusal: ${refusal.code || refusal.message}`);
    if (!refusal && !published) problems.push('recovery neither refused nor published');

    const state = loadState(authFilePath(config));
    const target = state.users.find(user => user.id === CRASH_TARGET_ID);
    if (!target || target.role !== 'owner') problems.push(`native target role changed: ${target && target.role}`);

    expect(problems).toEqual([]);
  }, 300000);

  test('2 refusal: a forged/foreign enrollment capability cannot bind a genuine authority/cohort', async () => {
    const { config, crashConfig } = settleP1(root);
    const bootstrap = await bootstrapContinuityComponent({
      authorityRoot: config.authorityRoot, trustedPin: crashConfig.trustedPin, expectedTerrariumId: TID
    });
    const fenceBefore = readAuthFence(config.authorityRoot);
    let service = null;
    let refusal = null;
    try {
      service = createPilotAuthService({
        authDir: config.authDir,
        authority: bootstrap.authority,
        cohort: bootstrap.source.fileCohort,
        enrollment: {},
        fileContext: bootstrap.fileContext,
        installationContext: bootstrap.installationContext,
        scratchRoot: path.resolve(config.filesRoot)
      });
    } catch (error) { refusal = error; }
    const fenceAfterOpen = readAuthFence(config.authorityRoot);
    if (service) { try { await service.close(); } catch (_) { /* not ready */ } }
    try { bootstrap.close(); } catch (_) { /* best effort */ }

    const problems = [];
    if (service) problems.push('a forged/foreign enrollment capability was accepted by the public auth factory');
    if (!refusal) problems.push('auth factory did not refuse the foreign enrollment capability');
    else if (!isSpecificAuthRefusal(refusal)) problems.push(`refusal was not a specific auth/context binding refusal: ${refusal.code || refusal.message}`);
    if (!fenceBefore && fenceAfterOpen) problems.push('auth factory wrote the ownership fence before refusing the foreign enrollment');
    expect(problems).toEqual([]);
  }, 300000);

  test('3 refusal: a byte-identical new-inode auth clone is refused by ordinary cold bootstrap', async () => {
    const { config, crashConfig } = settleP1(root);
    const clone = cloneAuthSourceByteIdentical(config);
    const metaBefore = readAuthTopologyMeta(config.authorityRoot);
    const before = residueOf(config);

    let bootstrap = null;
    let refusal = null;
    try {
      bootstrap = await bootstrapContinuityComponent({
        authorityRoot: config.authorityRoot, trustedPin: crashConfig.trustedPin, expectedTerrariumId: TID
      });
    } catch (error) { refusal = error; }
    const effects = diffResidue(before, residueOf(config));
    const metaAfter = readAuthTopologyMeta(config.authorityRoot);
    if (bootstrap) { try { bootstrap.close(); } catch (_) { /* best effort */ } }

    const problems = [];
    if (clone.inoAfter === clone.inoBefore) problems.push('clone did not change the auth source inode (fixture)');
    if (!clone.byteIdentical) problems.push('clone bytes differ from the source (fixture)');
    if (bootstrap) problems.push('ordinary cold bootstrap admitted a byte-identical new-inode auth clone');
    if (!refusal) problems.push('cold bootstrap did not refuse the cloned auth source');
    else if (!isSpecificAuthRefusal(refusal)) problems.push(`refusal was not an auth source/allocation integrity refusal: ${refusal.code || refusal.message}`);
    if (effects.authSource) problems.push(`cold bootstrap mutated the cloned auth source: ${JSON.stringify(effects.authSource)}`);
    if (effects.head) problems.push(`cold bootstrap advanced the signed head: ${JSON.stringify(effects.head)}`);
    if (JSON.stringify(metaBefore) !== JSON.stringify(metaAfter)) problems.push('cold bootstrap changed protected auth custody meta');
    expect(problems).toEqual([]);
  }, 300000);

  test('4 refusal: a replaced private-auth directory is refused by the ordinary opener and by cold bootstrap', async () => {
    const { config, crashConfig } = settleP1(root);
    // The opener's signed source-binding check requires genuine C1 capabilities, so the first
    // bootstrap runs on the intact directory; the replacement then targets both admission paths.
    const intact = await bootstrapContinuityComponent({
      authorityRoot: config.authorityRoot, trustedPin: crashConfig.trustedPin, expectedTerrariumId: TID
    });
    replaceAuthDirectory(config);
    const before = residueOf(config);

    // Control: the ordinary auth opener must refuse the replaced directory identity before any
    // ownership-fence write.
    const fenceBefore = readAuthFence(config.authorityRoot);
    let service = null;
    let openerRefusal = null;
    try {
      service = createPilotAuthService({
        authDir: config.authDir,
        authority: intact.authority,
        cohort: intact.source.fileCohort,
        enrollment: intact.enrollment,
        fileContext: intact.fileContext,
        installationContext: intact.installationContext,
        scratchRoot: path.resolve(config.filesRoot)
      });
    } catch (error) { openerRefusal = error; }
    const fenceAfterOpen = readAuthFence(config.authorityRoot);
    if (service) { try { await service.close(); } catch (_) { /* not ready */ } }
    try { intact.close(); } catch (_) { /* best effort */ }

    // Required: the ordinary cold bootstrap must also refuse the replaced directory.
    let bootstrap = null;
    let bootstrapRefusal = null;
    try {
      bootstrap = await bootstrapContinuityComponent({
        authorityRoot: config.authorityRoot, trustedPin: crashConfig.trustedPin, expectedTerrariumId: TID
      });
    } catch (error) { bootstrapRefusal = error; }
    if (bootstrap) { try { bootstrap.close(); } catch (_) { /* best effort */ } }

    const effects = diffResidue(before, residueOf(config));

    const problems = [];
    if (!openerRefusal) problems.push('ordinary auth opener did not refuse the replaced private-auth directory');
    else if (!/AUTH_SOURCE|SOURCE_ALLOCATION|REFUSED_AUTH/.test(String(openerRefusal.code || ''))) {
      problems.push(`ordinary auth opener refused with unexpected code: ${openerRefusal.code || openerRefusal.message}`);
    }
    if (!fenceBefore && fenceAfterOpen) problems.push('ordinary auth opener wrote the ownership fence before refusing');
    if (bootstrap) problems.push('ordinary cold bootstrap admitted a replaced private-auth directory');
    if (!bootstrap && !bootstrapRefusal) problems.push('cold bootstrap neither refused nor returned');
    if (effects.authSource) problems.push(`replaced auth source mutated: ${JSON.stringify(effects.authSource)}`);
    if (effects.head) problems.push(`signed head advanced on a replaced source: ${JSON.stringify(effects.head)}`);
    expect(problems).toEqual([]);
  }, 300000);

  test('5 refusal: a forged foreign native outbox entry is refused by auth readiness before any source write', async () => {
    const { config, crashConfig } = settleP1(root);
    const bootstrap = await bootstrapContinuityComponent({
      authorityRoot: config.authorityRoot, trustedPin: crashConfig.trustedPin, expectedTerrariumId: TID
    });

    const event = {
      version: 1,
      event_id: FORGED_EVENT_ID,
      timestamp: '2026-10-09T12:00:00.000Z',
      transition: 'owner_demoted',
      actor_label: 'forged-actor',
      subject_label: 'forged-subject'
    };
    const forged = appendForgedOutboxEvent(config, event);
    const before = authSourceIdentity(config);

    let service = null;
    let refusal = null;
    let readyResult = null;
    try {
      service = createPilotAuthService({
        authDir: config.authDir,
        authority: bootstrap.authority,
        cohort: bootstrap.source.fileCohort,
        enrollment: bootstrap.enrollment,
        fileContext: bootstrap.fileContext,
        installationContext: bootstrap.installationContext,
        scratchRoot: path.resolve(config.filesRoot)
      });
      readyResult = await service.ready();
    } catch (error) { refusal = error; }
    const after = authSourceIdentity(config);
    if (service) { try { await service.close(); } catch (_) { /* best effort */ } }
    try { bootstrap.close(); } catch (_) { /* best effort */ }

    const problems = [];
    if (forged.inoAfter !== forged.inoBefore) problems.push('forged outbox append changed the auth source inode (fixture)');
    if (!refusal) problems.push('auth ready() accepted a forged foreign native outbox entry');
    else if (!/SOURCE|ALLOCATION|AUTH_SOURCE/i.test(String(refusal.code || ''))) {
      problems.push(`ready() did not refuse with an auth-source integrity code: ${refusal.code || refusal.message}`);
    }
    if (readyResult !== null) problems.push('ready() resolved instead of refusing the forged native outbox');
    if (!before || !after || after.sha256 !== before.sha256 || after.size !== before.size || after.ino !== before.ino) {
      problems.push('ready() rewrote the native auth source while handling the forged outbox');
    }
    expect(problems).toEqual([]);
  }, 300000);

  test('6 control: an unqualified pending source-continuity reservation is refused by ordinary cold bootstrap', async () => {
    const { config, crashConfig } = settleP1(root);
    const crash = spawnP2Crash(root, crashConfig, 'after_continuity_reservation');
    expect(crash.status).toBe(42);

    const before = residueOf(config);
    let bootstrap = null;
    let refusal = null;
    try {
      bootstrap = await bootstrapContinuityComponent({
        authorityRoot: config.authorityRoot, trustedPin: crashConfig.trustedPin, expectedTerrariumId: TID
      });
    } catch (error) { refusal = error; }
    const effects = diffResidue(before, residueOf(config));
    if (bootstrap) { try { bootstrap.close(); } catch (_) { /* best effort */ } }

    const problems = [];
    if (bootstrap) problems.push('ordinary cold bootstrap admitted a source with a pending reservation');
    if (!refusal) problems.push('cold bootstrap did not refuse the pending reservation');
    if (Object.keys(effects).length) problems.push(`cold bootstrap mutated residue: ${JSON.stringify(effects)}`);
    // Deliberately NOT asserting an auth-specific code: the baseline guard refuses on the
    // file-level protected reservation pending, which is the correct fail-closed behavior.
    expect(problems).toEqual([]);
  }, 300000);
});
