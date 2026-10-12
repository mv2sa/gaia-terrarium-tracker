'use strict';

// Real multi-process contention & durability evidence for the shared observation mutation lock
// (issue #238 PR4B0). These tests spawn genuine Node child processes that mutate ONE
// observation file concurrently through the retained store, proving the cross-process
// lock actually serializes writers: no lost rows, no duplicate check-and-append, and
// a concurrent reader only ever observes a complete (never half-rewritten) file.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const STORE = path.join(REPO_ROOT, 'lib', 'observation-log-store.js');
const FILE = '2026-07-19-observations.jsonl';

let root;
let obsDir;
let obsFile;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-mp-'));
  obsDir = path.join(root, 'observations');
  fs.mkdirSync(obsDir, { recursive: true });
  obsFile = path.join(obsDir, FILE);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function nodeAppendWorkerScript() {
  return `
    const { createObservationLogStore } = require(${JSON.stringify(STORE)});
    const [dir, file, worker, count] = process.argv.slice(2);
    const store = createObservationLogStore();
    (async () => {
      for (let i = 0; i < Number(count); i += 1) {
        await store.appendObservationEntry(dir, file, { worker, i, lang: 'node' });
      }
    })().catch(err => { console.error(err); process.exit(1); });
  `;
}

function readRows() {
  const raw = fs.readFileSync(obsFile, 'utf8');
  // A durably-appended log always ends with a newline: no torn final line.
  expect(raw.endsWith('\n')).toBe(true);
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

describe('observation lock — multi-process contention', () => {
  test('concurrent Node writers never lose or tear an appended row', () => {
    const workerFile = path.join(root, 'node-append-worker.js');
    fs.writeFileSync(workerFile, nodeAppendWorkerScript());
    const WORKERS = 5;
    const PER = 40;

    const children = Array.from({ length: WORKERS }, (_, w) =>
      spawn('node', [workerFile, obsDir, FILE, `node-${w}`, String(PER)], { stdio: 'inherit' }));

    return Promise.all(children.map(child => new Promise((resolve, reject) => {
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    }))).then(() => {
      const rows = readRows();
      expect(rows).toHaveLength(WORKERS * PER);
      // Every (worker, i) pair appears exactly once — no lost writes, no duplicates.
      const seen = new Set(rows.map(r => `${r.worker}:${r.i}`));
      expect(seen.size).toBe(WORKERS * PER);
    });
  }, 60000);

  test('independent Node writer groups interleave safely on one file', () => {
    const workerFile = path.join(root, 'node-append-worker.js');
    fs.writeFileSync(workerFile, nodeAppendWorkerScript());
    const PER = 40;
    const NODE_WORKERS = 3;

    const children = [
      ...Array.from({ length: NODE_WORKERS }, (_, w) =>
        spawn('node', [workerFile, obsDir, FILE, `node-${w}`, String(PER)], { stdio: 'inherit' })),
      spawn('node', [workerFile, obsDir, FILE, 'independent', String(PER)], { stdio: 'inherit' })
    ];

    return Promise.all(children.map(child => new Promise((resolve, reject) => {
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    }))).then(() => {
      const rows = readRows();
      expect(rows).toHaveLength((NODE_WORKERS + 1) * PER);
      const byLang = rows.reduce((acc, r) => ({ ...acc, [r.lang]: (acc[r.lang] || 0) + 1 }), {});
      expect(byLang.node).toBe((NODE_WORKERS + 1) * PER);
      expect(rows.filter(row => row.worker === 'independent')).toHaveLength(PER);
      const seen = new Set(rows.map(r => `${r.worker}:${r.i}`));
      expect(seen.size).toBe((NODE_WORKERS + 1) * PER);
    });
  }, 60000);

  test('an independent reader never observes a partially-rewritten file', () => {
    // Seed a log, then concurrently: one child continuously rewrites a field on every entry while the
    // test process reads the file in a tight loop. The atomic temp+rename store guarantees each read
    // parses as a complete document (all lines valid JSON) — never a torn mid-rewrite state.
    const SEED = 30;
    const seedRows = Array.from({ length: SEED }, (_, i) => JSON.stringify({ image: `frame-${i}.jpg`, v: 0 }));
    fs.writeFileSync(obsFile, seedRows.join('\n') + '\n');

    const rewriterScript = `
      const { createObservationLogStore } = require(${JSON.stringify(STORE)});
      const store = createObservationLogStore();
      (async () => {
        for (let pass = 1; pass <= 60; pass += 1) {
          await store.rewriteObservationEntries(${JSON.stringify(obsDir)}, ${JSON.stringify(FILE)}, {
            map: entry => ({ ...entry, v: pass })
          });
        }
      })().catch(err => { console.error(err); process.exit(1); });
    `;
    const rewriterFile = path.join(root, 'rewriter.js');
    fs.writeFileSync(rewriterFile, rewriterScript);
    const child = spawn('node', [rewriterFile], { stdio: 'inherit' });

    let reads = 0;
    let torn = 0;
    let settled = false;
    const done = new Promise((resolve, reject) => {
      child.on('exit', code => { settled = true; return code === 0 ? resolve() : reject(new Error(`rewriter exited ${code}`)); });
    });
    const readLoop = async () => {
      while (!settled) {
        try {
          const raw = fs.readFileSync(obsFile, 'utf8');
          reads += 1;
          const rows = raw.split('\n').filter(Boolean);
          for (const line of rows) JSON.parse(line); // throws on a torn line
          if (rows.length !== SEED) torn += 1; // a wrong row count would also be a torn state
        } catch (_) {
          torn += 1;
        }
        await new Promise(resolve => setImmediate(resolve)); // yield so the child's IO progresses
      }
    };

    return Promise.all([done, readLoop()]).then(() => {
      expect(reads).toBeGreaterThan(0);
      expect(torn).toBe(0);
      const finalRows = readRows();
      expect(finalRows).toHaveLength(SEED);
      expect(finalRows.every(r => r.v === 60)).toBe(true);
    });
  }, 60000);

  test('a Node rewriter and independent appender share one file without losing an append or tearing a row', () => {
    const SEED = 10;
    const APPENDS = 30;
    fs.writeFileSync(obsFile, Array.from({ length: SEED }, (_, i) => JSON.stringify({ image: `frame-${i}.jpg`, v: 0 })).join('\n') + '\n');

    const rewriterScript = `
      const { createObservationLogStore } = require(${JSON.stringify(STORE)});
      const store = createObservationLogStore();
      (async () => {
        for (let pass = 1; pass <= 60; pass += 1) {
          await store.rewriteObservationEntries(${JSON.stringify(obsDir)}, ${JSON.stringify(FILE)}, { map: entry => ({ ...entry, v: pass }) });
        }
      })().catch(err => { console.error(err); process.exit(1); });
    `;
    const rewriterFile = path.join(root, 'rewriter-crosslang.js');
    fs.writeFileSync(rewriterFile, rewriterScript);
    const appendFile = path.join(root, 'independent-appender.js');
    fs.writeFileSync(appendFile, nodeAppendWorkerScript());

    const children = [
      spawn('node', [rewriterFile], { stdio: 'inherit' }),
      spawn('node', [appendFile, obsDir, FILE, 'appender', String(APPENDS)], { stdio: 'inherit' })
    ];
    return Promise.all(children.map(child => new Promise((resolve, reject) => {
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    }))).then(() => {
      const rows = readRows();
      // Every original frame and every independently appended row survives exactly once.
      expect(rows).toHaveLength(SEED + APPENDS);
      const originals = rows.filter(r => /^frame-\d+\.jpg$/.test(r.image));
      const appended = rows.filter(r => r.worker === 'appender');
      expect(originals).toHaveLength(SEED);
      expect(appended).toHaveLength(APPENDS);
      expect(new Set(appended.map(r => r.i)).size).toBe(APPENDS);
    });
  }, 60000);

  test('concurrent conditional check-and-append yields exactly one row for a duplicate image', () => {
    const workerScript = `
      const { createObservationLogStore } = require(${JSON.stringify(STORE)});
      const [dir, file, worker] = process.argv.slice(2);
      const store = createObservationLogStore();
      (async () => {
        // Every worker races to append the SAME image, but only if no writer has appended it yet. The
        // check + append run in one locked critical section, so exactly one worker may ever win.
        await store.conditionalAppendObservationEntry(dir, file, entries =>
          entries.some(e => e.image === 'dupe.jpg')
            ? { result: { appended: false } }
            : { append: { image: 'dupe.jpg', worker }, result: { appended: true } });
      })().catch(err => { console.error(err); process.exit(1); });
    `;
    const workerFile = path.join(root, 'dedup-worker.js');
    fs.writeFileSync(workerFile, workerScript);
    const WORKERS = 6;
    const children = Array.from({ length: WORKERS }, (_, w) =>
      spawn('node', [workerFile, obsDir, FILE, `node-${w}`], { stdio: 'inherit' }));

    return Promise.all(children.map(child => new Promise((resolve, reject) => {
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    }))).then(() => {
      const rows = readRows();
      const dupes = rows.filter(r => r.image === 'dupe.jpg');
      expect(dupes).toHaveLength(1); // exactly one winner — no duplicate check-and-append
    });
  }, 60000);

  test('a stale lock left by a dead holder is reclaimed by competing Node writers', () => {
    const { observationLockDir } = require('../lib/observation-lock');
    // Simulate a holder that acquired the lock and was killed: a lock directory whose lease has already
    // expired. Competing writers must reclaim it (tombstone + re-verify + re-acquire) and
    // still append cleanly after a dead holder.
    const lockDir = observationLockDir(obsDir, FILE);
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: 2147483000,
      token: 'dead-holder',
      createdAt: new Date(Date.now() - 120000).toISOString(),
      leaseUntil: new Date(Date.now() - 60000).toISOString()
    }));

    const nodeScript = `
      const { createObservationLogStore } = require(${JSON.stringify(STORE)});
      createObservationLogStore().appendObservationEntry(${JSON.stringify(obsDir)}, ${JSON.stringify(FILE)}, { worker: 'node', lang: 'node' })
        .catch(err => { console.error(err); process.exit(1); });
    `;
    const nodeFile = path.join(root, 'reclaim-node.js');
    fs.writeFileSync(nodeFile, nodeScript);
    const otherFile = path.join(root, 'reclaim-other.js');
    fs.writeFileSync(otherFile, nodeAppendWorkerScript());

    const children = [
      spawn('node', [nodeFile], { stdio: 'inherit' }),
      spawn('node', [otherFile, obsDir, FILE, 'other', '1'], { stdio: 'inherit' })
    ];
    return Promise.all(children.map(child => new Promise((resolve, reject) => {
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
    }))).then(() => {
      const rows = readRows();
      expect(rows).toHaveLength(2); // both writers reclaimed the stale lock and appended
      expect(new Set(rows.map(r => r.worker))).toEqual(new Set(['node', 'other']));
      // The lock is released (removed) once both writers finish — no wedged lock left behind.
      expect(fs.existsSync(lockDir)).toBe(false);
    });
  }, 60000);

  test('every reader snapshot is wholly one rewrite generation, never a mix of old and new', () => {
    const SEED = 30;
    fs.writeFileSync(obsFile, Array.from({ length: SEED }, (_, i) => JSON.stringify({ image: `frame-${i}.jpg`, v: 0 })).join('\n') + '\n');
    const PASSES = 80;
    const rewriterScript = `
      const { createObservationLogStore } = require(${JSON.stringify(STORE)});
      const store = createObservationLogStore();
      (async () => {
        for (let pass = 1; pass <= ${PASSES}; pass += 1) {
          await store.rewriteObservationEntries(${JSON.stringify(obsDir)}, ${JSON.stringify(FILE)}, { map: entry => ({ ...entry, v: pass }) });
        }
      })().catch(err => { console.error(err); process.exit(1); });
    `;
    const rewriterFile = path.join(root, 'rewriter-generation.js');
    fs.writeFileSync(rewriterFile, rewriterScript);
    const child = spawn('node', [rewriterFile], { stdio: 'inherit' });

    let reads = 0;
    let mixed = 0;
    let settled = false;
    const done = new Promise((resolve, reject) => {
      child.on('exit', code => { settled = true; return code === 0 ? resolve() : reject(new Error(`rewriter exited ${code}`)); });
    });
    const readLoop = async () => {
      while (!settled) {
        try {
          const rows = fs.readFileSync(obsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
          reads += 1;
          // The atomic temp+rename swap means a snapshot is EITHER entirely the previous generation OR
          // entirely the next one — every row must share a single `v`, never a half-applied mixture.
          if (new Set(rows.map(r => r.v)).size !== 1) mixed += 1;
        } catch (_) {
          mixed += 1; // a torn/unparseable snapshot is also a forbidden mixed state
        }
        await new Promise(resolve => setImmediate(resolve));
      }
    };

    return Promise.all([done, readLoop()]).then(() => {
      expect(reads).toBeGreaterThan(0);
      expect(mixed).toBe(0);
      const finalRows = readRows();
      expect(finalRows.every(r => r.v === PASSES)).toBe(true);
    });
  }, 60000);
});
