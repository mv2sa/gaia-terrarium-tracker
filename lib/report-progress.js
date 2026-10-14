'use strict';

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
  activeReportProgress
}) {
  if (!reportId) return null;
  const defaultTotalSteps = structured ? 4 : 5;
  return (step, action, pct, totalSteps, stageWork) => {
    const isObject = Boolean(totalSteps && typeof totalSteps === 'object');
    const work = isObject ? totalSteps : stageWork;
    const finalTotalSteps = typeof totalSteps === 'number' ? totalSteps : defaultTotalSteps;
    const isStaged = Boolean(work && typeof work === 'object');
    const entry = {
      step,
      total_steps: finalTotalSteps,
      action,
      pct: isStaged ? null : pct,
      started_at: startedAt,
      ...(isStaged ? {
        stage: work.stage || null,
        completed_units: work.completed_units != null ? work.completed_units : null,
        total_units: work.total_units != null ? work.total_units : null,
        unit: work.unit || null
      } : {})
    };
    activeReportProgress.set(progressKey, entry);
    if (!structured) activeReportProgress.set(fallbackKey, entry);
  };
}

async function stepRecordProgress(setProgress, structured, inclusions, yieldEventLoop) {
  if (!setProgress) return;
  if (structured) {
    setProgress(3, 'Preparing saved records', null, 4, {
      stage: 'records',
      completed_units: 0,
      total_units: 11,
      unit: 'sections'
    });
    await yieldEventLoop();
  } else {
    setProgress(inclusions.includeSensors ? 5 : 1, 'Compiling enclosure records and formatting final Data Report…', inclusions.includeSensors ? 90 : 50, 5);
    await yieldEventLoop();
  }
}

async function stepFormattingProgress(setProgress, structured, inclusions, yieldEventLoop) {
  if (!setProgress) return;
  if (structured) {
    setProgress(4, 'Formatting report', null, 4, { stage: 'formatting', completed_units: 0, total_units: 1, unit: null });
    await yieldEventLoop();
  } else {
    setProgress(inclusions.includeSensors ? 5 : 2, 'Formatting final Data Report Markdown…', 100, inclusions.includeSensors ? 5 : 2);
  }
}

module.exports = {
  reportProgressKey,
  getReportProgress,
  getReportProgressExact,
  createDumpProgressHandler,
  stepRecordProgress,
  stepFormattingProgress
};
