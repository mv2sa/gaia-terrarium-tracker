'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadArtifacts } = require('./blue-whale-c05a-artifacts');
const { createArchive, readArchive } = require('./blue-whale-c05a');
const { runSevenZip, assertNativePayloads } = require('./blue-whale-c05a-native');
const { C05ProbeError, fail, privateDirectory, safeFailure } = require('./blue-whale-c05a-policy');
const { MIB, BUDGETS, CASE_IDS, caseShape, splitPayload, preflight, createGeneratedSources, framedSink, measurePhase } = require('./blue-whale-c05b');

const check = condition => { if (!condition) fail('C05_INVALID_EVIDENCE'); };
function hashFile(file) {
  const hash = crypto.createHash('sha256'), block = Buffer.alloc(65536), fd = fs.openSync(file, 'r');
  try { let count; while ((count = fs.readSync(fd, block, 0, block.length, null))) hash.update(block.subarray(0, count)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

async function workerMain(id, artifactRoot, workspace) {
  if (!CASE_IDS.includes(id)) fail('C05_INVALID_CASE');
  const started = process.hrtime.bigint(), phases = [], nativeSamples = [];
  const phase = (name, fn) => measurePhase(name, fn, phases);
  privateDirectory(workspace); const availableDiskBytes = preflight(workspace);
  const { zip, binary } = await phase('initialize-pins', () => loadArtifacts(artifactRoot));
  const fdLimit = fs.readFileSync('/proc/self/limits', 'utf8').match(/^Max open files\s+(\d+)\s+(\d+)/m);
  check(fdLimit && Number(fdLimit[1]) === BUDGETS.childFdLimit && Number(fdLimit[2]) === BUDGETS.childFdLimit);
  let peakFd = 0, peakNativeRssSampleBytes = null;
  const sample = () => {
    peakFd = Math.max(peakFd, fs.readdirSync('/proc/self/fd').length);
    if (peakFd > BUDGETS.fileDescriptors || process.resourceUsage().maxRSS * 1024 > BUDGETS.nodeRssBytes) fail('C05_RESOURCE_BUDGET');
  };
  sample(); const baselineFd = fs.readdirSync('/proc/self/fd').length;
  const initializedRssBytes = process.resourceUsage().maxRSS * 1024;
  async function native(mode, cwd, archivePath, password, extra = {}) {
    let timer;
    const metrics = { mode, samples: 0, peakFdSample: null, peakRssSampleBytes: null };
    const callerOnSpawn = extra.onSpawn;
    try {
      return await runSevenZip({ mode, cwd, archivePath, binary, password, quiet: true,
        deadlineMs: BUDGETS.operationMs, ...extra, onSpawn(child) {
          const observe = () => {
            try {
              const status = fs.readFileSync(`/proc/${child.pid}/status`, 'utf8');
              const match = status.match(/^VmHWM:\s+(\d+) kB$/m);
              if (!match) return;
              const rss = Number(match[1]) * 1024, count = fs.readdirSync(`/proc/${child.pid}/fd`).length;
              metrics.samples += 1; metrics.peakFdSample = Math.max(metrics.peakFdSample || 0, count);
              metrics.peakRssSampleBytes = Math.max(metrics.peakRssSampleBytes || 0, rss);
              peakNativeRssSampleBytes = Math.max(peakNativeRssSampleBytes || 0, rss);
            } catch (_) { /* A closed process can disappear between the two reads. */ }
          };
          observe(); timer = setInterval(observe, 25); callerOnSpawn?.(child);
        } });
    } finally { clearInterval(timer); nativeSamples.push(metrics); }
  }
  const password = crypto.randomBytes(24).toString('base64url');
  const archivePath = path.join(workspace, 'candidate.zip');
  let details = {};
  const shape = caseShape(id);
  if (shape.sizes.length) {
    const f = await phase('generate', () => createGeneratedSources(path.join(workspace, 'sources'), shape.sizes, shape.kind, sample));
    const create = signal => createArchive({ zip, ...f, outputPath: archivePath, password, signal, onSourceRead: sample, onOutput: sample });
    if (id === 'archive-cap-refusal') {
      let refusal;
      try { await phase('candidate-create', create); }
      catch (error) { if (error.code !== 'C05_QUOTA_EXCEEDED') throw error; refusal = error; }
      check(refusal?.code === 'C05_QUOTA_EXCEEDED' && !fs.existsSync(archivePath));
      details = { payloadBytes: f.totalBytes, separateArchiveCapRefused: true, verifiedResult: false };
    } else {
      const created = await phase('candidate-create', create);
      check(created.peakSourceReaders === 1 && created.ciphertextBytes <= 512 * MIB);
      const decode = (file, signal) => readArchive({ zip, archivePath: file, outputParent: workspace,
        password, expected: f.expected, signal, onOutput: sample });
      check((await phase('candidate-read-control', signal => decode(archivePath, signal))).verified);
      const listing = await phase('native-list', signal => native('list', workspace, archivePath, undefined,
        { signal, stdoutLimit: BUDGETS.listingBytes }));
      assertNativePayloads(listing.entries, f.expected);
      check(listing.entries.length === f.names.length && listing.entries.every(entry => !entry.directory));
      const sink = framedSink(listing.entries, f.expected);
      await phase('native-framed-read', signal => native('extractAll', workspace, archivePath, password,
        { signal, stdoutLimit: f.totalBytes, onStdout: chunk => { sample(); sink.write(chunk); } }));
      const independent = sink.finish();
      const reversePath = path.join(workspace, 'native.zip');
      await phase('native-create', signal => native('create', f.sourceRoot, reversePath, password, { signal, names: f.names }));
      fs.chmodSync(reversePath, 0o600);
      const nativeBytes = fs.statSync(reversePath).size; check(nativeBytes <= 512 * MIB);
      const reverse = await phase('candidate-native-read', signal => decode(reversePath, signal));
      check(reverse.verified && reverse.entries.length === f.names.length);
      const scratchLayoutUpperBoundBytes = f.totalBytes * 2 + created.ciphertextBytes + nativeBytes + f.names.length * 16384 + 16 * MIB;
      if (scratchLayoutUpperBoundBytes > BUDGETS.scratchBytes) fail('C05_RESOURCE_BUDGET');
      details = { payloadBytes: f.totalBytes, fixtureKind: shape.kind, entries: f.names.length,
        ciphertextBytes: created.ciphertextBytes, nativeArchiveBytes: nativeBytes,
        peakSourceReaders: created.peakSourceReaders, maximumSourceRequest: created.maximumSourceRequest,
        maximumArchiveRead: reverse.maximumArchiveRead, listingBytes: listing.stdoutBytes,
        completeEncryptedListing: true, independent, reverseAuthenticatedEntries: reverse.entries.length,
        scratchLayoutUpperBoundBytes, scratchMeasurement: 'conservative logical layout bound, not physical filesystem high-water' };
    }
    await phase('source-preservation', () => {
      for (const [name, wanted] of f.expected) check(hashFile(path.join(f.sourceRoot, name)) === wanted.sha256);
    });
  } else if (id === 'metadata-refusals') {
    const shapes = [[50 * MIB + 1], [...splitPayload(512 * MIB), 1], Array(5001).fill(1)];
    for (let index = 0; index < shapes.length; index += 1) {
      const sourceRoot = path.join(workspace, `sparse-${index}`);
      const names = await phase(`generate-refusal-${index}`, () => {
        fs.mkdirSync(sourceRoot, { mode: 0o700 });
        return shapes[index].map((size, ordinal) => {
          const name = `entry-${ordinal}.bin`, fd = fs.openSync(path.join(sourceRoot, name), 'wx', 0o600);
          try { fs.ftruncateSync(fd, size); } finally { fs.closeSync(fd); } return name;
        });
      });
      let refusal;
      try { await phase(`admit-refusal-${index}`, signal => createArchive({ zip, sourceRoot, names, outputPath: archivePath, password, signal })); }
      catch (error) { if (error.code !== 'C05_QUOTA_EXCEEDED') throw error; refusal = error; }
      check(refusal?.code === 'C05_QUOTA_EXCEEDED' && !fs.existsSync(archivePath));
      await phase(`preserve-refusal-${index}`, () => {
        names.forEach((name, ordinal) => check(fs.statSync(path.join(sourceRoot, name)).size === shapes[index][ordinal]));
      });
    }
    details = { metadataOnly: true, refused: ['50-MiB-plus-one', '512-MiB-plus-one', '5001-entries'], verifiedResult: false };
  } else if (id === 'native-lifecycle' || id === 'supervisor-orphan') {
    const f = await phase('lifecycle-generate', () => createGeneratedSources(path.join(workspace, 'sources'),
      [id === 'supervisor-orphan' ? MIB : 50 * MIB], 'pattern', sample));
    await phase('candidate-create', signal => createArchive({ zip, ...f, outputPath: archivePath, password, signal }));
    if (id === 'supervisor-orphan') {
      // Controlled failure: stop ONLY this owned native child, then kill ONLY
      // this worker. The supervising parent must find/kill the surviving group
      // consumer and establish quiescence before it can clean this workspace.
      await native('test', workspace, archivePath, password, { withholdPassword: true,
        onSpawn(child) { check(child.kill('SIGSTOP')); process.kill(process.pid, 'SIGKILL'); } });
      fail('C05_INVALID_EVIDENCE');
    }
    const originalHash = await phase('lifecycle-hash-before', () => hashFile(archivePath));
    const lifecycle = [];
    for (const mode of ['waiting-cancel', 'waiting-timeout', 'mid-extract-cancel']) {
      const controller = new AbortController(); let pid, delivered = 0, refusal;
      try {
        await phase(`native-${mode}`, () => native(mode === 'mid-extract-cancel' ? 'extract' : 'test', workspace, archivePath, password, {
          signal: controller.signal, names: mode === 'mid-extract-cancel' ? f.names : [],
          withholdPassword: mode !== 'mid-extract-cancel', deadlineMs: mode === 'waiting-timeout' ? 100 : BUDGETS.operationMs,
          stdoutLimit: 50 * MIB, onSpawn(child) { pid = child.pid; if (mode === 'waiting-cancel') controller.abort(); },
          onStdout(chunk) { delivered += chunk.length; controller.abort(); }
        }));
      } catch (error) { refusal = safeFailure(error); }
      if (refusal && refusal.code !== (mode === 'waiting-timeout' ? 'C05_NATIVE_TIMEOUT' : 'C05_CANCELLED')) throw refusal;
      check(Number.isSafeInteger(pid) && refusal?.nativeClosed === true);
      check(refusal.code === (mode === 'waiting-timeout' ? 'C05_NATIVE_TIMEOUT' : 'C05_CANCELLED'));
      let alive = true; try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
      check(!alive && (mode !== 'mid-extract-cancel' || (delivered > 0 && delivered < 50 * MIB)));
      lifecycle.push({ mode, actualProcessClosed: true, deliveredBytes: delivered, verifiedResult: false });
    }
    await phase('lifecycle-hash-after', () => check(hashFile(archivePath) === originalHash));
    details = { lifecycle, sourcePreserved: true };
  }
  sample(); check(fs.readdirSync('/proc/self/fd').length === baselineFd);
  check(!fs.readdirSync(workspace).some(name => name.startsWith('c05-unverified-')));
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  if (elapsedMs > BUDGETS.caseMs) fail('C05_RESOURCE_BUDGET');
  return { id, passed: true, initializedRssBytes, peakNodeRssBytes: process.resourceUsage().maxRSS * 1024,
    maxRssUnit: 'bytes; Linux resourceUsage.maxRSS KiB multiplied by 1024', baselineFd, peakFdSample: peakFd,
    fdEndEqualsBaseline: true, inheritedHardFdLimit: Number(fdLimit[2]), elapsedMs, phases,
    availableDiskBytes, peakNativeRssSampleBytes, nativeSamples,
    nativeRssQualification: 'observational sampled VmHWM only, not a complete native peak bound', ...details };
}

if (require.main === module) {
  workerMain(...process.argv.slice(2)).then(result => {
    process.send(result, () => process.disconnect());
  }, error => {
    const safe = safeFailure(error);
    process.exitCode = 1;
    process.send({ id: process.argv[2], passed: false, code: safe.code,
      measurements: { peakNodeRssBytes: process.resourceUsage().maxRSS * 1024,
        fdAtFailure: fs.readdirSync('/proc/self/fd').length, phase: safe.phase } }, () => process.disconnect());
  });
}

module.exports = { workerMain };
