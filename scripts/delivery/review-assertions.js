'use strict';

/**
 * Normalized review assertion contract (F01).
 *
 * EXACT caller DESIGN_REVIEWED='1' normalizes into { designReviewed: true }.
 * Absent, empty, or other strings have no authority (return undefined).
 * Typed payloads must strictly conform to { designReviewed: boolean };
 * arbitrary keys or non-boolean designReviewed values are rejected.
 */

function refuse(message = 'DELIVERY_INPUT') {
  const error = new Error(message);
  error.inputIssue = 'assertion';
  throw error;
}

function normalizeReviewAssertions(input, env = process.env) {
  if (input !== undefined && input !== null) {
    if (typeof input !== 'object' || Array.isArray(input)) {
      refuse('Invalid review assertions payload.');
    }
    const keys = Object.keys(input);
    if (keys.length === 0) return undefined;
    for (const key of keys) {
      if (key !== 'designReviewed') refuse('Unrecognized review assertion key.');
    }
    if (typeof input.designReviewed !== 'boolean') {
      refuse('designReviewed must be a boolean.');
    }
    return input.designReviewed === true ? Object.freeze({ designReviewed: true }) : undefined;
  }

  // Caller environment inspection: EXACT '1' grants authority; anything else does not.
  if (env && typeof env === 'object') {
    if (env.DESIGN_REVIEWED === '1') {
      return Object.freeze({ designReviewed: true });
    }
  }

  return undefined;
}

function reviewAssertionsToEnv(assertions) {
  if (assertions?.designReviewed === true) {
    return { DESIGN_REVIEWED: '1' };
  }
  return {};
}

module.exports = {
  normalizeReviewAssertions,
  reviewAssertionsToEnv
};
