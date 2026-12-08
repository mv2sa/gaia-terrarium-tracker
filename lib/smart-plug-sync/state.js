'use strict';

const { withFileMutationLock } = require('../fs-mutation-lock');
const { writeFileAtomicDurable } = require('../atomic-write');
const net = require('net');
const { createHash } = require('crypto');
const { isValidTarget, validIntervals } = require('./timing');

const fail = () => { throw Object.assign(new Error('Invalid protected smart plug state.'), { code: 'SMART_PLUG_SYNC_UNAVAILABLE' }); };
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const time = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

function validate(state) {
  if (!object(state) || ![1, 2].includes(state.version) || !Array.isArray(state.plugs) || state.plugs.length > 5 ||
      (state.version === 1 ? !Object.hasOwn(state, 'binding') : !Array.isArray(state.bindings))) fail();
  const ids = new Set(), addresses = new Set(), devices = new Set();
  for (const plug of state.plugs) {
    if (!object(plug) || !text(plug.id, 128) || !text(plug.name, 64) || plug.model !== 'S4PL-00116US' ||
        net.isIP(plug.address) !== 4 || !text(plug.password, 128) ||
        !/^[a-z0-9-]{1,100}$/.test(plug.deviceId || '') ||
        ids.has(plug.id) || addresses.has(plug.address) || devices.has(plug.deviceId)) fail();
    ids.add(plug.id); addresses.add(plug.address); devices.add(plug.deviceId);
  }
  const legacy = state.version === 1;
  const bindings = legacy ? (state.binding === null ? [] : [state.binding]) : state.bindings;
  const boundPlugs = new Set(), targets = new Set(), bindingIds = new Set();
  for (const b of bindings) {
    if (!object(b) || !text(b.terrariumId, 128) || !ids.has(b.plugId) ||
        (legacy ? !text(b.timingId, 128) : !text(b.id, 128) || bindingIds.has(b.id) || !isValidTarget(b.target)) ||
        (!legacy && b.legacyTimingId !== undefined && (!text(b.legacyTimingId, 128) || b.target !== 'ventilation')) ||
        typeof b.stopping !== 'boolean' || !['pending', 'synced', 'attention', 'stop_pending'].includes(b.status) ||
        (b.stopping && !['stop_pending', 'attention'].includes(b.status)) || (!b.stopping && b.status === 'stop_pending') ||
        (b.journal !== null && !object(b.journal)) || !object(b.desired) ||
        (legacy ? !time(b.desired.start) || !time(b.desired.end) || b.desired.start === b.desired.end : !validIntervals(b.desired.intervals)) ||
        !text(b.desired.timezone, 128) || !text(b.desired.generation, 128) ||
        (b.output !== undefined && typeof b.output !== 'boolean') ||
        (b.reason !== undefined && !text(b.reason, 128)) ||
        (b.hostMode !== undefined && b.hostMode !== 'allowlist' && b.hostMode !== 'private-lan')) fail();
    const key = `${b.terrariumId}\0${b.target}`;
    if (boundPlugs.has(b.plugId) || targets.has(key)) fail();
    boundPlugs.add(b.plugId); targets.add(key); bindingIds.add(b.id);
  }
  if (!legacy) return state;
  return { version: 2, plugs: state.plugs, bindings: bindings.map(b => {
    const { timingId, ...rest } = b;
    const id = `legacy:${createHash('sha256').update(timingId).digest('hex').slice(0, 32)}`;
    return { ...rest, id, target: 'ventilation', legacyTimingId: timingId,
      desired: { intervals: [{ start: b.desired.start, end: b.desired.end }], timezone: b.desired.timezone, generation: b.desired.generation } };
  }) };
}

function createSmartPlugStore({ fs, path, notesDir }) {
  const dir = path.join(notesDir, 'auth');
  const file = path.join(dir, 'smart-plug-sync.json');
  function directory(create) {
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail();
    } catch (error) {
      if (!create && error.code === 'ENOENT') return false;
      throw error;
    }
    return true;
  }
  function read() {
    if (!directory(false)) return { version: 2, plugs: [], bindings: [] };
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 262144 || (stat.mode & 0o7777) !== 0o600 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid())) fail();
      return validate(JSON.parse(fs.readFileSync(fd, 'utf8')));
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 2, plugs: [], bindings: [] };
      if (error.code === 'SMART_PLUG_SYNC_UNAVAILABLE') throw error;
      fail();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function write(state) {
    state = validate(state);
    directory(true);
    // Refuse to replace a symlink or other non-regular target, including dangling links.
    try { if (!fs.lstatSync(file).isFile()) fail(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    writeFileAtomicDurable(fs, file, JSON.stringify(state), { mode: 0o600 });
  }
  function withLock(fn) {
    directory(true);
    // Never reclaim an expired lock automatically: an admitted process can be paused while
    // holding it. Orphan recovery requires an operator to establish that the owner is dead.
    return withFileMutationLock(`${file}.mutation-lock`, fn, {
      fsImpl: fs, isOwnerAlive: () => true,
      busyError: () => Object.assign(new Error('Smart plug state is busy.'), { code: 'SMART_PLUG_SYNC_BUSY' })
    });
  }
  function withPlugLock(plugId, fn) {
    directory(true);
    const key = createHash('sha256').update(String(plugId)).digest('hex').slice(0, 24);
    return withFileMutationLock(`${file}.plug-${key}.mutation-lock`, fn, {
      fsImpl: fs, isOwnerAlive: () => true,
      busyError: () => Object.assign(new Error('Smart plug device is busy.'), { code: 'SMART_PLUG_SYNC_BUSY' })
    });
  }
  return { read, write, withLock, withPlugLock };
}

module.exports = { createSmartPlugStore };
