'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runDelivery: runPublicDelivery } = require('../scripts/delivery/cli');
// Ordinary argument-routing fixtures are isolated from the outer gate's design
// assertion; assertion-specific tests provide their explicit environment below.
const runDelivery = (args, deps = {}) => runPublicDelivery(args, { env: {}, ...deps });
const { parseDeliveryArgs } = require('../scripts/delivery/cli-args');

describe('strict delivery command boundary', () => {
  let dir, deps, pin, file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-cli-'));
    fs.chmodSync(dir, 0o700);
    pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature/example', base: 'master', baseOid: 'c'.repeat(40) };
    file = (name, value, raw = false) => {
      const target = path.join(dir, name);
      fs.writeFileSync(target, raw ? value : JSON.stringify(value), { mode: 0o600 }); return target;
    };
    deps = { inspectDoctor: jest.fn(() => ({ success: true, readOnly: true, checks: [] })),
      setup: jest.fn(() => ({ ok: true })), validate: jest.fn(async () => ({ ok: true })),
      createSourceDelivery: jest.fn(() => ({ inspect: jest.fn(async () => ({ ok: true, pin })) })),
      createSourceJournal: jest.fn(() => ({ read: jest.fn(() => ({ pin })) })),
      createImageDeployment: jest.fn(() => ({ verify: jest.fn(async () => ({ ok: true, verified: true })) })) };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const untouched = deps => { for (const fn of Object.values(deps)) expect(fn).not.toHaveBeenCalled(); };
  it.each([['--help'], ['source', 'merge', '--help'], ['deploy', 'apply', '--help']])('help performs no operational imports or calls: %j', async (...args) => {
    const result = await runDelivery(args, deps);
    expect(result).toMatchObject({ exitCode: 0, result: { ok: true, help: expect.stringContaining('umask 077 only') } });
    untouched(deps);
  });
  it.each([
    [], ['nope'], ['source'], ['deploy', 'explode'], ['doctor', '--force'], ['validate', '--force', 'true'],
    ['validate', '--cwd', '/a', '--cwd', '/b'], ['setup'], ['source', 'push'], ['source', 'merge', '--number', '1'],
    ['doctor', '--exec', 'sh'], ['doctor', '--cwd=/tmp'], ['doctor', '--help', '--cwd', '/tmp'],
    ['deploy', 'recover', '--plan', '/not-read', '--mode', 'retry'],
    ['deploy', 'recover', '--plan', '/not-read', '--mode', 'rollback'],
    ['deploy', 'recover', '--plan', '/not-read', '--mode', 'verify', '--approval', '/not-read'],
    ['source', 'inspect', '--base', '--evil'], ['source', 'inspect', '--repo', 'owner/repo;evil']
  ])('invalid syntax fails before operations: %j', async (...args) => {
    expect((await runDelivery(args, deps)).exitCode).toBe(2); untouched(deps);
  });
  it('accepts explicit canonical cwd/scratch, passes only action-specific options', async () => {
    const result = await runDelivery(['doctor', '--cwd', dir, '--scratch-parent', dir], deps);
    expect(result.exitCode).toBe(0);
    expect(deps.inspectDoctor).toHaveBeenCalledWith({ cwd: dir, scratchParent: dir });
  });
  it('awaits terminal validation and never substitutes launch or factory success', async () => {
    let finish;
    deps.validate.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    let settled = false;
    const pending = runDelivery(['validate', '--cwd', dir, '--scratch-parent', dir, '--force'], deps).then(value => { settled = true; return value; });
    await Promise.resolve(); expect(settled).toBe(false);
    expect(deps.validate).toHaveBeenCalledWith({ cwd: dir, scratchParent: dir, force: true });
    finish({ ok: false, error: 'SECRET VALIDATION', stdout: 'SECRET CHILD' });
    const result = await pending;
    expect(result.exitCode).toBe(1); expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('maps only explicit setup inputs and never accepts a launch-only success shape', async () => {
    const archive = file('node.tar.xz', 'archive-fixture', true), shellcheck = file('shellcheck', 'binary-fixture', true);
    deps.setup.mockReturnValue({ success: true, pid: 123 });
    const result = await runDelivery(['setup', '--cwd', dir, '--node-distribution', archive, '--shellcheck', shellcheck], deps);
    expect(deps.setup).toHaveBeenCalledWith({ cwd: dir, 'node-distribution': archive, shellcheck });
    expect(result.exitCode).toBe(1);
  });
  it('writes only the exact inspect pin to a new private explicit artifact', async () => {
    const output = path.join(dir, 'pin.json');
    const inspect = jest.fn(async () => ({ ok: true, pin, acceptance: { runId: '01234567-89ab-4cde-8f01-23456789abcd',
      fingerprint: 'd'.repeat(64), candidateTree: pin.tree, comparisonBase: pin.baseOid } }));
    deps.createSourceDelivery.mockReturnValue({ inspect });
    expect((await runDelivery(['source', 'inspect', '--cwd', dir, '--base', 'master', '--repo', 'owner/repo', '--output', output], deps)).exitCode).toBe(0);
    expect(inspect).toHaveBeenCalledWith({ base: 'master', repo: 'owner/repo' });
    expect(JSON.parse(fs.readFileSync(output))).toEqual(pin);
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    deps.createSourceDelivery.mockClear();
    expect((await runDelivery(['source', 'inspect', '--output', output], deps)).exitCode).toBe(2);
    expect(deps.createSourceDelivery).not.toHaveBeenCalled();
  });
  it('maps exact pin, title and body files into PR creation without executable strings', async () => {
    const pr = jest.fn(async () => ({ ok: true, number: 42, created: true, pin }));
    deps.createSourceDelivery.mockReturnValue({ pr });
    const args = ['source', 'pr', '--cwd', dir, '--pin', file('pin', pin), '--title-file', file('title', 'A title', true), '--body-file', file('body', 'Literal $(do-not-run)\nbody', true)];
    expect((await runDelivery(args, deps)).exitCode).toBe(0);
    expect(pr).toHaveBeenCalledWith({ pin, title: 'A title', body: 'Literal $(do-not-run)\nbody' });
  });
  it('reports merged=true but nonzero when release handoff is blocked', async () => {
    const merge = jest.fn(async () => ({ ok: true, merged: true, mergedCommit: 'd'.repeat(40), releaseHandoffBlocked: true }));
    deps.createSourceDelivery.mockReturnValue({ merge });
    const ack = { repo: pin.repo, head: pin.head, tree: pin.tree, base: pin.base, baseOid: pin.baseOid, owner: 'owner', acknowledged: true, requiredChecks: [] };
    const result = await runDelivery(['source', 'merge', '--pin', file('pin', pin), '--number', '42', '--owner-ack', file('ack', ack)], deps);
    expect(result).toMatchObject({ exitCode: 1, result: { ok: false, merged: true, releaseHandoffBlocked: true } });
    expect(merge).toHaveBeenCalledWith({ pin, number: 42, operatorAcknowledgment: ack });
  });
  function localMergeArgs() {
    const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
      report: 'Independent terminal source review.', repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid,
      fingerprint: 'd'.repeat(64), runId: 'review-run', reviewerIdentity: 'reviewer', reviewerSession: 'review-session',
      operatorIdentity: 'operator', operatorSession: 'operator-session', authorIdentity: 'author', authorSession: 'author-session' };
    const raw = JSON.stringify(artifact), artifactPath = file('automatic-review-artifact.json', raw, true);
    const review = { artifactPath, artifactSha256: require('crypto').createHash('sha256').update(raw).digest('hex'),
      reviewerIdentity: 'reviewer', reviewerSession: 'review-session', operatorSession: 'operator-session', authorSession: 'author-session' };
    const ack = { repo: pin.repo, head: pin.head, tree: pin.tree, base: pin.base, baseOid: pin.baseOid,
      owner: 'operator', acknowledged: true, requiredChecks: [], session: 'operator-session', authorSession: 'author-session' };
    return ['source', 'merge', '--cwd', dir, '--pin', file('automatic-pin.json', pin), '--number', '42',
      '--owner-ack', file('automatic-ack.json', ack), '--review-policy', 'local-independent-v1',
      '--local-review', file('automatic-review.json', review)];
  }
  it('automatically exports after one verified local-review merge without inspecting a moving base', async () => {
    const inspect = jest.fn(() => { throw new Error('must not recapture current-base acceptance'); });
    const merge = jest.fn(async () => ({ ok: true, merged: true, outcome: 'verified',
      operationId: '1'.repeat(32), reviewPolicy: 'local-independent-v1' }));
    deps.createSourceDelivery.mockReturnValue({ merge, inspect });
    deps.createReadonlyRemote = jest.fn(() => jest.fn());
    deps.exportAnchor = jest.fn(async () => ({ anchorId: 'a'.repeat(64), authority: false }));
    const result = await runDelivery(localMergeArgs(), deps);
    expect(result).toMatchObject({ exitCode: 0, result: { merged: true, outcome: 'verified',
      anchorHandoff: { status: 'registered', anchorId: 'a'.repeat(64), authority: false } } });
    expect(merge).toHaveBeenCalledTimes(1);
    expect(inspect).not.toHaveBeenCalled();
    expect(deps.exportAnchor).toHaveBeenCalledWith(expect.objectContaining({ mergeOperationId: '1'.repeat(32),
      review: merge.mock.calls[0][0].localReview }));
  });
  it.each(['throws', 'missing-object', 'malformed', 'cancelled'])('preserves a verified merge and returns nonzero for %s handoff', async mode => {
    const merge = jest.fn(async () => ({ ok: true, merged: true, outcome: 'verified',
      operationId: '1'.repeat(32), reviewPolicy: 'local-independent-v1' }));
    deps.createSourceDelivery.mockReturnValue({ merge });
    deps.createReadonlyRemote = jest.fn(() => jest.fn());
    deps.exportAnchor = jest.fn(async () => {
      if (mode === 'malformed') return { anchorId: 'SECRET', authority: false };
      throw Object.assign(new Error('SECRET'), mode === 'missing-object'
        ? { code: 'ADMIN_ANCHOR_IMMUTABLE_OBJECT_UNAVAILABLE' } : mode === 'cancelled'
          ? { code: 'ADMIN_ANCHOR_CANCELLED' } : {});
    });
    const result = await runDelivery(localMergeArgs(), deps);
    expect(result).toMatchObject({ exitCode: 1, result: { ok: false, merged: true, outcome: 'verified',
      operationId: '1'.repeat(32), anchorHandoff: { status: 'incomplete', authority: false } } });
    expect(merge).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(result.result.anchorHandoff.category).toBe(mode === 'cancelled' ? 'cancelled'
      : mode === 'missing-object' ? 'immutable-object-unavailable' : 'refused');
  });
  it.each(['admin-evidence', 'github-review'])('does not auto-export an ineligible %s merge', async mode => {
    const merge = jest.fn(async () => ({ ok: true, merged: true, outcome: 'verified',
      operationId: '1'.repeat(32), reviewPolicy: mode === 'github-review' ? 'github-independent' : 'local-independent-v1' }));
    deps.createSourceDelivery.mockReturnValue({ merge });
    deps.exportAnchor = jest.fn();
    const args = localMergeArgs();
    if (mode === 'admin-evidence') args.push('--admin-evidence', 'c'.repeat(64));
    const result = await runDelivery(args, deps);
    expect(result.exitCode).toBe(0);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(deps.exportAnchor).not.toHaveBeenCalled();
  });
  it('propagates explicit design review into both automatic and manual anchor captures', async () => {
    const merge = jest.fn(async () => ({ ok: true, merged: true, outcome: 'verified',
      operationId: '1'.repeat(32), reviewPolicy: 'local-independent-v1' }));
    deps.createSourceDelivery.mockReturnValue({ merge });
    deps.createReadonlyRemote = jest.fn(() => jest.fn());
    deps.exportAnchor = jest.fn(async () => ({ anchorId: 'a'.repeat(64), authority: false }));
    const args = localMergeArgs();
    const reviewedDeps = { ...deps, reviewAssertions: { designReviewed: true } };
    expect((await runDelivery(args, reviewedDeps)).exitCode).toBe(0);
    const reviewPath = args[args.indexOf('--local-review') + 1];
    expect((await runDelivery(['admin', 'anchor-export', '--cwd', dir, '--operation-id', '1'.repeat(32),
      '--local-review', reviewPath], reviewedDeps)).exitCode).toBe(0);
    expect(deps.exportAnchor).toHaveBeenCalledTimes(2);
    for (const [options] of deps.exportAnchor.mock.calls) {
      expect(options.captureOptions).toEqual({ env: { DESIGN_REVIEWED: '1' } });
    }
  });
  it('does not export after an unknown merge outcome', async () => {
    const merge = jest.fn(async () => ({ ok: false, merged: true, outcome: 'unknown',
      operationId: '1'.repeat(32), reviewPolicy: 'local-independent-v1' }));
    deps.createSourceDelivery.mockReturnValue({ merge });
    deps.exportAnchor = jest.fn();
    await runDelivery(localMergeArgs(), deps);
    expect(deps.exportAnchor).not.toHaveBeenCalled();
  });
  it.each(['SECRET', null, { status: 'registered', anchorId: 'a'.repeat(64), authority: true }])(
    'refuses malformed anchor handoff projection without exposing its contents', async anchorHandoff => {
      deps.createSourceDelivery.mockReturnValue({ merge: async () => ({ ok: true, merged: true,
        outcome: 'verified', anchorHandoff }) });
      const result = await runDelivery(['source', 'merge', '--pin', file('malformed-pin', pin), '--number', '42'], deps);
      expect(result).toMatchObject({ exitCode: 1, result: { merged: true, outcome: 'verified',
        anchorHandoff: { status: 'incomplete', category: 'refused', authority: false } } });
      expect(JSON.stringify(result)).not.toContain('SECRET');
    });
  it.each(['symlink', 'public-file', 'public-parent', 'too-large', 'unknown-key', 'malformed', 'relative', 'wrong-owner'])('rejects unsafe private input: %s', async kind => {
    let target = file('pin', pin), spy;
    if (kind === 'symlink') { const link = path.join(dir, 'alias'); fs.symlinkSync(target, link); target = link; }
    if (kind === 'public-file') fs.chmodSync(target, 0o644);
    if (kind === 'public-parent') fs.chmodSync(dir, 0o755);
    if (kind === 'too-large') fs.writeFileSync(target, 'x'.repeat(1024 * 1024 + 1));
    if (kind === 'unknown-key') fs.writeFileSync(target, JSON.stringify({ ...pin, exec: 'SECRET' }));
    if (kind === 'malformed') fs.writeFileSync(target, 'SECRET invalid json');
    if (kind === 'relative') target = 'relative-pin';
    if (kind === 'wrong-owner') {
      const original = fs.lstatSync;
      spy = jest.spyOn(fs, 'lstatSync').mockImplementation(name => {
        const stat = original(name); if (name === target) stat.uid = process.getuid() + 1; return stat;
      });
    }
    try {
      const result = await runDelivery(['source', 'push', '--pin', target], deps);
      expect(result.exitCode).toBe(2); expect(JSON.stringify(result)).not.toContain('SECRET'); untouched(deps);
    } finally { spy?.mockRestore(); }
  });
  it('suppresses thrown operation messages, environment and child output', async () => {
    deps.inspectDoctor.mockImplementation(() => { throw Object.assign(new Error('SECRET MESSAGE'), { stdout: 'SECRET STDOUT', env: { TOKEN: 'SECRET' } }); });
    const result = await runDelivery(['doctor'], deps);
    expect(result.exitCode).toBe(1); expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('does not return unrecognized stdout or environment fields on successful operations', async () => {
    deps.validate.mockResolvedValue({ ok: true, reused: true, stdout: 'SECRET', environment: { TOKEN: 'SECRET' } });
    expect(await runDelivery(['validate'], deps)).toEqual({ exitCode: 0, result: { ok: true, reused: true } });
  });
  it('returns fixed failed coordinator status and drift labels without input values or stacks', async () => {
    deps.validate.mockResolvedValue({ ok: false, coordinatorStatus: 'failed',
      drift: ['toolchain', 'SECRET_ENV=value', 'toolchain', 'comparison-base', { secret: 'SECRET' }],
      receiptDrift: ['dependencies', 'SECRET'], error: 'SECRET STACK', stdout: 'SECRET STDOUT' });
    expect(await runDelivery(['validate'], deps)).toEqual({ exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED',
      coordinatorStatus: 'failed', drift: ['toolchain', 'comparison-base'], receiptDrift: ['dependencies'] } });
    deps.validate.mockResolvedValue({ ok: false, coordinatorStatus: 'SECRET' });
    expect(JSON.stringify(await runDelivery(['validate'], deps))).not.toContain('SECRET');
  });
  it('returns only trusted failed commands and safe test files for validation', async () => {
    const command = require('../scripts/local-ci/command-manifest').ALL_STAGE_COMMANDS[0];
    const row = { id: command.id, stage: 'SECRET', status: 'error', exitCode: null, signal: 'SIGTERM', title: 'SECRET title' };
    deps.validate.mockResolvedValue({ ok: false, failedCommands: [row, row,
      { ...row, id: 'SECRET' }, { ...row, exitCode: 256 }],
    failureSummary: { diagnostic: { failedFiles: ['tests/z.spec.mjs', 'tests/a.test.js', 'tests/a.test.js',
      '/etc/passwd', '../secret.test.js', 'tests/../secret.test.js', 'SECRET'] } } });
    const result = await runDelivery(['validate'], deps);
    expect(result).toEqual({ exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED',
      failedCommands: [{ id: command.id, stage: command.stage, status: 'error', exitCode: null, signal: 'SIGTERM' }],
      failedFiles: ['tests/a.test.js', 'tests/z.spec.mjs'] } });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it.each(['review', 'checks-unknown', 'receipt', 'protection'])('preserves recognized source refusal category %s only', async category => {
    deps.createSourceDelivery.mockReturnValue({ push: async () => ({ ok: false, error: { category, message: 'SECRET' }, stdout: 'SECRET' }) });
    expect(await runDelivery(['source', 'push', '--pin', file('pin', pin)], deps)).toEqual({ exitCode: 1,
      result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED', error: { category } } });
  });
  it('drops arbitrary source categories rather than echoing exception content', async () => {
    deps.createSourceDelivery.mockReturnValue({ push: async () => ({ ok: false, error: { category: 'SECRET', message: 'SECRET' } }) });
    const result = await runDelivery(['source', 'push', '--pin', file('pin', pin)], deps);
    expect(result.exitCode).toBe(1); expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('preserves recognized deployment codes and drops arbitrary DEPLOY-prefixed values', async () => {
    const plan = file('plan', { stateDir: dir, planHash: 'a'.repeat(64) });
    for (const [code, expected] of [['DEPLOY_IMAGE', 'DEPLOY_IMAGE'], ['DEPLOY_RECOVERY_STATE', 'DEPLOY_RECOVERY_STATE'],
      ['DEPLOY_REVIEW', 'DEPLOY_REVIEW'], ['DEPLOY_RECOVERY_RUNTIME', 'DEPLOY_RECOVERY_RUNTIME'],
      ['DEPLOY_RECOVERY_DRIFT', 'DEPLOY_RECOVERY_DRIFT'], ['DEPLOY_TOOLING', 'DEPLOY_TOOLING'], ['DEPLOY_SECRET', 'DELIVERY_OPERATION_REFUSED']]) {
      deps.createImageDeployment.mockReturnValue({ verify: async () => ({ ok: false, code, message: 'SECRET', stderr: 'SECRET' }) });
      expect(await runDelivery(['deploy', 'verify', '--plan', plan], deps)).toEqual({ exitCode: 1, result: { ok: false, code: expected } });
    }
  });
  it('does not claim doctor readiness when structured checks are blocked', async () => {
    deps.inspectDoctor.mockReturnValue({ success: false, readOnly: true, checks: [{ id: 'hooks', status: 'blocked', action: 'Install explicitly.' }] });
    expect(await runDelivery(['doctor'], deps)).toMatchObject({ exitCode: 1, result: { ok: false, readOnly: true, checks: [{ id: 'hooks' }] } });
  });
  it.each(['0', '-1', '1.5', '9007199254740992', '1;evil'])('rejects unsafe merge number %s before reading files', number => {
    expect(() => parseDeliveryArgs(['source', 'merge', '--pin', '/unused', '--number', number])).toThrow();
  });
  it('maps deployment binding, approval, acknowledgments and explicit recovery without extras', async () => {
    const binding = { stateDir: dir, planHash: 'a'.repeat(64) }, approval = { approvalId: 'b'.repeat(64) };
    const owner = { name: 'owner', sessionId: 'owner-session', attested: true }, reviewer = { name: 'reviewer', sessionId: 'reviewer-session', attested: true };
    const report = { schemaVersion: 1, kind: 'deployment-review', status: 'completed', verdict: 'approve',
      provenance: 'operator-attested-independent-session', planHash: binding.planHash, implementationHash: 'c'.repeat(64), scope: 'image-only-app',
      operator: owner, reviewer, report: 'Independent review of bound deployment, approved.', findings: [], completedAt: '2026-10-31T00:00:00Z' };
    const reviewPath = file('report.json', report);
    file('deployment-plan.json', { planHash: binding.planHash, plan: { implementationHash: report.implementationHash } });
    const ack = { scope: 'image-only-app', owner, reviewer,
      review: { path: reviewPath, sha256: require('crypto').createHash('sha256').update(fs.readFileSync(reviewPath)).digest('hex') } };
    const planFile = file('plan', binding), approvalFile = file('approval', approval), ackFile = file('ack', ack);
    const api = Object.fromEntries(['approve', 'apply', 'verify', 'recover'].map(name => [name, jest.fn(async () => ({ ok: true, phase: 'verified' }))]));
    deps.createImageDeployment.mockReturnValue(api);
    for (const [action, flags, expected] of [
      ['approve', ['--owner-ack', ackFile], { ...binding, ...ack }],
      ['apply', ['--approval', approvalFile], { ...binding, ...approval }],
      ['verify', [], binding],
      ['recover', ['--mode', 'rollback', '--approval', approvalFile], { ...binding, ...approval, mode: 'rollback' }]
    ]) {
      if (action === 'apply') file('deployment-approval.json', { ...approval, planHash: binding.planHash, scope: 'image-only-app' });
      if (action === 'recover') file(`authorization-${approval.approvalId}.json`, { ...approval, planHash: binding.planHash, scope: 'image-rollback-app' });
      expect((await runDelivery(['deploy', action, '--plan', planFile, ...flags], deps)).exitCode).toBe(0);
      expect(api[action]).toHaveBeenCalledWith(expected);
    }
  });
  it('validates the complete deploy request before importing the deployment factory', async () => {
    const request = { installation: dir, stateDir: dir, context: 'default', projectName: 'terrarium',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'], healthUrl: 'http://127.0.0.1/api/version',
      target: { ref: `ghcr.io/owner/repo@sha256:${'a'.repeat(64)}`, platform: 'linux/amd64', version: '1.2.3', revision: 'b'.repeat(40), dataFormat: 2 } };
    const plan = jest.fn(async () => ({ ok: true, planHash: 'c'.repeat(64) })); deps.createImageDeployment.mockReturnValue({ plan });
    const target = file('request', request);
    expect((await runDelivery(['deploy', 'plan', '--request', target], deps)).exitCode).toBe(0);
    expect(plan).toHaveBeenCalledWith(request);
    deps.createImageDeployment.mockClear();
    fs.writeFileSync(target, JSON.stringify({ ...request, target: { ...request.target, executable: 'SECRET' } }));
    expect((await runDelivery(['deploy', 'plan', '--request', target], deps)).exitCode).toBe(2);
    expect(deps.createImageDeployment).not.toHaveBeenCalled();
  });
  it('rejects extra nested acknowledgment and approval keys before factory execution', async () => {
    const plan = file('plan', { stateDir: dir, planHash: 'a'.repeat(64) });
    const approval = file('approval', { approvalId: 'b'.repeat(64), command: 'SECRET' });
    expect((await runDelivery(['deploy', 'apply', '--plan', plan, '--approval', approval], deps)).exitCode).toBe(2);
    const ack = file('ack', { scope: 'image-only-app', owner: { name: 'owner', attested: true, exec: 'SECRET' }, reviewer: { name: 'reviewer', attested: true } });
    expect((await runDelivery(['deploy', 'approve', '--plan', plan, '--owner-ack', ack], deps)).exitCode).toBe(2);
    expect(deps.createImageDeployment).not.toHaveBeenCalled();
  });

  it('early diagnostics emit fixed action and inputIssue enums without leaking paths or modes', async () => {
    // Missing required flag
    const resFlag = await runDelivery(['setup', '--cwd', dir], deps);
    expect(resFlag).toMatchObject({
      exitCode: 2,
      result: { ok: false, code: 'DELIVERY_INVALID_INPUT', action: 'setup', inputIssue: 'flag' }
    });
    expect(JSON.stringify(resFlag)).not.toContain(dir);

    // Unsafe permissions on private input
    const badPin = file('bad-pin', pin);
    fs.chmodSync(badPin, 0o666);
    const resFile = await runDelivery(['source', 'push', '--pin', badPin], deps);
    expect(resFile).toMatchObject({
      exitCode: 2,
      result: { ok: false, code: 'DELIVERY_INVALID_INPUT', action: 'source push', inputIssue: 'file' }
    });
    expect(JSON.stringify(resFile)).not.toContain(badPin);
    expect(JSON.stringify(resFile)).not.toContain('0666');

    // Unknown command
    const resUnknown = await runDelivery(['nonexistent-command'], deps);
    expect(resUnknown).toMatchObject({
      exitCode: 2,
      result: { ok: false, code: 'DELIVERY_INVALID_INPUT', action: 'unknown', inputIssue: 'action' }
    });
  });

  it('setup projects truthful provisioning outcome, hooksReady and doctorReady', async () => {
    deps.setup.mockReturnValue({
      ok: true,
      provisioned: true,
      hooksReady: 'ready',
      doctorReady: 'ready'
    });
    const archive = file('node.tar.xz', 'archive-fixture', true);
    const result = await runDelivery(['setup', '--cwd', dir, '--node-distribution', archive], deps);
    expect(result).toEqual({
      exitCode: 0,
      result: {
        ok: true,
        provisioned: true,
        hooksReady: 'ready',
        doctorReady: 'ready'
      }
    });
  });

  it('normalizes EXACT DESIGN_REVIEWED=1 into reviewAssertions carried into source factory', async () => {
    const ack = { repo: pin.repo, head: pin.head, tree: pin.tree, base: pin.base, baseOid: pin.baseOid, owner: 'owner', acknowledged: true, requiredChecks: [] };
    const push = jest.fn(async () => ({ ok: true, pushed: true }));
    deps.createSourceDelivery.mockReturnValue({ push });
    const result = await runDelivery(['source', 'push', '--pin', file('pin', pin)], {
      ...deps,
      env: { DESIGN_REVIEWED: '1' }
    });
    expect(result.exitCode).toBe(0);
    expect(deps.createSourceDelivery).toHaveBeenCalledWith(expect.objectContaining({
      reviewAssertions: { designReviewed: true }
    }));
  });

  it('dispatches gate status and maps safe result', async () => {
    deps.gateStatus = jest.fn(async () => ({
      run: { runId: 'run-1', phase: 'terminal', status: 'passed' },
      lastPhase: 'terminal',
      terminal: true,
      ownerLiveness: 'alive',
      cleanupUnknown: false
    }));
    const res = await runDelivery(['gate', 'status', '--cwd', dir], deps);
    expect(res.exitCode).toBe(0);
    expect(res.result).toMatchObject({
      ok: true,
      authority: false,
      readOnly: true,
      lastPhase: 'terminal',
      terminal: true
    });
    expect(deps.gateStatus).toHaveBeenCalledWith({ cwd: dir });
  });

  it('dispatches deploy readiness and exits 0 when no blockers, 1 when blockers exist', async () => {
    const req = {
      installation: dir,
      stateDir: dir,
      context: 'default',
      projectName: 'terrarium',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      healthUrl: 'http://127.0.0.1/api/version',
      target: {
        ref: 'ghcr.io/owner/repo@sha256:' + 'a'.repeat(64),
        platform: 'linux/amd64',
        version: '1.0.0',
        revision: 'b'.repeat(40),
        dataFormat: 2
      }
    };
    const reqFile = file('request.json', req);
    deps.checkDeployReadiness = jest.fn(async () => ({
      ready: false,
      blockers: [],
      unknown: [],
      components: {},
      limitations: []
    }));
    const resClear = await runDelivery(['deploy', 'readiness', '--request', reqFile, '--cwd', dir], deps);
    expect(resClear.exitCode).toBe(0);
    expect(resClear.result).toMatchObject({ ok: true, assessmentComplete: true, ready: false, blockerCount: 0 });

    deps.checkDeployReadiness.mockResolvedValueOnce({
      ready: false,
      blockers: [{ component: 'files', reason: 'ENV_MISSING', action: 'PROVIDE_REGULAR_ENV_FILE' }],
      unknown: [],
      components: {},
      limitations: []
    });
    const resBlocked = await runDelivery(['deploy', 'readiness', '--request', reqFile, '--cwd', dir], deps);
    expect(resBlocked.exitCode).toBe(1);
    expect(resBlocked.result).toMatchObject({ ok: true, assessmentComplete: true, blockerCount: 1 });
  });

  it('injects safe collector via deps and carries observations to checkDeployReadiness', async () => {
    const req = {
      installation: dir,
      stateDir: dir,
      context: 'custom-ctx',
      projectName: 'custom-proj',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      healthUrl: 'http://127.0.0.1/api/version',
      target: {
        ref: 'ghcr.io/owner/repo@sha256:' + 'a'.repeat(64),
        platform: 'linux/amd64',
        version: '1.0.0',
        revision: 'b'.repeat(40),
        dataFormat: 2
      }
    };
    const reqFile = file('request-custom.json', req);
    const mockObservations = {
      observedTz: 'UTC',
      composePluginPath: '/usr/libexec/docker/cli-plugins/docker-compose',
      buildxPluginPath: null,
      limitations: ['test-limitation']
    };
    deps.collectDeployReadinessObservations = jest.fn(async () => mockObservations);
    deps.checkDeployReadiness = jest.fn(async () => ({
      ready: false,
      blockers: [],
      unknown: [],
      components: {},
      limitations: []
    }));

    const res = await runDelivery(['deploy', 'readiness', '--request', reqFile, '--cwd', dir], deps);
    expect(res.exitCode).toBe(0);
    expect(deps.collectDeployReadinessObservations).toHaveBeenCalledWith({
      request: expect.objectContaining({
        context: 'custom-ctx',
        projectName: 'custom-proj',
        installation: dir,
        stateDir: dir
      }),
      home: deps.home,
      fsImpl: deps.fs,
      runImpl: deps.run
    });
    expect(deps.checkDeployReadiness).toHaveBeenCalledWith({
      installation: dir,
      stateDir: dir,
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      runtimeObservations: mockObservations
    });
  });

  it('review-package derives accepted identity from fresh source inspection and projects no private paths', async () => {
    const message = file('terminal-message.json', '{}', true);
    const pinFile = file('review-pin.json', pin);
    const identities = { reviewerIdentity: 'reviewer', reviewerSession: 'review-session', operatorIdentity: 'operator',
      operatorSession: 'operator-session', authorIdentity: 'author', authorSession: 'author-session' };
    const identitiesFile = file('identities.json', identities);
    const workspace = path.join(dir, 'review-workspace');
    const acceptance = { candidateTree: pin.tree, comparisonBase: pin.baseOid, fingerprint: 'd'.repeat(64), runId: 'fresh-run' };
    const inspect = jest.fn(async () => ({ ok: true, pin, acceptance }));
    deps.createSourceDelivery.mockReturnValue({ inspect });
    const privatePath = '/private/review-artifact.json';
    deps.packageReview = jest.fn(() => ({ ok: true, artifactPath: privatePath, descriptorPath: privatePath,
      provenancePath: privatePath, report: 'RAW PRIVATE REVIEW', artifactSha256: 'a'.repeat(64),
      originalTextHash: 'b'.repeat(64), reviewerIdentity: identities.reviewerIdentity,
      reviewerSession: identities.reviewerSession, messageId: 'review-message' }));

    const result = await runDelivery(['artifact', 'review-package', '--cwd', dir, '--workspace', workspace,
      '--message', message, '--pin', pinFile, '--identities', identitiesFile], deps);

    expect(result.exitCode).toBe(0);
    expect(inspect).toHaveBeenCalledWith({ base: pin.base, repo: pin.repo });
    expect(deps.packageReview).toHaveBeenCalledWith(expect.objectContaining({
      workspace, terminalMessageFile: message, pin, identities,
      accepted: { fingerprint: acceptance.fingerprint, runId: acceptance.runId }
    }));
    expect(JSON.stringify(result)).not.toContain(privatePath);
    expect(JSON.stringify(result)).not.toContain('RAW PRIVATE REVIEW');
    deps.packageReview.mockImplementation(() => { throw Object.assign(new Error('PRIVATE_CLEANUP_SENTINEL'), { cleanupUnknown: true }); });
    const refused = await runDelivery(['artifact', 'review-package', '--cwd', dir, '--workspace', path.join(dir, 'uncertain-workspace'),
      '--message', message, '--pin', pinFile, '--identities', identitiesFile], deps);
    expect(refused).toMatchObject({ exitCode: 1, result: { ok: false, cleanupUnknown: true } });
    expect(JSON.stringify(refused)).not.toContain('PRIVATE_CLEANUP_SENTINEL');
  });

  it('refuses review-package when inspection acceptance is unknown or the pin moved', async () => {
    const message = file('terminal-message-unknown.json', '{}', true);
    const pinFile = file('review-pin-unknown.json', pin);
    const identitiesFile = file('identities-unknown.json', { reviewerIdentity: 'reviewer', reviewerSession: 'review-session',
      operatorIdentity: 'operator', operatorSession: 'operator-session', authorIdentity: 'author', authorSession: 'author-session' });
    const inspect = jest.fn(async () => ({ ok: true, pin, acceptance: { reusable: false } }));
    deps.createSourceDelivery.mockReturnValue({ inspect });
    deps.packageReview = jest.fn();
    const result = await runDelivery(['artifact', 'review-package', '--cwd', dir, '--workspace', path.join(dir, 'ws'),
      '--message', message, '--pin', pinFile, '--identities', identitiesFile], deps);
    expect(result.exitCode).toBe(1);
    expect(deps.packageReview).not.toHaveBeenCalled();
  });

  it('rejects unknown release-preview request fields before remote or preview factories', async () => {
    const request = file('release-preview-invalid.json', { version: '1.2.3', revision: 'a'.repeat(40), secret: 'nope' });
    const preview = jest.fn();
    const remoteFactory = jest.fn();
    const result = await runDelivery(['release', 'preview', '--cwd', dir, '--request', request], {
      ...deps, previewRelease: preview, createReadonlyRemote: remoteFactory
    });
    expect(result.exitCode).toBe(2);
    expect(preview).not.toHaveBeenCalled();
    expect(remoteFactory).not.toHaveBeenCalled();
  });

  it('release preview composes read-only remote evidence and returns bounded public state', async () => {
    const request = { version: '1.2.3', revision: 'd'.repeat(40), healthUrl: 'https://private.example/api/version' };
    const requestFile = file('release-preview.json', request);
    const remote = jest.fn(async () => ({ object: { sha: 'd'.repeat(40) } }));
    deps.createReadonlyRemote = jest.fn(() => remote);
    deps.previewRelease = jest.fn(async ({ version, revision, healthUrl, remote: remoteFn }) => {
      expect(remoteFn).toBe(remote);
      return { ok: true, version, revision, healthUrl, remoteSource: { repository: 'owner/repo', branch: 'master',
        head: revision, containsRevision: true, rawPath: '/private/source' },
      localTracking: { ref: 'refs/remotes/origin/master', head: revision, fresh: true }, liveTarget: null,
      versionAvailability: { ledger: 'available', gitTag: { local: 'available', remote: 'unassessed' },
        gitTagLocal: 'available', gitTagRemote: 'unassessed', registry: 'unassessed' },
      observedActivity: 'none-observed', comprehensiveActivityAuthority: 'unknown', nextAction: 'inspect-blockers' };
    });
    const result = await runDelivery(['release', 'preview', '--request', requestFile, '--cwd', dir], deps);
    expect(result.exitCode).toBe(0);
    expect(deps.createReadonlyRemote).toHaveBeenCalledWith({ cwd: dir });
    expect(deps.previewRelease).toHaveBeenCalledWith({ cwd: dir, ...request, remote });
    expect(result.result).toMatchObject({ ok: true, readOnly: true, authority: false,
      publicationAuthorization: false, deploymentAuthorization: false, nextAction: 'inspect-blockers' });
    expect(JSON.stringify(result)).not.toContain('private.example');
    expect(JSON.stringify(result)).not.toContain('/private/');
  });

  it.each(['Delivery title\n', 'Delivery title\r\n'])('normalizes one trailing title newline and preserves PR body bytes (%j)', async title => {
    const titleFile = file('pr-title.txt', title, true);
    const body = 'Reviewed implementation. Keep the issue open.';
    const bodyFile = file('pr-body.txt', body, true);
    const pinFile = file('pr-pin.json', pin);
    const pr = jest.fn(async input => ({ ok: true, number: 12, created: true, pin: input.pin }));
    deps.createSourceDelivery.mockReturnValue({ pr });
    const result = await runDelivery(['source', 'pr', '--cwd', dir, '--pin', pinFile, '--title-file', titleFile,
      '--body-file', bodyFile], deps);
    expect(result.exitCode).toBe(0);
    expect(pr).toHaveBeenCalledWith(expect.objectContaining({ title: 'Delivery title', body }));
  });

  it('rejects negated GitHub closing keywords before creating a source factory', async () => {
    const titleFile = file('negated-pr-title.txt', 'Delivery title', true);
    const bodyFile = file('negated-pr-body.txt', 'Do not close #983 because the issue must remain open.', true);
    const pinFile = file('negated-pr-pin.json', pin);
    const result = await runDelivery(['source', 'pr', '--cwd', dir, '--pin', pinFile, '--title-file', titleFile,
      '--body-file', bodyFile], deps);
    expect(result.exitCode).toBe(2);
    expect(deps.createSourceDelivery).not.toHaveBeenCalled();
  });

  it('passes explicit validated issue disposition without rewriting body text', async () => {
    const titleFile = file('authorized-pr-title.txt', 'Delivery', true);
    const body = 'Fixes #17, as authorized.\n';
    const bodyFile = file('authorized-pr-body.txt', body, true);
    const pinFile = file('authorized-pr-pin.json', pin);
    const issueDisposition = { close: ['17'], keepOpen: [] };
    const dispositionFile = file('issue-disposition.json', issueDisposition);
    const pr = jest.fn(async () => ({ ok: true, number: 17, created: true, pin }));
    deps.createSourceDelivery.mockReturnValue({ pr });
    const result = await runDelivery(['source', 'pr', '--cwd', dir, '--pin', pinFile, '--title-file', titleFile,
      '--body-file', bodyFile, '--issue-disposition', dispositionFile], deps);
    expect(result.exitCode).toBe(0);
    expect(pr).toHaveBeenCalledWith(expect.objectContaining({ title: 'Delivery', body, issueDisposition }));
  });

  it('passes only an explicit 64-hex admin evidence selector through source inspection', async () => {
    const adminEvidence = 'a'.repeat(64);
    const inspect = jest.fn(async () => ({ ok: true, pin, acceptance: { runId: '01234567-89ab-4cde-8f01-23456789abcd',
      fingerprint: 'b'.repeat(64), candidateTree: pin.tree, comparisonBase: pin.baseOid,
      policy: 'release-reservation-v1', receiptId: adminEvidence } }));
    deps.createSourceDelivery.mockReturnValue({ inspect });
    const result = await runDelivery(['source', 'inspect', '--cwd', dir, '--admin-evidence', adminEvidence], deps);
    expect(result.exitCode).toBe(0);
    expect(inspect).toHaveBeenCalledWith({ adminEvidence });
    expect(result.result.acceptance).toEqual({ runId: '01234567-89ab-4cde-8f01-23456789abcd',
      fingerprint: 'b'.repeat(64), candidateTree: pin.tree, comparisonBase: pin.baseOid,
      policy: 'release-reservation-v1', receiptId: adminEvidence });
  });

  it('rejects invalid explicit admin evidence before constructing source services', async () => {
    const result = await runDelivery(['source', 'inspect', '--cwd', dir, '--admin-evidence', 'not-an-id'], deps);
    expect(result.exitCode).toBe(2);
    expect(deps.createSourceDelivery).not.toHaveBeenCalled();
  });

  it('admin anchor export composes a repository-bound read-only adapter and projects no paths', async () => {
    const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve', report: 'Independent review.',
      repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid, fingerprint: 'd'.repeat(64), runId: 'review-run',
      reviewerIdentity: 'reviewer', reviewerSession: 'review-session', operatorIdentity: 'operator', operatorSession: 'operator-session',
      authorIdentity: 'author', authorSession: 'author-session' };
    const artifactRaw = JSON.stringify(artifact);
    const artifactPath = file('anchor-review-artifact.json', artifactRaw, true);
    const localReview = file('anchor-local-review.json', { artifactPath,
      artifactSha256: require('crypto').createHash('sha256').update(artifactRaw).digest('hex'), reviewerIdentity: 'reviewer',
      reviewerSession: 'review-session', operatorSession: 'operator-session', authorSession: 'author-session' });
    const inspect = jest.fn(async () => ({ ok: true, pin }));
    const remote = jest.fn();
    deps.createSourceDelivery.mockReturnValue({ inspect });
    deps.createReadonlyRemote = jest.fn(() => remote);
    deps.exportAnchor = jest.fn(async () => ({ anchorId: 'a'.repeat(64), authority: false,
      output: '/private/anchor.json', rawAnchor: 'SECRET' }));
    const output = path.join(dir, 'anchor-export.json');
    const result = await runDelivery(['admin', 'anchor-export', '--cwd', dir, '--operation-id', '1'.repeat(32),
      '--local-review', localReview, '--output', output], deps);
    expect(result).toEqual({ exitCode: 0, result: { ok: true, readOnly: false, authority: false, anchorId: 'a'.repeat(64) } });
    expect(inspect).not.toHaveBeenCalled();
    expect(deps.createReadonlyRemote).toHaveBeenCalledWith({ cwd: dir, repository: pin.repo, allowHistorical: true, signal: undefined });
    expect(deps.exportAnchor).toHaveBeenCalledWith(expect.objectContaining({ cwd: dir, mergeOperationId: '1'.repeat(32),
      review: expect.objectContaining({ artifactPath, reviewerIdentity: 'reviewer' }), output, readRemote: remote }));
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('projects only the bounded missing immutable-object prerequisite for anchor export', async () => {
    deps.createSourceDelivery.mockReturnValue({ inspect: jest.fn(async () => ({ ok: true, pin })) });
    deps.createReadonlyRemote = jest.fn(() => jest.fn());
    deps.exportAnchor = jest.fn(async () => {
      throw Object.assign(new Error('PRIVATE missing object at /private/git/objects'), {
        code: 'ADMIN_ANCHOR_IMMUTABLE_OBJECT_UNAVAILABLE'
      });
    });
    const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
      report: 'Independent review.', repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid,
      fingerprint: 'd'.repeat(64), runId: 'review-run', reviewerIdentity: 'reviewer', reviewerSession: 'review-session',
      operatorIdentity: 'operator', operatorSession: 'operator-session', authorIdentity: 'author', authorSession: 'author-session' };
    const artifactRaw = JSON.stringify(artifact);
    const artifactPath = file('missing-anchor-review-artifact.json', artifactRaw, true);
    const localReview = file('missing-anchor-review.json', { artifactPath,
      artifactSha256: require('crypto').createHash('sha256').update(artifactRaw).digest('hex'),
      reviewerIdentity: 'reviewer', reviewerSession: 'review-session', operatorSession: 'operator-session', authorSession: 'author-session' });
    const output = path.join(dir, 'missing-anchor.json');
    const result = await runDelivery(['admin', 'anchor-export', '--cwd', dir, '--operation-id', '1'.repeat(32),
      '--local-review', localReview, '--output', output], deps);
    expect(result).toEqual({ exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED',
      readOnly: false, authority: false, prerequisite: {
        category: 'immutable-object-unavailable', action: 'make-verified-object-available-locally'
      } } });
    expect(fs.existsSync(output)).toBe(false);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(JSON.stringify(result)).not.toContain('/private/');
  });

  it('admin anchor import and supervised validation dispatch only validated private/bounded inputs', async () => {
    const importFile = file('registered-anchor.json', '{}', true);
    deps.importAnchor = jest.fn(async () => ({ anchorId: 'b'.repeat(64), authority: false, path: '/private/anchor' }));
    const imported = await runDelivery(['admin', 'anchor-import', '--cwd', dir, '--input', importFile], deps);
    expect(imported).toEqual({ exitCode: 0, result: { ok: true, readOnly: true, authority: false, anchorId: 'b'.repeat(64) } });
    expect(deps.importAnchor).toHaveBeenCalledWith({ cwd: dir, input: importFile });

    deps.adminValidate = jest.fn(async options => ({ ok: false, error: 'PRIVATE VALIDATION REPORT', path: '/private/report' }));
    const rejected = await runDelivery(['admin', 'validate', '--cwd', dir, '--class', 'release-reservation-v1',
      '--anchor', 'c'.repeat(64), '--scratch-parent', dir], deps);
    expect(rejected.exitCode).toBe(1);
    expect(deps.adminValidate).toHaveBeenCalledWith({ cwd: dir, acceptanceClass: 'release-reservation-v1',
      anchorId: 'c'.repeat(64), scratchParent: dir }, expect.objectContaining({ env: {} }));
    expect(JSON.stringify(rejected)).not.toContain('PRIVATE');
    expect(JSON.stringify(rejected)).not.toContain('/private/');
  });

  it('checkout prepare is explicit and projects bounded readiness without invoking doctor', async () => {
    deps.prepareCheckout = jest.fn(async () => ({ ok: true, hooks: { status: 'ready', hooksPath: '/private/path', verified: true },
      dependencies: { status: 'missing', localNodeModules: false, action: '/private/path' } }));
    const result = await runDelivery(['checkout', 'prepare', '--cwd', dir], deps);
    expect(result).toEqual({ exitCode: 0, result: { ok: true, readOnly: false, authority: false,
      hooks: { status: 'ready', verified: true },
      dependencies: { status: 'missing', localNodeModules: false } } });
    expect(deps.prepareCheckout).toHaveBeenCalledWith({ cwd: dir });
    expect(deps.inspectDoctor).not.toHaveBeenCalled();
  });

  it('checkout prepare exposes only allowlisted hook refusal and truthful mutation uncertainty', async () => {
    deps.prepareCheckout = jest.fn(async () => { throw Object.assign(new Error('SECRET /private/hooks'),
      { code: 'HOOK_WIRING_INVALID', preparationState: 'partial-or-uncertain' }); });
    const result = await runDelivery(['checkout', 'prepare', '--cwd', dir], deps);
    expect(result).toEqual({ exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: false,
      authority: false, error: { category: 'local-state', code: 'HOOK_WIRING_INVALID' },
      preparationState: 'partial-or-uncertain' } });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(JSON.stringify(result)).not.toContain('/private/');
  });

  it('stdoutsecretfailure sanitized publicCLI: output never leaks raw stderr, private paths, or secrets', async () => {
    const req = {
      installation: dir,
      stateDir: dir,
      context: 'default',
      projectName: 'terrarium',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      healthUrl: 'http://127.0.0.1/api/version',
      target: {
        ref: 'ghcr.io/owner/repo@sha256:' + 'a'.repeat(64),
        platform: 'linux/amd64',
        version: '1.0.0',
        revision: 'b'.repeat(40),
        dataFormat: 2
      }
    };
    const reqFile = file('request-secret.json', req);
    const secretToken = 'ghp_SUPER_SECRET_TOKEN_DO_NOT_LEAK_99999';
    const privateSecretPath = '/home/supersecret/user/.docker/config.json';
    const secretStderr = 'fatal error: failed with ' + secretToken + ' at ' + privateSecretPath;

    // Simulate collector failure where internal error had secret data
    deps.collectDeployReadinessObservations = jest.fn(async () => {
      // Internal failure caught and returning unknown/clean observations
      return {
        observedTz: null,
        composePluginPath: null,
        buildxPluginPath: null,
        limitations: ['closed-read-only-docker-command-allowlist']
      };
    });

    deps.checkDeployReadiness = jest.fn(async () => ({
      ready: false,
      authority: false,
      readOnly: true,
      blockers: [{
        component: 'files',
        reason: 'ENV_FILE_MISSING',
        action: 'PROVIDE_REGULAR_ENV_FILE'
      }],
      unknown: [{
        component: 'runtimeTzEnvelope',
        reason: 'TZ_OBSERVATION_MISSING'
      }],
      components: {
        files: { status: 'blocked' },
        runtimeTzEnvelope: { status: 'unknown' }
      },
      limitations: ['closed-read-only-docker-command-allowlist']
    }));

    const res = await runDelivery(['deploy', 'readiness', '--request', reqFile, '--cwd', dir], deps);
    expect(res.exitCode).toBe(1);
    const serialized = JSON.stringify(res.result);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain(privateSecretPath);
    expect(serialized).not.toContain(secretStderr);
    expect(res.result.stderr).toBeUndefined();
    expect(res.result.rawStderr).toBeUndefined();
    expect(res.result.runtimeObservations).toBeUndefined();
  });

  it('dispatches change impact with base and commit refs', async () => {
    deps.analyzeChangeImpact = jest.fn(async () => ({
      base: 'a'.repeat(40),
      commit: 'b'.repeat(40),
      changedFiles: [],
      impactedCategories: [],
      requiresFullGate: true,
      waivesFullGate: false,
      needsReview: false
    }));
    const res = await runDelivery(['change', 'impact', '--base', 'master', '--commit', 'feature', '--cwd', dir], deps);
    expect(res.exitCode).toBe(0);
    expect(res.result).toMatchObject({ ok: true, authority: false, readOnly: true, base: 'a'.repeat(40) });
    expect(deps.analyzeChangeImpact).toHaveBeenCalledWith({ cwd: dir, base: 'master', commit: 'feature' });
  });

  it('dispatches artifact scaffold with workspace path', async () => {
    const ws = path.join(dir, 'scaffold-ws');
    deps.scaffoldWorkspaceArtifacts = jest.fn(async () => ({
      workspaceDir: ws,
      files: [path.join(ws, 'deploy-request.template.json')],
      preserved: []
    }));
    const res = await runDelivery(['artifact', 'scaffold', '--workspace', ws, '--cwd', dir], deps);
    expect(res.exitCode).toBe(0);
    expect(res.result).toMatchObject({
      ok: true,
      status: 'completed',
      counts: { written: 1, preserved: 0, total: 1 },
      artifacts: ['deploy-request.template.json']
    });
    expect(deps.scaffoldWorkspaceArtifacts).toHaveBeenCalledWith({
      workspaceDir: ws,
      deployRequest: null,
      deployBinding: null
    });
  });
});
