'use strict';

// BW-C20:F late auth-outbox phase fault evidence (TEST-ONLY).
//
// Genuine child faults AFTER witnessed finalization (late windows) plus fresh-recoverer
// child faults and the shared continuity runtime file faults. Each case runs the REAL P1
// native demotion + C1 settle, then a real child whose fault callback (forwarded into BOTH
// the continuity bootstrap and the auth factory) exits at the exact native point, then a
// fresh recoverer. No production/witness/fence/authority-JSON/schema code is modified and no
// protected state is fabricated. No secret is printed: only fault points and PIDs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  CRASH_OPERATION_ID,
  CRASH_TARGET_ID,
  LATE_COORDINATOR_POINTS,
  SHARED_CONTINUITY_POINTS,
  isPidAlive,
  parseLastJson,
  runWorkerPhase,
  snapshotAuthMeta,
  spawnAuthCrash,
  spawnAuthHold,
  spawnAuthRecover
} = require('./helpers/bw-auth-phase-fixture');
const { openAuthOutboxRecovery } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-auth-recovery');
const { parsePilotPublicationsLogStrict } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const { loadState } = require('../lib/local-auth-store');
const { readAuditLog } = require('../lib/auth-audit');

const TID = 'forest-1';

function makeRoot(prefix) {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? path.resolve(process.env.TMPDIR) : os.tmpdir();
  const root = fs.mkdtempSync(path.join(base, prefix));
  fs.chmodSync(root, 0o700);
  return root;
}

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

function settleP1(root) {
  const config = baseConfig(root);
  const p1 = runWorkerPhase(root, 'p1', config);
  return { config, p1, crashConfig: { ...config, trustedPin: p1.trustedPin, c1HeadSha256: p1.c1HeadSha256 } };
}

function openRecovery(config, crashConfig) {
  return openAuthOutboxRecovery({
    authDir: config.authDir,
    authorityRoot: config.authorityRoot,
    expectedHeadSha256: crashConfig.c1HeadSha256,
    expectedTerrariumId: TID,
    operationId: CRASH_OPERATION_ID,
    trustedPin: crashConfig.trustedPin
  });
}

function pendingOf(authorityRoot) {
  const value = snapshotAuthMeta(authorityRoot)['auth-outbox-pending-v1'];
  return value === null ? null : JSON.parse(value);
}

function readEvents(config) {
  const file = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json');
  return { file, inode: fs.lstatSync(file, { bigint: true }).ino.toString(), events: JSON.parse(fs.readFileSync(file, 'utf8')).events };
}

// Strict digest/sequence validation of the real publication log (never a manual
// presence-only JSON parse).
function readPublications(config) {
  const dir = path.join(config.filesRoot, 'pilot-journal', 'publications');
  const file = path.join(dir, 'publications.jsonl');
  const tip = JSON.parse(fs.readFileSync(path.join(dir, 'publication-tip.json'), 'utf8'));
  const parsed = parsePilotPublicationsLogStrict(file);
  return {
    file, tip, inode: fs.lstatSync(file, { bigint: true }).ino.toString(),
    count: parsed.publicationsMap.size, lastSequence: parsed.lastSequence, lastDigest: parsed.lastDigest
  };
}

function fileIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  const bytes = fs.readFileSync(file);
  return {
    path: file, dev: String(stat.dev), ino: String(stat.ino), nlink: Number(stat.nlink), size: Number(stat.size),
    sha256: crypto.createHash('sha256').update(bytes).digest('hex')
  };
}

function continuityRecord(config) {
  const value = snapshotAuthMeta(config.authorityRoot)['continuity-current-v1'];
  return value === null ? null : JSON.parse(value);
}

describe('BW-C20:F late auth-outbox phase faults', () => {
  jest.setTimeout(12000);
  let root;

  beforeEach(() => { root = makeRoot('bw-auth-phases-'); });
  afterEach(() => { if (root && fs.existsSync(root)) { try { fs.rmSync(root, { recursive: true, force: true }); } catch (_) { /* best effort */ } } });

  // Asserts a crash child exited exactly at `point` and reported a dead PID.
  function assertExactFault(result, point) {
    const problems = [];
    if (result.status !== 42) problems.push(`child exit ${result.status} at ${point}, expected 42`);
    const reported = parseLastJson(result.stdout);
    if (!reported || reported.point !== point) problems.push(`child did not report exact point ${point}`);
    if (reported && isPidAlive(reported.pid)) problems.push(`child pid ${reported.pid} still alive after exit`);
    return problems;
  }

  // Full late positive: crash after witnessed finalization, fresh recoverer publishes
  // exactly its event, acknowledges the outbox and seals C2 with the real native completion.
  async function runLatePositive(point, nth = null) {
    const { config, p1, crashConfig } = settleP1(root);
    // Baseline captured after C1, BEFORE the crash, so the totals below are C1 + exactly one.
    const c1Events = readEvents(config);
    const c1Pubs = readPublications(config);
    // Retained continuity-current allocation link (read-only): the C1 inode/bytes/hash.
    const c1Continuity = continuityRecord(config);
    const c1Link = c1Continuity && c1Continuity.allocation ? fileIdentity(c1Continuity.allocation.linkPath) : null;
    const crash = spawnAuthCrash(root, crashConfig, point, { nth });
    const problems = assertExactFault(crash, point);
    if (crash.status !== 42) return { problems };

    const pending = pendingOf(config.authorityRoot);
    if (!pending || pending.phase !== 'AUTHORITY_FINALIZED' || !pending.witness) {
      problems.push(`pending not witnessed AUTHORITY_FINALIZED at ${point}: ${pending && pending.phase}`);
    }
    const recovery = openRecovery(config, crashConfig);
    let resumed; let sealed; let refusal = null;
    try {
      const preview = recovery.preview();
      if (preview.status !== 'RECOVERABLE' || preview.phase !== 'AUTHORITY_FINALIZED' || preview.actionable !== true) {
        problems.push(`preview not RECOVERABLE/AUTHORITY_FINALIZED/actionable: ${preview.status}/${preview.phase}/${preview.actionable}`);
      }
      resumed = await recovery.resume({ apply: true });
      if (resumed.status !== 'COMPLETE') problems.push(`resume status ${resumed.status}`);
      sealed = await recovery.seal({ apply: true, ownedStagingRoot: path.join(config.stagingRoot, 'cut-2') });
      if (sealed.ordinal !== '2') problems.push(`seal ordinal ${sealed.ordinal}`);
    } catch (error) { refusal = error; } finally { recovery.close(); }
    if (refusal) { problems.push(`recovery refused: ${refusal.code || refusal.message}`); return { problems }; }

    // Native auth state: target demoted to keeper, revocation pending cleared, sessions/resets drained.
    const state = loadState(path.join(config.authDir, 'local-auth.json'));
    const target = state.users.find(user => user.id === CRASH_TARGET_ID);
    if (target.role !== 'keeper') problems.push(`target role ${target.role}`);
    if (target.revocation_pending !== false) problems.push(`target revocation_pending ${target.revocation_pending}`);
    if (state.sessions.some(session => session.userId === CRASH_TARGET_ID)) problems.push('target sessions remain');
    if (state.resetTokens.some(token => token.userId === CRASH_TARGET_ID)) problems.push('target reset tokens remain');

    // Native audit events are actually ACK-published and present in the real audit log.
    const op = state.operations.find(item => item.operation_id === CRASH_OPERATION_ID);
    const expectedIds = op.audit_events.map(event => event.eventId).sort();
    if (JSON.stringify(op.audit_published_event_ids.slice().sort()) !== JSON.stringify(expectedIds)) problems.push('audit ids not fully published');
    const auditIds = readAuditLog(config.authDir).map(record => record.eventId).filter(Boolean);
    for (const id of expectedIds) if (!auditIds.includes(id)) problems.push(`audit log missing ${id}`);
    if (op.phase !== 'complete') problems.push(`operation phase ${op.phase}`);

    // Protected auth pending cleared; completion recorded against the CURRENT write version.
    const meta = snapshotAuthMeta(config.authorityRoot);
    if (meta['auth-outbox-pending-v1'] !== null) problems.push('auth pending not cleared');
    const completions = meta['auth-outbox-completions-v1'] ? JSON.parse(meta['auth-outbox-completions-v1']) : [];
    const completion = completions.find(entry => entry.operationId === CRASH_OPERATION_ID);
    if (!completion) problems.push('completion not recorded');
    const current = meta['auth-current-allocation-v1'] ? JSON.parse(meta['auth-current-allocation-v1']) : null;
    if (completion && current && completion.current.writeVersion !== current.writeVersion) problems.push('completion writeVersion stale');

    // Exactly one owned new continuity role event; EVERY original C1 event serialization
    // canonical-unchanged (not merely an id-set check); atomic inode rewrite.
    const c2Events = readEvents(config);
    const newEvents = c2Events.events.filter(event => !c1Events.events.some(prior => prior.event_id === event.event_id));
    if (newEvents.length !== 1) problems.push(`new continuity events ${newEvents.length}, expected 1`);
    else if (newEvents[0].subject_label !== 'Native Target' || !/owner_(demoted|access_removed)/.test(newEvents[0].transition)) {
      problems.push(`unexpected new event ${JSON.stringify(newEvents[0])}`);
    }
    for (const prior of c1Events.events) {
      const now = c2Events.events.find(event => event.event_id === prior.event_id);
      if (!now || JSON.stringify(now) !== JSON.stringify(prior)) problems.push(`C1 event ${prior.event_id} serialization changed`);
    }
    if (c2Events.inode === c1Events.inode) problems.push('events inode did not change on atomic rewrite');

    // Retained C1 continuity-current allocation link: exact old bytes+inode, now nlink 1.
    if (c1Link) {
      const retained = fileIdentity(c1Link.path);
      if (retained.dev !== c1Link.dev || retained.ino !== c1Link.ino || retained.sha256 !== c1Link.sha256 || retained.size !== c1Link.size) {
        problems.push('retained C1 continuity allocation link changed');
      }
      if (retained.nlink !== 1) problems.push(`retained C1 allocation link nlink ${retained.nlink}, expected 1`);
    } else {
      problems.push('C1 continuity-current allocation link missing before fault');
    }

    // Exactly one new publication, strict digest/sequence chain, monotone tip.
    const c2Pubs = readPublications(config);
    if (c2Pubs.count !== c1Pubs.count + 1) problems.push(`publication count ${c2Pubs.count} vs ${c1Pubs.count}`);
    if (Number(c2Pubs.lastSequence) !== Number(c1Pubs.lastSequence) + 1) problems.push('publication lastSequence not advanced by one');
    if (Number(c2Pubs.tip.sequence) !== Number(c1Pubs.tip.sequence) + 1) problems.push('tip sequence not advanced by one');

    return { problems, config, crashConfig, p1, state, sealed };
  }

  test.each(LATE_COORDINATOR_POINTS)(
    'late positive: crash at %s then fresh recoverer publishes its exact event and seals C2',
    async point => {
      const nth = point === 'after_audit_publish' ? 2 : null;
      const { problems } = await runLatePositive(point, nth);
      expect(problems).toEqual([]);
    }
  );

  // Late positive over the shared continuity runtime: the same callback is forwarded into
  // the real continuity bootstrap so these file faults fire inside the native publish.
  test.each(SHARED_CONTINUITY_POINTS)(
    'late positive: shared continuity file fault %s then fresh recoverer publishes and seals C2',
    async point => {
      const { problems } = await runLatePositive(point);
      expect(problems).toEqual([]);
    }
  );

  test('fresh recoverer child fault: exit 43 at a native recovery point, then a parent recoverer completes and seals C2', async () => {
    const { config, crashConfig } = settleP1(root);
    expect(spawnAuthCrash(root, crashConfig, 'after_authority_save').status).toBe(42);

    const rc = spawnAuthRecover(root, crashConfig, 'after_audit_publish');
    const reported = parseLastJson(rc.stdout);
    expect(rc.status).toBe(43);
    expect(reported && reported.point).toBe('after_audit_publish');
    expect(reported && isPidAlive(reported.pid)).toBe(false);

    const recovery = openRecovery(config, crashConfig);
    try {
      expect((await recovery.resume({ apply: true })).status).toBe('COMPLETE');
      expect((await recovery.seal({ apply: true, ownedStagingRoot: path.join(config.stagingRoot, 'cut-2') })).ordinal).toBe('2');
    } finally { recovery.close(); }
  });

  test('idempotent fresh resume: a second resume stays COMPLETE with no source/events/tip rewrite', async () => {
    const { config, crashConfig } = settleP1(root);
    expect(spawnAuthCrash(root, crashConfig, 'after_authority_save').status).toBe(42);

    const first = openRecovery(config, crashConfig);
    try { expect((await first.resume({ apply: true })).status).toBe('COMPLETE'); } finally { first.close(); }

    const eventsAfter = readEvents(config);
    const pubsAfter = readPublications(config);
    const sourceAfter = crypto.createHash('sha256').update(fs.readFileSync(path.join(config.authDir, 'local-auth.json'))).digest('hex');

    const second = openRecovery(config, crashConfig);
    try { expect((await second.resume({ apply: true })).status).toBe('COMPLETE'); } finally { second.close(); }

    const eventsAgain = readEvents(config);
    const pubsAgain = readPublications(config);
    const sourceAgain = crypto.createHash('sha256').update(fs.readFileSync(path.join(config.authDir, 'local-auth.json'))).digest('hex');
    expect(sourceAgain).toBe(sourceAfter);
    expect(eventsAgain.inode).toBe(eventsAfter.inode);
    expect(eventsAgain.events.length).toBe(eventsAfter.events.length);
    expect(pubsAgain.inode).toBe(pubsAfter.inode);
    expect(pubsAgain.count).toBe(pubsAfter.count);
    expect(pubsAgain.tip.sequence).toBe(pubsAfter.tip.sequence);
  });

  test('idempotent post-C2 seal: a fresh seal returns the same head/ordinal 2 and never creates a third cut', async () => {
    const { config, crashConfig } = settleP1(root);
    expect(spawnAuthCrash(root, crashConfig, 'after_authority_save').status).toBe(42);

    const first = openRecovery(config, crashConfig);
    let headAfterC2;
    try {
      await first.resume({ apply: true });
      const sealed = await first.seal({ apply: true, ownedStagingRoot: path.join(config.stagingRoot, 'cut-2') });
      headAfterC2 = sealed.head.headSha256;
    } finally { first.close(); }

    const second = openRecovery(config, crashConfig);
    let secondOutcome;
    try { secondOutcome = await second.seal({ apply: true, ownedStagingRoot: path.join(config.stagingRoot, 'cut-3') }); }
    catch (error) { secondOutcome = { error: error.code || error.message }; }
    finally { second.close(); }

    // A fresh post-C2 seal must be idempotent (same head, ordinal 2), never a new cut.
    expect(secondOutcome.error).toBeUndefined();
    expect(secondOutcome.ordinal).toBe('2');
    expect(secondOutcome.head.headSha256).toBe(headAfterC2);
  });

  test('non-first unwitnessed native save refuses adoption and leaves the source bytes/inode unchanged', async () => {
    const { config, crashConfig } = settleP1(root);

    // The 4th native save is the finalization save: crash after the actual save, before witness.
    const crash = spawnAuthCrash(root, crashConfig, 'auth-native-save-before-witness', { nth: 4 });
    expect(assertExactFault(crash, 'auth-native-save-before-witness')).toEqual([]);
    const pending = pendingOf(config.authorityRoot);
    expect(pending && pending.phase).toBe('AUTH_SAVE_PREPARED');
    expect(pending && pending.witness).toBeFalsy();

    // Preimage = the crashed state; the refused resume must not change source bytes/inode/read meta.
    const sourceFile = path.join(config.authDir, 'local-auth.json');
    const before = fs.lstatSync(sourceFile, { bigint: true });
    const beforeHash = crypto.createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex');

    const recovery = openRecovery(config, crashConfig);
    let refusal = null;
    try { await recovery.resume({ apply: true }); } catch (error) { refusal = error; } finally { recovery.close(); }
    expect(refusal && refusal.code).toBe('REFUSED_UNWITNESSED_SAVE');

    const after = fs.lstatSync(sourceFile, { bigint: true });
    const afterHash = crypto.createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex');
    expect(after.ino.toString()).toBe(before.ino.toString());
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(afterHash).toBe(beforeHash);
  });

  test('live original owner: recovery refuses REFUSED_AUTH_OWNER_ALIVE without publication, then the child is killed', async () => {
    const { config, crashConfig } = settleP1(root);
    const child = spawnAuthHold(root, crashConfig, 'after_authority_save', { holdMs: 20000 });
    try {
      // Wait (bounded) for the child to report it is holding the witnessed owner fence.
      const held = await new Promise(resolve => {
        let buffer = '';
        const timer = setTimeout(() => resolve(null), 10000);
        child.stdout.on('data', chunk => {
          buffer += chunk.toString();
          const line = buffer.split('\n').map(s => s.trim()).filter(Boolean).map(s => { try { return JSON.parse(s); } catch (_) { return null; } }).find(Boolean);
          if (line) { clearTimeout(timer); resolve(line); }
        });
      });
      expect(held && held.status).toBe('HELD');
      expect(isPidAlive(held.pid)).toBe(true);

      const eventsBefore = readEvents(config);
      const recovery = openRecovery(config, crashConfig);
      let refusal = null;
      try { await recovery.resume({ apply: true }); } catch (error) { refusal = error; } finally { recovery.close(); }
      expect(refusal && refusal.code).toBe('REFUSED_AUTH_OWNER_ALIVE');
      expect(readEvents(config).events.length).toBe(eventsBefore.events.length);
    } finally {
      child.kill('SIGKILL');
      await new Promise(resolve => child.on('exit', resolve));
    }
  });

  test('same-process concurrency: a second recovery call on one handle is AUTH_OWNERSHIP_BUSY', async () => {
    const { config, crashConfig } = settleP1(root);
    expect(spawnAuthCrash(root, crashConfig, 'after_authority_save').status).toBe(42);

    const recovery = openRecovery(config, crashConfig);
    try {
      const first = recovery.resume({ apply: true });
      let busy = null;
      try { await recovery.resume({ apply: true }); } catch (error) { busy = error; }
      expect(busy && busy.code).toBe('AUTH_OWNERSHIP_BUSY');
      await first;
    } finally { recovery.close(); }
  });

  test('cleanup death: recoverer resume COMPLETE then seal exits 43 at recovery-after-seal; fresh seal returns the same C2 with no C3', async () => {
    const { config, crashConfig } = settleP1(root);
    expect(spawnAuthCrash(root, crashConfig, 'after_authority_save').status).toBe(42);

    const rc = spawnAuthRecover(root, crashConfig, 'recovery-after-seal', { recoveryAction: 'seal' });
    const reported = parseLastJson(rc.stdout);
    expect(rc.status).toBe(43);
    expect(reported && reported.point).toBe('recovery-after-seal');
    expect(reported && isPidAlive(reported.pid)).toBe(false);

    // Real protected AUTH ownership fence still holds the dead recoverer's token (read-only).
    const fenceRaw = snapshotAuthMeta(config.authorityRoot)['auth-ownership-fence-v1'];
    expect(fenceRaw).not.toBeNull();
    expect(JSON.parse(fenceRaw).pid).toBe(reported.pid);

    const before = {
      head: snapshotAuthMeta(config.authorityRoot).__head,
      completions: snapshotAuthMeta(config.authorityRoot)['auth-outbox-completions-v1'],
      events: readEvents(config),
      pubs: readPublications(config)
    };

    const recovery = openRecovery(config, crashConfig);
    let sealed;
    try { sealed = await recovery.seal({ apply: true, ownedStagingRoot: path.join(config.stagingRoot, 'cut-3') }); }
    finally { recovery.close(); }

    expect(sealed.ordinal).toBe('2');
    expect(sealed.head.headSha256).toBe(before.head.head_sha256);
    const after = {
      head: snapshotAuthMeta(config.authorityRoot).__head,
      completions: snapshotAuthMeta(config.authorityRoot)['auth-outbox-completions-v1'],
      events: readEvents(config),
      pubs: readPublications(config)
    };
    // No C3 and no rewrite of auth completions, events, publication log/tip, checkpoint or head.
    expect(after.head.head_sha256).toBe(before.head.head_sha256);
    expect(after.head.ordinal).toBe('2');
    expect(after.completions).toBe(before.completions);
    expect(after.events.inode).toBe(before.events.inode);
    expect(after.events.events.length).toBe(before.events.events.length);
    expect(after.pubs.inode).toBe(before.pubs.inode);
    expect(after.pubs.count).toBe(before.pubs.count);
    expect(after.pubs.tip.sequence).toBe(before.pubs.tip.sequence);
    // Fence cleared by the fresh idempotent seal.
    expect(snapshotAuthMeta(config.authorityRoot)['auth-ownership-fence-v1']).toBeNull();

    // Ordinary bootstrap at C2 idle succeeds after cleanup (no reapply/source reconstruct).
    const { bootstrapContinuityComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
    const boot = await bootstrapContinuityComponent({ authorityRoot: config.authorityRoot, trustedPin: crashConfig.trustedPin, expectedTerrariumId: TID });
    try { expect(boot.base.sha256).toBe(before.head.cut_sha256); } finally { boot.close(); }
  });

  test('complete-but-unsealed death: recoverer resume exits 43 at auth-recovery-native-complete; fresh resume COMPLETE then seal exact C2', async () => {
    const { config, crashConfig } = settleP1(root);
    expect(spawnAuthCrash(root, crashConfig, 'after_authority_save').status).toBe(42);

    const rc = spawnAuthRecover(root, crashConfig, 'auth-recovery-native-complete');
    const reported = parseLastJson(rc.stdout);
    expect(rc.status).toBe(43);
    expect(reported && reported.point).toBe('auth-recovery-native-complete');
    expect(reported && isPidAlive(reported.pid)).toBe(false);

    // Native auth complete with a protected completion, and a dead AUTH fence (read-only).
    const meta = snapshotAuthMeta(config.authorityRoot);
    expect(meta['auth-outbox-pending-v1']).toBeNull();
    const completionsBefore = JSON.parse(meta['auth-outbox-completions-v1']);
    expect(completionsBefore.some(entry => entry.operationId === CRASH_OPERATION_ID)).toBe(true);
    const fenceRaw = meta['auth-ownership-fence-v1'];
    expect(fenceRaw).not.toBeNull();
    expect(JSON.parse(fenceRaw).pid).toBe(reported.pid);

    const before = {
      completions: meta['auth-outbox-completions-v1'],
      current: meta['auth-current-allocation-v1'],
      events: readEvents(config),
      pubs: readPublications(config),
      source: crypto.createHash('sha256').update(fs.readFileSync(path.join(config.authDir, 'local-auth.json'))).digest('hex')
    };

    const recovery = openRecovery(config, crashConfig);
    let resumed; let sealed;
    try {
      resumed = await recovery.resume({ apply: true });
      sealed = await recovery.seal({ apply: true, ownedStagingRoot: path.join(config.stagingRoot, 'cut-2') });
    } finally { recovery.close(); }
    expect(resumed.status).toBe('COMPLETE');
    expect(sealed.ordinal).toBe('2');

    // No rewrite of auth completion/current, source bytes, events or publications (idempotent resume).
    const afterMeta = snapshotAuthMeta(config.authorityRoot);
    expect(afterMeta['auth-outbox-completions-v1']).toBe(before.completions);
    expect(afterMeta['auth-current-allocation-v1']).toBe(before.current);
    expect(crypto.createHash('sha256').update(fs.readFileSync(path.join(config.authDir, 'local-auth.json'))).digest('hex')).toBe(before.source);
    expect(readEvents(config).inode).toBe(before.events.inode);
    expect(readPublications(config).count).toBe(before.pubs.count);
    expect(readPublications(config).tip.sequence).toBe(before.pubs.tip.sequence);
    // Fence cleared; the read-only fence record matched the dead child before cleanup.
    expect(afterMeta['auth-ownership-fence-v1']).toBeNull();
  });
});
