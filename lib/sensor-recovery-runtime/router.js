'use strict';

const { canonicalBytes } = require('../sensor-recovery-canonical-types');
const {
  RECOVERY_REPLAY_ROUTE,
  REPLAY_REQUEST_ENVELOPE_MAX_BYTES,
  REPLAY_RESPONSE_ENVELOPE_MAX_BYTES
} = require('../sensor-recovery-canonical-constants');
const { getRecoveryEpoch } = require('./epoch');
const { recoveryReadiness } = require('./readiness');
const { admitRecoveryReplay } = require('./replay');

const DISABLED = Object.freeze({ code: 'SENSOR_RECOVERY_R1_DISABLED', status: 503 });
const NOT_READY = Object.freeze({ code: 'SENSOR_RECOVERY_R1_NOT_READY', status: 503 });
const NOT_FOUND = Object.freeze({ code: 'SENSOR_RECOVERY_R1_ROUTE_NOT_FOUND', status: 404 });

function sendFailure(res, failure) {
  return res.status(failure.status).json({ error: failure.code });
}

function createSensorRecoveryReplayHandler(options = {}) {
  const {
    enabled = false,
    r1,
    authDir,
    fs,
    now,
    serializeResponse = canonicalBytes,
    isolatedLoopback = false
  } = options;

  return function handleRecoveryReplay(req, res) {
    if (!enabled) return sendFailure(res, DISABLED);
    if (!req || req.method !== 'POST' || req.path !== RECOVERY_REPLAY_ROUTE) return sendFailure(res, NOT_FOUND);
    if (!Buffer.isBuffer(req.body) || req.body.length > REPLAY_REQUEST_ENVELOPE_MAX_BYTES) {
      return sendFailure(res, Object.freeze({ code: 'SENSOR_RECOVERY_R1_REQUEST_TOO_LARGE', status: 413 }));
    }

    try {
      const result = admitRecoveryReplay({
        r1,
        authDir,
        fs,
        now,
        isolatedLoopback,
        replayEnvelope: req.body,
        requestHeaders: req.headers
      });
      const responseBytes = serializeResponse(result.ackEnvelope);
      if (responseBytes.length > REPLAY_RESPONSE_ENVELOPE_MAX_BYTES) {
        return sendFailure(res, Object.freeze({ code: 'SENSOR_RECOVERY_R1_RESPONSE_TOO_LARGE', status: 503 }));
      }
      res.set(result.ackHeaders);
      return res.status(200).type('application/json').send(responseBytes);
    } catch (error) {
      return sendFailure(res, Object.freeze({
        code: error.code || 'SENSOR_RECOVERY_R1_REPLAY_REJECTED',
        status: Number.isInteger(error.status) ? error.status : 400
      }));
    }
  };
}

function createSensorRecoveryReadinessMiddleware(options = {}) {
  const { enabled = false, r1, isolatedLoopback = false } = options;
  return function requireRecoveryReady(_req, res, next) {
    if (!enabled) return sendFailure(res, DISABLED);
    const epoch = r1 && typeof r1.prepare === 'function' ? getRecoveryEpoch(r1) : null;
    if (!epoch || epoch.phase !== 'ready') return sendFailure(res, NOT_READY);
    if (isolatedLoopback && !recoveryReadiness(r1, { isolatedLoopback }).ready) return sendFailure(res, NOT_READY);
    return next();
  };
}

function createSensorRecoveryR1Router(options = {}) {
  const { enabled = false, express } = options;
  if (!enabled) return null;
  if (!express || typeof express.Router !== 'function' || typeof express.raw !== 'function') {
    throw new TypeError('Express Router and raw-body middleware must be provided for an enabled R1 router.');
  }

  const router = express.Router();
  const handler = createSensorRecoveryReplayHandler(options);
  router.post(
    RECOVERY_REPLAY_ROUTE,
    express.raw({ type: 'application/json', limit: REPLAY_REQUEST_ENVELOPE_MAX_BYTES }),
    handler
  );
  router.use((req, res) => {
    if (!options.r1 || typeof options.r1.prepare !== 'function') return sendFailure(res, NOT_READY);
    const epoch = getRecoveryEpoch(options.r1);
    if (!epoch || epoch.phase !== 'ready') return sendFailure(res, NOT_READY);
    return sendFailure(res, NOT_FOUND);
  });
  return router;
}

module.exports = {
  createSensorRecoveryReplayHandler,
  createSensorRecoveryReadinessMiddleware,
  createSensorRecoveryR1Router
};
