'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createArchive } = require('./helpers/blue-whale-c05a');
const { createAdmission, DEFAULT_LIMITS, C05ProbeError } = require('./helpers/blue-whale-c05a-policy');
const { createEvidence } = require('./helpers/blue-whale-c05a-evidence');
const { runSevenZip } = require('./helpers/blue-whale-c05a-native');
const { MIB, BUDGETS, CASE_IDS, digest, splitPayload, caseShape, preflight,
  createGeneratedSources, framedSink, measurePhase, readOwnedGroup, settleOwnedGroup, runWorker } = require('./helpers/blue-whale-c05b');
const { workerMain } = require('./helpers/blue-whale-c05b-worker');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c05b-unit-')); fs.chmodSync(root, 0o700);
  jest.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 2000000, bsize: 4096 });
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

test('experiment budgets are explicit and leave production quota constants unchanged', () => {
  expect(BUDGETS).toMatchObject({ nodeRssBytes: 256 * MIB, aggregateRssGrowthBytes: 64 * MIB,
    fileDescriptors: 128, childFdLimit: 64, scratchBytes: 4 * 1024 * MIB, operationMs: 120000, caseMs: 600000 });
  expect(DEFAULT_LIMITS).toEqual({ maxEntries: 5000, maxFileBytes: 50 * MIB, maxTotalBytes: 512 * MIB, maxArchiveBytes: 512 * MIB });
  expect(splitPayload(512 * MIB)).toEqual([...Array(10).fill(50 * MIB), 12 * MIB]);
  expect(caseShape('entries-5000').sizes).toHaveLength(5000);
  expect(caseShape('random-511mib').kind).toBe('random');
  expect(() => caseShape('unknown')).toThrow();
  expect(CASE_IDS).toContain('archive-cap-refusal');
});

test('actual generator uses bounded writes and distinguishable per-entry hashes', () => {
  const write = jest.spyOn(fs, 'writeSync');
  const f = createGeneratedSources(path.join(root, 'sources'), [65537, 1024, 1024]);
  expect(write.mock.calls.every(call => call[3] <= 65536)).toBe(true);
  expect(new Set([...f.expected.values()].map(item => item.sha256)).size).toBe(3);
  for (const [name, wanted] of f.expected) expect(digest(fs.readFileSync(path.join(f.sourceRoot, name)))).toBe(wanted.sha256);
});

test('streamed native extraction is length-framed and verifies each entry across arbitrary chunk boundaries', () => {
  const expected = new Map([['a', { size: 3, sha256: digest('abc') }], ['b', { size: 3, sha256: digest('XYZ') }]]);
  const listing = [...expected].map(([name, value]) => ({ name, size: value.size }));
  const sink = framedSink(listing, expected); sink.write(Buffer.from('a')); sink.write(Buffer.from('bcXY')); sink.write(Buffer.from('Z'));
  expect(sink.finish().verifiedEntries).toBe(2);
  const reordered = framedSink(listing, expected);
  expect(() => reordered.write(Buffer.from('XYZabc'))).toThrow(expect.objectContaining({ code: 'C05_FIDELITY_FAILED' }));
  const truncated = framedSink(listing, expected); truncated.write(Buffer.from('abcX'));
  expect(() => truncated.finish()).toThrow(expect.objectContaining({ code: 'C05_FIDELITY_FAILED' }));
});

test('sequential adapter owns at most one actual source FD and returns to the real FD baseline', async () => {
  const f = createGeneratedSources(path.join(root, 'sources'), [4096, 4096, 4096]);
  const baseline = fs.readdirSync('/proc/self/fd').length; let peak = baseline;
  class ZipWriter {
    constructor(output) { this.sink = output.getWriter(); }
    async add(_name, reader) {
      for (let offset = 0; offset < reader.size; offset += 1024) await this.sink.write(await reader.readUint8Array(offset, Math.min(1024, reader.size - offset)));
    }
    async close() { await this.sink.close(); }
  }
  const result = await createArchive({ zip: { Reader: class {}, ZipWriter }, ...f,
    outputPath: path.join(root, 'unit-lifecycle.bin'), password: crypto.randomBytes(24).toString('base64url'),
    onSourceRead() { peak = Math.max(peak, fs.readdirSync('/proc/self/fd').length); } });
  expect(result.peakSourceReaders).toBe(1); expect(result.sourceBytesRead).toBe(12288);
  expect(peak - baseline).toBeLessThanOrEqual(2);
  expect(fs.readdirSync('/proc/self/fd').length).toBe(baseline);
});

test('quota arithmetic admits exact file/total/count boundaries and refuses each independent overrun', () => {
  const metadata = (name, size) => ({ filename: name, uncompressedSize: size });
  const admission = createAdmission();
  const sizes = [...splitPayload(512 * MIB), ...Array(4989).fill(0)];
  expect(sizes).toHaveLength(5000);
  sizes.forEach((size, index) => admission.admit(metadata(`entry-${index}`, size), false));
  expect(() => admission.admit(metadata('extra', 0), false)).toThrow(expect.objectContaining({ code: 'C05_QUOTA_EXCEEDED' }));
  expect(() => createAdmission().admit(metadata('too-big', 50 * MIB + 1), false)).toThrow(expect.objectContaining({ code: 'C05_QUOTA_EXCEEDED' }));
  const total = createAdmission(); splitPayload(512 * MIB).forEach((size, index) => total.admit(metadata(`e-${index}`, size), false));
  expect(() => total.admit(metadata('total-over', 1), false)).toThrow(expect.objectContaining({ code: 'C05_QUOTA_EXCEEDED' }));
});

test('insufficient disk blocks before any child or fixture allocation', () => {
  fs.statfsSync.mockReturnValue({ bavail: 1, bsize: 4096 });
  const spawnImpl = jest.fn();
  expect(() => preflight(root)).toThrow(expect.objectContaining({ code: 'C05_PROFILE_BLOCKED' }));
  expect(() => runWorker({ id: 'baseline', artifactRoot: root, workspace: root, spawnImpl })).toThrow();
  expect(spawnImpl).not.toHaveBeenCalled(); expect(fs.readdirSync(root)).toEqual([]);
});

function childFrame() {
  const child = new EventEmitter(); child.pid = 12345;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  return { child, spawnImpl: jest.fn(() => child), killGroup: jest.fn(),
    groupProbe: jest.fn(() => []), groupPause: async () => {} };
}

test('fresh worker uses a closed environment and child-only FD limit; IPC success waits for close', async () => {
  const f = childFrame(); let settled = false;
  const result = runWorker({ id: 'baseline', artifactRoot: root, workspace: root, ...f }); result.then(() => { settled = true; });
  const [binary, args, options] = f.spawnImpl.mock.calls[0];
  expect(binary).toBe('/bin/bash'); expect(args[1]).toBe('ulimit -n 64 || exit $?; exec "$@"');
  expect(options.shell).toBe(false); expect(options.detached).toBe(true);
  expect(Object.keys(options.env).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR', 'TZ']);
  f.child.emit('message', { id: 'baseline', passed: true }); await Promise.resolve(); expect(settled).toBe(false);
  f.child.emit('close', 0, null); expect((await result).passed).toBe(true);
});

test.each(['timeout', 'raw-output', 'duplicate-ipc'])('supervision refuses %s, kills only the owned group and waits for close', async mode => {
  jest.useFakeTimers(); const f = childFrame(); let settled = false;
  const result = runWorker({ id: 'baseline', artifactRoot: root, workspace: root, ...f }); result.catch(() => { settled = true; });
  if (mode === 'timeout') jest.advanceTimersByTime(BUDGETS.caseMs);
  if (mode === 'raw-output') f.child.stderr.write('untrusted diagnostic');
  if (mode === 'duplicate-ipc') { f.child.emit('message', { id: 'baseline', passed: true }); f.child.emit('message', { id: 'baseline', passed: true }); }
  expect(f.killGroup).toHaveBeenCalledWith(-12345, 'SIGKILL'); expect(settled).toBe(false);
  f.child.emit('close', null, 'SIGKILL'); await expect(result).rejects.toHaveProperty('code');
});

test('worker and native budget overrides reject unknown or unbounded inputs before launch', async () => {
  await expect(workerMain('unknown', root, root)).rejects.toHaveProperty('code', 'C05_INVALID_CASE');
  await expect(runWorker({ id: 'unknown', artifactRoot: root, workspace: root })).rejects.toHaveProperty('code', 'C05_INVALID_CASE');
  const archivePath = path.join(root, 'archive.zip'); fs.writeFileSync(archivePath, 'generated');
  const spawnImpl = jest.fn();
  await expect(runSevenZip({ mode: 'list', binary: '/not-run', cwd: root, archivePath, deadlineMs: 120001, spawnImpl })).rejects.toHaveProperty('code', 'C05_INVALID_LIMITS');
  await expect(runSevenZip({ mode: 'list', binary: '/not-run', cwd: root, archivePath, stdoutLimit: 8 * MIB + 1, spawnImpl })).rejects.toHaveProperty('code', 'C05_INVALID_LIMITS');
  expect(spawnImpl).not.toHaveBeenCalled();
});

test('an expected refusal cannot outrank elapsed time when the event loop did not deliver its timer', async () => {
  const records = [], times = [0n, 120001000000n];
  await expect(measurePhase('refused-create', () => { throw new C05ProbeError('C05_QUOTA_EXCEEDED'); }, records, () => times.shift()))
    .rejects.toHaveProperty('code', 'C05_RESOURCE_BUDGET');
  expect(records).toEqual([{ name: 'refused-create', elapsedMs: 120001,
    operationOutcome: 'C05_QUOTA_EXCEEDED', outcome: 'C05_RESOURCE_BUDGET' }]);
});

test('successful and refused phases both retain measured durations and safe outcomes', async () => {
  const records = [];
  expect(await measurePhase('success', async () => 1, records)).toBe(1);
  await expect(measurePhase('refusal', async () => { throw new C05ProbeError('C05_QUOTA_EXCEEDED'); }, records))
    .rejects.toHaveProperty('code', 'C05_QUOTA_EXCEEDED');
  expect(records.map(row => row.outcome)).toEqual(['completed', 'C05_QUOTA_EXCEEDED']);
  expect(records.every(row => Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0)).toBe(true);
});

test('abnormal leader exit kills its surviving native group and cannot settle before positive quiescence', async () => {
  const f = childFrame(); let release, settled = false, quiescent = false;
  f.groupProbe.mockImplementation(() => quiescent ? [] : [{ pid: 12346, state: 'S' }]);
  f.groupPause = () => new Promise(resolve => { release = resolve; });
  const result = runWorker({ id: 'baseline', artifactRoot: root, workspace: root, ...f });
  result.catch(() => { settled = true; });
  f.child.emit('close', 1, null);
  expect(f.killGroup).toHaveBeenCalledWith(-12345, 'SIGKILL');
  expect(settled).toBe(false); expect(fs.existsSync(root)).toBe(true);
  quiescent = true;
  release(); await Promise.resolve(); await Promise.resolve();
  // The first empty observation is insufficient; the second is required.
  expect(settled).toBe(false); release();
  await expect(result).rejects.toMatchObject({ code: 'C05_WORKER_REJECTED', groupQuiescent: true });
  expect(f.killGroup.mock.calls.every(call => call[0] === -12345)).toBe(true);
});

test('unknown group termination fails closed and cannot authorize workspace cleanup', async () => {
  const f = childFrame(); let now = 0;
  f.groupProbe.mockImplementation(() => { throw new Error('inaccessible process state'); });
  f.groupNow = () => now; f.groupPause = async () => { now += 2500; };
  const result = runWorker({ id: 'baseline', artifactRoot: root, workspace: root, ...f });
  f.child.emit('close', 1, null);
  await expect(result).rejects.toMatchObject({ groupQuiescent: false });
  expect(fs.existsSync(root)).toBe(true);
  const reportPath = path.join(root, 'incomplete.json'), owned = path.join(root, 'retain'); fs.mkdirSync(owned, { mode: 0o700 });
  const evidence = createEvidence([]), remove = jest.spyOn(fs, 'rmSync');
  expect(() => evidence.publish(owned, reportPath, {}, { retainRoot: true })).toThrow(expect.objectContaining({ code: 'C05_GROUP_UNCONFIRMED' }));
  expect(remove).not.toHaveBeenCalled(); expect(fs.existsSync(owned)).toBe(true);
  expect(JSON.parse(fs.readFileSync(reportPath, 'utf8'))).toMatchObject({ status: 'incomplete', cleanupComplete: false });
});

test('quiescence treats terminated zombies as non-consumers and never signals an unrelated group', async () => {
  const killGroup = jest.fn();
  expect(await settleOwnedGroup(12345, { groupProbe: () => [{ pid: 12346, state: 'Z' }],
    killGroup, groupPause: async () => {} })).toEqual({ hadLiveConsumers: false });
  expect(killGroup).not.toHaveBeenCalled();
  jest.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  expect(readOwnedGroup(12345)).toEqual([]);
});

test('a late expected orphan rejection cannot override the complete supervised case budget', async () => {
  const f = childFrame(), times = [0n, 600001000000n];
  f.groupProbe.mockReturnValueOnce([{ pid: 12346, state: 'S' }]).mockReturnValue([]);
  const result = runWorker({ id: 'supervisor-orphan', artifactRoot: root, workspace: root,
    ...f, supervisedNow: () => times.shift() });
  f.child.emit('close', 1, null);
  await expect(result).rejects.toMatchObject({ code: 'C05_RESOURCE_BUDGET', originalCode: 'C05_WORKER_REJECTED',
    groupQuiescent: true, orphanedConsumersTerminated: true, supervisedElapsedMs: 600001,
    measurements: { phase: { elapsedMs: 600001, outcome: 'C05_RESOURCE_BUDGET', operationOutcome: 'C05_WORKER_REJECTED' } } });
});

test.each(['live', 'inaccessible'])('a watchdog without leader close rejects boundedly when its group is %s', async mode => {
  jest.useFakeTimers(); const f = childFrame(); let now = 0, settled = false;
  f.groupProbe.mockImplementation(() => {
    if (mode === 'inaccessible') throw new Error('inaccessible');
    return [{ pid: 12345, state: 'D' }];
  });
  f.groupNow = () => now; f.groupPause = async () => { now += 2500; };
  const result = runWorker({ id: 'baseline', artifactRoot: root, workspace: root, ...f });
  result.catch(() => { settled = true; });
  jest.advanceTimersByTime(BUDGETS.caseMs);
  await expect(result).rejects.toMatchObject({ code: 'C05_CASE_TIMEOUT', groupQuiescent: false });
  expect(settled).toBe(true); expect(now).toBeLessThanOrEqual(7500);
  expect(fs.existsSync(root)).toBe(true);
  const signalCount = f.killGroup.mock.calls.length;
  f.child.emit('close', null, 'SIGKILL'); await Promise.resolve();
  expect(f.killGroup.mock.calls).toHaveLength(signalCount);
  const reportPath = path.join(root, 'retained.json'), evidence = createEvidence([]), unsafe = path.join(root, 'unconfirmed-workspace');
  fs.mkdirSync(unsafe, { mode: 0o700 });
  expect(() => evidence.publish(unsafe, reportPath, {}, { retainRoot: true }))
    .toThrow(expect.objectContaining({ code: 'C05_GROUP_UNCONFIRMED' }));
  expect(fs.existsSync(unsafe)).toBe(true);
  expect(JSON.parse(fs.readFileSync(reportPath, 'utf8')).status).toBe('incomplete');
});
