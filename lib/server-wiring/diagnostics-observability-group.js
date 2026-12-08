'use strict';

const { createDiagnosticsLogRing } = require('../diagnostics-log-ring');
const { createDiagnosticsLogger } = require('../diagnostics-logger');

function createDiagnosticsObservabilityGroup(deps) {
  const {
    maxEvents,
    maxBytes,
    redactionOptions,
    underlying,
    dateFactory
  } = deps;
  const diagnosticsLogRing = createDiagnosticsLogRing({
    maxEvents,
    maxBytes,
    dateFactory
  });
  const diagnosticsLogger = createDiagnosticsLogger({
    underlying,
    ring: diagnosticsLogRing,
    onRecord: deps.onRecord,
    redactionOptions
  });

  return {
    diagnosticsLogRing,
    diagnosticsLogger,
    backupLogger: diagnosticsLogger.child('backup'),
    diagnosticLogger: diagnosticsLogger.child('diagnostics')
  };
}

module.exports = { createDiagnosticsObservabilityGroup };
