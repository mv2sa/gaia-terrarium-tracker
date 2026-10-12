'use strict';

function bindAnalysisToOutput(workerOutput, analysis) {
  const complete = workerOutput?.status === 'COMPLETE' && analysis?.measurementStatus === 'COMPLETE';
  for (const phase of workerOutput.phases || []) {
    const attr = analysis.phaseAttributions[`${phase.occurrenceIndex}:${phase.phase}`];
    phase.syscall = attr ? { ...attr, roles: complete ? attr.buckets : null,
      status: complete ? attr.status : 'INCOMPLETE', attribution: 'Streaming root-process trace; detached exec children independently measured' }
      : { status: 'INCOMPLETE', roles: null };
  }
  if (workerOutput.meterSnapshot) workerOutput.meterSnapshot.phases = workerOutput.phases;
  return { workflowSuccess: workerOutput.status === 'COMPLETE', success: workerOutput.status === 'COMPLETE',
    measurementStatus: complete ? 'COMPLETE' : 'INCOMPLETE', rootNodeOverall: analysis.rootNodeOverall,
    phaseAttributions: analysis.phaseAttributions, trialSummaries: analysis.trialSummaries,
    sharedGroupEvidence: analysis.sharedGroupEvidence, normalizedTraceStatus: analysis.normalizedTraceStatus,
    workerOutput, defaultRuntime: 'NOT_MEASURED' };
}

function splitReusedResult(batch, groupId) {
  const sharedGroupEvidence = batch.sharedGroupEvidence && { ...batch.sharedGroupEvidence, groupId };
  return batch.workerOutput.cases.map(item => {
    const local = batch.trialSummaries?.[item.trialId];
    if (!local) throw new Error('Reused trial marker context is missing');
    const phases = batch.workerOutput.phases.filter(phase => phase.metadata.trialId === item.trialId);
    return { trialId: item.trialId, scale: item.scaleResult.scale, condition: 'reused-process', workload: item.workload,
      repeat: item.repeat, result: { ...batch, rootNodeOverall: local.rootNodeOverall,
        phaseAttributions: local.phaseAttributions, sharedGroupEvidence,
        groupId, ioScope: local.ioScope,
        processEnvelopeScope: `Shared group ${groupId}; non-additive across trial references`,
        workerOutput: { ...batch.workerOutput, cases: undefined, fixtureDetails: item.fixtureDetails, phases,
          scaleResult: item.scaleResult, meterSnapshot: { ...batch.workerOutput.meterSnapshot, phases,
            calibration: item.scaleResult.metrics.calibrationDetails } } } };
  });
}

module.exports = { bindAnalysisToOutput, splitReusedResult };
