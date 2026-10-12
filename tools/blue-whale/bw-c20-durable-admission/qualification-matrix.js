'use strict';

const fs = require('fs');
const path = require('path');
const { runChildWorkerInstrumented } = require('./qualification-worker');
const { splitReusedResult } = require('./qualification-analysis-result');

const FIXED_MUTATION_COHORT = Object.freeze({ care: 4, observations: 4 });

function validateMatrixOptions({ scales, engines, repeats, simulated }) {
  if (!Array.isArray(scales) || !scales.length || new Set(scales).size !== scales.length ||
      scales.some(scale => ![16, 128, 512, 2048].includes(scale))) throw new Error('Unsupported unique generated history scales');
  if (!Array.isArray(engines) || !engines.length || new Set(engines).size !== engines.length ||
      engines.some(engine => !['restic', 'borg'].includes(engine))) throw new Error('Unsupported native engine scope');
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 2) throw new Error('Bounded qualification repeats must be one or two');
  return !simulated && [...scales].sort((a, b) => a - b).join(',') === '128,512,2048' &&
    [...engines].sort().join(',') === 'borg,restic' && repeats === 2;
}

function planQualificationMatrix({
  scales = [128, 512, 2048],
  engines = ['restic', 'borg'],
  repeats = 2,
  toolsDir,
  simulated = false,
  traceMode = 'classic'
} = {}) {
  const specs = [];
  for (const scale of scales) {
    for (const workload of ['fixed-change', 'idle']) {
      for (let repeat = 1; repeat <= repeats; repeat++) {
        specs.push({
          trialId: `trial-${specs.length}`,
          workload,
          repeat,
          runnerOptions: {
            scale,
            cuts: 2,
            engines,
            toolsDir,
            simulated,
            traceMode,
            noChange: workload === 'idle',
            qualificationHistory: true,
            fixedMutationCohort: FIXED_MUTATION_COHORT
          }
        });
      }
    }
  }

  const groups = [];
  for (const scale of scales) {
    for (const workload of ['fixed-change', 'idle']) {
      const groupCases = specs.filter(s => s.runnerOptions.scale === scale && s.workload === workload);
      groups.push({
        groupId: `group-${scale}-${workload}`,
        scale,
        workload,
        cases: groupCases
      });
    }
  }

  return {
    specs,
    groups,
    totalFreshCases: specs.length,
    totalReusedGroups: groups.length,
    totalTrials: specs.length * 2
  };
}

async function runQualificationMatrix({
  scratchRoot,
  toolsDir,
  scales = [128, 512, 2048],
  engines = ['restic', 'borg'],
  repeats = 2,
  simulated = false,
  traceMode = 'classic'
}) {
  const qualifyingResearchScope = validateMatrixOptions({ scales, engines, repeats, simulated });
  if (!path.isAbsolute(scratchRoot || '')) throw new Error('Absolute fresh matrix root required');
  // Exclusive creation: no existing directory, file, symlink or abandoned evidence is adopted.
  fs.mkdirSync(scratchRoot, { mode: 0o700 });
  const started = process.hrtime.bigint();
  const parentCpu = process.cpuUsage();

  const plan = planQualificationMatrix({ scales, engines, repeats, toolsDir, simulated, traceMode });
  const { specs, groups } = plan;

  const trials = [];
  const nativeWriterMeasurements = [];
  for (const scale of scales) {
    nativeWriterMeasurements.push({
      scale,
      result: await runChildWorkerInstrumented({
        scratchRoot: path.join(scratchRoot, `native-writers-${scale}`),
        traceMode,
        timeoutMs: 240000,
        config: { kind: 'native-workflows', scale }
      })
    });
  }

  // 12 fresh process runs
  for (const spec of specs) {
    const root = path.join(scratchRoot, `fresh-${spec.trialId}`);
    const result = await runChildWorkerInstrumented({
      scratchRoot: root,
      traceMode,
      timeoutMs: 900000,
      config: { kind: 'execute-scale-cuts', runnerOptions: spec.runnerOptions }
    });
    trials.push({
      scale: spec.runnerOptions.scale,
      condition: 'fresh-process',
      workload: spec.workload,
      repeat: spec.repeat,
      trialId: spec.trialId,
      result
    });
  }

  // 6 reused process groups (one per scale + workload, 2 repeats each in ONE reused Node process)
  for (const group of groups) {
    const batchRoot = path.join(scratchRoot, `reused-${group.scale}-${group.workload}`);
    const batch = await runChildWorkerInstrumented({
      scratchRoot: batchRoot,
      traceMode,
      timeoutMs: 900000 * group.cases.length,
      config: { kind: 'execute-scale-cuts-batch', runnerCases: group.cases }
    });
    trials.push(...splitReusedResult(batch, group.groupId));
  }

  const cpu = process.cpuUsage(parentCpu);
  return {
    qualifyingResearchScope,
    trials,
    nativeWriterMeasurements,
    fixedMutationCohort: FIXED_MUTATION_COHORT,
    parentEnvelope: {
      elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000,
      cumulativeMaxRssKb: process.resourceUsage().maxRSS,
      scope: 'Driver, calibration, trace parsing and serialization; distinct from worker/native envelopes'
    },
    runtimeScope: 'Controlled classic I/O when selected; fresh Node versus reused Node, not kernel cache eviction',
    namespaceChildCpuRss: 'NOT_MEASURED',
    physicalSourceIo: 'NOT_MEASURED',
    defaultRuntimeIo: 'NOT_MEASURED'
  };
}

module.exports = {
  runQualificationMatrix,
  validateMatrixOptions,
  planQualificationMatrix,
  FIXED_MUTATION_COHORT
};
