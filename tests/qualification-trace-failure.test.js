'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  MAX_DIAGNOSTIC_BYTES,
  MAX_JSON_FILE_BYTES,
  MAX_SOURCE_FILE_BYTES,
  MAX_TOTAL_BYTES,
  retainTraceFailure,
  runWithTraceFailureRetention
} = require('./helpers/qualification-trace-failure');

const ownedRoots = new Set();
const ownedRetainedDirs = new Set();

function makeTempDir(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(directory, 0o700);
  ownedRoots.add(directory);
  return directory;
}

function writePrivate(filePath, contents) {
  fs.writeFileSync(filePath, contents, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function fixtureFiles(root) {
  const traceFile = path.join(root, `trace-${'a'.repeat(12)}.log`);
  const timeFile = path.join(root, `time-${'b'.repeat(12)}.log`);
  writePrivate(traceFile, 'RAW_TRACE_SENTINEL: read(3</fixture/source>, 7)\n');
  writePrivate(timeFile, '0.01,0.01,0.00,10\n');
  writePrivate(path.join(root, 'nested-probe.trace'), 'NESTED_TRACE_SENTINEL: 13\n');
  writePrivate(path.join(root, 'worker-config.json'), JSON.stringify({ envSentinel: 'PRIVATE_ENV_SENTINEL' }));
  writePrivate(path.join(root, 'worker-output.json'), JSON.stringify({ status: 'COMPLETE', phases: [{ phase: 'capture' }] }));
  return { traceFile, timeFile };
}

function resultFixture(files = {}) {
  return {
    workflowSuccess: true,
    measurementStatus: 'INCOMPLETE',
    execResult: { code: 0, signal: null, truncated: false, stderr: 'PRIVATE_STDERR_SENTINEL' },
    traceFile: files.traceFile,
    timeFile: files.timeFile,
    workerOutput: { status: 'COMPLETE', phases: [{ occurrenceIndex: 0, phase: 'capture' }], envSentinel: 'PRIVATE_ENV_SENTINEL' }
  };
}

function analysisFixture() {
  return {
    measurementStatus: 'INCOMPLETE',
    normalizedTraceStatus: 'COMPLETE',
    partitionStatus: 'INCOMPLETE',
    counterIntegrity: false,
    rootNodeOverall: { unresolvedResumed: 1, unfinishedRemaining: 2, unparsedSourceCalls: 3, unknownSourceFds: 4 }
  };
}

afterEach(() => {
  for (const directory of ownedRoots) fs.rmSync(directory, { recursive: true, force: true });
  ownedRoots.clear();
  for (const directory of ownedRetainedDirs) fs.rmSync(directory, { recursive: true, force: true });
  ownedRetainedDirs.clear();
});

describe('bounded qualification trace failure diagnostics', () => {
  it('does not create failure artifacts or emit diagnostics after successful assertions', async () => {
    const root = makeTempDir('bw-qual-success-');
    const mkdir = jest.fn();
    const writeDiagnostic = jest.fn();
    const result = await runWithTraceFailureRetention({
      fixtureRoot: root,
      result: resultFixture(),
      analysis: analysisFixture(),
      fsImpl: { mkdtempSync: mkdir },
      writeDiagnostic,
      assertion: async () => 'workflow-passed'
    });

    expect(result).toBe('workflow-passed');
    expect(mkdir).not.toHaveBeenCalled();
    expect(writeDiagnostic).not.toHaveBeenCalled();
  });

  it('retains the original assertion error if failure-directory creation fails and emits only bounded safe JSON', async () => {
    const root = makeTempDir('bw-qual-retention-error-');
    const failureParent = makeTempDir('bw-qual-retention-parent-');
    const originalFailure = new Error('SENSITIVE_EXCEPTION_MESSAGE');
    const logs = [];
    const result = resultFixture();
    const failingFs = new Proxy(fs, {
      get(target, property) {
        if (property === 'mkdtempSync') return () => { throw new Error('PRIVATE_RETENTION_IO_MESSAGE'); };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const received = await runWithTraceFailureRetention({
      fixtureRoot: root,
      failureDirParent: failureParent,
      fsImpl: failingFs,
      result: { ...result, execResult: { ...result.execResult, stderr: 'RAW_TRACE_SENTINEL PRIVATE_ENV_SENTINEL' } },
      analysis: analysisFixture(),
      assertion: async () => { throw originalFailure; },
      writeDiagnostic: line => logs.push(line)
    }).catch(error => error);

    expect(received).toBe(originalFailure);
    expect(logs).toHaveLength(1);
    expect(Buffer.byteLength(logs[0])).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
    const diagnostic = JSON.parse(logs[0]);
    expect(diagnostic).toMatchObject({ retentionStatus: 'INCOMPLETE', artifactDirectory: null,
      normalizedTraceStatus: 'COMPLETE', partitionStatus: 'INCOMPLETE', counterIntegrity: false,
      rootCounters: { unresolved: 1, unfinished: 2, unparsed: 3, unknown: 4 }, executionCode: 0, signal: null, truncated: false });
    expect(diagnostic.reasons).toContain('retention-io-failure');
    expect(logs[0]).not.toContain('SENSITIVE_EXCEPTION_MESSAGE');
    expect(logs[0]).not.toContain('PRIVATE_RETENTION_IO_MESSAGE');
    expect(logs[0]).not.toContain('RAW_TRACE_SENTINEL');
    expect(logs[0]).not.toContain('PRIVATE_ENV_SENTINEL');
    expect(logs[0]).not.toContain('PRIVATE_STDERR_SENTINEL');
  });

  it('retains fixed private artifacts outside the fixture before cleanup and preserves result plus analysis', async () => {
    const parent = makeTempDir('bw-qual-retained-parent-');
    const root = path.join(parent, 'fixture');
    fs.mkdirSync(root, { mode: 0o700 });
    fs.chmodSync(root, 0o700);
    ownedRoots.add(root);
    const files = fixtureFiles(root);
    const resultValue = resultFixture(files);
    const analysis = analysisFixture();
    const logs = [];
    const originalFailure = new Error('assertion failed with sensitive details');
    const received = await runWithTraceFailureRetention({
      fixtureRoot: root,
      failureDirParent: parent,
      result: resultValue,
      analysis,
      assertion: async () => { throw originalFailure; },
      writeDiagnostic: line => logs.push(line)
    }).catch(error => error);

    expect(received).toBe(originalFailure);
    expect(logs).toHaveLength(1);
    expect(Buffer.byteLength(logs[0])).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
    const diagnostic = JSON.parse(logs[0]);
    expect(diagnostic.retentionStatus).toBe('COMPLETE');
    expect(diagnostic.retainedFiles).toHaveLength(7);
    const retained = diagnostic.artifactDirectory;
    ownedRetainedDirs.add(retained);
    expect(path.dirname(retained)).toBe(fs.realpathSync(parent));
    expect(path.relative(retained, fs.realpathSync(root))).toMatch(/^\.\./);
    expect(fs.statSync(retained).mode & 0o777).toBe(0o700);
    for (const name of diagnostic.retainedFiles) expect(fs.statSync(path.join(retained, name)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(retained, 'outer-trace.log'), 'utf8')).toBe(fs.readFileSync(files.traceFile, 'utf8'));
    expect(JSON.parse(fs.readFileSync(path.join(retained, 'returned-result.json'), 'utf8'))).toEqual(resultValue);
    expect(JSON.parse(fs.readFileSync(path.join(retained, 'trace-analysis.json'), 'utf8'))).toEqual(analysis);
    expect(logs[0]).not.toContain('RAW_TRACE_SENTINEL');
    expect(logs[0]).not.toContain('PRIVATE_ENV_SENTINEL');
    expect(logs[0]).not.toContain('assertion failed with sensitive details');

    fs.rmSync(root, { recursive: true, force: true });
    ownedRoots.delete(root);
    expect(fs.existsSync(path.join(retained, 'outer-trace.log'))).toBe(true);
    const retainedBytes = diagnostic.retainedFiles.reduce((sum, name) => sum + fs.statSync(path.join(retained, name)).size, 0);
    expect(retainedBytes).toBeLessThanOrEqual(MAX_TOTAL_BYTES);
  });

  it('refuses symlink/path-escape inputs and marks oversized evidence incomplete', () => {
    const parent = makeTempDir('bw-qual-refusal-parent-');
    const root = path.join(parent, 'fixture');
    fs.mkdirSync(root, { mode: 0o700 });
    fs.chmodSync(root, 0o700);
    ownedRoots.add(root);
    const outside = path.join(parent, 'outside');
    fs.mkdirSync(outside, { mode: 0o700 });
    fs.chmodSync(outside, 0o700);
    ownedRoots.add(outside);
    const escapedTrace = path.join(outside, `trace-${'c'.repeat(12)}.log`);
    writePrivate(escapedTrace, 'OUTSIDE_TRACE_SENTINEL\n');
    const timeFile = path.join(root, `time-${'d'.repeat(12)}.log`);
    writePrivate(timeFile, '0.01,0.01,0.00,10\n');
    fs.symlinkSync(escapedTrace, path.join(root, 'worker-config.json'));
    writePrivate(path.join(root, 'worker-output.json'), '{}');
    writePrivate(path.join(root, 'nested-probe.trace'), Buffer.alloc(MAX_SOURCE_FILE_BYTES + 1, 0x78));
    const result = { ...resultFixture({ traceFile: escapedTrace, timeFile }), large: 'x'.repeat(MAX_JSON_FILE_BYTES + 1) };

    const retained = retainTraceFailure({ fixtureRoot: root, failureDirParent: parent, result, analysis: analysisFixture() });
    ownedRetainedDirs.add(retained.artifactDirectory);

    expect(retained.diagnostic.retentionStatus).toBe('INCOMPLETE');
    expect(retained.diagnostic.reasons).toEqual(expect.arrayContaining(['outside-fixture', 'source-symlink', 'source-file-too-large', 'json-too-large']));
    expect(fs.existsSync(path.join(retained.artifactDirectory, 'outer-trace.log'))).toBe(false);
    expect(fs.existsSync(path.join(retained.artifactDirectory, 'worker-config.json'))).toBe(false);
    expect(fs.existsSync(path.join(retained.artifactDirectory, 'nested-probe.trace'))).toBe(false);
    expect(Buffer.byteLength(retained.diagnosticJson)).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BYTES);
    expect(retained.diagnosticJson).not.toContain('OUTSIDE_TRACE_SENTINEL');
    expect(retained.diagnosticJson).not.toContain(result.large);
  });
});
