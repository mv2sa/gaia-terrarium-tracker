'use strict';

// Narrow, private validation for the currently registered native replacement
// owner. It observes only the operation state captured by the main authority;
// it cannot mint/reconstruct that state or repair source custody.

const path = require('path');

function assertPreferenceOwnerPhase({ cap, state, records, resolveBound, runtime,
  sha256Hex, canonicalJson, readStable, policy } = {}) {
  if (!state || state.cap !== cap || !state.pending || !state.pending.value) {
    throw records.mismatch('PREFERENCE_OPERATION_NOT_OWNED');
  }
  state.protocol.assertPreferenceOperationBoundary(cap, `session-${state.pending.value.phase}`);
  const position = records.PHASES.indexOf(state.pending.value.phase);
  if (position < records.PHASES.indexOf('RENAMED')) {
    resolveBound(state.binding, { mode: 'live' });
    return true;
  }
  if (position < records.PHASES.indexOf('NATIVE_DURABLE') || !state.renamed || !state.preparedBytes ||
      !state.pending.value.prepared || state.pending.value.prepared.objectHash !== sha256Hex(state.preparedBytes) ||
      !Buffer.from(state.pending.value.prepared.bytesBase64, 'base64').equals(state.preparedBytes)) {
    throw records.mismatch('PREFERENCE_OWNER_PHASE_UNPROVEN', state.pending.value.phase);
  }
  const pair = state.predecessor.allocation;
  const expectedLinks = position >= records.PHASES.indexOf('CATALOGUED') ? 2 : 1;
  const custody = runtime(state.inst, state.binding.costs.preference).custody;
  const source = custody.assertPrivateFile(pair.sourcePath, expectedLinks);
  if (String(source.dev) !== state.renamed.dev || String(source.ino) !== state.renamed.ino) {
    throw records.mismatch('PREFERENCE_OWNER_SOURCE_IDENTITY');
  }
  const parent = custody.parentAllocation(path.dirname(pair.sourcePath));
  if (canonicalJson(parent) !== canonicalJson(state.predecessor.parentAllocation)) {
    throw records.mismatch('PREFERENCE_OWNER_PARENT_IDENTITY');
  }
  const retained = custody.assertPrivateFile(pair.retainedPath, 1);
  if (String(retained.dev) !== pair.dev || String(retained.ino) !== pair.ino ||
      !custody.readAnchorBytes(pair, 1).equals(state.preimageBytes)) {
    throw records.mismatch('PREFERENCE_OWNER_PREDECESSOR_IDENTITY');
  }
  const bytes = readStable(pair.sourcePath, { dev: state.renamed.dev, ino: state.renamed.ino });
  if (!bytes.equals(state.preparedBytes)) throw records.mismatch('PREFERENCE_OWNER_POSTIMAGE');
  if (state.binding?.weightPreferenceEnabled) {
    require('./pilot-weight-preference-policy').assertNativeWeightPreferenceBytes(bytes);
  } else {
    policy.assertNativePreferenceBytes(bytes);
  }
  return true;
}

module.exports = { assertPreferenceOwnerPhase };
