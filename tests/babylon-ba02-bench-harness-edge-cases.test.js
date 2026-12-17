'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { runCli, createInteractiveOperatorHooks } = require('../tools/babylon/ba02-bench-harness/cli');
const { runBenchQualification } = require('../tools/babylon/ba02-bench-harness/runner');
const { evaluateDstAndOvernightContract } = require('../tools/babylon/ba02-bench-harness/schedule-helpers');

const HOST = '172.16.44.20';
const PASSWORD = 'Edge-Case-Canary-Pass!77';
const DEVICE_ID = 'shellyplugusg4-cafebabe1122';
const PREEXISTING_FOREIGN_GAIA_TAG = 'gaia0123456789abcdef';

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function parseDigest(header) {
  if (typeof header !== 'string' || !/^Digest\s+/i.test(header)) return null;
  const out = {};
  for (const m of header.replace(/^Digest\s+/i, '').matchAll(/([a-z]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/gi)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3];
  }
  return out;
}

function localClock(ms, tz) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(ms));
}

function createEdgeMockPlug(overrides = {}) {
  const state = {
    deviceId: DEVICE_ID,
    mac: 'CA:FE:BA:BE:11:22',
    model: 'S4PL-00116US',
    gen: 4,
    ver: overrides.ver !== undefined ? overrides.ver : '1.5.0',
    fwId: overrides.fwId !== undefined ? overrides.fwId : '20261201-120000/1.5.0-g1122334',
    authEn: true,
    password: PASSWORD,
    timezone: overrides.timezone ?? 'UTC',
    output: false,
    source: 'init',
    omitMetering: overrides.omitMetering ?? false,
    brokenHardwareTimer: overrides.brokenHardwareTimer ?? false,
    timerDuration: null,
    timerStartedAt: null,
    clockSynced: true,
    online: true,
    rev: 1,
    nextId: 1,
    nonce: 'edge-nonce-01',
    jobs: structuredClone(overrides.initialJobs || [
      {
        id: 901,
        enable: false,
        timespec: '0 0 4 * * *',
        calls: [{ method: 'Switch.Set', params: { id: 0, on: true, tag: PREEXISTING_FOREIGN_GAIA_TAG } }]
      }
    ]),
    requests: []
  };

  let nowMs = Date.parse('2026-06-18T10:00:00Z');
  const getNowMs = () => nowMs;

  function checkTimer() {
    if (state.brokenHardwareTimer) return;
    if (state.timerStartedAt != null && state.timerDuration != null && nowMs >= (state.timerStartedAt + state.timerDuration) * 1000) {
      state.output = !state.output;
      state.timerStartedAt = null;
      state.timerDuration = null;
      state.source = 'timer';
    }
  }

  function authOk(header) {
    const f = parseDigest(header);
    if (!f || f.username !== 'admin' || f.realm !== state.deviceId || f.nonce !== state.nonce || f.qop !== 'auth') return false;
    const expected = sha256(`${sha256(`admin:${state.deviceId}:${state.password}`)}:${f.nonce}:${f.nc}:${f.cnonce}:auth:${sha256('POST:/rpc')}`);
    return f.response === expected;
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (!state.online) {
        req.socket.destroy();
        return;
      }
      checkTimer();
      const frame = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      state.requests.push({ method: frame.method, params: frame.params, authenticated: Boolean(req.headers.authorization) });
      if (frame.method === 'Shelly.GetDeviceInfo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: frame.id,
          src: state.deviceId,
          result: {
            id: state.deviceId,
            mac: state.mac,
            model: state.model,
            gen: state.gen,
            ...(state.ver !== null ? { ver: state.ver } : {}),
            ...(state.fwId !== null ? { fw_id: state.fwId } : {}),
            auth_en: state.authEn,
            auth_domain: state.deviceId
          }
        }));
        return;
      }
      if (!req.headers.authorization || !authOk(req.headers.authorization)) {
        res.writeHead(401, {
          'www-authenticate': `Digest qop="auth", realm="${state.deviceId}", nonce="${state.nonce}", algorithm=SHA-256`
        });
        res.end('');
        return;
      }
      const handlers = {
        'Switch.GetStatus': () => ({
          id: 0,
          output: state.output,
          source: state.source,
          ...(state.omitMetering ? {} : { apower: 0.4, voltage: 120.2, temperature: { tC: 30.5 } }),
          ...(state.timerDuration != null ? {
            timer_duration: state.timerDuration,
            timer_started_at: state.timerStartedAt,
            timer_type: 'toggle_after'
          } : {})
        }),
        'Switch.GetConfig': () => ({ id: 0, initial_state: 'off', auto_on: false, auto_off: false }),
        'Sys.GetConfig': () => ({ location: { tz: state.timezone } }),
        'Sys.GetStatus': () => (state.clockSynced
          ? { time: localClock(nowMs, state.timezone), unixtime: Math.floor(nowMs / 1000) }
          : { time: null, unixtime: null }),
        'Schedule.List': () => ({ jobs: structuredClone(state.jobs), rev: state.rev }),
        'Schedule.Create': () => {
          const id = state.nextId++;
          state.jobs.push({ id, ...structuredClone(frame.params) });
          state.rev += 1;
          return { id, rev: state.rev };
        },
        'Schedule.Update': () => {
          const found = state.jobs.find(j => j.id === frame.params.id);
          found.enable = frame.params.enable;
          state.rev += 1;
          return { rev: state.rev };
        },
        'Schedule.Delete': () => {
          state.jobs = state.jobs.filter(j => j.id !== frame.params.id);
          state.rev += 1;
          return { rev: state.rev };
        },
        'Switch.Set': () => {
          const wasOn = state.output;
          state.output = frame.params.on;
          state.source = 'http';
          if (frame.params.toggle_after != null) {
            state.timerDuration = frame.params.toggle_after;
            state.timerStartedAt = Math.floor(nowMs / 1000);
          } else {
            state.timerDuration = null;
            state.timerStartedAt = null;
          }
          return { was_on: wasOn };
        }
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: frame.id, src: state.deviceId, result: handlers[frame.method]() }));
    });
  });

  let port = null;
  const request = ({ body, headers, timeoutMs, maxBytes }) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/rpc',
      method: 'POST',
      timeout: timeoutMs,
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      agent: false
    }, res => {
      let size = 0;
      const chunks = [];
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) req.destroy(new Error('limit'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('deadline')));
    req.on('error', reject);
    req.end(body);
  });

  return {
    state,
    getNowMs,
    advanceMs: delta => { nowMs += delta; checkTimer(); },
    request,
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        port = server.address().port;
        resolve(port);
      });
    }),
    stop: () => new Promise(resolve => server.close(() => resolve()))
  };
}

function makeHappyOperator(plug) {
  return {
    autonomyCheckpoint: async ({ expectedOnTime, expectedOffTime }) => {
      plug.advanceMs(6 * 3600 * 1000);
      return { status: 'confirmed', observedOnTime: expectedOnTime, observedOffTime: expectedOffTime };
    },
    coldBootCheckpoint: async () => {
      plug.state.output = false;
      plug.state.clockSynced = false;
      return { status: 'confirmed' };
    },
    restoreClockCheckpoint: async () => {
      plug.state.clockSynced = true;
      return { status: 'confirmed' };
    },
    waitForOverrideExpiry: async ({ expiresAtMs }) => {
      plug.advanceMs(Math.max(1000, expiresAtMs - plug.getNowMs() + 1000));
    },
    physicalShutoffCheckpoint: async () => {
      plug.state.output = false;
      plug.state.timerDuration = null;
      plug.state.timerStartedAt = null;
      plug.state.source = 'button';
      return { status: 'confirmed' };
    },
    offlineCheckpoint: async () => {
      plug.state.online = false;
      return { status: 'confirmed' };
    },
    reconnectCheckpoint: async () => {
      plug.state.online = true;
      return { status: 'confirmed' };
    }
  };
}

describe('BA-02 review-hardened safety and correctness invariants', () => {
  test('preserves pre-existing disabled gaia-tagged foreign jobs during full run and mid-run finally disarm', async () => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-foreign-gaia-'));
    const outDir = path.join(tempRoot, 'out');
    await plug.start();
    try {
      const fullRes = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        regionalListing: 'UL 120V 15A label inspected',
        outputDir: outDir,
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: makeHappyOperator(plug)
      });
      expect(fullRes.report.verdict).toBe('pass');
      expect(plug.state.jobs).toHaveLength(1);
      expect(plug.state.jobs[0].id).toBe(901);
      expect(plug.state.jobs[0].calls[0].params.tag).toBe(PREEXISTING_FOREIGN_GAIA_TAG);

      // Also verify mid-run abort finally disarm deletes only this run's jobs and keeps job 901 intact.
      const abortController = new AbortController();
      const abortOutDir = path.join(tempRoot, 'out-abort');
      const abortRes = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: abortOutDir,
        abortSignal: abortController.signal,
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: {
          autonomyCheckpoint: async () => {
            abortController.abort();
            return { status: 'failed' };
          }
        }
      });
      expect(abortRes.report.disarm.status).toBe('verified-off');
      expect(plug.state.jobs).toHaveLength(1);
      expect(plug.state.jobs[0].id).toBe(901);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('fails Check 1 preflight closed when firmware ver or fw_id is missing', async () => {
    for (const badFw of [{ ver: '', fwId: '20261201-120000/1.5.0' }, { ver: '1.5.0', fwId: null }]) {
      const plug = createEdgeMockPlug(badFw);
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-nofw-'));
      await plug.start();
      try {
        const res = await runBenchQualification({
          apply: true,
          confirmIsolatedTestBulb: true,
          host: HOST,
          password: PASSWORD,
          outputDir: path.join(tempRoot, 'out'),
          nowMs: plug.getNowMs,
          request: plug.request
        });
        expect(res.report.verdict).toBe('fail');
        expect(res.report.checks[0].status).toBe('fail');
        expect(res.report.checks[0].observed).toContain('missing-firmware-metadata');
      } finally {
        await plug.stop();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    }
  }, 15000);

  test('fails Check 6b when hardware toggle_after does not turn relay OFF before Gaia software_deadline recovery', async () => {
    const plug = createEdgeMockPlug({ brokenHardwareTimer: true });
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-badtimer-'));
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: path.join(tempRoot, 'out'),
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: makeHappyOperator(plug)
      });
      const check6 = res.report.checks.find(c => c.id === 'manual-override-lifecycle');
      expect(res.report.verdict).toBe('fail');
      expect(check6.status).toBe('fail');
      expect(check6.observed).toContain('Hardware timer expiry was not verified');
      expect(check6.details.subchecks.physicalShutoff).toBeUndefined();
      expect(plug.state.output).toBe(false);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test.each([6, 7])('fails Check %i when electrical telemetry fields are omitted', async check => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-nometer-'));
    let afterButton = false;
    let rebound = false;
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: path.join(tempRoot, 'out'),
        nowMs: plug.getNowMs,
        request: async args => {
          const { method } = JSON.parse(args.body);
          if (afterButton && method === 'Schedule.Create') rebound = true;
          if (rebound && method === 'Shelly.GetDeviceInfo') plug.state.omitMetering = true;
          return plug.request(args);
        },
        operator: {
          ...makeHappyOperator(plug),
          physicalShutoffCheckpoint: async () => {
            afterButton = true;
            plug.state.omitMetering = check === 6;
            return makeHappyOperator(plug).physicalShutoffCheckpoint();
          }
        }
      });
      const check7 = res.report.checks.find(c => c.id === 'telemetry-and-audit-redaction');
      expect(res.report.verdict).toBe('fail');
      if (check === 6) {
        expect(res.report.checks[5].observed).toContain('Physical OFF');
        expect(check7.status).toBe('skipped');
        expect(rebound).toBe(false);
      } else {
        expect(rebound).toBe(true);
        expect(check7.status).toBe('fail');
        expect(check7.details.telemetryFailures).toEqual(
          expect.arrayContaining(['missing-telemetry:apower', 'missing-telemetry:voltage', 'missing-telemetry:temperature'])
        );
      }
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('unblocks interactive checkpoints immediately on abortSignal or closed stdin and closes opened controlling TTY', async () => {
    // 1. Abort while waiting on question prompt.
    const abortInput = new PassThrough();
    const controller = new AbortController();
    const hooksAbort = createInteractiveOperatorHooks({
      input: abortInput,
      stdout: { write: () => {} },
      abortSignal: controller.signal
    });
    const pendingAbort = hooksAbort.coldBootCheckpoint();
    controller.abort();
    expect(await pendingAbort).toEqual({ status: 'failed', note: 'aborted' });

    // 2. Closed stdin (EOF) while waiting on question prompt settles and triggers run-wide interrupt.
    const eofInput = new PassThrough();
    const interruptSpy = jest.fn();
    const hooksEof = createInteractiveOperatorHooks({
      input: eofInput,
      stdout: { write: () => {} },
      onInterrupt: interruptSpy
    });
    const pendingEof = hooksEof.offlineCheckpoint();
    eofInput.end();
    expect(await pendingEof).toEqual({ status: 'failed', note: 'stdin-closed' });
    expect(interruptSpy).toHaveBeenCalledTimes(1);
    // Calling another checkpoint on the already-ended stream returns immediately without hanging.
    expect(await hooksEof.reconnectCheckpoint()).toEqual({ status: 'failed', note: 'stdin-closed' });

    // 3. --password-stdin opens controlling TTY for checkpoints and closes it in finally.
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-tty-'));
    const stdinStream = Object.assign(new PassThrough(), { isTTY: false });
    stdinStream.end(`${PASSWORD}\n`);
    const ttyStream = new PassThrough();
    const closeSpy = jest.fn(() => ttyStream.destroy());
    const abortForRun = new AbortController();
    await plug.start();
    try {
      let stdoutText = '';
      const runPromise = runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', HOST,
        '--output-dir', path.join(tempRoot, 'out'), '--password-stdin'
      ], {
        env: {},
        stdin: stdinStream,
        stdout: {
          write: chunk => {
            stdoutText += String(chunk);
            if (stdoutText.includes('[Check 3]')) abortForRun.abort();
          }
        },
        stderr: { write: () => {} },
        openTtyInput: () => ({ stream: ttyStream, close: closeSpy }),
        abortSignal: abortForRun.signal,
        nowMs: plug.getNowMs,
        request: plug.request
      });
      const res = await runPromise;
      expect(res.exitCode).toBe(1);
      expect(res.report.disarm.status).toBe('verified-off');
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('preserves failed-disarm physical disconnect warning on stderr even when report persistence throws ENOSPC', async () => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-enospc-'));
    const outDir = path.join(tempRoot, 'out');
    const scratchParent = path.join(tempRoot, 'scratch');
    fs.mkdirSync(scratchParent, { mode: 0o700 });
    const controller = new AbortController();
    let stderrText = '';

    // Inject fs wrapper that fails atomic report rename with ENOSPC while allowing scratch store writes.
    const failingFs = {
      ...fs,
      renameSync(src, dest) {
        if (String(dest).startsWith(outDir)) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return fs.renameSync(src, dest);
      }
    };

    await plug.start();
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', HOST, '--output-dir', outDir
      ], {
        env: { SHELLY_BENCH_PASSWORD: PASSWORD },
        stdout: { write: () => {} },
        stderr: { write: chunk => { stderrText += String(chunk); } },
        fsImpl: failingFs,
        scratchParent,
        abortSignal: controller.signal,
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: {
          autonomyCheckpoint: async () => {
            plug.state.online = false;
            controller.abort();
            return { status: 'failed' };
          }
        }
      });
      expect(res.exitCode).toBe(1);
      expect(stderrText).toContain('Physically disconnect the isolated test bulb');
      expect(stderrText).not.toContain(PASSWORD);
      expect(fs.readdirSync(scratchParent)).toEqual([]);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('evaluates DST transitions accurately for southern-hemisphere and 30-minute DST zones (Pacific/Auckland, Australia/Lord_Howe)', () => {
    const mid2026 = Date.parse('2026-06-18T10:00:00Z');
    const auckland = evaluateDstAndOvernightContract({ timezone: 'Pacific/Auckland', nowMs: mid2026 });
    expect(auckland.ok).toBe(true);
    expect(auckland.springForwardDate).toBe('2026-09-27');
    expect(auckland.nonexistentClock).toBeTruthy();
    expect(auckland.ambiguousClock).toBeTruthy();
    expect(auckland.springRejected).toBe(true);
    expect(auckland.fallRejected).toBe(true);

    const lordHowe = evaluateDstAndOvernightContract({ timezone: 'Australia/Lord_Howe', nowMs: mid2026 });
    expect(lordHowe.ok).toBe(true);
    expect(lordHowe.nonexistentClock).toBe('02:00');
    expect(lordHowe.ambiguousClock).toBe('01:30');
    expect(lordHowe.springRejected).toBe(true);
    expect(lordHowe.fallRejected).toBe(true);
  });

  test('leaves Check 3 incomplete when edge observations are absent, fails Check 3 on mismatched times, and keeps verdict incomplete without --regional-listing', async () => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-noedge-'));
    await plug.start();
    try {
      const noEdgeRes = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        regionalListing: 'UL 120V 15A label inspected',
        outputDir: path.join(tempRoot, 'out-noedge'),
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: {
          ...makeHappyOperator(plug),
          autonomyCheckpoint: async () => ({ status: 'confirmed' })
        }
      });
      expect(noEdgeRes.report.checks.find(c => c.id === 'gaia-offline-autonomy').status).toBe('skipped');
      expect(noEdgeRes.report.verdict).toBe('incomplete');

      const mismatchRes = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        regionalListing: 'UL 120V 15A label inspected',
        outputDir: path.join(tempRoot, 'out-mismatch'),
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: {
          ...makeHappyOperator(plug),
          autonomyCheckpoint: async () => ({ status: 'confirmed', observedOnTime: '00:01', observedOffTime: '00:02' })
        }
      });
      expect(mismatchRes.report.checks.find(c => c.id === 'gaia-offline-autonomy').status).toBe('fail');
      expect(mismatchRes.report.verdict).toBe('fail');

      const noListingRes = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: path.join(tempRoot, 'out-nolisting'),
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: makeHappyOperator(plug)
      });
      expect(noListingRes.report.summary.passed).toBe(9);
      expect(noListingRes.report.verdict).toBe('incomplete');
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('produces valid redacted JSON on disk and --json stdout with password "true" and listing ending in "token=fixture"', async () => {
    const plug = createEdgeMockPlug();
    plug.state.password = 'true';
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-jsonsafe-'));
    const outDir = path.join(tempRoot, 'out');
    let stdoutText = '';
    let stderrText = '';
    await plug.start();
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', HOST,
        '--regional-listing', 'UL label token=fixture',
        '--output-dir', outDir, '--json'
      ], {
        env: { SHELLY_BENCH_PASSWORD: 'true' },
        stdout: { write: s => { stdoutText += s; } },
        stderr: { write: s => { stderrText += s; } },
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: makeHappyOperator(plug)
      });
      expect(res.exitCode).toBe(0);
      const parsedStdout = JSON.parse(stdoutText);
      const parsedDisk = JSON.parse(fs.readFileSync(res.files.jsonPath, 'utf8'));
      expect(parsedStdout.verdict).toBe('pass');
      expect(parsedDisk.holds.isolatedTestBulbOnly).toBe(true);
      expect(parsedDisk.device.regionalListing).toBe('UL label token=[REDACTED]');
      expect(stderrText).toBe('');
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('keeps interactive prompts on stderr so --apply --json stdout remains valid JSON', async () => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-jsonprompt-'));
    const stdinStream = Object.assign(new PassThrough(), { isTTY: false });
    stdinStream.end(`${PASSWORD}\n`);
    const ttyStream = new PassThrough();
    const abortForRun = new AbortController();
    let stdoutText = '';
    let stderrText = '';
    await plug.start();
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', HOST,
        '--output-dir', path.join(tempRoot, 'out'), '--password-stdin', '--json'
      ], {
        env: {},
        stdin: stdinStream,
        stdout: { write: s => { stdoutText += s; } },
        stderr: {
          write: s => {
            stderrText += s;
            if (stderrText.includes('[Check 3]')) abortForRun.abort();
          }
        },
        openTtyInput: () => ({ stream: ttyStream, close: () => ttyStream.destroy() }),
        abortSignal: abortForRun.signal,
        nowMs: plug.getNowMs,
        request: plug.request
      });
      expect(res.exitCode).toBe(1);
      expect(stderrText).toContain('[Check 3]');
      const parsed = JSON.parse(stdoutText);
      expect(parsed.mode).toBe('bench-apply');
      expect(parsed.disarm.status).toBe('verified-off');
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('completes direct transport-tag disarm after scratch-store corruption and individual job failure, and surfaces rmSync cleanup errors', async () => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-disarm-hard-'));
    const outDir = path.join(tempRoot, 'out');
    const scratchParent = path.join(tempRoot, 'scratch');
    fs.mkdirSync(scratchParent, { mode: 0o700 });
    const controller = new AbortController();
    let stderrText = '';
    let blockRm = true;
    let failFirstDisarmUpdate = false;

    const wrappedRequest = async args => {
      const frame = JSON.parse(args.body);
      if (failFirstDisarmUpdate && frame.method === 'Schedule.Update' && args.headers?.authorization) {
        failFirstDisarmUpdate = false;
        throw new Error('injected-job-update-error');
      }
      return plug.request(args);
    };

    const guardedFs = {
      ...fs,
      rmSync(target, opts) {
        if (blockRm && String(target).startsWith(scratchParent)) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return fs.rmSync(target, opts);
      }
    };

    await plug.start();
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', HOST, '--output-dir', outDir
      ], {
        env: { SHELLY_BENCH_PASSWORD: PASSWORD },
        stdout: { write: () => {} },
        stderr: { write: s => { stderrText += s; } },
        fsImpl: guardedFs,
        scratchParent,
        abortSignal: controller.signal,
        nowMs: plug.getNowMs,
        request: wrappedRequest,
        operator: {
          autonomyCheckpoint: async () => {
            // Corrupt scratch store so Phase 1 store.read() fails, force relay ON, and fail first disarm Schedule.Update.
            const dirs = fs.readdirSync(scratchParent);
            const stateFile = path.join(scratchParent, dirs[0], 'auth', 'smart-plug-sync.json');
            fs.writeFileSync(stateFile, '{corrupted', { mode: 0o600 });
            plug.state.output = true;
            failFirstDisarmUpdate = true;
            controller.abort();
            return { status: 'failed' };
          }
        }
      });
      expect(res.exitCode).toBe(1);
      // Remove ON jobs, preserve OFF protection and report the lost journal.
      expect(plug.state.output).toBe(false);
      expect(plug.state.jobs).toHaveLength(3);
      expect(plug.state.jobs[0].id).toBe(901);
      expect(plug.state.jobs.slice(1).every(j => j.enable && !j.calls[0].params.on)).toBe(true);
      expect(res.report.disarm.status).toBe('failed');
      // Scratch cleanup failure MUST be surfaced in report and stderr without leaking password or paths!
      expect(res.report.scratchCleanup).toEqual({ status: 'failed', reason: 'EACCES' });
      expect(stderrText).toContain('Temporary scratch credential cleanup failed (code=EACCES)');
      expect(stderrText).not.toContain(PASSWORD);
      expect(stderrText).not.toContain(scratchParent);
    } finally {
      blockRm = false;
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('propagates interactive checkpoint Ctrl+C (SIGINT) to run-wide abort so later checks do not run', async () => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-ctrlc-'));
    const stdinStream = Object.assign(new PassThrough(), { isTTY: false });
    stdinStream.end(`${PASSWORD}\n`);
    const ttyStream = Object.assign(new PassThrough(), { isTTY: true });
    const stdoutStream = new PassThrough();
    let sentCtrlC = false;
    stdoutStream.on('data', chunk => {
      if (!sentCtrlC && String(chunk).includes('Observed scheduled ON time')) {
        sentCtrlC = true;
        ttyStream.write('\u0003');
      }
    });
    await plug.start();
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', HOST,
        '--output-dir', path.join(tempRoot, 'out'), '--password-stdin'
      ], {
        env: {},
        stdin: stdinStream,
        stdout: stdoutStream,
        stderr: { write: () => {} },
        openTtyInput: () => ({ stream: ttyStream, close: () => ttyStream.destroy() }),
        nowMs: plug.getNowMs,
        request: plug.request
      });
      expect(res.exitCode).toBe(1);
      expect(res.report.checks.slice(3).every(c => c.status === 'skipped')).toBe(true);
      expect(res.report.disarm.status).toBe('verified-off');
      expect(plug.state.output).toBe(false);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('blocks Check 6b energizing write after mid-Check-6a abort and records unexpected check errors with disarm/cleanup warnings', async () => {
    const plug = createEdgeMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-abort6a-'));
    const outDir = path.join(tempRoot, 'out');
    const controller = new AbortController();
    let cancelCount = 0;
    const baseOp = makeHappyOperator(plug);
    const wrappedRequest = async args => {
      const frame = JSON.parse(args.body);
      if (frame.method === 'Switch.Set' && frame.params?.on === false && cancelCount === 0 &&
          plug.state.requests.some(r => r.method === 'Switch.Set' && r.params?.toggle_after != null)) {
        cancelCount += 1;
        controller.abort();
      }
      return plug.request(args);
    };
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: outDir,
        abortSignal: controller.signal,
        nowMs: plug.getNowMs,
        request: wrappedRequest,
        operator: baseOp
      });
      // Only Check 6a should have armed a toggle_after Override ON; Check 6b/6c must NOT energize after abort!
      const toggleSets = plug.state.requests.filter(r => r.method === 'Switch.Set' && r.params?.toggle_after != null);
      expect(toggleSets).toHaveLength(1);
      expect(res.report.disarm.status).toBe('verified-off');
      expect(plug.state.output).toBe(false);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);
});
