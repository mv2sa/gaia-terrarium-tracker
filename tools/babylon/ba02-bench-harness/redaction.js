'use strict';

const {
  REDACTED,
  REDACTED_IP,
  REDACTED_MAC,
  REDACTED_DEVICE_ID,
  SENSITIVE_KEY_RE,
  normalizeMacVariants,
  createRedactor: createSharedRedactor
} = require('../../shared/cli-redaction');

function createRedactor(options = {}) {
  return createSharedRedactor({
    errorCode: 'BA02_REDACTION_LEAK',
    ...options
  });
}

module.exports = {
  REDACTED,
  REDACTED_IP,
  REDACTED_MAC,
  REDACTED_DEVICE_ID,
  SENSITIVE_KEY_RE,
  normalizeMacVariants,
  createRedactor
};
