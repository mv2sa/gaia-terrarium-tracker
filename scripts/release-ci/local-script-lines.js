'use strict';

// Narrow extraction of the `docker buildx build ... .` invocation's flag lines from a local
// release build script (Amora 2.0 A2-12.3, docs/release-distribution.md §4/§7).
//
// Mirrors scripts/local-ci/workflow-run-steps.js's and
// scripts/release-ci/workflow-build-step.js's narrow, hand-rolled, bounded-loop parsing style
// for this repository's own file conventions — not a generic shell parser, no eval, no
// backtracking-regex construction. A future parity checker will compare this function's output
// against scripts/release-ci/command-manifest.js's localLines().

const BUILD_START_PATTERN = /^\s*docker buildx build\s*\\?\s*$/;

function stripTrailingContinuation(line) {
  const trimmed = line.trim();
  return trimmed.endsWith('\\') ? trimmed.slice(0, -1).trim() : trimmed;
}

// Returns the trimmed, continuation-stripped flag lines after `docker buildx build`, including
// the final bare `.` build-context argument, or `null` if no complete invocation is found.
function extractBuildFlagLines(scriptText) {
  if (typeof scriptText !== 'string') return null;
  const lines = scriptText.replace(/\r\n/g, '\n').split('\n');
  const startIndex = lines.findIndex(line => BUILD_START_PATTERN.test(line));
  if (startIndex === -1) return null;

  const flagLines = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const stripped = stripTrailingContinuation(lines[i]);
    if (stripped === '.') return [...flagLines, stripped];
    if (stripped !== '') flagLines.push(stripped);
  }
  return null;
}

module.exports = { extractBuildFlagLines };
