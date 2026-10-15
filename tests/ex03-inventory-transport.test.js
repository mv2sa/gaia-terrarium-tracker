'use strict';

const http = require('http');
const { createHash } = require('crypto');
const { request: playwrightRequest } = require('@playwright/test');
const { getInventoryOriginal, settleInventoryRequests } = require('./helpers/ex03-inventory-transport');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}

function close(server) {
  return new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  });
}

test('getInventoryOriginal issues exactly one request with only Connection: close', async () => {
  const response = { status: () => 200 };
  const get = jest.fn().mockResolvedValue(response);
  const request = { get };
  const url = 'http://127.0.0.1:32123/api/media/synthetic/original';

  await expect(getInventoryOriginal(request, url)).resolves.toBe(response);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(url, { headers: { Connection: 'close' } });
});

test('eight inventory GETs stay concurrent, retain cookies and exact ordered byte/hash inventory', async () => {
  let active = 0;
  let maxActive = 0;
  const requests = [];
  const cookies = [];
  const connections = [];
  const completionOrder = [];
  const server = http.createServer((req, res) => {
    const index = Number(req.url.split('/').pop());
    requests.push(index);
    cookies.push(req.headers.cookie);
    connections.push(req.headers.connection);
    active += 1;
    maxActive = Math.max(maxActive, active);
    const body = Buffer.from(`synthetic-original-${index}`);
    res.once('finish', () => { completionOrder.push(index); active -= 1; });
    setTimeout(() => {
      res.writeHead(200, { 'Content-Length': String(body.length), 'Content-Type': 'application/octet-stream' });
      res.end(body);
    }, (7 - index) * 60);
  });
  await listen(server);
  const port = server.address().port;
  const api = await playwrightRequest.newContext({ extraHTTPHeaders: { Cookie: 'synthetic=1' } });
  try {
    const entries = Array.from({ length: 8 }, (_, index) => ({
      index, timestamp: `2026-09-07T12:00:${String(index).padStart(2, '0')}.000Z`,
      expected: Buffer.from(`synthetic-original-${index}`)
    }));
    const inventory = await settleInventoryRequests(entries.map(async entry => {
      const response = await getInventoryOriginal(api, `http://127.0.0.1:${port}/inventory/${entry.index}`);
      if (response.status() !== 200) throw new Error(`Unexpected inventory status ${response.status()}`);
      const body = await response.body();
      if (!body.equals(entry.expected)) throw new Error(`Unexpected bytes for inventory ${entry.index}`);
      return { timestamp: entry.timestamp, sha256: createHash('sha256').update(body).digest('hex') };
    }));
    expect(inventory).toEqual(entries.map(entry => ({ timestamp: entry.timestamp,
      sha256: createHash('sha256').update(entry.expected).digest('hex') })));
    expect(requests).toHaveLength(8);
    expect(maxActive).toBeGreaterThan(1);
    expect(new Set(requests)).toEqual(new Set(entries.map(entry => entry.index)));
    expect(cookies).toEqual(Array(8).fill('synthetic=1'));
    expect(connections).toEqual(Array(8).fill('close'));
    expect(completionOrder).not.toEqual(entries.map(entry => entry.index));
  } finally {
    await api.dispose();
    await close(server);
  }
});

test('ordinary APIRequestContext requests keep their default reusable transport', async () => {
  const connections = [];
  const remotePorts = [];
  const server = http.createServer((req, res) => {
    connections.push(req.headers.connection || null);
    remotePorts.push(req.socket.remotePort);
    res.end('ok');
  });
  await listen(server);
  const api = await playwrightRequest.newContext();
  try {
    const url = `http://127.0.0.1:${server.address().port}/default`;
    expect((await api.get(url)).status()).toBe(200);
    expect((await api.get(url)).status()).toBe(200);
    expect(connections).toHaveLength(2);
    expect(connections.every(connection => connection !== 'close')).toBe(true);
    expect(remotePorts[1]).toBe(remotePorts[0]);
  } finally {
    await api.dispose();
    await close(server);
  }
});

test.each(['default', 'inventory-close'])('truncated complete GET/body rejects once for %s transport', async mode => {
  let requests = 0;
  let cookieSeen = false;
  let connectionHeader;
  let responseFinished = false;
  let responseClosed = false;
  const server = http.createServer((req, res) => {
    requests += 1;
    cookieSeen = req.headers.cookie === 'synthetic=1';
    connectionHeader = req.headers.connection;
    res.once('finish', () => { responseFinished = true; });
    res.once('close', () => { responseClosed = true; });
    res.writeHead(200, { 'Content-Length': '2048' });
    res.write(Buffer.from('short synthetic body'));
    setImmediate(() => res.socket.destroy());
  });
  await listen(server);
  const api = await playwrightRequest.newContext({ extraHTTPHeaders: { Cookie: 'synthetic=1' } });
  const url = `http://127.0.0.1:${server.address().port}/truncated`;
  try {
    const completeGetAndBody = async () => {
      const response = mode === 'inventory-close'
        ? await getInventoryOriginal(api, url) : await api.get(url);
      if (response.status() !== 200) throw new Error(`Unexpected status ${response.status()}`);
      return response.body();
    };
    await expect(completeGetAndBody()).rejects.toThrow();
    expect(requests).toBe(1);
    expect(cookieSeen).toBe(true);
    expect(connectionHeader === 'close').toBe(mode === 'inventory-close');
    expect(responseFinished).toBe(false);
    expect(responseClosed).toBe(true);
  } finally {
    await api.dispose();
    await close(server);
  }
});

test('settlement waits for every concurrent inventory request before propagating the first failure', async () => {
  let rejectFirst;
  let resolveSecond;
  let settled = false;
  const requests = [
    new Promise((_, reject) => { rejectFirst = reject; }),
    new Promise(resolve => { resolveSecond = resolve; })
  ];
  const result = settleInventoryRequests(requests).finally(() => { settled = true; });
  rejectFirst(new Error('first original read failed'));
  await Promise.resolve();
  expect(settled).toBe(false);
  resolveSecond('sibling completed');
  await expect(result).rejects.toThrow('first original read failed');
  expect(settled).toBe(true);
});
