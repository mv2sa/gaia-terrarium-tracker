'use strict';

const { residentLengthsReport } = require('./resident-length-report');

function buildLengthSection({ fs, careDir, terrariumId, period, logger }) {
  return residentLengthsReport(careDir, terrariumId, period, { fs, logger });
}

module.exports = { buildLengthSection };
