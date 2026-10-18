'use strict';

const {
  computeCumulativeProgressPct
} = require('./report-work-pipeline');

function reportProgressKey(terrariumId, reportId) {
  if (reportId) return `${terrariumId}:${reportId}`;
  return String(terrariumId);
}

function getReportProgress(activeReportProgress, dateFactory, terrariumId, reportId) {
  const keyWithId = reportProgressKey(terrariumId, reportId);
  const keyGeneral = reportProgressKey(terrariumId);
  const record = activeReportProgress.get(keyWithId) || activeReportProgress.get(keyGeneral);
  if (!record) return { status: 'idle' };
  const now = dateFactory().getTime();
  return {
    status: 'generating',
    step: record.step,
    total_steps: record.total_steps,
    action: record.action,
    stage: record.stage,
    pct: record.pct,
    completed_units: record.completed_units ?? null,
    total_units: record.total_units ?? null,
    unit: record.unit ?? null,
    elapsed_ms: Math.max(0, now - record.started_at)
  };
}

function getReportProgressExact(activeReportProgress, dateFactory, terrariumId, reportId) {
  if (typeof reportId !== 'string' || !reportId.trim()) return { status: 'idle' };
  const record = activeReportProgress.get(reportProgressKey(terrariumId, reportId));
  if (!record) return { status: 'idle' };
  const now = dateFactory().getTime();
  return {
    status: 'generating',
    step: record.step,
    total_steps: record.total_steps,
    action: record.action,
    stage: record.stage,
    pct: record.pct,
    completed_units: record.completed_units ?? null,
    total_units: record.total_units ?? null,
    unit: record.unit ?? null,
    elapsed_ms: Math.max(0, now - record.started_at)
  };
}

function createDumpProgressHandler({
  reportId,
  structured,
  progressKey,
  fallbackKey,
  startedAt,
  activeReportProgress,
  ledger: initialLedger = null
}) {
  if (!reportId) return null;
  const defaultTotalSteps = structured ? 4 : 5;
  let currentPct = 0;
  let ledger = initialLedger;

  const handler = (step, action, pct, totalSteps, stageWork) => {
    const isObject = Boolean(totalSteps && typeof totalSteps === 'object');
    const work = isObject ? totalSteps : stageWork;
    const finalTotalSteps = typeof totalSteps === 'number' ? totalSteps : defaultTotalSteps;
    const isStaged = Boolean(work && typeof work === 'object');

    if (work?.ledger) {
      ledger = work.ledger;
    }

    let resolvedPct;
    let completedUnits = isStaged && work.completed_units != null ? work.completed_units : null;
    let totalUnits = isStaged && work.total_units != null ? work.total_units : null;
    let unit = isStaged && work.unit ? work.unit : null;
    const stage = isStaged && work.stage ? work.stage : null;

    if (structured && ledger) {
      if (!ledger.sealed || stage === 'acquisition') {
        if (typeof completedUnits === 'number') {
          ledger.recordAcquisitionRows(completedUnits);
        }
        resolvedPct = 0;
        completedUnits = ledger.stageCompletedUnits('acquisition');
        totalUnits = null;
        unit = 'history_rows';
      } else {
        resolvedPct = ledger.pct;
        completedUnits = ledger.stageCompletedUnits(stage);
        totalUnits = ledger.stageTotalUnits(stage);
        unit = ledger.stageUnit(stage);
      }
      currentPct = resolvedPct;
    } else if (structured) {
      const explicit = (typeof pct === 'number' && Number.isFinite(pct))
        ? pct
        : (work && typeof work.pct === 'number' && Number.isFinite(work.pct) ? work.pct : null);
      currentPct = computeCumulativeProgressPct({
        currentPct,
        stage,
        completedUnits,
        totalUnits,
        explicitPct: explicit
      });
      resolvedPct = currentPct;
    } else {
      resolvedPct = isStaged ? null : pct;
    }

    const entry = {
      step,
      total_steps: finalTotalSteps,
      action,
      pct: resolvedPct,
      started_at: startedAt,
      ...(isStaged || (structured && ledger) ? {
        stage,
        completed_units: completedUnits,
        total_units: totalUnits,
        unit
      } : {}),
      ledger,
      setProgress: handler
    };
    activeReportProgress.set(progressKey, entry);
    if (!structured) activeReportProgress.set(fallbackKey, entry);
  };
  return handler;
}

async function stepRecordProgress(setProgress, structured, inclusions, yieldEventLoop) {
  if (!setProgress) return;
  if (structured) {
    setProgress(3, 'Preparing saved records', 85, 4, {
      stage: 'records',
      completed_units: 0,
      total_units: 11,
      unit: 'sections'
    });
    if (typeof yieldEventLoop === 'function') await yieldEventLoop();
  } else {
    setProgress(inclusions.includeSensors ? 5 : 1, 'Compiling enclosure records and formatting final Data Report…', inclusions.includeSensors ? 90 : 50, 5);
    if (typeof yieldEventLoop === 'function') await yieldEventLoop();
  }
}

async function stepFormattingProgress(setProgress, structured, inclusions, yieldEventLoop) {
  if (!setProgress) return;
  if (structured) {
    setProgress(4, 'Formatting report', 93, 4, { stage: 'formatting', completed_units: 0, total_units: 1, unit: null });
    if (typeof yieldEventLoop === 'function') await yieldEventLoop();
  } else {
    setProgress(inclusions.includeSensors ? 5 : 2, 'Formatting final Data Report Markdown…', 100, inclusions.includeSensors ? 5 : 2);
  }
}

async function stepSavingProgress(setProgress, structured, completed = false, yieldEventLoop) {
  if (!setProgress || !structured) return;
  const units = completed ? 1 : 0;
  setProgress(4, completed ? 'Report saved' : 'Saving report', completed ? 100 : 97, 4, {
    stage: 'saving',
    completed_units: units,
    total_units: 1,
    unit: 'report'
  });
  if (typeof yieldEventLoop === 'function') await yieldEventLoop();
}

module.exports = {
  reportProgressKey,
  getReportProgress,
  getReportProgressExact,
  createDumpProgressHandler,
  stepRecordProgress,
  stepFormattingProgress,
  stepSavingProgress
};
