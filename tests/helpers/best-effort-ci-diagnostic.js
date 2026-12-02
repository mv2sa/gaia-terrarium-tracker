'use strict';

const fs = require('fs');

function writeBestEffortDiagnostic(line) {
  try { fs.writeSync(2, line); }
  catch (_) { /* Diagnostics must not replace the result. */ }
}

module.exports = { writeBestEffortDiagnostic };
