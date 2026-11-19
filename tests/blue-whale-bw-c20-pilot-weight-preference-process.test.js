'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const workerCli = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker');
const processEvidence = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-evidence');
const { FAULT_POINTS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-process-faults');
const { readPinnedComponentComparisonProof } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-comparison-proof');
const { runPreparedPilotControlComparison } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-offline-comparison');
const recordFiles = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-comparison-record');
const processIdentity = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');
const { verifyParticipantExits } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-comparison-binding');
const { defaultCollector } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector');
const { createProcessSupervisor, readProcIdentity } = require('./helpers/bw-c20-v11-process-supervisor');
const { runCrashProbes } = require('./helpers/bw-c20-v11-crash-probes');
const { runComparisonNegatives } = require('./helpers/bw-c20-v11-comparison-negatives');
const { runWithRetainedSourceView } = require('./helpers/blue-whale-c20-retained-source-view');

const workerPath = path.resolve(__dirname,
  '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const retainedSourcePreload = require.resolve('./helpers/bw-c20-v11-retained-source-preload');
const RETAINED_SOURCE_FIXTURE_MODE = process.env.BW_C20_TEST_ENGINE_DIR === undefined &&
  process.env.BW_V11_EVIDENCE_REQUIRED !== '1';
const withFixtureSourceView = callback => RETAINED_SOURCE_FIXTURE_MODE
  ? runWithRetainedSourceView(callback) : callback();
const TERRARIUM = 'forest-1';
const V11_FLAGS = Object.freeze({ care: true, weightPreference: true });

function phaseConfig(root, flags = V11_FLAGS) {
  return { terrariumId: TERRARIUM, authorityRoot: path.join(root, 'authority'), dbDir: path.join(root, 'db'),
    filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
    controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'),
    sourceCacheRoot: path.join(root, 'source-cache'), sourceCacheSentinel: path.join(root, 'source-cache', 'sentinel.bin'),
    simulated: false, ...flags };
}

function prepareSourceCache(config) {
  fs.mkdirSync(config.sourceCacheRoot, { mode: 0o700 });
  fs.writeFileSync(config.sourceCacheSentinel, Buffer.from('private source-cache sentinel'), { mode: 0o600 });
}

function jsonOutput(stdout) {
  return JSON.parse(stdout.trim().split('\n').filter(Boolean).at(-1));
}

function runProcessComparison(params) {
  return withFixtureSourceView(() => runPreparedPilotControlComparison(params));
}

const launchSupervised = createProcessSupervisor(workerPath, { retainedSourceView: RETAINED_SOURCE_FIXTURE_MODE });

function launch(phase, root, config, tag = phase, engineToolsDir = undefined) {
  const configFile = path.join(root, `${tag}.json`);
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const env = { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH,
    TMPDIR: process.env.TMPDIR, NODE_ENV: 'test' };
  if (engineToolsDir !== undefined) env.BW_C20_TEST_ENGINE_DIR = engineToolsDir;
  const args = RETAINED_SOURCE_FIXTURE_MODE && engineToolsDir === undefined
    ? ['--require', retainedSourcePreload, workerPath, phase, configFile]
    : [workerPath, phase, configFile];
  return spawnSync(process.execPath, args, {
    cwd: root, encoding: 'utf8', timeout: 240000, maxBuffer: 16 * 1024 * 1024, env
  });
}

function launchLive(phase, root, config, tag = phase) {
  const configFile = path.join(root, `${tag}.json`);
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const args = RETAINED_SOURCE_FIXTURE_MODE ? ['--require', retainedSourcePreload, workerPath, phase, configFile]
    : [workerPath, phase, configFile];
  const child = spawn(process.execPath, args, {
    cwd: root, env: { PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH,
      TMPDIR: process.env.TMPDIR, NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'pipe']
  });
  child.hostIdentity = readProcIdentity(child.pid);
  child.stdoutLines = [];
  child.stdoutBuffer = '';
  child.stderrText = '';
  child.waiters = [];
  child.exitPromise = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.closePromise = new Promise(resolve => child.once('close', (code, signal) => {
    child.closeCode = code; child.closeSignal = signal; resolve({ code, signal });
  }));
  child.stdout.on('data', chunk => {
    child.stdoutBuffer += chunk.toString('utf8');
    let newline = child.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = child.stdoutBuffer.slice(0, newline);
      child.stdoutBuffer = child.stdoutBuffer.slice(newline + 1);
      const waiter = child.waiters.shift();
      if (waiter) waiter.resolve(line);
      else child.stdoutLines.push(line);
      newline = child.stdoutBuffer.indexOf('\n');
    }
  });
  child.stderr.on('data', chunk => { child.stderrText += chunk.toString('utf8'); });
  child.once('error', error => {
    child.spawnError = error;
    for (const waiter of child.waiters.splice(0)) waiter.reject(error);
  });
  child.once('close', (code, signal) => {
    child.closeCode = code; child.closeSignal = signal;
    for (const waiter of child.waiters.splice(0)) {
      waiter.reject(new Error(`Worker closed with code ${code} signal ${signal} before JSON line: ${child.stderrText}`));
    }
  });
  return child;
}

function nextJsonLine(child) {
  if (child.stdoutLines.length) return Promise.resolve(JSON.parse(child.stdoutLines.shift()));
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(new Error(`Worker exited before a JSON line: ${child.stderrText}`));
  }
  return new Promise((resolve, reject) => child.waiters.push({
    resolve: line => { try { resolve(JSON.parse(line)); } catch (error) { reject(error); } }, reject
  }));
}

async function finishLiveChild(child) {
  const terminal = child.exitCode !== null || child.signalCode !== null
    ? { code: child.exitCode, signal: child.signalCode } : await child.exitPromise;
  const closed = child.closeCode !== undefined ? { code: child.closeCode, signal: child.closeSignal } : await child.closePromise;
  return { ...terminal, closeCode: closed.code, closeSignal: closed.signal };
}

function expectDead(identity, pid) {
  expect(identity).toMatchObject({ pid, bootId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    startTicks: expect.stringMatching(/^\d+$/) });
  let error;
  try { process.kill(pid, 0); } catch (caught) { error = caught; }
  expect(error?.code).toBe('ESRCH');
  expect(processIdentity.isKnownDeadOwner({ pid, owner_boot_id: identity.bootId,
    owner_start_ticks: identity.startTicks })).toBe(true);
}

function expectWorkerRefusal(child) {
  expect(child.status).toBe(1);
  expect(`${child.stderr}\n${child.stdout}`).toMatch(/CARE_AUTHORITY_REFUSED|CARE_CUSTODY_REFUSED|PENDING_UNCERTAIN_APPEND|WEIGHT_PREFERENCE_MODE_INVALID|SOURCE_CONTRACT_MISMATCH|COLD_NATIVE_LOCK_PRESENT|COMPARISON_PROOF|CARE_PREFERENCE_RECORD_REFUSED|PUBLICATION_TIP_AHEAD_OF_SEALED_CUT/);
}

function preparePhase2Config(config, first) {
  const next = { ...config, trustedPin: first.trustedPin, expectedBaseSha256: first.c1CutSha256,
    expectedHeadSha256: first.c1HeadSha256, c1CutSha256: first.c1CutSha256,
    c1HeadSha256: first.c1HeadSha256, c1PreferenceVersion: first.c1PreferenceResult.preferenceVersion,
    phase1ProcessIdentity: first.phase1ProcessIdentity };
  next.denyPaths = [path.join(next.dbDir, 'sensor-authority.db'), path.join(next.filesRoot, 'N'),
    path.join(next.filesRoot, 'T'), path.join(next.filesRoot, 'R'), path.join(next.filesRoot, 'pilot-journal'),
    next.authorityRoot, next.stagingRoot, next.controlRoot, next.sourceCacheRoot, next.sourceCacheSentinel];
  return next;
}

async function bootV11C1(root) {
  const config = phaseConfig(root);
  prepareSourceCache(config);
  const p1 = await launchSupervised('p1', root, config, 'p1-v11');
  if (p1.status !== 0) throw new Error(`v11 P1 failed: ${p1.stderr}`);
  const first = jsonOutput(p1.stdout);
  expect(first.phase1ProcessIdentity).toEqual(p1.hostIdentity);
  expectDead(first.phase1ProcessIdentity, p1.pid);
  expect(first).toMatchObject({ initialPreferenceGeneration: { status: 'NATIVE_GENERATED', preferred_unit: 'g' },
    c1PreferenceResult: { status: 'NATIVE_COMMITTED', preferred_unit: 'kg', preferenceVersion: '2' } });
  const proof = withFixtureSourceView(() => readPinnedComponentComparisonProof({ authorityRoot: config.authorityRoot,
    trustedPin: first.trustedPin, expectedTerrariumId: config.terrariumId,
    expectedHeadSha256: first.c1HeadSha256,
    expectedCuts: [{ ordinal: '1', cutSha256: first.c1CutSha256, headSha256: first.c1HeadSha256 }] }));
  expect(proof.enrollment).toMatchObject({ contractVersion: 11, weightPreferenceEnabled: true });
  expect(proof.enrollment.enabledCohorts).toEqual([
    'observation_append', 'profile_put', 'profile_delete', 'care_append', 'care_weight_unit_preference_replace'
  ]);
  expect(proof.enrollment.careContinuityEnabled).toBeUndefined();
  expect(proof.enrollment.lengthPreferenceEnabled).toBeUndefined();
  const sourceRoot = path.join(config.filesRoot, 'N', config.terrariumId, 'care');
  expect(fs.existsSync(path.join(sourceRoot, 'resident-lengths.jsonl'))).toBe(false);
  expect(fs.existsSync(path.join(sourceRoot, 'resident-length-preferences.json'))).toBe(false);
  expect(fs.existsSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).toBe(false);
  const preferencePath = path.join(sourceRoot, 'resident-weight-preferences.json');
  const preference = JSON.parse(fs.readFileSync(preferencePath, 'utf8'));
  const activeResident = `resident-${config.terrariumId}-active`;
  const otherResident = `resident-${config.terrariumId}-archived`;
  expect(preference.residents[activeResident]).toMatchObject({ unit: 'kg' });
  expect(preference.residents[otherResident]).toMatchObject({ unit: 'g' });
  const publications = fs.readFileSync(path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  expect(publications.filter(item => item.kind === 'care_append')).toHaveLength(1);
  expect(publications.filter(item => item.kind === 'care_weight_unit_preference_replace')).toHaveLength(1);
  expect(publications.some(item => /target/i.test(item.kind))).toBe(false);
  return { config, first, proof, p1 };
}

function expectedCuts(first, second) {
  return [{ ordinal: '1', cutSha256: first.c1CutSha256, headSha256: first.c1HeadSha256 },
    { ordinal: '2', cutSha256: second.c2CutSha256, headSha256: second.c2HeadSha256 }];
}

function completeSnapshot(config) {
  return processEvidence.completeProcessSnapshot(config);
}

function stableC2Snapshot(config) {
  return { sources: processEvidence.sourceSnapshot(config),
    authorityHistory: processEvidence.authorityHistorySnapshot(config),
    head: processEvidence.authorityHeadSnapshot(config),
    preference: processEvidence.preferenceStateSnapshot(config), intents: processEvidence.intentSnapshot(config),
    sourceCache: fs.readFileSync(config.sourceCacheSentinel) };
}

function expectV11ReadRefused(config, first, allowCleanNoOp = false) {
  let proofError;
  try {
    withFixtureSourceView(() => readPinnedComponentComparisonProof({ authorityRoot: config.authorityRoot, trustedPin: first.trustedPin,
      expectedTerrariumId: config.terrariumId, expectedHeadSha256: first.c1HeadSha256,
      expectedCuts: [{ ordinal: '1', cutSha256: first.c1CutSha256, headSha256: first.c1HeadSha256 }] }));
  } catch (error) { proofError = error; }
  if (proofError) {
    expect(proofError).toMatchObject({ code: 'COMPARISON_PROOF_PROTECTED_TIPS_MISMATCH' });
    return proofError;
  }
  const assertNoPending = () => require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-worker')
    .assertNoPendingPreference(config.authorityRoot);
  if (allowCleanNoOp) {
    expect(assertNoPending()).toBe(false);
    return null;
  }
  expect(assertNoPending).toThrow(expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND' }));
}

function expectRefusalBeforeSetup(config, work) {
  return expect(work()).rejects.toMatchObject({ code: 'WEIGHT_PREFERENCE_MODE_INVALID' }).then(() => {
    for (const name of ['authorityRoot', 'dbDir', 'filesRoot', 'stagingRoot', 'controlRoot',
      'comparisonRoot', 'sourceCacheRoot']) expect(fs.existsSync(config[name])).toBe(false);
  });
}

describe('BW-C20 v11 actual weight-preference process proof', () => {
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => defaultCollector.finalize({ required: process.env.BW_V11_EVIDENCE_REQUIRED === '1' }));
  test.each([
    ['string', { weightPreference: 'true' }],
    ['missing care', { care: false }],
    ['length mix', { length: true }],
    ['length preference mix', { lengthPreference: true }],
    ['continuity mix', { continuity: true }],
    ['reserved mix', { reservedPublication: true }],
    ['simulated', { simulated: true }]
  ])('P1 rejects %s before creating any source roots', async (_name, bad) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-process-mode-'));
    fs.chmodSync(root, 0o700);
    const config = phaseConfig(root, { ...V11_FLAGS, ...bad });
    try { await expectRefusalBeforeSetup(config, () => workerCli.runPhase1(config)); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('P1 rejects inherited, accessor and proxy weight selectors without evaluating them', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-process-selector-'));
    fs.chmodSync(root, 0o700);
    let getterCalls = 0;
    try {
      const inherited = Object.assign(Object.create({ weightPreference: true }), phaseConfig(path.join(root, 'inherited'), { care: true }));
      await expectRefusalBeforeSetup(inherited, () => workerCli.runPhase1(inherited));
      const accessor = phaseConfig(path.join(root, 'accessor'), { care: true });
      Object.defineProperty(accessor, 'weightPreference', { enumerable: true, get() { getterCalls += 1; return true; } });
      await expectRefusalBeforeSetup(accessor, () => workerCli.runPhase1(accessor));
      const proxyTarget = phaseConfig(path.join(root, 'proxy'));
      const proxied = new Proxy(proxyTarget, { get() { throw new Error('getter trap'); } });
      await expectRefusalBeforeSetup(proxyTarget, () => workerCli.runPhase1(proxied));
      expect(getterCalls).toBe(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test.each(['p2', 'p3'])('%s rejects a live predecessor before root setup', async phase => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-process-live-parent-'));
    fs.chmodSync(root, 0o700);
    const config = phaseConfig(root, { ...V11_FLAGS, phase1ProcessIdentity: processIdentity.currentProcessIdentity(),
      phase2ProcessIdentity: processIdentity.currentProcessIdentity() });
    if (phase === 'p2') Object.assign(config, { expectedBaseSha256: 'a'.repeat(64), expectedHeadSha256: 'b'.repeat(64) });
    else Object.assign(config, { expectedBaseSha256: 'a'.repeat(64), expectedHeadSha256: 'b'.repeat(64),
      c1CutSha256: 'c'.repeat(64), c1HeadSha256: 'd'.repeat(64) });
    try {
      const work = phase === 'p2' ? workerCli.runPhase2(config) : workerCli.runPhase3(config);
      await expect(work).rejects.toMatchObject({ code: 'WEIGHT_PREFERENCE_MODE_INVALID' });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  const declaredEngineDir = process.env.BW_C20_TEST_ENGINE_DIR;
  const nativeComparisonTest = declaredEngineDir === undefined ? test.skip : test;
  nativeComparisonTest('a signed C1, cold P2/C2 and idle C3 run only in the existing CLI; final dual-engine extraction follows all three observed deaths', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-process-lifecycle-'));
    fs.chmodSync(root, 0o700);
    const toolsDir = process.env.BW_C20_TEST_ENGINE_DIR;
    if (!toolsDir || path.resolve(toolsDir) !== toolsDir) throw new Error('The final process proof requires the declared canonical engine directory');
    try {
      const config = phaseConfig(root);
      prepareSourceCache(config);
      const p1 = await launchSupervised('p1', root, config, 'p1-v11');
      if (p1.status !== 0) throw new Error(`v11 P1 failed: ${p1.stderr}`);
      const first = jsonOutput(p1.stdout);
      expectDead(first.phase1ProcessIdentity, p1.pid);
      expect(first.phase1ProcessIdentity).toEqual(p1.hostIdentity);
      expect(first).toMatchObject({ initialPreferenceGeneration: { status: 'NATIVE_GENERATED', preferred_unit: 'g' },
        c1PreferenceResult: { status: 'NATIVE_COMMITTED', preferred_unit: 'kg', preferenceVersion: '2' } });
      const c1Proof = withFixtureSourceView(() => readPinnedComponentComparisonProof({ authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin, expectedTerrariumId: config.terrariumId,
        expectedHeadSha256: first.c1HeadSha256,
        expectedCuts: [{ ordinal: '1', cutSha256: first.c1CutSha256, headSha256: first.c1HeadSha256 }] }));
      expect(c1Proof.currentHead.ordinal).toBe('1');
      expect(c1Proof.protectedTips.weightPreferenceTip)
        .toEqual(c1Proof.signedHead.payload.weightUnitPreferenceTip);
      expect(first.initialPreferenceGeneration.residentCount).toBeGreaterThanOrEqual(1);

      const p2Config = preparePhase2Config(config, first);
      p2Config.toolsDir = toolsDir;
      const p2 = await launchSupervised('p2', root, p2Config, 'p2-v11', toolsDir);
      if (p2.status !== 0) throw new Error(`v11 P2 failed: ${p2.stderr}`);
      const second = jsonOutput(p2.stdout);
      expectDead(second.phase2ProcessIdentity, p2.pid);
      expect(second.phase2ProcessIdentity).toEqual(p2.hostIdentity);
      expect(second).toMatchObject({
        comparisonResult: { archiveStatus: 'PREPARED_NOT_COMPARED', nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false },
        comparisonPreparationRef: { path: expect.any(String), size: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
        preferenceC1Expectation: { preferenceVersion: '2', path: `${TERRARIUM}/care/resident-weight-preferences.json` },
        preferenceC2Evidence: {
          first: { status: 'NATIVE_COMMITTED', preferenceVersion: '3', unit: 'oz' },
          replay: { status: 'TOOLS_NOOP', replayed: true, setterDelta: 0, cursorUnchanged: true, bytesUnchanged: true },
          sameUnitNewId: { preferenceVersion: '4', unit: 'oz' },
          final: { preferenceVersion: '6', size: expect.any(Number), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
          counters: { setterCalls: 4 }
        },
        careC2PrefixesMatched: true
      });
      expect(second.preferenceC2Evidence.writes.map(write => write.unit)).toEqual(['oz', 'oz', 'lb', 'g']);
      for (const write of second.preferenceC2Evidence.writes) {
        expect(write.nativeIO).toMatchObject({ operation: 'weight_unit_preference', writeFileCalls: 1,
          writeFileBytes: write.nativeIO.nativeBufferBytes, tempFsyncCount: 1, parentFsyncCount: 1, renameCalls: 1 });
      }
      const cuts = expectedCuts(first, second);
      const c2Proof = withFixtureSourceView(() => readPinnedComponentComparisonProof({ authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin, expectedTerrariumId: TERRARIUM,
        expectedHeadSha256: second.c2HeadSha256, expectedCuts: cuts }));
      expect(c2Proof.candidateChain.map(candidate => candidate.ordinal)).toEqual(['1', '2']);
      expect(c2Proof.protectedTips.weightPreferenceTip.preferenceVersion).toBe('6');
      expect(c2Proof.protectedTips.weightPreferenceTip)
        .toEqual(c2Proof.signedHead.payload.weightUnitPreferenceTip);
      const preparedRecord = recordFiles.readPreparationRecord(second.comparisonPreparationRef);
      expect(preparedRecord.cuts).toHaveLength(2);
      expect(preparedRecord.cuts.every(cut => cut.expectations.tables.length === 41)).toBe(true);
      expect(preparedRecord.cuts.every(cut => cut.expectations.files.some(file =>
        file.path === `${TERRARIUM}/care/resident-weight-preferences.json`))).toBe(true);
      const originalWeightBytes = fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM,
        'care', 'resident-weights.jsonl'));
      const beforeP3 = stableC2Snapshot(config);
      const p3Config = { ...p2Config, expectedBaseSha256: second.c2CutSha256,
        expectedHeadSha256: second.c2HeadSha256, phase2ProcessIdentity: second.phase2ProcessIdentity };
      const p3 = await launchSupervised('p3', root, p3Config, 'p3-v11');
      if (p3.status !== 0) throw new Error(`v11 P3 failed: ${p3.stderr}`);
      const third = jsonOutput(p3.stdout);
      expectDead(third.phase3ProcessIdentity, p3.pid);
      expect(third.phase3ProcessIdentity).toEqual(p3.hostIdentity);
      expect(third).toMatchObject({ isIdle: true, preferenceProcessCounters: { setterCalls: 0 },
        phase3IdleReceipt: { format: 'bw-c20-v11-p3-idle-receipt', version: 1,
          isIdle: true, committedC3: false, setterCalls: 0,
          c2CutSha256: second.c2CutSha256, c2HeadSha256: second.c2HeadSha256, candidateOrdinal: '3',
          currentHeadSha256: second.c2HeadSha256, currentHeadCutSha256: second.c2CutSha256,
          weightUnitPreferenceTip: c2Proof.protectedTips.weightPreferenceTip } });
      expect(third.phase3IdleReceipt.processIdentity).toEqual(third.phase3ProcessIdentity);
      expect(third.phase3IdleReceipt.candidateCutSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(third.phase3IdleReceipt).not.toHaveProperty('preferenceTip');
      expect(third.phase3IdleReceipt).not.toHaveProperty('continuityCustodyDigest');
      expect(fs.readFileSync(path.join(config.filesRoot, 'N', TERRARIUM, 'care', 'resident-weights.jsonl')))
        .toEqual(originalWeightBytes);
      expect(stableC2Snapshot(config)).toEqual(beforeP3);

      const finalProof = withFixtureSourceView(() => readPinnedComponentComparisonProof({ authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin, expectedTerrariumId: TERRARIUM,
        expectedHeadSha256: second.c2HeadSha256, expectedCuts: cuts }));
      expect(finalProof.currentHead).toEqual(c2Proof.currentHead);
      expect(finalProof.signedHead).toEqual(c2Proof.signedHead);
      expect(finalProof.protectedTips).toEqual(c2Proof.protectedTips);
      for (const identity of [first.phase1ProcessIdentity, second.phase2ProcessIdentity, third.phase3ProcessIdentity]) {
        expect(processIdentity.isKnownDeadOwner({ pid: identity.pid, owner_boot_id: identity.bootId,
          owner_start_ticks: identity.startTicks })).toBe(true);
      }
      const expectedParticipants = [
        { role: 'P1', identity: p1.hostIdentity },
        { role: 'P2', identity: p2.hostIdentity },
        { role: 'P3', identity: p3.hostIdentity }
      ];
      const participants = [
        { role: 'P1', identity: first.phase1ProcessIdentity, exitCode: 0 },
        { role: 'P2', identity: second.phase2ProcessIdentity, exitCode: 0 },
        { role: 'P3', identity: third.phase3ProcessIdentity, exitCode: 0,
          idleReceipt: third.phase3IdleReceipt, idleCandidate: third.phase3IdleCandidate }
      ];
      const native = await runProcessComparison({ recordRef: second.comparisonPreparationRef,
        trustedPin: first.trustedPin, expectedTerrariumId: TERRARIUM, expectedCuts: cuts,
        participantExits: participants, expectedParticipantIdentities: expectedParticipants,
        expectedDirectories: { controlRoot: config.controlRoot, stagingRoot: config.stagingRoot,
          sourceCacheRoot: config.sourceCacheRoot, sourceCacheSentinel: config.sourceCacheSentinel },
        toolsDir, outputRoot: path.join(root, 'post-p3-comparison') });
      expect(native).toMatchObject({ status: 'COMPLETED', simulated: false,
        nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false });
      for (const engine of ['restic', 'borg']) {
        expect(native.engines[engine]).toEqual(expect.objectContaining({
          C1: expect.objectContaining({ tableCount: 41, matched: true }),
          C2: expect.objectContaining({ tableCount: 41, matched: true }),
          C1_after_C2: expect.objectContaining({ tableCount: 41, matched: true })
        }));
        expect(native.engines[engine].C1.reconstructionOrigin).toMatchObject({ namespaceType: 'bwrap', simulated: false });
        expect(native.engines[engine].C1.appNativeId).toBe(native.engines[engine].C1_after_C2.appNativeId);
        expect(native.engines[engine].C1.mediaNativeId).toBe(native.engines[engine].C1_after_C2.mediaNativeId);
      }
      defaultCollector.recordSourceManifest({ base: 'ab377aac0113027bf81729bc785445aa8dc597d5', head: 'ab377aac0113027bf81729bc785445aa8dc597d5' });
      defaultCollector.recordLifecycle({
        p1, p2, p3,
        idleReceipt: third.phase3IdleReceipt,
        candidate: third.phase3IdleCandidate
      });
      defaultCollector.recordSetters({
        c1: first.c1PreferenceResult,
        writes: second.preferenceC2Evidence.writes,
        replay: second.preferenceC2Evidence.replay,
        sameUnitNewId: second.preferenceC2Evidence.sameUnitNewId,
        final: second.preferenceC2Evidence.final
      });
      defaultCollector.recordDeniedPaths(preparedRecord.plaintextPaths);
      defaultCollector.recordNativeReadbacks(native.engines);

      const forgedTip = { ...third.phase3IdleReceipt,
        weightUnitPreferenceTip: { ...third.phase3IdleReceipt.weightUnitPreferenceTip, recordDigest: '0'.repeat(64) } };
      const forgedOutput = path.join(root, 'forged-v11-idle-output');
      await expect(runProcessComparison({ recordRef: second.comparisonPreparationRef,
        trustedPin: first.trustedPin, expectedTerrariumId: TERRARIUM, expectedCuts: cuts,
        participantExits: [participants[0], participants[1], { ...participants[2], idleReceipt: forgedTip }],
        expectedParticipantIdentities: expectedParticipants,
        expectedDirectories: { controlRoot: config.controlRoot, stagingRoot: config.stagingRoot,
          sourceCacheRoot: config.sourceCacheRoot, sourceCacheSentinel: config.sourceCacheSentinel },
        toolsDir, outputRoot: forgedOutput }))
        .rejects.toMatchObject({ code: 'OFFLINE_COMPARISON_REFUSED', reason: 'V11_P3_IDLE_PROOF_MISMATCH' });
      expect(fs.existsSync(forgedOutput)).toBe(false);
      const malformed = { ...third.phase3IdleReceipt, legacyLengthReceipt: {} };
      expect(() => verifyParticipantExits({ participants: [participants[0], participants[1],
        { ...participants[2], idleReceipt: malformed }], expectedParticipants, expectedCuts: cuts }))
        .toThrow(expect.objectContaining({ reason: 'P3_IDLE_RECEIPT_FORMAT_INVALID' }));
      const legacy = { format: 'bw-c20-v10-p3-idle-receipt', isIdle: true, committedC3: false,
        setterCalls: 0, processIdentity: third.phase3ProcessIdentity, authorityCursor: third.phase3IdleReceipt.authorityCursor,
        fileCursor: third.phase3IdleReceipt.fileCursor, c2CutSha256: second.c2CutSha256,
        c2HeadSha256: second.c2HeadSha256, candidateOrdinal: '3',
        candidateCutSha256: third.phase3IdleReceipt.candidateCutSha256,
        currentHeadSha256: second.c2HeadSha256, currentHeadCutSha256: second.c2CutSha256,
        preferenceTip: {}, continuityCustodyDigest: null };
      await expect(runProcessComparison({ recordRef: second.comparisonPreparationRef,
        trustedPin: first.trustedPin, expectedTerrariumId: TERRARIUM, expectedCuts: cuts,
        participantExits: [participants[0], participants[1], { ...participants[2], idleReceipt: legacy }],
        expectedParticipantIdentities: expectedParticipants,
        expectedDirectories: { controlRoot: config.controlRoot, stagingRoot: config.stagingRoot,
          sourceCacheRoot: config.sourceCacheRoot, sourceCacheSentinel: config.sourceCacheSentinel },
        toolsDir, outputRoot: forgedOutput }))
        .rejects.toMatchObject({ code: 'OFFLINE_COMPARISON_REFUSED', reason: 'V11_P3_IDLE_PROOF_MISMATCH' });
      expect(fs.existsSync(forgedOutput)).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 900000);

  // Only the stock fixture produces a historical C1 that can differ from actual-source reads.
  // Native qualification registers no extra skipped case and never activates the retained view.
  if (RETAINED_SOURCE_FIXTURE_MODE) {
    test('actual candidate source rejects the otherwise valid historical C1 proof', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-source-drift-'));
      try {
        const { config, first, proof } = await bootV11C1(root);
        expect(proof.currentHead.ordinal).toBe('1');
        expect(() => readPinnedComponentComparisonProof({ authorityRoot: config.authorityRoot,
          trustedPin: first.trustedPin, expectedTerrariumId: config.terrariumId,
          expectedHeadSha256: first.c1HeadSha256,
          expectedCuts: [{ ordinal: '1', cutSha256: first.c1CutSha256, headSha256: first.c1HeadSha256 }] }))
          .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH', message: expect.stringContaining('careContractDigest') }));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }, 300000);
  }

  test.each(FAULT_POINTS)('a real P2 weight-preference process dies and preserves classified residue at %s', async point => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `bw-v11-pref-fault-${point}-`));
    fs.chmodSync(root, 0o700);
    try {
      const { config, first } = await bootV11C1(root);
      const before = processEvidence.preferenceStateSnapshot(config);
      const operationId = crypto.randomUUID();
      const p2Config = { ...preparePhase2Config(config, first), preferenceFaultPoint: point,
        preferenceOperationId: operationId };

      const observerAuth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority').openPinnedFixtureAuthority({
        authorityRoot: config.authorityRoot,
        trustedPin: first.trustedPin
      });

      const p2 = await launchSupervised('p2', root, p2Config, `p2-fault-${point}`);
      if (p2.status !== 42) throw new Error(`v11 P2 did not reach ${point}: ${p2.stderr}\n${p2.stdout}`);
      const crashed = jsonOutput(p2.stdout);
      expect({ pid: crashed.pid, bootId: crashed.bootId, startTicks: crashed.startTicks }).toEqual(p2.hostIdentity);
      expect(crashed).toMatchObject({ status: 'CRASHED', exitCode: 42, pid: p2.pid, point,
        bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), startTicks: expect.stringMatching(/^\d+$/) });
      expectDead({ pid: crashed.pid, bootId: crashed.bootId, startTicks: crashed.startTicks }, p2.pid);
      const after = processEvidence.preferenceStateSnapshot(config);
      processEvidence.assertV11PreferenceResidue(before, after, point, operationId,
        `resident-${TERRARIUM}-active`);
      try {
        const { frozen, probes } = await runCrashProbes({ observer: observerAuth, config, first, point });
        defaultCollector.recordCrashFaultRow({ point, exitCode: p2.exitCode, closeCode: p2.closeCode,
          hostIdentity: p2.hostIdentity, phase: after.authority.pending ? JSON.parse(after.authority.pending).phase : null,
          afterCrashSnapshot: frozen, probes });
      } finally { observerAuth.close(); }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 300000);

  const PENDING_POINTS = Object.freeze(FAULT_POINTS.filter(p => !['before_reservation', 'complete_preseal'].includes(p)));
  test.each(PENDING_POINTS)('a still-owning companion pending throw unwinds and refuses consumers twice at %s', async point => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `bw-v11-comp-throw-${point}-`));
    fs.chmodSync(root, 0o700);
    try {
      const { config, first } = await bootV11C1(root);
      const before = completeSnapshot(config);
      const operationId = crypto.randomUUID();
      const compResult = await withFixtureSourceView(() => processEvidence.executeCompanionPendingProbes({
        config, first, point, operationId
      }));
      expect(compResult.faultWitness).toBe(point);
      expect(compResult.thrownCode).toBe(['after_h_object', 'after_h_manifest'].includes(point)
        ? 'CARE_PREFERENCE_HISTORY_REFUSED' : 'COMPANION_THROW');
      expect(compResult.probes).toHaveLength(10);
      defaultCollector.recordPendingThrowRow({
        point, thrownCode: compResult.thrownCode,
        faultWitness: compResult.faultWitness,
        phase: compResult.phase,
        beforeSnapshot: before, postThrowSnapshot: compResult.postThrowSnapshot,
        probes: compResult.probes
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300000);

  test('a live weight temp hold blocks reads and writers before and after injected throw under the real owner', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-pref-live-'));
    fs.chmodSync(root, 0o700);
    let child;
    try {
      const { config, first } = await bootV11C1(root);
      const operationId = crypto.randomUUID();
      const p2Config = { ...preparePhase2Config(config, first), preferenceFaultPoint: 'before_temp_sync',
        preferenceFaultMode: 'hold-after-throw', preferenceOperationId: operationId };
      child = launchLive('p2', root, p2Config, 'p2-live-weight-pref');
      const live = await nextJsonLine(child);
      expect(live).toMatchObject({ status: 'LIVE_PENDING', phase: 'p2', point: 'before_temp_sync',
        pid: child.pid, bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), startTicks: expect.stringMatching(/^\d+$/) });
      expect(() => process.kill(child.pid, 0)).not.toThrow();
      const liveSnapshot = completeSnapshot(config);
      const livePref = processEvidence.preferenceStateSnapshot(config);
      expect(livePref.authority.pending && JSON.parse(livePref.authority.pending).phase).toBe('PREPARED');
      expect(livePref.temps).toHaveLength(1);
      expect(livePref.temps[0].bytes.length).toBeGreaterThan(0);

      expectV11ReadRefused(config, first);
      const writer = launch('weight-pref-fault', root, { ...p2Config, preferenceFaultPoint: 'after_prepared',
        preferenceFaultMode: undefined }, 'live-weight-pref-writer');
      expectWorkerRefusal(writer);
      const retry = launch('p2', root, { ...p2Config, preferenceFaultPoint: undefined,
        preferenceFaultMode: undefined }, 'live-weight-pref-retry');
      expectWorkerRefusal(retry);
      expect(completeSnapshot(config)).toEqual(liveSnapshot);

      child.stdin.write('throw\n');
      const afterThrow = await nextJsonLine(child);
      expect(afterThrow).toMatchObject({ status: 'LIVE_AFTER_THROW', phase: 'p2',
        point: 'before_temp_sync', pid: child.pid, thrownCode: 'WEIGHT_PREFERENCE_LIVE_THROW' });
      const afterThrowSnapshot = completeSnapshot(config);
      const afterThrowPref = processEvidence.preferenceStateSnapshot(config);
      expect(JSON.parse(afterThrowPref.authority.pending).phase).toBe('PREPARED');
      expect(afterThrowPref.preference.bytes).toEqual(livePref.preference.bytes);
      expect(afterThrowPref.authority.current).toBe(livePref.authority.current);
      expect(afterThrowPref.history).toEqual(livePref.history);
      expect(afterThrowPref.authority.catalogue).toEqual(livePref.authority.catalogue);

      expectV11ReadRefused(config, first);
      const afterThrowWriter = launch('weight-pref-fault', root, { ...p2Config,
        preferenceFaultPoint: 'after_prepared', preferenceFaultMode: undefined }, 'live-weight-pref-afterthrow-writer');
      expectWorkerRefusal(afterThrowWriter);
      expect(completeSnapshot(config)).toEqual(afterThrowSnapshot);

      child.stdin.write('exit\n');
      const terminal = await finishLiveChild(child);
      expect(terminal).toMatchObject({ code: 1, signal: null, closeCode: 1 });
      expectDead({ pid: child.pid, bootId: afterThrow.bootId, startTicks: afterThrow.startTicks }, child.pid);
      const afterExitSnapshot = completeSnapshot(config);
      expectV11ReadRefused(config, first);
      expect(completeSnapshot(config)).toEqual(afterExitSnapshot);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (child) await finishLiveChild(child);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300000);

  nativeComparisonTest('a forged or legacy idle receipt never satisfies the v11 signed-tip check under exported comparison', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-forged-idle-'));
    fs.chmodSync(root, 0o700);
    try {
      const toolsDir = process.env.BW_C20_TEST_ENGINE_DIR;
      const { config, first, p1 } = await bootV11C1(root);
      const p2Config = preparePhase2Config(config, first);
      p2Config.toolsDir = toolsDir;
      const p2 = await launchSupervised('p2', root, p2Config, 'p2-forged', toolsDir);
      expect(p2.status).toBe(0);
      const second = jsonOutput(p2.stdout);
      const cuts = expectedCuts(first, second);
      const p3Config = { ...p2Config, expectedBaseSha256: second.c2CutSha256,
        expectedHeadSha256: second.c2HeadSha256, phase2ProcessIdentity: second.phase2ProcessIdentity };
      const p3 = await launchSupervised('p3', root, p3Config, 'p3-forged');
      expect(p3.status).toBe(0);
      const third = jsonOutput(p3.stdout);
      const expectedParticipants = [
        { role: 'P1', identity: p1.hostIdentity },
        { role: 'P2', identity: p2.hostIdentity },
        { role: 'P3', identity: p3.hostIdentity }
      ];
      const participants = [
        { role: 'P1', identity: first.phase1ProcessIdentity, exitCode: 0 },
        { role: 'P2', identity: second.phase2ProcessIdentity, exitCode: 0 },
        { role: 'P3', identity: third.phase3ProcessIdentity, exitCode: 0,
          idleReceipt: third.phase3IdleReceipt, idleCandidate: third.phase3IdleCandidate }
      ];
      await runComparisonNegatives({
        runProcessComparison,
        recordRef: second.comparisonPreparationRef,
        trustedPin: first.trustedPin,
        terrariumId: TERRARIUM,
        cuts,
        participants,
        expectedParticipants,
        expectedDirectories: {
          controlRoot: config.controlRoot,
          stagingRoot: config.stagingRoot,
          sourceCacheRoot: config.sourceCacheRoot,
          sourceCacheSentinel: config.sourceCacheSentinel
        },
        toolsDir: process.env.BW_C20_TEST_ENGINE_DIR,
        forgedOutput: path.join(root, 'forged-output'),
        defaultCollector,
        third,
        p2Identity: p2.hostIdentity,
        p3Identity: p3.hostIdentity
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120000);
});
