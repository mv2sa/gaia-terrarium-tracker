'use strict';

const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { instrumentEntryDecode, installNoRemoteAssets } = require('./helpers/blue-whale-c06b-profile-observation');
const { phaseBudget, caseBudget, phaseExceeded, phaseBudgetPolicy } = require('./helpers/blue-whale-c06b-profile-budgets');
const { BUDGETS } = require('./helpers/blue-whale-c05b');
const { phaseBudget: workerPhaseBudget, bindFixtureInventory, projectFixtureArchive } = require('./helpers/blue-whale-c06b-worker');

jest.setTimeout(15000);

test('only the exact 5000-entry fixture setup and confirmed-apply phases get owner-approved envelopes', () => {
  const fixturePhase = 'generate-independent-source-files';
  const applyPhase = 'fresh-key-confirmed-apply';
  expect(workerPhaseBudget).toBe(phaseBudget);
  expect(phaseBudget('entries-5000', fixturePhase)).toBe(180000);
  expect(phaseBudget('entries-5000', 'create-encrypted-fixture-through-gaia-export-api')).toBe(120000);
  expect(phaseBudget('pattern-50mib', fixturePhase)).toBe(120000);
  expect(phaseBudget('entries-5000', applyPhase)).toBe(900000);
  expect(phaseBudget('entries-5000', 'fresh-key-authenticated-preview')).toBe(120000);
  expect(phaseBudget('entries-5000', 'confirmed-apply-checkpointed-interruption')).toBe(120000);
  expect(phaseBudget('pattern-50mib', applyPhase)).toBe(120000);
  expect(phaseExceeded('entries-5000', fixturePhase, 180000)).toBe(false);
  expect(phaseExceeded('entries-5000', fixturePhase, 180001)).toBe(true);
  expect(phaseExceeded('entries-5000', applyPhase, 900000)).toBe(false);
  expect(phaseExceeded('entries-5000', applyPhase, 900001)).toBe(true);
  expect(phaseExceeded('entries-5000', applyPhase, 1, true)).toBe(true);
  expect(phaseExceeded('entries-5000', 'fresh-key-authenticated-preview', 120001)).toBe(true);
  expect(phaseExceeded('entries-5000', 'fresh-key-authenticated-preview', 119999)).toBe(false);
  expect(caseBudget('entries-5000')).toBe(1200000);
  expect(caseBudget('pattern-50mib')).toBe(600000);
  expect(BUDGETS.operationMs).toBe(120000);
  expect(BUDGETS.caseMs).toBe(600000);
  expect(phaseBudgetPolicy()).toEqual({
    ownerPolicyRevision: 'owner-approved-exact-5000-apply-900s-case-1200s',
    defaultOperationMs: 120000,
    wholeCaseMs: 600000,
    overrides: [
      { caseId: 'entries-5000', phase: fixturePhase, setupLimitMs: 180000 },
      { caseId: 'entries-5000', phase: applyPhase, operationLimitMs: 900000 }
    ],
    caseOverrides: [{ caseId: 'entries-5000', caseLimitMs: 1200000 }]
  });
});

test('fixture projection retains only archive identity and final manifest evidence', () => {
  const crypto = require('node:crypto');
  const file = { path: 'notes/habitat/config.json', size: 12, sha256: 'a'.repeat(64) };
  const expected = new Map([[file.path, { size: file.size, sha256: file.sha256 }]]);
  const originalExpected = [...expected.entries()];
  const firstBound = bindFixtureInventory({ files: [file], marker: 'first' }, expected);
  const finalBound = bindFixtureInventory({ files: [file], marker: 'final' }, expected);
  const firstManifestBytes = firstBound.manifestBytes;
  const finalManifestBytes = finalBound.manifestBytes;
  const manifestSentinel = { payload: 'manifest-sentinel'.repeat(8192) };
  const preflightSentinel = { payload: 'preflight-sentinel'.repeat(8192) };
  const exportResult = {
    path: '/private/archive.zip',
    size: 123,
    sha256: 'b'.repeat(64),
    manifest: manifestSentinel,
    preflight: preflightSentinel
  };
  const projection = projectFixtureArchive('entries-5000', exportResult, finalBound);

  expect(projection.archive).toEqual({ path: exportResult.path, size: exportResult.size, sha256: exportResult.sha256 });
  expect(Object.isFrozen(projection.archive)).toBe(true);
  expect(Object.keys(projection.archive).sort()).toEqual(['path', 'sha256', 'size']);
  expect(projection).not.toHaveProperty('manifest');
  expect(projection).not.toHaveProperty('preflight');
  expect(projection).not.toHaveProperty('manifestBytes');
  expect(projection.manifestBytesLength).toBe(finalManifestBytes.length);
  expect(projection.fixtureManifestSha256).toBe(crypto.createHash('sha256').update(finalManifestBytes).digest('hex'));
  expect(projection.fixtureManifestSha256).not.toBe(crypto.createHash('sha256').update(firstManifestBytes).digest('hex'));
  expect(JSON.stringify(projection)).not.toContain('manifest-sentinel');
  expect(JSON.stringify(projection)).not.toContain('preflight-sentinel');
  expect([...expected.entries()]).toEqual(originalExpected);

  const nativeProjection = projectFixtureArchive('native-lifecycle', exportResult, finalBound);
  expect(nativeProjection.archive).toEqual(projection.archive);
  expect(nativeProjection.manifestBytes).toBe(finalManifestBytes);

  const projectSpy = jest.fn(projectFixtureArchive);
  const invalid = { ...file, sha256: 'c'.repeat(64) };
  expect(() => projectSpy('entries-5000', exportResult, bindFixtureInventory({ files: [invalid] }, expected)))
    .toThrow(expect.objectContaining({ code: 'C06B_EVIDENCE_INVALID' }));
  expect(projectSpy).not.toHaveBeenCalled();
});

test('a codec rejection before intermediate stream closure settles forwarding and preserves the primary failure', async () => {
  const primary = new Error('Controlled codec failure.'), lifecycle = [];
  class Reader {
    async *getEntriesGenerator() {
      yield { filename: 'known-payload', async getData(output) {
        const writer = output.getWriter();
        try { await writer.write(Buffer.from('known bytes')); throw primary; }
        finally { writer.releaseLock(); }
      } };
    }
  }
  const restore = instrumentEntryDecode({ ZipReader: Reader }, 'known-payload', event => lifecycle.push(event.lifecycle));
  try {
    let entry;
    for await (const candidate of new Reader().getEntriesGenerator()) { entry = candidate; break; }
    await expect(entry.getData(new WritableStream({ write() {} }))).rejects.toBe(primary);
    expect(lifecycle).toEqual(['started', 'reading', 'failed']);
  } finally { restore(); }
});

test('an intentional post-network-cancellation failure closes its owned listener and lets the isolated child exit', async () => {
  const script = `
    const http = require('node:http');
      const {openLoopback, closeLoopbacks, ownedLoopbackCount} = require('./tests/helpers/blue-whale-c06b-profile-http');
      const {finalFailureMeasurements} = require('./tests/helpers/blue-whale-c06b-profile-memory');
      const {BUDGETS} = require('./tests/helpers/blue-whale-c05b');
    (async () => {
      let markServerAbort;
      const serverAbort = new Promise(resolve => { markServerAbort = resolve; });
      let refused = false, clientAborted = false;
      const originalFailure = { code:'C06B_INTENTIONAL_POST_CANCEL_FAILURE',
        measurements:{fdBaseline:20,peakFdSample:25,peakNodeRssBytes:100*1024*1024} };
      let observedMaxRssBytes = originalFailure.measurements.peakNodeRssBytes;
      try {
        const origin = await openLoopback((req, res) => {
          req.socket.once('close', markServerAbort);
          res.writeHead(200); res.write('controlled prefix');
        });
        await new Promise(resolve => {
          const request = http.get(origin, response => response.once('data', () => {
            clientAborted = true; request.destroy(); resolve();
          }));
          request.on('error', () => {});
        });
        await serverAbort;
        throw Object.assign(new Error('Intentional assertion failure.'), {code:'EXPECTED_FAILURE'});
      } catch (error) {
        if (error.code !== 'EXPECTED_FAILURE') throw error;
        refused = true;
      } finally {
        await closeLoopbacks();
        // Model a higher kernel high-water observed only after server teardown.
        observedMaxRssBytes = BUDGETS.nodeRssBytes + 1024;
      }
      const final = finalFailureMeasurements(originalFailure,20,{maxRssBytes:observedMaxRssBytes,
        httpServersSettled:ownedLoopbackCount()===0,rssLimitBytes:BUDGETS.nodeRssBytes,fdLimit:BUDGETS.fileDescriptors});
      console.log(JSON.stringify({refused,clientAborted,ownedLoopbacks:ownedLoopbackCount(),
        finalPeakReflectsTeardown:final.peakNodeRssBytes===observedMaxRssBytes,
        intentionalFailureObserved:final.intentionalFailureObserved,resourceBudgetsSatisfied:final.resourceBudgetsSatisfied}));
    })().catch(() => { process.exitCode=1; });
  `;
  const result = await promisify(execFile)(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 4096,
    env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C', TZ: 'UTC' }
  });
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({ refused: true, clientAborted: true, ownedLoopbacks: 0,
    finalPeakReflectsTeardown: true, intentionalFailureObserved: true, resourceBudgetsSatisfied: false });
});

test('asset guard also counts Node worker-thread attempts, not only a browser Worker global', () => {
  const threads = require('node:worker_threads'), original = threads.Worker;
  const guard = installNoRemoteAssets();
  try {
    expect(() => new threads.Worker('')).toThrow('worker use forbidden');
    expect(guard.counters.worker).toBe(1);
  } finally { guard.restore(); }
  expect(threads.Worker).toBe(original);
});

test('logical storage observations count descriptor-anchored atomic temporaries and their published bytes', async () => {
  const fs = require('node:fs'), os = require('node:os');
  const { Readable } = require('node:stream');
  const { createStorageObserver } = require('./helpers/blue-whale-c06b-profile-observation');
  const { writeFileAtomicFromStream } = require('../lib/atomic-write-stream');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-storage-probe-'));
  const notesDir = path.join(root, 'notes'), stagingDir = path.join(root, 'staging');
  fs.mkdirSync(notesDir); fs.mkdirSync(stagingDir);
  const observer = createStorageObserver({ notesDir, stagingDir, sourceArchive: path.join(root, 'unused.zip'), workspaceRoot: root });
  const bytes = Buffer.from('independently counted output');
  try {
    observer.start();
    await writeFileAtomicFromStream(fs, path.join(notesDir, 'generated'), Readable.from([bytes]), {
      expectedSize: bytes.length, expectedSha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex')
    });
    const report = observer.report();
    expect(report.peak.destinationTemporaryBytes).toBe(bytes.length);
    expect(report.current.destinationTemporaryBytes).toBe(0);
    expect(report.current.destinationDataBytes).toBe(bytes.length);
  } finally { observer.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('unexpected-output diagnostics retain only allowlisted classes without suppressing supervisor input', () => {
  const fs = require('node:fs'), os = require('node:os');
  const { EventEmitter } = require('node:events');
  const { observeUnexpectedWorkerOutput } = require('./helpers/blue-whale-c06b-profile-output');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-output-probe-'));
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() }, seen = [];
  try {
    observeUnexpectedWorkerOutput(child, directory, 'entries-5000');
    child.stderr.on('data', data => seen.push(data));
    const message = Buffer.from('MaxListenersExceededWarning: Possible leak detected. 11 abort listeners; PRIVATE_SECRET_SENTINEL');
    child.stderr.emit('data', message);
    expect(seen).toEqual([message]);
    const saved = fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8');
    expect(saved).not.toContain('PRIVATE_SECRET_SENTINEL');
    expect(JSON.parse(saved)).toMatchObject({ rawTextPersisted: false, caseId: 'entries-5000', stream: 'stderr',
      classes: ['MaxListenersExceededWarning'], abortListenerWarning: true, listenerCount: '11' });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('deadline abort does not return the ended request thenable to Node EventTarget', async () => {
  const { EventEmitter } = require('node:events');
  const { postMeasured } = require('./helpers/blue-whale-c06b-worker');
  const request = new EventEmitter(); let ended = 0, aborted = 0, adopted = 0;
  request.end = () => { ended += 1; return request; };
  request.abort = () => { aborted += 1; request.emit('abort'); return request; };
  request.then = () => { adopted += 1; return Promise.resolve(); };
  const phase = async (_name, execute) => {
    const controller = new AbortController(), response = execute(controller.signal);
    controller.abort('private deadline reason');
    return response;
  };
  await expect(postMeasured(phase, 'controlled-deadline', () => request)).resolves.toMatchObject({ clientAborted: true });
  await new Promise(resolve => setImmediate(resolve));
  expect({ ended, aborted, adopted }).toEqual({ ended: 1, aborted: 1, adopted: 0 });
});

test.each(['ENOSPC', 'EACCES', 'randomness'])('diagnostic %s failure cannot interrupt supervisor dispatch or exceed three attempts', fault => {
  const fs = require('node:fs'), crypto = require('node:crypto');
  const { EventEmitter } = require('node:events');
  const { observeUnexpectedWorkerOutput } = require('./helpers/blue-whale-c06b-profile-output');
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() }, seen = [];
  observeUnexpectedWorkerOutput(child, '/unused-private-test-path', 'entries-5000');
  child.stderr.on('data', chunk => seen.push(chunk));
  const target = fault === 'randomness' ? crypto : fs, method = fault === 'randomness' ? 'randomBytes' : 'writeFileSync';
  const fail = jest.spyOn(target, method).mockImplementation(() => { throw Object.assign(new Error('private diagnostic failure'), { code: fault }); });
  const chunk = Buffer.from('same unexpected worker output');
  try {
    for (let i = 0; i < 5; i++) expect(() => child.stderr.emit('data', chunk)).not.toThrow();
    expect(fail).toHaveBeenCalledTimes(3); expect(seen).toHaveLength(5);
    expect(seen.every(value => value === chunk)).toBe(true);
  } finally { fail.mockRestore(); }
});
