'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { runBoundedCommand, sanitizeEnv, normalizePath } = require('./safety');

const STRACE_BIN = '/usr/bin/strace';
const TIME_BIN = '/usr/bin/time';

function isWithinBoundary(filePath, rootBoundary) {
  if (!filePath || !rootBoundary) return false;
  if (Array.isArray(rootBoundary)) return rootBoundary.some(root => isWithinBoundary(filePath, root));
  const normFile = normalizePath(filePath);
  const normRoot = normalizePath(rootBoundary);
  if (normFile === normRoot) return true;
  return normFile.startsWith(`${normRoot}/`);
}

function parseStraceOutput(straceText, { sourceBoundary, stagingBoundary } = {}) {
  const normSource = sourceBoundary || null;
  const normStaging = stagingBoundary || null;

  const result = {
    status: 'COMPLETE', // 'COMPLETE' | 'INCOMPLETE' | 'UNAVAILABLE'
    source_reads_bytes: 0,
    source_reads_count: 0,
    source_metadata_calls: 0,
    staging_reads_bytes: 0,
    staging_reads_count: 0,
    staging_writes_bytes: 0,
    staging_writes_count: 0,
    staging_metadata_calls: 0,
    other_reads_bytes: 0,
    other_writes_bytes: 0,
    startup_metadata_calls: 0,
    unresolved_resumed: 0,
    unfinished_remaining: 0,
    trace_lines_parsed: 0
  };

  if (!straceText || typeof straceText !== 'string' || straceText.trim().length === 0) {
    result.status = 'UNAVAILABLE';
    return result;
  }

  const pendingByPid = new Map();
  const lines = straceText.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    result.trace_lines_parsed++;

    // Match optional PID prefix: e.g. "2212087 " or "[pid 2212087] "
    const pidMatch = line.match(/^(?:\[pid\s+(\d+)\]\s+|(\d+)\s+)?(.*)$/);
    const pid = (pidMatch && (pidMatch[1] || pidMatch[2])) || 'default';
    const rest = pidMatch ? pidMatch[3] : line;

    // Check for unfinished call: e.g. "pread64(20</tmp/...>, ... <unfinished ...>"
    const unfinishedMatch = rest.match(/^(\w+)\((.*?)<unfinished \.\.\.>$/);
    if (unfinishedMatch) {
      const syscall = unfinishedMatch[1];
      const argsPart = unfinishedMatch[2];
      const fdMatch = argsPart.match(/(\d+)<([^>]+)>/);
      const fdPath = fdMatch ? fdMatch[2].replace(/\s+\(deleted\)$/, '') : null;
      pendingByPid.set(pid, { syscall, path: fdPath });
      continue;
    }

    // Check for resumed call: e.g. "<... pread64 resumed> ""..., 8, 0) = 8"
    const resumedMatch = rest.match(/^<\.\.\.\s+(\w+)\s+resumed>(.*?)\)\s*=\s*(-?\d+)/);
    if (resumedMatch) {
      const syscall = resumedMatch[1];
      const returnVal = parseInt(resumedMatch[3], 10);
      const pending = pendingByPid.get(pid);

      if (pending) {
        pendingByPid.delete(pid);
        const filePath = pending.path;
        if (returnVal > 0 && filePath) {
          accountIo(syscall, filePath, returnVal, normSource, normStaging, result);
        }
      } else {
        result.unresolved_resumed++;
      }
      continue;
    }

    // Check for normal call with return value: e.g. "read(20</tmp/input>, ""..., 34) = 34"
    const callMatch = rest.match(/^(\w+)\((.*?)\)\s*=\s*(-?\d+)/);
    if (callMatch) {
      const syscall = callMatch[1];
      const argsPart = callMatch[2];
      const returnVal = parseInt(callMatch[3], 10);

      // Metadata syscalls: stat, openat, statx, newfstatat
      if (['openat', 'stat', 'statx', 'newfstatat', 'lstat'].includes(syscall)) {
        const pathMatch = argsPart.match(/["']([^"']+)["']/) || argsPart.match(/(\d+)<([^>]+)>/);
         const metaPath = pathMatch ? (pathMatch[2] || pathMatch[1]) : null;
        if (metaPath && normSource && isWithinBoundary(metaPath, normSource)) {
          result.source_metadata_calls++;
        } else if (metaPath && normStaging && isWithinBoundary(metaPath, normStaging)) {
          result.staging_metadata_calls++;
        } else {
          result.startup_metadata_calls++;
        }
        continue;
      }

      if (returnVal <= 0) continue; // Errors or zero-byte operations

      const fdMatch = argsPart.match(/(\d+)<([^>]+)>/);
      if (!fdMatch) continue;

      const filePath = fdMatch[2].replace(/\s+\(deleted\)$/, '');
      accountIo(syscall, filePath, returnVal, normSource, normStaging, result);
    }
  }

  result.unfinished_remaining = pendingByPid.size;
  if (result.unresolved_resumed > 0 || result.unfinished_remaining > 0) {
    result.status = 'INCOMPLETE';
  }

  return result;
}

function accountIo(syscall, filePath, bytes, normSource, normStaging, result) {
  const isRead = ['read', 'pread64', 'pread', 'readv'].includes(syscall);
  const isWrite = ['write', 'pwrite64', 'pwrite', 'writev'].includes(syscall);

  if (isRead) {
    if (normSource && isWithinBoundary(filePath, normSource)) {
      result.source_reads_bytes += bytes;
      result.source_reads_count++;
    } else if (normStaging && isWithinBoundary(filePath, normStaging)) {
      result.staging_reads_bytes += bytes;
      result.staging_reads_count++;
    } else {
      result.other_reads_bytes += bytes;
    }
  } else if (isWrite) {
    if (normStaging && isWithinBoundary(filePath, normStaging)) {
      result.staging_writes_bytes += bytes;
      result.staging_writes_count++;
    } else {
      result.other_writes_bytes += bytes;
    }
  }
}

function parseGnuTimeOutput(timeText) {
  if (!timeText || typeof timeText !== 'string') {
    return { elapsed_s: null, user_cpu_s: null, sys_cpu_s: null, max_rss_kb: null };
  }
  const trimmed = timeText.trim();
  const parts = trimmed.split(',');
  if (parts.length < 4) {
    return { elapsed_s: null, user_cpu_s: null, sys_cpu_s: null, max_rss_kb: null };
  }

  const p0 = parseFloat(parts[0]);
  const p1 = parseFloat(parts[1]);
  const p2 = parseFloat(parts[2]);
  const p3 = parseInt(parts[3], 10);

  if (!Number.isFinite(p0) || p0 < 0 ||
      !Number.isFinite(p1) || p1 < 0 ||
      !Number.isFinite(p2) || p2 < 0 ||
      !Number.isInteger(p3) || p3 < 0) {
    return { elapsed_s: null, user_cpu_s: null, sys_cpu_s: null, max_rss_kb: null };
  }

  return {
    elapsed_s: p0,
    user_cpu_s: p1,
    sys_cpu_s: p2,
    max_rss_kb: p3
  };
}

function readProcIo(pid = 'self') {
  try {
    const ioPath = `/proc/${pid}/io`;
    if (!fs.existsSync(ioPath)) return null;
    const content = fs.readFileSync(ioPath, 'utf8');
    const stats = {};
    for (const line of content.split('\n')) {
      const parts = line.split(':');
      if (parts.length === 2) {
        stats[parts[0].trim()] = parseInt(parts[1].trim(), 10) || 0;
      }
    }
    return {
      scope: 'process-wide-not-source-filtered',
      cache_note: 'physical read_bytes may report 0 under warm cache',
      rchar: stats.rchar !== undefined ? stats.rchar : null,
      wchar: stats.wchar !== undefined ? stats.wchar : null,
      read_bytes: stats.read_bytes !== undefined ? stats.read_bytes : null,
      write_bytes: stats.write_bytes !== undefined ? stats.write_bytes : null
    };
  } catch (_) {
    return null;
  }
}

async function calibrateStraceProbe(scratchDir, { run = spawnSync, available = fs.existsSync(STRACE_BIN) } = {}) {
  if (!available) {
    return { ok: false, error: 'Strace binary not found at /usr/bin/strace' };
  }

  const probeDir = path.join(scratchDir, 'strace-calibration-probe');
  fs.mkdirSync(probeDir, { mode: 0o700, recursive: true });

  const probeFile = path.join(probeDir, 'probe-42.bin');
  const payload = Buffer.alloc(34, 0x42);
  fs.writeFileSync(probeFile, payload, { mode: 0o600 });

  const scriptFile = path.join(probeDir, 'probe-reader.js');
  // Pass target file via process.argv[2] to avoid template injection
  const readerScript = [
    "'use strict';",
    "const fs = require('fs');",
    "const target = process.argv[2];",
    "if (!target) process.exit(1);",
    "const fd = fs.openSync(target, 'r');",
    "const buf1 = Buffer.alloc(8);",
    "fs.readSync(fd, buf1, 0, 8, 0);", // pread 8 bytes at offset 0
    "const buf2 = Buffer.alloc(34);",
    "fs.readSync(fd, buf2, 0, 34, null);", // sequential read 34 bytes
    "fs.closeSync(fd);"
  ].join('\n');
  fs.writeFileSync(scriptFile, readerScript, { mode: 0o600 });

  const traceOutput = path.join(probeDir, 'probe.trace');
  const args = [
    '-f',
    '-yy',
    '-s0',
    '-e',
    'trace=read,pread64',
    '-o',
    traceOutput,
    process.execPath,
    scriptFile,
    probeFile
  ];

  try {
    const res = run(STRACE_BIN, args, {
      cwd: probeDir,
      env: sanitizeEnv({}),
      timeout: 10000
    });

    if (res.status !== 0) {
      return { ok: false, error: `Strace calibration exited with status ${res.status}: ${res.stderr}` };
    }

    if (!fs.existsSync(traceOutput)) {
      return { ok: false, error: 'Strace calibration failed to generate trace file' };
    }

    const traceText = fs.readFileSync(traceOutput, 'utf8');
    const parsed = parseStraceOutput(traceText, { sourceBoundary: probeFile });

    if (parsed.status === 'COMPLETE' && parsed.source_reads_bytes === 42) {
      return { ok: true, measuredReads: parsed.source_reads_bytes, status: parsed.status };
    }

    return {
      ok: false,
      error: `Strace calibration expected 42 read bytes with COMPLETE status, got ${parsed.source_reads_bytes} (${parsed.status})`,
      parsed
    };
  } catch (err) {
    return { ok: false, error: `Strace calibration exception: ${err.message}` };
  }
}

async function runInstrumentedProcess({
  command,
  args = [],
  cwd,
  env = {},
  scratchDir,
  sourceBoundary,
  stagingBoundary,
  timeoutMs = 60000
}) {
  const nonce = crypto.randomBytes(6).toString('hex');
  const traceFile = path.join(scratchDir, `trace-${nonce}.log`);
  const timeFile = path.join(scratchDir, `time-${nonce}.log`);

  const hasStrace = fs.existsSync(STRACE_BIN);
  const hasTime = fs.existsSync(TIME_BIN);

  let finalCommand = command;
  let finalArgs = [...args];

  // Wrap in strace if available
  if (hasStrace) {
    finalArgs = [
      '-f',
      '-yy',
      '-s0',
      '-e',
      'trace=read,pread64,readv,write,pwrite64,writev,openat,stat,statx,newfstatat',
      '-o',
      traceFile,
      finalCommand,
      ...finalArgs
    ];
    finalCommand = STRACE_BIN;
  }

  // Wrap in /usr/bin/time if available
  if (hasTime) {
    finalArgs = [
      '-f',
      '%e,%U,%S,%M',
      '-o',
      timeFile,
      finalCommand,
      ...finalArgs
    ];
    finalCommand = TIME_BIN;
  }

  const startTime = Date.now();
  const execResult = await runBoundedCommand({
    command: finalCommand,
    args: finalArgs,
    cwd,
    env,
    timeoutMs
  });
  const durationMs = Date.now() - startTime;

  let straceMetrics = null;
  if (hasStrace && fs.existsSync(traceFile)) {
    try {
      const traceText = fs.readFileSync(traceFile, 'utf8');
      straceMetrics = parseStraceOutput(traceText, { sourceBoundary, stagingBoundary });
    } catch (_) {
      straceMetrics = { status: 'UNAVAILABLE' };
    }
  }

  let timeMetrics = null;
  if (hasTime && fs.existsSync(timeFile)) {
    try {
      const timeText = fs.readFileSync(timeFile, 'utf8');
      timeMetrics = parseGnuTimeOutput(timeText);
    } catch (_) {
      timeMetrics = null;
    }
  }

  return {
    execResult,
    durationMs,
    straceMetrics,
    timeMetrics,
    traceFile,
    timeFile
  };
}

class NodeExecutionMeter {
  constructor() {
    this.hashedBytes = 0;
    this.originalUpdate = null;
    this.active = false;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.hashedBytes = 0;

    const self = this;
    const proto = crypto.Hash.prototype;
    this.originalUpdate = proto.update;

    proto.update = function (data, inputEncoding) {
      if (self.active && data) {
        if (Buffer.isBuffer(data)) {
          self.hashedBytes += data.length;
        } else if (typeof data === 'string') {
          self.hashedBytes += Buffer.byteLength(data, inputEncoding || 'utf8');
        } else if (data.byteLength !== undefined) {
          self.hashedBytes += data.byteLength;
        }
      }
      return self.originalUpdate.apply(this, arguments);
    };
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    if (this.originalUpdate) {
      crypto.Hash.prototype.update = this.originalUpdate;
      this.originalUpdate = null;
    }
  }

  getMetrics() {
    return {
      hashed_bytes: this.hashedBytes
    };
  }
}

module.exports = {
  STRACE_BIN,
  TIME_BIN,
  isWithinBoundary,
  parseStraceOutput,
  parseGnuTimeOutput,
  readProcIo,
  calibrateStraceProbe,
  runInstrumentedProcess,
  NodeExecutionMeter
};
