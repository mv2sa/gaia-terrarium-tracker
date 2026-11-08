'use strict';

const { createKeyLifecycleModel } = require('../../lib/backup-key-lifecycle-model');
const PURPOSE = 'portable-backup';

function uuid(number) {
  return `00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`;
}

function digest(number) { return number.toString(16).padStart(64, '0'); }

function createFixture(authority = () => true) {
  const model = createKeyLifecycleModel({ assertAuthority: authority });
  const modelId = uuid(1);
  const created = model.initialState({ modelId });
  if (!created.ok) throw new Error('fixture initialization failed');
  return { model, modelId, state: created.state };
}

function run(model, state, command, context) {
  const result = model.transition(state, command, context);
  if (!result.ok) throw new Error(`fixture transition failed: ${result.code}`);
  return result.state;
}

function register(model, state, number, context) {
  return run(model, state, { type: 'REGISTER_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(100 + number), fingerprint: digest(100 + number) }, context);
}

function beginExport(model, state, keyNumber, exportNumber, context) {
  return run(model, state, { type: 'BEGIN_EXPORT', expectedRevision: state.revision,
    keyId: uuid(100 + keyNumber), exportId: uuid(1000 + exportNumber),
    descriptorVersion: 1 + exportNumber, descriptorSha256: digest(1000 + exportNumber) }, context);
}

function currentBinding(state, exportId) {
  const item = state.exports.find(entry => entry.exportId === exportId);
  return {
    modelId: item.modelId, purpose: item.purpose, keyId: item.keyId,
    fingerprint: item.fingerprint, keyGeneration: item.keyGeneration,
    exportId: item.exportId, exportGeneration: item.exportGeneration,
    descriptorVersion: item.descriptorVersion, descriptorSha256: item.descriptorSha256
  };
}

function publish(model, state, exportNumber, context) {
  return run(model, state, { type: 'EXPORT_PUBLISHED', expectedRevision: state.revision,
    binding: currentBinding(state, uuid(1000 + exportNumber)) }, context);
}

function acknowledge(model, state, exportNumber, context) {
  return run(model, state, { type: 'ACK_EXPORT', expectedRevision: state.revision,
    binding: currentBinding(state, uuid(1000 + exportNumber)) }, context);
}

function activate(model, state, keyNumber, context) {
  return run(model, state, { type: 'ACTIVATE_CANDIDATE', expectedRevision: state.revision,
    keyId: uuid(100 + keyNumber) }, context);
}

function makeActiveModel() {
  const fixture = createFixture();
  let state = register(fixture.model, fixture.state, 1);
  state = beginExport(fixture.model, state, 1, 1);
  state = publish(fixture.model, state, 1);
  state = acknowledge(fixture.model, state, 1);
  state = activate(fixture.model, state, 1);
  return { ...fixture, state };
}

module.exports = {
  PURPOSE,
  uuid,
  digest,
  createFixture,
  run,
  register,
  beginExport,
  currentBinding,
  publish,
  acknowledge,
  activate,
  makeActiveModel
};
