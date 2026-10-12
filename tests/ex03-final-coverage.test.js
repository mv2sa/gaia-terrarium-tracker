'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTimelapseService } = require('../lib/services/timelapse');

describe('latest camera selection retains a stronger previously enumerated candidate', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'ex03-final-coverage-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each(['older mtime', 'equal mtime and later filename'])('later entry with %s cannot replace the current winner', reason => {
    const directory = path.join(root, '2026/09/07');
    fs.mkdirSync(directory, { recursive: true });
    const winner = 'North Door_20260907120000.jpg';
    const later = 'North Door_20260907130000.jpg';
    fs.writeFileSync(path.join(directory, winner), 'winning original bytes');
    fs.writeFileSync(path.join(directory, later), 'later original bytes');
    const latestTime = new Date('2026-09-07T14:00:00Z');
    const otherTime = reason === 'older mtime' ? new Date('2026-09-07T13:00:00Z') : latestTime;
    fs.utimesSync(path.join(directory, winner), latestTime, latestTime);
    fs.utimesSync(path.join(directory, later), otherTime, otherTime);
    const close = jest.fn();
    const seen = [];
    const io = { ...fs, opendirSync(file, options) {
      if (file !== directory) return fs.opendirSync(file, options);
      // Directory order is unspecified. Reorder real Dirents, not fabricated
      // metadata, to cover a legitimate winner-first filesystem enumeration.
      const entries = fs.readdirSync(file, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      let offset = 0;
      return { readSync() {
        const entry = entries[offset++];
        if (!entry) return null;
        seen.push(entry.name);
        return entry;
      }, closeSync: close };
    } };
    const service = createTimelapseService({ fs: io, path, timelapseDir: root,
      loadRegistry: () => ({ terrariums: [{ id: 'arbitrary-north', camera_prefix: 'North Door' }] }) });

    expect(service.findLatestImage('North Door', { strict: true })).toBe(path.join(directory, winner));
    expect(seen).toEqual([winner, later]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(directory, winner), 'utf8')).toBe('winning original bytes');
    expect(fs.readFileSync(path.join(directory, later), 'utf8')).toBe('later original bytes');
  });
});
