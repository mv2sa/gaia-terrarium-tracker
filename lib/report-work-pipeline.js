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

function calculateScanRatio(options = {}) {
  const { currentTimestamp, startISO, endISO, hasMore, failed = false } = options || {};
  if (failed === true) return 1;
  if (hasMore === false) return 1;
  if (!startISO || !endISO) {
    return hasMore === true ? 0 : null;
  }
  const startMs = Date.parse(startISO);
  const endMs = Date.parse(endISO);
  const curMs = currentTimestamp ? Date.parse(currentTimestamp) : NaN;
  const span = endMs - startMs;

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || span <= 0 || !Number.isFinite(curMs)) {
    return hasMore === true ? 0 : null;
  }

  return Math.max(0, Math.min(0.99, (curMs - startMs) / span));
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

class ReportProgressLedger {
  constructor({ forLatestSave = false } = {}) {
    this._plannedIds = new Set();
    this._completedIds = new Set();
    this._sealed = false;
    this._durablePublished = false;
    this._forLatestSave = Boolean(forLatestSave);
    this._activeAcquisitionRows = 0;
    this._acquisitionPct = 0;
    this._hasAcquisitions = false;
  }

  recordAcquisitionRows(rows) {
    this._activeAcquisitionRows = typeof rows === 'number' && Number.isFinite(rows) ? Math.max(0, rows) : 0;
  }

  recordAcquisitionPct(pct) {
    if (typeof pct === 'number' && Number.isFinite(pct)) {
      this._acquisitionPct = Math.max(this._acquisitionPct, Math.max(0, Math.min(60, Math.round(pct))));
    }
  }

  seal({
    attemptedAcquisitions = [],
    telemetryOverride = false,
    includeSensors = false,
    hasSensors = true,
    windows = [],
    descriptors = [],
    ambientRows = 0,
    ambientWindows = [],
    ambientDescriptors = [],
    hasRoomReference = false,
    inclusions = {},
    suppressResidentRecords = false,
    hasNotesDir = true,
    forLatestSave = this._forLatestSave
  } = {}) {
    if (this._sealed) return;

    this._forLatestSave = Boolean(forLatestSave);
    this._plannedIds = new Set();
    this._hasAcquisitions = Boolean(attemptedAcquisitions.length > 0 || (includeSensors && hasSensors) || telemetryOverride);

    // 1. Attempted acquisitions (already attempted)
    for (const id of attemptedAcquisitions) {
      this._plannedIds.add(id);
      this._completedIds.add(id);
    }

    // 2. Telemetry items
    if (includeSensors && hasSensors) {
      if (telemetryOverride) {
        this._plannedIds.add('telemetry:override');
      } else {
        for (const win of windows) {
          if (win.available !== false) {
            this._plannedIds.add(`telemetry:window_setup:${win.id}`);
            for (const desc of descriptors) {
              this._plannedIds.add(`telemetry:metric_eval:${win.id}:${desc.series_id}:temp_c`);
              this._plannedIds.add(`telemetry:metric_eval:${win.id}:${desc.series_id}:humidity_pct`);
            }
            if (win.mode === 'selected_period') {
              this._plannedIds.add(`telemetry:daily_consistency:${win.id}`);
            }
          } else {
            this._plannedIds.add(`telemetry:window_unavailable:${win.id}`);
          }
        }

        if (ambientRows > 0) {
          for (const win of ambientWindows) {
            if (win.available !== false) {
              this._plannedIds.add(`telemetry:ambient_window_setup:${win.id}`);
              for (const desc of ambientDescriptors) {
                this._plannedIds.add(`telemetry:ambient_metric_eval:${win.id}:${desc.series_id}:temp_c`);
                this._plannedIds.add(`telemetry:ambient_metric_eval:${win.id}:${desc.series_id}:humidity_pct`);
              }
              if (win.mode === 'selected_period') {
                this._plannedIds.add(`telemetry:ambient_daily_consistency:${win.id}`);
              }
            } else {
              this._plannedIds.add(`telemetry:ambient_window_unavailable:${win.id}`);
            }
          }
        }

        this._plannedIds.add('telemetry:partition_probes');
        this._plannedIds.add('telemetry:event_response');

        if (hasRoomReference) {
          this._plannedIds.add('telemetry:room_latest');
        }

        this._plannedIds.add('telemetry:render_markdown');
      }
    }

    // 3. Pipeline items
    this._plannedIds.add('pipeline:changes');

    if (inclusions?.includeWeights && !suppressResidentRecords && hasNotesDir) {
      this._plannedIds.add('pipeline:collect_weights');
    }
    if (inclusions?.includeLengths && !suppressResidentRecords && hasNotesDir) {
      this._plannedIds.add('pipeline:collect_lengths');
    }
    if (inclusions?.includeNotes) {
      this._plannedIds.add('pipeline:collect_notes');
    }

    this._plannedIds.add('pipeline:sections');
    this._plannedIds.add('pipeline:format_markdown');

    if (this._forLatestSave) {
      this._plannedIds.add('pipeline:validate');
      this._plannedIds.add('pipeline:publish');
    }

    this._sealed = true;
  }

  complete(id) {
    if (!id) return;
    if (!this._sealed) {
      this._completedIds.add(id);
      return;
    }
    if (this._plannedIds.has(id)) {
      this._completedIds.add(id);
    }
  }

  pruneUnstarted(ids) {
    if (!this._sealed || !Array.isArray(ids)) return;
    for (const id of ids) {
      if (this._plannedIds.has(id) && !this._completedIds.has(id)) {
        this._plannedIds.delete(id);
      }
    }
  }

  pruneUnstartedPrefix(prefix) {
    if (!this._sealed || typeof prefix !== 'string') return;
    for (const id of this._plannedIds) {
      if (id.startsWith(prefix) && !this._completedIds.has(id)) {
        this._plannedIds.delete(id);
      }
    }
  }

  prunePrimaryCalculationTasks() {
    if (!this._sealed) return;
    for (const id of this._plannedIds) {
      if (
        (id.startsWith('telemetry:window_setup:') ||
         id.startsWith('telemetry:metric_eval:') ||
         id.startsWith('telemetry:daily_consistency:') ||
         id.startsWith('telemetry:window_unavailable:')) &&
        !this._completedIds.has(id)
      ) {
        this._plannedIds.delete(id);
      }
    }
  }

  stageOf(id) {
    if (!id || typeof id !== 'string') return null;
    if (id.startsWith('acquire:')) return 'acquisition';
    if (id.startsWith('telemetry:')) return 'calculation';
    if (id.startsWith('pipeline:changes') || id.startsWith('pipeline:collect_') || id === 'pipeline:sections') return 'records';
    if (id === 'pipeline:format_markdown') return 'formatting';
    if (id === 'pipeline:validate' || id === 'pipeline:publish') return 'saving';
    return null;
  }

  stageCompletedUnits(stage) {
    if (!this._sealed || stage === 'acquisition') {
      return this._activeAcquisitionRows;
    }
    let count = 0;
    for (const id of this._completedIds) {
      if (this.stageOf(id) === stage) {
        count++;
      }
    }
    return count;
  }

  stageTotalUnits(stage) {
    if (!this._sealed || stage === 'acquisition') {
      return null;
    }
    let count = 0;
    for (const id of this._plannedIds) {
      if (this.stageOf(id) === stage) {
        count++;
      }
    }
    return count;
  }

  stageUnit(stage) {
    if (!this._sealed || stage === 'acquisition') {
      return 'history_rows';
    }
    return 'work_items';
  }

  markDurablePublished() {
    this._durablePublished = true;
    this.complete('pipeline:publish');
  }

  get pct() {
    if (!this._sealed) {
      return this._acquisitionPct;
    }
    if (this._durablePublished) {
      return 100;
    }
    const downstreamPlanned = [...this._plannedIds].filter(id => !id.startsWith('acquire:')).length;
    const downstreamCompleted = [...this._completedIds].filter(id => !id.startsWith('acquire:')).length;
    if (this._hasAcquisitions) {
      const fraction = downstreamPlanned > 0 ? downstreamCompleted / downstreamPlanned : 1;
      const rawPct = 60 + Math.floor(fraction * 40);
      return Math.min(99, Math.max(this._acquisitionPct, rawPct));
    }
    const fraction = downstreamPlanned > 0 ? downstreamCompleted / downstreamPlanned : 1;
    const rawPct = Math.floor(fraction * 100);
    return Math.min(99, rawPct);
  }

  get completedUnits() {
    if (!this._sealed) {
      return this._activeAcquisitionRows;
    }
    return this._completedIds.size;
  }

  get totalUnits() {
    if (!this._sealed) {
      return null;
    }
    return this._plannedIds.size;
  }

  get unit() {
    if (!this._sealed) {
      return 'history_rows';
    }
    return 'work_items';
  }

  get sealed() {
    return this._sealed;
  }

  get plannedIds() {
    return this._plannedIds;
  }

  get completedIds() {
    return this._completedIds;
  }

  get durablePublished() {
    return this._durablePublished;
  }

  get forLatestSave() {
    return this._forLatestSave;
  }
}

module.exports = {
  STAGE_BOUNDS,
  computeCumulativeProgressPct,
  calculateScanRatio,
  combineAcquisitionRatios,
  formatAcquisitionLabel,
  ReportProgressLedger
};
