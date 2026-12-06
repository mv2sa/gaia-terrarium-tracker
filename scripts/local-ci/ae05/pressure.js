'use strict';

const fs = require('fs');

const MAX_PROC_BYTES = 64 * 1024;
const GIB = 1024 ** 3;
const INTERVAL_MS = 60_000;
const MAX_GAP_MS = 5_000;

function readBounded(path) {
  const fd = fs.openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(MAX_PROC_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_PROC_BYTES) throw new Error('proc file too large');
    return buffer.toString('utf8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function integerField(text, name, suffix) {
  const matches = [...text.matchAll(new RegExp(`^${name}:?\\s+(\\d+)${suffix}\\s*$`, 'gm'))];
  if (matches.length !== 1) throw new Error('missing or duplicate field');
  const value = Number(matches[0][1]);
  if (!Number.isSafeInteger(value)) throw new Error('invalid field');
  return value;
}

function psiField(text, name) {
  const lines = text.split('\n').filter((line) => new RegExp(`^${name}\\s`).test(line));
  if (lines.length !== 1) throw new Error('missing or duplicate PSI');
  const matches = [...lines[0].matchAll(/(?:^|\s)avg10=(\d+(?:\.\d+)?)(?=\s|$)/g)];
  if (matches.length !== 1) throw new Error('invalid PSI');
  const value = Number(matches[0][1]);
  if (!Number.isFinite(value) || value > 100) throw new Error('invalid PSI');
  return value;
}

function samplePressure() {
  try {
    const mem = readBounded('/proc/meminfo');
    const vm = readBounded('/proc/vmstat');
    const psi = readBounded('/proc/pressure/memory');
    const bytes = (name) => {
      const value = integerField(mem, name, '\\s+kB') * 1024;
      if (!Number.isSafeInteger(value)) throw new Error('invalid byte count');
      return value;
    };
    const sample = {
      memAvailableBytes: bytes('MemAvailable'),
      swapTotalBytes: bytes('SwapTotal'),
      swapFreeBytes: bytes('SwapFree'),
      swapOutPages: integerField(vm, 'pswpout', ''),
      memorySomeAvg10: psiField(psi, 'some'),
      memoryFullAvg10: psiField(psi, 'full'),
    };
    return sample.swapFreeBytes <= sample.swapTotalBytes ? sample : null;
  } catch {
    return null;
  }
}

function sampleTrialTelemetry() {
  try {
    const vm = readBounded('/proc/vmstat');
    const io = readBounded('/proc/pressure/io');
    return {
      swapInPages: integerField(vm, 'pswpin', ''),
      majorFaults: integerField(vm, 'pgmajfault', ''),
      oomKills: integerField(vm, 'oom_kill', ''),
      cpuSomeAvg10: psiField(readBounded('/proc/pressure/cpu'), 'some'),
      ioSomeAvg10: psiField(io, 'some'),
      ioFullAvg10: psiField(io, 'full'),
    };
  } catch (_) { return null; }
}

function createPressureGuard({ requiredBytes } = {}) {
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes <= 0 ||
      !Number.isSafeInteger(requiredBytes + 4 * GIB)) {
    throw new TypeError('requiredBytes must be a positive safe integer with room for reserve');
  }
  let start = null;
  let previousTime = null;
  let previousSwapOut = null;
  function reset() {
    start = null;
    previousTime = null;
    previousSwapOut = null;
  }
  function observe(sample, nowMs) {
    const integer = (value) => Number.isSafeInteger(value) && value >= 0;
    const psi = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    if (!sample || sample.storageReady !== true || !Number.isFinite(nowMs) || nowMs < 0 ||
        !integer(sample.memAvailableBytes) || !integer(sample.swapTotalBytes) ||
        !integer(sample.swapFreeBytes) || sample.swapFreeBytes > sample.swapTotalBytes ||
        !integer(sample.swapOutPages) || !psi(sample.memorySomeAvg10) ||
        !psi(sample.memoryFullAvg10) ||
        sample.memAvailableBytes < requiredBytes + 4 * GIB ||
        (sample.swapTotalBytes > 0 && sample.swapFreeBytes < 2 * GIB) ||
        sample.memorySomeAvg10 > 5 || sample.memoryFullAvg10 > 0.5) {
      reset();
      return false;
    }
    if (previousTime !== null &&
        (nowMs < previousTime || nowMs - previousTime > MAX_GAP_MS ||
         sample.swapOutPages !== previousSwapOut)) {
      reset();
    }
    if (start === null) start = nowMs;
    previousTime = nowMs;
    previousSwapOut = sample.swapOutPages;
    return nowMs - start >= INTERVAL_MS;
  }
  return { observe, reset };
}

module.exports = { samplePressure, sampleTrialTelemetry, createPressureGuard };
