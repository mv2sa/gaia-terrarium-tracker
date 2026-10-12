'use strict';

const path = require('node:path');
const http = require('node:http');
const { fork } = require('node:child_process');

const children = new Set();
afterEach(async () => {
  await Promise.all([...children].map(child => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve); child.kill('SIGKILL');
  })));
  children.clear();
});

function launch(scenario) {
  const child = fork(path.join(__dirname, 'fixtures/runtime-shutdown-process.cjs'), [scenario], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  children.add(child);
  const events = [], waiting = new Set();
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  child.on('message', message => {
    events.push(message);
    for (const notify of waiting) notify();
  });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const wait = event => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(check); reject(new Error(`Missing ${event}: ${stderr}`)); }, 7000);
    function check() {
      const message = events.find(item => item.event === event);
      if (message) { clearTimeout(timer); waiting.delete(check); resolve(message); }
    }
    waiting.add(check); check();
  });
  return { child, events, wait, exit };
}

function request(port, url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method }, res => {
      let body = '';
      res.on('data', data => { body += data; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject); req.end();
  });
}

test.each([['idle', 0, 'drained'], ['close-failure', 1, 'failed']])(
  'real process %s signal reports truthful resource outcome', async (scenario, code, status) => {
    const run = launch(scenario);
    const { port } = await run.wait('listening');
    expect((await request(port, '/api/version')).status).toBe(200);
    run.child.kill('SIGTERM');
    expect((await run.wait('outcome')).outcome.status).toBe(status);
    expect(await run.exit).toEqual({ code, signal: null });
    expect(run.events.some(item => item.event === 'resource-closed')).toBe(true);
  });

test('real process rejects both planes before preparsers during listener-stop race', async () => {
  const run = launch('admission');
  const { port } = await run.wait('listening');
  run.child.kill('SIGTERM'); await run.wait('SIGTERM');
  for (const [url, method] of [['/api/version', 'GET'], ['/api/node/v1/sensor-batches', 'POST']]) {
    const response = await request(port, url, method);
    expect(response.status).toBe(503);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(JSON.parse(response.body)).toEqual({ code: 'RUNTIME_SHUTTING_DOWN' });
  }
  expect(run.events.some(item => ['accepted', 'preparser'].includes(item.event))).toBe(false);
  run.child.send('stop-listener');
  expect(await run.exit).toEqual({ code: 0, signal: null });
});

test.each(['disconnected', 'timeout'])('real process retains %s mutation after client close', async scenario => {
  const run = launch(scenario);
  const { port } = await run.wait('listening');
  const req = http.request({ host: '127.0.0.1', port, path: '/api/node/v1/sensor-batches', method: 'POST' });
  req.on('error', () => {}); req.end();
  await run.wait('accepted'); req.destroy(); await run.wait('response-closed');
  run.child.kill('SIGTERM'); await run.wait('SIGTERM');
  run.child.kill('SIGINT'); await run.wait('SIGINT');
  expect(run.events.some(item => item.event === 'resource-closed')).toBe(false);
  if (scenario === 'disconnected') {
    run.child.send('release'); await run.wait('published');
    expect((await run.wait('outcome')).outcome.status).toBe('drained');
    expect(await run.exit).toEqual({ code: 0, signal: null });
  } else {
    const { outcome } = await run.wait('outcome');
    expect(outcome).toMatchObject({ status: 'timed_out', signal: 'SIGTERM', pending: ['mutation'] });
    expect(await run.exit).toEqual({ code: 1, signal: null });
    expect(run.events.some(item => item.event === 'resource-closed')).toBe(false);
  }
});

test('real process retains accepted export before deferred dispatch', async () => {
  const run = launch('deferred');
  const { port } = await run.wait('listening');
  expect((await request(port, '/api/node/v1/sensor-batches', 'POST')).status).toBe(202);
  run.child.kill('SIGTERM'); await run.wait('SIGTERM');
  expect(run.events.some(item => item.event === 'resource-closed')).toBe(false);
  run.child.send('dispatch'); await run.wait('dispatched');
  expect(run.events.some(item => item.event === 'resource-closed')).toBe(false);
  run.child.send('release'); await run.wait('published');
  expect(await run.exit).toEqual({ code: 0, signal: null });
});

test('real process startup signal cannot subsequently listen', async () => {
  const run = launch('startup');
  await run.wait('starting');
  run.child.kill('SIGINT'); await run.wait('SIGINT');
  run.child.send('startup'); await run.wait('listen-skipped');
  expect(await run.exit).toEqual({ code: 0, signal: null });
  expect(run.events.some(item => item.event === 'listening')).toBe(false);
});
