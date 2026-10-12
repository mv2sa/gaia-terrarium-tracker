'use strict';

const {
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION,
  createRecoveryRuntimeSchema,
  validateRecoveryRuntimeSchema,
} = require('./schema');

const {
  openSensorRecoveryRuntime,
  openSensorRecoveryRuntimeReadOnly
} = require('./open');

const {
  getRecoveryEpoch,
  initRecoveryEpoch,
  transitionRecoveryEpoch
} = require('./epoch');

const {
  resolveHistoricalSeal,
  computeTailCoverage,
  assertTailReadiness
} = require('./seals');

const {
  materializeR1
} = require('./materialize');

const {
  prepareRecovery
} = require('./prepare');

const {
  intakeAttestation
} = require('./attest');

const {
  stageRecovery
} = require('./stage');

const {
  activateRecovery
} = require('./activate');

const {
  admitRecoveryReplay,
  markReady
} = require('./replay');

const {
  consumeRecoveryReplayNonce
} = require('./replay-nonce');

const {
  recoveryReadiness,
  recoveryTailReport
} = require('./readiness');

const {
  createSensorRecoveryReplayHandler,
  createSensorRecoveryReadinessMiddleware,
  createSensorRecoveryR1Router
} = require('./router');

const {
  ERROR_CODES,
  createR1Error
} = require('./errors');

module.exports = {
  // Schema constants & DDL
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION,
  createRecoveryRuntimeSchema,
  validateRecoveryRuntimeSchema,

  // Openers
  openSensorRecoveryRuntime,
  openSensorRecoveryRuntimeReadOnly,

  // Epoch lifecycle
  getRecoveryEpoch,
  initRecoveryEpoch,
  transitionRecoveryEpoch,

  // Seals & Tail coverage
  resolveHistoricalSeal,
  computeTailCoverage,
  assertTailReadiness,

  // Materializer
  materializeR1,

  // Recovery Phases & Services
  prepareRecovery,
  intakeAttestation,
  stageRecovery,
  activateRecovery,
  admitRecoveryReplay,
  consumeRecoveryReplayNonce,
  markReady,
  recoveryReadiness,
  recoveryTailReport,
  createSensorRecoveryReplayHandler,
  createSensorRecoveryReadinessMiddleware,
  createSensorRecoveryR1Router,

  // Errors
  ERROR_CODES,
  createR1Error
};
