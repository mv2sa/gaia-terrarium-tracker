'use strict';

// Safe, hand-rolled extraction of `run:` step command text from .github/workflows/ci.yml.
//
// This is deliberately a narrow SUBSET parser for this repository's own GitHub Actions workflow
// style (jobs -> steps list, each step either `- run: <inline>`, `- run: |` + an indented block, or
// `run:` as a sibling key after `- id:`/`- if:`), not a general YAML parser — adding `js-yaml`
// would be a new dependency, and eval-based or backtracking-heavy regex approaches are unsafe. All
// matching here is plain string/indentation arithmetic with bounded loops: no eval, no dynamic
// RegExp construction, no catastrophic-backtracking patterns.
//
// scripts/check-local-ci-parity.js is the only caller; it compares the flattened output of
// extractMeaningfulCommandLines() against scripts/local-ci/command-manifest.js's
// manifestCommandLines().

const LIST_ITEM_RUN_PATTERN = /^(\s*)-\s+run:(.*)$/;
const SIBLING_RUN_PATTERN = /^(\s*)run:(.*)$/;
const BLOCK_SCALAR_INDICATORS = new Set(['|', '|-', '|+', '>', '>-', '>+']);

// Shell scaffolding inside a multi-line `run: |` block that is never itself "a command" worth
// tracking for parity — exit-code plumbing and comments, not the gate being run.
const SCAFFOLD_LINE_PREFIXES = ['set ', 'status=', 'exit ', 'rm -rf .local-ci-tmp/vision-pytest', 'mkdir -p .local-ci-tmp'];

function leadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') {
    count += 1;
  }
  return count;
}

function unwrapMatchedQuotes(value) {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function isBlockScalarIndicator(value) {
  return value === '' || BLOCK_SCALAR_INDICATORS.has(value);
}

// Strips a trailing ` # comment` (e.g. "pip install ruff==0.15.21 # pinned for reproducibility")
// while ignoring any `#` inside single/double quotes, so a shell command that legitimately
// contains a quoted `#` is never truncated. Tracks quote state with a single bounded pass — no
// backtracking regex involved.
function stripInlineComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || value[i - 1] === ' ')) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value;
}

function isScaffoldLine(line) {
  if (line === '' || line.startsWith('#')) {
    return true;
  }
  return SCAFFOLD_LINE_PREFIXES.some(prefix => line.startsWith(prefix));
}

function matchRunKey(line) {
  const listItemMatch = LIST_ITEM_RUN_PATTERN.exec(line);
  if (listItemMatch) {
    return { indent: listItemMatch[1].length, valueText: listItemMatch[2].trim() };
  }
  const siblingMatch = SIBLING_RUN_PATTERN.exec(line);
  if (siblingMatch) {
    return { indent: siblingMatch[1].length, valueText: siblingMatch[2].trim() };
  }
  return null;
}

// Returns one entry per `run:` step: { lineNumber (1-based), lines: string[] }. `lines` has one
// element for an inline run value, or one element per non-blank line of a block-scalar run value.
function extractRunSteps(yamlText) {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const steps = [];

  for (let i = 0; i < lines.length; i += 1) {
    const match = matchRunKey(lines[i]);
    if (!match) {
      continue;
    }

    if (!isBlockScalarIndicator(match.valueText)) {
      steps.push({ lineNumber: i + 1, lines: [unwrapMatchedQuotes(stripInlineComment(match.valueText))] });
      continue;
    }

    const blockLines = [];
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j];
      if (next.trim() !== '' && leadingSpaces(next) <= match.indent) {
        break;
      }
      blockLines.push(stripInlineComment(next.trim()));
      j += 1;
    }
    steps.push({ lineNumber: i + 1, lines: blockLines });
    i = j - 1;
  }

  return steps;
}

// Flattens every step's non-scaffolding lines into one array of meaningful command strings, ready
// to compare (as a Set) against the command manifest.
function extractMeaningfulCommandLines(yamlText) {
  const commandLines = [];
  for (const step of extractRunSteps(yamlText)) {
    for (const line of step.lines) {
      if (!isScaffoldLine(line)) {
        commandLines.push(line);
      }
    }
  }
  return commandLines;
}

module.exports = { extractRunSteps, extractMeaningfulCommandLines };
