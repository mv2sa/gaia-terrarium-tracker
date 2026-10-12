'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const fileSizeGuard = require('./check-file-size');
const complexityGuard = require('./check-complexity');
const bundleGuard = require('./check-bundle-size');
const docsGuard = require('./check-docs-size');

const FILE_SOFT_CAP = fileSizeGuard.SOFT_LINE_CAP;
const FILE_HARD_CAP = fileSizeGuard.HARD_LINE_CAP;
const FUNCTION_MAX_SELF_LINES = complexityGuard.MAX_SELF_LINES;
const FUNCTION_MAX_PARAMS = complexityGuard.MAX_PARAMS;
const BUNDLE_HEADROOM_THRESHOLD = 0.10; // 10%
const DOCS_TIER1_HEADROOM_THRESHOLD = 10; // 10 lines

function resolveGeneratedFrom({ cwd = process.cwd(), execImpl = execFileSync, generatedFrom } = {}) {
  if (generatedFrom) return String(generatedFrom);
  try {
    return execImpl('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  } catch (_) {
    return 'working-tree';
  }
}

function resolveFileBaseline({ fileSizeBaseline, cwd, readFile }) {
  if (fileSizeBaseline) {
    return typeof fileSizeBaseline === 'string'
      ? fileSizeGuard.parseBaseline(fileSizeBaseline)
      : fileSizeBaseline;
  }
  try {
    return fileSizeGuard.loadBaseline({ cwd, readFileSyncImpl: readFile });
  } catch (_) {
    return { files: {} };
  }
}

// C7: an unreadable tracked file must surface as a hotspot rather than being silently dropped.
function collectUnreadableFileHotspots({ readErrors, baselineFiles, softLineCap, hardLineCap, logger, results }) {
  for (const { file, message } of readErrors) {
    const baselineLines = baselineFiles[file];
    const isGrandfathered = baselineLines !== undefined;
    const ceiling = isGrandfathered ? baselineLines : hardLineCap;
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`Warning: unable to read tracked file '${file}': ${message}`);
    }
    results.push({
      file,
      target: file,
      category: 'file',
      measured: null,
      ceiling,
      headroom: null,
      headroomRatio: null,
      softCap: softLineCap,
      hardCap: hardLineCap,
      baseline: isGrandfathered ? baselineLines : null,
      risk: 'high',
      reason: `unreadable file: ${message}`,
      status: 'unreadable'
    });
  }
}

function collectMeasuredFileHotspots({ lineCounts, baselineFiles, softLineCap, hardLineCap, results }) {
  const nearHardThreshold = Math.floor(0.85 * hardLineCap); // 1020
  for (const [file, lines] of Object.entries(lineCounts)) {
    const baselineLines = baselineFiles[file];
    const isOverSoft = lines >= softLineCap;
    const isNearHard = lines >= nearHardThreshold;
    const isGrandfathered = baselineLines !== undefined;

    if (!isOverSoft && !isNearHard && !isGrandfathered) continue;

    const ceiling = isGrandfathered ? baselineLines : hardLineCap;
    const headroom = ceiling - lines;
    const headroomRatio = ceiling > 0 ? headroom / ceiling : 0;

    let risk;
    let reason;
    if (lines > ceiling) {
      risk = 'critical';
      reason = `over-cap (exceeds ${ceiling} lines by ${lines - ceiling})`;
    } else if (lines >= hardLineCap) {
      risk = 'critical';
      reason = isGrandfathered ? `grandfathered at cap (${lines}/${ceiling})` : `at hard cap (${lines}/${ceiling})`;
    } else if (isNearHard) {
      risk = 'high';
      reason = `within 15% of hard cap (${headroom} lines headroom)`;
    } else {
      risk = 'medium';
      reason = `at/above soft cap ${softLineCap} (${headroom} lines headroom)`;
    }

    results.push({
      file,
      target: file,
      category: 'file',
      measured: lines,
      ceiling,
      headroom,
      headroomRatio,
      softCap: softLineCap,
      hardCap: hardLineCap,
      baseline: isGrandfathered ? baselineLines : null,
      risk,
      reason
    });
  }
}

function collectFileHotspots({
  cwd = process.cwd(),
  files,
  trackedFilesImpl = fileSizeGuard.trackedFiles,
  execImpl = execFileSync,
  readFile = f => fs.readFileSync(f, 'utf8'),
  fileSizeBaseline,
  softLineCap = FILE_SOFT_CAP,
  hardLineCap = FILE_HARD_CAP,
  logger = console
} = {}) {
  const baselineFiles = resolveFileBaseline({ fileSizeBaseline, cwd, readFile })?.files || {};

  const candidateFiles = files || trackedFilesImpl({ cwd, execImpl });
  const codeFiles = candidateFiles
    .map(fileSizeGuard.normalizePath)
    .filter(fileSizeGuard.isCodeFile);

  const { lineCounts, readErrors = [] } = fileSizeGuard.readLineCounts(codeFiles, { cwd, readFileSyncImpl: readFile });

  const results = [];
  collectUnreadableFileHotspots({ readErrors, baselineFiles, softLineCap, hardLineCap, logger, results });
  collectMeasuredFileHotspots({ lineCounts, baselineFiles, softLineCap, hardLineCap, results });

  results.sort((a, b) => {
    const hrA = a.headroom !== null && a.headroom !== undefined ? a.headroom : 0;
    const hrB = b.headroom !== null && b.headroom !== undefined ? b.headroom : 0;
    return hrA - hrB || a.file.localeCompare(b.file);
  });
  return results;
}

function collectFunctionHotspots({
  cwd = process.cwd(),
  files,
  complexityFiles,
  trackedFilesImpl = complexityGuard.defaultTrackedFiles,
  execImpl = execFileSync,
  readFile = f => fs.readFileSync(f, 'utf8'),
  complexityBaseline,
  maxSelfLines = FUNCTION_MAX_SELF_LINES,
  maxParams = FUNCTION_MAX_PARAMS
} = {}) {
  let baselineObj;
  if (complexityBaseline) {
    baselineObj = typeof complexityBaseline === 'string'
      ? JSON.parse(complexityBaseline)
      : complexityBaseline;
  } else {
    try {
      baselineObj = complexityGuard.loadBaseline(f => readFile(path.resolve(cwd, f)));
    } catch (_) {
      baselineObj = { functions: {} };
    }
  }
  const grandfathered = baselineObj?.functions || {};

  const candidateFiles = complexityFiles || files || trackedFilesImpl({ execImpl });
  const scannedFiles = candidateFiles
    .map(complexityGuard.normalizePath)
    .filter(complexityGuard.isScannedSource);

  const results = [];
  const nearLenThreshold = Math.ceil(0.85 * maxSelfLines); // 102 lines

  for (const file of scannedFiles) {
    let source;
    try {
      source = readFile(path.resolve(cwd, file));
    } catch (_) {
      continue;
    }
    const ast = complexityGuard.parse(source, file);
    if (!ast) continue;
    const funcs = complexityGuard.collectFunctions(source, ast);

    for (const fn of funcs) {
      if (!fn.name) continue;
      const key = `${file}::${fn.name}`;
      const baselineLimit = grandfathered[key];
      const isGrandfathered = baselineLimit !== undefined;
      const isNearLength = fn.selfLines >= nearLenThreshold;
      const isExcessParams = fn.params > maxParams;

      if (isNearLength || isExcessParams || isGrandfathered) {
        const ceiling = isGrandfathered ? baselineLimit : maxSelfLines;
        const headroom = ceiling - fn.selfLines;
        const headroomRatio = ceiling > 0 ? headroom / ceiling : 0;

        let risk;
        let reason;
        if (fn.selfLines > ceiling) {
          risk = 'critical';
          reason = `over-cap (exceeds ${ceiling} self-lines by ${fn.selfLines - ceiling})`;
        } else if (fn.selfLines >= maxSelfLines) {
          risk = isGrandfathered ? (headroom === 0 ? 'critical' : 'high') : 'critical';
          reason = isGrandfathered ? `grandfathered baseline (${fn.selfLines}/${ceiling})` : `at/over standard cap (${fn.selfLines}/${ceiling})`;
        } else if (isExcessParams) {
          risk = 'high';
          reason = `excess params (${fn.params} > ${maxParams})`;
        } else if (isNearLength) {
          risk = 'high';
          reason = `within 15% of length cap (${headroom} lines headroom)`;
        } else {
          risk = 'medium';
          reason = `grandfathered function (${headroom} lines headroom)`;
        }

        results.push({
          file,
          name: fn.name,
          target: key,
          category: 'function',
          measured: fn.selfLines,
          selfLines: fn.selfLines,
          params: fn.params,
          ceiling,
          headroom,
          headroomRatio,
          maxSelfLines,
          maxParams,
          baseline: isGrandfathered ? baselineLimit : null,
          risk,
          reason
        });
      }
    }
  }

  results.sort((a, b) => a.headroom - b.headroom || a.target.localeCompare(b.target));
  return results;
}

function createNotBuiltBundleHotspot(budget) {
  return {
    label: budget.label,
    glob: budget.glob,
    target: budget.label,
    category: 'bundle',
    measured: null,
    ceiling: budget.maxBytes,
    headroom: null,
    headroomRatio: null,
    headroomPct: 'N/A',
    status: 'not-built',
    risk: 'not-built',
    reason: 'dist/frontend not built'
  };
}

function evaluateBundleBudget(budget, { distDir, sizeOfGlobImpl, statImpl, existsImpl }) {
  const { bytes, matched } = sizeOfGlobImpl(budget.glob, {
    distDir,
    statImpl,
    existsImpl
  });

  if (matched === 0) {
    return {
      label: budget.label,
      glob: budget.glob,
      target: budget.label,
      category: 'bundle',
      measured: 0,
      ceiling: budget.maxBytes,
      headroom: budget.maxBytes,
      headroomRatio: 1,
      headroomPct: '100.0%',
      status: 'not-matched',
      risk: 'high',
      reason: 'no built file matched'
    };
  }

  const headroomBytes = budget.maxBytes - bytes;
  // Policy (.bundle-budget.json): each ceiling is the measured artifact rounded up to the next KiB
  // boundary with at least 10% headroom, i.e. ceiling >= measured * 1.1. So the near-budget signal
  // is measured-relative, not ceiling-relative.
  const headroomRatio = bytes > 0 ? headroomBytes / bytes : 0;
  const isNearBudget = headroomRatio < BUNDLE_HEADROOM_THRESHOLD;

  if (!isNearBudget) return null;

  const risk = headroomBytes < 0 ? 'critical' : 'high';
  const reason = headroomBytes < 0
    ? `over-budget by ${-headroomBytes} bytes`
    : `headroom < 10% of measured (${(headroomRatio * 100).toFixed(1)}% remaining)`;

  return {
    label: budget.label,
    glob: budget.glob,
    target: budget.label,
    category: 'bundle',
    measured: bytes,
    ceiling: budget.maxBytes,
    headroom: headroomBytes,
    headroomRatio,
    headroomPct: `${(headroomRatio * 100).toFixed(1)}%`,
    status: headroomBytes < 0 ? 'over-budget' : 'near-budget',
    risk,
    reason
  };
}

function sortBundleHotspots(results) {
  results.sort((a, b) => {
    if (a.risk === 'not-built' && b.risk !== 'not-built') return 1;
    if (b.risk === 'not-built' && a.risk !== 'not-built') return -1;
    const ratioA = a.headroomRatio ?? 1;
    const ratioB = b.headroomRatio ?? 1;
    return ratioA - ratioB || a.label.localeCompare(b.label);
  });
  return results;
}

function collectBundleHotspots({
  cwd = process.cwd(),
  bundleBudgets,
  readFile = f => fs.readFileSync(f, 'utf8'),
  sizeOfGlobImpl = bundleGuard.defaultSizeOfGlob,
  distBuiltImpl = bundleGuard.distBuilt,
  distDir = bundleGuard.DIST_DIR,
  existsImpl = fs.existsSync,
  statImpl = fs
} = {}) {
  let budgets;
  if (bundleBudgets) {
    budgets = Array.isArray(bundleBudgets) ? bundleBudgets : bundleBudgets.budgets;
  } else {
    try {
      const raw = bundleGuard.loadBudget(f => readFile(path.resolve(cwd, f)));
      budgets = raw.budgets || [];
    } catch (_) {
      budgets = [];
    }
  }

  const resolvedDistDir = path.resolve(cwd, distDir);
  const isBuilt = distBuiltImpl(existsImpl, resolvedDistDir);

  const results = [];
  for (const budget of budgets) {
    if (!isBuilt) {
      results.push(createNotBuiltBundleHotspot(budget));
      continue;
    }
    const evaluated = evaluateBundleBudget(budget, {
      distDir: resolvedDistDir,
      sizeOfGlobImpl,
      statImpl,
      existsImpl
    });
    if (evaluated) results.push(evaluated);
  }

  return sortBundleHotspots(results);
}

function collectDocHotspots({
  cwd = process.cwd(),
  docsBudgets = docsGuard.BUDGETS,
  docsRatcheted = docsGuard.RATCHETED,
  docsBaseline,
  docsSizes,
  readFile = f => fs.readFileSync(f, 'utf8'),
  countLinesImpl = docsGuard.countLines
} = {}) {
  let baselineObj;
  if (docsBaseline) {
    baselineObj = typeof docsBaseline === 'string'
      ? docsGuard.parseBaseline(docsBaseline)
      : docsBaseline;
  } else {
    try {
      const content = readFile(path.resolve(cwd, docsGuard.BASELINE_FILE));
      baselineObj = docsGuard.parseBaseline(content, { baselinePath: docsGuard.BASELINE_FILE });
    } catch (_) {
      baselineObj = { files: {} };
    }
  }
  const baselineFiles = baselineObj?.files || {};

  const getDocLines = file => {
    if (docsSizes && Object.prototype.hasOwnProperty.call(docsSizes, file)) {
      return docsSizes[file];
    }
    return countLinesImpl(readFile(path.resolve(cwd, file)));
  };

  const results = [];
  tier1DocHotspots({ docsBudgets, getDocLines, results });
  tier2DocHotspots({ docsRatcheted, baselineFiles, getDocLines, results });

  results.sort((a, b) => a.headroom - b.headroom || a.file.localeCompare(b.file));
  return results;
}

// Tier 1: BUDGETS hard caps.
function tier1DocHotspots({ docsBudgets, getDocLines, results }) {
  for (const [file, budget] of Object.entries(docsBudgets)) {
    let actual;
    try {
      actual = getDocLines(file);
    } catch (_) {
      continue;
    }
    const headroom = budget - actual;
    const headroomRatio = budget > 0 ? headroom / budget : 0;

    if (headroom < DOCS_TIER1_HEADROOM_THRESHOLD) {
      let risk;
      let reason;
      if (headroom < 0) {
        risk = 'critical';
        reason = `over-budget by ${-headroom} lines`;
      } else {
        risk = 'high';
        reason = `Tier-1 budget headroom < 10 lines (${headroom} left)`;
      }

      results.push({
        file,
        target: file,
        category: 'doc',
        tier: 1,
        measured: actual,
        ceiling: budget,
        headroom,
        headroomRatio,
        baseline: null,
        risk,
        reason
      });
    }
  }
}

// Tier 2: RATCHETED shrink-only documents.
function tier2DocHotspots({ docsRatcheted, baselineFiles, getDocLines, results }) {
  for (const file of docsRatcheted) {
    let actual;
    try {
      actual = getDocLines(file);
    } catch (_) {
      continue;
    }
    const recorded = baselineFiles[file];
    if (recorded === undefined) {
      results.push({
        file,
        target: file,
        category: 'doc',
        tier: 2,
        measured: actual,
        ceiling: actual,
        headroom: 0,
        headroomRatio: 0,
        baseline: null,
        risk: 'critical',
        reason: 'missing baseline entry'
      });
      continue;
    }

    const headroom = recorded - actual;
    const headroomRatio = recorded > 0 ? headroom / recorded : 0;

    if (actual >= recorded) {
      let risk;
      let reason;
      if (actual > recorded) {
        risk = 'critical';
        reason = `grew beyond baseline by ${actual - recorded} lines`;
      } else {
        risk = 'high';
        reason = 'Tier-2 at ratcheted baseline (0 headroom)';
      }

      results.push({
        file,
        target: file,
        category: 'doc',
        tier: 2,
        measured: actual,
        ceiling: recorded,
        headroom,
        headroomRatio,
        baseline: recorded,
        risk,
        reason
      });
    }
  }
}

function compileHotspots({ files = [], functions = [], bundles = [], docs = [] } = {}) {
  const all = [...files, ...functions, ...bundles, ...docs];

  all.sort((a, b) => {
    const aNotBuilt = a.risk === 'not-built';
    const bNotBuilt = b.risk === 'not-built';
    if (aNotBuilt && !bNotBuilt) return 1;
    if (bNotBuilt && !aNotBuilt) return -1;
    if (aNotBuilt && bNotBuilt) {
      return (a.target || '').localeCompare(b.target || '');
    }

    const ratioA = a.headroomRatio !== null && a.headroomRatio !== undefined ? a.headroomRatio : 1;
    const ratioB = b.headroomRatio !== null && b.headroomRatio !== undefined ? b.headroomRatio : 1;
    if (ratioA !== ratioB) {
      return ratioA - ratioB;
    }

    const targetA = a.target || a.file || a.label || '';
    const targetB = b.target || b.file || b.label || '';
    return targetA.localeCompare(targetB);
  });

  return all;
}

function collectNearBudget(options = {}) {
  const cwd = options.cwd || process.cwd();
  const generatedFrom = resolveGeneratedFrom({ cwd, execImpl: options.execImpl, generatedFrom: options.generatedFrom });

  const files = collectFileHotspots({ ...options, cwd });
  const functions = collectFunctionHotspots({ ...options, cwd });
  const bundles = collectBundleHotspots({ ...options, cwd });
  const docs = collectDocHotspots({ ...options, cwd });
  const hotspots = compileHotspots({ files, functions, bundles, docs });

  return {
    generatedFrom,
    files,
    functions,
    bundles,
    docs,
    hotspots,
    summary: {
      filesCount: files.length,
      functionsCount: functions.length,
      bundlesCount: bundles.length,
      docsCount: docs.length,
      totalCount: hotspots.length
    }
  };
}

function formatMarkdown(data) {
  const hotspots = data.hotspots || compileHotspots(data);
  const lines = [];
  lines.push('# Near-Budget Hotspot Inventory');
  lines.push('');
  lines.push(`Generated from: \`${data.generatedFrom || 'working-tree'}\``);
  lines.push('');
  lines.push(`Total hotspots: **${hotspots.length}** (Files: ${data.files.length}, Functions: ${data.functions.length}, Bundles: ${data.bundles.length}, Docs: ${data.docs.length})`);
  lines.push('');

  if (hotspots.length === 0) {
    lines.push('No near-budget hotspots detected.');
    return lines.join('\n');
  }

  lines.push('| Rank | Risk | Category | Target | Measured | Ceiling | Headroom | Notes |');
  lines.push('| ---: | :--- | :--- | :--- | ---: | ---: | ---: | :--- |');

  hotspots.forEach((h, index) => {
    const rank = index + 1;
    const risk = String(h.risk || '').toUpperCase();
    const category = h.category;
    const target = h.target || h.file || h.label;

    let measuredStr;
    let ceilingStr;
    let headroomStr;

    const linesWord = h.headroom === 1 || h.headroom === -1 ? 'line' : 'lines';
    if (category === 'bundle') {
      if (h.risk === 'not-built') {
        measuredStr = 'not-built';
        ceilingStr = `${(h.ceiling / 1024).toFixed(1)} KB`;
        headroomStr = 'N/A';
      } else {
        measuredStr = `${(h.measured / 1024).toFixed(1)} KB`;
        ceilingStr = `${(h.ceiling / 1024).toFixed(1)} KB`;
        headroomStr = `${(h.headroom / 1024).toFixed(1)} KB (${h.headroomPct})`;
      }
    } else if (h.status === 'unreadable') {
      measuredStr = 'unreadable';
      ceilingStr = `${h.ceiling} lines`;
      headroomStr = 'N/A';
    } else {
      measuredStr = `${h.measured} lines`;
      ceilingStr = `${h.ceiling} lines`;
      const pct = (h.headroomRatio * 100).toFixed(1);
      headroomStr = `${h.headroom} ${linesWord} (${pct}%)`;
    }

    const notes = h.reason || '';
    lines.push(`| ${rank} | ${risk} | ${category} | \`${target}\` | ${measuredStr} | ${ceilingStr} | ${headroomStr} | ${notes} |`);
  });

  return lines.join('\n');
}

function formatSummary(data) {
  const hotspots = data.hotspots || compileHotspots(data);
  const lines = [];
  lines.push('Near-budget inventory:');
  lines.push(`- Files: ${data.files.length} hotspot(s)`);
  lines.push(`- Functions: ${data.functions.length} hotspot(s)`);
  lines.push(`- Bundles: ${data.bundles.length} hotspot(s)`);
  lines.push(`- Docs: ${data.docs.length} hotspot(s)`);
  lines.push(`Total: ${hotspots.length} hotspot(s) approaching enforced limits.`);
  lines.push('');

  if (hotspots.length > 0) {
    lines.push('Top hotspots:');
    const top = hotspots.slice(0, 10);
    top.forEach((h, i) => {
      const target = h.target || h.file || h.label;
      const risk = String(h.risk || '').toUpperCase();
      let hr;
      if (h.category === 'bundle') {
        hr = h.risk === 'not-built' ? 'not-built' : `${h.headroomPct} headroom`;
      } else if (h.status === 'unreadable') {
        hr = 'unreadable';
      } else {
        hr = `${h.headroom} lines headroom (${(h.headroomRatio * 100).toFixed(1)}%)`;
      }
      const measuredRatio = h.status === 'unreadable' ? `unreadable/${h.ceiling}` : `${h.measured}/${h.ceiling}`;
      lines.push(`  ${i + 1}. [${risk}] ${h.category}: ${target} — ${measuredRatio} (${hr})`);
    });
    if (hotspots.length > 10) {
      lines.push(`  ... and ${hotspots.length - 10} more (use --markdown or --json for full list)`);
    }
  }
  return lines.join('\n');
}

function main({
  argv = process.argv.slice(2),
  logger = console,
  exit = process.exit,
  cwd = process.cwd(),
  ...injectables
} = {}) {
  const isJson = argv.includes('--json');
  const isMarkdown = argv.includes('--markdown');
  const shouldFail = argv.includes('--fail');

  let result;
  try {
    result = collectNearBudget({ cwd, ...injectables });
  } catch (err) {
    logger.error(`Near-budget audit failed: ${err.message}`);
    return exit(1);
  }

  if (isJson) {
    logger.log(JSON.stringify({
      generatedFrom: result.generatedFrom,
      files: result.files,
      functions: result.functions,
      bundles: result.bundles,
      docs: result.docs
    }, null, 2));
  } else if (isMarkdown) {
    logger.log(formatMarkdown(result));
  } else {
    logger.log(formatSummary(result));
  }

  const hasHotspots = result.hotspots.length > 0;
  if (shouldFail && hasHotspots) {
    return exit(1);
  }
  return exit(0);
}

if (require.main === module) {
  main();
}

module.exports = {
  FILE_SOFT_CAP,
  FILE_HARD_CAP,
  FUNCTION_MAX_SELF_LINES,
  FUNCTION_MAX_PARAMS,
  BUNDLE_HEADROOM_THRESHOLD,
  DOCS_TIER1_HEADROOM_THRESHOLD,
  resolveGeneratedFrom,
  collectFileHotspots,
  collectFunctionHotspots,
  collectBundleHotspots,
  collectDocHotspots,
  compileHotspots,
  collectNearBudget,
  formatMarkdown,
  formatSummary,
  main
};
