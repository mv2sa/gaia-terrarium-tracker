'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { createWeeklySpool } = require('../lib/report-executor/weekly-spool');
const { createReportLatestStore } = require('../lib/report-latest-store');

test('a restarted sweep reaps a killed publisher’s worker files even when the due archive already exists', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-worker-recovery-'));
  const notesDir = path.join(root, 'notes');
  const scope = { id: 'fern', kind: 'enclosure' };
  const now = Date.parse('2026-12-05T05:00:00Z');
  const env = { ...process.env, TMPDIR: root };
  const script = require.resolve('./helpers/weekly-report-crash-publisher');
  const args = (action, instant) => [script, root, action, String(instant)];
  const archive = path.join(notesDir, scope.id, '.keeper-reports');
  let child, done;
  try {
    fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ terrariums: [{ id: scope.id, name: 'Fern', has_sensors: false }] }));
    fs.writeFileSync(path.join(notesDir, scope.id, 'enclosure_baseline.json'), JSON.stringify({ residents: [], enclosure: { name: 'Fern' } }));
    fs.writeFileSync(path.join(archive, 'latest.json'), 'manual slot', { mode: 0o600 });
    expect(spawnSync(process.execPath, args('publish', now), { env }).status).toBe(0);
    child = spawn(process.execPath, args('hold', now + 1), { env, stdio: ['pipe', 'pipe', 'inherit'] });
    done = once(child, 'exit');
    const staged = await Promise.race([once(child.stdout, 'data').then(([chunk]) => String(chunk).trim()),
      done.then(() => { throw new Error('Publisher exited before staging'); })]);
    expect(JSON.parse(fs.readFileSync(path.join(staged, 'wire.json'))).report.weekly.saturday).toBe('2026-12-05');
    expect(fs.readFileSync(path.join(staged, 'artifact.bin'))).toEqual(fs.readFileSync(path.join(archive, '.weekly-publication.tmp')));
    expect(spawnSync(process.execPath, args('sweep', now + 2), { env }).status).toBe(0);
    expect(fs.existsSync(path.join(staged, 'wire.json'))).toBe(true);
    expect(fs.existsSync(path.join(archive, '.weekly-publication.tmp'))).toBe(true);
    child.kill('SIGKILL');
    await done;
    expect(spawnSync(process.execPath, args('sweep', now + 3), { env }).status).toBe(0);
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(path.join(archive, '.weekly-publication.tmp'))).toBe(false);
    const expired = createReportLatestStore({ fs, path, notesDir, nowMs: () => now + 85 * 86400000 });
    expect(expired.listWeekly(scope, { prune: true })).toEqual([]);
    expect(fs.readFileSync(path.join(archive, 'latest.json'), 'utf8')).toBe('manual slot');
  } finally {
    if (child && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    if (done) await done;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test('weekly job collection preserves unrelated files and other installations and collects a partial V10 snapshot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-spool-ownership-'));
  try {
    const configure = installation => createWeeklySpool({ fs, path, tmpdir: root, notesDir: path.join(root, installation) });
    const owner = configure('one');
    const job = owner.allocate('job-123-0123456789abcdef');
    const snapshot = path.join(job.jobDir, 'sensor-authority-v10-snapshot-Abc123');
    fs.mkdirSync(snapshot, { mode: 0o700 });
    fs.writeFileSync(path.join(snapshot, 'authority.db'), 'partial snapshot', { mode: 0o600 });
    const sentinel = path.join(root, 'protected');
    fs.writeFileSync(sentinel, 'preserve', { mode: 0o600 });
    fs.linkSync(sentinel, path.join(job.jobDir, 'wire.json'));
    fs.symlinkSync(sentinel, path.join(job.jobDir, 'artifact.bin'));
    configure('two').sweep();
    owner.sweep();
    expect(fs.existsSync(snapshot)).toBe(true);
    job.release();
    expect(fs.existsSync(snapshot)).toBe(false);
    expect(fs.lstatSync(path.join(job.jobDir, 'artifact.bin')).isSymbolicLink()).toBe(true);
    expect(fs.statSync(sentinel).nlink).toBe(2);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('preserve');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a child that outlives its supervisor keeps the job until its inherited descriptor closes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-worker-lease-'));
  const spool = createWeeklySpool({ fs, path, tmpdir: root, notesDir: root });
  const job = spool.allocate('job-456-fedcba9876543210');
  const wire = path.join(job.jobDir, 'wire.json');
  fs.writeFileSync(wire, 'partial wire output', { mode: 0o600 });
  const child = spawn(process.execPath, ['-e', "process.stdout.write('ready'); process.stdin.resume()"],
    { stdio: ['pipe', 'pipe', 'ignore', job.fd] });
  const exited = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    fs.closeSync(job.fd); // The parent process's copy closes on exit.
    spool.sweep();
    expect(fs.readFileSync(wire, 'utf8')).toBe('partial wire output');
    child.stdin.end();
    await exited;
    spool.sweep();
    expect(fs.existsSync(job.jobDir)).toBe(false);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exited;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
