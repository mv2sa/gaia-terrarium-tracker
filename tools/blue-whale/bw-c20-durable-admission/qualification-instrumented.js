'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ALL_FILTERED_SYSCALLS, parseGnuTimeOutput } = require('../bw-c20-source-proof/meter');
const { runOuterTrace } = require('./qualification-trace');
const { validateWorkerDirectorySecurity } = require('./qualification-evidence-identity');

async function runQualificationProcess({ command, args, cwd, scratchDir, timeoutMs, traceMode }) {
  if (!['classic', 'default'].includes(traceMode)) throw new Error('Unsupported trace mode');
  const canonicalScratch = validateWorkerDirectorySecurity(scratchDir);
  const nonce = crypto.randomBytes(6).toString('hex');
  const traceFile = path.join(canonicalScratch, `trace-${nonce}.log`);
  const timeFile = path.join(canonicalScratch, `time-${nonce}.log`);

  const traceFd = fs.openSync(
    traceFile,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
    0o600
  );
  fs.closeSync(traceFd);

  const timeFd = fs.openSync(
    timeFile,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
    0o600
  );
  fs.closeSync(timeFd);

  const traceArgs = ['-f', '-yy', '-s0'];
  if (traceMode === 'classic') traceArgs.push('-e', 'inject=io_uring_setup:error=ENOSYS');
  traceArgs.push('-e', `trace=${ALL_FILTERED_SYSCALLS}`, '-o', traceFile, command, ...(args || []));
  const execResult = await runOuterTrace({
    command: '/usr/bin/time',
    args: ['-f', '%e,%U,%S,%M', '-o', timeFile, '/usr/bin/strace', ...traceArgs],
    cwd,
    // Only the already validated canonical scratch root propagates into the
    // instrumented child, so its os.tmpdir() and any tmp writes stay contained
    // in caller-owned 0700 storage instead of an ambient quota-bound /tmp.
    env: { TMPDIR: canonicalScratch },
    timeoutMs
  });
  return {
    execResult,
    traceFile,
    timeFile,
    timeMetrics: fs.existsSync(timeFile) ? parseGnuTimeOutput(fs.readFileSync(timeFile, 'utf8')) : null
  };
}

module.exports = { runQualificationProcess };
