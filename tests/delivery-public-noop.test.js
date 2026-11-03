'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, fork } = require('child_process');
const { operation } = require('../scripts/delivery/cli-process');
const { runDelivery } = require('../scripts/delivery/cli');
const { safeResult } = require('../scripts/delivery/cli-results');

describe('public observed-noop and hook-disable boundaries', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-noop-'));
    fs.chmodSync(root, 0o700);
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: root });
    fs.chmodSync(path.join(root, '.git'), 0o700);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('source push preserves only typed observation flags in public output', () => {
    expect(safeResult({ ok: true, pushed: false, upToDate: true, mutated: false }, 'source push'))
      .toMatchObject({ ok: true, pushed: false, upToDate: true, mutated: false });
    const malformed = safeResult({ ok: true, pushed: false, upToDate: 'SECRET', mutated: { token: 'SECRET' } }, 'source push');
    expect(JSON.stringify(malformed)).not.toContain('SECRET');
  });

  test.each([true, false])('actual worker accepts only a complete observed noop: complete=%s', async complete => {
    const worker = path.join(root, 'worker.js');
    const value = { ok: true, pushed: false, upToDate: true, ...(complete ? { mutated: false } : {}) };
    fs.writeFileSync(worker, `require(${JSON.stringify(path.resolve(__dirname, '../scripts/delivery/cli-worker'))}).installWorker(process, {
      createSourceDelivery: () => ({ push: async () => (${JSON.stringify(value)}) })
    });`, { mode: 0o600 });
    const result = await operation('source', { cwd: root }, 'push', {
      fork: (_entry, args, options) => fork(worker, args, options)
    });
    expect(result.ok).toBe(complete);
    expect(result.operationId).toBeUndefined();
  });

  test('disabled caller hooks refuse before any source factory or child execution', async () => {
    const factory = jest.fn();
    const result = await runDelivery(['source', 'push', '--pin', '/not-read'], {
      env: { HUSKY: '0' }, createSourceDelivery: factory
    });
    expect(result.exitCode).toBe(2);
    expect(result.result.inputIssue).toBe('hooks');
    expect(factory).not.toHaveBeenCalled();
  });
});
