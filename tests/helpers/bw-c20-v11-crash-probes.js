'use strict';

const assert = require('assert/strict');
const component = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const evidence = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-evidence');
const { sha256Hex } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector');

async function runCrashProbes({ observer, config, first, point }) {
  const frozen = evidence.completeProcessSnapshot(config);
  const rows = [];
  const preseal = point === 'complete_preseal';
  const expectedRead = preseal
    ? { code: 'CARE_PREFERENCE_RECORD_REFUSED', reason: 'PUBLICATION_TIP_AHEAD_OF_SEALED_CUT' }
    : { code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' };
  const expectedCold = preseal ? expectedRead
    : { code: 'CARE_CUSTODY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' };
  const read = () => component.readAuthenticatedComponentState({ authority: observer,
    expectedTerrariumId: config.terrariumId });
  if (point === 'before_reservation') {
    assert.ok(read());
    const after = evidence.completeProcessSnapshot(config);
    assert.deepEqual(after, frozen);
    rows.push({ consumer: 'authenticated-state-read', repetition: 1, code: null, reason: 'CLEAN_C1',
      treeSha256AfterProbe: sha256Hex(after) });
    return { frozen, probes: rows };
  }
  const operations = [
    ['authenticated-state-read', read, expectedRead],
    ['cold-bootstrap', () => component.bootstrapCareComponent({ authorityRoot: config.authorityRoot,
      trustedPin: first.trustedPin, expectedTerrariumId: config.terrariumId }), expectedCold]
  ];
  for (let repetition = 1; repetition <= 2; repetition += 1) {
    for (const [consumer, run, expected] of operations) {
      let error;
      try { await run(); } catch (caught) { error = caught; }
      assert.ok(error, `${point}/${consumer} unexpectedly succeeded`);
      assert.equal(error.code, expected.code, `${point}/${consumer} refusal code`);
      assert.equal(error.reason, expected.reason, `${point}/${consumer} refusal reason`);
      const after = evidence.completeProcessSnapshot(config);
      assert.deepEqual(after, frozen, `${point}/${consumer} changed durable residue`);
      rows.push({ consumer, repetition, code: error.code, reason: error.reason,
        treeSha256AfterProbe: sha256Hex(after) });
    }
  }
  return { frozen, probes: rows };
}

module.exports = { runCrashProbes };
