'use strict';

function fullyMeasuredDays(identities, measurements, dateOf, unchanged) {
  const days = new Map();
  const incomplete = new Set();
  for (const photo of identities.keys()) {
    const date = dateOf(photo);
    if (!date || incomplete.has(date)) continue;
    const result = measurements.get(photo);
    // Unknown or changed competitors could change the winner (including the relative fog floor).
    if (!result || !unchanged(photo)) {
      incomplete.add(date);
      days.delete(date);
      continue;
    }
    if (!days.has(date)) days.set(date, new Map());
    days.get(date).set(photo, result);
  }
  return days;
}

function knownSelectionBytes({ identities, sourceSizes, measurements, unchanged, mode, filtered, dateOf, qualifies, pickDailyBest }) {
  let bytes = 0;
  function count(photo) {
    const size = sourceSizes.get(photo);
    if (Number.isSafeInteger(size) && size >= 0) bytes = Math.min(Number.MAX_SAFE_INTEGER, bytes + size);
  }
  if (mode === 'daily-best') {
    for (const measured of fullyMeasuredDays(identities, measurements, dateOf, unchanged).values()) {
      for (const winner of pickDailyBest(measured)) count(winner);
    }
  } else if (filtered) {
    for (const [photo, result] of measurements) {
      if (qualifies(result) && unchanged(photo)) count(photo);
    }
  } else {
    for (const photo of identities.keys()) if (unchanged(photo)) count(photo);
  }
  return bytes;
}

module.exports = { knownSelectionBytes };
