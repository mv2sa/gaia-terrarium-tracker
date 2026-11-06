'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MIB, BUDGETS, splitPayload, createGeneratedSources, framedSink, measurePhase, preflight } = require('./blue-whale-c05b');
const { runSevenZip, assertNativePayloads } = require('./blue-whale-c05a-native');
const { createPreparedAuthorityFixture } = require('./blue-whale-c06a-authority-fixture');
const { C05ProbeError } = require('./blue-whale-c05a-policy');
const pins = require('../fixtures/blue-whale-c05a-artifacts.json');

const CASES = ['baseline', 'pattern-1mib', 'pattern-50mib', 'pattern-512mib', 'entries-5000',
  'random-511mib', 'archive-cap-refusal', 'native-lifecycle'];
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = code => { throw Object.assign(new Error('C06 qualification stopped.'), { code }); };
const check = value => { if (!value) fail('C06_INVALID_EVIDENCE'); };

function hashFile(file) {
  const block = Buffer.alloc(65536), digest = crypto.createHash('sha256'), fd = fs.openSync(file, 'r');
  try { let count; while ((count = fs.readSync(fd, block, 0, block.length, null))) digest.update(block.subarray(0, count)); }
  finally { fs.closeSync(fd); }
  return digest.digest('hex');
}

function bindFixtureInventory(manifest, sourceExpected, authorityExpected = new Map()) {
  if (!Array.isArray(manifest.files) || manifest.files.length !== sourceExpected.size) fail('C06_FIXTURE_FIDELITY_FAILED');
  const seen = new Set();
  for (const file of manifest.files) {
    const wanted = sourceExpected.get(file.path);
    if (!wanted || seen.has(file.path) || file.size !== wanted.size || file.sha256 !== wanted.sha256) fail('C06_FIXTURE_FIDELITY_FAILED');
    seen.add(file.path);
  }
  const expected = new Map(sourceExpected);
  for (const [name, descriptor] of authorityExpected) {
    if (expected.has(name)) fail('C06_FIXTURE_FIDELITY_FAILED');
    expected.set(name, descriptor);
  }
  // Only the outer manifest's actual bytes are self-derived. Every data entry
  // is independently bound to the fixture that existed before application I/O.
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  expected.set('backup-manifest.json', { size: manifestBytes.length, sha256: hash(manifestBytes) });
  return { expected, manifestBytes };
}

async function observeHeldSinkPlateau(stream, readBytes, totalBytes) {
  const end = Number(process.hrtime.bigint()) / 1e6 + 2000;
  let previous = -1, stable = 0;
  while (Number(process.hrtime.bigint()) / 1e6 < end && !stream.destroyed) {
    await new Promise(resolve => setTimeout(resolve, 50));
    const current = readBytes();
    if (stream.readableLength >= 65536 && current === previous) stable += 1;
    else stable = 0;
    previous = current;
    if (stable >= 2) {
      if (!(current > 0 && current < totalBytes)) fail('C06_HELD_SINK_NOT_BOUNDED');
      return { inputBytes: totalBytes, sourceBytesWhileHeld: current, sourceEofReached: false,
        readableBytesWhileHeld: stream.readableLength, writableBytesWhileHeld: stream.writableLength, plateauObserved: true };
    }
  }
  fail('C06_HELD_SINK_NOT_OBSERVED');
}

async function qualifyGaiaExport(id, artifactRoot, workspace) {
  if (!CASES.includes(id)) fail('C06_INVALID_CASE');
  preflight(workspace);
  const phases = [], started = process.hrtime.bigint();
  const phase = (name, fn) => measurePhase(name, async signal => {
    try { return await fn(signal); }
    catch (error) {
      if (error instanceof C05ProbeError) throw error;
      throw new C05ProbeError(/^(BACKUP_|C06_)[A-Z0-9_]+$/.test(error.code) ? error.code : 'C06_PROFILE_FAILED');
    }
  }, phases);
  const binary = path.join(artifactRoot, '7zip/7zz'), binaryStat = fs.lstatSync(binary);
  check(binaryStat.isFile() && !binaryStat.isSymbolicLink() && binaryStat.uid === process.getuid());
  check(hash(fs.readFileSync(binary)) === pins.sevenZip.binarySha256);
  const packagePath = require.resolve('@zip.js/zip.js/package.json'), entry = path.join(path.dirname(packagePath), 'index-native.cjs');
  check(hash(fs.readFileSync(entry)) === pins.candidate.entrySha256);
  const counters = { fetch: 0, worker: 0, wasm: 0, nativeCompression: 0 };
  const original = { fetch: global.fetch, Worker: global.Worker, CompressionStream: global.CompressionStream };
  const wasmOriginal = {};
  global.fetch = async () => { counters.fetch += 1; fail('C06_ASSET_ACTIVITY'); };
  global.Worker = class { constructor() { counters.worker += 1; fail('C06_ASSET_ACTIVITY'); } };
  global.CompressionStream = class extends original.CompressionStream {
    constructor(format) { counters.nativeCompression += 1; super(format); }
  };
  for (const key of ['compile', 'compileStreaming', 'instantiate', 'instantiateStreaming']) {
    wasmOriginal[key] = WebAssembly[key]; WebAssembly[key] = async () => { counters.wasm += 1; fail('C06_ASSET_ACTIVITY'); };
  }
  const active = new Set(), originalOpen = fs.openSync, originalClose = fs.closeSync, originalRead = fs.readSync, originalRemove = fs.rmSync;
  let peakReaders = 0, maxRequest = 0, peakFd = 0, earlyCleanup = false, currentScratch, cancelController, cancelReads = 0, encryptedReadBytes = 0;
  const sample = () => {
    peakFd = Math.max(peakFd, fs.readdirSync('/proc/self/fd').length);
    if (peakFd > BUDGETS.fileDescriptors || process.resourceUsage().maxRSS * 1024 > BUDGETS.nodeRssBytes) fail('C05_RESOURCE_BUDGET');
  };
  fs.openSync = function (file, flags, ...rest) {
    const fd = originalOpen(file, flags, ...rest);
    if (currentScratch && String(file).startsWith(currentScratch + path.sep) && flags === (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)) {
      active.add(fd); peakReaders = Math.max(peakReaders, active.size); sample();
    }
    return fd;
  };
  fs.closeSync = function (fd) { const result = originalClose(fd); active.delete(fd); return result; };
  fs.readSync = function (fd, buffer, offset, length, position) {
    if (active.has(fd)) { maxRequest = Math.max(maxRequest, length); check(length <= 65536); sample(); }
    const count = originalRead(fd, buffer, offset, length, position);
    if (active.has(fd)) encryptedReadBytes += count;
    if (active.has(fd) && cancelController) { cancelReads += count; if (cancelReads >= 65536) cancelController.abort(); }
    return count;
  };
  fs.rmSync = function (file, options) {
    if (currentScratch && file === currentScratch && active.size) { earlyCleanup = true; fail('C06_EARLY_CLEANUP'); }
    return originalRemove(file, options);
  };
  try {
    const { createBackupArchiveToFile } = require('../../lib/backup-export');
    const { loadPinnedNativeZip } = require('../../lib/backup-encrypted-zip');
    await phase('initialize-pinned-codec', () => loadPinnedNativeZip());
    sample(); const baselineFd = fs.readdirSync('/proc/self/fd').length, initializedRssBytes = process.resourceUsage().maxRSS * 1024;
    const fdLimit = fs.readFileSync('/proc/self/limits', 'utf8').match(/^Max open files\s+(\d+)\s+(\d+)/m);
    check(fdLimit && Number(fdLimit[1]) === 64 && Number(fdLimit[2]) === 64);
    let details = {};
    if (id !== 'baseline') {
      const notes = path.join(workspace, 'notes'), out = path.join(workspace, 'out'), habitat = path.join(notes, 'habitat');
      for (const directory of [notes, out, habitat, path.join(habitat, 'photos'), path.join(habitat, 'observations'), path.join(habitat, 'observations/.locks')]) fs.mkdirSync(directory, { mode: 0o700 });
      const registry = { default_terrarium: 'habitat', terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: true, has_sensors: false }] };
      const baseBytes = new Map([['terrariums.json', Buffer.from(JSON.stringify(registry))], ['habitat/config.json', Buffer.from('{}')],
        ['habitat/observations/2026-01-01-observations.jsonl', Buffer.concat([
          Buffer.from('{"resident_sighted":false}\r\n\r\n{malformed\r\n'), Buffer.from([255, 0, 10])])]]);
      for (const [name, bytes] of baseBytes) fs.writeFileSync(path.join(notes, name), bytes);
      const sizes = id === 'entries-5000' ? Array(4996).fill(1024)
        : splitPayload((id === 'pattern-50mib' || id === 'native-lifecycle' ? 50
          : ['pattern-512mib', 'random-511mib', 'archive-cap-refusal'].includes(id) ? 511 : 1) * MIB);
      const kind = ['random-511mib', 'archive-cap-refusal'].includes(id) ? 'random' : 'pattern';
      // The fixture helper creates its leaf exclusively; use a child of photos.
      const generated = await phase('generate', () => createGeneratedSources(path.join(habitat, 'photos/payload'), sizes, kind, sample));
      const fixtureExpected = () => new Map([
        ...[...baseBytes].map(([name, bytes]) => [`notes/${name}`, { size: bytes.length, sha256: hash(bytes) }]),
        ...[...generated.expected].map(([name, descriptor]) => [`notes/habitat/photos/payload/${name}`, descriptor])
      ]);
      const verifySources = () => {
        for (const [name, descriptor] of fixtureExpected()) check(hashFile(path.join(notes, name.slice(6))) === descriptor.sha256);
      };
      const password = `  ${crypto.randomBytes(24).toString('base64url')} π  `, prepared = createPreparedAuthorityFixture(['habitat']);
      let sequence = 0;
      const exportApi = signal => {
        const prefix = `export-${sequence++}`; currentScratch = path.join(out, `${prefix}.d`);
        return createBackupArchiveToFile({ notesDir: notes, registry, generatedAt: '2026-01-01T00:00:00.000Z',
          tmpPath: path.join(out, `${prefix}.tmp`), destPath: path.join(out, `${prefix}.zip`), scratchDir: currentScratch,
          signal, encryption: { mode: 'aes-256-zip', passphrase: password },
          selection: id === 'pattern-1mib' ? { terrariums: ['habitat'], categories: ['core', 'uploads', 'observations', 'sensor_authority'] } : null,
          ports: id === 'pattern-1mib' ? { sensorAuthorityArchiveEnabled: true, stageSensorAuthorityExport: prepared.stage } : {},
          onProgress: sample });
      };
      if (['pattern-512mib', 'archive-cap-refusal'].includes(id)) {
        const calibration = await phase('calibrate-manifest-overhead', exportApi);
        await phase('calibration-source-preservation', verifySources);
        const manifestBytes = Buffer.byteLength(JSON.stringify(calibration.manifest, null, 2));
        const currentBytes = calibration.manifest.files.reduce((sum, file) => sum + file.size, 0) + manifestBytes;
        const gap = 512 * MIB - currentBytes; check(gap > 0 && gap < 2 * MIB);
        const lastName = generated.names.at(-1), lastFile = path.join(generated.sourceRoot, lastName), block = Buffer.alloc(65536, 90);
        await phase('complete-exact-total', () => {
          const fd = fs.openSync(lastFile, 'a');
          try { for (let remaining = gap; remaining > 0;) {
            if (kind === 'random') crypto.randomFillSync(block);
            const count = Math.min(remaining, block.length); fs.writeSync(fd, block, 0, count); remaining -= count; sample();
          } } finally { fs.closeSync(fd); }
          generated.expected.set(lastName, { size: fs.statSync(lastFile).size, sha256: hashFile(lastFile) });
        });
        fs.unlinkSync(calibration.path);
      }
      let result;
      if (id === 'native-lifecycle') {
        const pressure = await phase('generate-held-sink-fixture', () => createGeneratedSources(path.join(workspace, 'held-sink'), [8 * MIB], 'random', sample));
        const { createEncryptedZipStream } = require('../../lib/backup-encrypted-zip');
        const descriptor = pressure.expected.get(pressure.names[0]), beforePressure = encryptedReadBytes;
        currentScratch = pressure.sourceRoot; let bridge, heldSink;
        try {
          heldSink = await phase('codec-held-consumer-backpressure', async signal => {
            bridge = createEncryptedZipStream([{ name: 'notes/held-sink.bin', filePath: path.join(pressure.sourceRoot, pressure.names[0]) }],
              { passphrase: password, signal, scratchDir: pressure.sourceRoot,
                manifest: { files: [{ path: 'notes/held-sink.bin', ...descriptor }] } });
            const observation = await observeHeldSinkPlateau(bridge, () => encryptedReadBytes - beforePressure, 8 * MIB);
            bridge.resume(); await bridge.completion;
            check(encryptedReadBytes - beforePressure === 8 * MIB && active.size === 0);
            return { ...observation, sourceReadResumedToEof: true, componentOnly: true, published: false };
          });
        } finally { if (bridge) { bridge.abort(); await bridge.completion.catch(() => {}); } }
        fs.rmSync(pressure.sourceRoot, { recursive: true });
        cancelController = new AbortController(); let refusal;
        try { await phase('actual-api-mid-encryption-cancel', () => exportApi(cancelController.signal)); }
        catch (error) { refusal = error; }
        cancelController = null;
        check(refusal?.code === 'BACKUP_EXPORT_CANCELLED' && cancelReads >= 65536 && active.size === 0 && fs.readdirSync(out).length === 0);
        details = { actualApiCancelled: true, encryptedSourceBytesObserved: cancelReads, verifiedResult: false, heldSink };
      } else {
        let refusal;
        try { result = await phase('actual-api-export', exportApi); } catch (error) { refusal = error; }
        if (id === 'archive-cap-refusal') {
          check(refusal?.code === 'BACKUP_V2_LIMIT_EXCEEDED' && !result && fs.readdirSync(out).length === 0);
          details = { exactPayloadAndManifestTargetBytes: 512 * MIB, ciphertextCapRefused: true, verifiedResult: false };
        } else {
          if (refusal) throw refusal;
          const { expected, manifestBytes } = await phase('bind-independent-fixtures', () =>
            bindFixtureInventory(result.manifest, fixtureExpected(), prepared.expected));
          const totalBytes = [...expected.values()].reduce((sum, file) => sum + file.size, 0);
          if (id === 'pattern-512mib') check(totalBytes === 512 * MIB);
          if (id === 'entries-5000') check(expected.size === 5000);
          const listed = await phase('independent-native-list', signal => runSevenZip({ mode: 'list', binary, cwd: out,
            archivePath: result.path, signal, stdoutLimit: BUDGETS.listingBytes, deadlineMs: BUDGETS.operationMs }));
          assertNativePayloads(listed.entries, expected);
          const sink = framedSink(listed.entries, expected);
          await phase('independent-native-read', signal => runSevenZip({ mode: 'extractAll', binary, cwd: out,
            archivePath: result.path, password, signal, stdoutLimit: totalBytes, deadlineMs: BUDGETS.operationMs,
            onStdout(chunk) { sample(); sink.write(chunk); } }));
          const independent = sink.finish();
          check(result.encryption === 'aes-256-zip' && result.manifest.version === 2 && fs.statSync(result.path).mode % 512 === 0o600);
          check(fs.readdirSync(out).length === 1 && counters.nativeCompression > 0);
          details = { manifestVersion: 2, manifestBytes: manifestBytes.length, uncompressedBytesIncludingManifest: totalBytes,
            encryptedEntries: expected.size, preparedAuthorityEntries: prepared.expected.size, ciphertextBytes: result.size,
            manifestSha256: hash(manifestBytes), independent, fixtureKind: kind, plaintextRetainedOutsideSources: false };
          details.sourceFixtureBinding = true;
        }
      }
      await phase('source-preservation', verifySources);
      const sourceBytes = [...generated.expected.values()].reduce((sum, item) => sum + item.size, 0) +
        fs.statSync(path.join(notes, 'terrariums.json')).size + fs.statSync(path.join(habitat, 'config.json')).size +
        fs.statSync(path.join(habitat, 'observations/2026-01-01-observations.jsonl')).size;
      const scratchLayoutUpperBoundBytes = sourceBytes + 2 * 512 * MIB + (generated.names.length + 8) * 16384 + 16 * MIB;
      check(scratchLayoutUpperBoundBytes <= BUDGETS.scratchBytes);
      details.sourceBytes = sourceBytes; details.scratchLayoutUpperBoundBytes = scratchLayoutUpperBoundBytes;
    }
    sample(); check(active.size === 0 && !earlyCleanup && fs.readdirSync('/proc/self/fd').length === baselineFd);
    check(!counters.fetch && !counters.worker && !counters.wasm);
    return { id, passed: true, milestone: 'C06-a', initializedRssBytes,
      peakNodeRssBytes: process.resourceUsage().maxRSS * 1024, peakFdSample: peakFd, fdEndEqualsBaseline: true,
      inheritedHardFdLimit: Number(fdLimit[2]), peakEncryptedSourceReaders: peakReaders, maxEncryptedSourceRequest: maxRequest,
      noEarlyDatasetCleanup: !earlyCleanup, noAssetActivity: counters, elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
      memoryScope: 'fresh Node API worker kernel maxRSS; excludes native 7-Zip peak, whole-server overhead and page cache',
      scratchScope: 'conservative logical layout allowance, not physical filesystem high-water',
      phases, provenance: { node: process.version, packageVersion: '2.23.0', installedNativeSha256: pins.candidate.entrySha256,
        conditionalArtifact: './index-native.cjs', sevenZipBinarySha256: pins.sevenZip.binarySha256 }, ...details };
  } finally {
    fs.openSync = originalOpen; fs.closeSync = originalClose; fs.readSync = originalRead; fs.rmSync = originalRemove;
    Object.assign(global, original); for (const [key, value] of Object.entries(wasmOriginal)) WebAssembly[key] = value;
  }
}

if (require.main === module) {
  qualifyGaiaExport(...process.argv.slice(2)).then(result => process.send(result, () => process.disconnect()), error => {
    process.exitCode = 1;
    process.send({ id: process.argv[2], passed: false, code: /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'C06_PROFILE_FAILED',
      measurements: { peakNodeRssBytes: process.resourceUsage().maxRSS * 1024, phase: error.phase } }, () => process.disconnect());
  });
}

module.exports = { qualifyGaiaExport, bindFixtureInventory, observeHeldSinkPlateau };
