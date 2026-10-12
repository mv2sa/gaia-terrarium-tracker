#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { probeStartup } = require('./evergreen/startup-probe');
const { readMarker } = require('./evergreen/app-data-format-marker');
const { createBaselineMarkdownRenderer } = require('./evergreen/baseline-markdown-renderer');

function parseArgs(argv) {
  if (argv.length !== 2 || argv[0] !== '--config' || !argv[1]) {
    throw new Error('Usage: evergreen-startup-probe-cli --config <json>.');
  }
  return argv[1];
}

function run(config) {
  process.env.TERRARIUM_HELPERS_ONLY = '1';
  if (config.notesDir) process.env.NOTES_DIR = config.notesDir;
  if (config.installationTimezone) process.env.TZ = config.installationTimezone;
  return probeStartup({
    ...config,
    markerReader: () => readMarker({ stateDir: config.stateDir }),
    renderMarkdown: createBaselineMarkdownRenderer()
  });
}

function main(argv = process.argv.slice(2), io = process) {
  try {
    const config = JSON.parse(fs.readFileSync(parseArgs(argv), 'utf8'));
    io.stdout.write(`${JSON.stringify(run(config))}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`Evergreen image startup probe failed: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { parseArgs, run, main };
