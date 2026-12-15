'use strict';

const path = require('path');
const { createRequire } = require('module');
const jestRequire = createRequire(require.resolve('jest/bin/jest'));
const { default: TestSequencer } = jestRequire('@jest/test-sequencer');

// Cold snapshots have no duration history. These small suites do real process,
// Git and toolset work; starting them by file size leaves a long serial tail.
// Hints only rank discovered suites. Never select tests or read gate evidence.
const priority = [
  'tests/delivery-release-reservation-v2-native.test.js',
  'tests/delivery-project-closeout-v2-native.test.js',
  'tests/blue-whale-bw-c20-pilot-care-continuity-process.test.js',
  'tests/delivery-project-closeout-v2-acceptance.test.js',
  'tests/blue-whale-bw-c20-pilot-weight-preference-process.test.js',
  'tests/delivery-release-reservation-v2-core.test.js',
  'tests/delivery-release-reservation-v2-native-refusal.test.js'
];

function rank(test) {
  const file = path.relative(test.context.config.rootDir, test.path).split(path.sep).join('/');
  const index = priority.indexOf(file);
  return { test, file, priority: index < 0 ? priority.length : index, size: test.context.hasteFS.getSize(test.path) ?? 0 };
}

module.exports = class FullSequencer extends TestSequencer {
  sort(tests) {
    return tests.map(rank).sort((a, b) => a.priority - b.priority || b.size - a.size ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)).map(entry => entry.test);
  }
};
