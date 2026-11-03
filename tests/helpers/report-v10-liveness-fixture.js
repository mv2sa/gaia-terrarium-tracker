'use strict';

const {
  REPORT_SECTION_KEYS,
  PROBES,
  sha256,
  addV7Producer,
  addV7RetiredGeneration,
  seedSyntheticHistory,
  seedV10HistoryReadiness,
  createAuthorityFixture,
  createAuthorityDatabase
} = require('./report-liveness-v10');

const {
  createProgressSampler,
  listen,
  reportUrl,
  postUrl,
  postReport,
  resetMetrics
} = require('./report-liveness-sampler');

const {
  evaluateProgressPredicate
} = require('./report-liveness-predicate');

const {
  createLivenessHarness
} = require('./report-liveness-harness');

module.exports = {
  REPORT_SECTION_KEYS,
  PROBES,
  sha256,
  addV7Producer,
  addV7RetiredGeneration,
  seedSyntheticHistory,
  seedV10HistoryReadiness,
  createAuthorityFixture,
  createAuthorityDatabase,
  createProgressSampler,
  listen,
  reportUrl,
  postUrl,
  postReport,
  resetMetrics,
  evaluateProgressPredicate,
  createLivenessHarness
};
