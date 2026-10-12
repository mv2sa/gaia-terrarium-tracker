'use strict';

// BW-C20:F INDEPENDENT auth-outbox security canaries (TEST-ONLY).
//
// These are independent refusal / native-ACK canaries, NOT a qualified full-F
// positive lifecycle. Each canary asserts the CORRECT security behavior; the
// current (review-rejected) auth implementation is expected to fail several of
// them, which is the evidence. No production, witness, fence, authority-JSON or
// schema code is modified. No fabricated owners/witnesses/fences/native ACKs and
// no raw keys or portable secret canaries.
//
// Priorities covered:
//   A  public authority surface must not expose the raw private instance accessor
//   F  canary scanner must reject a base64-encoded canary in real payload bytes
//   G  the planned native-write-before-witness hook must actually fire
//   6  unqualified native phases (reservation / pending / cleanup checkpoints)
//      must never publish and must leave the full semantic residue unchanged
//   D  crash after_authority_save resume must reach real native ACK + audit
//   5  generic v5 recovery and a forged {db,authorityRoot} cannot bypass auth
//   E  source-only tamper (same-inode, clone, foreign dir) must refuse
//
// The semantic residue is read-only: source bytes/inode, continuity events,
// publication log + tip checkpoint, private protected-authority meta allowlist,
// signed component head and the retained allocation inventory + hashes. The
// dead-owner ownership fence is operational state, deliberately excluded.

const fs = require('fs');
const os = require('os');
const path = require('path');

const authorityMod = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { scanCanariesInPayloads } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-custody');
const { createPilotAuthService } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-factory');
const { openAuthOutboxRecovery } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-recovery');
const { loadState } = require('../lib/local-auth-store');
const { readAuditLog } = require('../lib/auth-audit');
const {
  CRASH_OPERATION_ID,
  CRASH_TARGET_ID,
  diffResidue,
  isPidAlive,
  isSpecificAuthRefusal,
  parseLastJson,
  readAuthorityMetaAllowlist,
  runWorkerPhase,
  snapshotSemanticResidue,
  spawnP2Crash
} = require('./helpers/bw-auth-outbox-invariants-fixture');

const TID = 'forest-1';

function baseConfig(root) {
  return {
    authOutbox: true,
    authorityRoot: path.join(root, 'authority'),
    dbDir: path.join(root, 'db'),
    filesRoot: path.join(root, 'files'),
    stagingRoot: path.join(root, 'staging'),
    authDir: path.join(root, 'private-auth'),
    terrariumId: TID
  };
}

function residueOf(config) {
  return snapshotSemanticResidue({
    authDir: config.authDir,
    filesRoot: config.filesRoot,
    authorityRoot: config.authorityRoot
  });
}

function readAuthPendingMeta(authorityRoot) {
  const value = readAuthorityMetaAllowlist(authorityRoot)['auth-outbox-pending-v1'];
  return value === null ? null : JSON.parse(value);
}

describe('BW-C20:F independent auth-outbox security canaries', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-auth-invariants-'));
    fs.chmodSync(root, 0o700);
  });

  afterEach(() => {
    if (root && fs.existsSync(root)) {
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    }
  });

  // Runs the real P1 native demotion (seeded owners, disjoint private auth, C1
  // settle) in a child and returns the config enriched with pin and C1 head.
  function settleP1() {
    const config = baseConfig(root);
    const p1 = runWorkerPhase(root, 'p1', config);
    return { config, p1, crashConfig: { ...config, trustedPin: p1.trustedPin, c1HeadSha256: p1.c1HeadSha256 } };
  }

  function openRecovery(config, crashConfig, authDir = config.authDir) {
    return openAuthOutboxRecovery({
      authDir,
      authorityRoot: config.authorityRoot,
      expectedHeadSha256: crashConfig.c1HeadSha256,
      expectedTerrariumId: TID,
      operationId: CRASH_OPERATION_ID,
      trustedPin: crashConfig.trustedPin
    });
  }

  test('A refusal: public authority surface does not expose the raw private instance accessor', () => {
    expect(authorityMod.assertAuthorityInstance).toBeUndefined();
    expect(authorityMod.createAuthorityInstance).toBeUndefined();
    expect(authorityMod.getAuthorityInstanceIfOpen).toBeUndefined();
    expect(authorityMod.privateKey).toBeUndefined();
    expect(authorityMod.rawPrivateKey).toBeUndefined();
  });

  test('F refusal: canary scanner rejects a base64-encoded canary embedded in payload bytes', () => {
    const canary = 'baseline123';
    const encoded = Buffer.from(canary, 'utf8').toString('base64');
    expect(encoded.length).toBeGreaterThanOrEqual(16);
    const artifact = { role: 'authority_fragment', payload: { nested: { bytes: encoded } } };
    expect(() => scanCanariesInPayloads(artifact, [canary])).toThrow(/Canary|Privacy violation/i);
  });

  test('F refusal: canary scanner decodes artifact payload buffers (not pathnames) and rejects base64 binary', () => {
    const canary = 'baseline123';
    const binary = Buffer.concat([
      Buffer.from([0x00, 0x01, 0x02, 0xff]),
      Buffer.from(canary, 'utf8'),
      Buffer.from([0x03, 0x04])
    ]);
    const encoded = binary.toString('base64');
    const artifact = { role: 'files_fragment', payloadBuffer: Buffer.from(encoded, 'utf8') };
    expect(() => scanCanariesInPayloads(artifact, [canary])).toThrow(/Canary|Privacy violation/i);
  });

  test('F baseline: canary scanner detects raw canary bytes and passes benign payloads', () => {
    const canary = 'baseline123';
    expect(() => scanCanariesInPayloads({ payload: Buffer.from(`prefix-${canary}-suffix`, 'utf8') }, [canary]))
      .toThrow(/Canary|Privacy violation/i);
    expect(() => scanCanariesInPayloads({ payload: Buffer.from('nothing-secret-here', 'utf8') }, [canary])).not.toThrow();
  });

  test('G refusal: native-save-before-witness child must die at the exact point and refuse an unwitnessed save', async () => {
    const { config, crashConfig } = settleP1();
    const res = spawnP2Crash(root, crashConfig, 'auth-native-save-before-witness');
    const problems = [];
    if (res.status !== 42) {
      problems.push(`native-write-before-witness hook absent: child exited ${res.status}, expected 42 at auth-native-save-before-witness`);
    } else {
      const reported = parseLastJson(res.stdout);
      if (!reported || reported.point !== 'auth-native-save-before-witness') problems.push('child did not report the exact fault point');
      if (!reported || isPidAlive(reported.pid)) problems.push('child pid is not dead after exit 42');
      const pending = readAuthPendingMeta(config.authorityRoot);
      if (!pending || pending.phase !== 'AUTH_SAVE_PREPARED' || pending.witness) {
        problems.push(`expected AUTH_SAVE_PREPARED without post-witness, got phase ${pending?.phase || 'missing'}`);
      }
      const before = residueOf(config);
      let recovery;
      let refusal = null;
      try {
        recovery = openRecovery(config, crashConfig);
        await recovery.resume({ apply: true });
      } catch (error) { refusal = error; } finally { recovery?.close(); }
      const effects = diffResidue(before, residueOf(config));
      if (Object.keys(effects).length) problems.push(`unwitnessed resume changed residue: ${JSON.stringify(effects)}`);
      if (!refusal || refusal.code !== 'REFUSED_UNWITNESSED_SAVE') {
        problems.push(`expected REFUSED_UNWITNESSED_SAVE, got ${refusal && (refusal.code || refusal.message)}`);
      }
    }
    expect(problems).toEqual([]);
  });

  const UNQUALIFIED_POINTS = [
    { point: 'after_continuity_reservation', opAbsent: true, phase: null, revocationPending: false },
    { point: 'after_pending_save', opAbsent: false, phase: 'pending_committed', revocationPending: true },
    { point: 'after_cleanup_return', opAbsent: false, phase: 'pending_committed', revocationPending: true },
    { point: 'after_cleanup_checkpoint', opAbsent: false, phase: 'cleanup_checkpointed', revocationPending: true }
  ];

  test.each(UNQUALIFIED_POINTS)(
    '6 refusal: $point is an unqualified phase and must not publish or advance the semantic residue',
    async ({ point, opAbsent, phase, revocationPending }) => {
      const { config, crashConfig } = settleP1();
      const crash = spawnP2Crash(root, crashConfig, point);
      const problems = [];
      if (crash.status !== 42) problems.push(`child did not crash at ${point}: exit ${crash.status}`);
      const reported = parseLastJson(crash.stdout);
      if (!reported || reported.point !== point) problems.push(`child did not report exact point ${point}`);

      const before = residueOf(config);
      const recovery = openRecovery(config, crashConfig);
      const previewBefore = recovery.preview();
      let refusal = null;
      try { await recovery.resume({ apply: true }); } catch (error) { refusal = error; } finally { recovery.close(); }

      const effects = diffResidue(before, residueOf(config));
      if (Object.keys(effects).length) problems.push(`unqualified ${point} published/advanced residue: ${JSON.stringify(effects)}`);
      if (!refusal) problems.push('resume did not refuse');
      else if (!isSpecificAuthRefusal(refusal)) problems.push(`refusal not a specific auth/precommit disposition: ${refusal.code || refusal.message}`);

      const state = loadState(path.join(config.authDir, 'local-auth.json'));
      const target = state.users.find(user => user.id === CRASH_TARGET_ID);
      if (target.role !== 'owner') problems.push(`target role changed: ${target.role}`);
      if (target.revocation_pending !== revocationPending) problems.push(`target revocation_pending ${target.revocation_pending}`);
      const operation = state.operations.find(op => op.operation_id === CRASH_OPERATION_ID);
      if (opAbsent) {
        if (operation) problems.push('operation unexpectedly recorded');
      } else if (!operation || operation.phase !== phase) {
        problems.push(`operation phase ${operation && operation.phase}, expected ${phase}`);
      }

      expect(problems).toEqual([]);

      // Reserved-before-qualification is not publishable (final check).
      expect(previewBefore.actionable).toBe(false);
    }
  );

  test('D refusal: crash after_authority_save resume must reach real native ACK + audit completeness', async () => {
    const { config, crashConfig } = settleP1();
    const crash = spawnP2Crash(root, crashConfig, 'after_authority_save');
    expect(crash.status).toBe(42);

    const recovery = openRecovery(config, crashConfig);
    try {
      const resumed = await recovery.resume({ apply: true });
      expect(resumed.status).toBe('COMPLETE');
    } finally {
      recovery.close();
    }

    const after = loadState(path.join(config.authDir, 'local-auth.json'));
    const op = after.operations.find(item => item.operation_id === CRASH_OPERATION_ID);
    const expectedIds = op.audit_events.map(event => event.eventId).sort();
    // Every native audit event must be actually ACK-published, not timestamped.
    expect(op.audit_published_event_ids.slice().sort()).toEqual(expectedIds);
    expect(op.phase).toBe('complete');

    // The real native audit log must contain exactly each native audit event id.
    const auditIds = readAuditLog(config.authDir).map(record => record.eventId).filter(Boolean);
    for (const id of expectedIds) expect(auditIds).toContain(id);

    // Protected auth pending cleared and completion recorded for this operation.
    const meta = readAuthorityMetaAllowlist(config.authorityRoot);
    expect(meta['auth-outbox-pending-v1']).toBeNull();
    const completions = meta['auth-outbox-completions-v1'] ? JSON.parse(meta['auth-outbox-completions-v1']) : [];
    const completion = completions.find(entry => entry.operationId === CRASH_OPERATION_ID);
    expect(completion).toBeDefined();
    expect(completion.transactionId).toBe(`tx-auth-${CRASH_OPERATION_ID}`);
  });

  test('D refusal: a second complete replay must not rewrite source, events, publication or audit', async () => {
    const { config, crashConfig } = settleP1();
    const crash = spawnP2Crash(root, crashConfig, 'after_authority_save');
    expect(crash.status).toBe(42);

    const first = openRecovery(config, crashConfig);
    try { await first.resume({ apply: true }); } finally { first.close(); }

    const before = residueOf(config);
    const second = openRecovery(config, crashConfig);
    let refusal = null;
    try { await second.resume({ apply: true }); } catch (error) { refusal = error; } finally { second.close(); }

    const problems = [];
    const effects = diffResidue(before, residueOf(config));
    if (Object.keys(effects).length) problems.push(`replay rewrote residue: ${JSON.stringify(effects)}`);
    if (refusal && !isSpecificAuthRefusal(refusal)) problems.push(`replay refusal not specific: ${refusal.code}`);
    expect(problems).toEqual([]);
  });

  const TAMPER_CASES = [
    {
      label: 'same-inode role flip',
      apply: ({ authFile }) => {
        const state = loadState(authFile);
        const target = state.users.find(user => user.id === CRASH_TARGET_ID);
        target.role = 'owner';
        target.revocation_pending = false;
        fs.writeFileSync(authFile, JSON.stringify(state), { mode: 0o600 });
        return { sameInode: true };
      }
    },
    {
      label: 'identical-bytes new-inode clone',
      apply: ({ authFile }) => {
        const bytes = fs.readFileSync(authFile);
        const clone = `${authFile}.clone`;
        fs.writeFileSync(clone, bytes, { mode: 0o600 });
        fs.renameSync(clone, authFile);
        return { expectNewInode: true };
      }
    },
    {
      label: 'foreign valid auth directory',
      apply: ({ authFile, config }) => {
        const foreign = path.join(config.authDir, '..', 'foreign-auth');
        fs.mkdirSync(foreign, { recursive: true, mode: 0o700 });
        const target = path.join(foreign, 'local-auth.json');
        fs.copyFileSync(authFile, target);
        fs.chmodSync(target, 0o600);
        return { foreignDir: foreign };
      }
    }
  ];

  test.each(TAMPER_CASES)(
    'E refusal: $label source-only tamper must refuse before publishing or advancing residue',
    async (caseSpec) => {
      const { config, crashConfig } = settleP1();
      const crash = spawnP2Crash(root, crashConfig, 'after_authority_save');
      expect(crash.status).toBe(42);

      const authFile = path.join(config.authDir, 'local-auth.json');
      const inoBefore = fs.lstatSync(authFile, { bigint: true }).ino;
      const extra = caseSpec.apply({ authFile, config }) || {};
      if (extra.sameInode) expect(fs.lstatSync(authFile, { bigint: true }).ino).toBe(inoBefore);
      if (extra.expectNewInode) expect(fs.lstatSync(authFile, { bigint: true }).ino).not.toBe(inoBefore);

      const recoveryAuthDir = extra.foreignDir || config.authDir;
      const before = residueOf(config);
      const foreignBefore = extra.foreignDir ? snapshotSemanticResidue({
        authDir: extra.foreignDir, filesRoot: config.filesRoot, authorityRoot: config.authorityRoot
      }).authSource : null;
      let recovery;
      let refusal = null;
      try {
        recovery = openRecovery(config, crashConfig, recoveryAuthDir);
        await recovery.resume({ apply: true });
      } catch (error) { refusal = error; } finally { recovery?.close(); }

      const effects = diffResidue(before, residueOf(config));
      const problems = [];
      if (Object.keys(effects).length) problems.push(`tampered source published/advanced residue: ${JSON.stringify(effects)}`);
      if (!refusal) problems.push('resume did not refuse');
      else if (!isSpecificAuthRefusal(refusal)) problems.push(`refusal not auth allocation/source integrity: ${refusal.code || refusal.message}`);
      expect(problems).toEqual([]);
      if (extra.foreignDir) expect(snapshotSemanticResidue({
        authDir: extra.foreignDir, filesRoot: config.filesRoot, authorityRoot: config.authorityRoot
      }).authSource).toEqual(foreignBefore);
    }
  );

  test('5 refusal: generic reserved-continuity recovery cannot publish a signed v6 auth reservation', async () => {
    const { config, crashConfig } = settleP1();
    const crash = spawnP2Crash(root, crashConfig, 'after_continuity_reservation');
    expect(crash.status).toBe(42);

    const before = residueOf(config);
    let handle;
    let refusal = null;
    try {
      handle = authorityMod.openReservedContinuityRecovery({
        authorityRoot: config.authorityRoot,
        trustedPin: crashConfig.trustedPin,
        expectedTerrariumId: TID,
        transactionId: `tx-auth-${CRASH_OPERATION_ID}`,
        expectedHeadSha256: crashConfig.c1HeadSha256
      });
      const result = await handle.resume({ apply: true });
      if (result && result.status === 'RESERVED' && result.ticket) {
        await handle.publish({ ticket: result.ticket, apply: true });
      }
    } catch (error) {
      refusal = error;
    } finally {
      handle?.close();
    }

    const effects = diffResidue(before, residueOf(config));
    const problems = [];
    if (Object.keys(effects).length) problems.push(`generic v5 recovery published/advanced signed v6 source: ${JSON.stringify(effects)}`);
    expect(problems).toEqual([]);
    expect(refusal).not.toBeNull();
    expect(isSpecificAuthRefusal(refusal)).toBe(true);
  });

  test('5 refusal: forged {db,authorityRoot} cannot bind the private auth issuer', () => {
    const { config } = settleP1();
    const Database = require('better-sqlite3');
    const db = new Database(path.join(config.authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
    let refusal = null;
    try {
      createPilotAuthService({
        authority: { db, authorityRoot: config.authorityRoot },
        authDir: path.join(root, 'forged-auth'),
        cohort: {},
        enrollment: {},
        fileContext: {},
        installationContext: {}
      });
    } catch (error) {
      refusal = error;
    } finally {
      db.close();
    }
    expect(refusal).not.toBeNull();
    expect(['AUTHORITY_INSTANCE_REQUIRED', 'FORGED_AUTHORITY_CAPABILITY']).toContain(refusal.code);
  });
});
