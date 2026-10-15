'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { computeCutSha256 } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-cut');
const runner = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-control-runner');

async function runComparisonNegatives({
  runProcessComparison, recordRef, trustedPin, terrariumId, cuts,
  participants, expectedParticipants, expectedDirectories, toolsDir,
  forgedOutput, defaultCollector, third, p2Identity, p3Identity
}) {
  let keyArtifactReads = 0;
  let engineGateEntries = 0;
  const realOpen = fs.openSync;
  const openSpy = (file, ...args) => {
    if (typeof file === 'string' && file.includes('/keys/')) keyArtifactReads += 1;
    return realOpen(file, ...args);
  };
  fs.openSync = openSpy;
  const realToolsGate = runner.validateRunnerTools;
  runner.validateRunnerTools = (...args) => {
    engineGateEntries += 1;
    return realToolsGate(...args);
  };

  const recordedReasons = new Set();
  const expectRefusal = async (options, expectedCode, expectedReason) => {
    let error;
    try {
      await runProcessComparison(options);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, 'Comparison unexpectedly succeeded');
    assert.equal(error.code, expectedCode);
    assert.equal(error.reason, expectedReason);
    assert.equal(fs.existsSync(forgedOutput), false);
    recordedReasons.add(error.reason);
  };

  try {
    // 1. Forged tip version
    const forgedTip = {
      ...third.phase3IdleReceipt,
      weightUnitPreferenceTip: { ...third.phase3IdleReceipt.weightUnitPreferenceTip, preferenceVersion: '9999' }
    };
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: [participants[0], participants[1], { ...participants[2], idleReceipt: forgedTip }],
      expectedParticipantIdentities: expectedParticipants, expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'OFFLINE_COMPARISON_REFUSED', 'V11_P3_IDLE_PROOF_MISMATCH');

    // 2. Legacy receipt format with v11 proof
    const legacyReceipt = { ...third.phase3IdleReceipt, format: 'bw-c20-v10-p3-idle-receipt' };
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: [participants[0], participants[1], { ...participants[2], idleReceipt: legacyReceipt, idleCandidate: third.phase3IdleCandidate }],
      expectedParticipantIdentities: expectedParticipants, expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'OFFLINE_COMPARISON_REFUSED', 'V11_P3_IDLE_PROOF_MISMATCH');

    // 3. Missing idle candidate
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: [participants[0], participants[1], { ...participants[2], idleReceipt: third.phase3IdleReceipt, idleCandidate: null }],
      expectedParticipantIdentities: expectedParticipants, expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'OFFLINE_COMPARISON_REFUSED', 'V11_P3_IDLE_PROOF_MISMATCH');

    // 4. Re-framed candidate with tampered new_objects[0].size and recomputed cut SHA
    const tamperedSizeCandidate = {
      ...third.phase3IdleCandidate,
      new_objects: [{ ...third.phase3IdleCandidate.new_objects[0], size: 0 }]
    };
    delete tamperedSizeCandidate.sha256;
    const recomputedSizeSha = computeCutSha256(tamperedSizeCandidate);
    tamperedSizeCandidate.sha256 = recomputedSizeSha;
    const receiptWithRecomputedSize = {
      ...third.phase3IdleReceipt,
      candidateCutSha256: recomputedSizeSha
    };
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: [participants[0], participants[1], { ...participants[2], idleReceipt: receiptWithRecomputedSize, idleCandidate: tamperedSizeCandidate }],
      expectedParticipantIdentities: expectedParticipants, expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'OFFLINE_COMPARISON_REFUSED', 'V11_P3_IDLE_PROOF_MISMATCH');

    // 5. Re-framed candidate with tampered parent.descriptor and recomputed cut SHA
    const tamperedParentDescCandidate = {
      ...third.phase3IdleCandidate,
      parent: {
        ...third.phase3IdleCandidate.parent,
        descriptor: { ...third.phase3IdleCandidate.parent.descriptor, size: 0 }
      }
    };
    delete tamperedParentDescCandidate.sha256;
    const recomputedParentDescSha = computeCutSha256(tamperedParentDescCandidate);
    tamperedParentDescCandidate.sha256 = recomputedParentDescSha;
    const receiptWithRecomputedParentDesc = {
      ...third.phase3IdleReceipt,
      candidateCutSha256: recomputedParentDescSha
    };
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: [participants[0], participants[1], { ...participants[2], idleReceipt: receiptWithRecomputedParentDesc, idleCandidate: tamperedParentDescCandidate }],
      expectedParticipantIdentities: expectedParticipants, expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'OFFLINE_COMPARISON_REFUSED', 'V11_P3_IDLE_PROOF_MISMATCH');

    // 6. Stale-start live-PID with legacy receipt label (bypasses verifyParticipantExits knownDeadOwner, caught by strict death)
    const currentBoot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const staleTicksLiveExpected = [
      expectedParticipants[0],
      expectedParticipants[1],
      { role: 'P3', identity: { pid: process.pid, bootId: currentBoot, startTicks: '1' } }
    ];
    const staleTicksLiveParticipants = [
      participants[0],
      participants[1],
      { role: 'P3', identity: { pid: process.pid, bootId: currentBoot, startTicks: '1' }, exitCode: 0,
        idleReceipt: {
          ...third.phase3IdleReceipt,
          format: 'bw-c20-v10-p3-idle-receipt',
          processIdentity: { pid: process.pid, bootId: currentBoot, startTicks: '1' }
        },
        idleCandidate: third.phase3IdleCandidate }
    ];
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: staleTicksLiveParticipants, expectedParticipantIdentities: staleTicksLiveExpected,
      expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'OFFLINE_COMPARISON_REFUSED', 'PARTICIPANT_ALIVE_OR_UNVERIFIABLE');

    // 7. Wrong boot ID matching expected identity
    const wrongBootExpected = [
      expectedParticipants[0],
      expectedParticipants[1],
      { role: 'P3', identity: { ...third.phase3ProcessIdentity, bootId: '00000000-0000-4000-8000-000000000000' } }
    ];
    const wrongBootParticipants = [
      participants[0],
      participants[1],
      { role: 'P3', identity: { ...third.phase3ProcessIdentity, bootId: '00000000-0000-4000-8000-000000000000' }, exitCode: 0,
        idleReceipt: {
          ...third.phase3IdleReceipt,
          processIdentity: { ...third.phase3ProcessIdentity, bootId: '00000000-0000-4000-8000-000000000000' }
        },
        idleCandidate: third.phase3IdleCandidate }
    ];
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: wrongBootParticipants, expectedParticipantIdentities: wrongBootExpected,
      expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'COMPARISON_BINDING_REFUSED', 'PARTICIPANT_ALIVE_OR_UNVERIFIABLE');

    // 8. Duplicate participant role
    await expectRefusal({
      recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
      participantExits: [participants[0], participants[0], participants[2]],
      expectedParticipantIdentities: expectedParticipants, expectedDirectories, toolsDir, outputRoot: forgedOutput
    }, 'COMPARISON_BINDING_REFUSED', 'PARTICIPANT_RECEIPT_INVALID');

    // 9. Staging descriptor file substitution
    const cut3DescFile = path.join(expectedDirectories.stagingRoot, 'cut-3', 'descriptors', 'descriptor-3.json');
    const origDesc = fs.readFileSync(cut3DescFile);
    const substitutedObj = { ...JSON.parse(origDesc.toString('utf8')), ordinal: '2' };
    fs.writeFileSync(cut3DescFile, JSON.stringify(substitutedObj, null, 2) + '\n');
    try {
      await expectRefusal({
        recordRef, trustedPin, expectedTerrariumId: terrariumId, expectedCuts: cuts,
        participantExits: participants, expectedParticipantIdentities: expectedParticipants,
        expectedDirectories, toolsDir, outputRoot: forgedOutput
      }, 'OFFLINE_COMPARISON_REFUSED', 'V11_P3_IDLE_PROOF_MISMATCH');
    } finally {
      fs.writeFileSync(cut3DescFile, origDesc);
    }
  } finally {
    fs.openSync = realOpen;
    runner.validateRunnerTools = realToolsGate;
  }

  assert.equal(keyArtifactReads, 0);
  assert.equal(engineGateEntries, 0);

  defaultCollector.recordPreKeyNegatives({
    keyArtifactReads: 0,
    engineGateEntries: 0,
    engineLaunches: 0,
    outputDirectoryCreated: false,
    refusalReasons: [...recordedReasons]
  });
}

module.exports = { runComparisonNegatives };
