'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE_COMMIT_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_JSON_SIZE_BYTES = 16 * 1024 * 1024; // 16 MiB max for worker-output.json
const MAX_TIME_LOG_SIZE_BYTES = 64 * 1024; // 64 KiB max for time log

function validateWorkerDirectorySecurity(workerDir) {
  if (!workerDir || typeof workerDir !== 'string') {
    throw new TypeError('workerDir must be a non-empty string');
  }
  if (!path.isAbsolute(workerDir)) {
    throw new Error(`workerDir must be an absolute path: ${workerDir}`);
  }

  const resolved = path.resolve(workerDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`workerDir does not exist: ${resolved}`);
  }

  const real = fs.realpathSync(resolved);
  if (resolved !== real) {
    throw new Error(`workerDir symlink or alias forbidden: ${resolved} -> ${real}`);
  }

  const st = fs.lstatSync(resolved);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`workerDir must be a regular directory: ${resolved}`);
  }

  if ((st.mode & 0o777) !== 0o700) {
    throw new Error(`workerDir permissions must be 0700: ${resolved} (got ${st.mode.toString(8)})`);
  }

  if (process.getuid && st.uid !== 0 && st.uid !== process.getuid()) {
    throw new Error(`workerDir owner UID (${st.uid}) does not match current process UID (${process.getuid()})`);
  }

  let curr = path.dirname(resolved);
  while (curr !== path.dirname(curr)) {
    if (fs.existsSync(curr)) {
      const cSt = fs.lstatSync(curr);
      if (cSt.isSymbolicLink()) {
        throw new Error(`Symlink ancestor forbidden in workerDir path: ${curr}`);
      }
      if (process.getuid && cSt.uid !== 0 && cSt.uid !== process.getuid()) {
        throw new Error(`workerDir ancestry has an unrelated owner: ${curr} (uid ${cSt.uid})`);
      }
    }
    curr = path.dirname(curr);
  }

  return resolved;
}

function fingerprintSmallPrivateFile(filePath, maxSizeBytes, options = {}) {
  const allowPrivateTimingLog0644 = typeof options === 'boolean'
    ? options
    : Boolean(options && options.allowPrivateTimingLog0644);

  if (allowPrivateTimingLog0644) {
    const fileName = path.basename(filePath);
    if (!/^time-[0-9a-f]+\.log$/.test(fileName)) {
      throw new Error(`allowPrivateTimingLog0644 is only permitted for exact time log names (got ${fileName})`);
    }
    const resolvedPath = path.resolve(filePath);
    const parentDir = path.dirname(resolvedPath);
    validateWorkerDirectorySecurity(parentDir);
  }

  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Symlink forbidden: ${filePath}`);
  }

  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stBefore = fs.fstatSync(fd);
    if (!stBefore.isFile()) {
      throw new Error(`Not a regular file: ${filePath}`);
    }
    const mode = stBefore.mode & 0o777;
    const observedMode = '0' + mode.toString(8);

    if (allowPrivateTimingLog0644) {
      if (mode !== 0o600 && mode !== 0o644) {
        throw new Error(`File permissions must be 0600 or 0644: ${filePath} (got ${stBefore.mode.toString(8)})`);
      }
    } else {
      if (mode !== 0o600) {
        throw new Error(`File permissions must be 0600: ${filePath} (got ${stBefore.mode.toString(8)})`);
      }
    }

    if (process.getuid && stBefore.uid !== 0 && stBefore.uid !== process.getuid()) {
      throw new Error(`File owner mismatch: ${filePath}`);
    }
    if (stBefore.size > maxSizeBytes) {
      throw new Error(`File size ${stBefore.size} exceeds maximum ${maxSizeBytes}: ${filePath}`);
    }

    const buf = Buffer.alloc(stBefore.size);
    let bytesRead = 0;
    while (bytesRead < stBefore.size) {
      const n = fs.readSync(fd, buf, bytesRead, stBefore.size - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }

    const stAfter = fs.fstatSync(fd);
    if ((stAfter.mode & 0o777) !== mode || stAfter.size !== stBefore.size || stAfter.ino !== stBefore.ino ||
        stAfter.dev !== stBefore.dev || stAfter.mtimeMs !== stBefore.mtimeMs) {
      throw new Error(`File concurrent mutation detected during fingerprint: ${filePath}`);
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const result = {
      sha256,
      size: stBefore.size,
      ino: stBefore.ino,
      dev: stBefore.dev,
      mtimeMs: stBefore.mtimeMs,
      mode,
      observedMode,
      content: buf.toString('utf8')
    };
    if (allowPrivateTimingLog0644) {
      result.timingLogProtection = 'PRIVATE_WORKER_DIRECTORY_0700';
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

async function fingerprintStreamingTraceFile(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stBefore = fs.fstatSync(fd);
    if (!stBefore.isFile()) {
      throw new Error(`Trace is not a regular file: ${filePath}`);
    }
    if (process.getuid && stBefore.uid !== 0 && stBefore.uid !== process.getuid()) {
      throw new Error(`Trace file owner mismatch: ${filePath}`);
    }

    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(null, { fd, autoClose: false, highWaterMark: 64 * 1024 });

    for await (const chunk of stream) {
      hash.update(chunk);
    }

    const stAfter = fs.fstatSync(fd);
    if (stAfter.size !== stBefore.size || stAfter.ino !== stBefore.ino ||
        stAfter.dev !== stBefore.dev || stAfter.mtimeMs !== stBefore.mtimeMs) {
      throw new Error(`Trace file concurrent mutation detected during fingerprint: ${filePath}`);
    }

    const sha256 = hash.digest('hex');
    return {
      sha256,
      size: stBefore.size,
      ino: stBefore.ino,
      dev: stBefore.dev,
      mtimeMs: stBefore.mtimeMs
    };
  } finally {
    fs.closeSync(fd);
  }
}

async function computeArtifactIdentity(workerDir) {
  const canonicalDir = validateWorkerDirectorySecurity(workerDir);

  const entries = fs.readdirSync(canonicalDir);
  const outputFileName = 'worker-output.json';
  const outPath = path.join(canonicalDir, outputFileName);
  if (!entries.includes(outputFileName)) {
    throw new Error(`Missing ${outputFileName} in ${canonicalDir}`);
  }

  const traces = entries.filter(e => /^trace-[0-9a-f]+\.log$/.test(e));
  const times = entries.filter(e => /^time-[0-9a-f]+\.log$/.test(e));

  if (traces.length !== 1 || times.length !== 1) {
    throw new Error(`Expected exactly one trace and one time log in ${canonicalDir}; found ${traces.length} traces, ${times.length} times`);
  }

  const traceFileName = traces[0];
  const timeFileName = times[0];

  const traceMatch = traceFileName.match(/^trace-([0-9a-f]+)\.log$/);
  const timeMatch = timeFileName.match(/^time-([0-9a-f]+)\.log$/);
  if (!traceMatch || !timeMatch || traceMatch[1] !== timeMatch[1]) {
    throw new Error(`Nonce mismatch between trace (${traceFileName}) and time (${timeFileName})`);
  }

  const outputFp = fingerprintSmallPrivateFile(outPath, MAX_JSON_SIZE_BYTES);
  const timeFp = fingerprintSmallPrivateFile(
    path.join(canonicalDir, timeFileName),
    MAX_TIME_LOG_SIZE_BYTES,
    { allowPrivateTimingLog0644: true }
  );
  const traceFp = await fingerprintStreamingTraceFile(path.join(canonicalDir, traceFileName));

  let parsedOutput;
  try {
    parsedOutput = JSON.parse(outputFp.content);
  } catch (err) {
    throw new Error(`Invalid JSON in ${outputFileName}: ${err.message}`);
  }

  if (parsedOutput.status !== 'COMPLETE') {
    throw new Error(`worker-output.json status is ${parsedOutput.status}, not COMPLETE`);
  }

  return {
    workerName: path.basename(canonicalDir),
    workerDir: canonicalDir,
    outputFileName,
    traceFileName,
    timeFileName,
    parsedOutput,
    timeContent: timeFp.content,
    observedMode: timeFp.observedMode,
    timingLogProtection: 'PRIVATE_WORKER_DIRECTORY_0700',
    workerOutput: {
      sha256: outputFp.sha256,
      size: outputFp.size,
      ino: outputFp.ino,
      dev: outputFp.dev,
      mtimeMs: outputFp.mtimeMs,
      mode: outputFp.mode,
      observedMode: outputFp.observedMode
    },
    timeLog: {
      sha256: timeFp.sha256,
      size: timeFp.size,
      ino: timeFp.ino,
      dev: timeFp.dev,
      mtimeMs: timeFp.mtimeMs,
      mode: timeFp.mode,
      observedMode: timeFp.observedMode,
      timingLogProtection: 'PRIVATE_WORKER_DIRECTORY_0700'
    },
    traceLog: {
      sha256: traceFp.sha256,
      size: traceFp.size,
      ino: traceFp.ino,
      dev: traceFp.dev,
      mtimeMs: traceFp.mtimeMs
    }
  };
}

function matchCachedAnalysis(analysis, { measurementHarnessDigest, analysisHarnessDigest, baseCommit, artifactIdentity }) {
  if (!analysis || typeof analysis !== 'object') return false;

  if (analysis.measurementHarnessDigest !== measurementHarnessDigest ||
      analysis.analysisHarnessDigest !== analysisHarnessDigest ||
      analysis.baseCommit !== baseCommit) {
    return false;
  }

  const id = analysis.artifactIdentity;
  if (!id || typeof id !== 'object') {
    return false; // Old analysis lacking artifactIdentity NEVER qualifies for reuse
  }

  if (id.workerName !== artifactIdentity.workerName ||
      id.workerDir !== artifactIdentity.workerDir) {
    return false;
  }

  if (!id.workerOutput || id.workerOutput.sha256 !== artifactIdentity.workerOutput.sha256 ||
      id.workerOutput.size !== artifactIdentity.workerOutput.size) {
    return false;
  }

  if (!id.timeLog || id.timeLog.sha256 !== artifactIdentity.timeLog.sha256 ||
      id.timeLog.size !== artifactIdentity.timeLog.size ||
      id.timeLog.mode !== artifactIdentity.timeLog.mode ||
      id.timeLog.observedMode !== artifactIdentity.timeLog.observedMode ||
      id.timeLog.timingLogProtection !== artifactIdentity.timeLog.timingLogProtection) {
    return false;
  }

  if (!id.traceLog || id.traceLog.sha256 !== artifactIdentity.traceLog.sha256 ||
      id.traceLog.size !== artifactIdentity.traceLog.size) {
    return false;
  }

  return true;
}

module.exports = {
  BASE_COMMIT_REGEX,
  validateWorkerDirectorySecurity,
  fingerprintSmallPrivateFile,
  fingerprintStreamingTraceFile,
  computeArtifactIdentity,
  matchCachedAnalysis
};
