'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_SOURCE_FILES = 6;
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_TOTAL_BYTES = 6 * 1024 * 1024;
const MAX_JSON_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_DIAGNOSTIC_BYTES = 2048;

const SOURCE_FILES = [
  { key: 'outerTrace', name: 'outer-trace.log', pattern: /^trace-[0-9a-f]{12}\.log$/i },
  { key: 'nestedProbe', name: 'nested-probe.trace', exact: 'nested-probe.trace' },
  { key: 'workerConfig', name: 'worker-config.json', exact: 'worker-config.json' },
  { key: 'workerOutput', name: 'worker-output.json', exact: 'worker-output.json' },
  { key: 'timeFile', name: 'time.log', pattern: /^time-[0-9a-f]{12}\.log$/i }
];

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function safeNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function safeStatus(value) {
  return value === 'COMPLETE' || value === 'INCOMPLETE' ? value : null;
}

function safeSignal(value) {
  if (value == null) return null;
  return typeof value === 'string' && /^SIG[A-Z0-9]+$/.test(value) ? value : 'OTHER';
}

function buildDiagnostic({ result, analysis, analysisUnavailable, retentionStatus, artifactDirectory, retainedFiles, reasons }) {
  const root = analysis?.rootNodeOverall || {};
  return {
    kind: 'qualification-trace-failure',
    artifactDirectory: artifactDirectory || null,
    retentionStatus,
    retainedFiles: [...retainedFiles].slice(0, MAX_SOURCE_FILES + 2),
    reasons: [...new Set(reasons)].slice(0, 8),
    workflowSuccess: typeof result?.workflowSuccess === 'boolean' ? result.workflowSuccess : null,
    measurementStatus: safeStatus(result?.measurementStatus),
    normalizedTraceStatus: safeStatus(analysis?.normalizedTraceStatus),
    partitionStatus: safeStatus(analysis?.partitionStatus),
    counterIntegrity: typeof analysis?.counterIntegrity === 'boolean' ? analysis.counterIntegrity : null,
    rootCounters: {
      unresolved: safeNumber(root.unresolvedResumed),
      unfinished: safeNumber(root.unfinishedRemaining),
      unparsed: safeNumber(root.unparsedSourceCalls),
      unknown: safeNumber(root.unknownSourceFds)
    },
    executionCode: Number.isSafeInteger(result?.execResult?.code) ? result.execResult.code : null,
    signal: safeSignal(result?.execResult?.signal),
    truncated: typeof result?.execResult?.truncated === 'boolean' ? result.execResult.truncated : null,
    analysisUnavailable: analysisUnavailable === true
  };
}

function boundedDiagnosticJson(diagnostic) {
  let value = JSON.stringify(diagnostic);
  if (Buffer.byteLength(value) <= MAX_DIAGNOSTIC_BYTES) return value;
  value = JSON.stringify({
    kind: diagnostic.kind,
    artifactDirectory: diagnostic.artifactDirectory ? path.basename(diagnostic.artifactDirectory) : null,
    retentionStatus: diagnostic.retentionStatus,
    measurementStatus: diagnostic.measurementStatus,
    normalizedTraceStatus: diagnostic.normalizedTraceStatus,
    partitionStatus: diagnostic.partitionStatus,
    counterIntegrity: diagnostic.counterIntegrity,
    rootCounters: diagnostic.rootCounters,
    executionCode: diagnostic.executionCode,
    signal: diagnostic.signal,
    truncated: diagnostic.truncated,
    analysisUnavailable: diagnostic.analysisUnavailable,
    diagnosticTruncated: true
  });
  return Buffer.byteLength(value) <= MAX_DIAGNOSTIC_BYTES ? value : JSON.stringify({ kind: diagnostic.kind, retentionStatus: 'INCOMPLETE', diagnosticTruncated: true });
}

function retentionReason(error) {
  return ['fixture-root-invalid', 'retention-parent-invalid', 'outside-fixture', 'source-symlink',
    'source-not-regular', 'source-name-not-allowed', 'source-missing', 'source-file-limit',
    'source-file-too-large', 'source-budget-exceeded', 'json-too-large', 'total-budget-exceeded',
    'retention-io-failure'].includes(error?.code) ? error.code : 'retention-io-failure';
}

function retentionError(code) {
  return Object.assign(new Error(code), { code });
}

function readAllowedSource({ fsImpl, fixtureRoot, sourcePath, expectedName, namePattern, maxBytes }) {
  if (typeof sourcePath !== 'string' || !sourcePath) throw retentionError('source-missing');
  const lexicalRoot = path.resolve(fixtureRoot);
  const lexicalPath = path.resolve(sourcePath);
  if (!isWithin(lexicalRoot, lexicalPath)) throw retentionError('outside-fixture');
  const basename = path.basename(lexicalPath);
  if ((expectedName && basename !== expectedName) || (namePattern && !namePattern.test(basename))) {
    throw retentionError('source-name-not-allowed');
  }
  const stat = fsImpl.lstatSync(lexicalPath);
  if (stat.isSymbolicLink()) throw retentionError('source-symlink');
  if (!stat.isFile()) throw retentionError('source-not-regular');
  const realPath = fsImpl.realpathSync(lexicalPath);
  const realRoot = fsImpl.realpathSync(fixtureRoot);
  if (!isWithin(realRoot, realPath)) throw retentionError('outside-fixture');
  if (stat.size > maxBytes) throw retentionError('source-file-too-large');

  let fd;
  try {
    const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0);
    fd = fsImpl.openSync(lexicalPath, flags);
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile()) throw retentionError('source-not-regular');
    if (opened.size > maxBytes) throw retentionError('source-file-too-large');
    return fsImpl.readFileSync(fd);
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

function writePrivateFile(fsImpl, directory, name, contents) {
  const destination = path.join(directory, name);
  let fd;
  try {
    fd = fsImpl.openSync(destination, fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT |
      fsImpl.constants.O_EXCL | (fsImpl.constants.O_NOFOLLOW || 0), 0o600);
    fsImpl.writeFileSync(fd, contents);
    fsImpl.fchmodSync(fd, 0o600);
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

function retainTraceFailure({ fixtureRoot, result, analysis, analysisUnavailable = false,
  failureDirParent = os.tmpdir(), fsImpl = fs } = {}) {
  const retainedFiles = [];
  const reasons = [];
  let artifactDirectory = null;
  let sourceBytes = 0;
  let totalBytes = 0;
  let sourceCount = 0;

  const note = error => { reasons.push(retentionReason(error)); };
  try {
    const realRoot = fsImpl.realpathSync(fixtureRoot);
    const tmpRoot = fsImpl.realpathSync(os.tmpdir());
    const realParent = fsImpl.realpathSync(failureDirParent);
    if (!isWithin(tmpRoot, realParent) || isWithin(realRoot, realParent)) throw retentionError('retention-parent-invalid');
    artifactDirectory = fsImpl.mkdtempSync(path.join(realParent, 'bw-qualification-trace-failure-'));
    fsImpl.chmodSync(artifactDirectory, 0o700);
    const realArtifactDirectory = fsImpl.realpathSync(artifactDirectory);
    if (isWithin(realRoot, realArtifactDirectory) || !isWithin(tmpRoot, realArtifactDirectory)) throw retentionError('retention-parent-invalid');

    for (const spec of SOURCE_FILES) {
      if (sourceCount >= MAX_SOURCE_FILES) {
        note(retentionError('source-file-limit'));
        break;
      }
      const sourcePath = spec.key === 'nestedProbe' ? path.join(fixtureRoot, 'nested-probe.trace')
        : spec.key === 'workerConfig' ? path.join(fixtureRoot, 'worker-config.json')
          : spec.key === 'workerOutput' ? path.join(fixtureRoot, 'worker-output.json')
            : spec.key === 'outerTrace' ? result?.traceFile : result?.timeFile;
      try {
        const bytes = readAllowedSource({ fsImpl, fixtureRoot, sourcePath, expectedName: spec.exact,
          namePattern: spec.pattern, maxBytes: MAX_SOURCE_FILE_BYTES });
        if (sourceBytes + bytes.length > MAX_SOURCE_TOTAL_BYTES || totalBytes + bytes.length > MAX_TOTAL_BYTES) {
          note(retentionError('source-budget-exceeded'));
          continue;
        }
        writePrivateFile(fsImpl, artifactDirectory, spec.name, bytes);
        sourceCount += 1;
        sourceBytes += bytes.length;
        totalBytes += bytes.length;
        retainedFiles.push(spec.name);
      } catch (error) {
        note(error);
      }
    }

    for (const [name, value] of [['returned-result.json', result], ['trace-analysis.json', analysis || { available: false }]]) {
      try {
        const bytes = Buffer.from(JSON.stringify(value === undefined ? null : value));
        if (bytes.length > MAX_JSON_FILE_BYTES) {
          note(retentionError('json-too-large'));
          continue;
        }
        if (totalBytes + bytes.length > MAX_TOTAL_BYTES) {
          note(retentionError('total-budget-exceeded'));
          continue;
        }
        writePrivateFile(fsImpl, artifactDirectory, name, bytes);
        totalBytes += bytes.length;
        retainedFiles.push(name);
      } catch (error) {
        note(error);
      }
    }
  } catch (error) {
    note(error);
  }

  const retentionStatus = reasons.length === 0 && retainedFiles.length === SOURCE_FILES.length + 2 ? 'COMPLETE' : 'INCOMPLETE';
  const diagnostic = buildDiagnostic({ result, analysis, analysisUnavailable, retentionStatus, artifactDirectory, retainedFiles, reasons });
  return { artifactDirectory, diagnostic, diagnosticJson: boundedDiagnosticJson(diagnostic) };
}

async function runWithTraceFailureRetention({ assertion, ...options }) {
  try {
    return await assertion();
  } catch (originalFailure) {
    let diagnosticJson = '{"kind":"qualification-trace-failure","artifactDirectory":null,"retentionStatus":"INCOMPLETE","retainedFiles":[],"reasons":["retention-io-failure"]}';
    try {
      diagnosticJson = retainTraceFailure(options).diagnosticJson;
    } catch (_) {
      // Retention and diagnostic failures must never replace the original assertion failure.
    }
    try {
      (options.writeDiagnostic || (line => process.stderr.write(`${line}\n`)))(diagnosticJson);
    } catch (_) {
      // Parent-captured diagnostics are best effort; always rethrow the original error object.
    }
    throw originalFailure;
  }
}

module.exports = {
  MAX_DIAGNOSTIC_BYTES,
  MAX_JSON_FILE_BYTES,
  MAX_SOURCE_FILE_BYTES,
  MAX_TOTAL_BYTES,
  retainTraceFailure,
  runWithTraceFailureRetention
};
