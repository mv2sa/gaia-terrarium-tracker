'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { parseMountInfo } = require('../../lib/backup-destination-config');
const { WIRE_FORMAT } = require('../../lib/keeper-continuity-schema');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');

function writeCameraMountWitnessSync(destDir, witnessPath) {
  const fd = fs.openSync(destDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const fdinfo = fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const mntId = /^mnt_id:\s*(\d+)\s*$/m.exec(fdinfo)[1];
    const line = fs.readFileSync('/proc/self/mountinfo', 'utf8')
      .split('\n').find(l => l.split(' ')[0] === mntId);
    const info = parseMountInfo(line)[0];
    fs.writeFileSync(witnessPath, JSON.stringify({
      mount_point: info.mountPoint, root: info.root,
      fs_type: info.fsType, source: info.source, major_minor: info.majorMinor
    }), { mode: 0o600 });
    return witnessPath;
  } finally {
    fs.closeSync(fd);
  }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildStoredZipSync(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, content, isSymlink = false, isEncrypted = false } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = zlib.crc32(dataBuf) >>> 0;
    const flags = isEncrypted ? 1 : 0;
    const method = isEncrypted ? 99 : 0;
    const mode = isSymlink ? 0o120777 : 0o100644;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, dataBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x0314, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(dataBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE((mode << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + dataBuf.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function buildValidSelectiveArchiveSync(tag = 'archive', options = {}) {
  const payload = options.payload !== undefined
    ? (Buffer.isBuffer(options.payload) ? options.payload : Buffer.from(String(options.payload), 'utf8'))
    : Buffer.from(`{"date":"2026-01-01","resident_sighted":true,"tag":"${tag}"}\n`, 'utf8');
  const reg = options.registryBuf || Buffer.from(JSON.stringify({
    default_terrarium: 'primary',
    terrariums: [{ id: 'primary', name: 'Primary', role: 'animal', has_camera: true, has_sensors: true }]
  }), 'utf8');
  const base = options.baselineBuf || Buffer.from(JSON.stringify(migrateLegacyOccupancy({
    baseline: {
      terrarium_id: 'primary',
      bioactive: true,
      residents: [{ id: 'res-1', name: 'Rex', active: true }]
    },
    installationTimezone: 'Etc/UTC',
    migrationInstant: '2026-01-01T00:00:00.000Z'
  })), 'utf8');
  const files = [
    {
      path: 'notes/terrariums.json', category: 'core', terrarium_id: null,
      size: reg.length, sha256: options.corruptChecksum ? '0'.repeat(64) : sha256(reg),
      transform: 'registry-subset-v2', derived_from: 'registry'
    },
    {
      path: 'notes/primary/enclosure_baseline.json', category: 'core', terrarium_id: 'primary',
      size: base.length, sha256: sha256(base), transform: 'verbatim'
    },
    {
      path: 'notes/primary/observations/2026-01-01-observations.jsonl',
      category: 'observations', terrarium_id: 'primary',
      size: payload.length, sha256: sha256(payload), transform: 'verbatim'
    }
  ];
  const manifest = {
    format: WIRE_FORMAT,
    version: 2,
    archive_scope: 'selective',
    generated_at: '2026-01-01T00:00:00.000Z',
    selection: { terrariums: ['primary'], categories: ['core', 'observations'] },
    terrariums: [{ id: 'primary', name: 'Primary', role: 'animal', has_camera: true, has_sensors: true }],
    default_terrarium: 'primary',
    categories: [
      { id: 'core', status: 'included' },
      { id: 'observations', status: 'included' },
      { id: 'reports', status: 'excluded', reason: 'not-selected' },
      { id: 'uploads', status: 'excluded', reason: 'not-selected' },
      { id: 'sensor_cache', status: 'excluded', reason: 'not-selected' },
      { id: 'sensor_authority', status: 'unavailable', reason: 'not-enabled' }
    ],
    exclusions: ['auth-protected-paths'],
    excluded_roots: [],
    exclusions_summary: [],
    omissions: [],
    files,
    sensor_authority: null,
    ...(options.manifestOverrides || {})
  };
  const entries = [
    { name: 'backup-manifest.json', content: options.manifestContent ?? JSON.stringify(manifest) },
    { name: 'notes/terrariums.json', content: reg },
    { name: 'notes/primary/enclosure_baseline.json', content: base },
    { name: 'notes/primary/observations/2026-01-01-observations.jsonl', content: payload },
    ...(options.extraEntries || [])
  ];
  return buildStoredZipSync(entries);
}

module.exports = Object.freeze({ buildStoredZipSync, buildValidSelectiveArchiveSync, writeCameraMountWitnessSync });
