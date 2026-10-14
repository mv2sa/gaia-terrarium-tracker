'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { createCareHistoryStore, scopeKeyFor } = require('./helpers/bw-c20-care-fixtures');
const { readPinnedComponentComparisonProof } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-comparison-proof');
const { runPreparedPilotControlComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-offline-comparison');
const comparisonRecordFiles = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-comparison-record');
const processEvidence = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-continuity-process-evidence');
const { sourceSnapshot, authorityHistorySnapshot, privateOwnerSnapshot, intentSnapshot,
  authorityHeadSnapshot, preferenceStateSnapshot, assertV10PreferenceResidue,
  sourceWithoutMutationLocks, expectedCuts, expectedDirectories,
  assertPublicProofTampering, assertEngineFreeControlBinding } = processEvidence;
const { FAULT_POINTS: PREFERENCE_FAULT_POINTS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-process-faults');

const worker = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const TERRARIUM = 'forest-1';
const V10 = Object.freeze({ careContinuityEnabled: true, care: true, length: true,
  lengthPreference: true, continuity: true });

function phaseConfig(root, flags = {}) {
  return {
    terrariumId: TERRARIUM, authorityRoot: path.join(root, 'authority'), dbDir: path.join(root, 'db'),
    filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
    controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'),
    sourceCacheRoot: path.join(root, 'source-cache'), sourceCacheSentinel: path.join(root, 'source-cache', 'sentinel.bin'),
    simulated: false,
    ...flags
  };
}

function prepareSourceCache(config) {
  fs.mkdirSync(config.sourceCacheRoot, { mode: 0o700 });
  fs.writeFileSync(config.sourceCacheSentinel, Buffer.from('independent source-cache sentinel'), { mode: 0o600 });
}

function launch(phase, root, config, tag = phase, engineToolsDir = undefined) {
  const configFile = path.join(root, `${tag}.json`);
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const env = { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR, NODE_ENV: 'test' };
  if (engineToolsDir !== undefined) env.BW_C20_TEST_ENGINE_DIR = engineToolsDir;
  return spawnSync(process.execPath, [worker, phase, configFile], {
    cwd: root, encoding: 'utf8', timeout: 240000,
    env
  });
}

function launchLive(phase, root, config, tag = phase) {
  const configFile = path.join(root, `${tag}.json`);
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const child = spawn(process.execPath, [worker, phase, configFile], {
    cwd: root, env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH,
      TMPDIR: process.env.TMPDIR, NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'pipe']
  });
  child.stdoutLines = [];
  child.stdoutBuffer = '';
  child.stdoutText = '';
  child.stderrText = '';
  child.lineWaiters = [];
  child.terminal = null;
  child.closed = null;
  child.terminalPromise = new Promise(resolve => {
    const settle = terminal => {
      if (child.terminal) return;
      child.terminal = terminal;
      resolve(terminal);
      if (child.stdoutBuffer && child.lineWaiters.length) {
        child.lineWaiters.shift().reject(new Error('Live child closed with an incomplete JSON line'));
      }
    };
    child.once('exit', (code, signal) => settle({ code, signal, error: null }));
    child.once('error', error => settle({ code: null, signal: null, error }));
  });
  child.closePromise = new Promise(resolve => child.once('close', (code, signal) => {
    child.closed = { code, signal };
    for (const waiter of child.lineWaiters.splice(0)) {
      waiter.reject(new Error(`Live child closed before its JSON line: ${child.stderrText}`));
    }
    resolve(child.closed);
  }));
  child.stdout.on('data', chunk => {
    child.stdoutText += chunk.toString('utf8');
    child.stdoutBuffer += chunk.toString('utf8');
    let newline = child.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = child.stdoutBuffer.slice(0, newline);
      child.stdoutBuffer = child.stdoutBuffer.slice(newline + 1);
      const waiter = child.lineWaiters.shift();
      if (waiter) waiter.resolve(line);
      else child.stdoutLines.push(line);
      newline = child.stdoutBuffer.indexOf('\n');
    }
  });
  child.stderr.on('data', chunk => { child.stderrText += chunk.toString('utf8'); });
  child.once('error', error => {
    child.spawnError = error;
    for (const waiter of child.lineWaiters.splice(0)) waiter.reject(error);
  });
  return child;
}

function nextJsonLine(child) {
  if (child.stdoutLines.length) return Promise.resolve(JSON.parse(child.stdoutLines.shift()));
  if (child.closed) return Promise.reject(new Error(`Live child closed before its JSON line: ${child.stderrText}`));
  return new Promise((resolve, reject) => child.lineWaiters.push({
    resolve: line => { try { resolve(JSON.parse(line)); } catch (error) { reject(error); } }, reject
  }));
}

async function childExit(child) {
  const terminal = child.terminal || (child.exitCode !== null || child.signalCode !== null
    ? { code: child.exitCode, signal: child.signalCode } : await child.terminalPromise);
  const closed = child.closed || await child.closePromise;
  return { code: terminal.code, signal: terminal.signal, error: terminal.error || null,
    closed: true, closeCode: closed.code, closeSignal: closed.signal };
}

function rejectBeforeRootSetup(phase, flags, message) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-mode-'));
  fs.chmodSync(root, 0o700);
  const config = phaseConfig(root, flags);
  try {
    const child = launch(phase, root, config);
    expect(child.status).toBe(1);
    expect(child.stderr).toContain(message);
    for (const key of ['authorityRoot', 'dbDir', 'filesRoot', 'stagingRoot', 'controlRoot', 'comparisonRoot', 'sourceCacheRoot']) {
      expect(fs.existsSync(config[key])).toBe(false);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function expectChildExited(child, identity) {
  expect(child.status).toBe(0);
  expect(identity).toMatchObject({ pid: child.pid, bootId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    startTicks: expect.stringMatching(/^\d+$/) });
  let observed;
  try { process.kill(child.pid, 0); } catch (error) { observed = error; }
  expect(observed?.code).toBe('ESRCH');
}







function expectSourceSnapshot(config, before) {
  expect(sourceSnapshot(config)).toEqual(before);
}

function expectCareRefusalPayload(result) {
  expect(`${result.blockedCode}:${result.blocked}:${result.blockedReason}`).toMatch(
    /CARE_AUTHORITY_REFUSED|CARE_CUSTODY_REFUSED|CARE_PREFERENCE_RECORD_REFUSED|PENDING_UNCERTAIN_APPEND|Protected continuity operation is pending|Continuity custody differs from the signed head|Unsafe continuity version allocation|Continuity current version was cloned|COLD_NATIVE_LOCK_PRESENT/
  );
}

function expectCareRefusalExit(child) {
  expect(child.status).toBe(1);
  expect(`${child.stderr}\n${child.stdout}`).toMatch(
    /CARE_AUTHORITY_REFUSED|CARE_CUSTODY_REFUSED|CARE_PREFERENCE_RECORD_REFUSED|PENDING_UNCERTAIN_APPEND|Protected continuity operation is pending|Continuity custody differs from the signed head|Unsafe continuity version allocation|Continuity current version was cloned|COLD_NATIVE_LOCK_PRESENT/
  );
}


function readProof(config, trustedPin, c1, c2) {
  return readPinnedComponentComparisonProof({ authorityRoot: config.authorityRoot, trustedPin,
    expectedTerrariumId: TERRARIUM, expectedHeadSha256: c2.c2HeadSha256,
    expectedCuts: [{ ordinal: '1', cutSha256: c1.c1CutSha256, headSha256: c1.c1HeadSha256 },
      { ordinal: '2', cutSha256: c2.c2CutSha256, headSha256: c2.c2HeadSha256 }] });
}

function runV10WorkerLifecycle(root, engineToolsDir = undefined) {
  const config = phaseConfig(root, V10);
  prepareSourceCache(config);
  const p1 = launch('p1', root, config);
  if (p1.status !== 0) throw new Error(`v10 P1 failed: ${p1.stderr}`);
  const first = JSON.parse(p1.stdout.trim().split('\n').pop());
  expectChildExited(p1, first.phase1ProcessIdentity);
  expect(first.c1CutSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(first.c1HeadSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(first.initialPreferenceGeneration).toMatchObject({ status: 'NATIVE_GENERATED', preferred_unit: 'mm' });
  expect(first.c1PreferenceResult).toMatchObject({ status: 'NATIVE_COMMITTED', preferred_unit: 'cm' });

  const publicationsFile = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
  const c1Publications = fs.readFileSync(publicationsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  for (const kind of ['care_append', 'care_length_append', 'care_preference_replace', 'continuity_merge']) {
    expect(c1Publications.filter(record => record.kind === kind)).toHaveLength(1);
  }
  const c1WeightBytes = fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-weights.jsonl'));
  const c1LengthBytes = fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-lengths.jsonl'));
  const weights = fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-weights.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  const lengths = fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-lengths.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  expect(weights.some(record => record.record_id.endsWith('c000') && record.type === 'resident_weight')).toBe(true);
  expect(lengths.some(record => record.record_id.endsWith('c100') && record.type === 'resident_length')).toBe(true);

  config.trustedPin = first.trustedPin;
  config.expectedBaseSha256 = first.c1CutSha256;
  config.expectedHeadSha256 = first.c1HeadSha256;
  config.c1PreferenceVersion = first.c1PreferenceResult.preferenceVersion;
  config.phase1ProcessIdentity = first.phase1ProcessIdentity;
  config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'), path.join(config.filesRoot, 'N'),
    path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'), path.join(config.filesRoot, 'pilot-journal'),
    config.authorityRoot, config.stagingRoot, config.controlRoot, config.sourceCacheRoot,
    config.sourceCacheSentinel];
  const p2 = launch('p2', root, config, 'p2', engineToolsDir);
  if (p2.status !== 0) throw new Error(`v10 P2 failed: ${p2.stderr}`);
  const second = JSON.parse(p2.stdout.trim().split('\n').pop());
  expectChildExited(p2, second.phase2ProcessIdentity);
  expect(second.c2CutSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(second.c2HeadSha256).toMatch(/^[0-9a-f]{64}$/);
  if (engineToolsDir !== undefined) expect(second.comparisonResult).toMatchObject({ archiveStatus: 'PREPARED_NOT_COMPARED' });
  else {
    expect(second.comparisonResult).toMatchObject({ archiveStatus: 'NOT_RUN_ENGINE_OPT_IN_ABSENT',
      nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false });
    expect(second.comparisonPreparationRef).toBeUndefined();
    expect(fs.existsSync(config.comparisonRoot)).toBe(false);
  }
  const p2Publications = fs.readFileSync(publicationsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(p2Publications.filter(record => record.kind === 'continuity_merge')).toHaveLength(2);
  expect(p2Publications.filter(record => record.kind === 'care_append')).toHaveLength(2);
  expect(p2Publications.filter(record => record.kind === 'care_length_append')).toHaveLength(2);
  expect(p2Publications.filter(record => record.kind === 'care_preference_replace')).toHaveLength(3);
  expect(fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-weights.jsonl'))
    .subarray(0, c1WeightBytes.length).equals(c1WeightBytes)).toBe(true);
  expect(fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-lengths.jsonl'))
    .subarray(0, c1LengthBytes.length).equals(c1LengthBytes)).toBe(true);
  const beforeP3 = sourceSnapshot(config);
  const sourceCacheBeforeP3 = fs.readFileSync(config.sourceCacheSentinel);
  const proofBeforeP3 = readProof(config, first.trustedPin, first, second);

  config.expectedBaseSha256 = second.c2CutSha256;
  config.expectedHeadSha256 = second.c2HeadSha256;
  config.phase2ProcessIdentity = second.phase2ProcessIdentity;
  const p3 = launch('p3', root, config);
  if (p3.status !== 0) throw new Error(`v10 P3 failed: ${p3.stderr}`);
  const third = JSON.parse(p3.stdout.trim().split('\n').pop());
  expect(third.isIdle).toBe(true);
  expectChildExited(p3, third.phase3ProcessIdentity);
  expect(third.preferenceProcessCounters.setterCalls).toBe(0);
  expect(third.phase3IdleReceipt).toMatchObject({ format: 'bw-c20-v10-p3-idle-receipt',
    isIdle: true, committedC3: false, c2CutSha256: second.c2CutSha256,
    c2HeadSha256: second.c2HeadSha256, processIdentity: third.phase3ProcessIdentity, setterCalls: 0 });
  expectSourceSnapshot(config, beforeP3);
  expect(fs.readFileSync(config.sourceCacheSentinel)).toEqual(sourceCacheBeforeP3);
  const proofAfterP3 = readProof(config, first.trustedPin, first, second);
  expect(proofAfterP3.currentHead).toEqual(proofBeforeP3.currentHead);
  expect(proofAfterP3.signedHead).toEqual(proofBeforeP3.signedHead);
  expect(proofAfterP3.protectedTips).toEqual(proofBeforeP3.protectedTips);
  expect(proofAfterP3.candidateChain.map(candidate => candidate.sha256))
    .toEqual(proofBeforeP3.candidateChain.map(candidate => candidate.sha256));
  return { config, first, second, third, proofAfterP3 };
}

function bootV10C1(root) {
  const config = phaseConfig(root, V10);
  prepareSourceCache(config);
  const p1 = launch('p1', root, config);
  if (p1.status !== 0) throw new Error(`v10 P1 failed: ${p1.stderr}`);
  const first = JSON.parse(p1.stdout.trim().split('\n').pop());
  expectChildExited(p1, first.phase1ProcessIdentity);
  Object.assign(config, { trustedPin: first.trustedPin, expectedBaseSha256: first.c1CutSha256,
    expectedHeadSha256: first.c1HeadSha256, c1PreferenceVersion: first.c1PreferenceResult.preferenceVersion,
    phase1ProcessIdentity: first.phase1ProcessIdentity });
  return { config, first };
}











describe('BW-C20 v10 care-continuity worker opt-in and P1 process evidence', () => {
  test('a non-care raw oracle refuses unproven baseline lock residue without effects', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-legacy-baseline-oracle-'));
    fs.chmodSync(root, 0o700);
    const roots = Object.fromEntries(['N', 'T', 'R'].map(name => [name, path.join(root, name)]));
    try {
      for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 });
      fs.mkdirSync(path.join(root, 'pilot-journal'), { mode: 0o700 });
      const parent = path.join(roots.N, TERRARIUM);
      fs.mkdirSync(parent, { mode: 0o700 });
      const lock = path.join(parent, 'enclosure_baseline.json.mutation-lock');
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, 'owner.json'), Buffer.from('preserved-owner'), { mode: 0o600 });
      const before = sourceSnapshot({ filesRoot: root });
      expect(() => require('../tools/blue-whale/bw-c20-durable-admission/oracle').freezeSourceOracle({
        roots, terrariumId: TERRARIUM, registry: { terrariums: [{ id: TERRARIUM }] }
      })).toThrow('Unproven care baseline mutation lock blocks source-oracle capture');
      expect(sourceSnapshot({ filesRoot: root })).toEqual(before);
    } finally { fs.rmSync(root, { recursive: true }); }
  });
  test.each(['p1', 'p2', 'p3'])('%s rejects an incomplete v10 tuple before root setup', phase => {
    rejectBeforeRootSetup(phase, { ...V10, continuity: false }, 'CARE_CONTINUITY_MODE_INVALID');
  });

  test.each([
    ['care', { care: false }], ['length', { length: false }],
    ['lengthPreference', { lengthPreference: false }], ['continuity', { continuity: false }]
  ])('v10 partial tuple (%s) has no filesystem effects', (_name, partial) => {
    rejectBeforeRootSetup('p1', { ...V10, ...partial }, 'CARE_CONTINUITY_MODE_INVALID');
  });

  test.each([
    ['string-false', 'false'], ['string-true', 'true'], ['number', 1], ['null', null]
  ])('v10 opt-in %s is not coerced', (_name, value) => {
    rejectBeforeRootSetup('p1', { ...V10, careContinuityEnabled: value }, 'CARE_CONTINUITY_MODE_INVALID');
  });

  test.each(['birth', 'reservedPublication', 'recovery', 'recoveryEnabled', 'authOutbox'])(
    'v10 excludes %s before filesystem setup', excluded => {
      rejectBeforeRootSetup('p1', { ...V10, [excluded]: true }, 'CARE_CONTINUITY_MODE_INVALID');
    }
  );

  test.each([['absent', undefined], ['false', false]])(
    'legacy preference plus continuity (%s opt-in) retains its exact refusal', (_name, value) => {
      const flags = { care: true, length: true, lengthPreference: true, continuity: true };
      if (value !== undefined) flags.careContinuityEnabled = value;
      rejectBeforeRootSetup('p1', flags, 'LENGTH_PREFERENCE_OPTIONAL_COMBINATION_UNQUALIFIED');
    }
  );

  test.each([['p2', 'phase1ProcessIdentity'], ['p3', 'phase2ProcessIdentity']])(
    '%s refuses a live predecessor PID before creating roots', (phase, identityField) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-live-predecessor-'));
      fs.chmodSync(root, 0o700);
      try {
        const config = phaseConfig(root, V10);
        config[identityField] = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process')
          .currentProcessIdentity();
        const child = launch(phase, root, config, `${phase}-live-predecessor`);
        expect(child.status).toBe(1);
        expect(child.stderr).toContain('requires observed death of the preceding participant');
        for (const key of ['authorityRoot', 'dbDir', 'filesRoot', 'stagingRoot', 'controlRoot', 'comparisonRoot']) {
          expect(fs.existsSync(config[key])).toBe(false);
        }
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  );

  test('P1 dies after one signed C1, fresh P2 seals C2, and fresh P3 exits idle', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-lifecycle-'));
    fs.chmodSync(root, 0o700);
    try {
      const lifecycle = runV10WorkerLifecycle(root);
      expect(lifecycle.proofAfterP3.enrollment).toMatchObject({ contractVersion: 10,
        careWorkflows: ['weight_record', 'length_record', 'length_preference'],
        enabledCohorts: ['observation_append', 'profile_put', 'profile_delete', 'care_append',
          'care_length_append', 'care_preference_replace', 'continuity_merge'] });
      expect(lifecycle.proofAfterP3.signedHead.payload).toMatchObject({ ordinal: '2',
        cutSha256: lifecycle.second.c2CutSha256 });
      const authorityContract = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
      expect(() => authorityContract.assertSourceContractBindings({
        ...lifecycle.proofAfterP3.enrollment, writerEnvelope: 'tampered-envelope'
      })).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      const alteredSource = {
        readSourceBytes(relativePath, file) {
          const bytes = fs.readFileSync(file);
          if (relativePath === 'pilot-care-worker.js') bytes[0] ^= 1;
          return bytes;
        }
      };
      expect(() => authorityContract.assertSourceContractBindings(lifecycle.proofAfterP3.enrollment, alteredSource))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      expect(fs.readFileSync(path.join(lifecycle.config.filesRoot, 'pilot-journal', 'continuity-noops.jsonl'), 'utf8'))
        .toContain('tx-cont-c2-noop-1');
      assertPublicProofTampering(root, lifecycle);
      assertEngineFreeControlBinding(lifecycle);
      const borgKeyRoot = path.join(root, 'owned-borg-keys');
      fs.mkdirSync(borgKeyRoot, { mode: 0o700 });
      const exportedKey = path.join(borgKeyRoot, 'app-export-key.borg');
      fs.writeFileSync(exportedKey, Buffer.from('test export key'), { mode: 0o644 });
      const exportRef = comparisonRecordFiles.captureOwnedBorgExportKeyRef(exportedKey, borgKeyRoot);
      expect(exportRef.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.statSync(exportedKey).mode & 0o777).toBe(0o600);
      const symlink = path.join(borgKeyRoot, 'symlink-key');
      fs.symlinkSync(exportedKey, symlink);
      expect(() => comparisonRecordFiles.captureOwnedBorgExportKeyRef(symlink, borgKeyRoot)).toThrow();
      const hardlink = path.join(borgKeyRoot, 'hardlink-key');
      fs.linkSync(exportedKey, hardlink);
      expect(() => comparisonRecordFiles.captureOwnedBorgExportKeyRef(hardlink, borgKeyRoot)).toThrow();
      const groupWritable = path.join(borgKeyRoot, 'group-writable-key');
      fs.writeFileSync(groupWritable, Buffer.from('group writable'), { mode: 0o600 });
      fs.chmodSync(groupWritable, 0o660);
      expect(() => comparisonRecordFiles.captureOwnedBorgExportKeyRef(groupWritable, borgKeyRoot)).toThrow();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 300000);

  test.each(['held-before-native', 'after-flush-before-committed'])(
    'an actual P2 unreserved continuity fault at %s dies and cold inspection preserves evidence', point => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-fault-'));
      fs.chmodSync(root, 0o700);
      try {
        const { config, first } = bootV10C1(root);
        config.careContinuityFaultPoint = point;
        const p2 = launch('p2', root, config, 'p2-fault');
        if (p2.status !== 42) throw new Error(`continuity P2 did not reach ${point}: ${p2.stderr}`);
        const crashed = JSON.parse(p2.stdout.trim().split('\n').pop());
        expect(crashed).toMatchObject({ status: 'CRASHED', exitCode: 42, pid: p2.pid,
          bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), startTicks: expect.stringMatching(/^\d+$/),
          isDead: true, point });
        let death;
        try { process.kill(crashed.pid, 0); } catch (error) { death = error; }
        expect(death?.code).toBe('ESRCH');

        const installLock = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json.mutation-lock');
        const baselineLock = path.join(config.filesRoot, 'N', TERRARIUM, 'enclosure_baseline.json.mutation-lock');
        const owners = [privateOwnerSnapshot(installLock), privateOwnerSnapshot(baselineLock)];
        const sources = sourceSnapshot(config), intents = intentSnapshot(config);
        const head = authorityHeadSnapshot(config.authorityRoot);
        const continuityIntents = intents.map(([, bytes]) => JSON.parse(bytes.toString('utf8')))
          .filter(intent => intent.kind === 'continuity_merge');
        if (point === 'held-before-native') expect(continuityIntents).toHaveLength(0);
        else expect(continuityIntents).toMatchObject([{ transactionId: 'tx-cont-c2-1', state: 'PREPARED' }]);
        const inspectConfig = { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM };
        const inspect = launch('care-inspect', root, inspectConfig, 'inspect-p2-fault');
        expect(inspect.status).toBe(0);
        const blocked = JSON.parse(inspect.stdout.trim().split('\n').pop());
        expectCareRefusalPayload(blocked);
        if (point === 'held-before-native') expect(blocked.blockedReason).toBe('COLD_NATIVE_LOCK_PRESENT');
        else expect(`${blocked.blocked}:${blocked.blockedReason}`).toMatch(/PENDING_UNCERTAIN_APPEND|Protected continuity operation is pending/);
        expect(sourceSnapshot(config)).toEqual(sources);
        expect(intentSnapshot(config)).toEqual(intents);
        expect(authorityHeadSnapshot(config.authorityRoot)).toEqual(head);
        expect(privateOwnerSnapshot(installLock)).toEqual(owners[0]);
        expect(privateOwnerSnapshot(baselineLock)).toEqual(owners[1]);
        for (const [lock, parent] of [[installLock, path.dirname(installLock)], [baselineLock, path.dirname(baselineLock)]]) {
          expect(fs.readdirSync(parent).some(name => name.startsWith(`${path.basename(lock)}.releasing-`))).toBe(false);
        }
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  );

  test.each(['after_prepared', 'short_write', 'before_file_sync', 'after_file_sync', 'before_parent_sync',
    'after_parent_sync', 'after_settle_before_publication', 'after_publication_before_current'])(
    'a v10 P2 child dies at the genuine C2 care append boundary %s without losing C1 history', point => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-care-fault-'));
      fs.chmodSync(root, 0o700);
      try {
        const { config, first } = bootV10C1(root);
        const ledger = path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-weights.jsonl');
        const c1Bytes = fs.readFileSync(ledger);
        config.careFaultPoint = point;
        const p2 = launch('p2', root, config, `p2-care-${point}`);
        expect(p2.status).toBe(42);
        const crashed = JSON.parse(p2.stdout.trim().split('\n').pop());
        expect(crashed).toMatchObject({ status: 'CRASHED', exitCode: 42, pid: p2.pid, point,
          bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), startTicks: expect.stringMatching(/^\d+$/) });
        expect(() => process.kill(crashed.pid, 0)).toThrow();
        const after = fs.readFileSync(ledger);
        expect(after.subarray(0, c1Bytes.length)).toEqual(c1Bytes);
        const store = createCareHistoryStore({ root: path.join(config.authorityRoot, 'care-history') });
        const scope = scopeKeyFor(TERRARIUM, ledger);
        const chain = store.verifyChain({ scopeKey: scope });
        expect(chain.suffixCount).toBe(2);
        const history = store.readAll({ scopeKey: scope });
        const suffix = history.suffixes[1].bytes;
        if (point === 'after_prepared') expect(after).toEqual(c1Bytes);
        else if (point === 'short_write') {
          const partial = after.subarray(c1Bytes.length);
          expect(partial.length).toBeGreaterThan(0);
          expect(partial.length).toBeLessThan(suffix.length);
          expect(partial).toEqual(suffix.subarray(0, partial.length));
          expect(crashed.bytesWritten).toBe(partial.length);
        } else expect(after).toEqual(Buffer.concat([c1Bytes, suffix]));
        const beforeInspect = sourceSnapshot(config), intents = intentSnapshot(config);
        const historyBefore = authorityHistorySnapshot(config);
        const head = authorityHeadSnapshot(config.authorityRoot);
        const inspect = launch('care-inspect', root,
          { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM }, 'care-fault-inspect');
        expect(inspect.status).toBe(0);
        const blocked = JSON.parse(inspect.stdout.trim().split('\n').pop());
        expectCareRefusalPayload(blocked);
        expect(sourceSnapshot(config)).toEqual(beforeInspect);
        expect(authorityHistorySnapshot(config)).toEqual(historyBefore);
        expect(intentSnapshot(config)).toEqual(intents);
        expect(authorityHeadSnapshot(config.authorityRoot)).toEqual(head);
        expect(store.readAll({ scopeKey: scope })).toEqual(history);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }, 300000
  );

  test('an actual completed C2 source/cut remains unsealed after P2 dies at the pre-seal boundary', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-unsealed-'));
    fs.chmodSync(root, 0o700);
    try {
      const { config, first } = bootV10C1(root);
      const weightFile = path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-weights.jsonl');
      const c1WeightBytes = fs.readFileSync(weightFile);
      config.careFaultPoint = 'pre_seal';
      const p2 = launch('p2', root, config, 'p2-unsealed-c2');
      expect(p2.status).toBe(42);
      const crashed = JSON.parse(p2.stdout.trim().split('\n').pop());
      expect(crashed).toMatchObject({ status: 'CRASHED', exitCode: 42, pid: p2.pid,
        point: 'pre_seal', ordinal: '2', cutSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), startTicks: expect.stringMatching(/^\d+$/) });
      expect(() => process.kill(p2.pid, 0)).toThrow();
      expect(fs.readdirSync(path.join(config.stagingRoot, 'cut-2')).length).toBeGreaterThan(0);
      const continuity = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'), 'utf8'));
      expect(continuity.events).toContainEqual(expect.objectContaining({
        event_id: '00000000-0000-4000-8000-000000000103'
      }));
      const weightAfter = fs.readFileSync(weightFile);
      expect(weightAfter.subarray(0, c1WeightBytes.length)).toEqual(c1WeightBytes);
      expect(authorityHeadSnapshot(config.authorityRoot).head.cut_sha256).toBe(first.c1CutSha256);
      const beforeInspect = sourceSnapshot(config), history = authorityHistorySnapshot(config), intents = intentSnapshot(config);
      expect(intents.map(([, bytes]) => JSON.parse(bytes.toString('utf8')))
        .filter(intent => ['care_append', 'care_length_append', 'care_preference_replace', 'continuity_merge'].includes(intent.kind)))
        .toHaveLength(0);
      const inspect = launch('care-inspect', root,
        { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM }, 'unsealed-inspect');
      expect(inspect.status).toBe(0);
      expectCareRefusalPayload(JSON.parse(inspect.stdout.trim().split('\n').pop()));
      expect(sourceSnapshot(config)).toEqual(beforeInspect);
      expect(authorityHistorySnapshot(config)).toEqual(history);
      expect(intentSnapshot(config)).toEqual(intents);
      expect(authorityHeadSnapshot(config.authorityRoot).head.cut_sha256).toBe(first.c1CutSha256);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 300000);

  test.each(PREFERENCE_FAULT_POINTS)(
    'a v10 P2 child preserves its actual preference boundary %s and refuses cold reopen', point => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-pref-fault-'));
      fs.chmodSync(root, 0o700);
      try {
        const { config, first } = bootV10C1(root);
        const preferenceBefore = preferenceStateSnapshot(config);
        config.preferenceFaultPoint = point;
        config.preferenceOperationId = crypto.randomUUID();
        const p2 = launch('p2', root, config, `p2-pref-${point}`);
        expect(p2.status).toBe(42);
        const crashed = JSON.parse(p2.stdout.trim().split('\n').pop());
        expect(crashed).toMatchObject({ status: 'CRASHED', exitCode: 42, pid: p2.pid, point,
          bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), startTicks: expect.stringMatching(/^\d+$/) });
        expect(() => process.kill(crashed.pid, 0)).toThrow();
        const preferenceAfter = preferenceStateSnapshot(config);
        assertV10PreferenceResidue(preferenceBefore, preferenceAfter, point, config.preferenceOperationId);
        const beforeInspect = sourceSnapshot(config), intents = intentSnapshot(config);
        const historyBefore = authorityHistorySnapshot(config);
        const head = authorityHeadSnapshot(config.authorityRoot);
        expect(head.head.cut_sha256).toBe(first.c1CutSha256);
        const prefPath = path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-length-preferences.json');
        expect(fs.readFileSync(prefPath).length).toBeGreaterThan(0);
        const inspect = launch('care-inspect', root,
          { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM }, 'pref-fault-inspect');
        expect(inspect.status).toBe(0);
        const blocked = JSON.parse(inspect.stdout.trim().split('\n').pop());
        expectCareRefusalPayload(blocked);
        expect(sourceSnapshot(config)).toEqual(beforeInspect);
        expect(authorityHistorySnapshot(config)).toEqual(historyBefore);
        expect(intentSnapshot(config)).toEqual(intents);
        expect(authorityHeadSnapshot(config.authorityRoot)).toEqual(head);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }, 300000
  );

  test('a live flushed unreserved append blocks reciprocal care, preference, P2, and cold reads before injected throw', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-live-'));
    fs.chmodSync(root, 0o700);
    let child;
    try {
      const { config, first } = bootV10C1(root);
      const continuityFile = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json');
      config.careContinuityFaultPoint = 'after-flush-before-committed';
      config.careContinuityFaultMode = 'hold-after-throw';
      child = launchLive('p2', root, config, 'p2-live-pending');
      const live = await nextJsonLine(child);
      expect(live).toMatchObject({ status: 'LIVE_PENDING', point: config.careContinuityFaultPoint,
        phase: 'p2', pid: child.pid, bootId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        startTicks: expect.stringMatching(/^\d+$/) });
      expect(() => process.kill(child.pid, 0)).not.toThrow();
      expect(fs.readFileSync(continuityFile).equals(Buffer.from(''))).toBe(false);
      expect(JSON.parse(fs.readFileSync(continuityFile, 'utf8')).events)
        .toContainEqual(expect.objectContaining({ event_id: '00000000-0000-4000-8000-000000000103' }));
      const installLock = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json.mutation-lock');
      const baselineLock = path.join(config.filesRoot, 'N', TERRARIUM, 'enclosure_baseline.json.mutation-lock');
      const liveSource = sourceSnapshot(config), liveIntents = intentSnapshot(config);
      const liveHistory = authorityHistorySnapshot(config);
      const liveHead = authorityHeadSnapshot(config.authorityRoot);
      expect(liveIntents.map(([, bytes]) => JSON.parse(bytes.toString('utf8')))
        .filter(intent => intent.kind === 'continuity_merge')).toMatchObject([
        { transactionId: 'tx-cont-c2-1', state: 'PREPARED' }
      ]);
      expect(privateOwnerSnapshot(installLock)).not.toBeNull();
      const inspect = launch('care-inspect', root,
        { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM }, 'live-inspect');
      expect(inspect.status).toBe(0);
      const readResult = JSON.parse(inspect.stdout.trim().split('\n').pop());
      expectCareRefusalPayload(readResult);

      const blockedBootstrap = launch('p2', root, { ...config, careContinuityFaultPoint: undefined,
        careContinuityFaultMode: undefined }, 'live-p2-reopen');
      expectCareRefusalExit(blockedBootstrap);
      const careWriter = launch('care-fault', root, { ...V10, authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin, terrariumId: TERRARIUM, residentId: `resident-${TERRARIUM}-active`,
        careFaultPoint: 'after_prepared' }, 'live-care-writer');
      expectCareRefusalExit(careWriter);
      const preferenceWriter = launch('pref-fault', root, { ...V10, authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin, terrariumId: TERRARIUM, preferenceFaultPoint: 'after_prepared' }, 'live-pref-writer');
      expectCareRefusalExit(preferenceWriter);
      expect(sourceSnapshot(config)).toEqual(liveSource);
      expect(authorityHistorySnapshot(config)).toEqual(liveHistory);
      expect(intentSnapshot(config)).toEqual(liveIntents);
      expect(authorityHeadSnapshot(config.authorityRoot)).toEqual(liveHead);

      child.stdin.write('throw\n');
      const afterThrowReceipt = await nextJsonLine(child);
      expect(afterThrowReceipt).toMatchObject({ status: 'LIVE_AFTER_THROW', point: config.careContinuityFaultPoint,
        pid: child.pid });
      expect(afterThrowReceipt.probes.map(probe => probe.operation)).toEqual([
        'care-write', 'length-write', 'preference-write', 'continuity-write', 'bridge', 'enroll', 'stage', 'handoff'
      ]);
      for (const probe of afterThrowReceipt.probes) {
        expect(probe.code).toMatch(/CARE_AUTHORITY_REFUSED|CARE_CUSTODY_REFUSED/);
        expect(probe.reason).toBe('PENDING_UNCERTAIN_APPEND');
      }
      expect(() => process.kill(child.pid, 0)).not.toThrow();
      const afterThrow = sourceSnapshot(config);
      expect(sourceWithoutMutationLocks(afterThrow)).toEqual(sourceWithoutMutationLocks(liveSource));
      expect(authorityHistorySnapshot(config)).toEqual(liveHistory);
      const stoppedIntents = intentSnapshot(config);
      expect(stoppedIntents).toEqual(liveIntents);
      expect(fs.readFileSync(continuityFile)).toEqual(liveSource[0].find(entry =>
        entry.relative === path.relative(path.join(config.filesRoot, 'N'), continuityFile))?.bytes);

      const afterThrowRead = launch('care-inspect', root,
        { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM }, 'after-throw-inspect');
      expect(afterThrowRead.status).toBe(0);
      expectCareRefusalPayload(JSON.parse(afterThrowRead.stdout.trim().split('\n').pop()));
      const afterThrowCare = launch('care-fault', root, { ...V10, authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin, terrariumId: TERRARIUM, residentId: `resident-${TERRARIUM}-active`,
        careFaultPoint: 'after_prepared' }, 'after-throw-care');
      expectCareRefusalExit(afterThrowCare);
      const afterThrowPreference = launch('pref-fault', root, { ...V10, authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin, terrariumId: TERRARIUM, preferenceFaultPoint: 'after_prepared' }, 'after-throw-pref');
      expectCareRefusalExit(afterThrowPreference);
      expect(sourceWithoutMutationLocks(sourceSnapshot(config))).toEqual(sourceWithoutMutationLocks(afterThrow));
      expect(authorityHistorySnapshot(config)).toEqual(liveHistory);
      expect(intentSnapshot(config)).toEqual(liveIntents);

      child.stdin.write('exit\n');
      expect(await childExit(child)).toMatchObject({ code: 1, signal: null, closed: true, closeCode: 1 });
      expect(() => process.kill(child.pid, 0)).toThrow();
      const cold = launch('care-inspect', root,
        { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM }, 'live-cold-inspect');
      expect(cold.status).toBe(0);
      const coldResult = JSON.parse(cold.stdout.trim().split('\n').pop());
      expectCareRefusalPayload(coldResult);
      expect(sourceSnapshot(config)).toEqual(afterThrow);
      expect(authorityHistorySnapshot(config)).toEqual(liveHistory);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (child) await childExit(child);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300000);

  test.each(['eof', 'sigkill'])('a live continuity fault child drains after supervisor %s abort', async abort => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-live-eof-'));
    fs.chmodSync(root, 0o700);
    let child;
    try {
      const { config, first } = bootV10C1(root);
      config.careContinuityFaultPoint = 'after-flush-before-committed';
      config.careContinuityFaultMode = 'hold-and-throw';
      child = launchLive('p2', root, config, 'p2-live-eof');
      const live = await nextJsonLine(child);
      expect(live).toMatchObject({ status: 'LIVE_PENDING', pid: child.pid,
        point: config.careContinuityFaultPoint });
      const continuityFile = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json');
      const liveBytes = fs.readFileSync(continuityFile), liveIntents = intentSnapshot(config);
      if (abort === 'eof') child.stdin.end();
      else child.kill('SIGKILL');
      const exit = await childExit(child);
      expect(exit).toMatchObject(abort === 'eof'
        ? { code: 1, signal: null, closed: true, closeCode: 1 }
        : { code: null, signal: 'SIGKILL', closed: true, closeSignal: 'SIGKILL' });
      expect(() => process.kill(child.pid, 0)).toThrow();
      expect(fs.readFileSync(continuityFile)).toEqual(liveBytes);
      expect(intentSnapshot(config)).toEqual(liveIntents);
      const cold = launch('care-inspect', root,
        { authorityRoot: config.authorityRoot, trustedPin: first.trustedPin, terrariumId: TERRARIUM }, 'live-eof-cold');
      expect(cold.status).toBe(0);
      expectCareRefusalPayload(JSON.parse(cold.stdout.trim().split('\n').pop()));
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (child) await childExit(child);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300000);

  test('legacy non-care installation-lock filtering stays generic while v9 care refuses it', () => {
    const lockOracle = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-oracle');
    expect(lockOracle.assertCareInstallationLockExemption({ roots: { N: '/tmp/legacy-root' },
      terrariumId: TERRARIUM, relativePath: 'keeper-continuity/events.json.mutation-lock',
      fullPath: '/tmp/legacy-root/keeper-continuity/events.json.mutation-lock',
      entry: { isDirectory: () => true } })).toBe(false);
    expect(() => lockOracle.assertCareInstallationLockExemption({ roots: { N: '/tmp/legacy-root' },
       terrariumId: TERRARIUM, relativePath: `${TERRARIUM}/enclosure_baseline.json.mutation-lock`,
       fullPath: `/tmp/legacy-root/${TERRARIUM}/enclosure_baseline.json.mutation-lock`,
       entry: { isDirectory: () => true } })).toThrow('Unproven care baseline mutation lock blocks source-oracle capture');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-v9-legacy-lock-'));
    fs.chmodSync(root, 0o700);
    try {
      const config = phaseConfig(root, { care: true, length: true, lengthPreference: true, continuity: false });
      const p1 = launch('p1', root, config, 'v9-p1');
      expect(p1.status).toBe(0);
      expect(() => process.kill(p1.pid, 0)).toThrow();
      const first = JSON.parse(p1.stdout.trim().split('\n').pop());
      const lockPath = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json.mutation-lock');
      fs.mkdirSync(lockPath, { recursive: true, mode: 0o700 });
      Object.assign(config, { trustedPin: first.trustedPin, expectedBaseSha256: first.c1CutSha256,
        c1PreferenceVersion: first.c1PreferenceResult.preferenceVersion });
      const p2 = launch('p2', root, config, 'v9-p2');
      expect(p2.status).toBe(1);
      expect(p2.stderr).toContain('Care installation mutation lock requires the exact v10 continuity cohort');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 180000);

  test.each([['empty', ''], ['missing-path', 'missing']])(
    'declared invalid engine opt-in %s fails before P2 source or repository effects', (label, kind) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-engine-invalid-'));
      fs.chmodSync(root, 0o700);
      try {
        const { config, first } = bootV10C1(root);
        const toolsDir = kind === 'empty' ? '' : path.join(root, 'missing-engine-tools');
        config.toolsDir = toolsDir;
        const before = sourceSnapshot(config), head = authorityHeadSnapshot(config.authorityRoot);
        const cacheBytes = fs.readFileSync(config.sourceCacheSentinel);
        const p2 = launch('p2', root, config, `p2-invalid-engine-${label}`, toolsDir);
        expect(p2.status).toBe(1);
        expect(p2.stderr).toMatch(/BW_C20_TEST_ENGINE_DIR|ENGINE_TOOLS_INVALID|native engine directory/);
        expect(sourceSnapshot(config)).toEqual(before);
        expect(authorityHeadSnapshot(config.authorityRoot)).toEqual(head);
        expect(fs.readFileSync(config.sourceCacheSentinel)).toEqual(cacheBytes);
        expect(fs.existsSync(config.comparisonRoot)).toBe(false);
        expect(() => process.kill(p2.pid, 0)).toThrow();
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  );

  const declaredEngineDir = process.env.BW_C20_TEST_ENGINE_DIR;
  const nativeComparisonTest = declaredEngineDir === undefined ? test.skip : test;
  nativeComparisonTest('native engine extraction and comparison run only after all three participants die', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-continuity-native-'));
    fs.chmodSync(root, 0o700);
    try {
      if (!declaredEngineDir || !path.isAbsolute(declaredEngineDir) ||
          !fs.existsSync(declaredEngineDir)) {
        throw new Error('Declared native engine archive proof requires an existing absolute BW_C20_TEST_ENGINE_DIR');
      }
      const lifecycle = runV10WorkerLifecycle(root, declaredEngineDir);
      expect(lifecycle.second.comparisonPreparationRef).toMatchObject({
        path: expect.any(String), size: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/)
      });
      const receipt = await runPreparedPilotControlComparison({
        recordRef: lifecycle.second.comparisonPreparationRef, trustedPin: lifecycle.first.trustedPin,
        expectedTerrariumId: TERRARIUM,
        expectedCuts: [{ ordinal: '1', cutSha256: lifecycle.first.c1CutSha256, headSha256: lifecycle.first.c1HeadSha256 },
          { ordinal: '2', cutSha256: lifecycle.second.c2CutSha256, headSha256: lifecycle.second.c2HeadSha256 }],
        expectedParticipantIdentities: [
          { role: 'P1', identity: lifecycle.first.phase1ProcessIdentity },
          { role: 'P2', identity: lifecycle.second.phase2ProcessIdentity },
          { role: 'P3', identity: lifecycle.third.phase3ProcessIdentity }
        ],
        participantExits: [
          { role: 'P1', identity: lifecycle.first.phase1ProcessIdentity, exitCode: 0 },
          { role: 'P2', identity: lifecycle.second.phase2ProcessIdentity, exitCode: 0 },
          { role: 'P3', identity: lifecycle.third.phase3ProcessIdentity, exitCode: 0,
            idleReceipt: lifecycle.third.phase3IdleReceipt }
        ],
        expectedDirectories: expectedDirectories(lifecycle.config),
        toolsDir: process.env.BW_C20_TEST_ENGINE_DIR,
        outputRoot: path.join(lifecycle.config.comparisonRoot, 'post-p3-comparison')
      });
      expect(receipt).toMatchObject({ format: 'bw-c20-authenticated-offline-comparison', status: 'COMPLETED',
        nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false, simulated: false });
      expect(receipt.engines.restic.C1.matched).toBe(true);
      expect(receipt.engines.restic.C2.matched).toBe(true);
      expect(receipt.engines.restic.C1_after_C2.matched).toBe(true);
      expect(receipt.engines.borg.C1.matched).toBe(true);
      expect(receipt.engines.borg.C2.matched).toBe(true);
      expect(receipt.engines.borg.C1_after_C2.matched).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 900000);
});
