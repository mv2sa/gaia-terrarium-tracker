'use strict';

const {
  aggregateSensorStats: sensorStatsaggregateSensorStats,
  toProbeSeries: sensorStatstoProbeSeries,
  summarizeProbe: sensorStatssummarizeProbe,
  longestStuckRun: sensorStatslongestStuckRun,
  metricBlock: sensorStatsmetricBlock,
  driftFromMonthly: sensorStatsdriftFromMonthly,
  monthlyBuckets: sensorStatsmonthlyBuckets,
  gradientTrend: sensorStatsgradientTrend,
  deltaVsAmbient: sensorStatsdeltaVsAmbient,
  dailyMeansOfSeries: sensorStatsdailyMeansOfSeries,
  distinctDays: sensorStatsdistinctDays,
  dailyDiurnalDelta: sensorStatsdailyDiurnalDelta,
  quantile: sensorStatsquantile,
  mean: sensorStatsmean,
  round: sensorStatsround,
  isDayHour: sensorStatsisDayHour,
  TEMP_MIN_C: sensorStatsTEMP_MIN_C,
  TEMP_MAX_C: sensorStatsTEMP_MAX_C,
  STUCK_RUN_THRESHOLD: sensorStatsSTUCK_RUN_THRESHOLD
} = require('../../lib/sensor-stats');

const {
  sightingTier: behaviorStatssightingTier,
  hasFeedbackType: behaviorStatshasFeedbackType,
  residentField: behaviorStatsresidentField,
  residentSighted: behaviorStatsresidentSighted,
  residentConfirmed: behaviorStatsresidentConfirmed,
  residentRejected: behaviorStatsresidentRejected
} = require('../../lib/behavior-stats');

const {
  aggregateSensorTrends: sensorTrendsLibaggregateSensorTrends,
  normalizeRange: sensorTrendsLibnormalizeRange,
  rangeDays: sensorTrendsLibrangeDays,
  bucketModeForRange: sensorTrendsLibbucketModeForRange,
  bucketKey: sensorTrendsLibbucketKey,
  dateLabel: sensorTrendsLibdateLabel,
  monthLabel: sensorTrendsLibmonthLabel,
  mean: sensorTrendsLibmean,
  seriesMeansByTimestamp: sensorTrendsLibseriesMeansByTimestamp
} = require('../../lib/sensor-trends');

const {
  normalizeRange: environmentEventsnormalizeRange,
  rangeDays: environmentEventsrangeDays,
  parseClockParts: environmentEventsparseClockParts,
  parseClockMinutes: environmentEventsparseClockMinutes,
  parseDurationMinutes: environmentEventsparseDurationMinutes,
  minutesToTime: environmentEventsminutesToTime,
  durationBetween: environmentEventsdurationBetween,
  canonicalizeEntry: environmentEventscanonicalizeEntry,
  validateEntry: environmentEventsvalidateEntry,
  canonicalizeBaselineSchedules: environmentEventscanonicalizeBaselineSchedules,
  buildEnvironmentEventsResponse: environmentEventsbuildEnvironmentEventsResponse,
  formatScheduleEntry: environmentEventsformatScheduleEntry,
  dateRange: environmentEventsdateRange
} = require('../../lib/environment-events');

module.exports = {
  sensor: {
    aggregateSensorStats: sensorStatsaggregateSensorStats,
    toProbeSeries: sensorStatstoProbeSeries,
    summarizeProbe: sensorStatssummarizeProbe,
    longestStuckRun: sensorStatslongestStuckRun,
    metricBlock: sensorStatsmetricBlock,
    driftFromMonthly: sensorStatsdriftFromMonthly,
    monthlyBuckets: sensorStatsmonthlyBuckets,
    gradientTrend: sensorStatsgradientTrend,
    deltaVsAmbient: sensorStatsdeltaVsAmbient,
    dailyMeansOfSeries: sensorStatsdailyMeansOfSeries,
    distinctDays: sensorStatsdistinctDays,
    dailyDiurnalDelta: sensorStatsdailyDiurnalDelta,
    quantile: sensorStatsquantile,
    mean: sensorStatsmean,
    round: sensorStatsround,
    isDayHour: sensorStatsisDayHour,
    TEMP_MIN_C: sensorStatsTEMP_MIN_C,
    TEMP_MAX_C: sensorStatsTEMP_MAX_C,
    STUCK_RUN_THRESHOLD: sensorStatsSTUCK_RUN_THRESHOLD
  },
  behavior: {
    sightingTier: behaviorStatssightingTier,
    hasFeedbackType: behaviorStatshasFeedbackType,
    residentField: behaviorStatsresidentField,
    residentSighted: behaviorStatsresidentSighted,
    residentConfirmed: behaviorStatsresidentConfirmed,
    residentRejected: behaviorStatsresidentRejected
  },
  sensorTrends: {
    aggregateSensorTrends: sensorTrendsLibaggregateSensorTrends,
    normalizeRange: sensorTrendsLibnormalizeRange,
    rangeDays: sensorTrendsLibrangeDays,
    bucketModeForRange: sensorTrendsLibbucketModeForRange,
    bucketKey: sensorTrendsLibbucketKey,
    dateLabel: sensorTrendsLibdateLabel,
    monthLabel: sensorTrendsLibmonthLabel,
    mean: sensorTrendsLibmean,
    seriesMeansByTimestamp: sensorTrendsLibseriesMeansByTimestamp
  },
  envEvents: {
    normalizeRange: environmentEventsnormalizeRange,
    rangeDays: environmentEventsrangeDays,
    parseClockParts: environmentEventsparseClockParts,
    parseClockMinutes: environmentEventsparseClockMinutes,
    parseDurationMinutes: environmentEventsparseDurationMinutes,
    minutesToTime: environmentEventsminutesToTime,
    durationBetween: environmentEventsdurationBetween,
    canonicalizeEntry: environmentEventscanonicalizeEntry,
    validateEntry: environmentEventsvalidateEntry,
    canonicalizeBaselineSchedules: environmentEventscanonicalizeBaselineSchedules,
    buildEnvironmentEventsResponse: environmentEventsbuildEnvironmentEventsResponse,
    formatScheduleEntry: environmentEventsformatScheduleEntry,
    dateRange: environmentEventsdateRange
  }
};
