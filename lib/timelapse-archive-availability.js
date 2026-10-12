'use strict';

// Optional, best-effort inventory of every owned source in the archive (#917). It is observed
// metadata, not an atomic snapshot, and must never change or block the authoritative selection.
// Failures collapse to a bounded reason enum; no paths or error text are returned.
const { CAMERA_PREFIX_REQUIRED } = require('./camera-filename');
const { createTimestampSummary } = require('./timelapse-coverage');

const AVAILABILITY_UNAVAILABLE = 'unavailable';
const AVAILABILITY_BUDGET = 'archive_budget';
const BUDGET_FAILURE = /entry budget exceeded|depth exceeded/;

const withoutInventory = reason => ({ available: null, excludedRange: null, availabilityReason: reason });

function completedInventory(summary, inRangeCount) {
  const available = summary.result();
  return { available, excludedRange: available.count - inRangeCount, availabilityReason: null };
}

const skippedInventory = () => withoutInventory(AVAILABILITY_UNAVAILABLE);

// `walk(onFile)` enumerates the whole bounded archive; `candidates` maps each in-range source of the
// authoritative pass to its enumeration stat identity. The probe keeps counts and bounds only.
async function probeArchiveInventory({ rootUsable, walk, signal, infoFor, inRange, identityOf, candidates }) {
  try {
    if (!rootUsable()) return skippedInventory();
    const summary = createTimestampSummary();
    let inRangeCount = 0;
    let reconciled = true;
    await walk(entry => {
      const info = infoFor(entry);
      summary.add(info);
      if (!inRange(info)) return;
      inRangeCount++;
      if (candidates.get(entry.path) !== identityOf(entry)) reconciled = false;
    });
    if (!reconciled || inRangeCount !== candidates.size) return skippedInventory();
    return completedInventory(summary, inRangeCount);
  } catch (error) {
    if (signal?.aborted || error.code === CAMERA_PREFIX_REQUIRED) throw error;
    return withoutInventory(BUDGET_FAILURE.test(error.message) ? AVAILABILITY_BUDGET : AVAILABILITY_UNAVAILABLE);
  }
}

module.exports = { completedInventory, skippedInventory, probeArchiveInventory };
