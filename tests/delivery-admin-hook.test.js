'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');
const { runPrePush } = require('../scripts/local-ci/pre-push');
const { preparePrivateHook, validateDescriptor, verifyHookWitness, readPrivate,
  readHookFailureDiagnostic } = require('../scripts/delivery/source-hook');
const { RELEASE_RESERVATION_V2_CLASS } = require('../scripts/delivery/admin-change-policy');

const GIT_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Marcos Santanna', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' });
const EVIDENCE_ID = 'a'.repeat(64);
const ANCHOR_ID = 'b'.repeat(64);
const CLASSES = ['release-reservation-v1', 'project-closeout-v1'];

function makeRepository(root) {
  const cwd = path.join(root, 'checkout');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const git = args => String(execFileSync('/usr/bin/git', args, { cwd, env: GIT_ENV, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'] })).trim();
  git(['init', '-b', 'master']);
  fs.writeFileSync(path.join(cwd, 'base.txt'), 'base\n', { mode: 0o600 });
  git(['add', 'base.txt']); git(['commit', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  git(['update-ref', 'refs/remotes/origin/master', base]);
  git(['checkout', '-b', 'topic']);
  fs.writeFileSync(path.join(cwd, 'admin.txt'), 'candidate\n', { mode: 0o600 });
  git(['add', 'admin.txt']); git(['commit', '-m', 'administrative candidate']);
  const head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  return { cwd, git, base, head, tree };
}

function candidate(repo) {
  return { head: repo.head, candidateTree: repo.tree, comparisonBase: repo.base, fingerprint: 'f'.repeat(64),
    sourceDigest: '1'.repeat(64), policyDigest: '2'.repeat(64), dependencyDigest: '3'.repeat(64),
    toolchainDigest: '4'.repeat(64), environmentDigest: '5'.repeat(64) };
}

function evidenceFor(repo, acceptanceClass, overrides = {}) {
  return { valid: true, verifiedCandidate: candidate(repo), anchor: { anchorId: ANCHOR_ID }, evidence: { evidenceId: EVIDENCE_ID, anchorId: ANCHOR_ID,
    validationRunId: '01234567-89ab-4cde-8f01-23456789abcd', acceptanceClass, head: repo.head, tree: repo.tree,
    comparisonBase: repo.base, fingerprint: 'f'.repeat(64), ...overrides } };
}

describe('administrative pre-push adapter', () => {
  let root, repo;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-hook-adapter-'));
    fs.chmodSync(root, 0o700);
    repo = makeRepository(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each(CLASSES)('validates %s against one outgoing context without invoking or reading the full gate receipt', async acceptanceClass => {
    const receiptRead = jest.fn(() => { throw new Error('admin path must not read receipt'); });
    const receiptStoreImpl = jest.fn(() => ({ read: receiptRead }));
    const contextChecksImpl = jest.fn(() => ({ ok: true }));
    const ensureFullGateImpl = jest.fn(async () => { throw new Error('admin path must not run full gate'); });
    const verifyAdminAcceptanceImpl = jest.fn(({ candidate, validateCandidate }) => {
      validateCandidate(candidate);
      return evidenceFor(repo, acceptanceClass);
    });
    const pin = { repo: 'owner/repo', head: repo.head, tree: repo.tree, branch: 'topic', base: 'master', baseOid: repo.base };
    const result = await runPrePush({ cwd: repo.cwd,
      input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      captureCandidateImpl: () => candidate(repo), contextChecksImpl, ensureFullGateImpl,
      receiptStoreImpl, verifyAdminAcceptanceImpl,
      acceptanceSelection: { kind: 'admin', acceptanceClass, evidenceId: EVIDENCE_ID } });
    expect(result).toMatchObject({ ok: true, tree: repo.tree, gate: { success: true, fullRun: false,
      receiptPublished: false, acceptanceClass, evidenceId: EVIDENCE_ID } });
    expect(result.gate.verifiedCandidate).toMatchObject({ head: pin.head, candidateTree: pin.tree,
      comparisonBase: pin.baseOid });
    expect(contextChecksImpl).toHaveBeenCalledTimes(1);
    expect(contextChecksImpl.mock.calls[0][0].contexts).toEqual([{ commit: repo.head, base: repo.base,
      comparisonBase: repo.base, remoteRef: 'refs/heads/topic' }]);
    expect(verifyAdminAcceptanceImpl).toHaveBeenCalledTimes(1);
    expect(receiptStoreImpl).not.toHaveBeenCalled();
    expect(receiptRead).not.toHaveBeenCalled();
    expect(ensureFullGateImpl).not.toHaveBeenCalled();
  });

  test.each([
    ['wrong evidence ID', { evidenceId: 'c'.repeat(64) }],
    ['wrong class', { acceptanceClass: 'project-closeout-v1' }],
    ['wrong captured head', { head: 'a'.repeat(40) }],
    ['wrong captured tree', { tree: '9'.repeat(40) }],
    ['wrong comparison base', { comparisonBase: '8'.repeat(40) }]
  ])('refuses %s without falling back to full-gate receipt acceptance', async (_label, overrides) => {
    const receiptRead = jest.fn();
    const ensureFullGateImpl = jest.fn();
    const verifyAdminAcceptanceImpl = jest.fn(() => evidenceFor(repo, 'release-reservation-v1', overrides));
    await expect(runPrePush({ cwd: repo.cwd, input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      captureCandidateImpl: () => candidate(repo), contextChecksImpl: () => ({ ok: true }),
      ensureFullGateImpl, receiptStoreImpl: () => ({ lock: () => jest.fn(), read: receiptRead }),
      verifyAdminAcceptanceImpl, acceptanceSelection: { kind: 'admin', acceptanceClass: 'release-reservation-v1', evidenceId: EVIDENCE_ID }
    })).rejects.toThrow();
    expect(receiptRead).not.toHaveBeenCalled();
    expect(ensureFullGateImpl).not.toHaveBeenCalled();
  });

  test.each(['expired root evidence', 'component dependency drift'])('%s refuses without trying the full receipt lane', async reason => {
    const ensureFullGateImpl = jest.fn();
    const verifyAdminAcceptanceImpl = jest.fn(() => { throw new Error(reason); });
    await expect(runPrePush({ cwd: repo.cwd, input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      captureCandidateImpl: () => candidate(repo), contextChecksImpl: () => ({ ok: true }),
      ensureFullGateImpl, verifyAdminAcceptanceImpl,
      acceptanceSelection: { kind: 'admin', acceptanceClass: 'release-reservation-v1', evidenceId: EVIDENCE_ID }
    })).rejects.toThrow();
    expect(verifyAdminAcceptanceImpl).toHaveBeenCalledTimes(1);
    expect(ensureFullGateImpl).not.toHaveBeenCalled();
  });

  test('unsupported outgoing Git objects refuse before context acceptance', async () => {
    const blob = repo.git(['rev-parse', 'HEAD:admin.txt']);
    const contextChecksImpl = jest.fn();
    const verifyAdminAcceptanceImpl = jest.fn();
    const ensureFullGateImpl = jest.fn();
    const quietGit = (binary, args, options) => execFileSync('/usr/bin/git', args,
      { ...options, cwd: repo.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    await expect(runPrePush({ cwd: repo.cwd, input: `refs/heads/topic ${blob} refs/heads/topic ${repo.base}\n`,
      execImpl: quietGit, contextChecksImpl, ensureFullGateImpl, verifyAdminAcceptanceImpl,
      acceptanceSelection: { kind: 'admin', acceptanceClass: 'release-reservation-v1', evidenceId: EVIDENCE_ID }
    })).rejects.toThrow(/Unsupported non-commit outgoing object/);
    expect(contextChecksImpl).not.toHaveBeenCalled();
    expect(verifyAdminAcceptanceImpl).not.toHaveBeenCalled();
    expect(ensureFullGateImpl).not.toHaveBeenCalled();
  });

  test('an asynchronous context checker is refused inside the owning verifier callback', async () => {
    const verifyAdminAcceptanceImpl = jest.fn(({ candidate, validateCandidate }) => {
      validateCandidate(candidate);
      return evidenceFor(repo, 'release-reservation-v1');
    });
    const contextChecksImpl = jest.fn(async () => ({ ok: true }));
    await expect(runPrePush({ cwd: repo.cwd, input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      captureCandidateImpl: () => candidate(repo), contextChecksImpl, verifyAdminAcceptanceImpl,
      acceptanceSelection: { kind: 'admin', acceptanceClass: 'release-reservation-v1', evidenceId: EVIDENCE_ID }
    })).rejects.toThrow('Source acceptance refused.');
    expect(verifyAdminAcceptanceImpl).toHaveBeenCalledTimes(1);
    expect(contextChecksImpl).toHaveBeenCalledTimes(1);
  });

  test.each(CLASSES)('actual v2 descriptor and Node child bind %s in the witness without receipt access', async acceptanceClass => {
    const pin = { repo: 'owner/repo', head: repo.head, tree: repo.tree, branch: 'topic', base: 'master', baseOid: repo.base };
    const acceptanceIdentity = { runId: '01234567-89ab-4cde-8f01-23456789abcd', fingerprint: 'f'.repeat(64),
      candidateTree: repo.tree, comparisonBase: repo.base, policy: acceptanceClass, receiptId: EVIDENCE_ID };
    const hook = preparePrivateHook({ cwd: repo.cwd, pin, acceptanceIdentity, operationId: 'c'.repeat(32),
      requestIdentity: 'd'.repeat(64), expectedRemoteOid: repo.base, designReviewed: false, env: GIT_ENV });
    try {
      expect(hook.descriptor.version).toBe(2);
      expect(hook.descriptor).toMatchObject({ acceptanceClass, evidenceId: EVIDENCE_ID });
      expect(() => validateDescriptor({ ...hook.descriptor, privateExtra: 'forged' })).toThrow();
      expect(() => validateDescriptor({ ...hook.descriptor, acceptanceClass: 'unrecognized-class' })).toThrow();
      expect(() => validateDescriptor({ ...hook.descriptor, evidenceId: 'short' })).toThrow();
      const fixture = { tree: repo.tree, gate: { success: true, candidateTree: repo.tree, runId: acceptanceIdentity.runId,
        fingerprint: acceptanceIdentity.fingerprint, verifiedCandidate: candidate(repo), fullRun: false, receiptPublished: false,
        acceptanceClass, evidenceId: EVIDENCE_ID } };
      const entry = path.resolve(__dirname, '../scripts/delivery/delivery-hook-entry.js');
      const runner = `const fs=require('fs');const {runDeliveryHookEntry}=require(${JSON.stringify(entry)});` +
        `const f=${JSON.stringify(fixture)};` +
        `runDeliveryHookEntry({cwd:process.cwd(),descriptorPath:process.argv[1],input:fs.readFileSync(0,'utf8'),` +
        `argv:['origin','https://github.com/owner/repo.git'],repositoryImpl:()=> 'owner/repo',` +
        `runPrePushImpl:async options=>{if(JSON.stringify(options.acceptanceSelection)!==JSON.stringify({kind:'admin',acceptanceClass:${JSON.stringify(acceptanceClass)},evidenceId:${JSON.stringify(EVIDENCE_ID)}}))throw Error('selection');return {ok:true,tree:f.tree,gate:f.gate}},` +
        `receiptStoreImpl:()=>({read(){throw Error('must not read full receipt')}})}).catch(()=>{process.exitCode=1});`;
      const child = spawnSync(process.execPath, ['-e', runner, hook.descriptorPath], {
        cwd: repo.cwd, input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`, encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0',
          GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' }
      });
      expect(child.status).toBe(0);
      const witness = readPrivate(hook.witnessPath);
      expect(witness).toMatchObject({ version: 2, acceptanceClass, evidenceId: EVIDENCE_ID, operationId: 'c'.repeat(32),
        requestIdentity: 'd'.repeat(64), head: repo.head, tree: repo.tree, baseOid: repo.base });
      expect(verifyHookWitness({ witnessPath: hook.witnessPath, operationId: 'c'.repeat(32), requestIdentity: 'd'.repeat(64),
        pin, acceptanceIdentity })).toBe(true);
      expect(() => verifyHookWitness({ witnessPath: hook.witnessPath, operationId: 'c'.repeat(32), requestIdentity: 'd'.repeat(64),
        pin, acceptanceIdentity: { ...acceptanceIdentity, receiptId: 'e'.repeat(64) } })).toThrow();
    } finally { hook.cleanup(); }
  });

  test('release-reservation-v2 uses version 4 descriptor and witness with strict class binding', () => {
    const pin = { repo: 'owner/repo', head: repo.head, tree: repo.tree, branch: 'topic', base: 'master', baseOid: repo.base };
    const acceptanceIdentity = { runId: '01234567-89ab-4cde-8f01-23456789abcd', fingerprint: 'f'.repeat(64),
      candidateTree: repo.tree, comparisonBase: repo.base, policy: RELEASE_RESERVATION_V2_CLASS, receiptId: EVIDENCE_ID };
    const hook = preparePrivateHook({ cwd: repo.cwd, pin, acceptanceIdentity, operationId: 'c'.repeat(32),
      requestIdentity: 'd'.repeat(64), expectedRemoteOid: repo.base });
    try {
      expect(hook.descriptor.version).toBe(4);
      expect(validateDescriptor(hook.descriptor)).toEqual(hook.descriptor);
      expect(() => validateDescriptor({ ...hook.descriptor, version: 2 })).toThrow();
      expect(() => validateDescriptor({ ...hook.descriptor, acceptanceClass: 'release-reservation-v1' })).toThrow();
      const secretPath = `${root}/private-secret-path`;
      let refusal;
      try { validateDescriptor({ ...hook.descriptor, privateExtra: secretPath }); } catch (error) { refusal = error; }
      expect(refusal).toBeDefined();
      expect(refusal.message).not.toContain(secretPath);
      const witnessData = { operationId: 'c'.repeat(32), requestIdentity: 'd'.repeat(64),
        destination: hook.descriptor.destination, head: repo.head, tree: repo.tree, baseOid: repo.base,
        runId: acceptanceIdentity.runId, fingerprint: acceptanceIdentity.fingerprint, witnessedAt: Date.now(),
        version: 4, acceptanceClass: RELEASE_RESERVATION_V2_CLASS, evidenceId: EVIDENCE_ID };
      require('../scripts/delivery/source-hook').writeHookWitness(hook.witnessPath, witnessData);
      expect(readPrivate(hook.witnessPath)).toMatchObject({ version: 4, acceptanceClass: RELEASE_RESERVATION_V2_CLASS });
      expect(verifyHookWitness({ witnessPath: hook.witnessPath, operationId: 'c'.repeat(32),
        requestIdentity: 'd'.repeat(64), pin, acceptanceIdentity })).toBe(true);
      expect(() => verifyHookWitness({ witnessPath: hook.witnessPath, operationId: 'e'.repeat(32),
        requestIdentity: 'd'.repeat(64), pin, acceptanceIdentity })).toThrow();
    } finally { hook.cleanup(); }
  });

  test('stock v4 launcher refuses changed tracked working bytes and records only the bound pre-push stage', () => {
    const pin = { repo: 'owner/repo', head: repo.head, tree: repo.tree, branch: 'topic', base: 'master', baseOid: repo.base };
    const acceptanceIdentity = { runId: '01234567-89ab-4cde-8f01-23456789abcd', fingerprint: 'f'.repeat(64),
      candidateTree: repo.tree, comparisonBase: repo.base, policy: RELEASE_RESERVATION_V2_CLASS, receiptId: EVIDENCE_ID };
    const operationId = 'c'.repeat(32);
    const requestIdentity = 'd'.repeat(64);
    const expectedRemoteOid = '0'.repeat(repo.head.length);
    const coverageDir = path.join(root, 'v8-observation');
    fs.mkdirSync(coverageDir, { mode: 0o700 });
    const hook = preparePrivateHook({ cwd: repo.cwd, stateDir: root, pin, acceptanceIdentity,
      operationId, requestIdentity, expectedRemoteOid });
    try {
      expect(hook.descriptor.version).toBe(4);
      // The first index entry stays clean so V8 distinguishes the branch from the enclosing callback.
      const trackedFile = path.join(repo.cwd, 'base.txt');
      const driftedBytes = 'synthetic working-byte change\n';
      fs.writeFileSync(trackedFile, driftedBytes);

      // V8 observes the executed branch without a preload or alternate hook entrypoint.
      const child = spawnSync(path.join(hook.hooksPath, 'pre-push'), ['origin', 'https://github.com/owner/repo.git'], {
        cwd: repo.cwd, input: `${repo.head} ${repo.head} refs/heads/topic ${expectedRemoteOid}\n`,
        encoding: 'utf8', env: { ...GIT_ENV, HOME: root, NODE_V8_COVERAGE: coverageDir },
        timeout: 10000, killSignal: 'SIGKILL'
      });
      expect(child.error?.code).toBeUndefined();
      expect(child.signal).toBeNull();
      expect(child.status).toBe(1);
      expect(child.stdout).toBe('');
      expect(child.stderr).toBe('Delivery hook refused.\n');

      const readFailure = descriptor => readHookFailureDiagnostic({ descriptor, descriptorPath: hook.descriptorPath });
      expect(readFailure(hook.descriptor)).toEqual({ version: 1, kind: 'hook-failure', operationId, requestIdentity,
        hookStage: 'pre-push' });
      expect(readFailure({ ...hook.descriptor, operationId: 'e'.repeat(32) })).toBeNull();
      expect(readFailure({ ...hook.descriptor, requestIdentity: 'e'.repeat(64) })).toBeNull();
      expect(fs.existsSync(hook.witnessPath)).toBe(false);
      expect(fs.existsSync(path.join(repo.cwd, '.git', 'ex02-full-gate'))).toBe(false);
      expect(repo.git(['diff', '--cached', '--name-only'])).toBe('');
      expect(repo.git(['diff', '--name-only'])).toBe('base.txt');
      expect(fs.readFileSync(trackedFile, 'utf8')).toBe(driftedBytes);

      const reports = fs.readdirSync(coverageDir);
      expect(reports).toHaveLength(1);
      const { result } = JSON.parse(fs.readFileSync(path.join(coverageDir, reports[0]), 'utf8'));
      const candidateFile = require.resolve('../scripts/local-ci/candidate-inputs');
      const source = fs.readFileSync(candidateFile, 'utf8');
      const candidateScript = result.find(script => script.url === pathToFileURL(candidateFile).href);
      const blocks = candidateScript?.functions.filter(entry => entry.isBlockCoverage).flatMap(entry => entry.ranges);
      const driftThrow = blocks?.find(({ startOffset, endOffset }) => {
        const block = source.slice(startOffset, endOffset).trim();
        return block.startsWith('throw ') && block.includes('Index and working bytes/modes differ') &&
          block.includes('CANDIDATE_SOURCE_DRIFT');
      });
      expect(driftThrow?.count).toBe(1);
      const toolsetUrl = pathToFileURL(require.resolve('../scripts/local-ci/toolchain-inputs')).href;
      const toolset = result.find(script => script.url === toolsetUrl);
      expect(toolset?.functions.find(entry => entry.functionName === 'resolveGateToolset')?.ranges[0].count ?? 0).toBe(0);
    } finally { hook.cleanup(); }
  }, 15000);

  test('passes descriptor operation identity only as release-reservation-v2 in-flight authority', async () => {
    const selection = { kind: 'release-reservation-v2', acceptanceClass: RELEASE_RESERVATION_V2_CLASS, evidenceId: EVIDENCE_ID };
    const inFlight = { operationId: 'c'.repeat(32), evidenceId: EVIDENCE_ID };
    const verifyReleaseReservationV2Impl = jest.fn(({ candidate: actual, inFlight: flight, validateCandidate }) => {
      validateCandidate(actual);
      expect(flight).toEqual(inFlight);
      return { valid: true, authority: false,
        evidence: { evidenceId: EVIDENCE_ID, acceptanceClass: RELEASE_RESERVATION_V2_CLASS,
          kind: 'release-reservation-v2-evidence', validationRunId: '01234567-89ab-4cde-8f01-23456789abcd',
          head: repo.head, tree: repo.tree, comparisonBase: repo.base, fingerprint: 'f'.repeat(64) },
        verifiedCandidate: candidate(repo) };
    });
    const result = await runPrePush({ cwd: repo.cwd,
      input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      captureCandidateImpl: () => candidate(repo), contextChecksImpl: () => ({ ok: true }),
      acceptanceSelection: selection, operationId: inFlight.operationId, verifyReleaseReservationV2Impl });
    expect(result.gate).toMatchObject({ fullRun: false, receiptPublished: false,
      acceptanceClass: RELEASE_RESERVATION_V2_CLASS, evidenceId: EVIDENCE_ID });
    expect(verifyReleaseReservationV2Impl).toHaveBeenCalledTimes(1);
    await expect(runPrePush({ cwd: repo.cwd, input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      acceptanceSelection: selection, captureCandidateImpl: () => candidate(repo),
      contextChecksImpl: () => ({ ok: true }), verifyReleaseReservationV2Impl })).rejects.toThrow();
    await expect(runPrePush({ cwd: repo.cwd, input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      acceptanceSelection: selection, operationId: 'e'.repeat(32), captureCandidateImpl: () => candidate(repo),
      contextChecksImpl: () => ({ ok: true }), verifyReleaseReservationV2Impl })).rejects.toThrow();
    await expect(runPrePush({ cwd: repo.cwd, input: `refs/heads/topic ${repo.head} refs/heads/topic ${repo.base}\n`,
      acceptanceSelection: { kind: 'admin', acceptanceClass: 'release-reservation-v1', evidenceId: EVIDENCE_ID },
      operationId: inFlight.operationId })).rejects.toThrow(/only valid for release reservation v2/);
  });
});
