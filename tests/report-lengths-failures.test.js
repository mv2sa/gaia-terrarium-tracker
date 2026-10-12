'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { residentLengthsReport } = require('../lib/resident-length-report');

const TERRARIUM = 'failure-tank';
const PERIOD = { startDate: '2026-10-10', endDate: '2026-10-10' };
const READ_FAILURE_MARKDOWN = '## 📏 Resident Length History\n\n*Resident lengths could not be loaded.*\n\n';

function setup() {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-length-failure-'));
  const terrariumDir = path.join(notesDir, TERRARIUM);
  const careDir = path.join(terrariumDir, 'care');
  fs.mkdirSync(careDir, { recursive: true });
  return { notesDir, terrariumDir, careDir, ledgerPath: path.join(careDir, 'resident-lengths.jsonl') };
}

function event() {
  return {
    version: 1, type: 'resident_length', record_id: '550e8400-e29b-41d4-a716-446655440099', corrects: null,
    terrarium_id: TERRARIUM, resident_id: 'gecko-a', context_epoch: 'a'.repeat(64),
    measurement_type: 'svl', measurement_label: null, series_key: 'svl', source_value: '110', source_unit: 'mm',
    millimetres: '110', measured_date: '2026-10-10', entered_at: '2026-10-10T12:00:00.000Z',
    note: 'Fixture record', actor: { kind: 'keeper', label: 'Keeper' }, request_hash: 'b'.repeat(64)
  };
}

function failureReport(careDir, options = {}) {
  const logger = { error: jest.fn() };
  const result = residentLengthsReport(careDir, TERRARIUM, PERIOD, { fs, logger, ...options });
  expect(result).toMatchObject({ records: [], unavailable: true, reason: 'source_unavailable', markdown: READ_FAILURE_MARKDOWN });
  expect(JSON.stringify(result)).not.toMatch(/\/home\/|\/tmp\/|EACCES|READ_LIMIT|LEDGER_CHANGED|PATH_UNSAFE/);
  return result;
}

afterEach(() => jest.restoreAllMocks());

test('hardlinked ledger is rejected by the canonical anchored reader without changing either source link', () => {
  const { notesDir, careDir, ledgerPath } = setup();
  const linkPath = path.join(careDir, 'hardlink.jsonl');
  try {
    const source = Buffer.from(`${JSON.stringify(event())}\n`);
    fs.writeFileSync(ledgerPath, source);
    fs.linkSync(ledgerPath, linkPath);
    failureReport(careDir);
    expect(fs.readFileSync(ledgerPath)).toEqual(source);
    expect(fs.readFileSync(linkPath)).toEqual(source);
  } finally {
    fs.rmSync(notesDir, { recursive: true, force: true });
  }
});

test('symlinked enclosure root is rejected without reading or changing the target ledger', () => {
  const { notesDir, terrariumDir, careDir, ledgerPath } = setup();
  const source = Buffer.from(`${JSON.stringify(event())}\n`);
  const symlinkedNotes = `${notesDir}-symlink`;
  try {
    fs.writeFileSync(ledgerPath, source);
    fs.symlinkSync(notesDir, symlinkedNotes, 'dir');
    const symlinkedCareDir = path.join(symlinkedNotes, TERRARIUM, 'care');
    failureReport(symlinkedCareDir);
    expect(fs.readFileSync(ledgerPath)).toEqual(source);
    expect(fs.realpathSync(terrariumDir)).toBe(terrariumDir);
  } finally {
    fs.rmSync(symlinkedNotes, { force: true });
    fs.rmSync(notesDir, { recursive: true, force: true });
  }
});

test('oversized metadata and a canonical read close error fail closed without large allocations', () => {
  const { notesDir, careDir, ledgerPath } = setup();
  try {
    const source = Buffer.from(`${JSON.stringify(event())}\n`);
    fs.writeFileSync(ledgerPath, source);
    const oversizedFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'fstatSync') return fd => {
          const stat = target.fstatSync(fd);
          if (target.readlinkSync(`/proc/self/fd/${fd}`) !== ledgerPath) return stat;
          return new Proxy(stat, { get(object, key) {
            if (key === 'size') return 50 * 1024 * 1024 + 1;
            const value = Reflect.get(object, key, object);
            return typeof value === 'function' ? value.bind(object) : value;
          } });
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    failureReport(careDir, { fs: oversizedFs });

    const closeErrorFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'closeSync') return fd => {
          const descriptorPath = target.readlinkSync(`/proc/self/fd/${fd}`);
          target.closeSync(fd);
          if (descriptorPath === ledgerPath) throw Object.assign(new Error('private close detail'), { code: 'EIO' });
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    failureReport(careDir, { fs: closeErrorFs });
    expect(fs.readFileSync(ledgerPath)).toEqual(source);
  } finally {
    fs.rmSync(notesDir, { recursive: true, force: true });
  }
});

test('a deliberate concurrent append is rejected and the fixture append is preserved verbatim', () => {
  const { notesDir, careDir, ledgerPath } = setup();
  try {
    const original = Buffer.from(`${JSON.stringify(event())}\n`);
    const fixtureAppend = Buffer.from('external-append\n');
    fs.writeFileSync(ledgerPath, original);
    let appendedByFixture = false;
    const appendDuringReadFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'readSync') return (...args) => {
          const count = target.readSync(...args);
          const descriptorPath = target.readlinkSync(`/proc/self/fd/${args[0]}`);
          if (descriptorPath === ledgerPath && count > 0 && !appendedByFixture) {
            appendedByFixture = true;
            target.appendFileSync(ledgerPath, fixtureAppend);
          }
          return count;
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    failureReport(careDir, { fs: appendDuringReadFs });
    expect(appendedByFixture).toBe(true);
    expect(fs.readFileSync(ledgerPath)).toEqual(Buffer.concat([original, fixtureAppend]));
  } finally {
    fs.rmSync(notesDir, { recursive: true, force: true });
  }
});
