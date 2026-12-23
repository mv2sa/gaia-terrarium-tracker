'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { check, same, keys, validHash, validId, record, stat, names, directory, parse, digest, MiB } = require('./files');

const host = {
  mount: '/mnt/gaia-rescue', control: '/run/gaia-rescue', fs,
  process
};

function bounded(system, file, max) {
  const io = system.fs;
  const fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(max + 1);
    let n = 0;
    while (n <= max) {
      const count = io.readSync(fd, bytes, n, bytes.length - n, null);
      if (!count) return bytes.subarray(0, n);
      n += count;
    }
    check(false);
  } finally { io.closeSync(fd); }
}

function controlPath(system, name) {
  const file = path.join(system.control, name);
  const io = system.fs;
  for (const dir of [path.dirname(system.control), system.control]) {
    const s = io.lstatSync(dir);
    check(s.isDirectory() && s.uid === 0 && !(s.mode & 0o022) && io.realpathSync(dir) === dir);
  }
  const s = io.lstatSync(file);
  check(s.isFile() && s.uid === 0 && s.gid === system.process.getgid() &&
    s.nlink === 1 && (s.mode & 0o7777) === 0o440);
  return file;
}

function control(system, name) {
  return bounded(system, controlPath(system, name), 4 * MiB);
}

// The administrator supplies the original ZIP separately from the installation.
// Hash once per invocation; pin the private copy across all subsequent guards.
function originalArchive(system, expected, prior) {
  const file = controlPath(system, 'original.zip');
  const signature = () => {
    const s = stat(file);
    check(s.size > 0n && s.size <= BigInt(512 * MiB));
    return [s.dev, s.ino, s.ctimeNs, s.size];
  };
  const stamp = signature();
  if (prior) same(stamp, prior);
  else {
    const hash = createHash('sha256');
    const buf = Buffer.alloc(65536);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      for (let pos = 0; pos < Number(stamp[3]);) {
        const n = fs.readSync(fd, buf, 0, buf.length, pos);
        check(n > 0);
        hash.update(buf.subarray(0, n));
        pos += n;
      }
    } finally { fs.closeSync(fd); }
    check(hash.digest('hex') === expected);
    same(signature(), stamp);
  }
  return { file, stamp };
}

// A single-user rescue shell started directly by the kernel. Exclude other
// userspace tasks (even a second recovery tool); allow real kernel threads.
function rescue(system) {
  const p = system.process;
  check(p.platform === 'linux' && p.getuid() > 0 && p.getuid() === p.geteuid() && p.ppid === 1);
  check(p.getgid() > 0 && p.getgid() === p.getegid() && p.getgroups().every(group => group === p.getgid()));
  const proc = name => bounded(system, `/proc/${name}`, 65536).toString('utf8').trim();
  check(system.fs.readlinkSync('/proc/self/ns/pid') === 'pid:[4026531836]');
  check(proc('cmdline').split(/\s+/).includes('init=/bin/sh'));
  check(['sh', 'ash', 'dash', 'bash'].includes(proc('1/comm')));
  const entries = system.fs.readdirSync('/proc').filter(name => /^\d+$/.test(name));
  check(entries.length <= 8192 && entries.includes('1') && entries.includes(String(p.pid)));
  for (const pid of entries) {
    if (pid === '1' || pid === String(p.pid)) continue;
    const line = proc(`${pid}/stat`);
    const end = line.lastIndexOf(')');
    const flags = line.slice(end + 2).split(/\s+/)[6];
    check(end > 0 && /^\d+$/.test(flags) && (Number(flags) & 0x00200000) !== 0);
  }
}

function mountBoundary(system) {
  const { mount } = system;
  const rows = bounded(system, '/proc/self/mountinfo', MiB).toString().trim().split('\n').map(line => line.split(' '));
  const procMounts = rows.filter(row => row[4] === '/proc' || row[4].startsWith('/proc/'));
  check(procMounts.length === 1 && procMounts[0][3] === '/' && procMounts[0][6] === '-' &&
    procMounts[0][7] === 'proc' && !procMounts[0].some(field => field.includes('hidepid=')));
  const mounted = rows.filter(row => row[4] === mount);
  check(mounted.length === 1 && !rows.some(row => row[4].startsWith(mount + '/')));
  const row = mounted[0];
  check(row[3] === '/' && row[6] === '-' && ['ext4', 'xfs'].includes(row[7]));
  check(rows.filter(other => other[2] === row[2]).length === 1);
  check(['rw', 'nodev', 'nosuid', 'noexec', 'noatime'].every(flag => row[5].split(',').includes(flag)));
  const s = system.fs.lstatSync(mount);
  check(s.isDirectory() && !s.uid && !(s.mode & 0o022) && system.fs.realpathSync(mount) === mount);
  const device = BigInt(s.dev);
  const major = (device >> 8n & 0xfffn) | (device >> 32n & 0xfffff000n);
  const minor = (device & 255n) | (device >> 12n & 0xffffff00n);
  check(row[2] === `${major}:${minor}` && major > 0n);
  return device;
}

function canonical(value) {
  return typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;
}

// Read every custody device through the same system boundary as mountinfo.
// The separate file inventory still checks the physical device of each entry.
function mountStat(system, file) {
  return system.fs.lstatSync(file, { bigint: true });
}

function resolveBind(system, config, binding, device) {
  keys(binding, ['kind', 'source', 'destination', 'inode', 'birth']);
  check(canonical(binding.source) && canonical(binding.destination) && binding.destination !== '/');
  check(binding.kind === 'bind' || (binding.kind === 'native' && binding.source === binding.destination));
  const relative = path.relative(config.volume, binding.source);
  check(relative && !relative.startsWith('..'));
  const dir = path.join(system.mount, relative);
  for (let ancestor = path.dirname(dir); ancestor !== system.mount; ancestor = path.dirname(ancestor)) {
    const s = mountStat(system, ancestor);
    check(s.isDirectory() && s.dev === device && !(s.mode & 0o7022n) &&
      (s.uid === 0n || s.uid === BigInt(config.uid)));
  }
  const info = directory(dir);
  check(info.inode === binding.inode && info.birth === binding.birth && mountStat(system, dir).dev === device);
  check(info.uid === config.uid && info.gid === config.gid);
  return dir;
}

function disjoint(paths) {
  for (const [index, dir] of paths.entries()) {
    for (const other of paths.slice(index + 1)) {
      check(dir !== other && !dir.startsWith(other + '/') && !other.startsWith(dir + '/'));
    }
  }
}

function validateProvenance(config) {
  keys(config, ['version', 'operation', 'volume', 'uid', 'gid', 'bindings', 'marker', 'evidence',
    'deployment', 'runtimeDevice', 'origin', 'repairs', 'enclosures']);
  check(config.version === 2 && canonical(config.volume) && validHash(config.operation) &&
    validHash(config.marker) && validHash(config.deployment) &&
    (config.runtimeDevice === null || typeof config.runtimeDevice === 'string' && /^[1-9]\d*$/.test(config.runtimeDevice)));
  keys(config.bindings, ['notes', 'state', 'stage']);
  check(new Set(Object.values(config.bindings).map(binding => binding.kind)).size === 1);
  keys(config.evidence, ['inode', 'birth']);
  const { origin, repairs, enclosures } = config;
  check(record(repairs) && Object.keys(repairs).length && Object.keys(repairs).every(validId) &&
    Object.values(repairs).every(validHash));
  check(Array.isArray(enclosures) && enclosures.every(validId) && enclosures.length <= 5000);
  same(enclosures, [...new Set(enclosures)].sort());
  check(Object.keys(repairs).every(id => enclosures.includes(id)));
  check(validHash(origin.archive));
  if (origin.kind === 'direct') {
    keys(origin, ['kind', 'requestEvidence', 'archive']);
    check(validHash(origin.requestEvidence));
    same(Object.keys(repairs).sort(), enclosures);
  } else {
    keys(origin, ['kind', 'lock', 'job', 'archive', 'mode', 'jobId']);
    check(origin.kind === 'staged' && [origin.lock, origin.job].every(validHash) &&
      typeof origin.jobId === 'string' && ['additive', 'overwrite'].includes(origin.mode));
  }
}

// A trusted administrator authenticates the deployment and continuity of each
// original root off-volume. Incident measurements can only detect later drift.
function deploymentEvidence(system, config) {
  const bytes = control(system, 'deployment.json');
  check(digest(bytes) === config.deployment);
  const deployment = parse(bytes);
  check(validHash(deployment.record));
  const { volume, uid, gid, runtimeDevice } = config;
  const bindings = Object.fromEntries(Object.entries(config.bindings).map(([role, { kind, source, destination }]) =>
    [role, { kind, source, destination }]));
  same(deployment, { record: deployment.record, volume, uid, gid, runtimeDevice, bindings });
}

function directEvidence(system, config) {
  const bytes = control(system, 'direct.json');
  check(digest(bytes) === config.origin.requestEvidence);
  const request = parse(bytes);
  keys(request, ['method', 'route', 'mode', 'archive', 'deployment', 'enclosures', 'default_terrarium', 'preimages']);
  check(request.method === 'POST' && request.route === '/api/backup/restore/apply' &&
    ['additive', 'overwrite'].includes(request.mode) && request.archive === config.origin.archive &&
    request.deployment === config.deployment && validId(request.default_terrarium) &&
    record(request.preimages) && Object.values(request.preimages).every(value =>
      value === null || (request.mode === 'overwrite' && validHash(value))));
  same(request.enclosures, config.enclosures);
  return request;
}

function establish(system, prior) {
  rescue(system);
  const device = mountBoundary(system);
  const input = control(system, 'installation.json');
  const config = parse(input);
  validateProvenance(config);
  deploymentEvidence(system, config);
  const direct = config.origin.kind === 'direct' ? directEvidence(system, config) : null;
  const archive = originalArchive(system, config.origin.archive, prior);
  check(config.uid === system.process.getuid() && config.gid === system.process.getgid());
  const roots = {};
  for (const key of ['notes', 'state', 'stage']) {
    roots[key] = resolveBind(system, config, config.bindings[key], device);
  }
  const evidence = path.join(system.mount, `.gaia-retirement-${config.operation}`);
  same(names(system.mount).filter(name => name.startsWith('.gaia-retirement-')), [path.basename(evidence)]);
  const anchor = directory(evidence);
  check(mountStat(system, evidence).dev === device && anchor.inode === config.evidence.inode && anchor.birth === config.evidence.birth);
  disjoint([...Object.values(roots), evidence]);
  disjoint(Object.values(config.bindings).map(bind => bind.destination));
  const seal = { config: digest(input), roots, evidence, anchor };
  const verify = () => {
    check(mountStat(system, system.mount).dev === device);
    same(establish(system, archive.stamp).seal, seal);
  };
  const approval = () => parse(control(system, 'owner.json'));
  return { roots, evidence, config, seal, verify, approval, direct, archive: archive.file };
}

module.exports = { custody: (system = host) => establish(system) };
