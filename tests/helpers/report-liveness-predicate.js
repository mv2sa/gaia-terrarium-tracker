'use strict';

function evaluateProgressPredicate(samples, options = {}) {
  const maxFirstReceiptMs = options.maxFirstReceiptMs ?? 3500;
  const maxReceiptGapMs = options.maxReceiptGapMs ?? 3500;
  const maxGetMs = options.maxGetMs ?? 2000;
  const minNonterminalCursors = options.minNonterminalCursors ?? 0;
  const requireNumericProgress = options.requireNumericProgress ?? true;

  const generating = samples.filter(sample => sample.valid && sample.status === 'generating' && sample.postMs !== null);
  const currentReceipts = generating.filter(sample =>
    ['acquisition', 'calculation', 'assembly'].includes(sample.stage) &&
    Number.isFinite(sample.pct) && sample.pct >= 0 && sample.pct < 100);
  const measuredRequests = samples.filter(sample => sample.requestPostMs !== null && sample.requestPostMs >= 0);
  const timeouts = measuredRequests.filter(sample => sample.error === 'timeout');
  const successfulProgressRequests = measuredRequests.filter(sample => sample.statusCode === 200 && sample.valid === true && !sample.error);
  const maximumSuccessfulProgressRequestMs = Math.max(0, ...successfulProgressRequests.map(sample => sample.requestMs));
  const receiptGaps = currentReceipts.slice(1).map((sample, index) => sample.postMs - currentReceipts[index].postMs);
  const maximumReceiptGapMs = Math.max(0, ...receiptGaps);
  const firstReceiptMs = currentReceipts[0]?.postMs ?? null;
  const cursorReceipts = currentReceipts.filter(sample => sample.stage === 'acquisition' && sample.cursorDate);
  const distinctCursors = [...new Set(cursorReceipts.map(s => s.cursorDate))];
  const percentages = currentReceipts.map(s => s.pct).filter(Number.isFinite);
  const acquisition = currentReceipts.filter(sample => sample.stage === 'acquisition');
  const workReceipts = acquisition.filter((sample, index) => {
    const previous = acquisition[index - 1];
    return (sample.cursorDate && sample.cursorDate !== previous?.cursorDate) ||
      (sample.completedUnits > 0 && sample.completedUnits !== previous?.completedUnits);
  });
  const acquisitionEnd = currentReceipts.find(sample => sample.stage !== 'acquisition')?.postMs || acquisition.at(-1)?.postMs || 0;
  const workTimes = [0, ...workReceipts.map(sample => sample.postMs), acquisitionEnd];
  const maximumWorkGapMs = Math.max(0, ...workTimes.slice(1).map((time, index) => time - workTimes[index]));

  const failures = [];
  if (measuredRequests.length === 0) failures.push('No measured progress requests.');
  if (requireNumericProgress && currentReceipts.length === 0) failures.push('No valid numeric generating receipt.');
  if (generating.length !== currentReceipts.length) failures.push('Invalid generating progress values.');
  if (timeouts.length > 0) {
    failures.push(`Healthy poll timeouts detected: ${timeouts.length}`);
  }
  if (firstReceiptMs !== null && firstReceiptMs > maxFirstReceiptMs) {
    failures.push(`First numeric receipt exceeded ${maxFirstReceiptMs}ms: got ${firstReceiptMs}ms`);
  }
  if (maximumReceiptGapMs > maxReceiptGapMs) {
    failures.push(`Successful receipt gap exceeded ${maxReceiptGapMs}ms: got ${maximumReceiptGapMs}ms`);
  }
  if (maximumSuccessfulProgressRequestMs >= maxGetMs) {
    failures.push(`Maximum successful progress request was >= ${maxGetMs}ms: got ${maximumSuccessfulProgressRequestMs}ms`);
  }
  if (minNonterminalCursors > 0 && distinctCursors.length < minNonterminalCursors) {
    failures.push(`Expected at least ${minNonterminalCursors} distinct acquisition cursors, observed ${distinctCursors.length}`);
  }

  // Real cursor/page work can advance while an integer percentage rounds to 2%.
  // A plateau is a lack of actual work receipts, not four arbitrary samples.
  // The existing 15s source-read budget plus receipt-delivery budget bounds the
  // tolerated acquisition pause; the Owner's one-minute 2% wait still fails.
  if (maximumWorkGapMs > 15000 + maxReceiptGapMs) {
    failures.push(`Actual acquisition work stalled for ${maximumWorkGapMs}ms`);
  }

  // Reject missing numeric progress during long generation
  if (requireNumericProgress && currentReceipts.length >= 2 && percentages.length === 0) {
    failures.push('Missing numeric progress percentage during generation');
  }

  // Reject invalid responses
  const invalidSamples = samples.filter(s => s.valid === false && s.statusCode === 200);
  if (invalidSamples.length > 0) {
    failures.push(`Found ${invalidSamples.length} invalid progress responses`);
  }

  return {
    passed: failures.length === 0,
    failures,
    metrics: {
      firstReceiptMs,
      maximumReceiptGapMs,
      maximumSuccessfulProgressRequestMs,
      timeoutCount: timeouts.length,
      measuredRequestCount: measuredRequests.length,
      successfulRequestCount: successfulProgressRequests.length,
      currentReceiptCount: currentReceipts.length,
      distinctCursorCount: distinctCursors.length,
      distinctCursors,
      percentages
      , maximumWorkGapMs,
      firstWorkReceiptMs: workReceipts[0]?.postMs ?? null
    }
  };
}

module.exports = {
  evaluateProgressPredicate
};
