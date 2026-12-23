'use strict';

const { main } = require('../scripts/local-ci/cli');
const { acquireHeavyRunLease, assertHeavyRunAdmission, heavyRunAdmissionReleased, inspectHeavyRunAdmission,
  scanHeavyProcesses } = require('../scripts/local-ci/resource-readiness');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function logger() {
  return { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

describe('local-CI command-line admission', () => {
  const current = process.pid;
  const peer = current + 10;
  const argv = (...args) => Buffer.from(`${args.join('\0')}\0`);
  const padded = size => argv('synthetic', 'x'.repeat(size - 11));
  let root, procRoot, leasePath, options;

  function processFile(pid, name, bytes) {
    const dir = path.join(procRoot, String(pid));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, name), bytes, { mode: 0o600 });
  }

  function stat(pid, state = 'S', flags = 0) {
    const fields = Array(20).fill('0');
    fields[0] = state;
    fields[6] = String(flags);
    fields[19] = '12345';
    return `${pid} (synthetic fixture) ${fields.join(' ')}\n`;
  }

  // Real temporary files and lease operations; only the synthetic cmdline
  // reads are fragmented or faulted. Never inspect host process arguments.
  function commandIO(read) {
    const commands = new Set();
    const io = Object.create(fs);
    io.openSync = (name, flags) => {
      const fd = fs.openSync(name, flags);
      if (path.basename(name) === 'cmdline') commands.add(fd);
      return fd;
    };
    io.readSync = (fd, ...args) => commands.has(fd) ? read(fd, ...args) : fs.readSync(fd, ...args);
    io.closeSync = fd => { commands.delete(fd); fs.closeSync(fd); };
    return { fsImpl: io, commands };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'admission-proc-'));
    procRoot = path.join(root, 'proc');
    leasePath = path.join(root, 'lease');
    options = { procRoot, leasePath };
    processFile(current, 'stat', stat(current));
    processFile(current, 'cmdline', argv('node', 'scripts/local-ci.js', 'all'));
    processFile(peer, 'stat', stat(peer));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each([8191, 8192, 8193, 12288, 15360, 131072])('accepts a complete unrelated %i-byte command before and after release', size => {
    const bytes = padded(size);
    expect(bytes.length).toBe(size);
    processFile(peer, 'cmdline', bytes);
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'clear', lease: 'none' });
    const release = acquireHeavyRunLease(options);
    expect(assertHeavyRunAdmission(release.admission, options)).toBe(true);
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'clear', lease: 'owned-by-this-run' });
    const saved = fs.readFileSync(path.join(leasePath, 'owner.json'));
    expect(() => acquireHeavyRunLease(options)).toThrow('blocks snapshot admission');
    expect(fs.readFileSync(path.join(leasePath, 'owner.json'))).toEqual(saved);
    release();
    expect(heavyRunAdmissionReleased(release.admission)).toBe(true);
    expect(fs.existsSync(leasePath)).toBe(false);
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'clear', lease: 'none' });
    expect(fs.readFileSync(path.join(procRoot, String(peer), 'cmdline'))).toEqual(bytes);
  });

  it.each([
    ['coordinator', ['scripts/local-ci.js', 'all']],
    ['CLI', ['../scripts/local-ci/cli.js']],
    ['full gate', ['/checkout/scripts/local-ci/full-gate.js']],
    ['Node stage', ['scripts\\local-ci\\node-tests.js']],
    ['flake detection', ['scripts/detect-flaky-tests.js']],
    ['delivery validation', ['scripts/delivery.js', 'validate']],
    ['delivery preflight', ['scripts/delivery.js', 'preflight']],
    ['delivery readiness', ['ready', 'scripts/delivery.js']],
    ['npm full run', ['npm', 'run', 'ci:all']]
  ])('excludes a real %s signature even past the old byte limit', (_name, args) => {
    for (const padding of [0, 8176, 8192, 15360]) {
      processFile(peer, 'cmdline', argv('node', 'x'.repeat(padding), ...args));
      expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'active' });
      expect(() => acquireHeavyRunLease(options)).toThrow('blocks snapshot admission');
      expect(fs.existsSync(leasePath)).toBe(false);
    }
  });

  it('detects an unrelated process starting during the run without making cleanup uncertain', () => {
    processFile(peer, 'cmdline', argv('ordinary'));
    const release = acquireHeavyRunLease(options);
    processFile(peer, 'cmdline', argv('ordinary', 'p'.repeat(15000)));
    release();
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'clear', lease: 'none' });
    processFile(peer + 1, 'cmdline', argv('node', 'scripts/local-ci.js', 'all'));
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'active' });
    expect(fs.existsSync(leasePath)).toBe(false);
  });

  it('keeps argument boundaries across reads and never joins separate commands or processes', () => {
    processFile(peer, 'cmdline', argv('scripts/delivery.js', 'a'.repeat(13500), 'run'));
    processFile(peer + 1, 'cmdline', argv('ci:all', 'ready', 'scripts/local-ci.js.txt', 'not-scripts/local-ci.js'));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'clear' });
    processFile(peer, 'cmdline', argv('scripts/delivery.js', 'a'.repeat(13500), 'ready'));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'active' });
    processFile(peer, 'cmdline', argv('x'.repeat(8187), 'run', '', 'ci:all'));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'active' });
  });

  it.each([1, 7, 127, 4096])('handles short reads of at most %i bytes until EOF', chunk => {
    const io = commandIO((fd, buf, off, length, pos) => fs.readSync(fd, buf, off, Math.min(chunk, length), pos));
    const scan = () => scanHeavyProcesses({ ...options, ...io });
    processFile(peer, 'cmdline', argv('ordinary', 'é'.repeat(5000), 'not-scripts/detect-flaky-tests.js'));
    expect(scan()).toEqual({ status: 'clear' });
    processFile(peer, 'cmdline', argv('ordinary', 'é'.repeat(5000) + '/scripts/detect-flaky-tests.js'));
    expect(scan()).toEqual({ status: 'active' });
    processFile(peer, 'cmdline', argv('node', 'scripts/local-ci.js', 'x'.repeat(12500)));
    expect(scan()).toEqual({ status: 'active' });
    expect(io.commands.size).toBe(0);
  });

  it('keeps sibling UIDs and caller ancestry outside the same-UID scan', () => {
    const other = peer + 1;
    processFile(current, 'stat', stat(current).replace(' S 0 ', ` S ${other} `));
    processFile(other, 'stat', stat(other));
    processFile(other, 'cmdline', argv('node', 'scripts/local-ci.js'));
    processFile(peer, 'cmdline', argv('npm', 'run', 'ci:all'));
    const io = Object.create(fs);
    io.statSync = name => path.basename(name) === String(peer) ? { uid: 1235 } : { uid: 1234 };
    expect(scanHeavyProcesses({ ...options, fsImpl: io, uid: 1234 })).toEqual({ status: 'clear' });
    expect(scanHeavyProcesses({ ...options, fsImpl: io, uid: 1235 })).toEqual({ status: 'active' });
  });

  it('checks for an extra byte at the ceiling, including after a complete argument', () => {
    const limit = 2 * 1024 ** 2;
    const io = commandIO((fd, buf, off, length, pos) => {
      expect(length).toBeLessThanOrEqual(8192);
      return fs.readSync(fd, buf, off, length, pos);
    });
    processFile(peer, 'cmdline', padded(limit));
    expect(scanHeavyProcesses({ ...options, ...io })).toEqual({ status: 'clear' });
    fs.appendFileSync(path.join(procRoot, String(peer), 'cmdline'), '\0');
    expect(scanHeavyProcesses({ ...options, ...io })).toEqual({ status: 'unknown' });
    expect(io.commands.size).toBe(0);
    expect(() => acquireHeavyRunLease(options)).toThrow('blocks snapshot admission');
    expect(fs.existsSync(leasePath)).toBe(false);
  });

  it.each(['', 'ordinary', 'ordinary\0partial'])('never clears incomplete live command data (%#)', bytes => {
    processFile(peer, 'cmdline', bytes);
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'unknown' });
    expect(() => acquireHeavyRunLease(options)).toThrow('blocks snapshot admission');
    expect(fs.existsSync(leasePath)).toBe(false);
  });

  it.each(['\0', '\0\0', '\0ordinary\0\0'])('accepts a terminated argument list containing empty arguments (%#)', bytes => {
    processFile(peer, 'cmdline', bytes);
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'clear', lease: 'none' });
    const release = acquireHeavyRunLease(options);
    release();
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'clear', lease: 'none' });
  });

  it.each([
    ['verified kernel thread', 0, 0x00200000, 'clear'],
    ['kernel thread with other flags', 0, 0x00204000, 'clear'],
    ['ordinary root process', 0, 0x00004000, 'unknown'],
    ['unverified flag', 0, '2097152x', 'unknown'],
    ['out-of-range flag', 0, 2 ** 32 + 0x00200000, 'unknown'],
    ['unprivileged record', 1234, 0x00200000, 'unknown']
  ])('classifies a zero-byte record for a %s using the process stat', (_case, uid, flags, status) => {
    processFile(peer, 'cmdline', '');
    processFile(peer, 'stat', stat(peer, 'I', flags));
    const io = Object.create(fs);
    io.statSync = () => ({ uid });
    expect(scanHeavyProcesses({ ...options, fsImpl: io, uid })).toEqual({ status });
    processFile(peer, 'cmdline', argv('node', 'scripts/local-ci.js'));
    expect(scanHeavyProcesses({ ...options, fsImpl: io, uid })).toEqual({ status: 'active' });
  });

  it.each(['shorter', 'same length', 'different unrelated bytes'])(
    'refuses mixed command reads across exec on one descriptor (%s)', change => {
      const signature = argv('node', 'scripts/local-ci.js');
      const prefix = padded(8192);
      const original = Buffer.concat([prefix, signature]);
      const replacement = change === 'shorter' ? signature : Buffer.concat([signature, prefix]);
      const first = change === 'different unrelated bytes' ? argv('work', 'abc') : original;
      const next = change === 'different unrelated bytes' ? argv('work', 'xyz') : replacement;
      processFile(peer, 'cmdline', next);
      let changed = false;
      const io = commandIO((_fd, buf, off, length, pos) => {
        const data = changed ? next : first;
        changed = true;
        return data.copy(buf, off, Math.min(pos, data.length), pos + length);
      });
      expect(inspectHeavyRunAdmission({ ...options, ...io })).toEqual({ status: 'unknown' });
      expect(io.commands.size).toBe(0);
      changed = false;
      expect(() => acquireHeavyRunLease({ ...options, ...io })).toThrow('blocks snapshot admission');
      expect(fs.existsSync(leasePath)).toBe(false);
      expect(scanHeavyProcesses(options)).toEqual({ status: change === 'different unrelated bytes' ? 'clear' : 'active' });
    });

  it.each(['live', 'exited', 'interrupted'])('requires a complete verification read or a confirmed exit (%s)', state => {
    processFile(peer, 'cmdline', padded(15360));
    let starts = 0;
    const io = commandIO((fd, buf, off, length, pos) => {
      if (!pos) starts++;
      if (starts === 1) return fs.readSync(fd, buf, off, length, pos);
      if (state === 'interrupted') throw Object.assign(new Error('read interrupted'), { code: 'EIO' });
      if (state === 'exited') processFile(peer, 'stat', stat(peer, 'Z'));
      return 0;
    });
    expect(scanHeavyProcesses({ ...options, ...io })).toEqual({ status: state === 'exited' ? 'clear' : 'unknown' });
    expect(starts).toBe(2);
    expect(io.commands.size).toBe(0);
  });

  it.each([
    ['unrelated', 'ordinary', false, 'clear'],
    ['competing', 'scripts/local-ci/full-gate.js', false, 'active'],
    ['changed during inspection', 'ordinary', true, 'unknown']
  ])('reads a disposable Linux child’s own long %s command via procfs', (_case, last, change, expected) => {
    // Only the fixture peer's cmdline is backed by real procfs. The inert
    // child reads itself; no host enumeration or live lease is involved.
    const input = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { scanHeavyProcesses } = require('./scripts/local-ci/resource-readiness');
      const [root, caller, peer, change] = process.argv.slice(2);
      const io = Object.create(fs);
      let command, starts = 0, long = false;
      io.openSync = (file, flags) => {
        if (file !== path.join(root, peer, 'cmdline')) return fs.openSync(file, flags);
        command = fs.openSync('/proc/self/cmdline', flags);
        return command;
      };
      io.readSync = (fd, buffer, offset, length, position) => {
        const n = fs.readSync(fd, buffer, offset, length, position);
        if (fd === command && position === 0 && ++starts === 1 && change === 'true') process.title = 'changed';
        if (fd === command && position >= 8192 && n > 0) long = true;
        return n;
      };
      const result = scanHeavyProcesses({ fsImpl: io, procRoot: root, currentPid: Number(caller) });
      process.stdout.write(JSON.stringify({ result, starts, long }));
    `;
    const child = spawnSync(process.execPath, ['-', procRoot, String(current), String(peer), String(change), 'x'.repeat(15360), last],
      { input, encoding: 'utf8', cwd: path.resolve(__dirname, '..'), env: {}, timeout: 5000, maxBuffer: 4096 });
    expect(child.status).toBe(0);
    expect(child.stderr).toBe('');
    const observation = JSON.parse(child.stdout);
    expect(observation.result).toEqual({ status: expected });
    expect(observation.starts).toBe(2);
    expect(observation.long || change).toBe(true);
  });

  it('distinguishes a confirmed zombie or exited process from missing live evidence', () => {
    expect(scanHeavyProcesses(options)).toEqual({ status: 'unknown' });
    processFile(peer, 'cmdline', '');
    processFile(peer, 'stat', `${peer} (fixture) Z 0`);
    expect(scanHeavyProcesses(options)).toEqual({ status: 'unknown' });
    processFile(peer, 'stat', stat(peer, 'Z'));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'clear' });
    processFile(peer, 'stat', stat(peer + 1, 'Z'));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'unknown' });
    fs.rmSync(path.join(procRoot, String(peer)), { recursive: true });
    const io = Object.create(fs);
    io.readdirSync = () => [String(peer)];
    expect(scanHeavyProcesses({ ...options, fsImpl: io })).toEqual({ status: 'clear' });
  });

  it('fails closed on incomplete reads, closes descriptors and exposes no arguments across retry', () => {
    const sensitive = 'synthetic-private-argument';
    const failure = `synthetic-observation-error-${sensitive}`;
    processFile(peer, 'cmdline', argv('synthetic', sensitive, 'x'.repeat(12345), 'scripts/local-ci.js'));
    let scratch;
    const io = commandIO((fd, buf, off, length, pos) => {
      scratch = buf;
      if (pos > 0) throw Object.assign(new Error(failure), { code: 'EIO' });
      return fs.readSync(fd, buf, off, 10 + sensitive.length + 1, pos);
    });
    const opts = { ...options, ...io };
    expect(inspectHeavyRunAdmission(opts)).toEqual({ status: 'unknown' });
    expect(() => acquireHeavyRunLease(opts)).toThrow(new Error(
      'Another local-CI heavy run is already running or ownership is unknown and blocks snapshot admission; no shared data was changed.'));
    expect(scratch.every(byte => byte === 0)).toBe(true);
    expect(io.commands.size).toBe(0);
    expect(fs.existsSync(leasePath)).toBe(false);
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'active' });
    processFile(peer, 'cmdline', padded(15360));
    const release = acquireHeavyRunLease(options);
    release();
    expect(inspectHeavyRunAdmission(opts)).toEqual({ status: 'unknown' });
    expect(io.commands.size).toBe(0);
    expect(inspectHeavyRunAdmission(options)).toEqual({ status: 'clear', lease: 'none' });
  });

  it.each(['open', 'short', 'close'])('keeps %s failures private and blocks acquisition without changing the caller', fault => {
    const hidden = 'sensitive-synthetic-argument';
    const failure = Object.assign(new Error(hidden), { code: 'EACCES' });
    const sibling = path.join(root, 'untouched');
    fs.writeFileSync(sibling, 'existing');
    processFile(peer, 'cmdline', argv('node', hidden, 'scripts/local-ci.js'));
    const { fsImpl, commands } = commandIO((fd, buf, off, length, pos) => {
      if (fault === 'short' && pos > 0) throw failure;
      return fs.readSync(fd, buf, off, Math.min(length, 5), pos);
    });
    const open = fsImpl.openSync, close = fsImpl.closeSync;
    fsImpl.openSync = (name, flags) => {
      if (fault === 'open' && path.basename(name) === 'cmdline') throw failure;
      return open(name, flags);
    };
    fsImpl.closeSync = fd => {
      const command = commands.has(fd);
      close(fd);
      if (command && fault === 'close') throw failure;
    };
    expect(inspectHeavyRunAdmission({ ...options, fsImpl })).toEqual({ status: 'unknown' });
    expect(() => acquireHeavyRunLease({ ...options, fsImpl })).toThrow('blocks snapshot admission');
    expect(commands.size).toBe(0);
    expect(fs.existsSync(leasePath)).toBe(false);
    expect(fs.readFileSync(sibling, 'utf8')).toBe('existing');
  });

  it('never clears an unterminated tail after a complete read boundary', () => {
    processFile(peer, 'cmdline', Buffer.concat([padded(8192), Buffer.from('partial')]));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'unknown' });
    processFile(peer, 'cmdline', argv('x'.repeat(8192) + 'scripts/local-ci/node-tests.js', 'nonrun', 'ci:all'));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'clear' });
    processFile(peer, 'cmdline', argv('node', 'x'.repeat(8192) + '/scripts/local-ci/node-tests.js'));
    expect(scanHeavyProcesses(options)).toEqual({ status: 'active' });
  });

  it.each([[false, 'unknown'], [true, 'clear']])('requires evidence of exit on ESRCH during a read (gone: %s)', (gone, status) => {
    processFile(peer, 'cmdline', argv('node', 'scripts/local-ci.js'));
    const io = commandIO((fd, buf, off, _length, pos) => {
      if (!pos) return fs.readSync(fd, buf, off, 5, pos);
      if (gone) fs.rmSync(path.join(procRoot, String(peer)), { recursive: true });
      throw Object.assign(new Error('process vanished'), { code: 'ESRCH' });
    });
    expect(scanHeavyProcesses({ ...options, ...io })).toEqual({ status });
    expect(io.commands.size).toBe(0);
  });

  it('bounds the whole scan even when every individual record fits', () => {
    const twoMiB = 2 * 1024 ** 2;
    let total = 0;
    const io = commandIO((_fd, buf, off, length, pos) => {
      const size = Math.min(twoMiB - pos, length);
      total += size;
      buf.fill(120, off, off + size);
      if (size && pos + size === twoMiB) buf[off + size - 1] = 0;
      return size;
    });
    for (let n = 0; n < 129; n++) processFile(peer + n, 'cmdline', '');
    expect(scanHeavyProcesses({ ...options, ...io })).toEqual({ status: 'unknown' });
    expect(total).toBe(256 * 1024 ** 2 + 1);
    expect(io.commands.size).toBe(0);
  });

  it('bounds the number of one-byte reads and refuses a partial result', () => {
    let reads = 0;
    const io = commandIO((_fd, bytes, offset) => { reads++; bytes[offset] = 120; return 1; });
    processFile(peer, 'cmdline', '');
    expect(scanHeavyProcesses({ ...options, ...io })).toEqual({ status: 'unknown' });
    expect(reads).toBe(32768 * 3);
    expect(io.commands.size).toBe(0);
  });
});

describe('local-CI resource admission ownership', () => {
  it('rejects a second same-process coordinator instead of borrowing the active lease', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-admission-exclusive-'));
    const leasePath = path.join(parent, 'heavy-run');
    try {
      const release = acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) });
      expect(assertHeavyRunAdmission(release.admission)).toBe(true);
      expect(heavyRunAdmissionReleased(release.admission)).toBe(false);
      expect(heavyRunAdmissionReleased({ ...release.admission })).toBe(false);
      expect(() => acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) }))
        .toThrow('blocks snapshot admission');
      expect(fs.existsSync(leasePath)).toBe(true);
      release();
      expect(heavyRunAdmissionReleased(release.admission)).toBe(true);
      expect(() => assertHeavyRunAdmission(release.admission)).toThrow('unavailable or released');
    } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  });

  it('does not run bootstrap installers or stages after tier-1 resource refusal', () => {
    const output = logger(), exit = jest.fn(), bootstrap = jest.fn(), stage = jest.fn();
    main({
      argv: ['--bootstrap', 'python'],
      cwd: '/unused',
      baseEnv: {},
      logger: output,
      exit,
      getCommitShaImpl: () => 'a'.repeat(40),
      nowIso: () => '2026-11-09T00:00:00.000Z',
      prepareScratchImpl: jest.fn(),
      runTier1ChecksImpl: () => ({ ok: false, findings: [
        { level: 'error', stage: 'resources', message: 'SSD capacity unavailable.' }
      ] }),
      runTier2BootstrapImpl: bootstrap,
      runStageImpl: stage,
      writeFailureSummaryImpl: jest.fn(),
      readLastRunImpl: () => null
    });

    expect(bootstrap).not.toHaveBeenCalled();
    expect(stage).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(output.error).toHaveBeenCalledWith(expect.stringContaining('bootstrap installers and expensive stages were not started'));
  });

  it('preserves prerequisite bootstrap when the tier-1 error is bootstrappable, not resource-related', () => {
    const output = logger(), exit = jest.fn(), bootstrap = jest.fn(() => ({ ok: true, results: [] }));
    const preflight = jest.fn()
      .mockReturnValueOnce({ ok: false, findings: [
        { level: 'error', stage: 'preflight', message: 'node_modules is missing', bootstrappable: true }
      ] })
      .mockReturnValueOnce({ ok: true, findings: [] });
    const stage = jest.fn(() => ({ stage: 'python', status: 'pass', commands: [] }));
    main({
      argv: ['--bootstrap', 'python'],
      cwd: '/unused',
      baseEnv: {},
      logger: output,
      exit,
      getCommitShaImpl: () => 'b'.repeat(40),
      nowIso: () => '2026-11-09T00:00:00.000Z',
      prepareScratchImpl: jest.fn(),
      runTier1ChecksImpl: preflight,
      runTier2BootstrapImpl: bootstrap,
      runStageImpl: stage,
      writeSummaryImpl: jest.fn(),
      writeFailureSummaryImpl: jest.fn(),
      readLastRunImpl: () => null
    });

    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenCalledTimes(2);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
