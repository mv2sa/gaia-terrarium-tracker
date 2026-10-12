'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { gateEvidence, browserEvidenceCapture } = require('../scripts/local-ci/gate-evidence');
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
