'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBuzzStore } = require('../../lib/buzz-store');

const start = Date.UTC(2026, 0, 1);
const at = minutes => start + minutes * 60000;

function canopy(minute, overrides = {}) {
  return { terrarium: 'Fern House', label: 'Canopy', identity: 'canopy-series',
    sampledAt: minute === null ? null : at(minute), ...overrides };
}

function buzzFixture() {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-test-buzz-'));
  let clock = at(0);
  const openStore = (options = {}) => createBuzzStore({ fs, path, notesDir, now: () => clock, ...options });
  const store = openStore();
  const captures = new Map();
  function sample(row) {
    if (!row || Object.hasOwn(row, 'sequence')) return row;
    if (!Number.isFinite(row.sampledAt)) return { ...row, sequence: null };
    const key = JSON.stringify([row.terrarium, row.label, row.identity]);
    const previous = captures.get(key);
    const sequence = previous?.sampledAt === row.sampledAt ? previous.sequence : (previous?.sequence || 0) + 1;
    captures.set(key, { sampledAt: row.sampledAt, sequence });
    return { ...row, sequence };
  }
  function check(minutes, status, probes = [], extra = {}) {
    clock = at(minutes);
    return store.observe({ at: clock, status, probes: Array.isArray(probes) ? probes.map(sample) : probes,
      hub: 'hub-A', endpoint: 'endpoint-A', ...extra });
  }
  return { store, openStore, check, notesDir, file: path.join(notesDir, 'auth', 'buzz-incidents.json'),
    control: path.join(notesDir, 'auth', 'buzz-monitoring.json'),
    setClock: value => { clock = value; }, close: () => fs.rmSync(notesDir, { recursive: true, force: true }) };
}

module.exports = { at, canopy, buzzFixture };
