'use strict';

// Test-owned observations only: no cohort, authority or registration capability.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { FAULT_POINTS } = require('./pilot-length-preference-process-faults');
const { loadHistorical } = require('../../../tests/helpers/blue-whale-c20-retained-source-view');

const sha256Hex = data => crypto.createHash('sha256').update(Buffer.isBuffer(data) ? data
  : typeof data === 'string' ? data : JSON.stringify(data)).digest('hex');
const fileHash = file => sha256Hex(fs.readFileSync(file));
function git(...args) {
  return cp.execFileSync('git', args, { encoding: 'utf8' }).trim();
}

const OBSERVER_SOURCE_INPUTS = Object.freeze([
  'tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector.js',
  'tests/blue-whale-bw-c20-pilot-weight-preference-process.test.js',
  'tests/helpers/bw-c20-v11-comparison-negatives.js',
  'tests/helpers/bw-c20-v11-crash-probes.js',
  'tests/helpers/bw-c20-v11-process-supervisor.js',
  'tests/helpers/bw-c20-v11-retained-source-preload.js',
  'tests/helpers/blue-whale-c20-retained-source-view.js',
  'tests/blue-whale-bw-c20-pilot-weight-preference-process-collector.test.js',
  'tests/blue-whale-bw-c20-pilot-weight-preference-raw-oracle.test.js'
]);
const RETAINED_SOURCE_PINS = Object.freeze([
  { path: 'package.json', size: 9900, sha256: 'db1be4015cd2f6b24a16bb28b37672c66430e2f1f35255607f8dcb81eb2301cd' },
  { path: 'lib/source-ownership.js', size: 49973, sha256: 'c1e65acd7ba83070054761afdd5c05f490a46eaad82fd8965519007bece61b43' },
  { path: 'lib/authorization.js', size: 22201, sha256: '6a2f9d9c66bf4494095933772d9c8e139b19434acd4328077fdf7fb371cab66a' }
]);

function retainedSourceViewDescriptor() {
  const historicalInputs = RETAINED_SOURCE_PINS.map(pin => {
    const bytes = loadHistorical(pin.path);
    if (bytes.length !== pin.size || sha256Hex(bytes) !== pin.sha256) {
      throw new Error(`Invalid retained source descriptor for ${pin.path}`);
    }
    return { ...pin };
  });
  return { mode: 'retained-reviewed', historicalInputs };
}

function isPathAbsent(file) {
  try {
    fs.lstatSync(file);
    return false;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
}

function currentSourceManifest() {
  const root = git('rev-parse', '--show-toplevel');
  const changed = `${git('diff', 'HEAD', '--name-only', '-z')}\0${git('ls-files', '--others', '--exclude-standard', '-z')}`;
  const deletedDiff = git('diff', 'HEAD', '--diff-filter=D', '--name-only', '-z');
  const deleted = new Set(deletedDiff.split('\0').filter(Boolean).map(file => path.normalize(file)));

  const selected = require('./pilot-component-authority-contract').sourceContractInventory({
    careEnabled: true, weightPreferenceEnabled: true
  });
  const required = new Set();
  for (const file of Object.values(selected).flat()) {
    required.add(path.normalize(path.relative(root, path.resolve(__dirname, file))));
  }
  for (const file of OBSERVER_SOURCE_INPUTS) {
    required.add(path.normalize(file));
  }

  const paths = new Set();
  for (const file of changed.split('\0').filter(Boolean)) {
    paths.add(path.normalize(file));
  }
  for (const file of required) {
    paths.add(file);
  }

  const artifacts = [...paths].sort().map(file => {
    const fullPath = path.join(root, file);
    if (!required.has(file) && deleted.has(file) && isPathAbsent(fullPath)) {
      try {
        const headBytes = cp.execFileSync('git', ['show', `HEAD:${file}`], { maxBuffer: 32 * 1024 * 1024 });
        return {
          path: file,
          deleted: true,
          sha256: null,
          headPreimageSha256: sha256Hex(headBytes)
        };
      } catch (_) {
        return { path: file, sha256: fileHash(fullPath) };
      }
    }
    return { path: file, sha256: fileHash(fullPath) };
  });

  return { head: git('rev-parse', 'HEAD'), artifacts, sha256: sha256Hex(artifacts) };
}

class V11ProcessEvidenceCollector {
  constructor({ sourceView = null } = {}) {
    const retainedMode = process.env.BW_C20_TEST_ENGINE_DIR === undefined &&
      process.env.BW_V11_EVIDENCE_REQUIRED !== '1';
    const effectiveSourceView = sourceView || (retainedMode
      ? retainedSourceViewDescriptor()
      : { mode: 'actual', historicalInputs: [] });
    this.targetPath = process.env.BW_V11_EVIDENCE_PATH || path.join(process.env.TMPDIR || '/tmp/opencode',
      `v11-process-observed-${process.pid}.json`);
    this.packet = { format: 'bw-c20-v11-process-observed-evidence', version: 1, status: 'PARTIAL_RUN',
      base: 'ab377aac0113027bf81729bc785445aa8dc597d5', head: git('rev-parse', 'HEAD'),
      sourceManifest: currentSourceManifest(), sourceView: effectiveSourceView, timestamp: new Date().toISOString(),
      runtime: { nodeVersion: process.version, nodeSha256: fileHash(process.execPath), argv: process.argv,
        jestLauncherSha256: fileHash(process.argv[1]), engineDirectory: process.env.BW_C20_TEST_ENGINE_DIR || null },
      lifecycle: null, setters: null, deniedPaths: null, nativeReadbacks: null, preKeyNegatives: null,
      crashFaultRows: [], pendingThrowRows: [] };
    if (this.packet.runtime.engineDirectory) {
      this.packet.runtime.engines = Object.fromEntries(['restic', 'borg'].map(engine => {
        const binary = path.join(this.packet.runtime.engineDirectory, engine);
        return [engine, { sha256: fileHash(binary), versionOutput: cp.execFileSync(binary,
          [engine === 'restic' ? 'version' : '--version'], { encoding: 'utf8' }).trim() }];
      }));
      this.packet.runtime.bwrapSha256 = fileHash('/usr/bin/bwrap');
    }
  }

  recordSourceManifest() {
    const actual = currentSourceManifest();
    if (actual.sha256 !== this.packet.sourceManifest.sha256) throw new Error('Process evidence source changed during run');
    this.flush();
  }

  recordLifecycle({ p1, p2, p3, idleReceipt, candidate }) {
    const summarize = child => ({ hostIdentity: child.hostIdentity, exitCode: child.exitCode,
      exitSignal: child.exitSignal, closeCode: child.closeCode, closeSignal: child.closeSignal,
      deathCheck: 'ESRCH' });
    this.packet.lifecycle = { p1: summarize(p1), p2: summarize(p2), p3: summarize(p3), idleReceipt, candidate };
    this.flush();
  }

  recordSetters(data) { this.packet.setters = data; this.flush(); }
  recordDeniedPaths(paths) {
    this.packet.deniedPaths = paths.map(file => {
      const stat = fs.lstatSync(file);
      return { path: file, exists: true, dev: String(stat.dev), ino: String(stat.ino),
        type: stat.isDirectory() ? 'directory' : 'file' };
    });
    this.flush();
  }
  recordNativeReadbacks(data) { this.packet.nativeReadbacks = data; this.flush(); }
  recordPreKeyNegatives(data) { this.packet.preKeyNegatives = data; this.flush(); }

  recordCrashFaultRow(row) {
    this.packet.crashFaultRows.push({ point: row.point, termination: 'IMMEDIATE_CRASH', exitCode: row.exitCode,
      hostIdentity: row.hostIdentity, closeCode: row.closeCode, phase: row.phase,
      crashTreeSha256: sha256Hex(row.afterCrashSnapshot), probes: row.probes });
    this.flush();
  }

  recordPendingThrowRow(row) {
    this.packet.pendingThrowRows.push({ point: row.point, termination: 'STILL_OWNING_THROW',
      thrownCode: row.thrownCode, faultWitness: row.faultWitness, phase: row.phase,
      postThrowTreeSha256: sha256Hex(row.postThrowSnapshot),
      probes: row.probes.map(probe => ({ operation: probe.operation, repetition: probe.repetition,
        code: probe.code, reason: probe.reason, treeSha256AfterProbe: sha256Hex(probe.snapshotAfterProbe),
        treeMatchesPostThrow: probe.treeMatchesPostThrow })) });
    this.flush();
  }

  finalize({ required = false } = {}) {
    this.recordSourceManifest();
    if (!required) { this.flush(); return; }
    const p = this.packet;
    const requireEvidence = (condition, message) => {
      if (!condition) throw new Error(`Incomplete BW-v11 process evidence: ${message}`);
    };
    const descriptorValid = p.sourceView?.mode === 'actual'
      ? Array.isArray(p.sourceView.historicalInputs) && p.sourceView.historicalInputs.length === 0
      : p.sourceView?.mode === 'retained-reviewed' &&
        Array.isArray(p.sourceView.historicalInputs) && p.sourceView.historicalInputs.length === 3 &&
        p.sourceView.historicalInputs.every(input => typeof input.path === 'string' &&
          Number.isSafeInteger(input.size) && input.size >= 0 && /^[a-f0-9]{64}$/.test(input.sha256 || ''));
    requireEvidence(descriptorValid && p.sourceView.mode === 'actual',
      'required evidence must use actual source inputs with a valid descriptor');
    requireEvidence(p.lifecycle && p.setters && p.preKeyNegatives, 'lifecycle/setters/negative controls');
    for (const role of ['p1', 'p2', 'p3']) {
      const child = p.lifecycle[role];
      requireEvidence(child?.hostIdentity && child.exitCode === 0 && child.closeCode === 0 &&
        child.exitSignal === null && child.closeSignal === null && child.deathCheck === 'ESRCH', role);
    }
    requireEvidence(new Set(['p1', 'p2', 'p3'].map(role => p.lifecycle[role].hostIdentity.pid)).size === 3, 'distinct PIDs');
    requireEvidence(p.setters.writes?.length === 4 && p.setters.replay?.setterDelta === 0 &&
      p.setters.replay.stateBeforeSha256 === p.setters.replay.stateAfterSha256 &&
      /^[0-9a-f]{64}$/.test(p.setters.replay.stateBeforeSha256 || '') && p.setters.sameUnitNewId?.setterDelta === 1,
    'actual setter/replay observations');
    requireEvidence(p.deniedPaths?.length >= 10 && p.deniedPaths.every(item => item.exists), 'existing denied paths');
    for (const engine of ['restic', 'borg']) {
      const result = p.nativeReadbacks?.[engine];
      requireEvidence(result && ['C1', 'C2', 'C1_after_C2'].every(cut =>
        result[cut]?.tableCount === 41 && result[cut].matched && result[cut].reconstructionOrigin?.simulated === false), engine);
      requireEvidence(result.C1.appNativeId === result.C1_after_C2.appNativeId &&
        result.C1.mediaNativeId === result.C1_after_C2.mediaNativeId, `${engine} original C1 IDs`);
    }
    requireEvidence(p.preKeyNegatives.keyArtifactReads === 0 && p.preKeyNegatives.engineLaunches === 0 &&
      p.preKeyNegatives.outputDirectoryCreated === false, 'negative side effects');
    requireEvidence(p.crashFaultRows.length === FAULT_POINTS.length &&
      FAULT_POINTS.every(point => p.crashFaultRows.filter(row => row.point === point).length === 1), 'all crash points');
    for (const row of p.crashFaultRows) {
      requireEvidence(row.hostIdentity && row.exitCode === 42 && row.closeCode === 42, `crash identity ${row.point}`);
      requireEvidence(row.probes.length === (row.point === 'before_reservation' ? 1 : 4) &&
        row.probes.every(probe => probe.treeSha256AfterProbe === row.crashTreeSha256), `crash probes ${row.point}`);
    }
    const pending = FAULT_POINTS.filter(point => !['before_reservation', 'complete_preseal'].includes(point));
    requireEvidence(p.pendingThrowRows.length === pending.length &&
      pending.every(point => p.pendingThrowRows.filter(row => row.point === point).length === 1), 'all pending throw companions');
    for (const row of p.pendingThrowRows) {
      requireEvidence(row.faultWitness === row.point && row.probes.length === 10 && row.probes.every(probe => probe.treeMatchesPostThrow &&
        probe.treeSha256AfterProbe === row.postThrowTreeSha256 && probe.reason === 'PENDING_UNCERTAIN_APPEND'),
      `companion repeated consumer probes ${row.point}`);
    }
    p.status = 'COMPLETE';
    this.flush();
  }

  flush() {
    const directory = path.dirname(this.targetPath);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = `${this.targetPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(this.packet, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, this.targetPath);
  }
}

const defaultCollector = new V11ProcessEvidenceCollector();
module.exports = { V11ProcessEvidenceCollector, defaultCollector, sha256Hex };
