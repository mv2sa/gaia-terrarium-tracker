'use strict';

const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createTimelapseQualityRunner } = require('../lib/timelapse-quality-runner');

const tick = () => new Promise(resolve => setImmediate(resolve));
const measured = id => ({ id, status: 'measured', reason: null,
  metrics: {
    brightness_mean: 100,
    condensation_pct: 0,
    detail_score: 10,
    focus_score: 25,
    saturation_mean: 50,
    underexposed_pixel_pct: 34.9999
  }, out_of_focus: false });

function setup(overrides = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = jest.fn(() => { queueMicrotask(() => child.emit('close', null)); return true; });
  const requests = [];
  child.stdin.on('data', line => requests.push(JSON.parse(line)));
  child.stdin.on('finish', () => child.emit('close', 0));
  const spawn = jest.fn(() => child);
  const scan = createTimelapseQualityRunner({ spawn, rootDir: '/checkout', ...overrides }).scanFrameQuality;
  const respond = value => child.stdout.write(JSON.stringify(value) + '\n');
  return { child, spawn, requests, scan, respond };
}

test('one process, chunked responses, strict IDs and awaited callback backpressure', async () => {
  const h = setup();
  let release;
  const onResult = jest.fn(() => new Promise(resolve => { release = resolve; }));
  const done = h.scan({ frames: ['/frames/a', '/frames/b'], onResult });
  await tick();
  expect(h.spawn).toHaveBeenCalledWith('python3', ['-B', '-m', 'vision.timelapse_quality'], {
    cwd: '/checkout', stdio: ['pipe', 'pipe', 'pipe']
  });
  const line = JSON.stringify(measured('1')) + '\n';
  h.child.stdout.write(line.slice(0, 12));
  expect(onResult).not.toHaveBeenCalled();
  h.child.stdout.write(line.slice(12));
  await tick();
  expect(h.requests).toHaveLength(1);
  release();
  await tick();
  expect(h.requests[1]).toEqual({ id: '2', path: '/frames/b' });
  h.respond({ id: '2', status: 'unavailable', reason: 'file_changed', metrics: null, out_of_focus: null });
  await tick();
  release();
  await done;
  expect(h.child.kill).not.toHaveBeenCalled();
  expect(h.child.stdout.listenerCount('data')).toBe(0);
});

test('forwards optional descriptor identity while preserving legacy request shape', async () => {
  const h = setup();
  const done = h.scan({ frames: ['/bound'], expectedIdentities: new Map([['/bound', '1:2:3:4:5']]), onResult: jest.fn() });
  await tick();
  expect(h.requests).toEqual([{ id: '1', path: '/bound', expected_identity: '1:2:3:4:5' }]);
  h.respond({ ...measured('1'), status: 'unavailable', reason: 'file_changed', metrics: null, out_of_focus: null });
  await done;
});

test.each([
  ['wrong ID', h => h.respond(measured('2'))],
  ['malformed JSON', h => h.child.stdout.write('{\n')],
  ['multiple lines', h => h.child.stdout.write(JSON.stringify(measured('1')) + '\n{}\n')],
  ['invalid status', h => h.respond({ ...measured('1'), status: 'sharp' })],
  ['negative focus', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, focus_score: -1 } })],
  ['dark above 100', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, underexposed_pixel_pct: 101 } })],
  ['negative condensation', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, condensation_pct: -1 } })],
  ['condensation above 100', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, condensation_pct: 101 } })],
  ['extra metric fields', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, extra: 1 } })],
  ['negative detail', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, detail_score: -1 } })],
  ['saturation above 255', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, saturation_mean: 256 } })],
  ['missing detail', h => {
    const { detail_score, ...rest } = measured('1').metrics;
    return h.respond({ ...measured('1'), metrics: rest });
  }],
  ['negative brightness', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, brightness_mean: -1 } })],
  ['brightness above 255', h => h.respond({ ...measured('1'), metrics: { ...measured('1').metrics, brightness_mean: 256 } })],
  ['missing brightness', h => {
    const { brightness_mean, ...rest } = measured('1').metrics;
    return h.respond({ ...measured('1'), metrics: rest });
  }],
  ['unavailable metrics', h => h.respond({ ...measured('1'), status: 'unavailable', reason: 'file_changed' })],
  ['private reason', h => h.respond({ id: '1', status: 'unavailable', reason: '/private', metrics: null, out_of_focus: null })],
  ['extra fields', h => h.respond({ ...measured('1'), path: '/private' })],
  ['output bounds', h => h.child.stdout.write('x'.repeat(8193))],
  ['stderr bounds', h => h.child.stderr.write('x'.repeat(8193))],
  ['process error', h => h.child.emit('error', new Error('/private'))],
  ['stdin error', h => h.child.stdin.emit('error', new Error('/private'))],
  ['stdout error', h => h.child.stdout.emit('error', new Error('/private'))],
  ['stderr error', h => h.child.stderr.emit('error', new Error('/private'))],
  ['stdout EOF', h => h.child.stdout.end()],
  ['early EOF', h => h.child.emit('close', 0)],
  ['nonzero', h => h.child.emit('close', 2)]
])('fails closed for %s', async (_, action) => {
  const h = setup();
  const done = h.scan({ frames: ['/private'], onResult: jest.fn() });
  const rejected = expect(done).rejects.toThrow(/Timelapse|timelapse/);
  await tick();
  action(h);
  await rejected;
});

test('watchdog kills a stalled frame and cancels injected timer', async () => {
  let timeout;
  const clearTimeout = jest.fn();
  const h = setup({ setTimeout: callback => { timeout = callback; return 42; }, clearTimeout });
  const done = h.scan({ frames: ['/frame'], onResult: jest.fn() });
  const rejected = expect(done).rejects.toThrow('timed out');
  await tick();
  timeout();
  await rejected;
  expect(h.child.kill).toHaveBeenCalledWith('SIGKILL');
  expect(clearTimeout).toHaveBeenCalledWith(42);
});

test('empty scans do not spawn, pre-aborted and active cancellation fail', async () => {
  const h = setup();
  await h.scan({ frames: [], onResult: jest.fn() });
  expect(h.spawn).not.toHaveBeenCalled();
  const controller = new AbortController();
  controller.abort();
  await expect(h.scan({ frames: ['/f'], onResult: jest.fn(), signal: controller.signal })).rejects.toThrow('aborted');
  const active = new AbortController();
  const done = h.scan({ frames: ['/f'], onResult: jest.fn(), signal: active.signal });
  const rejected = expect(done).rejects.toThrow('aborted');
  await tick();
  active.abort();
  await rejected;
  expect(h.child.kill).toHaveBeenCalled();
});

test('callback rejection and oversized input clean up child and iterator', async () => {
  const h = setup();
  const done = h.scan({ frames: ['/f'], onResult: async () => { throw new Error('consumer failed'); } });
  const rejected = expect(done).rejects.toThrow('consumer failed');
  await tick();
  h.respond(measured('1'));
  await rejected;
  expect(h.child.kill).toHaveBeenCalled();
  await expect(setup().scan({ frames: ['x'.repeat(16384)], onResult: jest.fn() })).rejects.toThrow('request exceeded');
});

test('nonzero exit after the last response still fails the scan', async () => {
  const h = setup();
  h.child.stdin.removeAllListeners('finish');
  h.child.stdin.on('finish', () => h.child.emit('close', 3));
  const done = h.scan({ frames: ['/f'], onResult: jest.fn() });
  const rejected = expect(done).rejects.toThrow('exited unexpectedly');
  await tick();
  h.respond(measured('1'));
  await rejected;
});

test('abort interrupts a blocked consumer and returns an async iterator', async () => {
  const h = setup();
  const controller = new AbortController();
  let returned = false;
  async function* frames() {
    try { yield '/first'; yield '/second'; } finally { returned = true; }
  }
  const done = h.scan({ frames: frames(), signal: controller.signal,
    onResult: () => new Promise(() => {}) });
  const rejected = expect(done).rejects.toThrow('aborted');
  await tick();
  h.respond(measured('1'));
  await tick();
  controller.abort();
  await rejected;
  expect(returned).toBe(true);
  expect(h.requests).toHaveLength(1);
});

test('unsolicited response between frames fails while applying callback backpressure', async () => {
  const h = setup();
  const done = h.scan({ frames: ['/first'], onResult: () => new Promise(() => {}) });
  const rejected = expect(done).rejects.toThrow('protocol');
  await tick();
  h.respond(measured('1'));
  await tick();
  h.respond(measured('1'));
  await rejected;
});

test('watchdog also bounds worker shutdown after the last response', async () => {
  let timeout;
  const h = setup({ setTimeout: callback => { timeout = callback; return 1; }, clearTimeout: jest.fn() });
  h.child.stdin.removeAllListeners('finish');
  const done = h.scan({ frames: ['/frame'], onResult: jest.fn() });
  const rejected = expect(done).rejects.toThrow('timed out');
  await tick();
  h.respond(measured('1'));
  await tick();
  timeout();
  await rejected;
});

test('spawn exceptions are redacted and close the frame iterator', async () => {
  let returned = false;
  function* frames() {
    try { yield '/private/frame'; } finally { returned = true; }
  }
  const runner = createTimelapseQualityRunner({ rootDir: '/checkout',
    spawn: () => { throw new Error('/private/checkout'); } });
  await expect(runner.scanFrameQuality({ frames: frames(), onResult: jest.fn() }))
    .rejects.toThrow('Timelapse quality worker failed to start.');
  expect(returned).toBe(true);
});

test('abort while obtaining the first frame does not spawn a process', async () => {
  const h = setup();
  const controller = new AbortController();
  async function* frames() { controller.abort(); yield '/frame'; }
  await expect(h.scan({ frames: frames(), signal: controller.signal, onResult: jest.fn() }))
    .rejects.toThrow('aborted');
  expect(h.spawn).not.toHaveBeenCalled();
});

test('abort while obtaining a plain iterator frame needs no iterator return method', async () => {
  const h = setup();
  const controller = new AbortController();
  const frames = { [Symbol.iterator]: () => ({ next: () => {
    controller.abort(); return { value: '/frame', done: false };
  } }) };
  await expect(h.scan({ frames, signal: controller.signal, onResult: jest.fn() })).rejects.toThrow('aborted');
});

test('spawn failure with plain array input is redacted', async () => {
  const runner = createTimelapseQualityRunner({ spawn: () => { throw new Error('/private'); } });
  await expect(runner.scanFrameQuality({ frames: ['/f'], onResult: jest.fn() })).rejects.toThrow('failed to start');
});

test('late output and repeated stream errors after failure are harmless', async () => {
  const h = setup();
  const done = h.scan({ frames: ['/f'], onResult: jest.fn() });
  const rejected = expect(done).rejects.toThrow('worker failed');
  await tick();
  h.child.emit('error', new Error('first'));
  h.child.stdout.write('late output');
  h.child.stdin.emit('error', new Error('second'));
  await rejected;
  expect(h.child.kill).toHaveBeenCalledTimes(1);
});

test('normal stdout EOF and bounded stderr are accepted during shutdown', async () => {
  const h = setup();
  h.child.stdin.removeAllListeners('finish');
  h.child.stdin.on('finish', () => {
    h.child.stdout.end();
    setImmediate(() => h.child.emit('close', 0));
  });
  const done = h.scan({ frames: ['/f'], onResult: jest.fn() });
  await tick();
  h.child.stderr.write('bounded diagnostic');
  h.respond(measured('1'));
  await done;
});

test('abort during spawn is detected before submitting a frame', async () => {
  const h = setup();
  const controller = new AbortController();
  const runner = createTimelapseQualityRunner({ spawn: () => {
    controller.abort(); return h.child;
  } });
  await expect(runner.scanFrameQuality({ frames: ['/f'], signal: controller.signal, onResult: jest.fn() }))
    .rejects.toThrow('aborted');
  expect(h.requests).toHaveLength(0);
});

test('failure racing a resolved callback still fails before requesting another frame', async () => {
  const h = setup();
  const done = h.scan({ frames: ['/first', '/second'], onResult: () => {
    queueMicrotask(() => h.child.emit('error', new Error('late failure')));
    return Promise.resolve();
  } });
  const rejected = expect(done).rejects.toThrow('worker failed');
  await tick();
  h.respond(measured('1'));
  await rejected;
  expect(h.requests).toHaveLength(1);
});

test('shared admission rejects aggregate requests immediately and holds capacity until killed child closes', async () => {
  const h = setup();
  h.child.kill.mockImplementation(() => true);
  const controller = new AbortController();
  const done = h.scan({ frames: ['/enclosure-a/frame'], signal: controller.signal, onResult: jest.fn() });
  const rejected = expect(done).rejects.toThrow('aborted');
  await tick();
  for (const frame of ['/enclosure-a/other', '/enclosure-b/frame']) {
    await expect(h.scan({ frames: [frame], onResult: jest.fn() })).rejects.toMatchObject({
      code: 'TIMELAPSE_QUALITY_BUSY', retryable: true
    });
  }
  controller.abort();
  await tick();
  await expect(h.scan({ frames: [], onResult: jest.fn() })).rejects.toMatchObject({ code: 'TIMELAPSE_QUALITY_BUSY' });
  expect(h.spawn).toHaveBeenCalledTimes(1);
  h.child.emit('close', null);
  await rejected;
  await expect(h.scan({ frames: [], onResult: jest.fn() })).resolves.toBeUndefined();
});

test('shared admission releases after success and before-spawn failure', async () => {
  const h = setup();
  const done = h.scan({ frames: ['/frame'], onResult: jest.fn() });
  await tick(); h.respond(measured('1')); await done;
  await expect(h.scan({ frames: [], onResult: jest.fn() })).resolves.toBeUndefined();
  const controller = new AbortController(); controller.abort();
  await expect(h.scan({ frames: [], onResult: jest.fn(), signal: controller.signal })).rejects.toThrow('aborted');
  await expect(h.scan({ frames: [], onResult: jest.fn() })).resolves.toBeUndefined();
});

test('media quality cache emits hits directly and avoids worker spawn when all cached', async () => {
  const hits = new Map([
    ['/frame/cached', { metrics: { brightness_mean: 100, condensation_pct: 1.2, detail_score: 15, focus_score: 50, saturation_mean: 40, underexposed_pixel_pct: 10 }, out_of_focus: false }]
  ]);
  const cache = {
    getBatch: jest.fn(() => hits),
    putBatch: jest.fn()
  };
  const h = setup({ mediaQualityCache: cache });
  const onResult = jest.fn();
  await h.scan({
    frames: ['/frame/cached'],
    identities: { '/frame/cached': 'stat-id-1' },
    terrariumId: 'gaia',
    onResult
  });

  expect(cache.getBatch).toHaveBeenCalledWith('gaia', [{ path: '/frame/cached', identity: 'stat-id-1' }]);
  expect(onResult).toHaveBeenCalledWith({
    id: '/frame/cached',
    status: 'measured',
    reason: null,
    metrics: { brightness_mean: 100, condensation_pct: 1.2, detail_score: 15, focus_score: 50, saturation_mean: 40, underexposed_pixel_pct: 10 },
    out_of_focus: false
  }, '/frame/cached', expect.objectContaining({ cached: true, cachedCount: 1 }));
  expect(h.spawn).not.toHaveBeenCalled();
  expect(cache.putBatch).not.toHaveBeenCalled();
});

test('beforeMeasure runs after cached hits, refuses before spawn, and cache read/write faults are safe', async () => {
  const hits = new Map([['/cached', { metrics: measured('1').metrics, out_of_focus: false }]]);
  const cache = { getBatch: jest.fn(() => hits), putBatch: jest.fn() };
  const h = setup({ mediaQualityCache: cache });
  await h.scan({ frames: ['/cached'], identities: { '/cached': 'id' }, terrariumId: 't',
    onResult: jest.fn(), beforeMeasure: jest.fn() });
  expect(h.spawn).not.toHaveBeenCalled();
  const refused = setup({ mediaQualityCache: cache });
  await expect(refused.scan({ frames: ['/cached'], identities: { '/cached': 'id' }, terrariumId: 't',
    onResult: jest.fn(), beforeMeasure: () => { throw new Error('refused'); } })).rejects.toThrow('refused');
  expect(refused.spawn).not.toHaveBeenCalled();
  const readFailure = setup({ mediaQualityCache: { getBatch: () => { throw new Error('private'); } } });
  await expect(readFailure.scan({ frames: ['/cached'], identities: { '/cached': 'id' }, terrariumId: 't',
    onResult: jest.fn() })).rejects.toMatchObject({ code: 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE' });
  const writeFailure = setup({ mediaQualityCache: {
    getBatch: () => new Map(), putBatch: () => { throw new Error('private'); }
  } });
  const done = writeFailure.scan({ frames: ['/fresh'], identities: { '/fresh': 'id' }, terrariumId: 't', onResult: jest.fn() });
  await tick();
  writeFailure.respond(measured('1'));
  await expect(done).rejects.toMatchObject({ code: 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE' });
});

test('durable per-frame cache write occurs before reporting even when a later worker result fails', async () => {
  const cache = { getBatch: () => new Map(), putBatch: jest.fn() };
  const h = setup({ mediaQualityCache: cache });
  const onResult = jest.fn();
  const done = h.scan({ frames: ['/first', '/second'], identities: { '/first': 'identity-first', '/second': 'identity-second' },
    terrariumId: 'scope', onResult });
  await tick();
  h.respond(measured('1'));
  await tick();
  expect(cache.putBatch).toHaveBeenCalledTimes(1);
  expect(onResult).toHaveBeenCalledTimes(1);
  h.child.emit('close', 3);
  await expect(done).rejects.toThrow('exited unexpectedly');
  expect(cache.putBatch).toHaveBeenCalledTimes(1);
});

test('measured rows for changed source identity are not cached', async () => {
  const cache = { getBatch: () => new Map(), putBatch: jest.fn() };
  const h = setup({ mediaQualityCache: cache });
  const done = h.scan({ frames: ['/changed'], identities: { '/changed': 'old-stat-identity' },
    isCurrentFrame: photo => photo !== '/changed', terrariumId: 'scope', onResult: jest.fn() });
  await tick();
  h.respond(measured('1'));
  await done;
  expect(cache.putBatch).not.toHaveBeenCalled();
});

test('clear refuses active same-scope scan but permits other scope and then clears', async () => {
  const cache = { getBatch: () => new Map(), putBatch: jest.fn(), clear: jest.fn(() => 2) };
  cache.getBatch = () => new Map([['/x', { metrics: measured('1').metrics, out_of_focus: false }]]);
  const runner = createTimelapseQualityRunner({ rootDir: '/checkout', mediaQualityCache: cache,
    spawn: jest.fn() });
  let release;
  const scan = runner.scanFrameQuality({ terrariumId: 'scope-a', frames: ['/x'], identities: { '/x': 'id' },
    onResult: () => new Promise(resolve => { release = resolve; }) });
  await tick();
  await tick();
  expect(() => runner.clearFrameQualityCache('scope-a')).toThrow(expect.objectContaining({ code: 'TIMELAPSE_QUALITY_BUSY' }));
  expect(runner.clearFrameQualityCache('scope-b')).toBe(2);
  release();
  await scan;
  expect(runner.clearFrameQualityCache('scope-a')).toBe(2);
});

test('media quality cache evaluates misses via worker and persists fresh measurements', async () => {
  const hits = new Map([
    ['/frame/cached', { metrics: { brightness_mean: 100, condensation_pct: 0, detail_score: 12, focus_score: 50, saturation_mean: 30, underexposed_pixel_pct: 10 }, out_of_focus: false }]
  ]);
  const cache = {
    getBatch: jest.fn(() => hits),
    putBatch: jest.fn()
  };
  const h = setup({ mediaQualityCache: cache });
  const onResult = jest.fn();
  const identities = new Map([
    ['/frame/cached', 'stat-id-1'],
    ['/frame/uncached', 'stat-id-2']
  ]);

  const done = h.scan({
    frames: ['/frame/cached', '/frame/uncached'],
    identities,
    terrariumId: 'gaia',
    onResult
  });

  await tick();
  expect(onResult).toHaveBeenCalledTimes(1); // Cached hit immediately emitted
  expect(h.spawn).toHaveBeenCalledTimes(1);
  expect(h.requests).toEqual([{ id: '1', path: '/frame/uncached' }]);

  h.respond({
    id: '1',
    status: 'measured',
    reason: null,
    metrics: { brightness_mean: 100, condensation_pct: 5.5, detail_score: 18, focus_score: 40, saturation_mean: 25, underexposed_pixel_pct: 15 },
    out_of_focus: false
  });

  await done;
  expect(onResult).toHaveBeenCalledTimes(2);
  expect(onResult).toHaveBeenLastCalledWith(expect.anything(), '/frame/uncached', expect.objectContaining({ cached: false, cachedCount: 1 }));
  expect(cache.putBatch).toHaveBeenCalledWith('gaia', [
    {
      path: '/frame/uncached',
      identity: 'stat-id-2',
      metrics: { brightness_mean: 100, condensation_pct: 5.5, detail_score: 18, focus_score: 40, saturation_mean: 25, underexposed_pixel_pct: 15 },
      out_of_focus: false
    }
  ]);
});

test('media quality cache handles empty hits, non-array frames, missing identities, and abortion during hit iteration', async () => {
  const cache = {
    getBatch: jest.fn(() => new Map()),
    putBatch: jest.fn()
  };
  const h = setup({ mediaQualityCache: cache });
  const onResult = jest.fn();

  // Non-array frames (Set) and hits.size === 0
  const framesSet = new Set(['/frame/1']);
  const done = h.scan({
    frames: framesSet,
    identities: { '/frame/1': 'id-1', '/frame/no-photo': 'id-x' },
    terrariumId: 'gaia',
    onResult
  });
  await tick();
  h.respond({
    id: '1',
    status: 'measured',
    reason: null,
    metrics: { brightness_mean: 100, condensation_pct: 0, detail_score: 8, focus_score: 25, saturation_mean: 0, underexposed_pixel_pct: 10 },
    out_of_focus: false
  });
  await done;
  expect(onResult).toHaveBeenCalledTimes(1);

  // Missing frame identity during worker result
  const h2 = setup({ mediaQualityCache: cache });
  const done2 = h2.scan({
    frames: ['/frame/orphan'],
    identities: {},
    terrariumId: 'gaia',
    onResult: jest.fn()
  });
  await tick();
  h2.respond(measured('1'));
  await done2;

  // Signal aborted during hit iteration
  const abortController = new AbortController();
  const cacheWithHits = {
    getBatch: jest.fn(() => new Map([
      ['/f1', { metrics: { brightness_mean: 100, condensation_pct: 0, detail_score: 5, focus_score: 20, saturation_mean: 0, underexposed_pixel_pct: 10 }, out_of_focus: false }],
      ['/f2', { metrics: { brightness_mean: 100, condensation_pct: 0, detail_score: 10, focus_score: 30, saturation_mean: 0, underexposed_pixel_pct: 10 }, out_of_focus: false }]
    ])),
    putBatch: jest.fn()
  };
  const h3 = setup({ mediaQualityCache: cacheWithHits });
  const onResultAbort = jest.fn(() => { abortController.abort(); });
  await expect(h3.scan({
    frames: ['/f1', '/f2'],
    identities: { '/f1': 'id-1', '/f2': 'id-2' },
    terrariumId: 'gaia',
    signal: abortController.signal,
    onResult: onResultAbort
  })).rejects.toThrow('aborted');
});
