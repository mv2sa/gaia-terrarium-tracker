#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { parseArgs, migrateSensorAuthorityV10 } = require('./sensor-authority-migration-v10-lib');

async function main({ argv = process.argv.slice(2), logger = console, dependencies = {} } = {}) {
  const fsImpl = dependencies.fs || fs;
  const pathImpl = dependencies.path || path;
  const DatabaseImpl = dependencies.Database || Database;

  let committedResult = false;
  try {
    const options = parseArgs(argv);
    const result = await migrateSensorAuthorityV10({
      ...options,
      fs: fsImpl,
      path: pathImpl,
      Database: DatabaseImpl
    });
    committedResult = result.status === 'applied_success' || result.status === 'forward_verified_success';
    logger.log(JSON.stringify(result, null, options.pretty ? 2 : 0));
    return 0;
  } catch (error) {
    if (logger && typeof logger.error === 'function') {
      logger.error(JSON.stringify({
        status: 'error',
        code: committedResult ? 'SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED' : (error.code || 'SENSOR_AUTHORITY_MIGRATION_FAILED')
      }));
    }
    return error.code === 'SENSOR_AUTHORITY_USAGE_INVALID' ? 2 : 1;
  }
}

function runIfMain(isMain, invoke = main, setExitCode = code => { process.exitCode = code; }) {
  if (!isMain) return null;
  return invoke({ argv: process.argv.slice(2), logger: console, dependencies: {} }).then(code => {
    setExitCode(code);
    return code;
  });
}

runIfMain(require.main === module);
module.exports = { main, runIfMain };
