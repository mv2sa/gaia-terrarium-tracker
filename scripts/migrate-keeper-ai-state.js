#!/usr/bin/env node
'use strict';

const { runOfflineMigration, parseOfflineArgs } = require('../lib/keeper-ai/offline-migration');

const USAGE = 'Usage: migrate-keeper-ai-state.js --notes-dir ABSOLUTE_PATH [--apply --confirm-runtime-stopped] [--recover] [--cleanup-lock --confirm-pid-namespace]';
const INVALID_CODES = new Set([
  'KEEPER_AI_MIGRATION_USAGE_INVALID',
  'KEEPER_AI_MIGRATION_CONFIRMATION_REQUIRED', 'KEEPER_AI_MIGRATION_NAMESPACE_REQUIRED'
]);
const PUBLIC_CODES = new Set([
  ...INVALID_CODES,
  'KEEPER_AI_MIGRATION_STATE_INVALID', 'KEEPER_AI_MIGRATION_LOCK_NOT_ABANDONED',
  'KEEPER_AI_MIGRATION_LOCK_UNSAFE', 'KEEPER_AI_MIGRATION_FAILED',
  'KEEPER_AI_MIGRATION_RECOVERY_REQUIRED',
  'STATE_CORRUPT', 'STATE_PATH_UNSAFE', 'STATE_FILE_TOO_LARGE',
  'STATE_MIGRATION_PENDING', 'STATE_MUTATION_CONFLICT', 'FILE_LOCK_BUSY', 'STATE_OFFLINE_LOCKED'
]);

async function main({ argv = process.argv.slice(2), logger = console, dependencies = {} } = {}) {
  let options;
  try {
    options = parseOfflineArgs(argv);
    if (options.help) {
      logger.log(USAGE);
      return 0;
    }
    const result = await runOfflineMigration(options, dependencies);
    logger.log(JSON.stringify({
      status: result.status,
      migration: result.migration,
      cleanup_lock: result.cleanup_lock,
      canonical_lock: result.canonical_lock,
      ...(result.active_provider ? { active_provider: result.active_provider } : {})
    }));
    return 0;
  } catch (error) {
    const code = PUBLIC_CODES.has(error?.code) ? error.code : 'KEEPER_AI_MIGRATION_FAILED';
    logger.error(JSON.stringify({ status: 'error', code }));
    return INVALID_CODES.has(code) ? 2 : 1;
  }
}

function runIfMain(isMain, invoke = main, setExitCode = code => { process.exitCode = code; }) {
  if (!isMain) return null;
  return invoke({ argv: process.argv.slice(2), logger: console, dependencies: {} }).then(code => {
    setExitCode(code);
    return code;
  });
}

if (require.main === module) void runIfMain(true);
module.exports = { main, runIfMain };
