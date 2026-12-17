#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const readline = require('node:readline');
const tty = require('node:tty');
const { isPrivateRfc1918Ipv4 } = require('./transport');
const { createRedactor } = require('./redaction');
const { runBenchQualification } = require('./runner');

const FORBIDDEN_PASSWORD_FLAGS = new Set([
  '-p',
  '--password',
  '--pass',
  '--passwd',
  '--secret',
  '--shelly-password',
  '--device-password',
  '--auth-password',
  '--auth',
  '--credentials',
  '--token'
]);

const USAGE_TEXT = [
  'Project Babylon BA-02: Isolated-Bulb Shelly Bench Qualification Harness',
  '',
  'Default mode is --dry-run (prints plan and safety checklist without contacting any plug).',
  '',
  'Usage:',
  '  node tools/babylon/ba02-bench-harness/cli.js [options]',
  '',
  'Options:',
  '  --dry-run                         Print qualification plan without contacting any plug (default)',
  '  --apply                           Execute live bench qualification against an isolated test bulb',
  '  --confirm-isolated-test-bulb      Required with --apply: confirms only an isolated indoor test lamp is attached',
  '  --host <rfc1918-ipv4>             Private RFC1918 IPv4 address of the Shelly Plug US Gen4',
  '  --wrong-device-host <ipv4>        Optional second RFC1918 host for negative wrong-device refusal check',
  '  --timezone <iana-tz>              Expected IANA timezone (must match device Sys.GetConfig.location.tz)',
  '  --regional-listing <text>         Inspected physical UL/CSA/ETL label note for the redacted report',
  '  --output-dir <path>               Private mode 0700 directory for redacted JSON + Markdown reports',
  '  --password-stdin                  Read Shelly local password from stdin (alternative to SHELLY_BENCH_PASSWORD)',
  '  --override-duration-sec <10..120> Bounded override duration for cancel/shutoff checks (default: 20)',
  '  --expiry-duration-sec <10..120>   Bounded override duration for natural expiry check (default: 12)',
  '  --autonomy-window-sec <0..3600>   Optional timed pause during Gaia-offline autonomy check (default: 0)',
  '  --skip-manual-checkpoints         Skip interactive physical checkpoints (yields verdict: incomplete)',
  '  --json                            Emit redacted report summary as JSON on stdout',
  '  -h, --help                        Show this help message',
  '',
  'Password policy:',
  '  NEVER pass the plug password as a CLI flag. Use SHELLY_BENCH_PASSWORD, --password-stdin, or hidden TTY prompt.',
  ''
].join('\n');

function parseIntegerOption(name, raw, min, max) {
  if (!/^\d+$/.test(String(raw ?? ''))) {
    const err = new Error(`${name} must be an integer between ${min} and ${max}.`);
    err.code = 'BA02_CLI_INVALID';
    throw err;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    const err = new Error(`${name} must be an integer between ${min} and ${max}.`);
    err.code = 'BA02_CLI_INVALID';
    throw err;
  }
  return value;
}

function assertNoForbiddenPasswordFlags(argv) {
  for (const token of argv) {
    if (typeof token !== 'string') continue;
    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    if (FORBIDDEN_PASSWORD_FLAGS.has(flag.toLowerCase()) || /^-p.+$/i.test(flag)) {
      const displayFlag = /^-p.+$/i.test(flag) ? '-p' : flag;
      const err = new Error(
        `Refused: password must not be passed as a CLI flag (${displayFlag}). Use SHELLY_BENCH_PASSWORD, --password-stdin, or the hidden TTY prompt.`
      );
      err.code = 'BA02_PASSWORD_CLI_FORBIDDEN';
      throw err;
    }
  }
}

function parseCliArgs(argv) {
  assertNoForbiddenPasswordFlags(argv);
  const opts = {
    help: false,
    dryRun: false,
    apply: false,
    confirmIsolatedTestBulb: false,
    host: null,
    wrongDeviceHost: null,
    timezone: null,
    regionalListing: 'not-recorded',
    outputDir: null,
    passwordStdin: false,
    overrideDurationSec: 20,
    expiryDurationSec: 12,
    autonomyWindowSec: 0,
    skipManualCheckpoints: false,
    json: false
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eqIndex = token.indexOf('=');
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineVal = eqIndex >= 0 ? token.slice(eqIndex + 1) : null;

    if (FORBIDDEN_PASSWORD_FLAGS.has(flag.toLowerCase()) || /^-p.+$/i.test(flag)) {
      const displayFlag = /^-p.+$/i.test(flag) ? '-p' : flag;
      const err = new Error(
        `Refused: password must not be passed as a CLI flag (${displayFlag}). Use SHELLY_BENCH_PASSWORD, --password-stdin, or the hidden TTY prompt.`
      );
      err.code = 'BA02_PASSWORD_CLI_FORBIDDEN';
      throw err;
    }

    const nextValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('-')) {
        const err = new Error(`Missing value for option ${flag}.`);
        err.code = 'BA02_CLI_INVALID';
        throw err;
      }
      i += 1;
      return argv[i];
    };

    const rejectInlineValue = () => {
      if (inlineVal !== null) {
        const err = new Error(`Option ${flag} does not accept a value.`);
        err.code = 'BA02_CLI_INVALID';
        throw err;
      }
    };

    switch (flag) {
      case '-h':
      case '--help':
        rejectInlineValue();
        opts.help = true;
        break;
      case '--dry-run':
        rejectInlineValue();
        opts.dryRun = true;
        break;
      case '--apply':
        rejectInlineValue();
        opts.apply = true;
        break;
      case '--confirm-isolated-test-bulb':
        rejectInlineValue();
        opts.confirmIsolatedTestBulb = true;
        break;
      case '--host':
        opts.host = nextValue();
        break;
      case '--wrong-device-host':
        opts.wrongDeviceHost = nextValue();
        break;
      case '--timezone':
        opts.timezone = nextValue();
        break;
      case '--regional-listing':
        opts.regionalListing = nextValue();
        break;
      case '--output-dir':
        opts.outputDir = nextValue();
        break;
      case '--password-stdin':
        rejectInlineValue();
        opts.passwordStdin = true;
        break;
      case '--override-duration-sec':
        opts.overrideDurationSec = parseIntegerOption(flag, nextValue(), 10, 120);
        break;
      case '--expiry-duration-sec':
        opts.expiryDurationSec = parseIntegerOption(flag, nextValue(), 10, 120);
        break;
      case '--autonomy-window-sec':
        opts.autonomyWindowSec = parseIntegerOption(flag, nextValue(), 0, 3600);
        break;
      case '--skip-manual-checkpoints':
        rejectInlineValue();
        opts.skipManualCheckpoints = true;
        break;
      case '--json':
        rejectInlineValue();
        opts.json = true;
        break;
      default: {
        // Never echo raw unknown option tokens in case an operator passed an attached credential typo.
        const err = new Error(
          token.startsWith('-')
            ? 'Unknown CLI option. Run with --help for usage.'
            : 'Unexpected positional argument. Run with --help for usage.'
        );
        err.code = 'BA02_CLI_INVALID';
        throw err;
      }
    }
  }

  if (opts.apply && opts.dryRun) {
    const err = new Error('Cannot pass both --apply and --dry-run.');
    err.code = 'BA02_CLI_INVALID';
    throw err;
  }

  if (opts.apply && !opts.confirmIsolatedTestBulb) {
    const err = new Error('Refused: --apply requires --confirm-isolated-test-bulb to confirm no enclosure equipment is connected.');
    err.code = 'BA02_CONFIRMATION_REQUIRED';
    throw err;
  }

  if (opts.apply && !isPrivateRfc1918Ipv4(opts.host)) {
    const err = new Error('Refused: --apply requires a valid private RFC1918 IPv4 --host address.');
    err.code = 'BA02_INVALID_HOST';
    throw err;
  }

  return opts;
}

function readPasswordFromStream(stdin, maxBytes = 256, abortSignal = null) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(Object.assign(new Error('Password entry aborted.'), { code: 'BA02_ABORTED' }));
      return;
    }
    let total = 0;
    const chunks = [];
    const onAbort = () => {
      cleanup();
      reject(Object.assign(new Error('Password entry aborted.'), { code: 'BA02_ABORTED' }));
    };
    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        cleanup();
        const err = new Error('Password input exceeds maximum allowed length.');
        err.code = 'BA02_PASSWORD_INVALID';
        reject(err);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
      resolve(raw);
    };
    const onError = err => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      abortSignal?.removeEventListener('abort', onAbort);
    };
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

function readHiddenTtyPassword(stdin, stderr, abortSignal = null) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(Object.assign(new Error('Password entry aborted.'), { code: 'BA02_ABORTED' }));
      return;
    }
    stderr.write('Shelly local device password (input hidden): ');
    let password = '';
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const invalid = () => Object.assign(new Error('Invalid password encoding or length.'), { code: 'BA02_PASSWORD_INVALID' });
    let settled = false;
    const wasRaw = Boolean(stdin.isRaw);
    if (typeof stdin.setRawMode !== 'function') return reject(invalid());
    stdin.setRawMode(true);
    stdin.resume();

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onEnd);
      stdin.off('close', onEnd);
      abortSignal?.removeEventListener('abort', onAbort);
      if (typeof stdin.setRawMode === 'function') stdin.setRawMode(wasRaw);
      stdin.pause();
      stderr.write('\n');
      if (err) reject(err);
      else resolve(value);
    };

    const onAbort = () => finish(Object.assign(new Error('Password entry aborted.'), { code: 'BA02_ABORTED' }));
    const onEnd = () => finish(Object.assign(new Error('Terminal closed during password entry.'), { code: 'BA02_ABORTED' }));
    const onData = chunk => {
      let text;
      try { text = decoder.decode(Buffer.from(chunk), { stream: true }); }
      catch (_) { return finish(invalid()); }
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') {
          finish(null, password);
          return;
        }
        if (ch === '\u0003') {
          const err = new Error('Password entry cancelled by operator.');
          err.code = 'BA02_ABORTED';
          finish(err);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          password = Array.from(password).slice(0, -1).join('');
          continue;
        }
        if (Buffer.byteLength(password + ch) > 128) return finish(invalid());
        password += ch;
      }
    };
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.once('error', onEnd);
    stdin.once('close', onEnd);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function resolvePassword({ passwordStdin, env, stdin, stderr, abortSignal = null }) {
  if (passwordStdin) {
    if (stdin?.isTTY) throw Object.assign(new Error('--password-stdin requires a pipe. Use the hidden prompt instead.'), { code: 'BA02_PASSWORD_INVALID' });
    const value = await readPasswordFromStream(stdin, 256, abortSignal);
    if (!value) {
      const err = new Error('Empty password received from stdin.');
      err.code = 'BA02_PASSWORD_REQUIRED';
      throw err;
    }
    return value;
  }
  if (typeof env?.SHELLY_BENCH_PASSWORD === 'string' && env.SHELLY_BENCH_PASSWORD.length > 0) {
    return env.SHELLY_BENCH_PASSWORD;
  }
  if (stdin?.isTTY) {
    return readHiddenTtyPassword(stdin, stderr, abortSignal);
  }
  const err = new Error(
    'Password required for --apply. Set SHELLY_BENCH_PASSWORD, pass --password-stdin, or run in an interactive TTY.'
  );
  err.code = 'BA02_PASSWORD_REQUIRED';
  throw err;
}

function waitInterruptible(ms, abortSignal, sleepFn = null) {
  if (abortSignal?.aborted) return Promise.resolve({ aborted: true });
  if (sleepFn) return Promise.resolve(sleepFn(ms, abortSignal)).then(() => ({ aborted: Boolean(abortSignal?.aborted) }));
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve({ aborted: true });
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve({ aborted: false });
    }, ms);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultOpenTtyInput({ stdout, stderr }) {
  if (!stdout?.isTTY && !stderr?.isTTY) return null;
  let fd;
  try {
    // Use tty.ReadStream (non-blocking event-loop TTY handle) rather than fs.createReadStream
    // so close()/destroy() cancels pending terminal reads immediately on SIGINT/SIGTERM.
    fd = fs.openSync('/dev/tty', fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stream = new tty.ReadStream(fd);
    return {
      stream,
      close: () => {
        try { stream.pause(); } catch (_) { /* ignore */ }
        try { stream.destroy(); } catch (_) { /* ignore */ }
        try { stream.unref?.(); } catch (_) { /* ignore */ }
      }
    };
  } catch (_) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (_2) { /* ignore */ }
    }
    return null;
  }
}

function createInteractiveOperatorHooks({ input, output, stdout, skipManualCheckpoints = false, abortSignal = null, onInterrupt = null, sleepFn = null }) {
  const promptOut = output || stdout;
  if (skipManualCheckpoints || !input) return null;

  async function askLine(promptText, timeoutMs) {
    if (abortSignal?.aborted) return { status: 'aborted', value: '' };
    if (input.readableEnded || input.destroyed) {
      try { onInterrupt?.(); } catch (_) { /* ignore */ }
      return { status: 'closed', value: '' };
    }
    const rl = readline.createInterface({
      input,
      output: promptOut,
      terminal: Boolean(input?.isTTY && typeof promptOut?.on === 'function')
    });
    return new Promise(resolve => {
      let settled = false;
      let timer;
      const done = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rl.off('error', onClosed);
        promptOut.off?.('error', onClosed);
        abortSignal?.removeEventListener('abort', onAbort);
        input.off?.('end', onClosed);
        input.off?.('close', onClosed);
        rl.off('close', onClosed);
        rl.off('SIGINT', onSigint);
        try { rl.close(); } catch (_) { /* ignore */ }
        try { input.pause?.(); } catch (_) { /* ignore */ }
        resolve(result);
      };
      const onAbort = () => done({ status: 'aborted', value: '' });
      const onSigint = () => {
        if (settled) return;
        try { onInterrupt?.(); } catch (_) { /* ignore */ }
        done({ status: 'aborted', value: '' });
      };
      const onClosed = () => {
        if (settled) return;
        try { onInterrupt?.(); } catch (_) { /* ignore */ }
        done({ status: 'closed', value: '' });
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      rl.once('close', onClosed);
      rl.once('error', onClosed);
      promptOut.once?.('error', onClosed);
      if (timeoutMs) timer = setTimeout(onSigint, timeoutMs);
      rl.once('SIGINT', onSigint);
      input.once?.('end', onClosed);
      input.once?.('close', onClosed);
      rl.question(promptText, answer => {
        done({ status: 'answered', value: String(answer || '').trim() });
      });
    });
  }

  async function askCheckpoint(promptText, timeoutMs) {
    const reply = await askLine(`${promptText} [y=confirm / s=skip / f=fail]: `, timeoutMs);
    if (reply.status === 'aborted') return { status: 'failed', note: 'aborted' };
    if (reply.status === 'closed') return { status: 'failed', note: 'stdin-closed' };
    const norm = reply.value.toLowerCase();
    if (norm === 'y' || norm === 'yes') return { status: 'confirmed' };
    if (norm === 's' || norm === 'skip') return { status: 'skipped' };
    return { status: 'failed' };
  }

  return {
    autonomyCheckpoint: async ({ intervals = [], timezone, autonomyWindowSec }) => {
      const scheduleSummary = intervals.map(item => `${item.start}->${item.end}`).join(', ') || 'none';
      promptOut.write(`\n[Check 3] Gaia worker is now silent. Expected on-device schedule (${timezone || 'device TZ'}): ${scheduleSummary}.\n`);
      promptOut.write('Observe at least one scheduled ON and OFF transition with WAN blocked.\n');
      if (autonomyWindowSec > 0) {
        promptOut.write(`Waiting ${autonomyWindowSec}s autonomy observation window...\n`);
        const waited = await waitInterruptible(autonomyWindowSec * 1000, abortSignal, sleepFn);
        if (waited.aborted) return { status: 'failed', note: 'aborted' };
      }
      const onReply = await askLine('Observed scheduled ON time (HH:MM, s=skip, f=fail): ');
      if (onReply.status === 'aborted') return { status: 'failed', note: 'aborted' };
      if (onReply.status === 'closed') return { status: 'failed', note: 'stdin-closed' };
      const onNorm = onReply.value.toLowerCase();
      if (onNorm === 's' || onNorm === 'skip') return { status: 'skipped' };
      if (onNorm === 'f' || onNorm === 'fail') return { status: 'failed' };

      const offReply = await askLine('Observed scheduled OFF time (HH:MM, s=skip, f=fail): ');
      if (offReply.status === 'aborted') return { status: 'failed', note: 'aborted' };
      if (offReply.status === 'closed') return { status: 'failed', note: 'stdin-closed' };
      const offNorm = offReply.value.toLowerCase();
      if (offNorm === 's' || offNorm === 'skip') return { status: 'skipped' };
      if (offNorm === 'f' || offNorm === 'fail') return { status: 'failed' };

      return { status: 'confirmed', observedOnTime: onReply.value, observedOffTime: offReply.value };
    },
    coldBootCheckpoint: async () => {
      promptOut.write('\n[Check 4] Disable local NTP on the isolated bench LAN, power-cycle the plug, wait for LAN link, and confirm bulb stays OFF.\n');
      return askCheckpoint('Power-cycle completed with NTP blocked and isolated lamp OFF?');
    },
    restoreClockCheckpoint: async ({ afterDisarm = false } = {}) => {
      promptOut.write(afterDisarm
        ? '\n[Cleanup] Disarm verified. Re-enable local NTP on the isolated bench LAN now.\n'
        : '\n[Check 4] Re-enable local NTP so the plug synchronizes its clock before Check 5.\n');
      return askCheckpoint('Local NTP restored and plug clock synchronized?');
    },
    physicalShutoffCheckpoint: async ({ overrideDurationSec }) => {
      promptOut.write(`\n[Check 6c] Verified ON. Only while the lamp is visibly lit, press once now (${overrideDurationSec}s window). If dark or late, do not press.\n`);
      const response = await askCheckpoint('Physical button pressed and isolated lamp turned OFF?', overrideDurationSec * 1000);
      if (response.status === 'failed') promptOut.write('Stop. Do not press the button.\n');
      return response;
    },
    offlineCheckpoint: async () => {
      promptOut.write('\n[Check 8] Disconnect or block LAN access to the Shelly plug to verify stop_pending deferral.\n');
      return askCheckpoint('Is the plug currently unreachable from Gaia?');
    },
    reconnectCheckpoint: async () => {
      promptOut.write('\n[Check 8] Restore LAN reachability to the Shelly plug for verified disarm.\n');
      return askCheckpoint('Is the plug reachable again?');
    }
  };
}

function formatHumanSummary({ report, files }) {
  const lines = [
    `BA-02 Bench Qualification (${report.mode}) -> verdict: ${report.verdict.toUpperCase()}`,
    `Device: model=${report.device.model}, gen=${report.device.gen ?? 'unobserved'}, fw=${report.device.firmwareVersion}, tz=${report.device.timezone}, listing=${report.device.regionalListing}`,
    `Checks: ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped, ${report.summary.planned} planned`,
    ''
  ];
  for (const check of report.checks) {
    lines.push(`  [${check.status.toUpperCase()}] #${check.number} ${check.title}: ${check.observed}`);
  }
  if (Array.isArray(report.safetyChecklist) && report.safetyChecklist.length > 0) {
    lines.push('', 'Pre-bench safety checklist:');
    for (const item of report.safetyChecklist) {
      lines.push(`  [ ] ${item}`);
    }
  }
  lines.push('');
  lines.push(`Safe disarm: status=${report.disarm.status}, attempted=${report.disarm.attempted}`);
  lines.push(`Hold notice: ${report.holds.qualificationNote}`);
  if (files) {
    lines.push('Reports written to caller-specified private output directory (mode 0700, files 0600).');
  }
  return `${lines.join('\n')}\n`;
}

const FAILED_DISARM_WARNING = 'WARNING: Best-effort safe disarm did not confirm relay OFF. Physically disconnect the isolated test bulb and inspect the plug locally.\n';

function formatScratchCleanupWarning(scratchCleanup) {
  const reason = typeof scratchCleanup?.reason === 'string' && scratchCleanup.reason ? scratchCleanup.reason : 'cleanup-error';
  return `WARNING: Temporary scratch credential cleanup failed (code=${reason}). Inspect and delete leftover temporary gaia-ba02-scratch-* directories manually.\n`;
}

async function runCli(argv, deps = {}) {
  const env = deps.env || process.env;
  const stdin = deps.stdin || process.stdin;
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const openTtyInput = deps.openTtyInput || defaultOpenTtyInput;
  const redactor = createRedactor();
  if (typeof env?.SHELLY_BENCH_PASSWORD === 'string' && env.SHELLY_BENCH_PASSWORD) {
    redactor.addSensitive(env.SHELLY_BENCH_PASSWORD, 'password');
  }

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`${redactor.redactMultilineText(err.message)}\n`);
    return { exitCode: 2, report: null, files: null };
  }

  if (parsed.help) {
    stdout.write(USAGE_TEXT);
    return { exitCode: 0, report: null, files: null };
  }

  if (parsed.host) redactor.addSensitive(parsed.host, 'ip');
  if (parsed.wrongDeviceHost) redactor.addSensitive(parsed.wrongDeviceHost, 'ip');

  let password = '';
  let openedTty = null;
  const runAbortController = new AbortController();
  const forwardAbort = () => runAbortController.abort();
  if (deps.abortSignal) {
    if (deps.abortSignal.aborted) runAbortController.abort();
    else deps.abortSignal.addEventListener('abort', forwardAbort, { once: true });
  }
  try {
    let operator = deps.operator || null;
    if (parsed.apply) {
      password = await resolvePassword({
        passwordStdin: parsed.passwordStdin,
        env,
        stdin,
        stderr,
        abortSignal: runAbortController.signal
      });
      redactor.addSensitive(password, 'password');

      if (!operator && !parsed.skipManualCheckpoints) {
        let checkpointInput = null;
        if (!parsed.passwordStdin && stdin?.isTTY) {
          checkpointInput = stdin;
        } else {
          openedTty = openTtyInput({ stdout, stderr });
          checkpointInput = openedTty?.stream || null;
        }
        if (!checkpointInput) {
          const err = new Error(
            'Refused: interactive physical checkpoints require a controlling TTY. Run from an interactive terminal or pass --skip-manual-checkpoints for an incomplete automated-only run.'
          );
          err.code = 'BA02_TTY_REQUIRED';
          throw err;
        }
        operator = createInteractiveOperatorHooks({
          input: checkpointInput,
          output: parsed.json ? stderr : stdout,
          skipManualCheckpoints: false,
          abortSignal: runAbortController.signal,
          onInterrupt: () => runAbortController.abort(),
          sleepFn: deps.sleepFn
        });
      }
    }

    const result = await runBenchQualification({
      apply: parsed.apply,
      confirmIsolatedTestBulb: parsed.confirmIsolatedTestBulb,
      host: parsed.host,
      wrongDeviceHost: parsed.wrongDeviceHost,
      password,
      timezone: parsed.timezone,
      regionalListing: parsed.regionalListing,
      outputDir: parsed.outputDir,
      overrideDurationSec: parsed.overrideDurationSec,
      expiryDurationSec: parsed.expiryDurationSec,
      autonomyWindowSec: parsed.autonomyWindowSec,
      skipManualCheckpoints: parsed.skipManualCheckpoints,
      nowMs: deps.nowMs,
      request: deps.request,
      fsImpl: deps.fsImpl,
      scratchParent: deps.scratchParent,
      abortSignal: runAbortController.signal,
      operator
    });

    if (result.report.disarm?.status === 'failed') stderr.write(FAILED_DISARM_WARNING);
    if (result.report.checks[3]?.details?.clockRestoration === 'required-after-isolation') {
      stderr.write('WARNING: Physically isolate the test load before restoring local NTP on the bench LAN.\n');
    }
    if (result.report.scratchCleanup?.status === 'failed') stderr.write(formatScratchCleanupWarning(result.report.scratchCleanup));
    if (parsed.json) {
      const safeJsonReport = redactor.redactValue(result.report);
      redactor.assertNoSensitiveValueLeaks(safeJsonReport, 'CLI JSON output');
      stdout.write(`${JSON.stringify(safeJsonReport, null, 2)}\n`);
    } else {
      stdout.write(redactor.redactMultilineText(formatHumanSummary(result)));
    }


    const exitCode = result.report.verdict === 'pass' || result.report.verdict === 'dry-run' ? 0 : 1;
    return { exitCode, report: result.report, files: result.files };
  } catch (err) {
    if (err?.disarm?.status === 'failed') {
      stderr.write(FAILED_DISARM_WARNING);
    }
    if (err?.scratchCleanup?.status === 'failed') {
      stderr.write(formatScratchCleanupWarning(err.scratchCleanup));
    }
    stderr.write(`${redactor.redactMultilineText(err?.message || 'BA-02 harness failed.')}\n`);
    const code = err?.code && String(err.code).startsWith('BA02_') ? 2 : 1;
    return { exitCode: code, report: err?.report || null, files: null };
  } finally {
    password = '';
    deps.abortSignal?.removeEventListener('abort', forwardAbort);
    if (openedTty?.close) openedTty.close();
  }
}

if (require.main === module) {
  const controller = new AbortController();
  const handleSignal = () => {
    controller.abort();
  };
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
  process.on('SIGHUP', handleSignal);
  for (const stream of [process.stdin, process.stdout, process.stderr]) stream.on('error', handleSignal);
  runCli(process.argv.slice(2), { abortSignal: controller.signal })
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch(() => {
      process.exitCode = 1;
    });
}

module.exports = {
  FORBIDDEN_PASSWORD_FLAGS,
  USAGE_TEXT,
  parseCliArgs,
  resolvePassword,
  createInteractiveOperatorHooks,
  formatHumanSummary,
  runCli
};
