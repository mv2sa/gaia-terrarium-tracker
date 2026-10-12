#!/usr/bin/env node
'use strict';

const { parseArgs, audit } = require('./sensor-operational-audit-lib');

async function main({ argv, env, logger, dependencies }) {
  try {
    const options = parseArgs(argv, env); const { report, exitCode } = await audit(options, dependencies);
    logger.log(JSON.stringify(report, null, options.pretty ? 2 : 0)); return exitCode;
  } catch (error) {
    logger.log(JSON.stringify({ audit_schema_version: 1, mode: 'read_only', applied: false, overall_status: 'invalid', findings: [{ severity: 'critical', code: error.code || 'INVALID_CONFIG', component: 'cli' }] }));
    return 2;
  }
}

function runIfMain(isMain, invoke = main, setExitCode = code => { process.exitCode = code; }) {
  if (!isMain) return null;
  return invoke({ argv: process.argv.slice(2), env: process.env, logger: console, dependencies: {} }).then(code => { setExitCode(code); return code; });
}

runIfMain(require.main === module);
module.exports = { main, runIfMain };
