'use strict';

const { createProviderHttpTransport } = require('../lib/keeper-ai/provider-http-transport');

const target = 'https://example.invalid';
const stream = bytes => new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
const reply = (body, extra = {}) => ({ ok: true, headers: { get: () => null }, body, ...extra });
const transport = (fetch, options = {}) => createProviderHttpTransport({ fetch, ...options });

test('synchronous admission and dispatch have no intervening microtask', async () => {
  const events = [];
  const fetch = jest.fn(() => { events.push('fetch'); return Promise.resolve(reply(stream(Buffer.from('{}')))); });
  const pending = transport(fetch)(target, { beforeRequest: () => {
    events.push('admit'); queueMicrotask(() => events.push('microtask'));
  } });
  expect(events).toEqual(['admit', 'fetch']);
  await pending;
  expect(fetch.mock.calls[0][1].redirect).toBe('error');
});

test('async preflight abort prevents commit, and sync commit refusal prevents fetch', async () => {
  let resolve;
  const ready = new Promise(r => { resolve = r; }), controller = new AbortController();
  const fetch = jest.fn(), commit = jest.fn();
  const pending = transport(fetch)(target, { signal: controller.signal, beforeRequest: () => ready });
  controller.abort(); resolve(commit);
  await expect(pending).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  expect(commit).not.toHaveBeenCalled();
  const refusal = Object.assign(new Error('refused'), { code: 'DAILY_LIMIT_EXCEEDED' });
  await expect(transport(fetch)(target, { beforeRequest: () => () => { throw refusal; } })).rejects.toBe(refusal);
  expect(fetch).not.toHaveBeenCalled();
});

test('async preflight commits immediately before dispatch', async () => {
  const events = [];
  const fetch = jest.fn(() => { events.push('fetch'); return Promise.resolve(reply(stream(Buffer.from('{}')))); });
  await transport(fetch)(target, { beforeRequest: async () => () => { events.push('commit'); queueMicrotask(() => events.push('microtask')); } });
  expect(events).toEqual(['commit', 'fetch', 'microtask']);
});

test('abort owns reader cancellation and does not release lock before settlement', async () => {
  let finishCancel, finishRead, started;
  const entered = new Promise(resolve => { started = resolve; });
  const cancel = jest.fn(() => { finishRead({ done: true }); return new Promise(resolve => { finishCancel = resolve; }); });
  const releaseLock = jest.fn();
  const reader = { read: () => { started(); return new Promise(resolve => { finishRead = resolve; }); }, cancel, releaseLock };
  const controller = new AbortController();
  const pending = transport(async () => reply({ getReader: () => reader }))(target, { signal: controller.signal });
  await entered; controller.abort();
  const failure = await pending.catch(e => e);
  expect(failure.code).toBe('REQUEST_ABORTED');
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(releaseLock).not.toHaveBeenCalled();
  finishCancel();
  await failure.providerSettlement;
  expect(releaseLock).toHaveBeenCalledTimes(1);
});

test('timeout owns late response cancellation until settlement', async () => {
  let resolveFetch, finishCancel;
  const fetch = jest.fn(() => new Promise(resolve => { resolveFetch = resolve; }));
  const cancel = jest.fn(() => new Promise(resolve => { finishCancel = resolve; }));
  const failure = await transport(fetch, { timeoutMs: 5 })(target).catch(e => e);
  expect(failure.code).toBe('REQUEST_TIMEOUT');
  let settled = false;
  failure.providerSettlement.then(() => { settled = true; });
  resolveFetch(reply({ cancel }));
  await Promise.resolve(); await Promise.resolve();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(settled).toBe(false);
  finishCancel(); await failure.providerSettlement;
  expect(settled).toBe(true);
});

test.each([401, 429, 503])('HTTP %i cancels body and does not leak remote response', async status => {
  const cancel = jest.fn(), fetch = jest.fn(async () => reply({ cancel }, { ok: false, status }));
  const e = await transport(fetch)(target).catch(x => x);
  expect(e).toMatchObject({ code: 'HOSTED_PROVIDER_API_ERROR', status });
  expect(cancel).toHaveBeenCalledTimes(1); expect(fetch).toHaveBeenCalledTimes(1);
});

test.each([Buffer.from('not json'), Buffer.from([0xff])])('invalid JSON and UTF-8 are provider output errors', async bytes => {
  const failure = await transport(async () => reply(stream(bytes)))(target).catch(e => e);
  expect(failure).toMatchObject({ code: 'INVALID_RESPONSE', status: 502, rejection: { stage: 'provider_output', reason: 'INVALID_OUTPUT_JSON' } });
});

test.each(['bogus', '100'])('invalid or excessive content length rejects and cancels', async length => {
  const cancel = jest.fn();
  const failure = await transport(async () => reply({ cancel }, { headers: { get: () => length } }), { maxResponseBytes: 5 })(target).catch(e => e);
  expect(failure.code).toBe('RESPONSE_TOO_LARGE');
  expect(cancel).toHaveBeenCalledTimes(1);
});

test('streamed overflow cancels reader and network errors are sanitized', async () => {
  const cancel = jest.fn();
  const body = new ReadableStream({ start(c) { c.enqueue(Buffer.from('123456')); }, cancel });
  const failure = await transport(async () => reply(body), { maxResponseBytes: 5 })(target).catch(e => e);
  expect(failure.code).toBe('RESPONSE_TOO_LARGE');
  await failure.providerSettlement; expect(cancel).toHaveBeenCalledTimes(1);
  const fetch = jest.fn(async () => { throw new Error('private upstream credential'); });
  const network = await transport(fetch)(target).catch(e => e);
  expect(network.code).toBe('NETWORK_ERROR');
  expect(network.message).not.toContain('private');
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('pre-aborted and synchronously aborted admission never dispatch', async () => {
  const fetch = jest.fn(), first = new AbortController(), second = new AbortController();
  first.abort();
  await expect(transport(fetch)(target, { signal: first.signal })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  await expect(transport(fetch)(target, { signal: second.signal, beforeRequest: () => second.abort() })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  expect(fetch).not.toHaveBeenCalled();
});

test('invalid transport responses and chunks fail safely', async () => {
  for (const value of [null, { ok: true }, reply(stream('private'))]) {
    const e = await transport(async () => value)(target).catch(x => x);
    expect(e.code).toBe('INVALID_RESPONSE');
    expect(e.message).not.toContain('private');
    await e.providerSettlement;
  }
  expect(() => transport(null)).toThrow('fetch implementation');
});

test('invalid status is sanitized and asynchronous cancellation is awaited', async () => {
  const cancel = jest.fn(async () => {});
  const e = await transport(async () => reply({ cancel }, { ok: false, status: 'secret' }))(target).catch(x => x);
  expect(e.status).toBe(502);
  expect(e.message).not.toContain('secret');
  expect(cancel).toHaveBeenCalled();
});

test('unexpected reader failures become sanitized network errors and cancel', async () => {
  const cancel = jest.fn(async () => {}), releaseLock = jest.fn();
  const reader = { read: async () => { throw new Error('private details'); }, cancel, releaseLock };
  const e = await transport(async () => reply({ getReader: () => reader }))(target).catch(x => x);
  expect(e.code).toBe('NETWORK_ERROR');
  expect(e.message).not.toContain('private');
  await e.providerSettlement;
  expect(cancel).toHaveBeenCalled(); expect(releaseLock).toHaveBeenCalled();
});
