'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { readGateTimings, projectGateTimings, projectGateTimingsResult } = require('../scripts/local-ci/gate-timings');
const { gateStatus } = require('../scripts/local-ci/gate-status');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { gateEvidence } = require('../scripts/local-ci/gate-evidence');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');

const sha = letter => letter.repeat(64);
const baseCandidate = () => ({ fingerprint: sha('a'), candidateTree: 'b'.repeat(40), sourceDigest: sha('c'),
  policyDigest: sha('d'), dependencyDigest: sha('e'), toolchainDigest: sha('f'), environmentDigest: sha('1') });
const command = (id, status = 'pass', durationMs = 1, signal = null) => ({ id, status, durationMs, signal });

describe('read-only bounded gate timing projection', () => {
  let root, gitDir, evidenceDir;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-timings-'));
    fs.chmodSync(root, 0o700);
    execFileSync('git', ['init', '-q'], { cwd: root });
    gitDir = path.join(root, '.git');
    fs.chmodSync(gitDir, 0o700);
    evidenceDir = path.join(gitDir, 'ex02-gate-evidence');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function writeSlot(slot, changes = {}) {
    const success = slot === 'success';
    const directory = path.join(evidenceDir, success ? 'last-success' : 'last-failure');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(evidenceDir, 0o700);
    fs.chmodSync(directory, 0o700);
    const summary = {
      version: 1,
      runId: success ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222',
      status: success ? 'passed' : 'failed',
      acceptanceReceipt: false,
      startedAt: 100,
      endedAt: success ? 160 : 300,
      retentionFailed: false,
      candidate: baseCandidate(),
      commands: [command('check-design', success ? 'pass' : 'fail', success ? 10 : 30)],
      artifacts: [],
      entries: 0,
      bytes: 0,
      ...changes
    };
    const file = path.join(directory, 'summary.json');
    fs.writeFileSync(file, JSON.stringify(summary), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return { file, summary };
  }

  function timingData() { return readGateTimings({ gitDir }); }

  test('missing evidence is omitted by status and creates no evidence directory', () => {
    expect(timingData()).toBeNull();
    const status = gateStatus({ cwd: root });
    expect(status).toEqual({ run: null, lastPhase: 'none', terminal: false, ownerLiveness: 'none', cleanupUnknown: false });
    expect(fs.existsSync(evidenceDir)).toBe(false);
    expect(fs.existsSync(path.join(gitDir, 'ex02-full-gate'))).toBe(false);
  });

  test('projects retained success and failure with wall and command-work durations distinct', () => {
    writeSlot('success', { startedAt: 1000, endedAt: 1150, commands: [
      command(commandIdentity(ALL_STAGE_COMMANDS.find(row => row.id === 'check-design')), 'pass', 0),
      command('test', 'pass', 20), command('lint-js', 'warn', null),
      { id: 'check-size', status: 'skipped-by-fail-fast', signal: 'SIGTERM', durationMs: null }
    ] });
    writeSlot('failure', { startedAt: 2000, endedAt: 2100, commands: [
      command('check-design', 'fail', 50), command('test', 'error', 70, 'SIGKILL'), command('lint-js', 'warn', null)
    ] });
    const result = projectGateTimings(timingData());
    expect(result.evidenceStatus).toBe('available');
    expect(result.slots.success).toMatchObject({ runId: '11111111-1111-4111-8111-111111111111', status: 'passed',
      runWallDurationMs: 150, knownCommandDurationSumMs: 20, knownCommandDurationCount: 2, unknownCommandDurationCount: 2 });
    expect(result.slots.failure).toMatchObject({ status: 'failed', runWallDurationMs: 100,
      knownCommandDurationSumMs: 120, knownCommandDurationCount: 2, unknownCommandDurationCount: 1 });
    expect(result.slots.success.commands).toContainEqual({ id: 'check-size', status: 'skipped-by-fail-fast', signal: 'SIGTERM', durationMs: null });
    expect(result.slots.failure.commands).toContainEqual({ id: 'test', status: 'error', signal: 'SIGKILL', durationMs: 70 });
    expect(result.topSlowest.map(row => row.durationMs)).toEqual([70, 50, 20, 0]);
    expect(result.comparisons.find(row => row.id === 'check-design')).toMatchObject({ candidateRelation: 'same-candidate',
      success: { status: 'pass', durationMs: 0 }, failure: { status: 'fail', durationMs: 50 }, deltaMs: 50 });
    expect(result.comparisons.find(row => row.id === 'lint-js').deltaMs).toBeNull();
  });

  test('top-five sorting is stable for ties and uses only known durations', () => {
    const tied = ['check-design', 'check-size', 'check-deadcode', 'check-baseline', 'check-coverage-ignores', 'check-architecture'];
    writeSlot('success', { commands: [...tied.map(id => command(id, 'pass', 50)), command('check-observation-writes', 'pass', null)] });
    const rows = projectGateTimings(timingData()).topSlowest;
    expect(rows).toHaveLength(5);
    expect(rows.map(row => row.id)).toEqual(tied.slice(0, 5));
    expect(rows.every(row => row.durationMs === 50)).toBe(true);
  });

  test('command-work sum overflow is reported as unknown rather than wrapped', () => {
    writeSlot('success', { commands: [command('check-design', 'pass', Number.MAX_SAFE_INTEGER), command('check-size', 'pass', 1)] });
    expect(projectGateTimings(timingData()).slots.success).toMatchObject({
      knownCommandDurationSumMs: null, knownCommandDurationCount: 2, unknownCommandDurationCount: 0
    });
  });

  test('canonical plain ids and exact serialized identities normalize; duplicate aliases and untrusted fields are unknown', () => {
    const design = ALL_STAGE_COMMANDS.find(row => row.id === 'check-design');
    writeSlot('success', { commands: [command(commandIdentity(design), 'pass', 5)] });
    expect(projectGateTimings(timingData()).slots.success.commands).toEqual([command('check-design', 'pass', 5)]);
    writeSlot('success', { commands: [command('check-design', 'pass', 5), command(commandIdentity(design), 'pass', 6)] });
    expect(projectGateTimings(timingData()).slots.success).toEqual({ state: 'unknown' });
    writeSlot('success', { commands: [command('{"id":"check-design"}', 'pass', 5)] });
    expect(projectGateTimings(timingData()).slots.success).toEqual({ state: 'unknown' });
    writeSlot('success', { unexpected: 'do not reflect', commands: [] });
    expect(JSON.stringify(projectGateTimings(timingData()))).not.toContain('do not reflect');
    expect(projectGateTimings(timingData()).slots.success).toEqual({ state: 'unknown' });
  });

  test('comparison relation requires complete matching identity; differing and incomplete histories have no delta', () => {
    writeSlot('success', { commands: [command('check-design', 'pass', 10)] });
    const different = baseCandidate(); different.sourceDigest = sha('2');
    writeSlot('failure', { candidate: different, commands: [command('check-design', 'fail', 20)] });
    let result = projectGateTimings(timingData());
    expect(result.comparisons[0]).toMatchObject({ candidateRelation: 'different-candidate', deltaMs: null });
    const incomplete = baseCandidate(); delete incomplete.toolchainDigest;
    writeSlot('failure', { candidate: incomplete, commands: [command('check-design', 'fail', 20)] });
    result = projectGateTimings(timingData());
    expect(result.comparisons[0]).toMatchObject({ candidateRelation: 'unknown', deltaMs: null });
    writeSlot('failure', { commands: [command('check-design', 'fail', null)] });
    result = projectGateTimings(timingData());
    expect(result.comparisons[0]).toMatchObject({ candidateRelation: 'same-candidate', deltaMs: null });
  });

  test('missing slots, zero durations, and projected input tampering stay explicit and bounded', () => {
    writeSlot('success', { commands: [{ id: 'check-design', status: 'pass' }] });
    const result = projectGateTimings(timingData());
    expect(result.slots.failure).toEqual({ state: 'missing' });
    expect(result.slots.success).toMatchObject({ knownCommandDurationSumMs: null, knownCommandDurationCount: 0, unknownCommandDurationCount: 1 });
    expect(result.comparisons[0]).toMatchObject({ candidateRelation: 'unknown', success: { durationMs: null }, failure: null, deltaMs: null });
    expect(projectGateTimings({ ...timingData(), extra: true })).toMatchObject({ evidenceStatus: 'unknown' });
  });

  test.each(['invalid-utf8', 'oversize', 'summary-symlink', 'wrong-mode', 'hardlink'])('%s record becomes explicit unknown without status mutation', variant => {
    const { file } = writeSlot('success');
    const store = receiptStore(root);
    store.publish({ version: 1, status: 'passed', runId: 'receipt-run', startedAt: 10, endedAt: 20 });
    const receiptPath = path.join(gitDir, 'ex02-full-gate', 'current.json');
    const receiptBefore = fs.readFileSync(receiptPath);
    if (variant === 'invalid-utf8') fs.writeFileSync(file, Buffer.from([0xc3, 0x28]), { mode: 0o600 });
    if (variant === 'oversize') fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x20), { mode: 0o600 });
    if (variant === 'summary-symlink') {
      fs.unlinkSync(file); fs.symlinkSync(path.join(path.dirname(file), 'missing-target'), file);
    }
    if (variant === 'wrong-mode') fs.chmodSync(file, 0o640);
    if (variant === 'hardlink') fs.linkSync(file, `${file}.alias`);
    const evidenceBeforeRead = variant === 'summary-symlink' ? `link:${fs.readlinkSync(file)}` : fs.readFileSync(file);
    const beforeStatus = gateStatus({ cwd: root });
    const timings = projectGateTimings(readGateTimings({ gitDir }));
    expect(timings.slots.success).toEqual({ state: 'unknown' });
    const afterStatus = gateStatus({ cwd: root });
    expect(afterStatus.status).not.toBe('refused');
    expect(afterStatus.receipt).toEqual(beforeStatus.receipt);
    expect(fs.readFileSync(receiptPath)).toEqual(receiptBefore);
    const evidenceAfterRead = variant === 'summary-symlink' ? `link:${fs.readlinkSync(file)}` : fs.readFileSync(file);
    expect(evidenceAfterRead).toEqual(evidenceBeforeRead);
    if (variant === 'hardlink') fs.unlinkSync(`${file}.alias`);
    if (variant === 'summary-symlink') fs.unlinkSync(file);
  });

  test('unstable file identity is rejected after a read race', () => {
    const { file } = writeSlot('success');
    const sizeBefore = fs.statSync(file).size;
    let mutated = false;
    const io = Object.create(fs);
    io.readSync = (fd, buffer, offset, length, position) => {
      if (!mutated) { fs.appendFileSync(file, ' '); mutated = true; }
      return fs.readSync(fd, buffer, offset, length, position);
    };
    expect(projectGateTimings(readGateTimings({ gitDir, fsImpl: io })).slots.success).toEqual({ state: 'unknown' });
    expect(mutated).toBe(true);
    expect(fs.statSync(file).size).toBe(sizeBefore + 1);
  });

  test('0600 file with injected foreign owner is unknown; mode rejection remains a separate canary', () => {
    const { file } = writeSlot('success');
    const originalLstat = fs.lstatSync.bind(fs), originalFstat = fs.fstatSync.bind(fs);
    const foreignUid = process.getuid() === 0 ? 65534 : 0;
    const spoofOwner = stat => ({ ...stat, uid: foreignUid,
      isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() });
    const io = Object.create(fs);
    io.lstatSync = (target, ...args) => {
      const stat = originalLstat(target, ...args);
      return path.resolve(target) === path.resolve(file) ? spoofOwner(stat) : stat;
    };
    io.fstatSync = (fd, ...args) => spoofOwner(originalFstat(fd, ...args));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(file).uid).toBe(process.getuid());
    expect(projectGateTimings(readGateTimings({ gitDir, fsImpl: io })).slots.success).toEqual({ state: 'unknown' });
    const wrongMode = writeSlot('failure');
    fs.chmodSync(wrongMode.file, 0o640);
    expect(projectGateTimings(timingData()).slots.failure).toEqual({ state: 'unknown' });
  });

  test('unsafe evidence or slot directories and duplicate run ids are unknown', () => {
    writeSlot('success'); writeSlot('failure');
    const failurePath = path.join(evidenceDir, 'last-failure', 'summary.json');
    const failure = JSON.parse(fs.readFileSync(failurePath, 'utf8'));
    failure.runId = '11111111-1111-4111-8111-111111111111';
    fs.writeFileSync(failurePath, JSON.stringify(failure), { mode: 0o600 });
    expect(projectGateTimings(timingData()).slots).toEqual({ success: { state: 'unknown' }, failure: { state: 'unknown' } });
    fs.chmodSync(evidenceDir, 0o755);
    expect(projectGateTimings(timingData()).evidenceStatus).toBe('unknown');
  });

  test('gate status attaches timings even with no full-gate record and leaves all retained bytes unchanged', () => {
    writeSlot('failure', { commands: [command('check-design', 'fail', 12)] });
    writeSlot('success', { commands: [command('check-design', 'pass', 8)] });
    const before = fs.readFileSync(path.join(evidenceDir, 'last-failure', 'summary.json'));
    expect(fs.existsSync(path.join(gitDir, 'ex02-full-gate'))).toBe(false);
    const status = gateStatus({ cwd: root });
    expect(status).toMatchObject({ run: null, lastPhase: 'none', terminal: false, ownerLiveness: 'none', cleanupUnknown: false,
      timings: { evidenceStatus: 'available', slots: { failure: { runId: '22222222-2222-4222-8222-222222222222' } } } });
    expect(projectGateTimingsResult(status.timings)).toEqual(status.timings);
    expect(projectGateTimingsResult({ ...status.timings, topSlowest: [{ id: 'check-design', durationMs: 999 }] }).evidenceStatus).toBe('unknown');
    const falseComparison = { ...status.timings, comparisons: status.timings.comparisons.map(row => ({ ...row, deltaMs: 999 })) };
    expect(projectGateTimingsResult(falseComparison).evidenceStatus).toBe('unknown');
    expect(fs.readFileSync(path.join(evidenceDir, 'last-failure', 'summary.json'))).toEqual(before);
    expect(fs.existsSync(path.join(gitDir, 'ex02-full-gate'))).toBe(false);
  });

  test('accepts a retained summary produced by gateEvidence with serialized manifest command ids', () => {
    const producer = gateEvidence(root);
    const design = ALL_STAGE_COMMANDS.find(row => row.id === 'check-design');
    producer.preserve({ runId: '33333333-3333-4333-8333-333333333333', candidate: baseCandidate(),
      startedAt: 400, endedAt: 425, status: 'passed',
      results: [{ id: commandIdentity(design), status: 'pass', durationMs: 25, signal: null }] });
    const projected = projectGateTimings(readGateTimings({ gitDir }));
    expect(projected.slots.success).toMatchObject({ status: 'passed', runWallDurationMs: 25,
      commands: [command('check-design', 'pass', 25)] });
    expect(projectGateTimingsResult(projected)).toEqual(projected);
  });
});
