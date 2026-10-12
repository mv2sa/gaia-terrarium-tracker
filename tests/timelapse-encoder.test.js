'use strict';

const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createProgressTracker, encodeTimelapseVideo, expectedEncodedFrames } = require('../lib/timelapse-encoder');

function makeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = jest.fn();
  return child;
}

function options(child, extra = {}) {
  return {
    spawn: jest.fn(() => child), listPath: '/l.txt', tempOutputPath: '/o.mp4', photosLength: 3,
    timelapseOutputFps: 30, shouldDownscaleHd: false, timelapseHdScaleFilter: 'scale=hd',
    expectedFrames: 10, controller: new AbortController(), logger: { log: jest.fn() }, ...extra
  };
}

async function finish(child, promise, { output = 'frame=10\nprogress=end\n', code = 0 } = {}) {
  child.stdout.write(output);
  await new Promise(resolve => setImmediate(resolve));
  child.emit('close', code);
  return promise;
}

test('expected frame count is max(1, round(N*D*fps))', () => {
  expect(expectedEncodedFrames(37, 10 / 37, 30)).toBe(300);
  expect(expectedEncodedFrames(131, 0.1, 30)).toBe(393);
  expect(expectedEncodedFrames(0, 0.1, 30)).toBe(1);
});

test('progress tracker survives split chunks, CRLF and a terminal line without newline', () => {
  const seen = [];
  const tracker = createProgressTracker(frame => seen.push(frame));
  tracker.write('fra');
  tracker.write('me=4\r\nprogress=con');
  tracker.write('tinue\r\nframe=10\r\nprogress=end');
  expect(tracker.finish()).toMatchObject({ ended: true, malformed: false, finalFrame: 10 });
  expect(seen).toEqual([4, 10]);
  expect(createProgressTracker().finish()).toMatchObject({ ended: false, finalFrame: null });
});

test.each([
  ['non-numeric frame', 'frame=abc\nprogress=end\n'],
  ['garbage line', 'nonsense\nframe=10\nprogress=end\n'],
  ['unknown progress state', 'frame=10\nprogress=maybe\n']
])('tracker flags %s', (_name, text) => {
  const tracker = createProgressTracker();
  tracker.write(text);
  expect(tracker.finish().malformed).toBe(true);
});

test('tracker ignores unrelated keys and blank lines', () => {
  const tracker = createProgressTracker();
  tracker.write('fps=60\n\nframe=2\nprogress=end\n');
  expect(tracker.finish()).toMatchObject({ ended: true, malformed: false, finalFrame: 2 });
});

test('passes the exact frame cap, high-rate-safe args and filters, and reports progress', async () => {
  const child = makeChild();
  const onProgress = jest.fn();
  const o = options(child, { onProgress, crossfade: true, shouldDownscaleHd: true });
  const promise = encodeTimelapseVideo(o);
  const args = o.spawn.mock.calls[0][1];
  expect(args[args.indexOf('-frames:v') + 1]).toBe('10');
  expect(args[args.indexOf('-vf') + 1]).toBe('deflicker=s=3:m=am, minterpolate=fps=30:mi_mode=blend:scd=none, scale=hd, format=yuv420p');
  expect(args).not.toContain('-maxrate');
  await expect(finish(child, promise)).resolves.toBe(10);
  expect(onProgress).toHaveBeenCalledWith(10);
});

test('keeps bitrate limits and skips deflicker for a single source', async () => {
  const child = makeChild();
  const o = options(child, { photosLength: 1 });
  const promise = encodeTimelapseVideo(o);
  const args = o.spawn.mock.calls[0][1];
  expect(args[args.indexOf('-vf') + 1]).toBe('format=yuv420p');
  expect(args).toContain('-maxrate');
  await finish(child, promise);
});

test.each([
  ['undercount', { output: 'frame=9\nprogress=end\n' }],
  ['overcount', { output: 'frame=11\nprogress=end\n' }],
  ['missing end', { output: 'frame=10\nprogress=continue\n' }],
  ['malformed', { output: 'frame=x\nprogress=end\n' }],
  ['no progress at all', { output: '' }]
])('rejects %s', async (_name, extra) => {
  const child = makeChild();
  const promise = encodeTimelapseVideo(options(child));
  await expect(finish(child, promise, extra)).rejects.toMatchObject({ code: 'TIMELAPSE_ENCODE_VERIFICATION' });
});

test('rejects a non-zero exit, an error event and an invalid cap', async () => {
  let child = makeChild();
  await expect(finish(child, encodeTimelapseVideo(options(child)), { code: 1 })).rejects.toThrow('FFmpeg failed (code 1)');
  child = makeChild();
  const promise = encodeTimelapseVideo(options(child));
  child.emit('error', new Error('x'));
  await expect(finish(child, promise)).rejects.toThrow('FFmpeg failed');
  child = makeChild();
  await expect(encodeTimelapseVideo(options(child, { expectedFrames: 0 }))).rejects.toMatchObject({ code: 'TIMELAPSE_ENCODE_VERIFICATION' });
  await expect(encodeTimelapseVideo(options(child, { expectedFrames: 1.5 }))).rejects.toMatchObject({ code: 'TIMELAPSE_ENCODE_VERIFICATION' });
});

test('abort kills the child and an already-aborted signal fails closed', async () => {
  const child = makeChild();
  const o = options(child);
  const promise = encodeTimelapseVideo(o);
  o.controller.abort();
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  await expect(finish(child, promise)).rejects.toThrow('FFmpeg failed');
  const second = makeChild();
  const aborted = options(second);
  aborted.controller.abort();
  const pending = encodeTimelapseVideo(aborted);
  expect(second.kill).toHaveBeenCalledWith('SIGKILL');
  await expect(finish(second, pending)).rejects.toThrow('FFmpeg failed');
});

test.each([
  ['end then continue', 'frame=10\nprogress=end\nprogress=continue\n'],
  ['end then frame', 'frame=10\nprogress=end\nframe=11\n'],
  ['end then garbage', 'frame=10\nprogress=end\nnonsense\n'],
  ['end then unknown key', 'frame=10\nprogress=end\nfps=30\n'],
  ['duplicate end', 'frame=10\nprogress=end\nprogress=end\n'],
  ['end without a frame', 'progress=end\n'],
  ['partial final block', 'frame=5\nprogress=continue\nframe=10\n'],
  ['count only in an earlier block', 'frame=10\nprogress=continue\nprogress=end\n']
])('tracker never accepts %s', (_name, text) => {
  const tracker = createProgressTracker();
  tracker.write(text);
  const result = tracker.finish();
  expect(result.malformed || !result.ended || result.finalFrame !== 10).toBe(true);
});

test('close verification rejects trailing records after end even when the count matches', async () => {
  for (const output of ['frame=10\nprogress=end\nprogress=continue\n', 'frame=10\nprogress=end\nframe=10\n', 'frame=10\r\nprogress=end\r\nx']) {
    const child = makeChild();
    const promise = encodeTimelapseVideo(options(child));
    await expect(finish(child, promise, { output })).rejects.toMatchObject({ code: 'TIMELAPSE_ENCODE_VERIFICATION' });
  }
});

test('close verification accepts split CRLF output and an unterminated final end without a callback', async () => {
  const child = makeChild();
  const promise = encodeTimelapseVideo(options(child));
  child.stdout.write('frame=3\r\nprog');
  child.stdout.write('ress=continue\r\nframe=10\r\nprogress=en');
  child.stdout.write('d');
  await new Promise(resolve => setImmediate(resolve));
  child.emit('close', 0);
  await expect(promise).resolves.toBe(10);
});

test('optional progress fields do not affect acceptance', async () => {
  const child = makeChild();
  const promise = encodeTimelapseVideo(options(child));
  await expect(finish(child, promise, { output: 'frame=10\nfps=0.0\nstream_0_0_q=-1.0\nbitrate=N/A\nprogress=end\n' })).resolves.toBe(10);
});
