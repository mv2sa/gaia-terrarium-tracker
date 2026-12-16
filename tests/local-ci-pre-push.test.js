'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { parseUpdates, runPrePush } = require('../scripts/local-ci/pre-push');
const { captureCandidate } = require('../scripts/local-ci/candidate-inputs');
const { ensureFullGate } = require('../scripts/local-ci/full-gate');
const { runCommitChecks } = require('../scripts/local-ci/commit-checks');
const { renderProjectTable } = require('../scripts/check-project-docs');
const { checkPushContexts } = require('../scripts/local-ci/push-context-checks');

  const zero = '0'.repeat(40);
  const identity = {
  ...process.env, GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
  };

describe('pre-push outgoing candidate binding (real Git objects)', () => {
  let cwd, head, tree, options, gate, context;
  const git = (...args) => execFileSync('git', args, { cwd, env: identity, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const update = (oid = head, ref = 'refs/heads/topic') => `${ref} ${oid} ${ref} ${zero}\n`;
  const capture = opts => captureCandidate({ ...opts, toolchain: () => ({ digest: 'tools', browserRoot: '/unused' }), dependencies: () => 'deps' });
  const leasePath = () => path.join(os.tmpdir(), `${path.basename(cwd)}-local-ci-heavy-run-lease`);
  const resourceOptions = () => ({ leasePath: leasePath(), resourceObservers: {
    capacity: target => {
      const space = fs.statfsSync(target);
      return { disk: { freeBytes: space.bavail * space.bsize }, inodes: { freeInodes: space.favail ?? space.ffree } };
    },
    storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
    quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
    admission: () => ({ status: 'clear' }),
    processObserver: () => ({ status: 'clear' })
  } });
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ci-push-'));
    git('init', '-q');
    fs.writeFileSync(path.join(cwd, 'source.js'), 'module.exports = 1;\n');
    git('add', 'source.js');
    tree = git('write-tree');
    head = git('commit-tree', tree, '-m', 'fixture');
    git('update-ref', 'HEAD', head);
    git('update-ref', 'refs/remotes/origin/master', head);
    gate = jest.fn(async () => ({ success: true, candidateTree: tree, reused: false }));
    context = jest.fn(() => ({ ok: true }));
    options = { cwd, input: update(), captureCandidateImpl: capture, contextChecksImpl: context, ensureFullGateImpl: gate };
  });
  afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(leasePath(), { recursive: true, force: true }); });

  it('parses stdin ref updates, not remote arguments or HEAD assumptions', () => {
    expect(parseUpdates(update())).toEqual([{ localRef: 'refs/heads/topic', localOid: head, remoteRef: 'refs/heads/topic', remoteOid: zero }]);
  });
  it.each(['', 'bad', `refs/heads/a nope refs/heads/a ${zero}`, `a ${zero} b ${zero} extra`])('fails closed on malformed/empty input %j', async input => {
    await expect(runPrePush({ ...options, input })).rejects.toThrow(/ref update/);
    expect(gate).not.toHaveBeenCalled();
  });
  it('skips only deletion-only pushes, without context checks or candidate capture', async () => {
    const captureCandidateImpl = jest.fn();
    expect(await runPrePush({ ...options, input: update(zero), captureCandidateImpl })).toEqual({ ok: true, skipped: 'deletion-only' });
    expect(gate).not.toHaveBeenCalled();
    expect(context).not.toHaveBeenCalled();
    expect(captureCandidateImpl).not.toHaveBeenCalled();
  });

  describe('ordinary Git feature pushes', () => {
    let stages;
    beforeEach(() => {
      stages = jest.fn(async () => true);
      options = { ...options, featurePush: true, stages };
    });

    it('runs both diagnostics once after every outgoing context including a forced update', async () => {
      const old = git('commit-tree', tree, '-p', head, '-m', 'old remote tip');
      const input = update() + `HEAD ${head} refs/heads/forced ${old}\n`;
      expect(await runPrePush({ ...options, input })).toEqual({ ok: true, tree, diagnostic: 'structure-lint' });
      expect(context.mock.calls[0][0].contexts.map(item => item.base)).toEqual([head, old]);
      expect(stages).toHaveBeenCalledTimes(1);
      expect(stages).toHaveBeenCalledWith(expect.objectContaining({ comparisonBase: head }));
      expect(gate).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(cwd, '.git/ex02-full-gate'))).toBe(false);
    });

    it.each(['refs/heads/master', 'refs/tags/v1', 'refs/other/topic'])('escalates mixed destinations including %s', async ref => {
      await runPrePush({ ...options, input: update() + `refs/heads/topic ${head} ${ref} ${head}\n` });
      expect(gate).toHaveBeenCalledTimes(1);
      expect(stages).not.toHaveBeenCalled();
    });

    it('escalates a mixed tag deletion or supervised invocation', async () => {
      await runPrePush({ ...options, input: update() + `(delete) ${zero} refs/tags/v1 ${head}\n` });
      await runPrePush({ ...options, supervision: { run: run => run(), signal: new AbortController().signal } });
      expect(gate).toHaveBeenCalledTimes(2);
      expect(stages).not.toHaveBeenCalled();
    });

    it('refuses stage failures, interruption, source drift and tracking-base drift', async () => {
      stages.mockResolvedValueOnce(false);
      await expect(runPrePush(options)).rejects.toThrow(/lint/);
      const controller = new AbortController();
      stages.mockImplementationOnce(() => { controller.abort(); return true; });
      await expect(runPrePush({ ...options, signal: controller.signal })).rejects.toThrow(/interrupted/);
      stages.mockImplementationOnce(() => {
        git('update-ref', 'refs/remotes/origin/master', git('commit-tree', tree, '-m', 'new base'));
        return true;
      });
      await expect(runPrePush(options)).rejects.toThrow(/comparison base/);
      git('update-ref', 'refs/remotes/origin/master', head);
      stages.mockImplementationOnce(() => { fs.appendFileSync(path.join(cwd, 'source.js'), 'drift'); return true; });
      await expect(runPrePush(options)).rejects.toThrow(/Index and working/);
      expect(gate).not.toHaveBeenCalled();
    });

    it('uses the real Git hook entry and sanitized stage argv, while strict pushes need full acceptance', () => {
      const remote = path.join(cwd, '.git/remote.git');
      git('init', '--bare', remote);
      fs.mkdirSync(path.join(cwd, 'docs/projects'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'docs/projects/README.md'), `${renderProjectTable([])}\n`);
      fs.mkdirSync(path.join(cwd, 'scripts'));
      fs.writeFileSync(path.join(cwd, 'scripts/local-ci.js'), `
        if (process.argv.slice(2).join(' ') !== 'structure lint' ||
            process.env.LOCAL_CI_COMPARISON_BASE !== '${head}' ||
            process.env.npm_config_script_shell !== '/bin/sh' || process.env.GH_TOKEN) process.exit(1);
      `.trimEnd() + '\n');
      git('add', 'scripts', 'docs');
      git('commit', '-m', 'fixture runner');
      expect(git('diff', '--check', head, 'HEAD', '--')).toBe('');
      const hook = path.join(cwd, '.git/hooks/pre-push');
      fs.writeFileSync(hook, `#!/bin/sh\nexec "${process.execPath}" "${require.resolve('../scripts/local-ci/pre-push')}"\n`, { mode: 0o700 });
      const push = extra => spawnSync('git', ['push', remote, 'HEAD:refs/heads/topic'], {
        cwd, encoding: 'utf8', env: { ...identity, GH_TOKEN: 'must-not-leak', npm_config_script_shell: '/bin/false', ...extra }
      });
      expect(push({ GAIA_PRE_PUSH_STRICT: '1' }).status).toBe(1);
      const result = push({});
      expect({ status: result.status, error: result.status ? result.stderr : null }).toEqual({ status: 0, error: null });
      expect(git('ls-remote', remote, 'refs/heads/topic')).toBe(`${git('rev-parse', 'HEAD')}\trefs/heads/topic`);
    });
  });
  it('validates a mixed deletion/update and passes only cwd/force to the gate', async () => {
    const result = await runPrePush({ ...options, input: update(zero) + update() });
    expect(result.ok).toBe(true);
    expect(context).toHaveBeenCalledWith({ cwd, contexts: [{ commit: head, base: head, comparisonBase: head, remoteRef: 'refs/heads/topic' }] });
    expect(gate).toHaveBeenCalledWith({ cwd, force: false });
    expect(context.mock.invocationCallOrder[0]).toBeLessThan(gate.mock.invocationCallOrder[0]);
  });
  it('allows commit-metadata-only outgoing objects and multiple refs with the same tree', async () => {
    const other = git('commit-tree', tree, '-p', head, '-m', 'different metadata');
    expect(other).not.toBe(head);
    expect((await runPrePush({ ...options, input: update(other) + update(head, 'refs/heads/second') })).ok).toBe(true);
    expect(context).toHaveBeenCalledTimes(1);
  });
  it('validates an outgoing non-HEAD tree when it is the complete staged/working candidate', async () => {
    fs.writeFileSync(path.join(cwd, 'source.js'), 'module.exports = 2;\n');
    git('add', 'source.js');
    tree = git('write-tree');
    const other = git('commit-tree', tree, '-p', head, '-m', 'outgoing');
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect((await runPrePush({ ...options, input: update(other) })).tree).toBe(tree);
  });
  it('refuses outgoing non-HEAD content unlike the current candidate', async () => {
    fs.writeFileSync(path.join(cwd, 'source.js'), 'module.exports = 2;\n');
    git('add', 'source.js');
    await expect(runPrePush(options)).rejects.toThrow(/Outgoing tree/);
    expect(gate).not.toHaveBeenCalled();
  });
  it('refuses multiple distinct outgoing trees before invoking any gate', async () => {
    fs.writeFileSync(path.join(cwd, 'source.js'), 'module.exports = 2;\n');
    git('add', 'source.js');
    const other = git('commit-tree', git('write-tree'), '-p', head, '-m', 'other');
    await expect(runPrePush({ ...options, input: update() + update(other, 'refs/heads/other') })).rejects.toThrow(/Multiple distinct/);
    expect(context).not.toHaveBeenCalled();
  });
  it('peels annotated tags to commits', async () => {
    git('tag', '-a', 'v-fixture', head, '-m', 'annotated');
    expect((await runPrePush({ ...options, input: update(git('rev-parse', 'v-fixture'), 'refs/tags/v-fixture') })).ok).toBe(true);
  });
  it.each(['tree', 'blob'])('rejects unsupported %s outgoing objects', async kind => {
    const oid = kind === 'tree' ? tree : git('rev-parse', 'HEAD:source.js');
    await expect(runPrePush({ ...options, input: update(oid) })).rejects.toThrow(/Unsupported non-commit/);
    expect(gate).not.toHaveBeenCalled();
  });
  it.each(['dirty', 'partial', 'untracked'])('rejects %s inputs without modifying the user files', async kind => {
    const file = path.join(cwd, kind === 'untracked' ? 'extra.js' : 'source.js');
    if (kind === 'partial') {
      fs.writeFileSync(file, 'staged\n');
      git('add', 'source.js');
    }
    fs.writeFileSync(file, 'user edit\n');
    await expect(runPrePush(options)).rejects.toThrow(/Index and working|Untracked|Partial staging/);
    expect(fs.readFileSync(file, 'utf8')).toBe('user edit\n');
    expect(gate).not.toHaveBeenCalled();
  });
  it('does not carve a tracked .opencode/.gitignore user edit out of the candidate', async () => {
    fs.mkdirSync(path.join(cwd, '.opencode'));
    const file = path.join(cwd, '.opencode/.gitignore');
    fs.writeFileSync(file, 'generated/\n');
    git('add', '.opencode/.gitignore');
    tree = git('write-tree');
    const outgoing = git('commit-tree', tree, '-p', head, '-m', 'tracked tool ignore');
    fs.writeFileSync(file, 'generated/\nuser-local/\n');
    await expect(runPrePush({ ...options, input: update(outgoing) })).rejects.toThrow(/Index and working/);
    expect(fs.readFileSync(file, 'utf8')).toBe('generated/\nuser-local/\n');
    expect(gate).not.toHaveBeenCalled();
  });
  it('rejects failed fresh context checks even when the gate could reuse a receipt', async () => {
    context.mockReturnValue({ ok: false });
    await expect(runPrePush(options)).rejects.toThrow(/Fresh context/);
    expect(gate).not.toHaveBeenCalled();
  });
  it('runs fresh context checks before accepting a verified reusable receipt', async () => {
    gate.mockResolvedValue({ success: true, candidateTree: tree, reused: true });
    expect((await runPrePush(options)).gate.reused).toBe(true);
    expect(context).toHaveBeenCalledTimes(1);
    expect(context.mock.invocationCallOrder[0]).toBeLessThan(gate.mock.invocationCallOrder[0]);
  });
  it('rejects a dependency fingerprint change around a successful gate', async () => {
    const candidate = capture({ cwd });
    const captureCandidateImpl = jest.fn().mockReturnValueOnce(candidate).mockReturnValueOnce({ ...candidate, fingerprint: 'changed' });
    await expect(runPrePush({ ...options, captureCandidateImpl })).rejects.toThrow(/Candidate changed/);
  });
  it.each([undefined, {}, { success: false }, { success: true, candidateTree: 'wrong' }])('rejects non-success gate result %j', async result => {
    gate.mockResolvedValue(result);
    await expect(runPrePush(options)).rejects.toThrow(/verified success/);
  });
  it('rejects edits during delegated validation', async () => {
    gate.mockImplementation(() => {
      fs.writeFileSync(path.join(cwd, 'source.js'), 'racing edit\n');
      return { success: true, candidateTree: tree };
    });
    await expect(runPrePush(options)).rejects.toThrow(/Index and working/);
  });
  it('delegates a missing receipt to the full runner and fails closed on its failure', async () => {
    const run = jest.fn(() => [{ id: 'test', status: 'fail' }]);
    const store = { lock: () => () => {}, read: () => null, invalidate: jest.fn(), publish: jest.fn() };
    const ensureFullGateImpl = opts => ensureFullGate({ ...opts, ...resourceOptions(), capture, commands: ['test'], run,
      snapshot: () => ({ cwd, verify: () => {}, cleanup: () => {} }), storeFactory: () => store, getBootId: () => 'boot' });
    await expect(runPrePush({ ...options, ensureFullGateImpl })).rejects.toThrow(/verified success/);
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.publish).not.toHaveBeenCalled();
  });
  it('executable CLI reads Git stdin and fails closed without auth-environment bypass', () => {
    const script = path.join(__dirname, '../scripts/local-ci/pre-push.js');
    const invoke = input => spawnSync(process.execPath, [script, 'origin', 'unused-remote'], { cwd, input, encoding: 'utf8',
      env: { ...process.env, CI: '1', HUSKY: '0', SKIP_FULL_GATE: '1', DESIGN_REVIEWED: '1' } });
    expect(invoke(update(zero)).status).toBe(0);
    fs.writeFileSync(path.join(cwd, 'source.js'), 'dirty\n');
    const failed = invoke(update());
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('Pre-push gate failed');
  });

  describe('real post-commit context checks (no success mock)', () => {
    function save(files, { moveHead = true } = {}) {
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        fs.writeFileSync(path.join(cwd, file), text);
      }
      git('add', '.');
      tree = git('write-tree');
      const commit = git('commit-tree', tree, '-p', head, '-m', 'context candidate');
      if (moveHead) git('update-ref', 'HEAD', commit);
      return commit;
    }
    beforeEach(() => {
      head = save({ 'docs/projects/README.md': `${renderProjectTable([])}\n`,
        '.filesize-baseline.json': '{"files":{"source.js":10}}\n' });
      git('update-ref', 'refs/remotes/origin/master', head);
      options.contextChecksImpl = runCommitChecks;
    });
    it('rejects already committed whitespace with an empty staged diff', async () => {
      const commit = save({ 'source.js': 'bad whitespace  \n' });
      expect(git('diff', '--cached', '--name-only')).toBe('');
      await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it.each([true, false])('rejects outgoing design violations with moveHead=%s', async moveHead => {
      const commit = save({ 'public/bad.html': '<input style="padding: 2px">\n' }, { moveHead });
      if (moveHead) expect(git('diff', '--cached', '--name-only')).toBe('');
      else expect(git('rev-parse', 'HEAD')).toBe(head);
      await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it('requires fresh design review even after a clean commit', async () => {
      const commit = save({ 'public/example.css': '.example { color: red; }\n' });
      const previous = process.env.DESIGN_REVIEWED;
      delete process.env.DESIGN_REVIEWED;
      try {
        await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
        expect(gate).not.toHaveBeenCalled();
      } finally {
        if (previous !== undefined) process.env.DESIGN_REVIEWED = previous;
      }
    });
    it('rejects a committed baseline increase', async () => {
      const commit = save({ '.filesize-baseline.json': '{"files":{"source.js":11}}\n' });
      await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it('cannot turn real design checks into no-ops with a committed npm script-shell', async () => {
      const commit = save({ '.npmrc': 'script-shell=/bin/true\n', 'public/bad.html': '<input style="padding: 2px">\n' });
      await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it('validates outgoing tracker content as well as the project index', async () => {
      const commit = save({ 'docs/projects/project-invalid.md': 'invalid metadata\n' });
      await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it('checks outgoing project docs instead of assuming staged docs are current', async () => {
      const commit = save({ 'docs/projects/README.md': 'stale index\n' });
      await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it('accepts a valid non-HEAD outgoing commit after real context checks', async () => {
      const commit = save({ 'source.js': 'module.exports = 2;\n' }, { moveHead: false });
      expect((await runPrePush({ ...options, input: update(commit) })).ok).toBe(true);
      expect(gate).toHaveBeenCalledTimes(1);
    });
    it('checks each same-tree ref against its own history, not just the first ref', async () => {
      const stricter = save({ '.filesize-baseline.json': '{"files":{"source.js":9}}\n' });
      const commit = save({ '.filesize-baseline.json': '{"files":{"source.js":10}}\n' });
      const input = update(commit) + `refs/heads/second ${commit} refs/heads/second ${stricter}\n`;
      await expect(runPrePush({ ...options, input })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it('fails closed when a new ref has no origin/master comparison context', async () => {
      const commit = save({ 'source.js': 'module.exports = 2;\n' });
      git('update-ref', '-d', 'refs/remotes/origin/master');
      await expect(runPrePush({ ...options, input: update(commit) })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
    it('fails closed when the remote old commit is unavailable', async () => {
      const commit = save({ 'source.js': 'module.exports = 2;\n' });
      const input = `refs/heads/topic ${commit} refs/heads/topic ${'a'.repeat(40)}\n`;
      await expect(runPrePush({ ...options, input })).rejects.toThrow();
      expect(gate).not.toHaveBeenCalled();
    });
  });

  describe('in-process capture boundary reuse and mutation rejection', () => {
    it('custom gate returning verifiedCandidate does not authorize reuse and rejects working tree mutation', async () => {
      const initialCandidate = capture({ cwd });
      // Injected custom gate edits working tree, but forges/returns the old valid candidate
      const forgedGate = jest.fn(async () => {
        fs.writeFileSync(path.join(cwd, 'source.js'), 'tampered by gate\n');
        return {
          success: true,
          candidateTree: tree,
          fingerprint: initialCandidate.fingerprint,
          verifiedCandidate: initialCandidate
        };
      });
      await expect(runPrePush({
        ...options,
        captureCandidateImpl: capture,
        ensureFullGateImpl: forgedGate
      })).rejects.toThrow(/Index and working/);
      expect(forgedGate).toHaveBeenCalledTimes(1);
    });

    it('custom gate returning verifiedCandidate does not authorize reuse and rejects index/base mutation', async () => {
      const initialCandidate = capture({ cwd });
      const otherTree = git('write-tree');
      const otherCommit = git('commit-tree', otherTree, '-m', 'forged-remote-advance');
      const forgedGate = jest.fn(async () => {
        git('update-ref', 'refs/remotes/origin/master', otherCommit);
        return {
          success: true,
          candidateTree: tree,
          fingerprint: initialCandidate.fingerprint,
          verifiedCandidate: initialCandidate
        };
      });
      await expect(runPrePush({
        ...options,
        captureCandidateImpl: capture,
        ensureFullGateImpl: forgedGate
      })).rejects.toThrow(/Candidate changed during pre-push validation/);
      expect(forgedGate).toHaveBeenCalledTimes(1);
    });

    it('builtin defaultEnsureFullGate path uses validateCandidate callback and reuses in-process verified candidate with two total captures', async () => {
      const fullGate = require('../scripts/local-ci/full-gate');
      const candidateInputs = require('../scripts/local-ci/candidate-inputs');
      let captureCount = 0;
      const originalCapture = candidateInputs.captureCandidate;
      const captureSpy = jest.spyOn(candidateInputs, 'captureCandidate').mockImplementation((...args) => {
        captureCount++;
        return originalCapture({
          toolchain: () => ({ digest: 'tools', browserRoot: '/unused' }),
          dependencies: () => 'deps',
          ...args[0]
        });
      });
      const gateSpy = jest.spyOn(fullGate, 'ensureFullGate').mockImplementation(async opts => {
        const initial = candidateInputs.captureCandidate({ cwd: opts.cwd });
        if (opts.validateCandidate) await opts.validateCandidate(initial);
        const verified = candidateInputs.captureCandidate({ cwd: opts.cwd });
        return {
          success: true,
          candidateTree: tree,
          fingerprint: verified.fingerprint,
          verifiedCandidate: verified
        };
      });
      try {
        const result = await runPrePush({
          cwd,
          input: update(),
          contextChecksImpl: async () => ({ ok: true })
          // omit captureCandidateImpl and ensureFullGateImpl to exercise the builtin default path
        });
        expect(result.ok).toBe(true);
        expect(gateSpy).toHaveBeenCalledWith(expect.objectContaining({
          cwd,
          force: false,
          validateCandidate: expect.any(Function)
        }));
        // Two captures total in builtin flow (initial before validateCandidate, verifiedCandidate before return)
        expect(captureCount).toBe(2);
      } finally {
        captureSpy.mockRestore();
        gateSpy.mockRestore();
      }
    });

    it('builtin pre-push verifiedCandidate reuse invokes normal candidate capture and rejects mutation at/within final resolveToolset boundary', async () => {
      const fullGate = require('../scripts/local-ci/full-gate');
      const candidateInputs = require('../scripts/local-ci/candidate-inputs');
      const originalCapture = candidateInputs.captureCandidate;
      const validToolset = () => ({
        toolchainDigest: 'tools',
        dependencyDigest: 'deps',
        environment: candidateInputs.gateEnvironment({ PATH: '/usr/bin:/bin' })
      });
      const captureSpy = jest.spyOn(candidateInputs, 'captureCandidate').mockImplementation((...args) => {
        const options = args[0] || {};
        return originalCapture({
          resolveToolset: validToolset,
          ...options
        });
      });
      const gateSpy = jest.spyOn(fullGate, 'ensureFullGate').mockImplementation(async opts => {
        const mutatingToolset = () => {
          fs.writeFileSync(path.join(cwd, 'source.js'), 'mutated during resolveToolset\n');
          git('add', 'source.js');
          return validToolset();
        };
        const verified = candidateInputs.captureCandidate({
          cwd: opts.cwd,
          resolveToolset: mutatingToolset
        });
        return {
          success: true,
          candidateTree: verified.candidateTree,
          fingerprint: verified.fingerprint,
          verifiedCandidate: verified
        };
      });
      try {
        await expect(runPrePush({
          cwd,
          input: update(),
          contextChecksImpl: async () => ({ ok: true })
        })).rejects.toThrow(/Candidate source, index, HEAD, or comparison base changed during toolset resolution/);
        expect(gateSpy).toHaveBeenCalledTimes(1);
      } finally {
        captureSpy.mockRestore();
        gateSpy.mockRestore();
      }
    });

    it('rejects index mutation between pre-push start and gate', async () => {
      const initialCandidate = capture({ cwd });
      const contextMutateIndex = jest.fn(async () => {
        fs.writeFileSync(path.join(cwd, 'source.js'), 'module.exports = 3;\n');
        git('add', 'source.js');
        return { ok: true };
      });
      // Gate captures fresh state after context checks and returns its verified candidate
      const gateObservingMutated = jest.fn(async () => {
        const mutated = capture({ cwd });
        return { success: true, candidateTree: mutated.candidateTree, fingerprint: mutated.fingerprint, verifiedCandidate: mutated };
      });
      await expect(runPrePush({
        ...options,
        captureCandidateImpl: capture,
        contextChecksImpl: contextMutateIndex,
        ensureFullGateImpl: gateObservingMutated
      })).rejects.toThrow(/Full gate did not return verified success|Candidate changed/);
    });

    it('rejects working tree mutation between pre-push start and gate', async () => {
      const contextMutateWorking = jest.fn(async () => {
        fs.writeFileSync(path.join(cwd, 'source.js'), 'unstaged change\n');
        return { ok: true };
      });
      await expect(runPrePush({
        ...options,
        captureCandidateImpl: capture,
        contextChecksImpl: contextMutateWorking,
        ensureFullGateImpl: () => ensureFullGate({
          ...resourceOptions(), cwd, capture, snapshot: () => ({ cwd, verify: () => {}, cleanup: () => {} })
        })
      })).rejects.toThrow(/Index and working|Full gate did not return verified success/);
    });

    it('rejects comparison base mutation between pre-push start and gate', async () => {
      const otherTree = git('write-tree');
      const otherCommit = git('commit-tree', otherTree, '-m', 'remote-advance');
      const contextMutateBase = jest.fn(async () => {
        git('update-ref', 'refs/remotes/origin/master', otherCommit);
        return { ok: true };
      });
      const gateObservingBaseChange = jest.fn(async () => {
        const mutated = capture({ cwd });
        return { success: true, candidateTree: tree, fingerprint: mutated.fingerprint, verifiedCandidate: mutated };
      });
      await expect(runPrePush({
        ...options,
        captureCandidateImpl: capture,
        contextChecksImpl: contextMutateBase,
        ensureFullGateImpl: gateObservingBaseChange
      })).rejects.toThrow(/Candidate changed during pre-push validation/);
    });

    it('receipt cache hit still fresh validates candidate against disk and fails on mutation', async () => {
      const store = {
        locked: false,
        lock: () => () => {},
        read: jest.fn(),
        invalidate: jest.fn(),
        publish: jest.fn()
      };
      const candidate = capture({ cwd });
      store.read.mockReturnValue({
        version: 1, status: 'passed', runId: 'prior-run',
        fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree,
        sourceDigest: candidate.sourceDigest, policyDigest: candidate.policyDigest,
        dependencyDigest: candidate.dependencyDigest, toolchainDigest: candidate.toolchainDigest,
        environmentDigest: candidate.environmentDigest, comparisonBase: candidate.comparisonBase,
        startedAt: 1000, endedAt: 1200, bootId: 'boot',
        commands: [{ id: 'test', status: 'pass' }]
      });

      // Valid unchanged candidate reuses receipt and returns verifiedCandidate
      const reuseGate = opts => ensureFullGate({
        ...opts, ...resourceOptions(), capture, commands: ['test'], storeFactory: () => store, getBootId: () => 'boot', now: () => 1500,
        snapshot: () => ({ cwd, verify: () => {}, cleanup: () => {} })
      });
      const valid = await runPrePush({ ...options, ensureFullGateImpl: reuseGate });
      expect(valid.ok).toBe(true);
      expect(valid.gate.reused).toBe(true);

      // Mutated candidate on disk fails receipt verification despite cached receipt
      fs.writeFileSync(path.join(cwd, 'source.js'), 'mutated after receipt\n');
      await expect(runPrePush({ ...options, ensureFullGateImpl: reuseGate })).rejects.toThrow(/Index and working/);
    });
  });
});

describe('outgoing Git context blob reader', () => {
  let cwd;
  const gitIdentity = {
    GIT_AUTHOR_NAME: 'Marcos Santanna',
    GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'Marcos Santanna',
    GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
  };
  const gitEnv = () => ({
    PATH: process.env.PATH || '',
    HOME: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    ...gitIdentity
  });
  const fixtureGit = (directory, ...args) => execFileSync('git', args, {
    cwd: directory,
    env: gitEnv(),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim();
  const projectMetadata = {
    project: 'Synthetic Large Tracker',
    description: 'Synthetic fixture for committed Git blob reads.',
    status: 'active',
    current: 'Reader regression fixture',
    next: 'Remove only when reader changes',
    updated: '2026-11-16',
    fileName: 'project-synthetic-large.md'
  };
  const trackerContent = body => `---
project: "Synthetic Large Tracker"
description: "Synthetic fixture for committed Git blob reads."
status: active
current: "Reader regression fixture"
next: "Remove only when reader changes"
updated: "2026-11-16"
---
# Synthetic Large Tracker
${body}
`;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'outgoing-context-reader-'));
    fixtureGit(cwd, 'init', '-q');
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it('reads a >1 MiB valid tracker from the pinned non-HEAD commit, not HEAD or worktree', () => {
    const trackerPath = 'docs/projects/project-synthetic-large.md';
    fs.mkdirSync(path.dirname(path.join(cwd, trackerPath)), { recursive: true });
    fs.writeFileSync(path.join(cwd, trackerPath), trackerContent('base body'));
    fs.writeFileSync(path.join(cwd, 'docs/projects/README.md'),
      `Project index intro.\n${renderProjectTable([projectMetadata])}\n`);
    fixtureGit(cwd, 'add', '.');
    const baseTree = fixtureGit(cwd, 'write-tree');
    const base = fixtureGit(cwd, 'commit-tree', baseTree, '-m', 'base fixture');
    fixtureGit(cwd, 'update-ref', 'refs/heads/main', base);
    fixtureGit(cwd, 'symbolic-ref', 'HEAD', 'refs/heads/main');

    const largeTracker = trackerContent('x'.repeat(1024 * 1024 + 1));
    fs.writeFileSync(path.join(cwd, trackerPath), largeTracker);
    fixtureGit(cwd, 'add', trackerPath);
    const outgoingTree = fixtureGit(cwd, 'write-tree');
    const outgoing = fixtureGit(cwd, 'commit-tree', outgoingTree, '-p', base, '-m', 'large tracker');
    expect(Number(fixtureGit(cwd, 'cat-file', '-s', `${outgoing}:${trackerPath}`))).toBeGreaterThan(1024 * 1024);

    fs.writeFileSync(path.join(cwd, trackerPath), 'invalid worktree tracker\n');
    expect(fixtureGit(cwd, 'rev-parse', 'HEAD')).toBe(base);
    expect(checkPushContexts({
      cwd,
      contexts: [{ commit: outgoing, base, comparisonBase: base }],
      env: {},
      logger: { log() {}, error() {} }
    })).toEqual({ ok: true });
  });

  it('fails closed for invalid OIDs, Git failures, and bounded output overflow', () => {
    const validOid = 'a'.repeat(40);
    expect(() => checkPushContexts({
      cwd,
      contexts: [{ commit: 'invalid', base: validOid, comparisonBase: validOid }],
      env: {}
    })).toThrow('Push context requires pinned commit OIDs');

    expect(() => checkPushContexts({
      cwd,
      contexts: [{ commit: validOid, base: validOid, comparisonBase: validOid }],
      env: {}
    })).toThrow();

    const overflow = Object.assign(new Error('private captured output '.repeat(10000)), { code: 'ENOBUFS' });
    const execImpl = jest.fn(() => { throw overflow; });
    let boundedError;
    try {
      checkPushContexts({
        cwd,
        contexts: [{ commit: validOid, base: validOid, comparisonBase: validOid }],
        env: {},
        execImpl
      });
    } catch (error) {
      boundedError = error;
    }
    expect(execImpl.mock.calls[0][2].maxBuffer).toBe(16 * 1024 * 1024);
    expect(boundedError.message).toBe(
      `Outgoing Git cat-file output exceeds ${16 * 1024 * 1024} byte limit`
    );
    expect(boundedError.message).not.toContain('private captured output');
  });
});
