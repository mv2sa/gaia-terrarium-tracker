'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { runBoundedCommand, sanitizeEnv, normalizePath, createSafetyError } = require('../bw-c20-synthetic-evaluation/safety');

const STRACE_BIN = '/usr/bin/strace';
const TIME_BIN = '/usr/bin/time';

const READ_SYSCALLS = new Set([
  'read', 'pread64', 'pread', 'readv', 'preadv', 'preadv2', 'sendfile', 'sendfile64', 'splice', 'copy_file_range'
]);

const WRITE_SYSCALLS = new Set([
  'write', 'pwrite64', 'pwrite', 'writev', 'pwritev', 'pwritev2', 'copy_file_range', 'sendfile', 'sendfile64', 'splice'
]);

const METADATA_SYSCALLS = new Set([
  'openat', 'stat', 'statx', 'newfstatat', 'lstat', 'fstat', 'access', 'faccessat', 'faccessat2'
]);

const MMAP_SYSCALLS = new Set([
  'mmap', 'mmap2'
]);

const IO_URING_SYSCALLS = new Set([
  'io_uring_setup', 'io_uring_enter', 'io_uring_register'
]);

const ALL_FILTERED_SYSCALLS = [
  'read', 'pread64', 'readv', 'preadv', 'preadv2',
  'write', 'pwrite64', 'writev', 'pwritev', 'pwritev2',
  'copy_file_range', 'sendfile', 'sendfile64', 'splice',
  'mmap',
  'openat', 'stat', 'statx', 'newfstatat', 'lstat', 'fstat',
  'io_uring_setup', 'io_uring_enter', 'io_uring_register'
].join(',');

function isWithinBoundary(filePath, rootBoundary) {
  if (!filePath || !rootBoundary) return false;
  if (Array.isArray(rootBoundary)) return rootBoundary.some(root => isWithinBoundary(filePath, root));
  const normFile = normalizePath(path.resolve(filePath));
  const normRoot = normalizePath(path.resolve(rootBoundary));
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
    mmap_source_detected: false,
    io_uring_detected: false,
    io_uring_attempts: 0,
    io_uring_failed_attempts: 0,
    unresolved_resumed: 0,
    unfinished_remaining: 0,
    unparsed_source_calls: 0,
    unknown_source_fds: 0,
    trace_lines_parsed: 0
  };

  if (!straceText || typeof straceText !== 'string' || straceText.trim().length === 0) {
    result.status = 'UNAVAILABLE';
    result.source_reads_bytes = null;
    return result;
  }

  const pendingByPid = new Map();
  const lines = straceText.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    result.trace_lines_parsed++;

    const pidMatch = line.match(/^(?:\[pid\s+(\d+)\]\s+|(\d+)\s+)?(.*)$/);
    const pid = (pidMatch && (pidMatch[1] || pidMatch[2])) || 'default';
    const rest = pidMatch ? pidMatch[3] : line;

    // 1. Check for unfinished call: e.g. "pread64(20</tmp/...>, ... <unfinished ...>"
    const unfinishedMatch = rest.match(/^(\w+)\((.*?)<unfinished \.\.\.>$/);
    if (unfinishedMatch) {
      const syscall = unfinishedMatch[1];
      const argsPart = unfinishedMatch[2];
      const fdMatches = [...argsPart.matchAll(/(\d+)<([^>]+)>/g)];

      let inPath = null;
      let outPath = null;
      let hasBareSourceCandidate = false;

      if (syscall === 'sendfile' || syscall === 'sendfile64') {
        // sendfile(out_fd, in_fd, offset, count) -> 1st is out, 2nd is in
        outPath = fdMatches[0] ? fdMatches[0][2].replace(/\s+\(deleted\)$/, '') : null;
        inPath = fdMatches[1] ? fdMatches[1][2].replace(/\s+\(deleted\)$/, '') : null;
        if (!inPath) {
          const parts = argsPart.split(',');
          if (parts.length >= 2 && /\d+/.test(parts[1])) hasBareSourceCandidate = true;
        }
      } else if (syscall === 'copy_file_range' || syscall === 'splice') {
        // copy_file_range(in_fd, off_in, out_fd, off_out, len, flags) -> 1st is in, 2nd is out
        inPath = fdMatches[0] ? fdMatches[0][2].replace(/\s+\(deleted\)$/, '') : null;
        outPath = fdMatches[1] ? fdMatches[1][2].replace(/\s+\(deleted\)$/, '') : null;
        if (!inPath) {
          const parts = argsPart.split(',');
          if (parts.length >= 1 && /\d+/.test(parts[0])) hasBareSourceCandidate = true;
        }
      } else if (READ_SYSCALLS.has(syscall) || MMAP_SYSCALLS.has(syscall)) {
        inPath = fdMatches[0] ? fdMatches[0][2].replace(/\s+\(deleted\)$/, '') : null;
        if (!inPath && READ_SYSCALLS.has(syscall) && /^\s*\d+/.test(argsPart)) {
          hasBareSourceCandidate = true;
        }
      } else if (WRITE_SYSCALLS.has(syscall)) {
        outPath = fdMatches[0] ? fdMatches[0][2].replace(/\s+\(deleted\)$/, '') : null;
      }

      pendingByPid.set(pid, { syscall, inPath, outPath, hasBareSourceCandidate });
      continue;
    }

    // 2. Check for resumed call: e.g. "<... pread64 resumed> ""..., 8, 0) = 8"
    const resumedMatch = rest.match(/^<\.\.\.\s+(\w+)\s+resumed>(.*?)\)\s*=\s*(0x[0-9a-f]+|-?\d+|\?)/);
    if (resumedMatch) {
      const syscall = resumedMatch[1];
      const returnStr = resumedMatch[3];
      const pending = pendingByPid.get(pid);

      if (!pending) {
        result.unresolved_resumed++;
        result.status = 'INCOMPLETE';
        continue;
      }

      pendingByPid.delete(pid);

      if (returnStr === '?' || (returnStr.startsWith('-') && parseInt(returnStr, 10) < 0)) {
        if (IO_URING_SYSCALLS.has(syscall)) {
          result.io_uring_attempts++;
          result.io_uring_failed_attempts++;
          continue;
        }
        if (pending.inPath && normSource && isWithinBoundary(pending.inPath, normSource)) {
          result.unparsed_source_calls++;
          result.status = 'INCOMPLETE';
        } else if (pending.hasBareSourceCandidate && normSource) {
          result.unknown_source_fds++;
          result.status = 'INCOMPLETE';
        }
        continue;
      }

      if (IO_URING_SYSCALLS.has(syscall)) {
        result.io_uring_attempts++;
        result.io_uring_detected = true;
        result.status = 'INCOMPLETE';
        result.source_reads_bytes = null;
        continue;
      }

      if (MMAP_SYSCALLS.has(syscall)) {
        if ((pending.inPath && isWithinBoundary(pending.inPath, normSource)) || pending.hasBareSourceCandidate) {
          result.mmap_source_detected = true;
          result.status = 'INCOMPLETE';
          result.source_reads_bytes = null;
        }
        continue;
      }

      const returnVal = parseInt(returnStr, 10);
      if (isNaN(returnVal) || returnVal <= 0) continue;

      if (pending.hasBareSourceCandidate && normSource) {
        result.unknown_source_fds++;
        result.status = 'INCOMPLETE';
        continue;
      }

      if (pending.inPath) {
        accountRead(pending.inPath, returnVal, normSource, normStaging, result);
      }
      if (pending.outPath) {
        accountWrite(pending.outPath, returnVal, normStaging, result);
      }
      continue;
    }

    // 3. Normal call with return value
    const callMatch = rest.match(/^(\w+)\((.*?)\)\s*=\s*(0x[0-9a-f]+|-?\d+|\?)/);
    if (callMatch) {
      const syscall = callMatch[1];
      const argsPart = callMatch[2];
      const returnStr = callMatch[3];

      // io_uring guard: distinguish successful setup/enter/register vs failed attempt
      if (IO_URING_SYSCALLS.has(syscall)) {
        result.io_uring_attempts++;
        const isFailure = returnStr === '?' || (returnStr.startsWith('-') && parseInt(returnStr, 10) < 0);
        if (isFailure) {
          result.io_uring_failed_attempts++;
        } else {
          result.io_uring_detected = true;
          result.status = 'INCOMPLETE';
          result.source_reads_bytes = null;
        }
        continue;
      }

      // Mmap / mmap2 guard on source files
      if (MMAP_SYSCALLS.has(syscall)) {
        const fdMatches = [...argsPart.matchAll(/(\d+)<([^>]+)>/g)];
        if (fdMatches.length > 0) {
          const mmapPath = fdMatches[0][2].replace(/\s+\(deleted\)$/, '');
          if (normSource && isWithinBoundary(mmapPath, normSource)) {
            result.mmap_source_detected = true;
            result.status = 'INCOMPLETE';
          }
        }
        continue;
      }

      // Metadata syscalls: openat, stat, statx, newfstatat, lstat, fstat
      if (METADATA_SYSCALLS.has(syscall)) {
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

      const fdMatches = [...argsPart.matchAll(/(\d+)<([^>]+)>/g)];

      // Check for unparsed / errored return on source
      if (returnStr === '?' || (returnStr.startsWith('-') && parseInt(returnStr, 10) < 0)) {
        for (const m of fdMatches) {
          const p = m[2].replace(/\s+\(deleted\)$/, '');
          if (normSource && isWithinBoundary(p, normSource)) {
            result.unparsed_source_calls++;
            result.status = 'INCOMPLETE';
          }
        }
        continue;
      }

      if (returnStr.startsWith('0x')) continue;
      const returnVal = parseInt(returnStr, 10);
      if (isNaN(returnVal) || returnVal <= 0) continue;

      // Transfer: sendfile, sendfile64 (1st outFD, 2nd inFD)
      if (syscall === 'sendfile' || syscall === 'sendfile64') {
        const outPath = fdMatches[0] ? fdMatches[0][2].replace(/\s+\(deleted\)$/, '') : null;
        const inPath = fdMatches[1] ? fdMatches[1][2].replace(/\s+\(deleted\)$/, '') : null;

        if (!inPath) {
          const parts = argsPart.split(',');
          if (parts.length >= 2 && /\d+/.test(parts[1]) && normSource) {
            result.unknown_source_fds++;
            result.status = 'INCOMPLETE';
          }
        }

        if (inPath) accountRead(inPath, returnVal, normSource, normStaging, result);
        if (outPath) accountWrite(outPath, returnVal, normStaging, result);
        continue;
      }

      // Transfer: copy_file_range, splice (1st inFD, 2nd outFD)
      if (syscall === 'copy_file_range' || syscall === 'splice') {
        const inPath = fdMatches[0] ? fdMatches[0][2].replace(/\s+\(deleted\)$/, '') : null;
        const outPath = fdMatches[1] ? fdMatches[1][2].replace(/\s+\(deleted\)$/, '') : null;

        if (!inPath) {
          const parts = argsPart.split(',');
          if (parts.length >= 1 && /\d+/.test(parts[0]) && normSource) {
            result.unknown_source_fds++;
            result.status = 'INCOMPLETE';
          }
        }

        if (inPath) accountRead(inPath, returnVal, normSource, normStaging, result);
        if (outPath) accountWrite(outPath, returnVal, normStaging, result);
        continue;
      }

      // Standard Read syscalls
      if (READ_SYSCALLS.has(syscall)) {
        if (fdMatches.length === 0) {
          if (/^\s*\d+/.test(argsPart) && normSource) {
            result.unknown_source_fds++;
            result.status = 'INCOMPLETE';
          } else {
            result.other_reads_bytes += returnVal;
          }
          continue;
        }
        const filePath = fdMatches[0][2].replace(/\s+\(deleted\)$/, '');
        accountRead(filePath, returnVal, normSource, normStaging, result);
        continue;
      }

      // Standard Write syscalls
      if (WRITE_SYSCALLS.has(syscall)) {
        if (fdMatches.length === 0) {
          result.other_writes_bytes += returnVal;
          continue;
        }
        const filePath = fdMatches[0][2].replace(/\s+\(deleted\)$/, '');
        accountWrite(filePath, returnVal, normStaging, result);
        continue;
      }
    }
  }

  result.unfinished_remaining = pendingByPid.size;
  if (
    result.unresolved_resumed > 0 ||
    result.unfinished_remaining > 0 ||
    result.unparsed_source_calls > 0 ||
    result.mmap_source_detected ||
    result.io_uring_detected ||
    result.unknown_source_fds > 0
  ) {
    result.status = 'INCOMPLETE';
  }

  if (result.status === 'INCOMPLETE' || result.status === 'UNAVAILABLE') {
    result.source_reads_bytes = null;
  }

  return result;
}

function accountRead(filePath, bytes, normSource, normStaging, result) {
  if (normSource && isWithinBoundary(filePath, normSource)) {
    result.source_reads_bytes = (result.source_reads_bytes || 0) + bytes;
    result.source_reads_count++;
  } else if (normStaging && isWithinBoundary(filePath, normStaging)) {
    result.staging_reads_bytes += bytes;
    result.staging_reads_count++;
  } else {
    result.other_reads_bytes += bytes;
  }
}

function accountWrite(filePath, bytes, normStaging, result) {
  if (normStaging && isWithinBoundary(filePath, normStaging)) {
    result.staging_writes_bytes += bytes;
    result.staging_writes_count++;
  } else {
    result.other_writes_bytes += bytes;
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

async function calibrateStraceProbe(scratchDir, {
  run = spawnSync,
  available = fs.existsSync(STRACE_BIN),
  traceMode = 'default'
} = {}) {
  if (traceMode !== 'default' && traceMode !== 'classic') {
    return { ok: false, error: `Unsupported traceMode: ${traceMode}. Must be 'default' or 'classic'.` };
  }

  const representativeness = traceMode === 'classic'
    ? 'CONTROLLED_CLASSIC_IO: not default Node/runtime performance'
    : 'DEFAULT_RUNTIME_IO';

  if (!available) {
    return { ok: false, error: 'Strace binary not found at /usr/bin/strace', traceMode, representativeness };
  }

  const probeDir = path.join(scratchDir, 'strace-calibration-probe');
  fs.mkdirSync(probeDir, { mode: 0o700, recursive: true });

  const probeFile = path.join(probeDir, 'probe-42.bin');
  const payload = Buffer.alloc(34, 0x42);
  fs.writeFileSync(probeFile, payload, { mode: 0o600 });

  const scriptFile = path.join(probeDir, 'probe-reader.js');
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
    '-s0'
  ];

  if (traceMode === 'classic') {
    args.push('-e', 'inject=io_uring_setup:error=ENOSYS');
  }

  args.push(
    '-e',
    `trace=${ALL_FILTERED_SYSCALLS}`,
    '-o',
    traceOutput,
    process.execPath,
    scriptFile,
    probeFile
  );

  try {
    const res = run(STRACE_BIN, args, {
      cwd: probeDir,
      env: sanitizeEnv({}),
      timeout: 10000
    });

    if (res.status !== 0) {
      return {
        ok: false,
        error: `Strace calibration exited with status ${res.status}: ${res.stderr}`,
        traceMode,
        representativeness,
        traceFile: traceOutput
      };
    }

    if (!fs.existsSync(traceOutput)) {
      return {
        ok: false,
        error: 'Strace calibration failed to generate trace file',
        traceMode,
        representativeness,
        traceFile: traceOutput
      };
    }

    const traceText = fs.readFileSync(traceOutput, 'utf8');
    const parsed = parseStraceOutput(traceText, { sourceBoundary: probeFile });

    if (parsed.status === 'COMPLETE' && parsed.source_reads_bytes === 42) {
      return {
        ok: true,
        measuredReads: parsed.source_reads_bytes,
        status: parsed.status,
        traceMode,
        representativeness,
        traceFile: traceOutput,
        parsed
      };
    }

    return {
      ok: false,
      status: parsed.status,
      error: `Strace calibration expected 42 read bytes with COMPLETE status, got ${parsed.source_reads_bytes} (${parsed.status})`,
      traceMode,
      representativeness,
      traceFile: traceOutput,
      parsed
    };
  } catch (err) {
    return {
      ok: false,
      error: `Strace calibration exception: ${err.message}`,
      traceMode,
      representativeness,
      traceFile: traceOutput
    };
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
  timeoutMs = 60000,
  traceMode = 'default',
  run = runBoundedCommand,
  available = { strace: fs.existsSync(STRACE_BIN), time: fs.existsSync(TIME_BIN) }
}) {
  if (traceMode !== 'default' && traceMode !== 'classic') {
    throw createSafetyError('INVALID_TRACE_MODE', `Unsupported traceMode: ${traceMode}. Must be 'default' or 'classic'.`);
  }
  const boundaries = Array.isArray(sourceBoundary) ? sourceBoundary : [sourceBoundary];
  if (!boundaries.length || boundaries.some(p => typeof p !== 'string' || !path.isAbsolute(p) || !p)) {
    throw createSafetyError('SOURCE_BOUNDARY_REQUIRED', 'A nonempty absolute source boundary is required for attribution');
  }
  // Newly generated source paths may not exist yet; canonicalize their existing ancestry.
  sourceBoundary = boundaries.map(boundary => {
    let ancestor = path.resolve(boundary);
    const suffix = [];
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw createSafetyError('SOURCE_BOUNDARY_REQUIRED', 'Source ancestry is unavailable');
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
    return path.join(fs.realpathSync(ancestor), ...suffix);
  });

  const nonce = crypto.randomBytes(6).toString('hex');
  const traceFile = path.join(scratchDir, `trace-${nonce}.log`);
  const timeFile = path.join(scratchDir, `time-${nonce}.log`);

  const hasStrace = available.strace === true;
  const hasTime = available.time === true;

  let finalCommand = command;
  let finalArgs = [...args];

  // Wrap in strace if available (expanded trace list per contract)
  if (hasStrace) {
    const straceArgs = ['-f', '-yy', '-s0'];
    if (traceMode === 'classic') {
      straceArgs.push('-e', 'inject=io_uring_setup:error=ENOSYS');
    }
    straceArgs.push(
      '-e',
      `trace=${ALL_FILTERED_SYSCALLS}`,
      '-o',
      traceFile,
      finalCommand,
      ...finalArgs
    );
    finalArgs = straceArgs;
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
  const execResult = await run({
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
      straceMetrics = { status: 'UNAVAILABLE', source_reads_bytes: null };
    }
  } else {
    straceMetrics = { status: 'UNAVAILABLE', source_reads_bytes: null };
  }

  // Fail-closed completeness check on unexpected exit/signal/truncation
  if (execResult.code !== 0 || execResult.signal !== null || execResult.truncated) {
    if (straceMetrics) {
      straceMetrics.status = 'INCOMPLETE';
      straceMetrics.source_reads_bytes = null;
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

  const representativeness = traceMode === 'classic'
    ? 'CONTROLLED_CLASSIC_IO: not default Node/runtime performance'
    : 'DEFAULT_RUNTIME_IO';

  return {
    execResult,
    durationMs,
    straceMetrics,
    timeMetrics,
    instrumentation: {
      strace: hasStrace,
      gnuTime: hasTime,
      traceMode,
      io_uring_injected: hasStrace && traceMode === 'classic',
      representativeness
    },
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
  READ_SYSCALLS,
  WRITE_SYSCALLS,
  METADATA_SYSCALLS,
  MMAP_SYSCALLS,
  IO_URING_SYSCALLS,
  ALL_FILTERED_SYSCALLS,
  isWithinBoundary,
  parseStraceOutput,
  parseGnuTimeOutput,
  readProcIo,
  calibrateStraceProbe,
  runInstrumentedProcess,
  NodeExecutionMeter
};
