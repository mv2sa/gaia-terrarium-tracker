'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createPrivateSocketDirectory, createEffectBarrier, raceWithDeadline, DEADLINE } =
  require('./source-push-recovery-public-native-sockets');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { canonicalBytes, parsePlan } = require('../../scripts/delivery/source-push-recovery-policy');
const { groupAlive, bridgeEnvironment, bridgeFromEnvironment } = require('../../scripts/local-ci/delivery-supervision');
const { gitRun } = require('./delivery-project-closeout-v2');
const { packageReview } = require('../../scripts/delivery/review-package');

const processEntry = require.resolve('./delivery-project-closeout-v2-reconnect-process');
const cliEntry = require.resolve('../../scripts/delivery');
const CLIENT_TIMEOUT_MS = 120000;
const REAP_TIMEOUT_MS = 10000;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const privateFile = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });

function nativeSnapshot(directory) {
  return fs.readdirSync(directory).sort().map(file => fs.readFileSync(path.join(directory, file)));
}

function packageFixtureReview({ fixture, pin, evidence }) {
  const workspace = path.join(fixture.rootDir, 'reconnect-review');
  fs.mkdirSync(workspace, { mode: 0o700 });
  const terminalMessageFile = path.join(fixture.rootDir, 'reconnect-review-export.json');
  const identities = { reviewerIdentity: 'fixture-reviewer', reviewerSession: 'reconnect-review',
    operatorIdentity: 'fixture-operator', operatorSession: 'reconnect-operator', authorIdentity: 'fixture-author',
    authorSession: 'reconnect-author' };
  const accepted = { fingerprint: evidence.fingerprint, runId: evidence.validationRunId };
  const text = JSON.stringify({ verdict: 'approve', head: pin.head, tree: pin.tree, baseOid: pin.baseOid,
    ...accepted, findings: [], report: 'Synthetic review of the exact tracker, generated index and unchanged application tree.' });
  privateFile(terminalMessageFile, { version: 1, kind: 'terminal-review-message', sessionId: identities.reviewerSession,
    messageId: 'reconnect-review-message', role: 'assistant', state: 'completed', text });
  packageReview({ workspace, terminalMessageFile, pin, accepted, identities });
  return JSON.parse(fs.readFileSync(path.join(workspace, 'review-descriptor.json'), 'utf8'));
}

async function exerciseDisconnectedCloseout({ fixture, evidence, bareDir, review, dependencies }) {
  const cwd = fixture.repoDir, home = fixture.rootDir;
  const log = path.join(home, 'fixture-git-effects');
  const reviewPath = path.join(home, 'recovery-review.json');
  privateFile(reviewPath, review);
  fs.writeFileSync(log, '', { flag: 'wx', mode: 0o600 });
  // Only the bare fixture's default ref is seeded; no network remote is used here.
  gitRun(cwd, ['push', bareDir, `${evidence.comparisonBase}:refs/heads/master`]);
  // Copied production modules and their checked-out `assertRoot` run with a qualified
  // dependency directory for Node resolution, but Git source inputs remain fixture-local.
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: home, NODE_PATH: dependencies, ...bridgeEnvironment(bridgeFromEnvironment()) };
  const children = new Map();
  const socketDir = createPrivateSocketDirectory();
  const socketIdentity = fs.lstatSync(socketDir);
  const journal = createSourceJournal({ cwd });
  const config = { cwd, evidence, bare: bareDir, log, home, dependencies };
  const ref = branch => String(gitRun(cwd, ['ls-remote', '--refs', bareDir, `refs/heads/${branch}`])).split('\t')[0];

  function run(entry, args) {
    const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    // Only the actual close event releases this handle. Neither an error nor a deadline is a reap.
    const closed = new Promise(resolve => child.once('close', (code, signal) => {
      children.delete(child);
      resolve({ code, signal });
    }));
    children.set(child, closed);
    const failed = new Promise(resolve => child.on('error', error => resolve({ error })));
    const work = raceWithDeadline(Promise.race([closed, failed]), CLIENT_TIMEOUT_MS);
    async function settled() {
      const end = await work;
      if (end === DEADLINE) throw new Error('Owned reconnect client did not close in time.');
      if (end.error) throw end.error;
      return end;
    }
    let output = '';
    let disconnected = false;
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => {
      // The finalizing frame follows the worker's durable verification and release but
      // precedes the foreground JSON result. Drop the client transport at that boundary.
      if (entry === processEntry && args.some(arg => arg.endsWith('/confirmed-config.json')) &&
          chunk.toString('utf8').includes('"phase":"finalizing"')) {
        disconnected = true;
        child.stdout.destroy();
      }
    });
    return { async result() {
      const { code } = await settled();
      return { code, disconnected, value: output.trim() ? JSON.parse(output.trim()) : null };
    }, disconnect() { child.stdout.destroy(); }, settled };
  }
  async function runStock(args) {
    const { code, value } = await run(cliEntry, [...args, '--cwd', cwd]).result();
    expect(code).toBe(0);
    return value;
  }
  const step = phase => process.stderr.write(`[native-closeout-reconnect] ${phase}\n`);
  function pinFile(branch) {
    fixture.git(['checkout', '-b', branch, evidence.head]);
    const file = path.join(home, `${branch}-pin.json`);
    privateFile(file, { repo: evidence.repository, head: evidence.head, tree: evidence.tree,
      branch, base: 'master', baseOid: evidence.comparisonBase });
    return file;
  }
  function start(mode, label, args, extra = {}) {
    const file = path.join(home, `${label}-config.json`);
    privateFile(file, { ...config, ...extra });
    return run(processEntry, [mode, file, ...args]);
  }

  async function cut(branch, phase) {
    const barrier = await createEffectBarrier(path.join(socketDir, `${branch}.sock`), socketDir);
    try {
      const pin = pinFile(branch), locator = path.join(home, `${branch}-resume.json`);
      const client = start('launch', branch, ['source', 'push', '--pin', pin,
        '--admin-evidence', evidence.evidenceId, '--resume-file', locator], { cut: phase, socket: barrier.socketPath });
      // The after-effect event includes admission, the real pre-push hook and the Git update.
      // Reserve the second half of the client budget for settlement; elapsed time never proves the effect.
      const effect = phase === 'after-effect' ? barrier.wait(CLIENT_TIMEOUT_MS / 2) : barrier.wait();
      expect(await Promise.race([effect, client.result().then(({ code, value }) => ({
        stoppedBefore: phase, code, category: value?.result?.error?.category || 'unavailable'
      }))])).toEqual({ phase });
      step(phase === 'before-intent' ? 'before-intent' : 'after-effect');
      const locatorBytes = fs.readFileSync(locator);
      client.disconnect();
      const active = await runStock(['source', 'status', '--resume-file', locator]);
      expect(active).toMatchObject({ ok: true, authority: false, readOnly: true, resume: { state: 'running' } });
      barrier.abort();
      await client.settled();
      const { resume } = await runStock(['source', 'status', '--resume-file', locator]);
      expect(resume.requestId).toBe(active.resume.requestId);
      expect(fs.readFileSync(locator)).toEqual(locatorBytes);
      return { active: active.resume, settled: resume, locator };
    } finally { await barrier.close(); }
  }

  let exerciseError;
  try {
    const before = await cut('no-effect-closeout', 'before-intent');
    expect(before.active).toMatchObject({ operationId: null, hasIntent: null });
    expect(before.settled).toMatchObject({ state: 'unknown', operationId: null, hasIntent: null });
    expect(ref('no-effect-closeout')).toBe('');
    expect(fs.readFileSync(log, 'utf8')).toBe('');
    step('pre-intent-reconnected');

    const lost = await cut('original-closeout', 'after-effect');
    expect(lost.active).toMatchObject({ hasIntent: true, outcome: null });
    const old = lost.settled.operationId;
    expect(old).toBe(lost.active.operationId);
    expect(lost.settled).toMatchObject({ state: 'unknown', hasIntent: true, outcome: 'unknown', coordinationState: 'current' });
    expect(ref('original-closeout')).toBe(evidence.head);
    expect(await runStock(['source', 'status', '--resume-file', lost.locator])).toMatchObject({ resume: lost.settled });
    step('unknown-reconnected');
    const predecessor = journal.inspectCurrentPush(old);
    const raw = predecessor.predecessor.raw.files.map(({ path: file }) => fs.readFileSync(file));
    const nativeDir = path.join(fixture.commonDir, 'delivery-supervision-v1', lost.settled.requestId);
    const native = nativeSnapshot(nativeDir);

    const successorPin = pinFile('successor-closeout'), planPath = path.join(home, 'closeout-recovery-plan.json');
    const planned = await start('plan', 'plan', ['source', 'recovery-plan', '--operation-id', old,
      '--pin', successorPin, '--local-review', reviewPath, '--admin-evidence', evidence.evidenceId,
      '--output', planPath]).result();
    expect(planned).toMatchObject({ code: 0, value: { result: { ok: true, authority: false, approvalRequired: true } } });
    step('plan-prepared');
    const bytes = fs.readFileSync(planPath), plan = parsePlan(bytes);
    expect(plan).toMatchObject({ version: 2, predecessor: { operationId: old }, successor: {
      acceptance: { policy: 'project-closeout-v2', receiptId: evidence.evidenceId, runId: evidence.validationRunId } } });
    expect(ref('successor-closeout')).toBe('');
    const approvalPath = path.join(home, 'closeout-recovery-approval.json');
    const approval = { version: 2, kind: 'source-push-recovery-approval', scope: plan.scope,
      planId: plan.planId, planFileSha256: hash(bytes), intentId: plan.intentId,
      owner: { identity: plan.successor.review.operatorIdentity, sessionId: plan.successor.review.descriptor.operatorSession, attested: true },
      createdAt: Date.now(), expiresAt: plan.expiresAt, acknowledgments: { predecessorOutcome: 'unknown',
        predecessorAttribution: 'unproven', predecessorNoEffectProven: false, noPredecessorReplay: true,
        noPredecessorRefWrites: true, oneUse: true, postTransferFailure: 'retain-successor-reservation',
        unmergedBootstrap: plan.bootstrap.unmerged } };
    fs.writeFileSync(approvalPath, canonicalBytes(approval), { flag: 'wx', mode: 0o600 });
    const recoveryArgs = ['source', 'recover-push', '--plan', planPath, '--owner-approval', approvalPath];
    const recovered = await start('launch', 'recover', recoveryArgs).result();
    expect(recovered).toMatchObject({ code: 0, value: { result: { ok: true, outcome: 'verified', lockState: 'released' } } });
    step('successor-verified');
    const replay = await start('launch', 'spent', recoveryArgs).result();
    expect(replay).toMatchObject({ code: 1, value: { result: { ok: false } } });
    expect(journal.readPushRecovery(plan.intentId)).toMatchObject({ reservation: null, successor: { outcome: 'verified' },
      handoff: { predecessorEffect: 'unknown', attribution: 'unproven' } });
    expect(predecessor.predecessor.raw.files.map(({ path: file }) => fs.readFileSync(file))).toEqual(raw);
    expect(nativeSnapshot(nativeDir)).toEqual(native);
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      `${evidence.head}:refs/heads/original-closeout`, `${evidence.head}:refs/heads/successor-closeout`
    ]);
    expect(ref('original-closeout')).toBe(evidence.head);
    expect(ref('successor-closeout')).toBe(evidence.head);
    const confirmedPin = pinFile('confirmed-closeout'), confirmedLocator = path.join(home, 'confirmed-resume.json');
    const result = await start('launch', 'confirmed', ['source', 'push', '--pin', confirmedPin,
      '--admin-evidence', evidence.evidenceId, '--resume-file', confirmedLocator]).result();
    expect(result).toMatchObject({ code: 0, disconnected: true, value: null });
    expect(await runStock(['source', 'status', '--resume-file', confirmedLocator])).toMatchObject({ resume: {
      state: 'confirmed', hasIntent: true, outcome: 'verified', cleanupState: 'released'
    } });
    expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(fixture.rootReceiptBytes);
  } catch (error) {
    exerciseError = error;
    throw error;
  } finally {
    const errors = [];
    await Promise.all([...children].map(async ([child, closed]) => {
      const confirmation = raceWithDeadline(closed, REAP_TIMEOUT_MS);
      try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
      catch (error) { errors.push(error); }
      if (await confirmation === DEADLINE) errors.push(new Error('Owned reconnect client close unproved.'));
    }));
    const supervision = path.join(fixture.commonDir, 'delivery-supervision-v1');
    let requests = [];
    try { requests = fs.readdirSync(supervision); }
    catch (error) { if (error.code !== 'ENOENT') errors.push(error); }
    for (const request of requests) {
      try {
        const { owner } = JSON.parse(fs.readFileSync(path.join(supervision, request, 'registry.json'), 'utf8'));
        if (!Number.isSafeInteger(owner?.pgid) || owner.pgid < 2 || groupAlive(owner.pgid)) {
          throw new Error('Owned fixture supervision cleanup unproved.');
        }
      } catch (error) { errors.push(error); }
    }
    if (!errors.length) {
      try {
        const current = fs.lstatSync(socketDir);
        if (current.dev !== socketIdentity.dev || current.ino !== socketIdentity.ino) throw new Error('Fixture socket directory changed.');
        fs.rmdirSync(socketDir); // Only our empty directory; never discard unexpected entries.
      } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(exerciseError ? [exerciseError, ...errors] : errors, 'Reconnect fixture cleanup unproved.');
  }
}

module.exports = { exerciseDisconnectedCloseout, packageFixtureReview };
