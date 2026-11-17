'use strict';

const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const { RESTIC_SHA256, createC12MeasuredSpawn } = require('./blue-whale-c12-measurement');

const BIN = '/fixture/bin/restic';
const SOURCE = '/fixture/source';
const SPOOL = '/fixture/spool';
const REPO = '/fixture/repository';
const PID = 1200;
const NATIVE_PID = 1201;

function stat(directory, overrides = {}) {
  return { dev: 1, ino: directory ? 10 : 20, uid: process.getuid(), nlink: 1,
    mode: directory ? 0o40700 : 0o100700, size: 32,
    isDirectory: () => directory, isFile: () => !directory, isSymbolicLink: () => false,
    ...overrides };
}

function fixture(overrides = {}) {
  let nextFd = 100;
  let nonce = 0;
  const files = new Map();
  const fds = new Map();
  const processes = [];
  const commands = [];
  const signal = jest.fn(() => true);
  const rss = jest.fn(() => 32 * 1024 * 1024);
  const filesystem = {
    constants: fs.constants,
    realpathSync: jest.fn(value => value),
    lstatSync: jest.fn(value => {
      if (files.has(value)) return files.get(value).stat;
      return stat(value !== BIN);
    }),
    readFileSync: jest.fn(() => Buffer.from('unit-only fake binary bytes')),
    openSync: jest.fn((name, flags) => {
      if (flags & fs.constants.O_CREAT) {
        if (files.has(name)) throw Object.assign(new Error('collision'), { code: 'EEXIST' });
        files.set(name, { stat: stat(false, { mode: 0o100600, ino: nextFd, size: 32 }) });
      }
      if (!files.has(name)) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
      const fd = nextFd++;
      fds.set(fd, files.get(name));
      return fd;
    }),
    fstatSync: jest.fn(fd => fds.get(fd).stat),
    closeSync: jest.fn(fd => {
      if (!fds.delete(fd)) throw new Error('unit descriptor closed twice');
    }),
    createReadStream: jest.fn((_name, options) => {
      const stream = Readable.from([Buffer.from('unit trace\n')]);
      stream.once('close', () => filesystem.closeSync(options.fd));
      return stream;
    })
  };
  const groupPorts = {
    readLeaderIdentity: jest.fn(() => ({ pid: PID, session: PID, startTicks: '100' })),
    listOwnedGroup: jest.fn(() => [PID, NATIVE_PID]),
    readProcStat: jest.fn(() => ({ processGroup: PID, session: PID, startTicks: '101' })),
    settleOwnedGroup: jest.fn(async () => ({ quiescent: true, hadSurvivors: false })),
    childDependencies: () => ({ signalOwnedGroup: signal, readRssBytes: rss })
  };
  const dependencies = {
    fs: filesystem,
    crypto: {
      // This admission fake is used only with a fake spawn; it cannot run a native executable.
      createHash: () => ({ update() { return this; }, digest: () => RESTIC_SHA256 }),
      randomBytes: length => Buffer.alloc(length, ++nonce)
    },
    groups: groupPorts,
    spawn: jest.fn((command, args, options) => {
      commands.push({ command, args, options });
      const proc = new EventEmitter();
      proc.pid = PID;
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.stdio = [null, proc.stdout, proc.stderr, null, new PassThrough()];
      proc.kill = jest.fn(() => true);
      processes.push(proc);
      return proc;
    }),
    collectTrace: jest.fn(async ({ chunks }) => {
      for await (const _chunk of chunks) { /* Consume the owned fake spool as the real collector does. */ }
      return Object.freeze({ status: 'COMPLETE', sourceReadBytes: 12 });
    }),
    ...overrides
  };
  const config = {
    binaryPath: BIN, sourceRoot: SOURCE, spoolRoot: SPOOL, traced: true,
    limits: { maxTraceBytes: 1048576, maxLineBytes: 4096, maxPendingCalls: 64,
      maxSourceReadBytes: 1048576, maxNativeRssBytes: 128 * 1024 * 1024, settlementMs: 20 }
  };
  function make(change = {}, ports = {}) {
    return createC12MeasuredSpawn({ ...config, ...change }, { ...dependencies, ...ports });
  }
  function start(proc = processes.at(-1)) { proc.emit('spawn'); }
  async function complete(options = {}) {
    const proc = processes.at(-1);
    if (options.spawn !== false) start(proc);
    const code = options.code ?? 0;
    const frame = options.frame ?? Buffer.from(`${JSON.stringify({ type: 'started', pid: NATIVE_PID })}\n` +
      `${JSON.stringify({ type: 'completed', pid: NATIVE_PID, exitCode: code, signal: null,
        rssBytes: options.rssBytes ?? 64 * 1024 * 1024, userCpuUs: 100, systemCpuUs: 20 })}\n`);
    proc.stdio[4].end(frame);
    proc.stdout.end(); proc.stderr.end();
    await new Promise(resolve => setImmediate(resolve));
    proc.emit('close', code, options.signal ?? null);
  }
  return { config, dependencies, fs: filesystem, groups: groupPorts, files, fds,
    processes, commands, signal, rss, make, start, complete };
}

module.exports = { fixture, stat, BIN, SOURCE, SPOOL, REPO, PID, NATIVE_PID };
