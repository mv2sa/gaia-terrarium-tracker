'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runDelivery: runPublicDelivery } = require('../scripts/delivery/cli');
// Ordinary dispatch-routing fixtures are isolated from the outer gate's design
// assertion; assertion-specific tests provide their explicit environment below.
const runDelivery = (args, deps = {}) => runPublicDelivery(args, { env: {}, ...deps });

const operationId = '0123456789abcdef'.repeat(2);
const preflightReport = { success: true, fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true,
  fullGateRequired: true, mode: 'preflight', timings: [] };
const preflightSafe = { ok: true, fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true,
  fullGateRequired: true, mode: 'preflight', timings: [] };
const observationFlags = { readOnly: true, authority: false, releaseHandoffBlocked: true };
const statusReport = { ok: true, ...observationFlags, operations: [] };
const reconcileReport = { ok: true, ...observationFlags, operationId, kind: 'merge', effect: 'unknown', observation: 'inconclusive', attribution: 'unproven' };

describe('delivery lifecycle dispatch', () => {
  let dir, deps, api, pin, pinFile, titleFile, bodyFile;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-lifecycle-dispatch-')));
    fs.chmodSync(dir, 0o700);
    pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature/test', base: 'master', baseOid: 'c'.repeat(40) };
    const file = (name, value) => {
      const target = path.join(dir, name);
      fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
      return target;
    };
    pinFile = file('pin', pin); titleFile = file('title', 'A title'); bodyFile = file('body', 'Literal body');
    api = Object.fromEntries(['inspect', 'status', 'reconcile', 'push', 'pr', 'merge']
      .map(method => [method, jest.fn(async () => ({ ok: true }))]));
    api.status.mockResolvedValue(statusReport);
    api.reconcile.mockResolvedValue(reconcileReport);
    deps = { preflight: jest.fn(async () => preflightReport), createSourceDelivery: jest.fn(() => api),
      validate: jest.fn(), setup: jest.fn(), inspectDoctor: jest.fn(), createImageDeployment: jest.fn(), createReleaseDelivery: jest.fn() };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it.each([false, true])('routes preflight through its supervisor seam, scratch=%s', async scratch => {
    const args = ['preflight', '--cwd', dir, ...(scratch ? ['--scratch-parent', dir] : [])];
    expect(await runDelivery(args, deps)).toEqual({ exitCode: 0, result: preflightSafe });
    expect(deps.preflight).toHaveBeenCalledWith({ cwd: dir, ...(scratch ? { scratchParent: dir } : {}) });
    for (const [name, fn] of Object.entries(deps)) if (name !== 'preflight') expect(fn).not.toHaveBeenCalled();
  });

  it('awaits terminal preflight rather than returning launch success', async () => {
    let finish;
    deps.preflight.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    let settled = false;
    const pending = runDelivery(['preflight', '--cwd', dir], deps).then(result => { settled = true; return result; });
    await Promise.resolve(); expect(settled).toBe(false);
    finish({ ok: false });
    expect(await pending).toMatchObject({ exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED' } });
  });

  it.each(['status', 'reconcile'])('dispatches read-only %s without pin or mutation calls', async method => {
    for (const external of [false, true]) {
      const args = ['source', method, '--cwd', dir, ...(external ? ['--state-dir', dir] : [])];
      if (method === 'reconcile') args.push('--operation-id', operationId);
      expect(await runDelivery(args, deps)).toEqual({ exitCode: 0, result: method === 'status' ? statusReport : reconcileReport });
      expect(deps.createSourceDelivery).toHaveBeenLastCalledWith({ cwd: dir, ...(external ? { stateDir: dir } : {}) });
      expect(api[method]).toHaveBeenLastCalledWith(method === 'status' ? {} : { operationId });
    }
    for (const [name, fn] of Object.entries(api)) if (name !== method) expect(fn).not.toHaveBeenCalled();
  });

  it.each(['push', 'pr', 'merge'])('dispatches %s with state at factory and optional successor ID only', async method => {
    for (const external of [false, true]) for (const successor of [false, true]) {
      const args = ['source', method, '--cwd', dir, '--pin', pinFile];
      const expected = { pin };
      if (method === 'pr') { args.push('--title-file', titleFile, '--body-file', bodyFile); Object.assign(expected, { title: 'A title', body: 'Literal body' }); }
      if (method === 'merge') { args.push('--number', '42'); expected.number = 42; }
      if (external) args.push('--state-dir', dir);
      if (successor) { args.push('--after-operation', operationId); expected.afterOperationId = operationId; }
      expect(await runDelivery(args, deps)).toEqual({ exitCode: 0, result: { ok: true } });
      expect(deps.createSourceDelivery).toHaveBeenLastCalledWith({ cwd: dir, ...(external ? { stateDir: dir } : {}) });
      expect(api[method]).toHaveBeenLastCalledWith(expected);
    }
    for (const [name, fn] of Object.entries(api)) if (name !== method) expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    ['preflight', '--force'], ['preflight', '--unknown', 'secret'],
    ['source', 'status', '--pin', '/unused'], ['source', 'reconcile'],
    ['source', 'reconcile', '--operation-id', 'A'.repeat(32)],
    ['source', 'status', '--state-dir', 'relative'],
    ['source', 'push', '--pin', '/missing', '--after-operation', operationId],
    ['source', 'status', '--state-dir', '/missing'],
    ['source', 'reconcile', '--operation-id', operationId, '--exec', 'sh']
  ])('invalid input refuses before factory or supervisor loading: %j', async (...args) => {
    expect(await runDelivery(args, deps)).toMatchObject({ exitCode: 2, result: { ok: false, code: 'DELIVERY_INVALID_INPUT' } });
    for (const fn of Object.values(deps)) expect(fn).not.toHaveBeenCalled();
    for (const fn of Object.values(api)) expect(fn).not.toHaveBeenCalled();
  });

  it.each(['preflight', 'status', 'reconcile'])('suppresses thrown %s errors with fixed refusal', async method => {
    const target = method === 'preflight' ? deps.preflight : api[method];
    target.mockRejectedValue(Object.assign(new Error('SECRET exception'), { stdout: 'SECRET output', env: { TOKEN: 'SECRET' } }));
    const args = method === 'preflight' ? ['preflight', '--cwd', dir] : ['source', method, '--cwd', dir];
    if (method === 'reconcile') args.push('--operation-id', operationId);
    expect(await runDelivery(args, deps)).toEqual({ exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED',
      message: 'Operation refused. Inspect prerequisites and bound state; no automatic retry or repair was attempted.' } });
  });

  it.each([['preflight', '--help'], ['source', 'status', '--help'], ['source', 'reconcile', '--help']])
  ('help never dispatches: %j', async (...args) => {
    expect(await runDelivery(args, deps)).toMatchObject({ exitCode: 0, result: { ok: true, help: expect.any(String) } });
    for (const fn of Object.values(deps)) expect(fn).not.toHaveBeenCalled();
  });
});
