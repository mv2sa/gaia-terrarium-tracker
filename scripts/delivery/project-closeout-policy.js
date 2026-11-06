'use strict';

const {
  validateAdminDelta,
  validateProjectCloseoutV2DeltaSync,
  PROJECT_CLOSEOUT_V2_CLASS
} = require('./admin-change-policy');

function classifyProjectCloseoutV2(options = {}) {
  return validateAdminDelta({ ...options, acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS });
}

function classifyProjectCloseoutV2Sync(options = {}) {
  return validateProjectCloseoutV2DeltaSync(options);
}

module.exports = { classifyProjectCloseoutV2, classifyProjectCloseoutV2Sync, PROJECT_CLOSEOUT_V2_CLASS };
