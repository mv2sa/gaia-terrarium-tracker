'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const createTempDirCleanup = require('./temp-dir-cleanup');
const {
  inspectArchiveDestinationReadOnly: archive,
  inspectRawCameraDestReadOnly: camera,
  inspectActiveRestoreAnchorsReadOnly: restore,
  inspectScheduleAndDeliveryAnchorsReadOnly: schedule
} = require('../lib/backup-retention-inventory');

const cleanup = createTempDirCleanup(fs, { restoreWritable: true });
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = 'a'.repeat(32);
const D = 'b'.repeat(32);
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
let root;

function write(file, data) {
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
}
function directory(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}
function archivePoint(dir, id = A, scheduled = false) {
  const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
  write(path.join(dir, `${prefix}-${id}.zip`), 'zip');
  write(path.join(dir, `${prefix}-${id}.receipt.json`), {
    version: 1, attempt_id: id, destination: { id: 'dest' },
    source: { sha256: 'c'.repeat(64), bytes: 3, archive_version: 2, job_id: 'job' },
    verification: { outcome: 'verified', verified_at: '2025-01-01T00:00:00.000Z' },
    ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: A } : {})
  });
}
function cameraPoint(dir, id, indexed = false) {
  const point = path.join(dir, `point-${id}`);
  fs.mkdirSync(point, { mode: 0o700 });
  fs.mkdirSync(path.join(point, 'frames'), { mode: 0o700 });
  const manifest = JSON.stringify({ run_id: id });
  write(path.join(point, 'expected.json'), manifest);
  const index = JSON.stringify({ version: 1, run_id: id });
  if (indexed) write(path.join(point, 'source-index.json'), index);
  write(path.join(dir, `receipt-${id}.json`), {
    run_id: id, status: indexed ? 'VERIFIED_RAW_CAMERA_POINT' : 'VERIFIED_AS_FOUND',
    manifest_sha256: hash(manifest), inventory_ns: 1735689600000000000,
    files: 1, bytes: 3, published_seq: indexed ? 2 : 1,
    published_ns: 1735689600000000000,
    ...(indexed ? { source_index_sha256: hash(index) } : {})
  });
  return point;
}
const inspectArchive = (dir, extra = {}) => archive({
  destination: { id: 'dest', root: dir }, allowReadOnlyRoot: true, ...extra
});
const inspectCamera = (dir, extra = {}) => camera({ destRoot: dir, scopeId: 'camera', ...extra });
function restorePermissions(dir) {
  if (!fs.existsSync(dir)) return;
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink()) return;
  fs.chmodSync(dir, stat.isDirectory() ? 0o700 : 0o600);
  if (stat.isDirectory()) for (const leaf of fs.readdirSync(dir)) restorePermissions(path.join(dir, leaf));
}
beforeEach(() => { root = cleanup.trackTempDir(path.join(os.tmpdir(), 'retention-inventory-')); });
afterEach(() => { restorePermissions(root); cleanup.cleanupTempDirs(); });

function guardFs() {
  const attempts = jest.fn();
  const forbidden = new Set(['writeFileSync', 'appendFileSync', 'unlinkSync', 'rmSync', 'rmdirSync',
    'mkdirSync', 'renameSync', 'linkSync', 'symlinkSync', 'chmodSync', 'chownSync', 'truncateSync',
    'ftruncateSync', 'utimesSync', 'copyFileSync']);
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT |
    fs.constants.O_TRUNC | fs.constants.O_APPEND;
  const guarded = new Proxy(fs, { get(target, key) {
    if (forbidden.has(key)) return (...args) => { attempts(key, ...args); throw new Error('write forbidden'); };
    if (key === 'openSync') return (file, flags, ...args) => {
      if (typeof flags !== 'number' || (flags & writeFlags)) {
        attempts(key, file, flags); throw new Error('write forbidden');
      }
      return fs.openSync(file, flags, ...args);
    };
    return target[key];
  } });
  return { guarded, attempts };
}
function snapshot(dir) {
  const entries = {};
  function visit(file) {
    const st = fs.lstatSync(file, { bigint: true });
    entries[path.relative(dir, file)] = [String(st.ino), String(st.mtimeNs), String(st.mode), String(st.size)];
    if (st.isDirectory()) for (const leaf of fs.readdirSync(file)) visit(path.join(file, leaf));
  }
  visit(dir);
  return entries;
}
function readOnly(dir) {
  const stat = fs.lstatSync(dir);
  if (stat.isDirectory()) {
    for (const leaf of fs.readdirSync(dir)) readOnly(path.join(dir, leaf));
    fs.chmodSync(dir, 0o500);
  } else fs.chmodSync(dir, 0o400);
}

describe('read-only inventory', () => {
  test('inspects real read-only archive and hardlinked camera trees without any writes', () => {
    const archives = directory('archives'), cameras = directory('cameras'), staging = directory('restore');
    archivePoint(archives); archivePoint(archives, B, true);
    write(path.join(archives, '.retention-pins.json'), { version: 1, pinned_point_ids: [A] });
    const first = cameraPoint(cameras, C), second = cameraPoint(cameras, D, true);
    write(path.join(first, 'frames', 'frame.jpg'), 'frame');
    fs.linkSync(path.join(first, 'frames', 'frame.jpg'), path.join(second, 'frames', 'frame.jpg'));
    write(path.join(cameras, '.c13-backup.lock'), '');
    write(path.join(staging, `restore-job-${A}.json`), { id: 'job', status: 'running', sha256: 'a'.repeat(64) });
    [archives, cameras, staging].forEach(readOnly);
    const before = snapshot(root);
    const { guarded, attempts } = guardFs();
    const a = inspectArchive(archives, { fs: guarded });
    const c = inspectCamera(cameras, { fs: guarded });
    const r = restore({ restoreStagingDir: staging, fs: guarded });
    expect(a.status).toBe('ok');
    expect(a.points.map(p => p.source_kind).sort()).toEqual(['manual_delivery', 'scheduled_cycle']);
    expect(a.pinned_ids).toEqual([A]);
    expect(c.status).toBe('ok');
    expect(c.points).toHaveLength(2);
    const stat = fs.statSync(path.join(first, 'frames', 'frame.jpg'), { bigint: true });
    const key = `${stat.dev}:${stat.ino}`;
    expect(c.inode_sizes.get(key)).toBe(5);
    expect(c.points.every(p => p.inode_keys.includes(key))).toBe(true);
    expect(r.appAnchors).toEqual(['job', 'a'.repeat(64)]);
    expect(attempts).not.toHaveBeenCalled();
    expect(snapshot(root)).toEqual(before);
  });
  test('empty and unavailable destinations', () => {
    const dir = directory('empty');
    expect(inspectArchive(dir).status).toBe('empty');
    expect(inspectArchive(path.join(root, 'missing')).status).toBe('destination_unavailable');
    expect(inspectCamera(null).status).toBe('not_configured');
    expect(inspectCamera(dir).status).toBe('empty');
  });
  test.each(['{"version":1,"version":1,"pinned_point_ids":[]}',
    '{"version":2,"pinned_point_ids":[]}', '{"version":1,"pinned_point_ids":["x","x"]}',
    '{"version":1,"pinned_point_ids":"bad"}'])('corrupt pins fail closed %#', content => {
    const dir = directory('pins');
    write(path.join(dir, '.retention-pins.json'), content);
    expect(inspectArchive(dir).status).toBe('pins_unreadable');
    expect(inspectCamera(dir).status).toBe('pins_unreadable');
  });
  test.each([
    ['orphan zip', dir => write(path.join(dir, `backup-delivery-${A}.zip`), 'zip'), 'corrupt_artifact'],
    ['orphan receipt', dir => write(path.join(dir, `backup-delivery-${A}.receipt.json`), '{}'), 'corrupt_artifact'],
    ['temporary', dir => write(path.join(dir, 'backup-delivery-a.tmp'), ''), 'incomplete_artifact'],
    ['unexpected', dir => write(path.join(dir, 'other'), ''), 'unexpected_entry'],
    ['size', dir => { archivePoint(dir); write(path.join(dir, `backup-delivery-${A}.zip`), 'long'); }, 'corrupt_artifact'],
    ['destination', dir => { archivePoint(dir); const f = path.join(dir, `backup-delivery-${A}.receipt.json`); const v = JSON.parse(fs.readFileSync(f)); v.destination.id = 'wrong'; write(f, v); }, 'corrupt_artifact'],
    ['bad json', dir => { archivePoint(dir); write(path.join(dir, `backup-delivery-${A}.receipt.json`), '{'); }, 'corrupt_artifact'],
    ['duplicate json', dir => { archivePoint(dir); write(path.join(dir, `backup-delivery-${A}.receipt.json`), '{"version":1,"version":1}'); }, 'corrupt_artifact'],
    ['symlink zip', dir => { archivePoint(dir); const f = path.join(dir, `backup-delivery-${A}.zip`); fs.unlinkSync(f); fs.symlinkSync('missing', f); }, 'corrupt_artifact'],
    ['symlink receipt', dir => { archivePoint(dir); const f = path.join(dir, `backup-delivery-${A}.receipt.json`); fs.unlinkSync(f); fs.symlinkSync('missing', f); }, 'corrupt_artifact'],
    ['public file', dir => { archivePoint(dir); fs.chmodSync(path.join(dir, `backup-delivery-${A}.zip`), 0o644); }, 'corrupt_artifact']
  ])('archive %s is unverified', (_, setup, reason) => {
    const dir = directory('archive');
    setup(dir);
    expect(inspectArchive(dir).unverified_entries).toEqual([expect.objectContaining({ reason })]);
  });
  test.each(['assertPlacement', 'close'])('custom destination %s failure is inventory_unreadable', method => {
    const dir = directory('archive');
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const session = { fd, assertPlacement: jest.fn(), close: () => fs.closeSync(fd) };
    if (method === 'close') session.close = () => { fs.closeSync(fd); throw new Error('close'); };
    else session.assertPlacement = () => { throw new Error('placement'); };
    expect(inspectArchive(dir, { openDestination: () => session }).status).toBe('inventory_unreadable');
  });
  test.each([
    ['pending staging', dir => fs.mkdirSync(path.join(dir, `pending-${C}`)), 'pending_staging_present'],
    ['pending receipt', dir => write(path.join(dir, `pending-receipt-${C}.json`), ''), 'incomplete_publication'],
    ['unexpected', dir => write(path.join(dir, 'other'), ''), 'unexpected_entry'],
    ['manifest', dir => { const p = cameraPoint(dir, C); write(path.join(p, 'expected.json'), '{}'); }, 'corrupt_point'],
    ['index', dir => { const p = cameraPoint(dir, C, true); write(path.join(p, 'source-index.json'), '{}'); }, 'corrupt_point'],
    ['missing directory', dir => { cameraPoint(dir, C); fs.rmSync(path.join(dir, `point-${C}`), { recursive: true }); }, 'corrupt_point'],
    ['symlink', dir => { const p = cameraPoint(dir, C); fs.symlinkSync('missing', path.join(p, 'frames', 'bad')); }, 'corrupt_point']
  ])('camera %s is unverified', (_, setup, reason) => {
    const dir = directory('camera');
    setup(dir);
    expect(inspectCamera(dir).unverified_entries).toEqual([expect.objectContaining({ reason })]);
  });
  test('camera entry limit fails closed', () => {
    const dir = directory('camera');
    cameraPoint(dir, C);
    expect(inspectCamera(dir, { maxEntries: 0 }).status).toBe('inventory_budget_exceeded');
  });
});

describe('restore anchors', () => {
  test('absent directories are empty', () => {
    expect(restore({ restoreStagingDir: path.join(root, 'missing'), cameraScratchDirs: [path.join(root, 'absent')] }))
      .toMatchObject({ ok: true, appAnchors: [], cameraAnchors: [] });
  });
  test('active, locked and recovery jobs are retained, completed unlocked jobs ignored', () => {
    const dir = directory('staging');
    write(path.join(dir, 'restore.lock'), { jobId: 'locked' });
    for (const job of [
      { id: 'active', status: 'running', sha256: 'a'.repeat(64), archiveSha256: 'b'.repeat(64), sourceJobId: 'source', attemptId: 'attempt' },
      { id: 'locked', status: 'applied', sha256: 'a'.repeat(64) }, { id: 'recover', status: 'aborted', recoveryAbortRequired: true, sha256: 'a'.repeat(64) },
      { id: 'done', status: 'applied' }, { id: 'aborted', status: 'aborted' }
    ].entries()) write(path.join(dir, `restore-job-${job[0]}.json`), job[1]);
    expect(restore({ restoreStagingDir: dir }).appAnchors)
      .toEqual(expect.arrayContaining(['active', 'a'.repeat(64), 'b'.repeat(64), 'source', 'attempt', 'locked', 'recover']));
    expect(restore({ restoreStagingDir: dir }).appAnchors).not.toContain('done');
  });
  test.each(['restore.lock', `restore-job-${A}.json`])('corrupt %s fails closed', leaf => {
    const dir = directory('staging');
    write(path.join(dir, leaf), '{');
    expect(restore({ restoreStagingDir: dir })).toMatchObject({ ok: false, appFailClosedReason: 'active_restore_state_unreadable' });
  });
  test.each(['absent', 'incomplete', 'locked', 'completed'])('camera journal %s', state => {
    const dir = directory('scratch');
    write(path.join(dir, 'restore-receipt.json'), { run_id: C, manifest_sha256: 'a'.repeat(64) });
    if (state !== 'absent') write(path.join(dir, 'merge-journal.json'), { status: state === 'incomplete' ? 'running' : 'completed' });
    if (state === 'locked') write(path.join(dir, '.c14-restore.lock'), '');
    expect(restore({ cameraScratchDirs: [dir] }).cameraAnchors)
      .toEqual(state === 'completed' ? [] : [C, 'a'.repeat(64)]);
  });
  test.each(['restore-receipt.json', 'merge-journal.json'])('corrupt camera %s fails closed', leaf => {
    const dir = directory('scratch');
    write(path.join(dir, leaf), '{');
    expect(restore({ cameraScratchDirs: [dir] })).toMatchObject({ ok: false, cameraFailClosedReason: 'active_restore_state_unreadable' });
  });
});

describe('schedule and delivery anchors', () => {
  test('omitted and null ports are healthy', () => {
    for (const args of [{}, { destinationJournal: null, inspectScheduleStatus: null }]) {
      expect(schedule(args)).toMatchObject({ destinationJournalUnavailable: false, scheduleUnavailable: false,
        deliveryAnchors: [], scheduleAppAnchors: [], scheduleCameraAnchors: [] });
    }
  });
  test('collects pending and active anchors and latest IDs', () => {
    const result = schedule({
      destinationJournal: { status: () => ({}), listPending: () => [{ attemptId: 'attempt', sourceSha256: 'sha', sourceJobId: 'job' }] },
      inspectScheduleStatus: () => ({ active_run: { attempt_id: 'a', cycle_id: 'cycle',
        track1: { attempt_id: 'a1' }, track2: { run_id: 'run' } },
      latest_verified_cycle: { attempt_id: 'latest', track1: { destination_id: 'dest' }, track2: { run_id: 'latest-run' } } })
    });
    expect(result).toMatchObject({ deliveryAnchors: ['attempt', 'sha', 'job'], scheduleAppAnchors: ['a', 'cycle', 'a1'],
      scheduleCameraAnchors: ['cycle', 'run'], latestScheduledAttemptId: 'latest',
      latestScheduledDestinationId: 'dest', latestScheduledRunId: 'latest-run' });
  });
  test.each([{ blocked: true }, { unavailable: true }, { state: 'blocked' }, { state: 'unavailable' }])(
    'destination failure %#', status => {
      expect(schedule({ destinationJournal: { status: () => status, listPending: () => [] } }).destinationJournalUnavailable).toBe(true);
    }
  );
  test('throwing and malformed journal fail closed', () => {
    expect(schedule({ destinationJournal: { status: () => { throw new Error('bad'); } } }).destinationJournalUnavailable).toBe(true);
    expect(schedule({ destinationJournal: { status: () => ({}), listPending: () => null } }).destinationJournalUnavailable).toBe(true);
  });
  test.each([{ state: 'journal-unavailable' }, { state: 'reconciliation-required' }, { reconciliation_latched: true }, null])(
    'schedule failure %#', status => {
      expect(schedule({ inspectScheduleStatus: () => status }).scheduleUnavailable).toBe(true);
    }
  );
  test('throwing schedule fails closed', () => {
    expect(schedule({ inspectScheduleStatus: () => { throw new Error('bad'); } }).scheduleUnavailable).toBe(true);
  });
});

function fsOverrides(overrides) {
  return new Proxy(fs, { get(target, key) { return Object.hasOwn(overrides, key) ? overrides[key] : target[key]; } });
}
function changedStat(stat, changes) {
  const result = Object.create(stat);
  for (const [key, value] of Object.entries(changes)) Object.defineProperty(result, key, { value });
  return result;
}

describe('injected filesystem faults and defensive parsing', () => {
  test.each(['realpath', 'stat'])('root placement rejects mismatched %s', fault => {
    const dir = directory('camera');
    const fake = fsOverrides(fault === 'realpath' ? {
      realpathSync: () => '/mismatched'
    } : {
      lstatSync: (...args) => changedStat(fs.lstatSync(...args), { ino: 0n })
    });
    expect(inspectCamera(dir, { fs: fake }).status).toBe('inventory_unreadable');
  });
  test('root close errors fail closed after closing the descriptors', () => {
    const dir = directory('camera');
    const fake = fsOverrides({ closeSync: fd => { fs.closeSync(fd); throw new Error('close'); } });
    expect(inspectCamera(dir, { fs: fake }).status).toBe('inventory_unreadable');
  });
  test('default destination opener rejects an incomplete destination configuration', () => {
    expect(archive({ destination: { id: 'dest', root }, allowReadOnlyRoot: false }).status)
      .toBe('destination_unavailable');
  });
  test('private receipt rejects excessive size and hard links', () => {
    const dir = directory('archive');
    archivePoint(dir);
    const receipt = path.join(dir, `backup-delivery-${A}.receipt.json`);
    fs.truncateSync(receipt, 65537);
    expect(inspectArchive(dir).unverified_entries[0].reason).toBe('corrupt_artifact');
    fs.unlinkSync(receipt);
    write(receipt, '{}');
    fs.linkSync(receipt, path.join(root, 'second-link'));
    expect(inspectArchive(dir).unverified_entries[0].reason).toBe('corrupt_artifact');
  });
  test.each(['short', 'changed-fstat', 'changed-lstat'])('private read rejects %s', fault => {
    const dir = directory('archive');
    archivePoint(dir);
    let hasRead = false;
    const fake = fsOverrides({
      readSync: (...args) => {
        if (fault === 'short') return 0;
        const n = fs.readSync(...args); hasRead = true; return n;
      },
      fstatSync: (...args) => {
        const stat = fs.fstatSync(...args);
        return hasRead && fault === 'changed-fstat' ? changedStat(stat, { size: stat.size + 1n }) : stat;
      },
      lstatSync: (...args) => {
        const stat = fs.lstatSync(...args);
        return hasRead && fault === 'changed-lstat' ? changedStat(stat, { size: stat.size + 1n }) : stat;
      }
    });
    expect(inspectArchive(dir, { fs: fake }).unverified_entries[0].reason).toBe('corrupt_artifact');
  });
  test.each([
    '"abc', '{1:2}', '{"a" 1}', '{"a":1,}', '{"a":1', '[1,]', '[1',
    'undefined', '{} extra', '{"a":"x\\"y"}', '{"a":[]}'
  ])('strict JSON rejects invalid pins document %s', text => {
    const dir = directory('pins');
    write(path.join(dir, '.retention-pins.json'), text);
    expect(inspectArchive(dir).status).toBe('pins_unreadable');
  });
  test('strict JSON accepts escaped strings and empty arrays in valid pins', () => {
    const dir = directory('pins');
    write(path.join(dir, '.retention-pins.json'), '{"version":1,"pinned_point_ids":[]}');
    expect(inspectArchive(dir).status).toBe('empty');
    write(path.join(dir, '.retention-pins.json'), '{"version":1,"pinned_point_ids":["a\\u0062"]}');
    expect(inspectArchive(dir).pinned_ids).toEqual(['ab']);
  });
  test('walk detects changed file between lstat and fstat', () => {
    const dir = directory('camera');
    const pointDir = cameraPoint(dir, C);
    write(path.join(pointDir, 'frames', 'frame'), 'x');
    let changeFd;
    const fake = fsOverrides({
      openSync: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (String(file).endsWith('/frame')) changeFd = fd;
        return fd;
      },
      fstatSync: (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return fd === changeFd ? changedStat(stat, { ino: stat.ino + 1n }) : stat;
      }
    });
    expect(inspectCamera(dir, { fs: fake }).unverified_entries[0].reason).toBe('corrupt_point');
  });
  test('walk rejects an inode size too large to count safely', () => {
    const dir = directory('camera');
    const pointDir = cameraPoint(dir, C);
    write(path.join(pointDir, 'frames', 'frame'), 'x');
    const huge = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    const fds = new Set();
    const fake = fsOverrides({
      openSync: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (String(file).endsWith('/frame')) fds.add(fd);
        return fd;
      },
      closeSync: fd => { fds.delete(fd); fs.closeSync(fd); },
      lstatSync: (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        return String(file).endsWith('/frame') ? changedStat(stat, { size: huge }) : stat;
      },
      fstatSync: (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return fds.has(fd) ? changedStat(stat, { size: huge }) : stat;
      }
    });
    expect(inspectCamera(dir, { fs: fake }).unverified_entries[0].reason).toBe('corrupt_point');
  });
  test('walk rejects inconsistent sizes on hardlinked inode references', () => {
    const dir = directory('camera');
    const p = cameraPoint(dir, C);
    write(path.join(p, 'frames', 'a'), 'x');
    fs.linkSync(path.join(p, 'frames', 'a'), path.join(p, 'frames', 'b'));
    const fds = new Set();
    const fake = fsOverrides({
      openSync: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (String(file).endsWith('/b')) fds.add(fd);
        return fd;
      },
      closeSync: fd => { fds.delete(fd); fs.closeSync(fd); },
      lstatSync: (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        return String(file).endsWith('/b') ? changedStat(stat, { size: 2n }) : stat;
      },
      fstatSync: (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return fds.has(fd) ? changedStat(stat, { size: 2n }) : stat;
      }
    });
    expect(inspectCamera(dir, { fs: fake }).unverified_entries[0].reason).toBe('corrupt_point');
  });
  test('camera measured byte sum rejects overflow despite individually safe inode sizes', () => {
    const dir = directory('camera');
    const p = cameraPoint(dir, C);
    write(path.join(p, 'frames', 'a'), 'a');
    write(path.join(p, 'frames', 'b'), 'b');
    const fds = new Set();
    const large = BigInt(Number.MAX_SAFE_INTEGER);
    const isFrame = file => /\/frames\/[ab]$/.test(fs.realpathSync(file));
    const fake = fsOverrides({
      openSync: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (/\/[ab]$/.test(String(file)) && isFrame(file)) fds.add(fd);
        return fd;
      },
      closeSync: fd => { fds.delete(fd); fs.closeSync(fd); },
      lstatSync: (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        return /\/[ab]$/.test(String(file)) && isFrame(file) ? changedStat(stat, { size: large }) : stat;
      },
      fstatSync: (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return fds.has(fd) ? changedStat(stat, { size: large }) : stat;
      }
    });
    expect(inspectCamera(dir, { fs: fake }).unverified_entries[0].reason).toBe('corrupt_point');
  });
  test('camera receipt omitted sequence and publication use fallbacks', () => {
    const dir = directory('camera');
    cameraPoint(dir, C);
    const receipt = path.join(dir, `receipt-${C}.json`);
    const value = JSON.parse(fs.readFileSync(receipt));
    delete value.published_seq;
    delete value.published_ns;
    write(receipt, value);
    expect(inspectCamera(dir, { effectiveUid: process.getuid() }).points[0].published_seq).toBe(0);
  });
  test.each([
    ['zero publication', v => { v.published_ns = 0; }],
    ['oversized files', v => { v.files = Number.MAX_SAFE_INTEGER + 1; }],
    ['invalid status', v => { v.status = 'UNKNOWN'; }],
    ['missing inventory', v => { delete v.inventory_ns; }],
    ['invalid inventory', v => { v.inventory_ns = 'invalid'; }],
    ['negative inventory', v => { v.inventory_ns = -1; }],
    ['invalid manifest digest', v => { v.manifest_sha256 = 'bad'; }]
  ])('camera receipt rejects %s', (_, mutate) => {
    const dir = directory('camera');
    cameraPoint(dir, C);
    const receipt = path.join(dir, `receipt-${C}.json`);
    const value = JSON.parse(fs.readFileSync(receipt));
    mutate(value);
    write(receipt, value);
    expect(inspectCamera(dir).unverified_entries[0].reason).toBe('corrupt_point');
  });
  test.each([
    ['receipt hash', 'restore-receipt.json', { run_id: C, manifest_sha256: 'bad' }],
    ['receipt id', 'restore-receipt.json', { run_id: 5, manifest_sha256: 'a'.repeat(64) }],
    ['journal status', 'merge-journal.json', { status: 1 }]
  ])('invalid camera %s fails closed', (_, leaf, value) => {
    const dir = directory('scratch');
    write(path.join(dir, leaf), value);
    expect(restore({ cameraScratchDirs: [dir], effectiveUid: process.getuid() }))
      .toMatchObject({ ok: false, cameraFailClosedReason: 'active_restore_state_unreadable' });
  });
  test.each(['symlink', 'public'])('invalid camera lock %s fails closed', kind => {
    const dir = directory('scratch');
    const lock = path.join(dir, '.c14-restore.lock');
    if (kind === 'symlink') fs.symlinkSync('missing', lock);
    else { write(lock, ''); fs.chmodSync(lock, 0o644); }
    expect(restore({ cameraScratchDirs: [dir] }))
      .toMatchObject({ ok: false, cameraFailClosedReason: 'active_restore_state_unreadable' });
  });
});

describe('new fail-closed inventory safeguards', () => {
  test('deep JSON is rejected cleanly and multi-field literals parse correctly', () => {
    const dir = directory('archive');
    write(path.join(dir, '.retention-pins.json'), '['.repeat(70) + '0' + ']'.repeat(70));
    expect(inspectArchive(dir).status).toBe('pins_unreadable');
    archivePoint(dir);
    fs.unlinkSync(path.join(dir, '.retention-pins.json'));
    const file = path.join(dir, `backup-delivery-${A}.receipt.json`);
    const receipt = JSON.parse(fs.readFileSync(file));
    receipt.extra = { one: 1, two: true, three: null, nested: [false, 2.5, -3e4] };
    write(file, receipt);
    expect(inspectArchive(dir).points).toHaveLength(1);
  });
  test('hardlinked archive zip is corrupt', () => {
    const dir = directory('archive');
    archivePoint(dir);
    fs.linkSync(path.join(dir, `backup-delivery-${A}.zip`), path.join(root, 'hardlink.zip'));
    expect(inspectArchive(dir).unverified_entries).toEqual([expect.objectContaining({ reason: 'corrupt_artifact' })]);
  });
  test('archive caps unverified entries and adds truncation sentinel', () => {
    const dir = directory('archive');
    const fake = fsOverrides({ readdirSync: () => Array.from({ length: 300 }, (_, i) => `unexpected-${i}`) });
    const result = inspectArchive(dir, { fs: fake });
    expect(result.unverified_entries).toHaveLength(256);
    expect(result.unverified_entries[255]).toEqual({ reason: 'unverified_entries_truncated' });
  });
  test('archive listing over hard limit reports budget exhaustion', () => {
    const dir = directory('archive');
    const fake = fsOverrides({ readdirSync: () => Array.from({ length: 10001 }, (_, i) => `file-${i}`) });
    expect(inspectArchive(dir, { fs: fake })).toMatchObject({
      status: 'inventory_budget_exceeded', fail_closed_reason: 'inventory_budget_exceeded'
    });
  });
  test('failed point consumes shared entries before the next point', () => {
    const dir = directory('camera');
    const first = cameraPoint(dir, C);
    cameraPoint(dir, D);
    write(path.join(first, 'frames', 'a'), 'frame');
    fs.symlinkSync('missing', path.join(first, 'frames', 'z'));
    const result = inspectCamera(dir, { maxEntries: 8 });
    expect(result).toMatchObject({ status: 'inventory_budget_exceeded', fail_closed_reason: 'inventory_budget_exceeded' });
    expect(result.unverified_entries).toContainEqual({ id: C, reason: 'corrupt_point' });
    const { evaluateRetentionPreview } = require('../lib/backup-retention-preview');
    const preview = evaluateRetentionPreview({ request: { policy: { keep_last: 1 } }, scopes: [result], nowMs: Date.now() });
    expect(preview.scopes[0].candidates).toEqual([]);
  });
  test.each([
    ['depth', { maxDepth: 0 }],
    ['points', { maxPoints: 0 }],
    ['manifest bytes', { maxManifestBytes: 0 }],
    ['deadline', { maxDurationMs: 0, nowFn: (() => { let time = 0; return () => time++; })() }]
  ])('camera %s budget fails closed', (_, options) => {
    const dir = directory('camera');
    cameraPoint(dir, C);
    expect(inspectCamera(dir, options)).toMatchObject({
      status: 'inventory_budget_exceeded', fail_closed_reason: 'inventory_budget_exceeded'
    });
  });
  test('missing root is absent but a vanished listed job fails closed', () => {
    expect(restore({ restoreStagingDir: path.join(root, 'absent') })).toMatchObject({ ok: true, appAnchors: [] });
    const dir = directory('staging');
    const fake = fsOverrides({ readdirSync: () => [`restore-job-${A}.json`] });
    expect(restore({ restoreStagingDir: dir, fs: fake }))
      .toMatchObject({ ok: false, appFailClosedReason: 'active_restore_state_unreadable' });
  });
  test('registry receipt ignored; large active job accepted', () => {
    const dir = directory('staging');
    write(path.join(dir, `restore-job-${A}.registry-receipt.json`), '{');
    write(path.join(dir, `restore-job-${A}.json`), {
      id: A, status: 'running', archiveSha256: 'a'.repeat(64), padding: 'x'.repeat(100 * 1024)
    });
    expect(restore({ restoreStagingDir: dir })).toMatchObject({ ok: true, appAnchors: [A, 'a'.repeat(64)] });
  });
  test('unresolved lock and active job lacking a valid hash fail closed', () => {
    const dir = directory('staging');
    write(path.join(dir, 'restore.lock'), { jobId: A });
    expect(restore({ restoreStagingDir: dir }).ok).toBe(false);
    write(path.join(dir, `restore-job-${A}.json`), { id: A, status: 'running', sha256: 'invalid' });
    expect(restore({ restoreStagingDir: dir })).toMatchObject({ ok: false, appFailClosedReason: 'active_restore_state_unreadable' });
  });
  test.each(['restore-upload-abcd.tmp', `restore-job-${A}.json.123.tmp`])('in-progress %s fails closed', leaf => {
    const dir = directory('staging');
    write(path.join(dir, leaf), '');
    expect(restore({ restoreStagingDir: dir })).toMatchObject({ ok: false, appFailClosedReason: 'active_restore_state_unreadable' });
  });
  test('empty camera scratch is safe', () => {
    expect(restore({ cameraScratchDirs: [directory('scratch')] })).toMatchObject({ ok: true, cameraAnchors: [] });
  });
  test.each(['.c14-restore.lock', 'pending-restore-abc', '.c14-journal.tmp', 'merge-journal.json'])(
    'scratch with %s and no receipt fails closed', leaf => {
      const dir = directory('scratch');
      write(path.join(dir, leaf), leaf === 'merge-journal.json' ? { status: 'completed' } : '');
      expect(restore({ cameraScratchDirs: [dir] }))
        .toMatchObject({ ok: false, cameraFailClosedReason: 'active_restore_state_unreadable' });
    }
  );
  test.each([{ state: 'invalid-configuration' },
    { schedule_enabled: true, history_visibility: 'not_inspected_config_invalid' }])(
    'invalid schedule visibility is unavailable %#', status => {
      expect(schedule({ inspectScheduleStatus: () => status }).scheduleUnavailable).toBe(true);
    }
  );
  test.each([
    [{ active_run: { cycle_id: 'cycle' } }, true],
    [{ state: 'running' }, true],
    [{ active_run: { track1: { attempt_id: 'a' } } }, true],
    [{ active_run: { track2: { run_id: 'b' } } }, true],
    [{ active_run: { track1: { attempt_id: 'a' }, track2: { run_id: 'b' } } }, false],
    [{ active_cycle: { attempt_id: 'a', track2: { run_id: 'b' } } }, false],
    [{ state: 'idle' }, false]
  ])('scheduled active anchor resolution %#', (status, unresolved) => {
    expect(schedule({ inspectScheduleStatus: () => status }).scheduleActiveRunUnresolved).toBe(unresolved);
  });
});
