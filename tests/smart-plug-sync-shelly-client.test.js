'use strict';

const { createShellyClient } = require('../lib/smart-plug-sync/shelly-client');

const deviceId = 'shellyplugusg4-aabbccddeeff';
function fixture() {
  const requests = [];
  const request = jest.fn(async ({ body, headers }) => {
    const frame = JSON.parse(body);
    requests.push({ frame, headers });
    if (frame.method === 'Shelly.GetDeviceInfo') return { status: 200, body: JSON.stringify({
      id: frame.id, src: deviceId, result: { id: deviceId, auth_domain: deviceId,
        auth_en: true, gen: 4, model: 'S4PL-00116US' },
    }) };
    if (!headers.authorization) return { status: 401, headers: {
      'www-authenticate': `Digest qop="auth", realm="${deviceId}", nonce="abc", algorithm=SHA-256`,
    }, body: '' };
    const results = {
      'Switch.GetStatus': { id: 0, output: false },
      'Switch.GetConfig': { id: 0, initial_state: 'off', auto_on: false, auto_off: false },
      'Sys.GetConfig': { location: { tz: 'UTC' } },
      'Sys.GetStatus': { time: '12:00', unixtime: 123 },
      'Schedule.List': { jobs: [], rev: 1 },
      'Schedule.Create': { id: 1, rev: 2 },
      'Schedule.Update': { rev: 3 },
      'Schedule.Delete': { rev: 4 },
      'Switch.Set': { was_on: false },
    };
    return { status: 200, body: JSON.stringify({ id: frame.id, src: deviceId, result: results[frame.method] }) };
  });
  return { request, requests, connect: () => createShellyClient({ allowedHosts: ['192.168.1.4'], request })
    .connect({ address: '192.168.1.4', password: 'secret', deviceId }) };
}

test('authenticated fixed operations use read-only challenges and strict device identity', async () => {
  const f = fixture();
  const client = await f.connect();
  expect(client.deviceId).toBe(deviceId);
  expect(await client.getSwitch()).toEqual({ id: 0, output: false });
  expect((await client.getConfig()).timezone).toBe('UTC');
  await client.getClock();
  await client.listJobs();
  await client.createJob({ enable: false, timespec: '0 0 9 * * *',
    calls: [{ method: 'Switch.Set', params: { id: 0, on: true, tag: 'gaia1234567890abcdef' } }] });
  await client.updateJob(1, true);
  await client.deleteJob(1);
  await client.setOutput(true);
  expect(f.requests.filter((r) => r.frame.method === 'Switch.Set')[0].headers.authorization).toMatch(/^Digest /);
  expect(f.requests.filter((r) => !r.headers.authorization).every((r) =>
    ['Shelly.GetDeviceInfo', 'Switch.GetStatus'].includes(r.frame.method))).toBe(true);
  expect(() => client.setOutput('true')).toThrow('arguments');
  expect(() => client.createJob({ enable: true })).toThrow('arguments');
});

test('a timed override resolves its duration after the challenge and final intent check', async () => {
  const f = fixture();
  const client = await f.connect();
  const before = f.requests.length;
  const checkIntent = jest.fn(async () => true);
  const duration = jest.fn(writeBudgetMs => {
    expect(writeBudgetMs).toBe(5000);
    expect(f.requests.slice(before)).toHaveLength(1);
    expect(f.requests.at(-1)).toMatchObject({ frame: { method: 'Switch.GetStatus' }, headers: {} });
    expect(checkIntent).toHaveBeenCalledTimes(1);
    return 17;
  });
  await client.setOutput(false, checkIntent, { toggleAfterSec: duration });
  expect(f.requests.at(-1).frame).toMatchObject({ method: 'Switch.Set', params: { id: 0, on: false, toggle_after: 17 } });

  const closed = () => { throw Object.assign(new Error('deadline'), { code: 'aborted' }); };
  await expect(client.setOutput(true, () => true, { toggleAfterSec: closed })).rejects.toMatchObject({ code: 'aborted' });
  expect(f.requests.at(-1)).toMatchObject({ frame: { method: 'Switch.GetStatus' }, headers: {} });
});

test.each([
  ['create', (client, hook) => client.createJob({ enable: false, timespec: '0 0 9 * * *',
    calls: [{ method: 'Switch.Set', params: { id: 0, on: true, tag: 'gaia1234567890abcdef' } }] }, hook)],
  ['update', (client, hook) => client.updateJob(1, true, hook)],
  ['delete', (client, hook) => client.deleteJob(1, hook)],
  ['output', (client, hook) => client.setOutput(true, hook)],
])('aborts %s after the read-only challenge and before the mutation', async (_, operation) => {
  const f = fixture();
  const client = await f.connect();
  const before = f.requests.length;
  const hook = jest.fn(async () => false);
  await expect(operation(client, hook)).rejects.toMatchObject({ code: 'aborted' });
  expect(hook).toHaveBeenCalledTimes(1);
  expect(f.requests.slice(before)).toHaveLength(1);
  expect(f.requests[before]).toMatchObject({ frame: { method: 'Switch.GetStatus' }, headers: {} });
});

test.each(['http://192.168.1.4', '127.0.0.1', '192.168.1.4:80', 'example.com', '192.168.1.5'])(
  'rejects target %s before request', async (address) => {
    const request = jest.fn();
    await expect(createShellyClient({ allowedHosts: ['192.168.1.4'], request }).connect({ address, password: 'x' }))
      .rejects.toThrow('address');
    expect(request).not.toHaveBeenCalled();
  },
);

test('supports explicit private-LAN mode while failing closed on ambiguous config or non-private hosts', async () => {
  expect(() => createShellyClient()).toThrow('configuration');
  expect(() => createShellyClient({})).toThrow('configuration');
  expect(() => createShellyClient({ allowedHosts: ['192.168.1.4'], allowAnyPrivateHost: true })).toThrow('configuration');
  expect(() => createShellyClient({ allowedHosts: '192.168.1.4' })).toThrow('configuration');

  const blockedRequest = jest.fn();
  await expect(createShellyClient({ allowedHosts: [], request: blockedRequest })
    .connect({ address: '192.168.1.4', password: 'secret' })).rejects.toThrow('address');
  for (const address of ['127.0.0.1', '169.254.1.1', '100.64.0.1', '8.8.8.8', 'example.com', '192.168.1.4:80']) {
    await expect(createShellyClient({ allowedHosts: null, allowAnyPrivateHost: true, request: blockedRequest })
      .connect({ address, password: 'secret' })).rejects.toThrow('address');
  }
  expect(blockedRequest).not.toHaveBeenCalled();

  for (const address of ['10.0.0.5', '172.16.0.5', '192.168.1.5']) {
    const f = fixture();
    const client = await createShellyClient({ allowedHosts: null, allowAnyPrivateHost: true, request: f.request })
      .connect({ address, password: 'secret', deviceId });
    expect(client.deviceId).toBe(deviceId);
  }
});

test('separates unsupported model and disabled local auth before sending credentials', async () => {
  for (const [override, expectedCode] of [
    [{ model: 'S3PL-00112EU' }, 'model'],
    [{ gen: 3 }, 'model'],
    [{ auth_en: false }, 'auth-disabled'],
    [{ auth_domain: 'other-domain' }, 'identity']
  ]) {
    const f = fixture();
    const original = f.request.getMockImplementation();
    f.request.mockImplementation(async (args) => {
      const frame = JSON.parse(args.body);
      f.requests.push({ frame, headers: args.headers });
      if (frame.method === 'Shelly.GetDeviceInfo') {
        return {
          status: 200,
          body: JSON.stringify({
            id: frame.id, src: deviceId,
            result: { id: deviceId, auth_domain: deviceId, auth_en: true, gen: 4, model: 'S4PL-00116US', ...override }
          })
        };
      }
      return original(args);
    });
    await expect(createShellyClient({ allowedHosts: null, allowAnyPrivateHost: true, request: f.request })
      .connect({ address: '192.168.1.4', password: 'secret' })).rejects.toThrow(expectedCode);
    expect(f.requests.every((r) => !r.headers.authorization)).toBe(true);
    expect(f.requests).toHaveLength(1);
  }
});

test('rejects identity mismatch, bad challenge and unauthenticated protected reads', async () => {
  const f = fixture();
  await expect(createShellyClient({ allowedHosts: ['192.168.1.4'], request: f.request })
    .connect({ address: '192.168.1.4', password: 'x', deviceId: 'other' })).rejects.toThrow('identity');
  const bad = fixture();
  const original = bad.request.getMockImplementation();
  bad.request.mockImplementation(async (args) => {
    const response = await original(args);
    if (response.status === 401) response.headers['www-authenticate'] = 'Digest realm="other", nonce="abc", qop="auth", algorithm=SHA-256';
    return response;
  });
  await expect(bad.connect()).rejects.toThrow('challenge');
});

test('separates rejected credentials from malformed authenticated replies', async () => {
  const rejected = fixture();
  const origRejected = rejected.request.getMockImplementation();
  rejected.request.mockImplementation(async (args) => {
    if (args.headers?.authorization) {
      return {
        status: 401,
        headers: { 'www-authenticate': `Digest qop="auth", realm="${deviceId}", nonce="abc2", algorithm=SHA-256` },
        body: ''
      };
    }
    return origRejected(args);
  });
  await expect(rejected.connect()).rejects.toThrow('auth');

  const headerless = fixture();
  const origHeaderless = headerless.request.getMockImplementation();
  headerless.request.mockImplementation(async (args) => {
    if (args.headers?.authorization) {
      return { status: 401, headers: {}, body: '' };
    }
    return origHeaderless(args);
  });
  await expect(headerless.connect()).rejects.toThrow('auth');

  const malformed = fixture();
  const origMalformed = malformed.request.getMockImplementation();
  malformed.request.mockImplementation(async (args) => {
    const frame = JSON.parse(args.body);
    if (args.headers?.authorization && frame.method === 'Switch.GetStatus') {
      return { status: 200, body: JSON.stringify({ id: frame.id, src: deviceId, result: { id: 0, output: 'not-bool' } }) };
    }
    return origMalformed(args);
  });
  await expect(malformed.connect()).rejects.toThrow('response');
});

test('sanitizes transport errors and never retries ambiguous writes', async () => {
  const f = fixture();
  const client = await f.connect();
  const original = f.request.getMockImplementation();
  f.request.mockImplementation(async (args) => {
    if (JSON.parse(args.body).method === 'Switch.Set') throw new Error('sensitive content');
    return original(args);
  });
  await expect(client.setOutput(true)).rejects.toThrow('transport');
  expect(f.request.mock.calls.filter(([arg]) => JSON.parse(arg.body).method === 'Switch.Set')).toHaveLength(1);
});

test('increments the digest nonce count until the challenge nonce changes', async () => {
  const f = fixture();
  const client = await f.connect();
  await client.getSwitch();
  await client.getClock();
  const original = f.request.getMockImplementation();
  f.request.mockImplementation(async (args) => {
    const response = await original(args);
    if (response.status === 401) response.headers['www-authenticate'] =
      `Digest qop="auth", realm="${deviceId}", nonce="newnonce", algorithm=SHA-256`;
    return response;
  });
  await client.getSwitch();
  await client.getClock();
  const headers = f.requests.filter((entry) => entry.headers.authorization)
    .map((entry) => entry.headers.authorization);
  expect(headers.map((header) => header.match(/nc=([0-9a-f]{8})/)[1]))
    .toEqual(['00000001', '00000002', '00000003', '00000001', '00000002']);
  expect(headers[3]).toContain('nonce="newnonce"');
});

test.each([
  [null],
  [42],
  [{ id: 1, enable: false, timespec: '*', calls: [] }, { id: 1, enable: true, timespec: '*', calls: [] }],
])('rejects malformed and duplicate schedule rows', async (...jobs) => {
  const f = fixture();
  const client = await f.connect();
  const original = f.request.getMockImplementation();
  f.request.mockImplementation(async (args) => {
    const response = await original(args);
    const frame = JSON.parse(args.body);
    if (frame.method === 'Schedule.List' && response.status === 200) {
      response.body = JSON.stringify({ id: frame.id, src: deviceId, result: { jobs, rev: 1 } });
    }
    return response;
  });
  await expect(client.listJobs()).rejects.toThrow('response');
});
