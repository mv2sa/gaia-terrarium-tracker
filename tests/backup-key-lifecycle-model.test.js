'use strict';

const { createKeyLifecycleModel } = require('../lib/backup-key-lifecycle-model');
const {
  PURPOSE, uuid, digest, createFixture, run, register, beginExport, currentBinding,
  publish, acknowledge, activate, makeActiveModel
} = require('./helpers/backup-key-lifecycle-model-fixtures');

function failed(model, state, command, code, context) {
  const result = model.transition(state, command, context);
  expect(result).toEqual({ ok: false, code });
  expect(Object.isFrozen(result)).toBe(true);
  return result;
}

function snapshot(model, state) { return model.projectPublic(state).snapshot; }

test('initial, registration, export acknowledgement, activation, and rotation preserve immutable public metadata', () => {
  const authorityCalls = [];
  const context = { requestId: 'borrowed-only' };
  const fixture = createFixture((operationContext, action, binding) => {
    authorityCalls.push({ operationContext, action, binding });
    return true;
  });
  const initial = fixture.model.projectPublic(fixture.state);
  expect(initial).toEqual({ ok: true, snapshot: { schemaVersion: 1, modelId: fixture.modelId,
    purpose: PURPOSE, revision: 0, runtimeEnabled: false, keys: [], exports: [] } });
  expect(Object.isFrozen(fixture.model)).toBe(true);
  expect(Object.isFrozen(fixture.state)).toBe(true);

  let state = register(fixture.model, fixture.state, 1, context);
  state = beginExport(fixture.model, state, 1, 1, context);
  const binding = currentBinding(state, uuid(1001));
  state = publish(fixture.model, state, 1, context);
  state = acknowledge(fixture.model, state, 1, context);
  state = activate(fixture.model, state, 1, context);
  expect(state.revision).toBe(5);
  expect(state.runtimeEnabled).toBe(false);
  expect(state.keys).toEqual([{ keyId: uuid(101), fingerprint: digest(101), generation: 1,
    role: 'active', reason: null }]);
  expect(state.exports[0]).toMatchObject({ ...binding, status: 'acknowledged' });
  expect(Object.isFrozen(state.keys)).toBe(true);
  expect(Object.isFrozen(state.keys[0])).toBe(true);
  expect(Object.isFrozen(state.exports[0])).toBe(true);

  let rotated = register(fixture.model, state, 2, context);
  rotated = beginExport(fixture.model, rotated, 2, 2, context);
  rotated = publish(fixture.model, rotated, 2, context);
  rotated = acknowledge(fixture.model, rotated, 2, context);
  rotated = activate(fixture.model, rotated, 2, context);
  expect(rotated.keys.map(key => key.role)).toEqual(['decrypt-only', 'active']);
  expect(rotated.keys[0]).toEqual({ keyId: uuid(101), fingerprint: digest(101), generation: 1,
    role: 'decrypt-only', reason: null });
  expect(rotated.runtimeEnabled).toBe(false);
  const recoveredRotation = fixture.model.restoreSnapshot(snapshot(fixture.model, rotated), {
    expectedModelId: fixture.modelId, expectedRevision: rotated.revision
  });
  expect(recoveredRotation.ok).toBe(true);
  expect(recoveredRotation.state.keys.map(key => key.role)).toEqual(['decrypt-only', 'active']);
  expect(authorityCalls).toHaveLength(10);
  expect(authorityCalls[0].operationContext).toBe(context);
  expect(authorityCalls[0].action).toBe('REGISTER_CANDIDATE');
  expect(authorityCalls[0].binding).toEqual({ modelId: fixture.modelId, purpose: PURPOSE,
    keyId: uuid(101), fingerprint: digest(101), keyGeneration: 1 });
  expect(Object.isFrozen(authorityCalls[0].binding)).toBe(true);
  expect(authorityCalls[1].binding).toEqual({ modelId: fixture.modelId, purpose: PURPOSE,
    keyId: uuid(101), fingerprint: digest(101), keyGeneration: 1, exportId: uuid(1001),
    exportGeneration: 1, descriptorVersion: 2, descriptorSha256: digest(1001) });
  expect(authorityCalls[2].action).toBe('EXPORT_PUBLISHED');
  expect(authorityCalls[2].binding).toEqual(binding);
  expect(authorityCalls[3].action).toBe('ACK_EXPORT');
  expect(authorityCalls[3].binding).toEqual(binding);
  expect(Object.keys(snapshot(fixture.model, rotated))).not.toContain('operationContext');
  const publicProjection = fixture.model.projectPublic(rotated).snapshot;
  expect(Object.isFrozen(publicProjection)).toBe(true);
  expect(Object.isFrozen(publicProjection.keys)).toBe(true);
  expect(Object.isFrozen(publicProjection.exports)).toBe(true);
});

test('candidate activation requires an acknowledged current export; cancellation and loss never fall back', () => {
  const fixture = makeActiveModel();
  let state = register(fixture.model, fixture.state, 2);
  failed(fixture.model, state, { type: 'ACTIVATE_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(102) }, 'C07_ACK_REQUIRED');
  state = beginExport(fixture.model, state, 2, 2);
  const pendingBinding = currentBinding(state, uuid(1002));
  failed(fixture.model, state, { type: 'ACK_EXPORT', expectedRevision: state.revision,
    binding: pendingBinding }, 'C07_INVALID_TRANSITION');
  state = run(fixture.model, state, { type: 'CANCEL_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(102) });
  expect(state.keys.map(key => key.role)).toEqual(['active', 'retired']);
  expect(state.keys[1].reason).toBe('cancelled-pending');
  expect(state.exports[1].status).toBe('pending');

  const lost = run(fixture.model, state, { type: 'REPORT_LOST', expectedRevision: state.revision,
    keyId: uuid(101) });
  expect(lost.keys.map(key => key.role)).toEqual(['retired', 'retired']);
  expect(lost.keys[0].reason).toBe('reported-lost');
  expect(lost.exports).toHaveLength(2);
  failed(fixture.model, lost, { type: 'REPORT_LOST', expectedRevision: lost.revision,
    keyId: uuid(101) }, 'C07_INVALID_TRANSITION');
  expect(lost.keys.some(key => key.role === 'active')).toBe(false);
});

test('loss of the rotated active key preserves the decrypt-only key without selecting a fallback', () => {
  const fixture = makeActiveModel();
  let rotated = register(fixture.model, fixture.state, 2);
  rotated = beginExport(fixture.model, rotated, 2, 2);
  rotated = publish(fixture.model, rotated, 2);
  rotated = acknowledge(fixture.model, rotated, 2);
  rotated = activate(fixture.model, rotated, 2);
  expect(rotated.keys.map(key => key.role)).toEqual(['decrypt-only', 'active']);
  const history = rotated.exports;

  const lost = run(fixture.model, rotated, { type: 'REPORT_LOST', expectedRevision: rotated.revision,
    keyId: uuid(102) });
  expect(lost.keys.map(key => key.role)).toEqual(['decrypt-only', 'retired']);
  expect(lost.keys[0]).toEqual({ keyId: uuid(101), fingerprint: digest(101), generation: 1,
    role: 'decrypt-only', reason: null });
  expect(lost.keys[1].reason).toBe('reported-lost');
  expect(lost.keys.some(key => key.role === 'active')).toBe(false);
  expect(lost.exports).toEqual(history);
  expect(lost.runtimeEnabled).toBe(false);

  const restored = fixture.model.restoreSnapshot(snapshot(fixture.model, lost), {
    expectedModelId: fixture.modelId, expectedRevision: lost.revision
  });
  expect(restored.ok).toBe(true);
  expect(restored.state.keys.map(key => key.role)).toEqual(['decrypt-only', 'retired']);
  expect(restored.state.exports).toEqual(history);
  failed(fixture.model, restored.state, { type: 'ACTIVATE_CANDIDATE',
    expectedRevision: restored.state.revision, keyId: uuid(101) }, 'C07_INVALID_TRANSITION');
  expect(fixture.model.projectPublic(restored.state).snapshot.keys.map(key => key.role))
    .toEqual(['decrypt-only', 'retired']);
});

test('ACK compares all nine binding fields and separates stale revision, replay, and superseded attempts', () => {
  const fixture = createFixture();
  let state = register(fixture.model, fixture.state, 1);
  state = run(fixture.model, state, { type: 'CANCEL_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(101) });
  state = register(fixture.model, state, 2);
  state = beginExport(fixture.model, state, 2, 1);
  state = publish(fixture.model, state, 1);
  const binding = currentBinding(state, uuid(1001));
  const context = { marker: 'ack-matrix-context' };
  const mutations = [
    { modelId: uuid(2) }, { purpose: 'restic' }, { keyId: uuid(101) },
    { fingerprint: digest(101) }, { keyGeneration: 1 }, { exportId: uuid(1002) },
    { exportGeneration: 2 }, { descriptorVersion: binding.descriptorVersion + 1 },
    { descriptorSha256: digest(1002) }
  ];
  const unchanged = snapshot(fixture.model, state);
  for (const change of mutations) {
    const result = failed(fixture.model, state, { type: 'ACK_EXPORT', expectedRevision: state.revision,
      binding: { ...binding, ...change } }, 'C07_BINDING_MISMATCH', context);
    expect(snapshot(fixture.model, state)).toEqual(unchanged);
    expect(JSON.stringify(result)).not.toContain('ack-matrix-context');
  }
  expect(JSON.stringify(snapshot(fixture.model, state))).not.toContain('ack-matrix-context');
  state = acknowledge(fixture.model, state, 1, context);
  expect(state.exports[0].status).toBe('acknowledged');
  const originalAck = { type: 'ACK_EXPORT', expectedRevision: state.revision,
    binding: currentBinding(state, uuid(1001)) };
  state = activate(fixture.model, state, 2);
  failed(fixture.model, state, originalAck, 'C07_REVISION_MISMATCH');
  failed(fixture.model, state, { ...originalAck, expectedRevision: state.revision }, 'C07_ACK_REPLAY');

  let candidate = register(fixture.model, state, 3);
  candidate = beginExport(fixture.model, candidate, 3, 2);
  const old = currentBinding(candidate, uuid(1002));
  candidate = publish(fixture.model, candidate, 2);
  candidate = acknowledge(fixture.model, candidate, 2);
  candidate = beginExport(fixture.model, candidate, 3, 3);
  failed(fixture.model, candidate, { type: 'ACK_EXPORT', expectedRevision: candidate.revision,
    binding: old }, 'C07_BINDING_MISMATCH');
});

test('unsupported policies precede authority, while stale revisions precede those refusals', () => {
  let calls = 0;
  const fixture = createFixture(() => { calls++; return true; });
  const unsupported = [
    { type: 'RETIRE', expectedRevision: 0, keyId: uuid(999) },
    { type: 'REVOKE', expectedRevision: 0, keyId: uuid(999) },
    { type: 'DESTROY', expectedRevision: 0, keyId: uuid(999) },
    { type: 'ENABLE_SCHEDULE', expectedRevision: 0 }
  ];
  for (const command of unsupported) failed(fixture.model, fixture.state, command, 'C07_POLICY_UNIMPLEMENTED');
  expect(calls).toBe(0);
  failed(fixture.model, fixture.state, { ...unsupported[0], expectedRevision: 1 }, 'C07_REVISION_MISMATCH');
  expect(calls).toBe(0);
  failed(fixture.model, fixture.state, { ...unsupported[3], ownerAuthorized: true }, 'C07_INVALID_INPUT');
  expect(calls).toBe(0);
});

test('key identity conflicts, unknown export targets, duplicate publication, and invalid roles refuse explicitly', () => {
  let authorityCalls = 0;
  const fixture = createFixture(() => { authorityCalls++; return true; });
  let state = register(fixture.model, fixture.state, 1);
  failed(fixture.model, state, { type: 'REGISTER_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(102), fingerprint: digest(102) }, 'C07_INVALID_TRANSITION');
  failed(fixture.model, state, { type: 'REGISTER_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(101), fingerprint: digest(102) }, 'C07_INVALID_TRANSITION');
  expect(authorityCalls).toBe(3);
  state = run(fixture.model, state, { type: 'CANCEL_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(101) });
  failed(fixture.model, state, { type: 'REGISTER_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(101), fingerprint: digest(103) }, 'C07_INVALID_TRANSITION');
  failed(fixture.model, state, { type: 'REGISTER_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(102), fingerprint: digest(101) }, 'C07_INVALID_TRANSITION');

  let pending = register(fixture.model, state, 2);
  pending = beginExport(fixture.model, pending, 2, 1);
  const binding = currentBinding(pending, uuid(1001));
  const unknownBinding = { ...binding, keyId: uuid(999), fingerprint: digest(999) };
  failed(fixture.model, pending, { type: 'EXPORT_PUBLISHED', expectedRevision: pending.revision,
    binding: unknownBinding }, 'C07_INVALID_TRANSITION');
  pending = publish(fixture.model, pending, 1);
  failed(fixture.model, pending, { type: 'EXPORT_PUBLISHED', expectedRevision: pending.revision,
    binding: currentBinding(pending, uuid(1001)) }, 'C07_INVALID_TRANSITION');

  const lostPending = run(fixture.model, pending, { type: 'REPORT_LOST', expectedRevision: pending.revision,
    keyId: uuid(102) });
  failed(fixture.model, lostPending, { type: 'EXPORT_PUBLISHED', expectedRevision: lostPending.revision,
    binding: currentBinding(lostPending, uuid(1001)) }, 'C07_INVALID_TRANSITION');
  failed(fixture.model, lostPending, { type: 'ACTIVATE_CANDIDATE', expectedRevision: lostPending.revision,
    keyId: uuid(102) }, 'C07_INVALID_TRANSITION');
  failed(fixture.model, lostPending, { type: 'CANCEL_CANDIDATE', expectedRevision: lostPending.revision,
    keyId: uuid(101) }, 'C07_INVALID_TRANSITION');
  failed(fixture.model, lostPending, { type: 'REPORT_LOST', expectedRevision: lostPending.revision,
    keyId: uuid(999) }, 'C07_INVALID_TRANSITION');
});

test('authority must synchronously return exactly true and receives detached public binding only', () => {
  const error = new Error('secret authority detail');
  const failureCases = [
    () => { throw error; }, () => false, () => 1, () => Promise.resolve(true), () => null
  ];
  for (const assertAuthority of failureCases) {
    const fixture = createFixture(assertAuthority);
    const result = fixture.model.transition(fixture.state, { type: 'REGISTER_CANDIDATE',
      expectedRevision: 0, keyId: uuid(101), fingerprint: digest(101) }, { privatePath: '/private' });
    expect(result).toEqual({ ok: false, code: 'C07_AUTHORITY_REQUIRED' });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('/private');
  }
  let calls = 0;
  const fixture = createFixture((_context, action, binding) => {
    calls++;
    expect(['REGISTER_CANDIDATE', 'BEGIN_EXPORT']).toContain(action);
    expect(Object.isFrozen(binding)).toBe(true);
    return true;
  });
  const pending = register(fixture.model, fixture.state, 1);
  const unknown = fixture.model.transition(pending, { type: 'BEGIN_EXPORT', expectedRevision: 1,
    keyId: uuid(999), exportId: uuid(1001), descriptorVersion: 1, descriptorSha256: digest(1001) });
  expect(unknown).toEqual({ ok: false, code: 'C07_INVALID_TRANSITION' });
  expect(calls).toBe(2);
});

test('snapshot recovery preserves pending work, validates anchors, and accepts only self-consistency', () => {
  const fixture = createFixture();
  let state = register(fixture.model, fixture.state, 1);
  state = beginExport(fixture.model, state, 1, 1);
  const pendingSnapshot = snapshot(fixture.model, state);
  const restored = fixture.model.restoreSnapshot(JSON.parse(JSON.stringify(pendingSnapshot)), {
    expectedModelId: fixture.modelId, expectedRevision: state.revision
  });
  expect(restored.ok).toBe(true);
  expect(restored.state.keys[0].role).toBe('pending');
  expect(restored.state.exports[0].status).toBe('pending');
  expect(fixture.model.projectPublic(restored.state).snapshot).toEqual(pendingSnapshot);
  expect(fixture.model.restoreSnapshot(pendingSnapshot, { expectedModelId: uuid(2),
    expectedRevision: state.revision })).toEqual({ ok: false, code: 'C07_BINDING_MISMATCH' });
  expect(fixture.model.restoreSnapshot(pendingSnapshot, { expectedModelId: fixture.modelId,
    expectedRevision: state.revision + 1 })).toEqual({ ok: false, code: 'C07_REVISION_MISMATCH' });
  expect(fixture.model.restoreSnapshot(pendingSnapshot, { expectedModelId: fixture.modelId,
    expectedRevision: -1 })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });

  const oldState = state;
  const leftFork = run(fixture.model, oldState, { type: 'CANCEL_CANDIDATE', expectedRevision: oldState.revision,
    keyId: uuid(101) });
  const rightFork = run(fixture.model, oldState, { type: 'REPORT_LOST', expectedRevision: oldState.revision,
    keyId: uuid(101) });
  expect(leftFork.revision).toBe(rightFork.revision);
  expect(leftFork.keys[0].reason).toBe('cancelled-pending');
  expect(rightFork.keys[0].reason).toBe('reported-lost');
  expect(fixture.model.projectPublic(oldState).ok).toBe(true);
});

test('a second factory brands detached recovery metadata and resumes pending publication without retaining input', () => {
  const first = makeActiveModel();
  let pending = register(first.model, first.state, 2);
  pending = beginExport(first.model, pending, 2, 2);
  const pendingSnapshot = snapshot(first.model, pending);
  const serializedSnapshot = JSON.stringify(pendingSnapshot);
  const detachedInput = JSON.parse(serializedSnapshot);
  const secondModel = createKeyLifecycleModel({ assertAuthority: () => true });

  expect(secondModel.transition(first.state, { type: 'REPORT_LOST', expectedRevision: first.state.revision,
    keyId: uuid(101) })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(secondModel.projectPublic(first.state)).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  const restored = secondModel.restoreSnapshot(detachedInput, {
    expectedModelId: first.modelId, expectedRevision: pending.revision
  });
  expect(restored.ok).toBe(true);
  expect(restored.state.keys.map(key => key.role)).toEqual(['active', 'pending']);
  expect(restored.state.exports.map(item => item.status)).toEqual(['acknowledged', 'pending']);
  expect(first.model.projectPublic(restored.state)).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  const detachedProjection = secondModel.projectPublic(restored.state).snapshot;

  detachedInput.keys[0].role = 'retired';
  detachedInput.keys[0].reason = 'reported-lost';
  detachedInput.keys[1].role = 'active';
  detachedInput.exports[1].status = 'acknowledged';
  expect(secondModel.projectPublic(restored.state).snapshot).toEqual(detachedProjection);

  let resumed = publish(secondModel, restored.state, 2);
  resumed = acknowledge(secondModel, resumed, 2);
  resumed = activate(secondModel, resumed, 2);
  expect(resumed.keys.map(key => key.role)).toEqual(['decrypt-only', 'active']);
  expect(resumed.exports.map(item => item.status)).toEqual(['acknowledged', 'acknowledged']);
  expect(resumed.runtimeEnabled).toBe(false);
});

test('snapshot validation enforces schema, roles, identity, generations, bounds, and revision overflow', () => {
  const fixture = createFixture();
  const base = snapshot(fixture.model, fixture.state);
  const restore = candidate => fixture.model.restoreSnapshot(candidate, {
    expectedModelId: fixture.modelId, expectedRevision: candidate.revision
  });
  expect(restore({ ...base, schemaVersion: 2 })).toEqual({ ok: false, code: 'C07_VERSION_UNSUPPORTED' });
  expect(restore({ ...base, schemaVersion: 0 })).toEqual({ ok: false, code: 'C07_VERSION_UNSUPPORTED' });
  expect(restore({ ...base, runtimeEnabled: true })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(restore({ ...base, keys: [{ keyId: uuid(101), fingerprint: digest(101), generation: 2,
    role: 'pending', reason: null }] })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(restore({ ...base, exports: [{ modelId: fixture.modelId, purpose: PURPOSE, keyId: uuid(101),
    fingerprint: digest(101), keyGeneration: 1, exportId: uuid(1001), exportGeneration: 1,
    descriptorVersion: 1, descriptorSha256: digest(1001), status: 'pending' }] }))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(restore({ ...base, keys: new Array(129) })).toEqual({ ok: false, code: 'C07_LIMIT_EXCEEDED' });
  expect(restore({ ...base, exports: new Array(513) })).toEqual({ ok: false, code: 'C07_LIMIT_EXCEEDED' });

  let state = fixture.state;
  for (let index = 1; index <= 128; index++) {
    state = register(fixture.model, state, index);
    state = run(fixture.model, state, { type: 'CANCEL_CANDIDATE', expectedRevision: state.revision,
      keyId: uuid(100 + index) });
  }
  expect(state.keys).toHaveLength(128);
  failed(fixture.model, state, { type: 'REGISTER_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(500), fingerprint: digest(500) }, 'C07_LIMIT_EXCEEDED');

  let exportsState = register(fixture.model, fixture.state, 200);
  for (let index = 1; index <= 512; index++) {
    exportsState = beginExport(fixture.model, exportsState, 200, index);
  }
  expect(exportsState.exports).toHaveLength(512);
  failed(fixture.model, exportsState, { type: 'BEGIN_EXPORT', expectedRevision: exportsState.revision,
    keyId: uuid(300), exportId: uuid(2000), descriptorVersion: 1, descriptorSha256: digest(2000) }, 'C07_LIMIT_EXCEEDED');
  failed(fixture.model, exportsState, { type: 'BEGIN_EXPORT', expectedRevision: exportsState.revision,
    keyId: uuid(300), exportId: uuid(1001), descriptorVersion: 1, descriptorSha256: digest(1001) }, 'C07_INVALID_TRANSITION');
  const fullExportState = register(fixture.model, fixture.state, 201);
  let atLimit = fullExportState;
  for (let index = 1; index <= 512; index++) atLimit = beginExport(fixture.model, atLimit, 201, index + 1000);
  failed(fixture.model, atLimit, { type: 'BEGIN_EXPORT', expectedRevision: atLimit.revision,
    keyId: uuid(301), exportId: uuid(9000), descriptorVersion: 1, descriptorSha256: digest(9000) },
  'C07_LIMIT_EXCEEDED');
  expect(atLimit.exports).toHaveLength(512);

  const maxRevisionSnapshot = { ...base, revision: Number.MAX_SAFE_INTEGER };
  const maxRevisionState = fixture.model.restoreSnapshot(maxRevisionSnapshot, {
    expectedModelId: fixture.modelId, expectedRevision: Number.MAX_SAFE_INTEGER
  }).state;
  failed(fixture.model, maxRevisionState, { type: 'REGISTER_CANDIDATE',
    expectedRevision: Number.MAX_SAFE_INTEGER, keyId: uuid(900), fingerprint: digest(900) },
  'C07_LIMIT_EXCEEDED');
});

test('factory, initial options, foreign states, and structural commands fail with fixed codes', () => {
  expect(() => createKeyLifecycleModel())
    .toThrow(expect.objectContaining({ code: 'C07_INVALID_INPUT', message: 'C07_INVALID_INPUT' }));
  const fixture = createFixture();
  expect(fixture.model.initialState({ modelId: 'bad' })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(fixture.model.initialState({ modelId: fixture.modelId, extra: true }))
    .toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  const other = createFixture();
  expect(fixture.model.projectPublic(other.state)).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(fixture.model.transition({}, {}, undefined)).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  expect(fixture.model.projectPublic({ ...fixture.state })).toEqual({ ok: false, code: 'C07_INVALID_INPUT' });
  const invalid = [
    { type: 'UNKNOWN', expectedRevision: 0 },
    { type: 'REGISTER_CANDIDATE', expectedRevision: -1, keyId: uuid(101), fingerprint: digest(101) },
    { type: 'REGISTER_CANDIDATE', expectedRevision: 0, keyId: uuid(101), fingerprint: digest(101), extra: 'x' },
    { type: 'ENABLE_SCHEDULE', expectedRevision: 0, extra: false }
  ];
  for (const command of invalid) expect(fixture.model.transition(fixture.state, command)).toEqual({
    ok: false, code: 'C07_INVALID_INPUT'
  });
});
