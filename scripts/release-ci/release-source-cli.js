#!/usr/bin/env node
'use strict';

const { prepareReleaseSource, cleanupReleaseSource } = require('./release-source');

function parseArgs(argv) {
  if (argv.length === 2 && argv[0] === '--prepare') return { action: 'prepare', value: argv[1] };
  if (argv.length === 2 && argv[0] === '--cleanup') return { action: 'cleanup', value: argv[1] };
  throw new Error('Usage: release-source-cli --prepare <version> | --cleanup <worktree>');
}

function main(argv = process.argv.slice(2), io = process) {
  try {
    const args = parseArgs(argv);
    if (args.action === 'cleanup') cleanupReleaseSource({ worktree: args.value });
    else io.stdout.write(`${JSON.stringify(prepareReleaseSource({ version: args.value }))}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`Release source verification failed: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { parseArgs, main };
