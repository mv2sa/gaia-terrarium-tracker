'use strict';

const {
  computeCumulativeProgressPct
} = require('./report-work-pipeline');

const FAILURE_CODES = Object.freeze(new Set([
  'REPORT_GENERATION_FAILED',
  'REPORT_VALIDATION_FAILED',
  'REPORT_SAVE_FAILED',
  'REPORT_SAVE_TOO_LARGE',
  'RESIDENT_CONTEXT_UNAVAILABLE',
  'RESIDENT_CONTEXT_AMBIGUOUS',
  'DATA_REPORT_RANGE_INVALID',
  'REPORT_SCOPE_REQUIRED',
  'REPORT_SCOPE_UNAVAILABLE',
  'REPORT_RESTORE_BLOCKED',
  'REPORT_GENERATION_IN_PROGRESS',
  'REPORT_GENERATION_BUSY'
]));

function validReportId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function publicationFailureOutcome(error) {
  return error?.code && FAILURE_CODES.has(error.code)
    ? { status: 'failed', code: error.code }
    : { status: 'uncertain' };
}

function parseReportId(query, { allowMissing = true } = {}) {
  if (!query || typeof query !== 'object') {
    if (allowMissing) return { valid: true, reportId: null };
    return { valid: false, reportId: null, error: 'Report identifier is required.' };
  }

  const hasCamel = Object.prototype.hasOwnProperty.call(query, 'reportId');
  const hasSnake = Object.prototype.hasOwnProperty.call(query, 'report_id');

  if (hasCamel && Array.isArray(query.reportId)) {
    return { valid: false, reportId: null, error: 'Report identifier must not be an array.' };
  }
  if (hasSnake && Array.isArray(query.report_id)) {
    return { valid: false, reportId: null, error: 'Report identifier must not be an array.' };
  }

  const valCamel = hasCamel ? query.reportId : undefined;
  const valSnake = hasSnake ? query.report_id : undefined;

  if (valCamel !== undefined && valSnake !== undefined && valCamel !== valSnake) {
    return { valid: false, reportId: null, error: 'Conflicting report identifier aliases provided.' };
  }

  const raw = valCamel !== undefined ? valCamel : valSnake;

  if (raw === undefined || raw === null || raw === '') {
    if (allowMissing) return { valid: true, reportId: null };
    return { valid: false, reportId: null, error: 'Report identifier is required.' };
  }

  if (typeof raw !== 'string') {
    return { valid: false, reportId: null, error: 'Report identifier must be a string.' };
  }

  if (raw !== raw.trim()) {
    return { valid: false, reportId: null, error: 'Report identifier must not contain leading or trailing whitespace.' };
  }

  if (!validReportId(raw)) {
    return { valid: false, reportId: null, error: 'Report identifier is malformed.' };
  }

  return { valid: true, reportId: raw };
}

const MAX_TERMINAL_RECEIPTS_PER_SCOPE = 20;

function recordTerminalReceipt(terminalReceipts, scopeId, reportId, status, code) {
  if (!terminalReceipts || !scopeId || !reportId) return;
  let scopeReceipts = terminalReceipts.get(scopeId);
  if (!scopeReceipts) {
    scopeReceipts = new Map();
    terminalReceipts.set(scopeId, scopeReceipts);
  }
  if (scopeReceipts.has(reportId)) {
    scopeReceipts.delete(reportId);
  } else if (scopeReceipts.size >= MAX_TERMINAL_RECEIPTS_PER_SCOPE) {
    const oldestKey = scopeReceipts.keys().next().value;
    scopeReceipts.delete(oldestKey);
  }
  const safeCode = code && FAILURE_CODES.has(code)
    ? code
    : (status === 'failed' ? 'REPORT_GENERATION_FAILED' : undefined);
  scopeReceipts.set(reportId, {
    status,
    ...(safeCode ? { code: safeCode } : {})
  });
}

function getTerminalReceipt(terminalReceipts, scopeId, reportId) {
  if (!terminalReceipts || !scopeId || !reportId) return null;
  const scopeReceipts = terminalReceipts.get(scopeId);
  return scopeReceipts ? scopeReceipts.get(reportId) || null : null;
}

async function getReportProgressV2({
  activeReportProgress,
  terminalReceipts,
  readLatestReport,
  reportLatestStore,
  dateFactory,
  scope,
  reportId
}) {
  const scopeId = scope?.id;
  const scopeKind = scope?.kind || 'enclosure';
  const resolvedScope = { id: scopeId, kind: scopeKind };

  if (!validReportId(reportId)) {
    return {
      contract_version: 'keeper-report-progress-v2',
      scope: resolvedScope,
      report_id: '',
      status: 'unknown'
    };
  }

  const keyWithId = reportProgressKey(scopeId, reportId);
  const activeRecord = activeReportProgress?.get(keyWithId);
  if (activeRecord) {
    const now = (typeof dateFactory === 'function' ? dateFactory() : new Date()).getTime();
    return {
      contract_version: 'keeper-report-progress-v2',
      scope: resolvedScope,
      report_id: reportId,
      status: 'generating',
      step: activeRecord.step,
      total_steps: activeRecord.total_steps,
      action: activeRecord.action,
      stage: activeRecord.stage,
      pct: typeof activeRecord.pct === 'number' ? Math.min(99, Math.max(0, activeRecord.pct)) : activeRecord.pct,
      completed_units: activeRecord.completed_units ?? null,
      total_units: activeRecord.total_units ?? null,
      unit: activeRecord.unit ?? null,
      cursor_date: activeRecord.cursor_date ?? null,
      elapsed_ms: Math.max(0, now - activeRecord.started_at)
    };
  }

  const terminal = getTerminalReceipt(terminalReceipts, scopeId, reportId);
  if (terminal) {
    return {
      contract_version: 'keeper-report-progress-v2',
      scope: resolvedScope,
      report_id: reportId,
      status: terminal.status,
      ...(terminal.code ? { code: terminal.code } : {})
    };
  }

  const reader = typeof readLatestReport === 'function'
    ? readLatestReport
    : (reportLatestStore && typeof reportLatestStore.read === 'function' ? (s) => reportLatestStore.read(s) : null);

  if (reader) {
    try {
      const savedRecord = await reader(resolvedScope);
      if (savedRecord?.status === 'saved' && savedRecord.report_id === reportId) {
        return {
          contract_version: 'keeper-report-progress-v2',
          scope: resolvedScope,
          report_id: reportId,
          status: 'saved'
        };
      }
    } catch (_) {}
  }

  return {
    contract_version: 'keeper-report-progress-v2',
    scope: resolvedScope,
    report_id: reportId,
    status: 'unknown'
  };
}

function reportProgressKey(terrariumId, reportId) {
  if (reportId) return `${terrariumId}:${reportId}`;
  return String(terrariumId);
}

function getActiveScopeProgressV2({ activeReportProgress, dateFactory, scope }) {
  const direct = activeReportProgress?.get(reportProgressKey(scope.id));
  let record = direct?.scopeId === scope.id ? direct : null;
  if (!record) {
    for (const candidate of activeReportProgress?.values() || []) {
      if (candidate?.scopeId === scope.id) {
        record = candidate;
        break;
      }
    }
  }
  if (!record) return { status: 'idle', report_id: null };
  const now = (typeof dateFactory === 'function' ? dateFactory() : new Date()).getTime();
  return {
    contract_version: 'keeper-report-progress-v2',
    scope: { id: scope.id, kind: scope.kind || 'enclosure' },
    report_id: validReportId(record.reportId) ? record.reportId : null,
    status: 'generating',
    step: record.step, total_steps: record.total_steps, action: record.action, stage: record.stage,
    pct: typeof record.pct === 'number' ? Math.min(99, Math.max(0, record.pct)) : record.pct,
    completed_units: record.completed_units ?? null, total_units: record.total_units ?? null,
    unit: record.unit ?? null, cursor_date: record.cursor_date ?? null,
    elapsed_ms: Math.max(0, now - record.started_at)
  };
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
    pct: typeof record.pct === 'number' ? Math.min(99, Math.max(0, record.pct)) : record.pct,
    completed_units: record.completed_units ?? null,
    total_units: record.total_units ?? null,
    unit: record.unit ?? null,
    cursor_date: record.cursor_date ?? null,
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
    pct: typeof record.pct === 'number' ? Math.min(99, Math.max(0, record.pct)) : record.pct,
    completed_units: record.completed_units ?? null,
    total_units: record.total_units ?? null,
    unit: record.unit ?? null,
    cursor_date: record.cursor_date ?? null,
    elapsed_ms: Math.max(0, now - record.started_at)
  };
}

function mapToVisibleStage(stage) {
  if (stage === 'acquisition') return 'acquisition';
  if (stage === 'calculation') return 'calculation';
  if (stage === 'records' || stage === 'formatting' || stage === 'saving' || stage === 'assembly') {
    return 'assembly';
  }
  return stage;
}

function createDumpProgressHandler({
  reportId,
  structured,
  progressKey,
  fallbackKey,
  startedAt,
  activeReportProgress,
  generationId: requestedGenerationId,
  ledger: initialLedger = null
}) {
  if (!reportId) return null;
  const defaultTotalSteps = structured ? 3 : 5;
  const existingRecord = progressKey ? activeReportProgress?.get(progressKey) : null;
  let ledger = initialLedger || existingRecord?.ledger || null;
  let currentPct = existingRecord?.pct || 0;
  const generationId = requestedGenerationId || existingRecord?.generationId;

  const handler = (step, action, pct, totalSteps, stageWork) => {
    const isObject = Boolean(totalSteps && typeof totalSteps === 'object');
    const work = isObject ? totalSteps : stageWork;
    const isStaged = Boolean(work && typeof work === 'object');

    if (work?.ledger) {
      ledger = work.ledger;
    }

    let completedUnits = isStaged && work.completed_units != null ? work.completed_units : null;
    let totalUnits = isStaged && work.total_units != null ? work.total_units : null;
    let unit = isStaged && work.unit ? work.unit : null;
    const stage = isStaged && work.stage ? work.stage : null;
    const visibleStage = structured ? mapToVisibleStage(stage) : stage;

    let resolvedPct;
    if (structured && ledger) {
      if (!ledger.sealed || stage === 'acquisition') {
        if (typeof completedUnits === 'number') {
          ledger.recordAcquisitionRows(completedUnits);
        }
        const explicit = (typeof pct === 'number' && Number.isFinite(pct))
          ? pct
          : (work && typeof work.pct === 'number' && Number.isFinite(work.pct) ? work.pct : null);
        const acqPct = explicit !== null
          ? Math.max(0, Math.min(80, Math.round(explicit)))
          : currentPct;
        ledger.recordAcquisitionPct(acqPct);
        currentPct = Math.max(currentPct, acqPct);
        resolvedPct = currentPct;
        completedUnits = ledger.stageCompletedUnits('acquisition');
        totalUnits = null;
        unit = 'history_rows';
      } else {
        currentPct = Math.max(currentPct, ledger.pct);
        resolvedPct = currentPct;
        completedUnits = ledger.stageCompletedUnits(visibleStage === 'assembly' ? 'assembly' : stage);
        totalUnits = ledger.stageTotalUnits(visibleStage === 'assembly' ? 'assembly' : stage);
        unit = ledger.stageUnit(visibleStage === 'assembly' ? 'assembly' : stage);
      }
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

    let finalTotalSteps;
    let finalStep;
    if (structured) {
      finalTotalSteps = 3;
      finalStep = visibleStage === 'calculation' ? 2 : (visibleStage === 'assembly' ? 3 : 1);
    } else {
      finalTotalSteps = typeof totalSteps === 'number' ? totalSteps : defaultTotalSteps;
      finalStep = step;
    }

    let cursorDate = null;
    if (isStaged && typeof work.cursor_date === 'string') {
      cursorDate = work.cursor_date;
    }

    const entry = {
      step: finalStep,
      total_steps: finalTotalSteps,
      action,
      pct: resolvedPct,
      started_at: startedAt,
      reportId,
      ...(generationId ? { generationId } : {}),
      ...(isStaged || (structured && ledger) ? {
        stage: visibleStage,
        completed_units: completedUnits,
        total_units: totalUnits,
        unit,
        cursor_date: cursorDate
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
    setProgress(3, 'Preparing saved records', 92, 3, {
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
    setProgress(3, 'Formatting report', 95, 3, { stage: 'formatting', completed_units: 0, total_units: 1, unit: null });
    if (typeof yieldEventLoop === 'function') await yieldEventLoop();
  } else {
    setProgress(inclusions.includeSensors ? 5 : 2, 'Formatting final Data Report Markdown…', 100, inclusions.includeSensors ? 5 : 2);
  }
}

async function stepSavingProgress(setProgress, structured, completed = false, yieldEventLoop) {
  if (!setProgress || !structured) return;
  const units = completed ? 1 : 0;
  setProgress(3, completed ? 'Report saved' : 'Saving report', completed ? 100 : 97, 3, {
    stage: 'saving',
    completed_units: units,
    total_units: 1,
    unit: 'report'
  });
  if (typeof yieldEventLoop === 'function') await yieldEventLoop();
}

function inspectScopeReportDiagnostics({ activeReportProgress, terminalReportReceipts, weeklyReports, getTerrariumPaths, latestReportScope, scopeId }) {
  if (typeof scopeId !== 'string' || !scopeId.trim()) return null;
  let activeGeneration = false;
  for (const entry of activeReportProgress?.values?.() || []) {
    if (entry?.scopeId === scopeId) { activeGeneration = true; break; }
  }
  const receipts = terminalReportReceipts?.get?.(scopeId);
  let latestReceipt = null;
  if (receipts && receipts.size > 0) {
    for (const value of receipts.values()) latestReceipt = value;
  }
  let weeklyFailedWeek = null;
  try {
    const tPaths = getTerrariumPaths(scopeId);
    const scope = latestReportScope(tPaths, scopeId);
    weeklyFailedWeek = weeklyReports?.getFailureForScope?.(scope, scopeId) || null;
  } catch (_) {}
  return {
    active_generation: activeGeneration,
    recent_terminal_status: latestReceipt?.status || 'none',
    recent_terminal_code: latestReceipt?.code || null,
    weekly_failed_week: weeklyFailedWeek
  };
}

module.exports = {
  FAILURE_CODES,
  publicationFailureOutcome,
  validReportId,
  parseReportId,
  recordTerminalReceipt,
  getTerminalReceipt,
  getReportProgressV2,
  getActiveScopeProgressV2,
  inspectScopeReportDiagnostics,
  reportProgressKey,
  getReportProgress,
  getReportProgressExact,
  createDumpProgressHandler,
  stepRecordProgress,
  stepFormattingProgress,
  stepSavingProgress
};
