const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BASELINE_FILE = '.knip-baseline.json';
const KNIP_ARGS = ['--reporter', 'json', '--no-config-hints'];
const IGNORED_ITEM_FIELDS = new Set(['line', 'col', 'pos', 'loc', 'range']);
const FALLBACK_FILE = '<workspace>';
const FALLBACK_NAME = '<unknown>';

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeText(value) {
  return normalizePath(String(value || '').trim());
}

function stripIgnoredFields(value) {
  if (Array.isArray(value)) {
    return value.map(stripIgnoredFields);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !IGNORED_ITEM_FIELDS.has(key))
        .map(([key, val]) => [key, stripIgnoredFields(val)])
    );
  }
  return value;
}

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function itemValue(item, keys) {
  if (!item || typeof item !== 'object') return '';
  for (const key of keys) {
    const value = item[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return value;
    }
  }
  return '';
}

function findingFile(baseFile, issueType, item) {
  const itemFile = itemValue(item, ['file', 'path']);
  if (itemFile) return normalizePath(itemFile);
  if (baseFile) return normalizePath(baseFile);
  if (issueType === 'files' && typeof item === 'string') return normalizePath(item);
  return FALLBACK_FILE;
}

function findingName(issueType, item) {
  if (item === null || item === undefined) return FALLBACK_NAME;
  if (typeof item !== 'object') return normalizeText(item) || FALLBACK_NAME;

  const directName = itemValue(item, [
    'name',
    'symbol',
    'member',
    'dependency',
    'packageName',
    'binary',
    'id',
    'file',
    'path'
  ]);
  if (directName) return normalizeText(directName);

  // Strip positional fields recursively so array-shaped findings (e.g. knip
  // `duplicates`/`cycles`, whose items are arrays of {name,line,col,pos}) yield a
  // line-independent key like the single-object categories do.
  return stableStringify(stripIgnoredFields(item)) || `${issueType}:${FALLBACK_NAME}`;
}

function findingKey(baseFile, issueType, item) {
  return `${findingFile(baseFile, issueType, item)}::${issueType}::${findingName(issueType, item)}`;
}

function normalizeFindingKey(key) {
  const parts = String(key || '').trim().split('::');
  if (parts.length < 3 || parts.some(part => part.trim() === '')) {
    throw new Error(`Invalid baseline finding key: ${key}`);
  }
  const [file, issueType, ...nameParts] = parts;
  return `${normalizePath(file.trim())}::${issueType.trim()}::${nameParts.join('::').trim()}`;
}

function parseKnipOutput(output) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch (err) {
    throw new Error(`Unable to parse knip JSON output: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.issues)) {
    throw new Error('Knip JSON output must contain an "issues" array');
  }

  const findings = [];
  for (const issue of parsed.issues) {
    if (!issue || typeof issue !== 'object') continue;
    const baseFile = normalizePath(issue.file || '');
    for (const issueType of Object.keys(issue).filter(key => key !== 'file').sort()) {
      const items = issue[issueType];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        findings.push(findingKey(baseFile, issueType, item));
      }
    }
  }

  return Array.from(new Set(findings.map(normalizeFindingKey))).sort();
}

function parseBaseline(content, { baselinePath = BASELINE_FILE } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`Unable to parse ${baselinePath}: ${err.message}`);
  }

  const rawFindings = Array.isArray(parsed) ? parsed : parsed && parsed.findings;
  if (!Array.isArray(rawFindings)) {
    throw new Error(`${baselinePath} must contain a "findings" array`);
  }

  const findings = [];
  rawFindings.forEach((entry, index) => {
    if (typeof entry !== 'string') {
      throw new Error(`${baselinePath} finding at index ${index} must be a string`);
    }
    findings.push(normalizeFindingKey(entry));
  });

  return { findings: Array.from(new Set(findings)).sort() };
}

function loadBaseline({
  cwd = process.cwd(),
  baselinePath = BASELINE_FILE,
  readFileSyncImpl = fs.readFileSync
} = {}) {
  const fullPath = path.resolve(cwd, baselinePath);
  return parseBaseline(readFileSyncImpl(fullPath, 'utf8'), { baselinePath });
}

function outputToString(output) {
  if (output === undefined || output === null) return '';
  return Buffer.isBuffer(output) ? output.toString('utf8') : String(output);
}

function runKnip({ cwd = process.cwd(), execImpl = execFileSync } = {}) {
  try {
    return execImpl('knip', KNIP_ARGS, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    const stdout = outputToString(err && (err.stdout || (err.output && err.output[1])));
    if (stdout.trim()) return stdout;
    const stderr = outputToString(err && (err.stderr || (err.output && err.output[2]))).trim();
    throw new Error(`Unable to run knip: ${err.message}${stderr ? `\n${stderr}` : ''}`);
  }
}

function checkDeadcode(currentFindings, baseline) {
  const current = Array.from(new Set(currentFindings.map(normalizeFindingKey))).sort();
  const baselineFindings = Array.isArray(baseline) ? baseline : baseline.findings;
  const baselineEntries = Array.from(new Set(baselineFindings.map(normalizeFindingKey))).sort();
  const baselineSet = new Set(baselineEntries);
  const currentSet = new Set(current);
  const newFindings = current.filter(finding => !baselineSet.has(finding));
  const resolvedFindings = baselineEntries.filter(finding => !currentSet.has(finding));

  return {
    ok: newFindings.length === 0,
    currentFindings: current,
    baselineFindings: baselineEntries,
    currentCount: current.length,
    baselineCount: baselineEntries.length,
    newFindings,
    resolvedFindings
  };
}

function formatFinding(key) {
  const [file, issueType, ...nameParts] = normalizeFindingKey(key).split('::');
  return `- ${file} [${issueType}] ${nameParts.join('::')}`;
}

function printResult(result, { logger = console } = {}) {
  logger.log('\nKnip dead-code ratchet gate');
  logger.log(`Current findings: ${result.currentCount}; baseline entries: ${result.baselineCount}.`);

  if (result.resolvedFindings.length > 0) {
    logger.log('\nBaseline cleanup opportunities:');
    result.resolvedFindings.forEach(finding => {
      logger.log(`${formatFinding(finding)} (no longer reported; prune it from ${BASELINE_FILE})`);
    });
  }

  if (result.newFindings.length > 0) {
    logger.error(`\nNew knip finding(s) not in ${BASELINE_FILE}:`);
    result.newFindings.forEach(finding => logger.error(formatFinding(finding)));
    logger.error('\nRemove the dead code or intentionally update the baseline only for grandfathered static-analysis blind spots.');
  }

  if (result.ok) {
    logger.log('\nKnip dead-code ratchet passed.');
  } else {
    logger.error('\nKnip dead-code ratchet failed.');
  }
}

function main({
  cwd = process.cwd(),
  execImpl = execFileSync,
  readFileSyncImpl = fs.readFileSync,
  logger = console,
  exit = process.exit
} = {}) {
  let result;
  try {
    const currentFindings = parseKnipOutput(runKnip({ cwd, execImpl }));
    const baseline = loadBaseline({ cwd, readFileSyncImpl });
    result = checkDeadcode(currentFindings, baseline);
    printResult(result, { logger });
  } catch (err) {
    logger.error(`Knip dead-code ratchet failed to run: ${err.message}`);
    exit(1);
    return undefined;
  }
  exit(result.ok ? 0 : 1);
  return result;
}

if (require.main === module) {
  main();
}

module.exports = {
  BASELINE_FILE,
  KNIP_ARGS,
  normalizePath,
  stableStringify,
  findingFile,
  findingName,
  findingKey,
  normalizeFindingKey,
  parseKnipOutput,
  parseBaseline,
  loadBaseline,
  outputToString,
  runKnip,
  checkDeadcode,
  formatFinding,
  printResult,
  main
};
