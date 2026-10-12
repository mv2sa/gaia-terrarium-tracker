'use strict';

// Narrow extraction of the `docker/build-push-action` step's `with:` block from a release
// workflow YAML file (Amora 2.0 A2-12.3, docs/release-distribution.md §4/§7).
//
// Deliberately mirrors scripts/local-ci/workflow-run-steps.js's hand-rolled, bounded-loop
// parsing style for this repository's own file conventions — not a generic YAML parser (adding
// `js-yaml` would be a new dependency), and no eval/backtracking-regex construction. A future
// parity checker will compare this function's output against
// scripts/release-ci/command-manifest.js's workflowLines().

const USES_BUILD_PUSH_PATTERN = /^\s*(?:-\s+)?uses:\s*docker\/build-push-action@/;
const WITH_KEY_PATTERN = /^(\s*)with:\s*$/;
const MAPPING_LINE_PATTERN = /^(\s*)([A-Za-z0-9_-]+):(.*)$/;
const BLOCK_SCALAR_INDICATORS = new Set(['|', '|-', '|+', '>', '>-', '>+']);
const NEW_STEP_PATTERN = /^\s*-\s/;

function leadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') {
    count += 1;
  }
  return count;
}

function isBlockScalarIndicator(value) {
  return BLOCK_SCALAR_INDICATORS.has(value.trim());
}

function findWithBlockStart(lines, usesIndex) {
  const usesIndent = leadingSpaces(lines[usesIndex]);
  for (let i = usesIndex + 1; i < lines.length; i += 1) {
    if (WITH_KEY_PATTERN.test(lines[i])) {
      return i;
    }
    const line = lines[i];
    if (line.trim() === '') continue;
    if (NEW_STEP_PATTERN.test(line) || leadingSpaces(line) <= usesIndent) {
      return -1;
    }
  }
  return -1;
}

function collectBlockScalarLines(lines, startIndex, keyIndent) {
  const collected = [];
  let i = startIndex;
  while (i < lines.length) {
    const next = lines[i];
    if (next.trim() !== '' && leadingSpaces(next) <= keyIndent) break;
    if (next.trim() !== '') collected.push(next.trim());
    i += 1;
  }
  return { collected, nextIndex: i };
}

// Returns the flattened, meaningful lines of the build step's `with:` mapping — one line per
// simple `key: value` entry, and one line per non-blank content line of any block-scalar value
// (e.g. `build-args: |`) — or `null` if no `docker/build-push-action` step (or its `with:` key)
// is found at all.
function extractBuildStepWithLines(yamlText) {
  if (typeof yamlText !== 'string') return null;
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const usesIndex = lines.findIndex(line => USES_BUILD_PUSH_PATTERN.test(line));
  if (usesIndex === -1) return null;

  const withIndex = findWithBlockStart(lines, usesIndex);
  if (withIndex === -1) return null;

  const withIndent = leadingSpaces(lines[withIndex]);
  const result = [];
  let i = withIndex + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const indent = leadingSpaces(line);
    if (indent <= withIndent) break;

    const mapMatch = MAPPING_LINE_PATTERN.exec(line);
    if (!mapMatch) {
      i += 1;
      continue;
    }
    const keyIndent = mapMatch[1].length;
    const key = mapMatch[2];
    const value = mapMatch[3].trim();

    if (isBlockScalarIndicator(value)) {
      const { collected, nextIndex } = collectBlockScalarLines(lines, i + 1, keyIndent);
      result.push(...collected);
      i = nextIndex;
      continue;
    }

    result.push(`${key}: ${value}`);
    i += 1;
  }
  return result;
}

module.exports = { extractBuildStepWithLines };
