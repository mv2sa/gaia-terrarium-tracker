'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { gateEvidence, browserEvidenceCapture } = require('../scripts/local-ci/gate-evidence');
const { suiteTimingEnvelope } = require('../scripts/local-ci/jest-suite-timings');
let root, snapshot;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-evidence-'));
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
  snapshot = path.join(root, 'snapshot'); fs.mkdirSync(snapshot);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const details = () => ({ snapshot, runId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', candidate: { fingerprint: 'identity', environment: { SECRET: 'private' } },
  status: 'failed', startedAt: 1, endedAt: 2, results: [{ id: 'visual', status: 'fail', durationMs: 17 }] });
function write(name, text = 'fixture') { const file = path.join(snapshot, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; }
function nativeTimings() {
  const run = '.local-ci-tmp/node-coverage-Ab123';
  fs.chmodSync(write('.local-ci-tmp/gate-native-jest.json', JSON.stringify({ version: 1, directory: 'node-coverage-Ab123' })), 0o600);
  fs.chmodSync(write(`${run}/native-jest-outcomes.json`, JSON.stringify({ version: 1, testCases: [
    { testId: `jest:${'a'.repeat(64)}`, seed: '42', status: 'passed', incompleteIdentity: false }
  ] })), 0o600);
  const value = suiteTimingEnvelope({ version: 1, unit: 'ms',
    suites: [{ suiteId: `jest-suite:${'b'.repeat(64)}`, durationMs: 23 }],
    truncation: { observedSuites: 1, omittedSuites: 0, invalidIdentityCount: 0, invalidTimingCount: 0, duplicateIdentityCount: 0 } });
  const content = JSON.stringify(value);
  fs.chmodSync(write(`${run}/native-jest-suite-timings.json`, content), 0o600);
  fs.chmodSync(path.join(snapshot, '.local-ci-tmp'), 0o700);
  fs.chmodSync(path.join(snapshot, run), 0o700);
  return { value, content };
}
test('retains the exact bounded integrity diagnostic filename without admitting arbitrary scratch reports', () => {
  write('.local-ci-tmp/snapshot-integrity.json', '{"category":"dependencies","changes":[]}');
  write('.local-ci-tmp/private.json', 'private');
  const slot = gateEvidence(root).preserve(details());
  expect(JSON.parse(fs.readFileSync(path.join(slot, '.local-ci-tmp/snapshot-integrity.json'))).category).toBe('dependencies');
  expect(fs.existsSync(path.join(slot, '.local-ci-tmp/private.json'))).toBe(false);
});
test('retains only known artifacts and bounded identity/command summary, keeping two slots', () => {
  write('test-results/case/test-failed-1.png'); write('test-results/case/trace.zip'); write('test-results/case/error-context.md');
  write('test-results/case/private.key'); write('.env'); write('coverage/coverage-summary.json', '{}');
  write('.local-ci-tmp/gate-node-evidence/coverage-final.json', '{"node":true}');
  const store = gateEvidence(root), slot = store.preserve(details());
  const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json')));
  expect(summary.commands[0]).toMatchObject({ durationMs: 17 });
  expect(summary.candidate).toEqual({ fingerprint: 'identity' });
  expect(summary.artifacts).toHaveLength(5);
  expect(fs.existsSync(path.join(slot, 'test-results/case/private.key'))).toBe(false);
  expect(fs.statSync(path.join(slot, 'summary.json')).mode & 0o777).toBe(0o600);
  store.preserve({ ...details(), status: 'passed' }); store.preserve(details());
  expect(fs.readdirSync(path.dirname(slot)).sort()).toEqual(['last-failure', 'last-success']);
});
test.each(['link', 'parent-link', 'byte-limit', 'entry-limit'])('rejects unsafe/unbounded evidence: %s', kind => {
  const file = write('test-results/case/trace.zip');
  if (kind === 'link') { fs.unlinkSync(file); fs.symlinkSync(path.join(root, '.git/config'), file); }
  if (kind === 'parent-link') { fs.renameSync(path.join(snapshot, 'test-results'), path.join(snapshot, 'other')); fs.symlinkSync('other', path.join(snapshot, 'test-results')); }
  const limits = { entries: kind === 'entry-limit' ? 1 : 100, bytes: kind === 'byte-limit' ? 1 : 1000, summary: 10000 };
  expect(() => gateEvidence(root, limits).preserve(details())).toThrow('Gate evidence retention failed');
  expect(fs.existsSync(path.join(root, '.git/ex02-gate-evidence/last-success'))).toBe(false);
});
test('interrupted run progress survives and retention-failure fallback summary requires no artifact access', () => {
  write('.local-ci-tmp/gate-progress.json', JSON.stringify(details().results));
  const store = gateEvidence(root), slot = store.preserve({ ...details(), results: [] });
  expect(JSON.parse(fs.readFileSync(path.join(slot, 'summary.json'))).commands).toHaveLength(1);
  store.preserve({ ...details(), snapshot: undefined, retentionFailed: true });
  expect(JSON.parse(fs.readFileSync(path.join(slot, 'summary.json')))).toMatchObject({ retentionFailed: true, artifacts: [] });
});

test('failed Node policy preserves only exact fresh map filenames, not arbitrary scratch contents', () => {
  write('.local-ci-tmp/node-coverage-Ab123/coverage-final.json', '{}');
  write('.local-ci-tmp/node-coverage-Ab123/node-policy.json', '{"pass":false}');
  write('.local-ci-tmp/node-coverage-Ab123/private.json', 'secret');
  write('.local-ci-tmp/home/private.key', 'secret');
  const slot = gateEvidence(root).preserve(details());
  expect(JSON.parse(fs.readFileSync(path.join(slot, 'summary.json'))).artifacts).toHaveLength(2);
  expect(fs.existsSync(path.join(slot, '.local-ci-tmp/home'))).toBe(false);
});

test.each(['passed', 'failed'])('retains sanitized native Jest timings in the %s evidence slot', status => {
  const { value, content } = nativeTimings();
  const slot = gateEvidence(root).preserve({ ...details(), status });
  fs.rmSync(snapshot, { recursive: true });
  const retainedPath = path.join(slot, 'node-suite-timings.json');
  expect(JSON.parse(fs.readFileSync(retainedPath, 'utf8'))).toEqual(value);
  const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json'), 'utf8'));
  expect(summary.artifacts).toContainEqual({ path: 'node-suite-timings.json', bytes: Buffer.byteLength(content),
    sha256: require('crypto').createHash('sha256').update(content).digest('hex') });
  expect(fs.readFileSync(retainedPath, 'utf8')).not.toMatch(/snapshot|private|\/home|secret|\/tmp\//);
});

test.each([
  ['missing', () => fs.unlinkSync(path.join(snapshot, '.local-ci-tmp/node-coverage-Ab123/native-jest-suite-timings.json'))],
  ['oversized', () => write('.local-ci-tmp/node-coverage-Ab123/native-jest-suite-timings.json', ' '.repeat(32769))],
  ['malformed', () => write('.local-ci-tmp/node-coverage-Ab123/native-jest-suite-timings.json', '{"private":true}')],
  ['extra-key', () => write('.local-ci-tmp/node-coverage-Ab123/native-jest-suite-timings.json', '{"version":1,"source":"native-jest-report.json","timings":{},"private":true}')],
  ['public-mode', () => fs.chmodSync(path.join(snapshot, '.local-ci-tmp/node-coverage-Ab123/native-jest-suite-timings.json'), 0o644)],
  ['symlink', () => {
    const file = path.join(snapshot, '.local-ci-tmp/node-coverage-Ab123/native-jest-suite-timings.json');
    fs.unlinkSync(file); fs.symlinkSync(path.join(root, '.git/config'), file);
  }]
])('optional timings %s never prevent core evidence retention', (_kind, mutate) => {
  nativeTimings();
  mutate();
  const slot = gateEvidence(root).preserve(details());
  const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json'), 'utf8'));
  expect(summary.commands).toHaveLength(1);
  expect(summary.artifacts.some(artifact => artifact.path === 'node-suite-timings.json')).toBe(false);
  expect(fs.existsSync(path.join(slot, '.local-ci-tmp/gate-native-jest.json'))).toBe(false);
});

test('timing-only capacity exhaustion omits timings without failing core evidence', () => {
  nativeTimings();
  const limits = { entries: 4096, bytes: 200, summary: 1024 * 1024 };
  const slot = gateEvidence(root, limits).preserve(details());
  expect(JSON.parse(fs.readFileSync(path.join(slot, 'summary.json'))).artifacts).toEqual([]);
});
test('optional timings do not consume core traversal entries at the exact entry ceiling', () => {
  nativeTimings();
  const evidence = gateEvidence(root, { entries: 8, bytes: 1024 * 1024, summary: 1024 * 1024 });
  const slot = evidence.preserve(details());
  const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json')));
  expect(summary.entries).toBe(8);
  expect(summary.retentionFailed).toBe(false);
  expect(summary.artifacts.some(artifact => artifact.path === 'node-suite-timings.json')).toBe(false);
  expect(evidence.getLedger().getEntries()).toEqual(expect.arrayContaining([
    expect.objectContaining({ testId: `jest:${'a'.repeat(64)}`, status: 'passed' })
  ]));
});

test('unsafe recurrence sidecar does not affect core artifact retention or its entry budget', () => {
  const file = write('.local-ci-tmp/node-coverage-Ab123/native-jest-recurrence.json');
  fs.unlinkSync(file);
  fs.symlinkSync('/nonexistent', file);
  const slot = gateEvidence(root, { entries: 7, bytes: 1024, summary: 1024 * 1024 }).preserve(details());
  const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json'), 'utf8'));
  expect(summary).toMatchObject({ entries: 7, retentionFailed: false, artifacts: [] });
});

test.each(['substitute-and-fail', 'foreign-existing'])('optional output preserves %s ownership', kind => {
  nativeTimings();
  let replacement;
  const originalOpen = fs.openSync, originalWrite = fs.writeSync;
  const writeForeign = file => {
    const descriptor = originalOpen(file, 'wx', 0o600);
    try { originalWrite(descriptor, Buffer.from('foreign contents')); }
    finally { fs.closeSync(descriptor); }
  };
  let ownedDescriptor, substituted = false;
  const openSpy = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
    if (typeof file === 'string' && file.endsWith('/node-suite-timings.json')) {
      replacement = file;
      if (kind === 'foreign-existing') writeForeign(file);
      ownedDescriptor = originalOpen(file, flags, ...args);
      return ownedDescriptor;
    }
    return originalOpen(file, flags, ...args);
  });
  const writeSpy = jest.spyOn(fs, 'writeSync').mockImplementation((fd, ...args) => {
    if (fd === ownedDescriptor && kind === 'substitute-and-fail' && !substituted) {
      substituted = true;
      fs.unlinkSync(replacement);
      writeForeign(replacement);
      throw new Error('Owned output write failed after substitution.');
    }
    return originalWrite(fd, ...args);
  });
  let slot;
  try { slot = gateEvidence(root).preserve(details()); }
  finally { writeSpy.mockRestore(); openSpy.mockRestore(); }
  expect(fs.readFileSync(path.join(slot, 'node-suite-timings.json'), 'utf8')).toBe('foreign contents');
  const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json')));
  expect(summary.artifacts.some(artifact => artifact.path === 'node-suite-timings.json')).toBe(false);
  expect(summary.retentionFailed).toBe(false);
});

test.each(['wrong-owner', 'short-read', 'zero-write'])('optional %s timing failure preserves original case evidence', kind => {
  nativeTimings();
  const timingFile = path.join(snapshot, '.local-ci-tmp/node-coverage-Ab123/native-jest-suite-timings.json');
  let spy;
  if (kind === 'wrong-owner') {
    const lstat = fs.lstatSync;
    spy = jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
      const stat = lstat(file, ...args);
      if (file === timingFile) stat.uid = process.getuid() + 1;
      return stat;
    });
  } else if (kind === 'short-read') {
    const read = fs.readSync;
    spy = jest.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length, position) =>
      read(fd, buffer, offset, Math.min(length, 5), position));
  } else {
    const write = fs.writeSync;
    spy = jest.spyOn(fs, 'writeSync').mockImplementation((fd, ...args) => {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      return target.endsWith('/node-suite-timings.json') ? 0 : write(fd, ...args);
    });
  }
  let slot;
  try { slot = gateEvidence(root).preserve(details()); }
  finally { spy.mockRestore(); }
  const summary = JSON.parse(fs.readFileSync(path.join(slot, 'summary.json')));
  expect(summary.commands).toHaveLength(1);
  expect(summary.retentionFailed).toBe(false);
  expect(summary.artifacts.some(artifact => artifact.path === 'node-suite-timings.json')).toBe(false);
  expect(fs.existsSync(path.join(slot, 'node-suite-timings.json'))).toBe(false);
});

test('partial writes retain one complete canonical timing envelope', () => {
  const { value } = nativeTimings();
  const write = fs.writeSync;
  const spy = jest.spyOn(fs, 'writeSync').mockImplementation((fd, buffer, offset, length, position) =>
    write(fd, buffer, offset, Math.min(length, 7), position));
  let slot;
  try { slot = gateEvidence(root).preserve(details()); }
  finally { spy.mockRestore(); }
  expect(JSON.parse(fs.readFileSync(path.join(slot, 'node-suite-timings.json')))).toEqual(value);
});

test.each([
  ['browser', 'test-arcadia-browser', 'test-evergreen-browser'],
  ['visual', 'test-visual', 'test-settings-visual']
])('%s capture isolates live sibling artifacts without relaxing the shared byte budget', (_kind, first, second) => {
  write('.local-ci-tmp/gate-progress.json', '[]');
  write('test-results/from-smoke/trace.zip', 'other');
  write(`test-results/${first}/same/trace.zip`, 'one');
  write(`test-results/${first}/same/private.key`, 'not evidence');
  const sibling = write(`test-results/${second}/same/trace.zip`, 'two');
  fs.symlinkSync(sibling, `${sibling}.link`);
  const capture = browserEvidenceCapture(snapshot, { entries: 100, bytes: 5 });
  expect(capture(first).artifacts.map(item => item.path)).toEqual(['test-results/same/trace.zip']);
  const saved = path.join(snapshot, '.local-ci-tmp/gate-browser-evidence', first, 'test-results/same/trace.zip');
  expect(fs.readFileSync(saved, 'utf8')).toBe('one');
  expect(() => capture(second)).toThrow('byte-limit');
  expect(() => browserEvidenceCapture(snapshot)(second)).toThrow('unsafe-artifact');
  expect(fs.readFileSync(saved, 'utf8')).toBe('one');
});

test.each(['bytes', 'entries'])('per-command capture shares its %s budget across invocations', metric => {
  fs.mkdirSync(path.join(snapshot, '.local-ci-tmp'));
  write('test-results/trace.zip', '1234');
  const limits = { entries: metric === 'entries' ? 5 : 100, bytes: metric === 'bytes' ? 7 : 100, summary: 10000 };
  const capture = browserEvidenceCapture(snapshot, limits);
  capture('first');
  expect(() => capture('second')).toThrow(metric === 'bytes' ? 'byte-limit' : 'entry-limit');
  expect(fs.readFileSync(path.join(snapshot, '.local-ci-tmp/gate-browser-evidence/first/test-results/trace.zip'), 'utf8')).toBe('1234');
  expect(fs.existsSync(path.join(snapshot, '.local-ci-tmp/gate-browser-evidence/second'))).toBe(false);
});

test('command capture rejects unsafe links and IDs, and final retention still bounds all evidence together', () => {
  fs.mkdirSync(path.join(snapshot, '.local-ci-tmp'));
  const file = write('test-results/trace.zip', '1234');
  const capture = browserEvidenceCapture(snapshot);
  expect(() => capture('../escape')).toThrow('browser-command-id');
  capture('first');
  expect(() => capture('first')).toThrow('browser-command-id');
  expect(() => gateEvidence(root, { entries: 100, bytes: 7, summary: 10000 }).preserve(details())).toThrow('byte-limit');
  fs.unlinkSync(file); fs.symlinkSync(path.join(root, '.git/config'), file);
  expect(() => capture('unsafe')).toThrow('unsafe-artifact');
});
