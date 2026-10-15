'use strict';

const STAGE_BOUNDS = Object.freeze({
  acquisition: Object.freeze({ min: 0, max: 60 }),
  calculation: Object.freeze({ min: 60, max: 85 }),
  records: Object.freeze({ min: 85, max: 93 }),
  formatting: Object.freeze({ min: 93, max: 97 }),
  saving: Object.freeze({ min: 97, max: 100 })
});

function computeCumulativeProgressPct({
  currentPct = 0,
  stage,
  completedUnits,
  totalUnits,
  explicitPct
}) {
  const safeCurrent = Math.max(0, Math.min(100, Math.round(Number(currentPct) || 0)));

  if (typeof explicitPct === 'number' && Number.isFinite(explicitPct)) {
    const rounded = Math.round(explicitPct);
    if (rounded >= 100 && stage === 'saving') {
      return 100;
    }
    return Math.min(99, Math.max(safeCurrent, rounded));
  }

  if (stage && STAGE_BOUNDS[stage]) {
    const { min, max } = STAGE_BOUNDS[stage];
    let calculated = safeCurrent;

    if (totalUnits != null && totalUnits > 0 && completedUnits != null) {
      const fraction = Math.max(0, Math.min(1, completedUnits / totalUnits));
      calculated = Math.round(min + fraction * (max - min));
    } else if (completedUnits === 0 && safeCurrent < min) {
      calculated = min;
    } else if (safeCurrent < min) {
      calculated = min;
    }

    if (stage === 'saving' && completedUnits != null && totalUnits != null && completedUnits >= totalUnits) {
      return 100;
    }
    return Math.min(99, Math.max(safeCurrent, calculated));
  }

  return Math.min(99, safeCurrent);
}

function calculateScanRatio({ currentTimestamp, startISO, endISO, hasMore, failed = false }) {
  if (failed) return 1;
  if (!startISO || !endISO) return hasMore ? 0 : 1;
  const startMs = Date.parse(startISO);
  const endMs = Date.parse(endISO);
  const curMs = currentTimestamp ? Date.parse(currentTimestamp) : NaN;
  const span = endMs - startMs;

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || span <= 0) {
    return hasMore ? 0 : 1;
  }
  if (!Number.isFinite(curMs)) {
    return hasMore ? 0 : 1;
  }

  const rawRatio = Math.max(0, Math.min(1, (curMs - startMs) / span));
  if (hasMore) {
    return Math.min(0.99, rawRatio);
  }
  return 1;
}

function combineAcquisitionRatios({ enclosureRatio = 0, referenceRatio = 0, hasReference = false } = {}) {
  const enc = Math.max(0, Math.min(1, Number(enclosureRatio) || 0));
  if (!hasReference) {
    return enc;
  }
  const ref = Math.max(0, Math.min(1, Number(referenceRatio) || 0));
  return (enc + ref) / 2;
}

function formatAcquisitionLabel({ target, currentTimestamp, hasMore, failed = false }) {
  const isReference = target === 'reference';
  if (failed) {
    return isReference ? 'Reference acquisition unavailable' : 'Enclosure history unavailable';
  }
  if (!currentTimestamp) {
    return isReference ? 'Reference acquisition…' : 'Reading enclosure history…';
  }
  const scanDate = String(currentTimestamp).length >= 10
    ? String(currentTimestamp).slice(0, 10)
    : String(currentTimestamp);
  if (isReference) {
    return hasMore === false
      ? 'Reference acquisition complete'
      : `Reference acquisition through ${scanDate}`;
  }
  return hasMore === false
    ? 'Enclosure history scan complete'
    : `Reading enclosure history through ${scanDate}`;
}

module.exports = {
  STAGE_BOUNDS,
  computeCumulativeProgressPct,
  calculateScanRatio,
  combineAcquisitionRatios,
  formatAcquisitionLabel
};
