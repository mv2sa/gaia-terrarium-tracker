#!/usr/bin/env node
'use strict';

// Thin entry point for the local-CI orchestrator (Project Amora 2.0, A2-03).
//
// Usage: node scripts/local-ci.js [stage ...] [--only <stage>] [--from <stage>] [--bootstrap]
//        [--keep-going]
// With no stage arguments (or a single "all"), runs every stage in canonical order:
// structure, lint, node, frontend, python, browser, visual.
//
// See scripts/local-ci/cli.js for argument parsing and cross-stage sequencing, and
// scripts/local-ci/command-manifest.js for the exact command-to-ci.yml mapping.

const { main } = require('./local-ci/cli');
const { acquireHeavyRunLease } = require('./local-ci/resource-readiness');

if (require.main === module) {
  main({ acquireHeavyRunLeaseImpl: acquireHeavyRunLease });
}

module.exports = { main };
