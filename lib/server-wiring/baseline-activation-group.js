'use strict';
const { createBaselineActivationService } = require('../baseline-activation');
function createBaselineActivationGroup(deps) { return createBaselineActivationService(deps); }
module.exports = { createBaselineActivationGroup };
