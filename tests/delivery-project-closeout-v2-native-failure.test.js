'use strict';

const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { runDelivery } = require('../scripts/delivery/cli');
const { createProjectCloseoutStore } = require('../scripts/delivery/project-closeout-store');
const { PROFILE_COMMAND_IDS, PROFILE_FAILURE_RECORD_NAME } = require('../scripts/delivery/project-closeout-profile');
const { createProjectCloseoutFixture } = require('./helpers/delivery-project-closeout-v2');
const { closeoutFixtureSourceFiles } = require('./helpers/delivery-project-closeout-v2-source');

jest.setTimeout(300000);

const ACCEPTANCE_CLASS = 'project-closeout-v2';
const roots = [];
afterEach(() => {
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});

function preparedToolsetRepository() {
  const toolRoot = path.resolve(process.execPath, '../../..');
  const gitdirFile = path.join(path.dirname(toolRoot), 'gitdir');
  const worktreeGitFile = fs.readFileSync(gitdirFile, 'utf8').trim();
  if (!path.isAbsolute(worktreeGitFile) || path.normalize(worktreeGitFile) !== worktreeGitFile ||
      path.basename(worktreeGitFile) !== '.git') throw new Error('Prepared toolset worktree binding is invalid.');
  const root = path.dirname(worktreeGitFile);
  if (fs.realpathSync(root) !== root) throw new Error('Prepared toolset repository is noncanonical.');
  return root;
}

function closeoutWorkerSource({ workerModule, acceptanceModule, snapshotModule, snapshotProcessModule, privateModule,
  storeModule, profileModule, diagnosticModule, helperRoot }) {
  return [
    `'use strict';`,
    `const fs = require('fs');`,
    `const path = require('path');`,
    `const { installWorker } = require(${JSON.stringify(workerModule)});`,
    `const { validateProjectCloseoutCandidate: validateCandidate } = require(${JSON.stringify(acceptanceModule)});`,
    `const { createCandidateSnapshot } = require(${JSON.stringify(snapshotModule)});`,
    `const { runSnapshotProcess } = require(${JSON.stringify(snapshotProcessModule)});`,
    `const { readPrivateRegularFile, writeExclusivePrivateFile } = require(${JSON.stringify(privateModule)});`,
    `const { canonicalJsonString } = require(${JSON.stringify(storeModule)});`,
    `const { PROFILE_FAILURE_RECORD_NAME, PROFILE_COMMAND_IDS } = require(${JSON.stringify(profileModule)});`,
    `const { projectFailureDiagnostic, projectFailureDiagnosticFrom } = require(${JSON.stringify(diagnosticModule)});`,
    `const { captureCandidate } = require(${JSON.stringify(require.resolve('../scripts/local-ci/candidate-inputs'))});`,
    `const { resolveGateToolset } = require(${JSON.stringify(require.resolve('../scripts/local-ci/toolchain-inputs'))});`,
    `const { defaultToolRoot } = require(${JSON.stringify(require.resolve('../scripts/local-ci/toolset-profile'))});`,
    `const profileRoot = ${JSON.stringify(helperRoot)};`,
    `const localToolRoot = defaultToolRoot(profileRoot);`,
    `const toolRoot = fs.existsSync(path.join(localToolRoot, 'ready.json')) ? localToolRoot : path.resolve(process.execPath, '../../..');`,
    `if (toolRoot !== localToolRoot && path.join(toolRoot, 'node/bin/node') !== process.execPath) throw new Error('Prepared interpreter required.');`,
    `const readRemote = async request => {`,
    `  if (!request || request.method !== 'GET' || Object.keys(request).sort().join(',') !== 'endpoint,method' ||`,
    `      request.endpoint !== 'repos/owner/repo/git/ref/heads/master') throw new Error('Fixture remote request refused.');`,
    `  const record = JSON.parse(fs.readFileSync(process.env.PROJECT_CLOSEOUT_V2_REMOTE_FIXTURE, 'utf8'));`,
    `  return { object: { sha: record.base } };`,
    `};`,
    `async function validateProjectCloseoutCandidate(options) {`,
    `  let phase = 'validation-entered', transportExitCode = null, transportSignal = null, transportCleanupUnknown = null;`,
    `  let primaryTransportError = null;`,
    `  let producerFileExists = false, producerRecordValid = false, producerCause = null, producerCommandId = null,`,
    `    producerOutcome = null, producerExitCode = null, producerSignal = null, staleSlotSeeded = false;`,
    `  const runSnapshotProcessImpl = async snapshotOptions => {`,
    `    phase = 'snapshot-child-started';`,
    `    try { const report = await runSnapshotProcess(snapshotOptions); phase = 'snapshot-child-passed'; return report; }`,
    `    catch (error) {`,
    `      phase = 'snapshot-child-failed';`,
    `      primaryTransportError = error;`,
    `      const code = error && Object.getOwnPropertyDescriptor(error, 'code');`,
    `      const signal = error && Object.getOwnPropertyDescriptor(error, 'signal');`,
    `      transportExitCode = code && Object.hasOwn(code, 'value') && Number.isSafeInteger(code.value) && code.value > 0 && code.value <= 255 ? code.value : null;`,
    `      transportSignal = signal && Object.hasOwn(signal, 'value') && ['SIGABRT','SIGBUS','SIGFPE','SIGHUP','SIGILL','SIGINT','SIGKILL','SIGPIPE','SIGQUIT','SIGSEGV','SIGTERM'].includes(signal.value) ? signal.value : null;`,
    `      transportCleanupUnknown = error?.cleanupUnknown === true;`,
    `      if (transportCleanupUnknown !== true) {`,
    `        const recordPath = path.join(path.dirname(snapshotOptions.cwd), PROFILE_FAILURE_RECORD_NAME);`,
    `        try {`,
    `          fs.lstatSync(recordPath); producerFileExists = true;`,
    `          const stored = JSON.parse(readPrivateRegularFile(recordPath, { maxBytes: 4096 }).text);`,
    `          const diagnostic = projectFailureDiagnostic(stored, { expectedDomain: 'project-closeout-v2',`,
    `            expectedStage: 'profile-command', expectedRunId: snapshotOptions.adminBinding.validationRunId,`,
    `            commandIds: PROFILE_COMMAND_IDS });`,
    `          if (diagnostic && diagnostic.cleanupCertain === false) {`,
    `            producerRecordValid = true; producerCause = diagnostic.cause; producerCommandId = diagnostic.commandId;`,
    `            producerOutcome = diagnostic.outcome; producerExitCode = diagnostic.exitCode; producerSignal = diagnostic.signal;`,
    `          }`,
    `        } catch (_) {}`,
    `      }`,
    `      throw error;`,
    `    }`,
    `  };`,
    `  const snapshotImpl = async snapshotOptions => {`,
    `    phase = 'snapshot-create-started';`,
    `    const disposable = await createCandidateSnapshot(snapshotOptions);`,
    `    phase = 'snapshot-created';`,
    `    if (process.env.PROJECT_CLOSEOUT_V2_STALE_FAILURE === '1') {`,
    `      const stale = { version: 1, domain: 'project-closeout-v2', stage: 'profile-command',`,
    `        cause: 'fixed-command-failed', runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',`,
    `        commandId: PROFILE_COMMAND_IDS[PROFILE_COMMAND_IDS.length - 1], outcome: 'nonzero',`,
    `        exitCode: 1, signal: null, cleanupCertain: false };`,
    `      const file = path.join(path.dirname(disposable.cwd), PROFILE_FAILURE_RECORD_NAME);`,
    `      writeExclusivePrivateFile(file, canonicalJsonString(stale), { maxBytes: 4096 }); staleSlotSeeded = true;`,
    `    }`,
    `    return disposable;`,
    `  };`,
    `  try { return await validateCandidate({ ...options, captureCandidateImpl: async args => {`,
    `    phase = 'candidate-capture-started'; const value = await captureCandidate({ cwd: args.cwd, resolveToolset: toolOptions => {`,
    `      phase = 'candidate-toolset-resolving';`,
    `      if (toolOptions?.readOnly !== true) throw new Error('Fixture toolset resolution must be read-only.');`,
    `      const tools = resolveGateToolset({ cwd: profileRoot, toolRoot, readOnly: true });`,
    `      phase = 'candidate-toolset-resolved'; return tools;`,
    `    } }); phase = 'candidate-captured'; return value;`,
    `  }, snapshotImpl, runSnapshotProcessImpl }); }`,
    `  catch (error) {`,
    `    const diagnostic = projectFailureDiagnosticFrom(error, { expectedDomain: 'project-closeout-v2',`,
    `      expectedStage: 'profile-command', commandIds: PROFILE_COMMAND_IDS });`,
    `    try { writeExclusivePrivateFile(process.env.PROJECT_CLOSEOUT_V2_TRACE_RECORD, canonicalJsonString({`,
    `      version: 1, kind: 'closeout-native-failure-trace', phase, transportExitCode, transportSignal,`,
    `      transportErrorIdentityPreserved: primaryTransportError === null || error === primaryTransportError,`,
    `      transportCleanupUnknown, diagnosticPresent: Boolean(diagnostic), cause: diagnostic?.cause || null,`,
    `      commandId: diagnostic?.commandId || null, cleanupCertain: diagnostic?.cleanupCertain ?? null,`,
    `      producerFileExists, producerRecordValid, producerCause, producerCommandId, producerOutcome,`,
    `      producerExitCode, producerSignal, staleSlotSeeded`,
    `    }), { maxBytes: 2048 }); } catch (_) {}`,
    `    throw error;`,
    `  }`,
    `}`,
    `installWorker(process, { createProjectCloseoutRemoteImpl: () => readRemote, validateProjectCloseoutCandidate });`
  ].join('\n');
}

test('real native closeout command failure reaches public CLI without evidence and ignores a stale occupied slot', async () => {
  const sourceRoot = fs.realpathSync(path.resolve(__dirname, '..'));
  const profileRoot = preparedToolsetRepository();
  const fixture = await createProjectCloseoutFixture({ sourceRoot, sourceFiles: closeoutFixtureSourceFiles(sourceRoot) });
  roots.push(fixture.rootDir);
  const rootReceiptBefore = fs.readFileSync(fixture.rootReceiptPath);
  fs.appendFileSync(fixture.trackerPath, '\n## Native lint failure control\nText without the required heading separation.\n');
  fixture.commitCloseout();

  const workerPath = path.join(fixture.rootDir, 'native-failure-worker.js');
  const diagnosticDirectory = path.join(process.cwd(), '.local-ci-tmp', 'node-diagnostics');
  if (!fs.existsSync(diagnosticDirectory)) fs.mkdirSync(diagnosticDirectory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(workerPath, closeoutWorkerSource({
    workerModule: require.resolve('../scripts/delivery/cli-worker'),
    acceptanceModule: require.resolve('../scripts/delivery/project-closeout-acceptance'),
    snapshotModule: require.resolve('../scripts/local-ci/candidate-snapshot'),
    snapshotProcessModule: require.resolve('../scripts/local-ci/snapshot-process'),
    privateModule: require.resolve('../scripts/delivery/admin-store-private'),
    storeModule: require.resolve('../scripts/delivery/project-closeout-store'),
    profileModule: require.resolve('../scripts/delivery/project-closeout-profile'),
    diagnosticModule: require.resolve('../scripts/delivery/failure-diagnostic'),
    helperRoot: profileRoot
  }), { mode: 0o600 });
  const remoteFixture = path.join(fixture.rootDir, 'remote-ref.json');
  fs.writeFileSync(remoteFixture, JSON.stringify({ version: 1, base: fixture.sourceCommit }), { flag: 'wx', mode: 0o600 });

  const runAttempt = async stale => {
    const traceRecord = path.join(diagnosticDirectory, `closeout-native-${require('crypto').randomUUID()}.json`);
    const result = await runDelivery(['admin', 'validate', '--cwd', fixture.repoDir,
      '--class', ACCEPTANCE_CLASS, '--scratch-parent', fixture.rootDir], {
      fork: (_worker, args, options) => fork(workerPath, args, {
      ...options,
      env: {
        ...options.env,
        PROJECT_CLOSEOUT_V2_REMOTE_FIXTURE: remoteFixture,
        PROJECT_CLOSEOUT_V2_TOOLSET_REPO: profileRoot,
        PROJECT_CLOSEOUT_V2_TRACE_RECORD: traceRecord,
        PROJECT_CLOSEOUT_V2_STALE_FAILURE: stale ? '1' : '0'
      }
      })
    });
    return { result, traceRecord };
  };

  const { result: current, traceRecord: currentTraceRecord } = await runAttempt(false);
  expect(current.exitCode).toBe(1);
  if (!current.result.failureDiagnostic) {
    const trace = fs.existsSync(currentTraceRecord) ? JSON.parse(fs.readFileSync(currentTraceRecord, 'utf8')) : null;
    throw new Error(`Producer diagnostic missing; bounded native boundary trace: ${JSON.stringify(trace)}`);
  }
  expect(current.result).toMatchObject({
    ok: false,
    code: 'DELIVERY_OPERATION_REFUSED',
    failureDiagnostic: {
      version: 1,
      domain: 'project-closeout-v2',
      stage: 'profile-command',
      cause: 'fixed-command-failed',
      commandId: PROFILE_COMMAND_IDS[PROFILE_COMMAND_IDS.length - 1],
      outcome: 'nonzero',
      signal: null,
      cleanupCertain: true
    }
  });
  expect(current.result.failureDiagnostic.runId).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  expect(current.result).not.toHaveProperty('evidenceId');
  expect(JSON.parse(fs.readFileSync(currentTraceRecord, 'utf8'))).toMatchObject({
    phase: 'snapshot-child-failed', transportErrorIdentityPreserved: true,
    transportCleanupUnknown: false, diagnosticPresent: true,
    producerFileExists: true, producerRecordValid: true, producerCommandId: 'lint-md'
  });
  expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(rootReceiptBefore);

  const { result: stale, traceRecord: staleTraceRecord } = await runAttempt(true);
  expect(stale.exitCode).toBe(1);
  expect(stale.result).toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: false,
    authority: false, fullRun: false, receiptPublished: false });
  expect(JSON.parse(fs.readFileSync(staleTraceRecord, 'utf8'))).toMatchObject({
    phase: 'snapshot-child-failed', transportErrorIdentityPreserved: true,
    transportCleanupUnknown: false, diagnosticPresent: false,
    producerFileExists: true, producerRecordValid: false, staleSlotSeeded: true
  });
  expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(rootReceiptBefore);
  const store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
  expect(!fs.existsSync(store.evidenceDir) || fs.readdirSync(store.evidenceDir).length === 0).toBe(true);
  expect(JSON.stringify({ current: current.result, stale: stale.result })).not.toMatch(/PRIVATE|\/tmp\//);
});
