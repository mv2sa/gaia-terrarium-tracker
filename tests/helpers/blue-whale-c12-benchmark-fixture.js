'use strict';

const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { RESTIC_PINNED_SHA256 } = require('../../lib/backup-engine-restic');

function toolBindingPorts(binaryBytes, imaging) {
  const image = Buffer.from('compiled fixture');
  const opened = new Set();
  let nextFd = 1000000;
  const imagingStat = () => ({ dev: 1, ino: 1, uid: 0, mode: 0o100644, nlink: 1,
    size: image.length, mtimeMs: 1, ctimeMs: 1, isFile: () => true, isSymbolicLink: () => false });
  return {
    fs: { ...fs,
      realpathSync: filename => filename === imaging ? filename : fs.realpathSync(filename),
      lstatSync: filename => filename === imaging ? imagingStat() : fs.lstatSync(filename),
      openSync: (filename, ...args) => {
        if (filename !== imaging) return fs.openSync(filename, ...args);
        const fd = nextFd++; opened.add(fd); return fd;
      },
      fstatSync: fd => opened.has(fd) ? imagingStat() : fs.fstatSync(fd),
      readSync: (fd, buffer, offset, length, position) => {
        if (!opened.has(fd)) return fs.readSync(fd, buffer, offset, length, position);
        return image.copy(buffer, offset, position, position + length);
      },
      closeSync: fd => { if (!opened.delete(fd)) fs.closeSync(fd); }
    },
    crypto: {
      // Only a test-injected filesystem/runner uses this synthetic pin. Production uses Node crypto.
      createHash: algorithm => {
        const real = crypto.createHash(algorithm); const expected = Buffer.from(binaryBytes);
        let count = 0, matches = true;
        return { update(bytes) {
          matches = matches && count + bytes.length <= expected.length &&
            Buffer.from(bytes).equals(expected.subarray(count, count + bytes.length));
          count += bytes.length; real.update(bytes); return this;
        }, digest(encoding) { return matches && count === expected.length
            ? RESTIC_PINNED_SHA256 : real.digest(encoding); } };
      }
    }
  };
}

function profileFixture(plan, control = {}) {
  const locations = { archiveRoot: path.join(plan.archiveParent, `bw-c12-${plan.runId}`),
    ssdRoot: path.join(plan.ssdParent, `bw-c12-${plan.runId}`) };
  const state = { actions: [], reports: new Map(), hasAppend: false, hidden: false,
    snapshots: new Map(), readbacks: new Map(), repositories: new Map(), measured: [], nextId: 1 };
  let generated;
  const sum = files => files.reduce((total, file) => total + file.size, 0);
  const current = () => state.hasAppend ? [...generated.initial, ...generated.append] : generated.initial;
  const measuredBySpawn = new WeakMap();
  const failure = code => Object.assign(Error(code), { code });
  const io = {
    createRoots: jest.fn(() => locations),
    mkdir: jest.fn(name => { state.actions.push(['mkdir', name]); return name; }),
    password: jest.fn(name => state.actions.push(['password', name])),
    capacity: jest.fn(async check => { check(); return { status: 'sufficient' }; }),
    availableMemory: jest.fn(() => 32 * 1024 ** 3),
    captureBindings: jest.fn(async () => ({ sha256: 'd'.repeat(64), inputs: [], tools: [] })),
    publish: jest.fn((name, value) => { state.reports.set(name, structuredClone(value)); return true; }),
    retire: jest.fn(names => {
      if (!state.reports.has(`trial-${state.repositories.size}.json`)) throw failure('C12_REPORT_FAILED');
      state.actions.push(['retire', ...names]);
    }),
    withholdSource: jest.fn((sourceRoot, ordinal) => {
      state.hidden = true; state.actions.push(['withhold', ordinal]);
      return { sourceRoot, hidden: `${sourceRoot}-withheld`, container: path.join(locations.archiveRoot, `withheld-${ordinal}`) };
    }),
    restoreSource: jest.fn(() => { state.hidden = false; state.actions.push(['restore-source']); }),
    assertRoots: jest.fn(),
    close: jest.fn(() => state.actions.push(['close']))
  };
  const source = {
    generateC12Corpus: jest.fn(async options => {
      const count = options.initialDays * options.framesPerDay;
      const appendCount = options.appendDays * options.framesPerDay;
      const size = options.calibration ? 1024 : 1041674;
      const files = (length, offset) => Array.from({ length }, (_, index) => ({
        path: `timelapse/2025/01/01/bench${index + offset}_20250101000000.jpg`,
        size, sha256: 'b'.repeat(64), mtimeMs: 1735689600000
      }));
      generated = { sourceRoot: path.join(locations.archiveRoot, 'source'),
        appendRoot: path.join(locations.archiveRoot, 'append-staging'),
        initial: files(count, 0), append: files(appendCount, count),
        generation: { status: options.calibration ? 'CALIBRATION_ONLY' : 'GENERATED', totalFiles: count + appendCount } };
      return generated;
    }),
    verifyC12Tree: jest.fn(async options => {
      const actual = state.readbacks.get(options.root) || current();
      if (actual.length !== options.expectedFiles.length || sum(actual) !== sum(options.expectedFiles)) {
        throw failure('C12_SOURCE_MISMATCH');
      }
      state.actions.push(['verify', options.root, actual.length]);
      return { fileCount: actual.length, payloadBytes: sum(actual), sourceReadBytes: sum(actual) };
    }),
    applyC12Append: jest.fn(async () => {
      state.hasAppend = true; state.actions.push(['append']);
      return { bytesRead: sum(generated.append) * 2, bytesWritten: sum(generated.append) };
    }),
    resetC12Append: jest.fn(async () => { state.hasAppend = false; state.actions.push(['reset']); }),
    measureC12Allocation: jest.fn(async ({ root }) => {
      const repo = state.repositories.get(root);
      const initial = sum(generated.initial) + 1024;
      const allocatedBytes = repo.backups < 2 ? initial : repo.backups === 2
        ? initial + (control.noChangeGrowth || 16)
        : initial + (control.noChangeGrowth || 16) + sum(generated.append) + 32;
      return { allocatedBytes, logicalBytes: allocatedBytes, fileCount: 1, entryCount: 1 };
    })
  };
  const measurement = {
    createC12MeasuredSpawn: jest.fn(options => {
      const observations = [];
      function record(verb) {
        const value = { nativeRssBytes: control.rss || 95 * 1024 ** 2, nativeCpuUserUs: 1000,
          nativeCpuSystemUs: 50, elapsedMs: 20, groupQuiescent: true,
          trace: { status: options.traced ? 'COMPLETE' : 'UNAVAILABLE',
            sourceReadBytes: options.traced ? verb === 'backup' ? sum(current()) :
              (verb === 'restore' && control.restoreReadsSource ? 1 : 0) : null } };
        observations.push(value); return value;
      }
      function spawn(_binary, args) {
        const value = record(args[0]);
        const child = new EventEmitter();
        child.stdout = Readable.from([Buffer.from('{}\n')]);
        child.stderr = Readable.from(control.stderrBytes ? [Buffer.alloc(control.stderrBytes)] : []);
        child.kill = jest.fn(() => false);
        child.measurement = Promise.resolve(value);
        queueMicrotask(() => child.emit('close', control.listingExit || 0, null));
        return child;
      }
      measuredBySpawn.set(spawn, record);
      const result = { spawn, finish: jest.fn(async () => [...observations]),
        get measurements() { return [...observations]; } };
      state.measured.push(result); return result;
    })
  };
  const createResticRepository = jest.fn(options => {
    const record = measuredBySpawn.get(options.spawn);
    let repo = state.repositories.get(options.repositoryDir);
    if (!repo) { repo = { backups: 0 }; state.repositories.set(options.repositoryDir, repo); }
    return {
      initialize: jest.fn(async () => { record('init'); return { initialized: true }; }),
      backup: jest.fn(async input => {
        record('backup'); repo.backups++;
        state.actions.push(['backup', input.inputDir, current().length]);
        const id = (state.nextId++).toString(16).padStart(64, '0');
        state.snapshots.set(id, [...current()]); return { nativeId: control.invalidId ? 'latest' : id };
      }),
      verify: jest.fn(async () => { record('check'); return { verified: true }; }),
      restore: jest.fn(async input => {
        if (!state.hidden || Object.hasOwn(input, 'inputDir')) throw failure('C12_RESTORE_SOURCE_READ');
        record('restore'); state.actions.push(['readback', input.nativeId]);
        state.readbacks.set(input.targetDir, control.wrongReadback ? [...current()] : state.snapshots.get(input.nativeId));
        return { restored: true };
      })
    };
  });
  const inspectC12Snapshot = jest.fn(async options => {
    for await (const _chunk of options.chunks) { /* Model complete drain of the native listing. */ }
    const actual = state.snapshots.get(options.nativeId);
    if (!actual || actual.length !== options.expectedFiles.length) throw failure('C12_READBACK_MISMATCH');
    state.actions.push(['inspect', options.nativeId]);
    return { nativeId: options.nativeId, fileCount: actual.length, payloadBytes: sum(actual) };
  });
  return { state, io, ports: { source, measurement, createResticRepository, inspectC12Snapshot },
    nodeHwm: () => control.nodeHwm || 128 * 1024 ** 2 };
}

module.exports = { profileFixture, toolBindingPorts };
