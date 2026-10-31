'use strict';

const { safeResult } = require('../scripts/delivery/cli-results');

const diagnostic = { fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true };
const report = () => ({ success: true, ...diagnostic, timings: [{ phase: 'capture', durationMs: 1.25 }, { phase: 'cleanup', durationMs: 0 }] });
const id = '0123456789abcdef'.repeat(2);

describe('delivery lifecycle result boundary', () => {
  it('normalizes actual coordinator-shaped success without raw fields or authority', () => {
    const result = safeResult({ ...report(), stdout: 'SECRET', path: '/SECRET', nested: { secret: 'SECRET' } }, 'preflight');
    expect(result).toEqual({ ok: true, ...diagnostic, timings: [{ phase: 'capture', elapsedMs: 1.25 }, { phase: 'cleanup', elapsedMs: 0 }] });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('accepts the normalized timing spelling', () => {
    expect(safeResult({ ...report(), timings: [{ phase: 'execute', elapsedMs: 12 }] }, 'preflight'))
      .toEqual({ ok: true, ...diagnostic, timings: [{ phase: 'execute', elapsedMs: 12 }] });
  });
  it.each(['PREFLIGHT_CANCELLED', 'PREFLIGHT_FAILED', 'PREFLIGHT_SNAPSHOT_DRIFT', 'PREFLIGHT_ORIGIN_DRIFT', 'PREFLIGHT_CLEANUP_FAILED'])
  ('retains only fixed failure enum %s', error => {
    expect(safeResult({ ...report(), success: false, error, stderr: 'SECRET' }, 'preflight'))
      .toEqual({ ok: false, code: error, ...diagnostic, timings: [{ phase: 'capture', elapsedMs: 1.25 }, { phase: 'cleanup', elapsedMs: 0 }] });
  });
  it.each(Object.keys(diagnostic))('missing or contradictory %s refuses and cannot inherit authority', key => {
    for (const value of [undefined, !diagnostic[key], 'SECRET']) {
      const raw = { ...report(), [key]: value, ok: true };
      if (value === undefined) delete raw[key];
      expect(safeResult(raw, 'preflight')).toMatchObject({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...diagnostic });
    }
  });
  it.each([undefined, null, {}, { ok: true }, { ...report(), success: 1 }, { ...report(), success: false },
    { ...report(), error: 'SECRET' }, { ...report(), error: { message: 'SECRET' } }, { ...report(), error: 'PREFLIGHT_CANCELLED' }])
  ('never infers success from an invalid or contradictory report: %j', raw => {
    const result = safeResult(raw, 'preflight');
    expect(result).toMatchObject({ ok: false, ...diagnostic });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it.each([
    undefined, {}, Array(8).fill({ phase: 'capture', durationMs: 1 }), [null],
    [{ phase: 'SECRET', durationMs: 1 }], [{ phase: 'execute', durationMs: -1 }],
    [{ phase: 'execute', durationMs: Infinity }], [{ phase: 'execute', durationMs: NaN }],
    [{ phase: 'execute', durationMs: 86400001 }], [{ phase: 'execute', durationMs: 'SECRET' }],
    [{ phase: 'execute', durationMs: 1, output: 'SECRET' }], [{ phase: 'execute', durationMs: 1, elapsedMs: 1 }],
    [{ phase: 'capture', durationMs: 1 }, { phase: 'capture', durationMs: 2 }]
  ])('refuses malformed/unbounded timings without retaining them: %j', timings => {
    expect(safeResult({ ...report(), timings }, 'preflight')).toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...diagnostic });
  });
  it('accepts every bounded fixed phase', () => {
    const timings = ['capture', 'snapshot', 'verify-before', 'execute', 'verify-after', 'recapture', 'cleanup']
      .map(phase => ({ phase, durationMs: 86400000 }));
    expect(safeResult({ ...report(), timings }, 'preflight').ok).toBe(true);
  });

  it.each(['source push', 'source pr', 'source merge'])('retains validated lifecycle diagnostics on %s success and refusal', action => {
    for (const ok of [true, false]) {
      const raw = { ok, operationId: id, cleanupUncertain: true, outcome: 'unknown', lockState: 'retained',
        journal: { path: 'SECRET' }, owner: 'SECRET', group: 'SECRET', stdout: 'SECRET' };
      expect(safeResult(raw, action)).toEqual({ ok, ...(!ok ? { code: 'DELIVERY_OPERATION_REFUSED' } : {}),
        operationId: id, cleanupUncertain: true, outcome: 'unknown', lockState: 'retained' });
    }
  });
  it.each(['verified', 'rejected', 'unknown'])('allows outcome enum %s', outcome => {
    expect(safeResult({ ok: true, outcome }, 'source push')).toEqual({ ok: true, outcome });
  });
  it.each(['released', 'retained', 'uncertain'])('allows lock enum %s', lockState => {
    expect(safeResult({ ok: false, lockState }, 'source merge')).toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', lockState });
  });
  it.each(['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), `${id}\n`, 'g'.repeat(32), { secret: 'SECRET' }, null])
  ('drops malformed operation IDs and untrusted lifecycle values: %j', operationId => {
    for (const ok of [true, false]) expect(safeResult({ ok, operationId, cleanupUncertain: 'SECRET', outcome: 'SECRET', lockState: 'SECRET' }, 'source pr'))
      .toEqual({ ok, ...(!ok ? { code: 'DELIVERY_OPERATION_REFUSED' } : {}) });
  });
  it.each(['source inspect', 'setup', 'validate'])('does not introduce lifecycle schema on %s', action => {
    expect(safeResult({ ok: true, operationId: id, cleanupUncertain: true, outcome: 'verified', lockState: 'released' }, action)).toEqual({ ok: true });
  });
});

describe('read-only source result boundary', () => {
  const flags = { readOnly: true, authority: false, releaseHandoffBlocked: true };
  const record = () => ({ operationId: id, kind: 'merge', outcome: null, ownerLiveness: 'unknown', cleanupState: 'not-recorded',
    cleanupUncertain: false, coordinationState: 'current', authority: false, phases: [{ phase: 'created', data: { token: 'SECRET' } }] });
  const status = () => ({ ok: true, ...flags, operations: [record()] });
  const observation = () => ({ ok: true, ...flags, operationId: id, kind: 'merge', effect: 'unknown', observation: 'inconclusive', attribution: 'unproven' });
  const historical = () => ({ ...observation(), effect: 'verified', observation: 'historical-verified', attribution: 'exact-merge-identity',
    number: 42, mergedCommit: 'a'.repeat(40), mergedTree: 'b'.repeat(64), parent: 'c'.repeat(40), currentBaseMatches: false });
  const refused = { ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags };

  it('emits bounded status summaries without private identities or phase data', () => {
    const raw = status();
    Object.assign(raw.operations[0], { owner: { token: 'SECRET' }, path: '/SECRET', request: 'SECRET', groups: ['SECRET'], acceptance: 'SECRET', review: 'SECRET' });
    const { authority, phases, ...summary } = record();
    expect(safeResult(raw, 'source status')).toEqual({ ok: true, ...flags, operations: [{ ...summary, phases: ['created'] }] });
    expect(JSON.stringify(safeResult(raw, 'source status'))).not.toContain('SECRET');
  });
  it('accepts empty status without inferring rejection or authority', () => {
    expect(safeResult({ ...status(), operations: [] }, 'source status')).toEqual({ ok: true, ...flags, operations: [] });
  });
  it.each([
    { operationId: `${id}\n` }, { operationId: 'A'.repeat(32) }, { kind: 'SECRET' }, { outcome: 'absent' },
    { ownerLiveness: 'dead' }, { cleanupState: 'SECRET' }, { cleanupUncertain: 'false' }, { coordinationState: 'SECRET' },
    { authority: true }, { phases: null }, { phases: [{ phase: 'SECRET' }] },
    { phases: [{ phase: 'created' }, { phase: 'created' }] }, { phases: Array(7).fill({ phase: 'created' }) }
  ])('refuses entire status for malformed summary %j', override => {
    expect(safeResult({ ...status(), operations: [{ ...record(), ...override }] }, 'source status')).toEqual(refused);
  });
  it.each([null, {}, [null], [[]], Array(257).fill(record()), [record(), record()]])('refuses malformed/oversized/duplicate operations: %j', operations => {
    expect(safeResult({ ...status(), operations }, 'source status')).toEqual(refused);
  });
  it('allows all declared status phases and explicit enums', () => {
    const phases = ['created', 'authorized', 'intent', 'response', 'verification', 'terminal'].map(phase => ({ phase, data: 'SECRET' }));
    for (const outcome of [null, 'verified', 'rejected', 'unknown']) {
      expect(safeResult({ ...status(), operations: [{ ...record(), outcome, phases }] }, 'source status').ok).toBe(true);
    }
  });
  it('retains exact historical proof without granting handoff or mutation authority', () => {
    const raw = { ...historical(), owner: 'SECRET', acceptance: 'SECRET', stdout: 'SECRET', merged: true };
    expect(safeResult(raw, 'source reconcile')).toEqual(historical());
  });
  it.each(['inconclusive', 'desired-state-observed', 'conflicting'])('retains observational %s without inferring rejected effect', observationName => {
    const raw = { ...observation(), observation: observationName, number: 42 };
    expect(safeResult(raw, 'source reconcile')).toEqual(raw);
  });
  it.each([
    { operationId: 'SECRET' }, { kind: 'SECRET' }, { effect: 'rejected' }, { observation: 'SECRET' }, { attribution: 'SECRET' },
    { effect: 'verified' }, { attribution: 'exact-merge-identity' }, { observation: 'historical-verified' },
    { number: 0 }, { number: 1.5 }, { number: Number.MAX_SAFE_INTEGER + 1 }, { currentBaseMatches: 'SECRET' },
    { mergedCommit: 'A'.repeat(40) }, { mergedTree: `${'b'.repeat(40)}\n` }, { parent: 'SECRET' }
  ])('refuses malformed or contradictory reconciliation %j', override => {
    expect(safeResult({ ...observation(), ...override }, 'source reconcile')).toEqual(refused);
  });
  it.each(['number', 'mergedCommit', 'mergedTree', 'parent'])('requires historical proof field %s', field => {
    const raw = historical(); delete raw[field];
    expect(safeResult(raw, 'source reconcile')).toEqual(refused);
  });
  it.each(['push', 'pr'])('never accepts exact merge proof for %s', kind => {
    expect(safeResult({ ...historical(), kind }, 'source reconcile')).toEqual(refused);
  });
  it.each(['source status', 'source reconcile'])('forces observational flags even on %s refusal', action => {
    const base = action === 'source status' ? status() : observation();
    for (const override of [{ authority: true }, { readOnly: false }, { releaseHandoffBlocked: false }, { ok: false },
      { authority: undefined }, { readOnly: undefined }]) {
      expect(safeResult({ ...base, ...override, path: 'SECRET' }, action)).toEqual(refused);
    }
    expect(safeResult({ ok: false, error: { category: 'remote', message: 'SECRET' }, groups: ['SECRET'] }, action))
      .toEqual({ ...refused, error: { category: 'remote' } });
    expect(safeResult({ ok: false, error: { category: 'SECRET' } }, action)).toEqual(refused);
    expect(safeResult(null, action)).toEqual(refused);
  });
});
