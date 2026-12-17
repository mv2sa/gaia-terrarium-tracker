'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { runCli } = require('../tools/babylon/ba02-bench-harness/cli');
const { runBenchQualification } = require('../tools/babylon/ba02-bench-harness/runner');
const { createRedactor } = require('../tools/babylon/ba02-bench-harness/redaction');

const HOST = '10.42.99.15';
const PASSWORD = 'Failure-Suite-Canary-Pass!42';
const DEVICE_ID = 'shellyplugusg4-deadbeef0011';
const MAC = 'DE:AD:BE:EF:00:11';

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

function createMockPlug(overrides = {}) {
  const state = {
    deviceId: overrides.deviceId ?? DEVICE_ID,
    mac: overrides.mac ?? MAC,
    model: overrides.model ?? 'S4PL-00116US',
    gen: overrides.gen ?? 4,
    ver: overrides.ver ?? '1.5.0',
    fwId: overrides.fwId ?? '20261201-120000/1.5.0-g9999aaa',
    authEn: overrides.authEn ?? true,
    password: overrides.password ?? PASSWORD,
    initialState: overrides.initialState ?? 'off',
    autoOn: overrides.autoOn ?? false,
    autoOff: overrides.autoOff ?? false,
    timezone: overrides.timezone ?? 'UTC',
    output: overrides.output ?? false,
    source: 'init',
    apower: overrides.apower ?? 0.3,
    voltage: overrides.voltage ?? 120.1,
    internalTempC: overrides.internalTempC ?? 30.0,
    errors: [...(overrides.errors || [])],
    timerDuration: null,
    timerStartedAt: null,
    clockSynced: overrides.clockSynced ?? true,
    online: true,
    failOnMethod: null,
    rev: 1,
    nextId: 1,
    nonce: 'nonce-fail-suite',
    jobs: structuredClone(overrides.initialJobs || [
      { id: 900, enable: false, timespec: '0 0 2 * * *', calls: [{ method: 'Switch.Set', params: { id: 0, on: false } }] }
    ]),
    requests: []
  };

  let nowMs = overrides.initialNowMs ?? Date.parse('2026-06-18T10:00:00Z');
  const getNowMs = () => nowMs;

  function checkTimer() {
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
      if (state.failOnMethod && frame.method === state.failOnMethod && req.headers.authorization) {
        state.failOnMethod = null;
        req.socket.destroy();
        return;
      }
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
            ver: state.ver,
            fw_id: state.fwId,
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
          apower: state.apower,
          voltage: state.voltage,
          temperature: { tC: state.internalTempC },
          ...(state.errors.length ? { errors: [...state.errors] } : {}),
          ...(state.timerDuration != null ? {
            timer_duration: state.timerDuration,
            timer_started_at: state.timerStartedAt,
            timer_type: 'toggle_after'
          } : {})
        }),
        'Switch.GetConfig': () => ({ id: 0, initial_state: state.initialState, auto_on: state.autoOn, auto_off: state.autoOff }),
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

const WRITE_METHODS = new Set(['Switch.Set', 'Schedule.Create', 'Schedule.Update', 'Schedule.Delete']);

describe('BA-02 fail-closed preflight and negative safety boundaries', () => {
  test.each([
    ['wrong model', { model: 'S3PL-00112EU' }, 'model', true],
    ['wrong generation', { gen: 3 }, 'model', true],
    ['disabled local auth', { authEn: false }, 'auth-disabled', true],
    ['initial_state=on', { initialState: 'on' }, 'initial_state=on', false],
    ['auto_on=true', { autoOn: true }, 'auto_on=true', false],
    ['auto_off=true', { autoOff: true }, 'auto_off=true', false],
    ['unsynchronized clock at preflight', { clockSynced: false }, 'unsynchronized-or-skewed-clock', false],
    ['enabled foreign job present', {
      initialJobs: [{ id: 77, enable: true, timespec: '0 0 6 * * *', calls: [] }]
    }, 'enabled-foreign-jobs=1', false]
  ])('fails closed on Check 1 (%s) with zero actuation RPCs', async (_label, overrides, expectedMarker, preAuth) => {
    const plug = createMockPlug(overrides);
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-preflight-'));
    const outDir = path.join(tempRoot, 'out');
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: outDir,
        nowMs: plug.getNowMs,
        request: plug.request
      });
      expect(res.report.verdict).toBe('fail');
      expect(res.report.checks[0].status).toBe('fail');
      expect(res.report.checks[0].observed).toContain(expectedMarker);
      // Checks 2-8 must be skipped when Check 1 fails closed.
      expect(res.report.checks.slice(1, 8).every(c => c.status === 'skipped')).toBe(true);
      // Zero actuation RPCs sent at any point.
      expect(plug.state.requests.filter(r => WRITE_METHODS.has(r.method))).toEqual([]);
      // For pre-auth rejections, zero Authorization headers sent.
      expect(plug.state.requests.some(r => r.authenticated)).toBe(!preAuth);
      expect(res.report.disarm.status).toBe('not-needed');
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('fails closed on timezone mismatch at Check 1 preflight with zero actuation', async () => {
    const plug = createMockPlug({ timezone: 'America/New_York' });
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-tz-'));
    const outDir = path.join(tempRoot, 'out');
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        timezone: 'America/Chicago',
        outputDir: outDir,
        nowMs: plug.getNowMs,
        request: plug.request
      });
      expect(res.report.verdict).toBe('fail');
      expect(res.report.checks[0].status).toBe('fail');
      expect(res.report.checks[0].observed).toContain('timezone-mismatch');
      expect(plug.state.requests.filter(r => WRITE_METHODS.has(r.method))).toEqual([]);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('fails closed on wrong password with zero actuation', async () => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-badpw-'));
    const outDir = path.join(tempRoot, 'out');
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: 'wrong-password-candidate',
        outputDir: outDir,
        nowMs: plug.getNowMs,
        request: plug.request
      });
      expect(res.report.verdict).toBe('fail');
      expect(res.report.checks[0].status).toBe('fail');
      expect(res.report.checks[0].observed).toContain('auth');
      expect(plug.state.requests.filter(r => WRITE_METHODS.has(r.method))).toEqual([]);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);
});

describe('BA-02 runtime fault detection and guaranteed finally safe disarm', () => {
  test.each(['deleted-journal', 'missing-power', 'auto-on', 'config-unreadable', 'changed-foreign'])(
    'service and direct cleanup preserve OFF protection on %s', async scenario => {
      const plug = createMockPlug();
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-incomplete-'));
      const scratchParent = path.join(root, 'scratch');
      fs.mkdirSync(scratchParent);
      let injected = false;
      const after = [];
      await plug.start();
      try {
        const res = await runBenchQualification({
          apply: true, confirmIsolatedTestBulb: true, host: HOST, password: PASSWORD,
          scratchParent, outputDir: path.join(root, 'out'), nowMs: plug.getNowMs,
          wrongDeviceHost: '10.42.99.16',
          request: async args => {
            const { method, params } = JSON.parse(args.body);
            if (injected) {
              after.push({ method, params, address: args.address });
              if (scenario === 'config-unreadable' && method === 'Switch.GetConfig') throw new Error('offline');
            }
            const response = await plug.request(args);
            if (!injected && method === 'Switch.Set' && params.on && args.headers.authorization) {
              injected = true;
              if (scenario === 'deleted-journal') {
                fs.unlinkSync(path.join(scratchParent, fs.readdirSync(scratchParent)[0], 'auth', 'smart-plug-sync.json'));
                throw new Error('lost response');
              }
              if (scenario === 'auto-on') plug.state.autoOn = true;
              if (scenario === 'missing-power') plug.state.apower = undefined;
              if (scenario === 'changed-foreign') plug.state.jobs[0].timespec = '0 0 4 * * *';
            }
            return response;
          },
          operator: { autonomyCheckpoint: async () => ({ status: 'failed' }) }
        });
        expect(injected).toBe(true);
        expect(res.report.disarm.status).toBe('failed');
        expect(res.report.checks[8].status).toBe('skipped');
        expect(after.every(r => r.address === HOST)).toBe(true);
        expect(after.some(r => r.method === 'Switch.Set' && r.params.on === false)).toBe(true);
        expect(plug.state.output).toBe(false);
        expect(plug.state.jobs.slice(1)).toMatchObject([{ enable: true, calls: [{ params: { on: false } }] }]);
        if (scenario === 'deleted-journal') {
          expect(res.report.disarm.reason).toBe('unknown-mutation');
          expect(after.filter(r => r.method === 'Shelly.GetDeviceInfo')).toHaveLength(2);
        } else {
          expect(res.report.disarm.remainingOwnedJobs).not.toBe(0);
          expect(res.report.disarm.reason).not.toBe('journal-missing');
        }
        expect(fs.readdirSync(scratchParent)).toEqual([]);
      } finally {
        await plug.stop();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }, 15000);

  test('stops before rebinding on electrical fault or power while off and refuses verified disarm', async () => {
    for (const faultSetup of [
      p => { p.state.errors = ['overtemp']; },
      p => { p.state.apower = 14.8; }
    ]) {
      const plug = createMockPlug();
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-fault-'));
      const outDir = path.join(tempRoot, 'out');
      await plug.start();
      try {
        const res = await runBenchQualification({
          apply: true,
          confirmIsolatedTestBulb: true,
          host: HOST,
          password: PASSWORD,
          outputDir: outDir,
          nowMs: plug.getNowMs,
          request: plug.request,
          operator: {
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
              faultSetup(plug);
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
          }
        });
        const check7 = res.report.checks.find(c => c.id === 'telemetry-and-audit-redaction');
        expect(res.report.verdict).toBe('fail');
        expect(res.report.checks[5].observed).toContain('Physical OFF');
        expect(check7.status).toBe('skipped');
        expect(res.report.disarm.status).toBe('failed');
        expect(plug.state.output).toBe(false);
        expect(plug.state.jobs.length).toBeGreaterThan(1);
        expect(plug.state.jobs.slice(1).every(job => job.enable && job.calls[0].params.on === false)).toBe(true);
        expect(plug.state.jobs[0].id).toBe(900);
      } finally {
        await plug.stop();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    }
  }, 15000);

  test.each(['synced', 'partial', 'diagnostic', 'auto-on', 'failed', 'throw'])('restores NTP after emergency cleanup on %s cold boot', async scenario => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-cb-phys-'));
    const outDir = path.join(tempRoot, 'out');
    const restored = jest.fn(async () => {
      const { output, timerDuration, jobs } = plug.state;
      restored.observed = { output, timerDuration, jobs: jobs.map(j => j.id) };
      return { status: 'confirmed' };
    });
    let rebooted = false, clockReads = 0;
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: outDir,
        nowMs: plug.getNowMs,
        request: async args => {
          const response = await plug.request(args);
          if (rebooted && JSON.parse(args.body).method === 'Sys.GetStatus' && args.headers.authorization) {
            clockReads++;
            if (scenario === 'diagnostic' && clockReads === 2) throw new Error('clock offline');
            if (scenario === 'partial') {
              const frame = JSON.parse(response.body);
              frame.result.time = '12:00';
              return { ...response, body: JSON.stringify(frame) };
            }
          }
          return response;
        },
        operator: {
          autonomyCheckpoint: async ({ expectedOnTime, expectedOffTime }) => {
            plug.advanceMs(6 * 3600 * 1000);
            return { status: 'confirmed', observedOnTime: expectedOnTime, observedOffTime: expectedOffTime };
          },
          coldBootCheckpoint: async () => {
            rebooted = true;
            plug.state.clockSynced = scenario === 'synced';
            if (scenario === 'throw') throw Error('terminal disconnected');
            if (scenario === 'failed') {
              plug.state.output = true;
              return { status: 'failed' };
            }
            plug.state.output = false;
            if (scenario === 'auto-on') {
              plug.state.timerDuration = 30;
              plug.state.timerStartedAt = Math.floor(plug.getNowMs() / 1000);
            }
            return { status: 'confirmed' };
          },
          restoreClockCheckpoint: restored,
          waitForOverrideExpiry: async ({ expiresAtMs }) => {
            plug.advanceMs(Math.max(1000, expiresAtMs - plug.getNowMs() + 1000));
          },
          // Relay stays ON instead of turning off -> Check 6c must fail honestly!
          physicalShutoffCheckpoint: async () => ({ status: 'confirmed' }),
          offlineCheckpoint: async () => {
            plug.state.online = false;
            return { status: 'confirmed' };
          },
          reconnectCheckpoint: async () => {
            plug.state.online = true;
            return { status: 'confirmed' };
          }
        }
      });
      expect(res.report.verdict).toBe('fail');
      expect(res.report.checks.find(c => c.id === 'cold-boot-clock-fail-closed').status).toBe('fail');
      expect(restored).toHaveBeenCalledTimes(1);
      expect(restored).toHaveBeenCalledWith({ afterDisarm: true });
      expect(restored.observed).toEqual({ output: false, timerDuration: null, jobs: [900] });
      expect(clockReads).toBe(({ synced: 1, partial: 1, diagnostic: 2 })[scenario] ?? 0);
      expect(res.report.checks.find(c => c.id === 'manual-override-lifecycle').status).toBe('skipped');
      expect(res.report.auditSummary.canaryLeakCheckPassed).toBeNull();
      expect(plug.state.output).toBe(false);
      expect(plug.state.jobs).toHaveLength(1);
      expect(plug.state.jobs[0].id).toBe(900);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('executes guaranteed finally safe disarm on mid-run abort, removing owned jobs and preserving foreign jobs', async () => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-abort-'));
    const outDir = path.join(tempRoot, 'out');
    const scratchParent = path.join(tempRoot, 'scratch');
    fs.mkdirSync(scratchParent, { mode: 0o700 });
    const controller = new AbortController();
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: outDir,
        scratchParent,
        abortSignal: controller.signal,
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: {
          autonomyCheckpoint: async () => {
            // Turn relay ON manually before aborting to ensure finally disarm turns relay OFF and deletes all 4 owned jobs.
            plug.state.output = true;
            controller.abort();
            return { status: 'failed' };
          }
        }
      });
      expect(res.report.verdict).toBe('fail');
      expect(res.report.disarm).toMatchObject({
        attempted: true,
        status: 'verified-off',
        remainingOwnedJobs: 0,
        relayVerifiedOff: true
      });
      expect(plug.state.output).toBe(false);
      expect(plug.state.jobs).toEqual([
        { id: 900, enable: false, timespec: '0 0 2 * * *', calls: [{ method: 'Switch.Set', params: { id: 0, on: false } }] }
      ]);
      expect(fs.readdirSync(scratchParent)).toEqual([]);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('direct disarm removes orphaned ON jobs but retains OFF protection and uncertainty after a lost update', async () => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-midwrite-'));
    const outDir = path.join(tempRoot, 'out');
    // Drop TCP socket on the first authenticated Schedule.Update after Schedule.Create has already persisted jobs on the plug.
    plug.state.failOnMethod = 'Schedule.Update';
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: outDir,
        nowMs: plug.getNowMs,
        request: plug.request
      });
      expect(res.report.verdict).toBe('fail');
      expect(res.report.checks[1].status).toBe('fail');
      // Journal was quarantined. Even verified relay OFF cannot prove a delayed write has settled.
      expect(res.report.disarm).toMatchObject({
        attempted: true,
        status: 'failed',
        reason: 'unknown-mutation',
        remainingOwnedJobs: 1,
        relayVerifiedOff: true
      });
      expect(plug.state.output).toBe(false);
      expect(plug.state.jobs).toHaveLength(2);
      expect(plug.state.jobs[1].calls[0].params.on).toBe(false);
      expect(plug.state.jobs[0].id).toBe(900);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('reports disarm failure, warns on stderr, and still deletes scratch credentials when plug stays unreachable during finally', async () => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-unreach-disarm-'));
    const outDir = path.join(tempRoot, 'out');
    const scratchParent = path.join(tempRoot, 'scratch');
    fs.mkdirSync(scratchParent, { mode: 0o700 });
    const controller = new AbortController();
    let stderrText = '';
    let stdoutText = '';
    await plug.start();
    try {
      const res = await runCli([
        '--apply', '--confirm-isolated-test-bulb', '--host', HOST, '--output-dir', outDir
      ], {
        env: { SHELLY_BENCH_PASSWORD: PASSWORD },
        stdout: { write: s => { stdoutText += s; } },
        stderr: { write: s => { stderrText += s; } },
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
      expect(res.report.verdict).toBe('fail');
      expect(res.report.disarm.status).toBe('failed');
      expect(stderrText).toContain('Physically disconnect the isolated test bulb');
      expect(stderrText).not.toContain(PASSWORD);
      expect(stdoutText).not.toContain(PASSWORD);
      expect(fs.readdirSync(scratchParent)).toEqual([]);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('attempts relay OFF unconditionally during finally disarm even when Schedule.List fails', async () => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-listfail-disarm-'));
    const outDir = path.join(tempRoot, 'out');
    const scratchParent = path.join(tempRoot, 'scratch');
    fs.mkdirSync(scratchParent, { mode: 0o700 });
    const controller = new AbortController();
    let failScheduleList = false;

    const wrappedRequest = async args => {
      const frame = JSON.parse(args.body);
      if (failScheduleList && frame.method === 'Schedule.List' && args.headers?.authorization) {
        throw new Error('injected-schedule-list-error');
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
        scratchParent,
        abortSignal: controller.signal,
        nowMs: plug.getNowMs,
        request: wrappedRequest,
        operator: {
          autonomyCheckpoint: async () => {
            plug.state.output = true;
            failScheduleList = true;
            controller.abort();
            return { status: 'failed' };
          }
        }
      });
      // Relay MUST be turned OFF best-effort even though Schedule.List failed, while disarm honestly reports failed.
      expect(plug.state.output).toBe(false);
      expect(res.report.disarm.status).toBe('failed');
      expect(res.report.disarm.relayVerifiedOff).toBe(true);
      expect(res.report.verdict).toBe('fail');
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('attempts relay OFF via preserved identity-bound outlet even when authenticated Switch.GetStatus fails during finally disarm', async () => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-statusfail-disarm-'));
    const outDir = path.join(tempRoot, 'out');
    const controller = new AbortController();
    let failAuthStatus = false;

    const wrappedRequest = async args => {
      const frame = JSON.parse(args.body);
      // Fail authenticated Switch.GetStatus (so connect() fails), while unauthenticated 401 challenge + Switch.Set still work.
      if (failAuthStatus && frame.method === 'Switch.GetStatus' && args.headers?.authorization) {
        return { status: 500, headers: {}, body: 'status-read-error' };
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
        operator: {
          autonomyCheckpoint: async () => {
            plug.state.output = true;
            failAuthStatus = true;
            controller.abort();
            return { status: 'failed' };
          }
        }
      });
      // Attempt relay OFF and remove ON jobs, but retain OFF protection without readback.
      expect(plug.state.output).toBe(false);
      expect(plug.state.jobs).toHaveLength(3);
      expect(plug.state.jobs.slice(1).every(job => job.enable && job.calls[0].params.on === false)).toBe(true);
      expect(plug.state.jobs[0].id).toBe(900);
      expect(res.report.disarm.status).toBe('failed');
      expect(res.report.verdict).toBe('fail');
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('refuses device swap after preflight before service.register and blocks energizing Switch.Set(true) when aborted mid-reconcile', async () => {
    const plug = createMockPlug();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-swap-abort-'));
    let preflightInfoSeen = false;
    const swapRequest = async args => {
      const frame = JSON.parse(args.body);
      if (frame.method === 'Shelly.GetDeviceInfo') {
        if (preflightInfoSeen) {
          plug.state.deviceId = 'shellyplugusg4-999999999999';
        }
        preflightInfoSeen = true;
      }
      return plug.request(args);
    };
    await plug.start();
    try {
      const swapRes = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: path.join(tempRoot, 'out-swap'),
        nowMs: plug.getNowMs,
        request: swapRequest
      });
      expect(swapRes.report.checks[0].status).toBe('pass');
      expect(swapRes.report.checks[1].status).toBe('fail');
      expect(plug.state.requests.filter(r => WRITE_METHODS.has(r.method))).toEqual([]);

      // Restore original deviceId and abort immediately after Schedule.Create so Switch.Set(true) is never sent.
      plug.state.deviceId = DEVICE_ID;
      plug.state.requests.length = 0;
      const controller = new AbortController();
      const abortRequest = async args => {
        const frame = JSON.parse(args.body);
        const reply = await plug.request(args);
        if (frame.method === 'Schedule.Create' && args.headers?.authorization && !controller.signal.aborted) {
          controller.abort();
        }
        return reply;
      };
      const abortRes = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: path.join(tempRoot, 'out-abortwrite'),
        abortSignal: controller.signal,
        nowMs: plug.getNowMs,
        request: abortRequest
      });
      expect(plug.state.requests.filter(r => r.method === 'Switch.Set' && r.params?.on === true)).toEqual([]);
      expect(abortRes.report.disarm.status).toBe('verified-off');
      expect(plug.state.output).toBe(false);
    } finally {
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);

  test('fails overall verdict when all 9 checks pass but scratch credential cleanup fails', async () => {
    const plug = createMockPlug({ initialNowMs: Date.parse('2026-06-18T20:00:00Z') });
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-cleanup-fail-verdict-'));
    const outDir = path.join(tempRoot, 'out');
    const scratchParent = path.join(tempRoot, 'scratch');
    fs.mkdirSync(scratchParent, { mode: 0o700 });
    let blockRm = true;
    const guardedFs = {
      ...fs,
      rmSync(target, opts) {
        if (blockRm && String(target).startsWith(scratchParent)) {
          throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
        }
        return fs.rmSync(target, opts);
      }
    };
    await plug.start();
    try {
      const res = await runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: outDir,
        scratchParent,
        fsImpl: guardedFs,
        nowMs: plug.getNowMs,
        request: plug.request,
        operator: {
          // Observe both edges across midnight before rebuilding the next check's schedules.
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
        }
      });
      expect(res.report.summary.passed).toBe(9);
      expect(res.report.scratchCleanup).toEqual({ status: 'failed', reason: 'EROFS' });
      expect(res.report.verdict).toBe('fail');
    } finally {
      blockRm = false;
      await plug.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 15000);
});

describe('BA-02 output directory hardening and redaction leak guard', () => {
  test('refuses symlink or non-0700 output directories before contacting any plug', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ba02-outdir-'));
    const realDir = path.join(tempRoot, 'real');
    const linkDir = path.join(tempRoot, 'link');
    const wideDir = path.join(tempRoot, 'wide');
    const roDir = path.join(tempRoot, 'readonly');
    fs.mkdirSync(realDir, { mode: 0o700 });
    fs.symlinkSync(realDir, linkDir);
    fs.mkdirSync(wideDir, { mode: 0o755 });
    fs.chmodSync(wideDir, 0o755);
    fs.mkdirSync(roDir, { mode: 0o700 });
    fs.chmodSync(roDir, 0o500);
    const requestSpy = jest.fn();

    try {
      await expect(runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: linkDir,
        request: requestSpy
      })).rejects.toMatchObject({ code: 'BA02_OUTPUT_DIR_UNSAFE' });

      await expect(runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: wideDir,
        request: requestSpy
      })).rejects.toMatchObject({ code: 'BA02_OUTPUT_DIR_UNSAFE' });

      await expect(runBenchQualification({
        apply: true,
        confirmIsolatedTestBulb: true,
        host: HOST,
        password: PASSWORD,
        outputDir: roDir,
        request: requestSpy
      })).rejects.toMatchObject({ code: 'BA02_OUTPUT_DIR_UNSAFE' });

      const decoyTarget = path.join(tempRoot, 'decoy.txt');
      fs.writeFileSync(decoyTarget, 'keep');
      fs.symlinkSync(decoyTarget, path.join(realDir, 'ba02-qualification-report.json'));
      await expect(runBenchQualification({
        apply: false,
        outputDir: realDir
      })).rejects.toMatchObject({ code: 'BA02_OUTPUT_FILE_UNSAFE' });

      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      try { fs.chmodSync(roDir, 0o700); } catch (_) { /* ignore */ }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('redactor scrubs IPv4, IPv6, MAC, Shelly device IDs, and passwords while preserving ISO timestamps and semver', () => {
    const redactor = createRedactor({
      initialSensitive: [
        { value: '192.168.50.10', kind: 'ip' },
        { value: 'AA:BB:CC:11:22:33', kind: 'mac' },
        { value: 'shellyplugusg4-aabbcc112233', kind: 'deviceId' },
        { value: 'S3cr3t+Pass$!', kind: 'password' }
      ]
    });
    const sample = 'Time 2026-12-15T10:00:00.000Z fw 1.5.0 host 192.168.50.10 v6 fe80::1 scoped fe80::abcd%eth0 mac aabbcc112233 id shellyplugusg4-aabbcc112233 pw S3cr3t+Pass$!';
    const cleaned = redactor.redactText(sample);
    expect(cleaned).toContain('2026-12-15T10:00:00.000Z');
    expect(cleaned).toContain('1.5.0');
    expect(cleaned).not.toContain('192.168.50.10');
    expect(cleaned).not.toContain('fe80::1');
    expect(cleaned).not.toContain('fe80::abcd');
    expect(cleaned).not.toContain('eth0');
    expect(cleaned).not.toContain('aabbcc112233');
    expect(cleaned).not.toContain('S3cr3t+Pass$!');
    expect(redactor.findSensitiveLeaks(cleaned)).toEqual([]);
    expect(() => redactor.assertNoSensitiveLeaks('Leaked 10.0.0.1 here', 'test')).toThrow(/BA02|unredacted/);
    expect(() => redactor.assertNoSensitiveLeaks('Leaked fe80::abcd%eth0 here', 'test')).toThrow(/BA02|unredacted/);
  });
});
