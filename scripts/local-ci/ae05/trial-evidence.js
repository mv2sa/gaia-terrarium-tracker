'use strict';

// Each record: { comparisonBase, serial: [arm, arm], paired: [arm, arm] }.
// An arm carries candidate, runner, boot, slot, manifest, nativeRunId, outcome,
// comparisonBase, retry, reused, processSettled, leaseSettled, scratchSettled, readyAt, startAt,
// executionEndAt, settledAt, pressureCovered and resourceBreach. Times are monotonic milliseconds.
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;

function validArm(a) {
  return a && ['candidate', 'runner', 'boot', 'manifest', 'nativeRunId'].every(k => token(a[k])) &&
    [1, 2].includes(a.slot) && a.outcome === 'passed' && a.retry === false && a.reused === false &&
    a.processSettled === true && a.leaseSettled === true && a.scratchSettled === true &&
    a.pressureCovered === true && a.resourceBreach === false &&
    [a.readyAt, a.startAt, a.executionEndAt, a.settledAt].every(timestamp) &&
    a.readyAt <= a.startAt && a.startAt < a.executionEndAt && a.executionEndAt <= a.settledAt;
}

function validPair(record, ids) {
  if (!record || !token(record.comparisonBase) ||
      !Array.isArray(record.serial) || record.serial.length !== 2 ||
      !Array.isArray(record.paired) || record.paired.length !== 2) return false;
  const all = [...record.serial, ...record.paired];
  if (!all.every(a => validArm(a) && a.comparisonBase === record.comparisonBase)) return false;
  for (const arm of all) {
    if (ids.has(arm.nativeRunId)) return false;
    ids.add(arm.nativeRunId);
  }
  // Preserve the entire assignment, not merely the set of each field.
  if (!record.serial.every(a => record.paired.some(b =>
    ['candidate', 'runner', 'boot', 'slot', 'manifest'].every(k => a[k] === b[k])))) return false;
  const [s1, s2] = record.serial;
  const [p1, p2] = record.paired;
  if (s1.candidate === s2.candidate || s1.slot === s2.slot ||
      s1.runner !== s2.runner || s1.boot !== s2.boot || s1.manifest !== s2.manifest) return false;
  if (!(s1.settledAt <= s2.startAt || s2.settledAt <= s1.startAt) ||
      Math.max(p1.startAt, p2.startAt) >= Math.min(p1.executionEndAt, p2.executionEndAt)) return false;
  const duration = arms => Math.max(...arms.map(a => a.settledAt)) - Math.max(...arms.map(a => a.readyAt));
  if ([record.serial, record.paired].some(arms => Math.max(...arms.map(a => a.readyAt)) > Math.min(...arms.map(a => a.startAt)))) return false;
  const serialMs = duration(record.serial);
  const pairedMs = duration(record.paired);
  return BigInt(pairedMs) * 100n <= BigInt(serialMs) * 85n;
}

function evaluateTrials(records) {
  const ids = new Set();
  return { accepted: Array.isArray(records) && records.length === 3 &&
    records.every(record => validPair(record, ids)) &&
    records.every(record => record.serial[0].runner === records[0].serial[0].runner) };
}

module.exports = { evaluateTrials };
