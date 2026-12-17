'use strict';

const fsDefault = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { types } = require('node:util');
const { createStorage } = require('./deploy-storage');
const { createImages } = require('./deploy-images');
const { createCompose } = require('./deploy-compose');
const { createProbe } = require('./deploy-probe');
const { createRuntime } = require('./deploy-runtime');
const { createMountBoundary } = require('./deploy-mounts');
const policy = require('./deploy-policy');
const { PROOF_VERSION } = require('./deploy-probe-semantics');
const { validateJournal } = require('./deploy-journal');
const { validateReview } = require('./deploy-review');
const { projectFailureDiagnosticFrom } = require('./failure-diagnostic');

const POLICY = 'internal-image-only-v2';
const SAFE_ERROR = 'Image deployment refused; inspect bound state and prerequisites before explicit recovery.';
const IMPLEMENTATION_FILES = ['deploy-image.js', 'deploy-policy.js', 'deploy-storage.js', 'deploy-compose.js', 'deploy-probe.js',
  'deploy-sqlite-snapshot.js', 'deploy-probe-semantics.js', 'deploy-images.js', 'failure-diagnostic.js', 'deploy-runtime.js', 'deploy-review.js', 'deploy-journal.js', 'deploy-mounts.js', 'deploy-mount-metadata.py',
  '../check-compose-env.js', '../compose-sensor-recovery-profile.js', '../release-ci/verify-dual-image.js', '../release-ci/release-source.js',
  '../../lib/atomic-write.js', '../../lib/app-data-format-marker-core.js', '../../lib/backup-schedule-journal-schema.js'];

function ownDataValue(value, key) {
  try {
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || types.isProxy(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch (_) {
    return undefined;
  }
}

function createImageDeployment(deps = {}) {
  const fs = deps.fs || fsDefault;
  const now = deps.now || Date.now;
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const uid = deps.uid === undefined ? process.getuid() : deps.uid;
  const storage = createStorage(fs, uid);
  const nativeExec = promisify(execFile);
  const run = deps.run || (async (command, args, options) => (await nativeExec(command, args, options)).stdout);
  // Deliberately do not inherit DOCKER_HOST, COMPOSE_*, interpolation variables,
  // proxy credentials, NODE_OPTIONS or arbitrary child environment.
  // The host account/root/engine remain trusted: Docker selects plugins and
  // credential helpers from HOME. Selected plugin/config bytes are bound below;
  // this is drift detection, not cryptographic provenance or hostile-host isolation.
  const childEnv = { PATH: '/usr/bin:/bin', HOME: deps.home || require('os').homedir(), LANG: 'C.UTF-8' };
  async function command(name, args, cwd) {
    const result = await run(`/usr/bin/${name}`, args, { cwd, env: { ...childEnv }, encoding: 'utf8',
      timeout: 120000, maxBuffer: 16 * 1024 * 1024, shell: false, windowsHide: true });
    if (typeof result !== 'string' && !Buffer.isBuffer(result)) policy.fail('DEPLOY_PROCESS');
    return result.toString();
  }
  const dockerFor = request => args => command('docker', ['--context', request.context, ...args], request.installation);
  const paths = state => ({ plan: path.join(state, 'deployment-plan.json'), approval: path.join(state, 'deployment-approval.json'),
    rollback: path.join(state, 'rollback-approval.json'), journal: path.join(state, 'deployment-journal.json'), backup: path.join(state, 'environment.preimage') });
  function services(request, failureContext = {}) {
    const docker = dockerFor(request);
    const compose = createCompose({ storage, docker, checkPosixAcls: deps.checkPosixAcls });
    const probe = createProbe({ storage, docker, probeInstallation: deps.probeInstallation, fsImpl: fs, failureContext });
    const fetchVersion = deps.fetchVersion || (async url => JSON.parse(await command('curl', [
      '--disable', '--fail', '--silent', '--show-error', '--max-time', '5', '--proto', '=http,https', '--', url
    ], request.installation)));
    const mountBoundary = createMountBoundary({
      fs,
      command,
      run,
      collectMetadata: deps.collectMetadata,
      measureContainer: deps.measureContainer
    });
    return { docker, compose, probe, images: createImages(docker, failureContext),
      mountBoundary,
      runtime: createRuntime({ docker, compose, fetchVersion, now, sleep, mountBoundary, measureContainer: deps.measureContainer }) };
  }
  async function daemon(request, docker) {
    const contexts = JSON.parse(await docker(['context', 'inspect', request.context]));
    if (contexts.length !== 1 || contexts[0].Name !== request.context || !/^unix:\/\//.test(contexts[0].Endpoints?.docker?.Host)) policy.fail('DEPLOY_DAEMON');
    const info = JSON.parse(await docker(['info', '--format', '{{json .}}']));
    const version = JSON.parse(await docker(['version', '--format', '{{json .}}']));
    if (!info.ID || !info.OSType || !info.Architecture || !version.Server?.ApiVersion || !version.Client?.Version) policy.fail('DEPLOY_DAEMON');
    const composeVersion = (await docker(['compose', 'version', '--short'])).trim();
    if (!/^v?\d+\.\d+\.\d+/.test(composeVersion)) policy.fail('DEPLOY_DAEMON');
    const executable = file => {
      const real = fs.realpathSync(file), stat = fs.statSync(real);
      if (!stat.isFile() || !(stat.mode & 0o111) || (stat.mode & 0o022)) policy.fail('DEPLOY_TOOLING');
      return { path: real, sha256: policy.hash(fs.readFileSync(real)) };
    };
    const plugins = (info.ClientInfo?.Plugins || []).filter(item => ['compose', 'buildx'].includes(item.Name)).map(item => ({ name: item.Name, ...executable(item.Path) })).sort((a, b) => a.name.localeCompare(b.name));
    const configPath = path.join(childEnv.HOME, '.docker', 'config.json');
    const tooling = { docker: executable('/usr/bin/docker'), curl: executable('/usr/bin/curl'), python3: executable('/usr/bin/python3'), plugins,
      configHash: fs.existsSync(configPath) ? policy.hash(fs.readFileSync(configPath)) : null,
      home: fs.realpathSync(childEnv.HOME), path: childEnv.PATH,
      trust: 'Trusted host account, root, Docker engine and credential helpers; selected executable/plugin/config bytes are drift-bound, not a hostile-host sandbox.' };
    return { contextHash: policy.hash(contexts), id: info.ID, os: info.OSType, architecture: info.Architecture, tooling,
      apiVersion: version.Server.ApiVersion, clientVersion: version.Client.Version, composeVersion };
  }
  function getProtectedPaths(request, additionalFiles = []) {
    const toolingPaths = ['/usr/bin/docker', '/usr/bin/curl', '/usr/bin/python3'].map(p => {
      try { return fs.realpathSync(p); } catch (_) { return p; }
    });
    return {
      installation: request.installation,
      stateDir: request.stateDir,
      files: [
        path.join(request.installation, '.env'),
        ...request.composeFiles.map(file => path.join(request.installation, file)),
        ...IMPLEMENTATION_FILES.map(file => fs.realpathSync(path.join(__dirname, file))),
        ...additionalFiles
      ],
      tooling: toolingPaths
    };
  }
  function installation(request) {
    storage.root(request.installation);
    storage.root(request.stateDir, true);
    const relative = path.relative(request.installation, request.stateDir);
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..')) policy.fail('DEPLOY_STATE_LOCATION');
    for (const file of request.composeFiles) storage.safe(path.join(request.installation, file));
    storage.safe(path.join(request.installation, '.env'), false, true);
  }
  function load(input, failureContext = {}) {
    storage.root(input.stateDir, true);
    const saved = storage.json(paths(input.stateDir).plan);
    const request = policy.request(saved.plan.request);
    if (request.stateDir !== input.stateDir || saved.planHash !== input.planHash ||
        policy.hash(saved.plan) !== saved.planHash || saved.plan.policy !== POLICY ||
        !saved.plan.mounts || saved.plan.mounts.schemaVersion !== 1) policy.fail('DEPLOY_PLAN');
    if (!saved.plan.compatibility || saved.plan.compatibility.source?.proofVersion !== PROOF_VERSION ||
        saved.plan.compatibility.target?.proofVersion !== PROOF_VERSION) policy.fail('DEPLOY_PLAN');
    let sourceProof, targetProof;
    try {
      sourceProof = policy.compatibility(saved.plan.compatibility.source, saved.plan.source);
      targetProof = policy.compatibility(saved.plan.compatibility.target, saved.plan.target);
    } catch (_) { policy.fail('DEPLOY_PLAN'); }
    if (policy.hash(sourceProof) !== policy.hash(saved.plan.compatibility.source) ||
        policy.hash(targetProof) !== policy.hash(saved.plan.compatibility.target)) policy.fail('DEPLOY_PLAN');
    installation(request);
    return { ...saved, request, svc: services(request, failureContext), files: paths(input.stateDir) };
  }
  function profileHashes(request) { return request.composeFiles.map(file => ({ file, hash: storage.fileHash(path.join(request.installation, file)) })); }
  function implementationHash() {
    return policy.hash(IMPLEMENTATION_FILES.map(name => ({ name, hash: policy.hash(fs.readFileSync(path.join(__dirname, name))) })));
  }
  async function guardState(request, svc) {
    const bytes = storage.read(path.join(request.installation, '.env'), true);
    const actual = await svc.compose.render(request, bytes, false);
    const descriptors = svc.mountBoundary.describe(actual.rendered);
    const protectedPaths = getProtectedPaths(request);
    await svc.mountBoundary.capture({ descriptors, protectedPaths });
  }
  function installationLock(request, action) {
    return storage.lock(request.installation, () => storage.lock(request.stateDir, action),
      { privateMode: false, name: '.delivery-image.lock' });
  }
  async function boundLock(input, action, failureContext = {}) {
    const bound = load(input, failureContext);
    await guardState(bound.request, bound.svc);
    return installationLock(bound.request, action);
  }
  async function current(bound, image, envHash, renderHash) {
    const { request, plan, svc } = bound;
    if (plan.implementationHash !== implementationHash() || policy.hash(await daemon(request, svc.docker)) !== policy.hash(plan.daemon) ||
        policy.hash(profileHashes(request)) !== policy.hash(plan.profile) ||
        storage.fileHash(path.join(request.installation, '.env')) !== envHash) policy.fail('DEPLOY_DRIFT');
    const bytes = storage.read(path.join(request.installation, '.env'), true);
    const actual = await svc.compose.render(request, bytes, false);
    const descriptors = svc.mountBoundary.describe(actual.rendered);
    const protectedPaths = getProtectedPaths(request);
    await svc.mountBoundary.assertCurrent({ expected: plan.mounts, descriptors, protectedPaths });
    if (actual.hash !== renderHash || policy.envelope(actual.rendered) !== plan.envelope) policy.fail('DEPLOY_DRIFT');
    const found = await svc.images.inspect(image);
    if (policy.hash(found) !== policy.hash(image)) policy.fail('DEPLOY_IMAGE');
    await svc.mountBoundary.assertCurrent({ expected: plan.mounts, descriptors, protectedPaths });
    return actual;
  }
  async function attest(input, bound) {
    const assertions = validateReview({ input, bound, storage });
    await bound.svc.mountBoundary.assertCurrent({ expected: bound.plan.mounts, descriptors: bound.plan.mounts.descriptors,
      protectedPaths: getProtectedPaths(bound.request, [input.review.path]) });
    const retained = path.join(bound.request.stateDir, `review-${assertions.reviewSha256}.json`);
    const bytes = storage.read(input.review.path, true);
    if (policy.hash(bytes) !== assertions.reviewSha256) policy.fail('DEPLOY_REVIEW');
    if (!fs.existsSync(retained)) storage.exclusive(retained, bytes);
    else if (policy.hash(storage.read(retained, true)) !== assertions.reviewSha256) policy.fail('DEPLOY_REVIEW');
    return { ...assertions, retainedReview: retained };
  }
  function authorizationPath(bound, scope, id) {
    if (!/^[a-f0-9]{64}$/.test(id)) policy.fail('DEPLOY_APPROVAL');
    return scope === 'image-only-app' ? bound.files.approval : path.join(bound.request.stateDir, `authorization-${id}.json`);
  }
  function consume(bound, input, scope = 'image-only-app') {
    const file = authorizationPath(bound, scope, input.approvalId);
    const approval = storage.json(file);
    const { approvalId, ...body } = approval;
    if (approvalId !== input.approvalId || approvalId !== policy.hash(body) || approval.planHash !== bound.planHash ||
        approval.used || now() > approval.expiresAt || approval.scope !== scope ||
        policy.hash(storage.read(approval.retainedReview, true)) !== approval.reviewSha256) policy.fail('DEPLOY_APPROVAL');
    storage.save(file, { ...approval, used: true, consumedAt: now() });
    return approval;
  }
  function spentAuthorization(bound, scope, id) {
    const value = storage.json(authorizationPath(bound, scope, id));
    const { approvalId, consumedAt, ...body } = value;
    if (value.used !== true || !Number.isFinite(consumedAt) || value.planHash !== bound.planHash || value.scope !== scope ||
        value.approvalId !== id || policy.hash({ ...body, used: false }) !== approvalId ||
        policy.hash(storage.read(value.retainedReview, true)) !== value.reviewSha256) policy.fail('DEPLOY_RECOVERY_STATE');
    return value;
  }
  function journal(bound) {
    const value = validateJournal(storage.json(bound.files.journal), bound.planHash);
    spentAuthorization(bound, 'image-only-app', value.approvalId);
    if (value.rollbackApprovalId) spentAuthorization(bound, 'image-rollback-app', value.rollbackApprovalId);
    if (value.recoveryApprovalId) {
      spentAuthorization(bound, value.recoveryScope, value.recoveryApprovalId);
    }
    return value;
  }
  async function observeRecovery(bound, scope) {
    const { plan: data, request, svc, files } = bound;
    let existing;
    if (fs.existsSync(files.journal)) existing = journal(bound);
    else {
      const id = storage.json(files.approval).approvalId;
      const spent = spentAuthorization(bound, 'image-only-app', id);
      existing = { schemaVersion: 1, planHash: bound.planHash, phase: 'apply-intent', approvalId: spent.approvalId };
    }
    const phases = scope === 'image-resume-target' ? ['apply-intent', 'environment-intent', 'start-intent', 'started', 'verified', 'resume-target-intent'] :
      ['apply-intent', 'environment-intent', 'start-intent', 'started', 'verified', 'rollback-intent', 'resume-source-intent'];
    if (!phases.includes(existing.phase)) policy.fail('DEPLOY_RECOVERY_STATE');
    const bytes = storage.read(path.join(request.installation, '.env'), true), envHash = policy.hash(bytes);
    const side = envHash === data.environment.before ? 'before' : envHash === data.environment.after ? 'after' : null;
    if (!side || (existing.phase === 'apply-intent' && side !== 'before') ||
        (['start-intent', 'started', 'verified'].includes(existing.phase) && side !== 'after')) policy.fail('DEPLOY_RECOVERY_STATE');
    const actual = await current(bound, side === 'before' ? data.source : data.target, envHash, data.render[side]);
    let runtime = null, running = false;
    for (const name of ['source', 'target']) {
      const expected = await svc.compose.render(request, policy.replaceImage(bytes, data[name].ref));
      if (expected.hash !== data.render[name === 'source' ? 'before' : 'after']) policy.fail('DEPLOY_DRIFT');
      try {
        const observed = await svc.runtime.observe(request, expected.rendered, data[name], { expectedMounts: data.mounts, mountBoundary: svc.mountBoundary });
        runtime = name; running = observed.running; break;
      } catch (err) {
        const nonRetryable = ['DEPLOY_RUNTIME_ENVELOPE', 'DEPLOY_DRIFT', 'DEPLOY_PATH', 'DEPLOY_STATE_LOCATION', 'DEPLOY_PLAN'];
        if (nonRetryable.includes(err?.deployCode)) throw err;
        /* Unknown runtime is never restarted. */
      }
    }
    if (!runtime) policy.fail('DEPLOY_RECOVERY_RUNTIME');
    const container = await svc.compose.container(request, { all: true });
    const proofs = {};
    if (scope === 'image-resume-target') {
      proofs.source = await svc.probe(request, actual.rendered, data.source, 'source');
      proofs.target = await svc.probe(request, actual.rendered, data.target, 'target');
      if (proofs.source.semanticHash !== proofs.target.semanticHash) policy.fail('DEPLOY_COMPATIBILITY');
    } else proofs.source = await svc.probe(request, actual.rendered, data.source, 'source');
    await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(actual.rendered), protectedPaths: getProtectedPaths(request) });
    return { existing, journalHash: fs.existsSync(files.journal) ? policy.hash(storage.read(files.journal, true)) : null,
      envHash, runtime, running, runtimeHash: policy.hash({ id: container.Id || null, image: container.Image, config: container.Config,
        state: { running: container.State?.Running, startedAt: container.State?.StartedAt || null,
          finishedAt: container.State?.FinishedAt || null, health: container.State?.Health?.Status } }), proofs };
  }
  async function plan(input, failureContext = {}) {
    const request = policy.request(input);
    installation(request);
    await guardState(request, services(request, failureContext));
    return installationLock(request, async () => {
      const files = paths(request.stateDir);
      if (fs.existsSync(files.plan) || fs.existsSync(files.journal) || fs.existsSync(files.approval)) policy.fail('DEPLOY_EXISTING_STATE');
      const plannedImplementationHash = implementationHash();
      const svc = services(request, failureContext);
      const daemonIdentity = await daemon(request, svc.docker);
      const before = storage.read(path.join(request.installation, '.env'), true);
      const baseline = await svc.compose.render(request, before, false);
      const descriptors = svc.mountBoundary.describe(baseline.rendered);
      const protectedPaths = getProtectedPaths(request);
      const mounts = await svc.mountBoundary.capture({ descriptors, protectedPaths });
      const candidate = policy.replaceImage(before, request.target.ref);
      const preview = await svc.compose.render(request, candidate);
      const previewDescriptors = svc.mountBoundary.describe(preview.rendered);
      if (policy.hash(descriptors) !== policy.hash(previewDescriptors)) policy.fail('DEPLOY_DRIFT');
      if (policy.envelope(baseline.rendered) !== policy.envelope(preview.rendered)) policy.fail('DEPLOY_ENVELOPE');
      const target = await svc.images.inspect(request.target);
      const source = await svc.images.inspect({ ref: baseline.rendered.services.app.image, platform: request.target.platform });
      if (source.ref === target.ref) policy.fail('DEPLOY_NO_CHANGE');
      await svc.runtime.inspect(request, baseline.rendered, source, { expectedMounts: mounts, mountBoundary: svc.mountBoundary });
      const sourceProof = await svc.probe(request, baseline.rendered, source, 'source');
      const targetProof = await svc.probe(request, preview.rendered, target, 'target');
      if (sourceProof.semanticHash !== targetProof.semanticHash) policy.fail('DEPLOY_COMPATIBILITY');
      if (implementationHash() !== plannedImplementationHash) policy.fail('DEPLOY_DRIFT');
      await svc.mountBoundary.assertCurrent({ expected: mounts, descriptors, protectedPaths });
      const data = { policy: POLICY, implementationHash: plannedImplementationHash, request, daemon: daemonIdentity, profile: profileHashes(request), mounts, source, target,
        environment: { before: policy.hash(before), after: policy.hash(candidate) },
        render: { before: baseline.hash, after: preview.hash }, envelope: policy.envelope(baseline.rendered),
        compatibility: { source: sourceProof, target: targetProof }, healthDeadlineMs: policy.healthDeadline(preview.rendered) };
      const saved = { planHash: policy.hash(data), plan: data };
      storage.exclusive(files.plan, JSON.stringify(saved));
      return saved;
    });
  }
  async function approve(input, failureContext = {}) {
    return boundLock(input, async () => {
      const bound = load(input, failureContext), rollback = input.scope === 'image-rollback-app';
      if (!['image-only-app', 'image-rollback-app', 'image-resume-source', 'image-resume-target'].includes(input.scope)) policy.fail('DEPLOY_APPROVAL');
      const assertions = await attest(input, bound);
      let backward = null, observation = null;
      if (input.scope.startsWith('image-resume-')) observation = await observeRecovery(bound, input.scope);
      else if (rollback) {
        const existing = journal(bound);
        if (!['start-intent', 'started', 'verified'].includes(existing.phase)) policy.fail('DEPLOY_RECOVERY_STATE');
        const actual = await current(bound, bound.plan.target, bound.plan.environment.after, bound.plan.render.after);
        backward = await bound.svc.probe(bound.request, actual.rendered, bound.plan.source, 'source');
        await bound.svc.mountBoundary.assertCurrent({
          expected: bound.plan.mounts,
          descriptors: bound.svc.mountBoundary.describe(actual.rendered),
          protectedPaths: getProtectedPaths(bound.request)
        });
      } else {
        if (fs.existsSync(bound.files.journal)) policy.fail('DEPLOY_EXISTING_STATE');
        await current(bound, bound.plan.source, bound.plan.environment.before, bound.plan.render.before);
      }
      const body = { planHash: bound.planHash, scope: input.scope, ...assertions, backward, observation,
        nonce: crypto.randomBytes(32).toString('hex'), expiresAt: now() + 30 * 60000, used: false };
      const approval = { ...body, approvalId: policy.hash(body) };
      storage.exclusive(authorizationPath(bound, input.scope, approval.approvalId), JSON.stringify(approval));
      return { planHash: bound.planHash, approvalId: approval.approvalId, scope: approval.scope, attestationOnly: true,
        reviewSha256: assertions.reviewSha256, reviewerSession: assertions.reviewerSession, ownerSession: assertions.ownerSession,
        trust: assertions.trust };
    }, failureContext);
  }
  async function apply(input, failureContext = {}) {
    return boundLock(input, async () => {
      const bound = load(input, failureContext), { request, plan: data, svc, files } = bound;
      if (fs.existsSync(files.journal)) policy.fail('DEPLOY_EXISTING_STATE');
      const baseline = await current(bound, data.source, data.environment.before, data.render.before);
      await svc.runtime.inspect(request, baseline.rendered, data.source, { expectedMounts: data.mounts, mountBoundary: svc.mountBoundary });
      const sourceProof = await svc.probe(request, baseline.rendered, data.source, 'source');
      const targetProof = await svc.probe(request, baseline.rendered, data.target, 'target');
      if (policy.hash(sourceProof) !== policy.hash(data.compatibility.source) || policy.hash(targetProof) !== policy.hash(data.compatibility.target)) policy.fail('DEPLOY_COMPATIBILITY');
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(baseline.rendered), protectedPaths: getProtectedPaths(request) });
      const before = storage.read(path.join(request.installation, '.env'), true);
      const candidate = policy.replaceImage(before, data.target.ref);
      if (policy.hash(candidate) !== data.environment.after) policy.fail('DEPLOY_DRIFT');
      if (implementationHash() !== data.implementationHash) policy.fail('DEPLOY_DRIFT');
      consume(bound, input);
      storage.exclusive(files.journal, JSON.stringify({ schemaVersion: 1, planHash: bound.planHash, phase: 'apply-intent', approvalId: input.approvalId }));
      storage.exclusive(files.backup, before);
      const journal = phase => storage.save(files.journal, { schemaVersion: 1, planHash: bound.planHash, phase, approvalId: input.approvalId });
      journal('environment-intent');
      if (storage.fileHash(path.join(request.installation, '.env')) !== data.environment.before) policy.fail('DEPLOY_DRIFT');
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(baseline.rendered), protectedPaths: getProtectedPaths(request) });
      storage.write(path.join(request.installation, '.env'), candidate);
      const actual = await current(bound, data.target, data.environment.after, data.render.after);
      journal('start-intent');
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(actual.rendered), protectedPaths: getProtectedPaths(request) });
      await svc.compose.start(request);
      journal('started');
      const result = await svc.runtime.wait(request, actual.rendered, data.target, data.healthDeadlineMs, { expectedMounts: data.mounts, mountBoundary: svc.mountBoundary });
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(actual.rendered), protectedPaths: getProtectedPaths(request) });
      journal('verified');
      return { planHash: bound.planHash, phase: 'verified', ...result };
    }, failureContext);
  }
  async function verify(input, failureContext = {}) {
    const bound = load(input, failureContext);
    const existing = journal(bound);
    if (['apply-intent', 'environment-intent'].includes(existing.phase)) policy.fail('DEPLOY_RECOVERY_STATE');
    const rollback = ['rolled-back', 'rollback-intent', 'resume-source-intent'].includes(existing.phase);
    const image = rollback ? bound.plan.source : bound.plan.target;
    const actual = await current(bound, image, rollback ? bound.plan.environment.before : bound.plan.environment.after,
      rollback ? bound.plan.render.before : bound.plan.render.after);
    const inspected = await bound.svc.runtime.inspect(bound.request, actual.rendered, image, { expectedMounts: bound.plan.mounts, mountBoundary: bound.svc.mountBoundary });
    return {
      planHash: bound.planHash,
      phase: rollback ? 'rolled-back' : 'verified',
      ...inspected,
      index: image.index,
      child: image.child,
      config: image.config,
      platform: image.platform,
      ref: image.ref,
      version: image.version,
      revision: image.revision,
      format: image.dataFormat
    };
  }
  async function recover(input, failureContext = {}) {
    if (input.mode === 'verify') return verify(input, failureContext);
    return boundLock(input, async () => {
      const bound = load(input, failureContext), { plan: data, request, svc, files } = bound;
      if (['resume-source', 'resume-target'].includes(input.mode)) {
        const scope = `image-${input.mode}`;
        const observed = await observeRecovery(bound, scope);
        const approval = storage.json(authorizationPath(bound, scope, input.approvalId));
        if (policy.hash(observed) !== policy.hash(approval.observation)) policy.fail('DEPLOY_RECOVERY_DRIFT');
        const observedSide = observed.envHash === data.environment.before ? 'before' : 'after';
        const observedImage = observedSide === 'before' ? data.source : data.target;
        const renderedPre = await current(bound, observedImage, observed.envHash, data.render[observedSide]);
        await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(renderedPre.rendered), protectedPaths: getProtectedPaths(request) });
        if (implementationHash() !== data.implementationHash) policy.fail('DEPLOY_DRIFT');
        consume(bound, input, scope);
        const next = { ...observed.existing, phase: `${input.mode}-intent`, recoveryApprovalId: input.approvalId, recoveryScope: scope };
        storage.save(files.journal, next);
        const before = policy.replaceImage(storage.read(path.join(request.installation, '.env'), true), data.source.ref);
        if (policy.hash(before) !== data.environment.before) policy.fail('DEPLOY_DRIFT');
        if (!fs.existsSync(files.backup)) storage.exclusive(files.backup, before);
        else if (storage.fileHash(files.backup) !== data.environment.before) policy.fail('DEPLOY_DRIFT');
        const desired = input.mode === 'resume-source' ? 'source' : 'target';
        const bytes = desired === 'source' ? before : policy.replaceImage(before, data.target.ref);
        if (storage.fileHash(path.join(request.installation, '.env')) !== observed.envHash) policy.fail('DEPLOY_RECOVERY_DRIFT');
        if (policy.hash(bytes) !== observed.envHash) {
          const expectedRender = await svc.compose.render(request, bytes);
          await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(expectedRender.rendered), protectedPaths: getProtectedPaths(request) });
          storage.write(path.join(request.installation, '.env'), bytes);
        }
        const side = desired === 'source' ? 'before' : 'after';
        const rendered = await current(bound, data[desired], data.environment[side], data.render[side]);
        const runtimeStarted = observed.runtime !== desired || !observed.running;
        if (runtimeStarted) {
          await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(rendered.rendered), protectedPaths: getProtectedPaths(request) });
          await svc.compose.start(request);
        }
        await svc.runtime.wait(request, rendered.rendered, data[desired], data.healthDeadlineMs, { expectedMounts: data.mounts, mountBoundary: svc.mountBoundary });
        await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(rendered.rendered), protectedPaths: getProtectedPaths(request) });
        const phase = desired === 'source' ? 'rolled-back' : 'verified';
        storage.save(files.journal, { ...next, phase });
        return { planHash: bound.planHash, phase, verified: true, runtimeStarted };
      }
      const existing = journal(bound);
      if (input.mode === 'reconcile') {
        const result = await verify(input);
        storage.save(files.journal, { ...existing, phase: result.phase, reconciledAt: now() });
        return result;
      }
      if (input.mode !== 'rollback' || !['start-intent', 'started', 'verified'].includes(existing.phase)) policy.fail('DEPLOY_RECOVERY_STATE');
      const actual = await current(bound, data.target, data.environment.after, data.render.after);
      const backward = await svc.probe(request, actual.rendered, data.source, 'source');
      const approval = storage.json(authorizationPath(bound, 'image-rollback-app', input.approvalId));
      if (policy.hash(backward) !== policy.hash(approval.backward)) policy.fail('DEPLOY_COMPATIBILITY');
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(actual.rendered), protectedPaths: getProtectedPaths(request) });
      const backup = storage.read(files.backup, true);
      if (policy.hash(backup) !== data.environment.before || !policy.replaceImage(backup, data.target.ref).equals(storage.read(path.join(request.installation, '.env'), true))) policy.fail('DEPLOY_DRIFT');
      if (implementationHash() !== data.implementationHash) policy.fail('DEPLOY_DRIFT');
      consume(bound, input, 'image-rollback-app');
      storage.save(files.journal, { ...existing, phase: 'rollback-intent', rollbackApprovalId: input.approvalId });
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(actual.rendered), protectedPaths: getProtectedPaths(request) });
      storage.write(path.join(request.installation, '.env'), backup);
      const restored = await current(bound, data.source, data.environment.before, data.render.before);
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(restored.rendered), protectedPaths: getProtectedPaths(request) });
      await svc.compose.start(request);
      await svc.runtime.wait(request, restored.rendered, data.source, data.healthDeadlineMs, { expectedMounts: data.mounts, mountBoundary: svc.mountBoundary });
      await svc.mountBoundary.assertCurrent({ expected: data.mounts, descriptors: svc.mountBoundary.describe(restored.rendered), protectedPaths: getProtectedPaths(request) });
      storage.save(files.journal, { ...existing, phase: 'rolled-back', rollbackApprovalId: input.approvalId });
      return { planHash: bound.planHash, phase: 'rolled-back', verified: true };
    }, failureContext);
  }
  const wrap = fn => async input => {
    const failureContext = { runId: crypto.randomUUID() };
    try { return { ok: true, ...await fn(input, failureContext) }; }
    catch (error) {
      const diagnostic = projectFailureDiagnosticFrom(error, {
        expectedRunId: failureContext.runId,
        expectedDomain: 'image-deployment'
      });
      const deployCode = ownDataValue(error, 'deployCode');
      return { ok: false, code: typeof deployCode === 'string' && /^DEPLOY_[A-Z_]+$/.test(deployCode) ? deployCode : 'DEPLOY_FAILED', message: SAFE_ERROR,
        ...(diagnostic ? { failureDiagnostic: diagnostic } : {}) };
    }
  };
  return { plan: wrap(plan), approve: wrap(approve), apply: wrap(apply), verify: wrap(verify), recover: wrap(recover) };
}

module.exports = { createImageDeployment };
