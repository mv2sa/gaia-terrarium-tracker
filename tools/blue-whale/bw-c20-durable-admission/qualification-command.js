'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const { sanitizeEnv } = require('../bw-c20-synthetic-evaluation/safety');

const MIN_TIMEOUT_MS = 1;
const MAX_CASE_TIMEOUT_MS = 900000; // 15 minutes
const MAX_BATCH_CASES = 12; // 3 scales * 2 workloads * 2 repeats
const MAX_BATCH_TIMEOUT_MS = MAX_CASE_TIMEOUT_MS * MAX_BATCH_CASES; // 10,800,000 ms
const DEFAULT_TIMEOUT_MS = MAX_CASE_TIMEOUT_MS;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MiB hard limit

function createSafetyError(code, message) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  return err;
}

function processIdentity(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/);
    return { pid: Number(pid), state: fields[0], group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch (_) { return null; }
}

function ownedGroup(group) {
  return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(processIdentity)
    .filter(identity => identity && identity.group === group && identity.session === group);
}

function runBoundedCommand({
  command,
  args = [],
  cwd,
  env = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = MAX_OUTPUT_BYTES
}) {
  return new Promise((resolve, reject) => {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_BATCH_TIMEOUT_MS) {
      return reject(createSafetyError(
        'QUALIFICATION_TIMEOUT_INVALID',
        `timeoutMs must be a finite number between ${MIN_TIMEOUT_MS} and ${MAX_BATCH_TIMEOUT_MS} ms; got ${timeoutMs}`
      ));
    }
    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > MAX_OUTPUT_BYTES) {
      return reject(createSafetyError(
        'QUALIFICATION_OUTPUT_CAP_INVALID',
        `maxOutputBytes must be a positive finite number; got ${maxOutputBytes}`
      ));
    }

    const startTime = Date.now();
    const childEnv = sanitizeEnv(env);

    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutByteCount = 0;
    let stderrByteCount = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let closed = false;
    let timeoutTimer = null;
    let forceKillTimer = null;
    let timeoutCleanupComplete = false;
    let exitResult = null;
    let pipesClosed = false;
    let timeoutMembers = [];

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: childEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      return reject(createSafetyError('QUALIFICATION_SPAWN_FAILED', `Failed to spawn ${command}: ${err.message}`));
    }

    const pid = child.pid;

    function cleanupTimers() {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    }

    function killProcessGroup(signal = 'SIGTERM') {
      if (closed && !timedOut) return;
      try {
        if (pid) process.kill(-pid, signal);
      } catch (_) {}
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      timeoutMembers = ownedGroup(pid);
      if (timeoutMembers.length) killProcessGroup('SIGTERM');
      forceKillTimer = setTimeout(async () => {
        // A surviving recorded member anchors ownership even after the leader
        // exits. Never signal a group whose numeric ID was reused meanwhile.
        const anchored = timeoutMembers.some(member => {
          const current = processIdentity(member.pid);
          return current && current.state !== 'Z' && current.start === member.start && current.group === pid && current.session === pid;
        });
        if (anchored) killProcessGroup('SIGKILL');
        const deadline = Date.now() + 500;
        while (Date.now() < deadline && timeoutMembers.some(member => {
          const current = processIdentity(member.pid);
          return current && current.state !== 'Z' && current.start === member.start && current.group === pid;
        })) await new Promise(resolve => setTimeout(resolve, 10));
        timeoutCleanupComplete = true;
        forceKillTimer = null;
        child.stdout.destroy();
        child.stderr.destroy();
        settleClosed();
      }, 2000);
    }, timeoutMs);

    function settleClosed() {
      if (!exitResult || (timedOut && !timeoutCleanupComplete) || (!timedOut && !pipesClosed)) return;
      cleanupTimers();
      if (timedOut) {
        const error = createSafetyError('QUALIFICATION_TIMEOUT', `Command ${command} timed out after ${timeoutMs}ms (owned group cleanup completed)`);
        error.escapedPipeHolder = !pipesClosed;
        reject(error);
        return;
      }
      resolve({ ...exitResult, stdout: stdoutBuf, stderr: stderrBuf,
        truncated: stdoutTruncated || stderrTruncated, durationMs: Date.now() - startTime });
    }

    child.stdout.on('data', chunk => {
      const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, 'utf8');
      if (stdoutByteCount + chunkBytes <= maxOutputBytes) {
        stdoutBuf += chunk.toString('utf8');
        stdoutByteCount += chunkBytes;
      } else {
        if (!stdoutTruncated) {
          const remaining = maxOutputBytes - stdoutByteCount;
          if (remaining > 0) {
            stdoutBuf += chunk.slice(0, remaining).toString('utf8');
            stdoutByteCount += remaining;
          }
          stdoutTruncated = true;
          stdoutBuf += '\n[OUTPUT TRUNCATED BY SAFETY CAP]';
        }
      }
    });

    child.stderr.on('data', chunk => {
      const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, 'utf8');
      if (stderrByteCount + chunkBytes <= maxOutputBytes) {
        stderrBuf += chunk.toString('utf8');
        stderrByteCount += chunkBytes;
      } else {
        if (!stderrTruncated) {
          const remaining = maxOutputBytes - stderrByteCount;
          if (remaining > 0) {
            stderrBuf += chunk.slice(0, remaining).toString('utf8');
            stderrByteCount += remaining;
          }
          stderrTruncated = true;
          stderrBuf += '\n[OUTPUT TRUNCATED BY SAFETY CAP]';
        }
      }
    });

    child.on('error', err => {
      if (pid && ownedGroup(pid).length) killProcessGroup('SIGKILL');
      closed = true;
      cleanupTimers();
      reject(createSafetyError('QUALIFICATION_PROCESS_ERROR', `Child process error: ${err.message}`));
    });

    child.on('exit', (code, signal) => {
      exitResult = { code, signal };
      settleClosed();
    });

    child.on('close', (code, signal) => {
      closed = true;
      pipesClosed = true;
      exitResult = { code, signal };
      if (!timedOut && timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      settleClosed();
    });
  });
}

module.exports = {
  runBoundedCommand,
  createSafetyError,
  MIN_TIMEOUT_MS,
  MAX_CASE_TIMEOUT_MS,
  MAX_BATCH_TIMEOUT_MS,
  MAX_OUTPUT_BYTES
};
