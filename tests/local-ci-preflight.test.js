'use strict';

const { runTier1Checks, runTier2Bootstrap, bootstrapCommandsForStages, describeTier1Failure, EXTERNAL_LINT_TOOLS } = require('../scripts/local-ci/preflight');

function readyBrowserResourceObservers() {
  return {
    capacity: jest.fn(() => ({ disk: { freeBytes: 16 * 1024 ** 3 }, inodes: { freeInodes: 100000 } })),
    storage: jest.fn(() => ({ status: 'available', performanceClass: 'solid-state' })),
    quota: jest.fn(() => ({ visibility: 'mount-options', status: 'within-limit' })),
    admission: jest.fn(() => ({ status: 'clear' }))
  };
}

describe('local-ci preflight', () => {
  describe('runTier1Checks — git history (structure stage only)', () => {
    it('warns on a shallow clone when structure is requested', () => {
      const execImpl = () => 'true\n';
      const { findings, ok } = runTier1Checks(['structure'], {
        execImpl,
        spawnImpl: () => ({ status: 0 }),
        existsSyncImpl: () => true,
        statSyncImpl: () => ({ mtimeMs: 1 })
      });
      expect(ok).toBe(true); // warn-only, never fails preflight
      expect(findings).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'warn', stage: 'structure' })]));
    });

    it('does not check git history at all when structure is not requested', () => {
      const execImpl = jest.fn(() => 'true\n');
      runTier1Checks(['lint'], { execImpl, spawnImpl: () => ({ status: 0 }), existsSyncImpl: () => true, statSyncImpl: () => ({ mtimeMs: 1 }) });
      expect(execImpl).not.toHaveBeenCalled();
    });

    it('warns (does not throw) if git itself fails to answer', () => {
      const execImpl = () => {
        throw new Error('not a git repo');
      };
      const { ok, findings } = runTier1Checks(['structure'], {
        execImpl,
        spawnImpl: () => ({ status: 0 }),
        existsSyncImpl: () => true,
        statSyncImpl: () => ({ mtimeMs: 1 })
      });
      expect(ok).toBe(true);
      expect(findings[0].level).toBe('warn');
    });
  });

  describe('runTier1Checks — node_modules freshness', () => {
    const baseDeps = { execImpl: () => 'false\n', spawnImpl: () => ({ status: 0 }) };

    it('errors when node_modules is missing for a node-needing stage', () => {
      const { ok, findings } = runTier1Checks(['lint'], { ...baseDeps, existsSyncImpl: () => false, statSyncImpl: () => ({ mtimeMs: 1 }) });
      expect(ok).toBe(false);
      expect(findings).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'error', stage: 'preflight', bootstrappable: true })]));
    });

    it('never requires node_modules for the python-only stage', () => {
      const { ok, findings } = runTier1Checks(['python'], { ...baseDeps, existsSyncImpl: () => false,
        statSyncImpl: () => ({ mtimeMs: 1 }), resourceObservers: readyBrowserResourceObservers() });
      expect(ok).toBe(true);
      expect(findings.filter(item => item.stage === 'preflight')).toEqual([]);
    });

    it('still refuses active resource admission for python-only without a dependency finding', () => {
      const resourceObservers = readyBrowserResourceObservers();
      resourceObservers.admission.mockReturnValue({ status: 'active' });
      const { ok, findings, resourceReadiness } = runTier1Checks(['python'], { ...baseDeps,
        existsSyncImpl: () => false, statSyncImpl: () => ({ mtimeMs: 1 }), resourceObservers });

      expect(ok).toBe(false);
      expect(resourceReadiness.admission.status).toBe('active');
      expect(findings).toEqual([expect.objectContaining({ level: 'error', stage: 'resources' })]);
      expect(findings.filter(item => item.stage === 'preflight')).toEqual([]);
    });

    it('warns when package-lock.json is newer than the node_modules marker', () => {
      const existsSyncImpl = () => true;
      const statSyncImpl = filePath => ({ mtimeMs: filePath.includes('package-lock.json') && !filePath.includes('node_modules') ? 200 : 100 });
      const { ok, findings } = runTier1Checks(['lint'], { ...baseDeps, existsSyncImpl, statSyncImpl });
      expect(ok).toBe(true); // stale is a warning, not a hard failure
      expect(findings).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'warn', stage: 'preflight' })]));
    });

    it('reports nothing when node_modules is present and at least as fresh as the lockfile', () => {
      const existsSyncImpl = () => true;
      const statSyncImpl = () => ({ mtimeMs: 100 });
      const { findings } = runTier1Checks(['lint'], { ...baseDeps, existsSyncImpl, statSyncImpl });
      expect(findings.filter(item => item.stage === 'preflight')).toEqual([]);
    });
  });

  it.each([
    [0o022, 0o600, []],
    [0o002, 0o664, ['umask 022', 'Husky bridge', 'delivery hook entry']],
    [0o077, 0o600, ['umask 022']]
  ])('reports Node permission failures before admission (mask %i, bridge mode %i)', (umask, mode, messages) => {
    const { ok, findings } = runTier1Checks(['node'], {
      umask,
      existsSyncImpl: () => true,
      statSyncImpl: () => ({ mtimeMs: 1, mode }),
      resourceObservers: readyBrowserResourceObservers()
    });
    expect(ok).toBe(messages.length === 0);
    expect(findings.map(item => item.message)).toEqual(messages.map(message => expect.stringContaining(message)));
  });

  describe('runTier1Checks — external lint tools (lint stage only)', () => {
    const baseDeps = { execImpl: () => 'false\n', existsSyncImpl: () => true, statSyncImpl: () => ({ mtimeMs: 100 }) };

    it('checks every EXTERNAL_LINT_TOOLS binary only when lint is requested', () => {
      const spawnImpl = jest.fn(() => ({ status: 0 }));
      runTier1Checks(['node'], { ...baseDeps, spawnImpl });
      expect(spawnImpl).not.toHaveBeenCalled();
    });

    it('reports an actionable error for each missing external tool, naming the install command', () => {
      const spawnImpl = jest.fn(binary => ({ status: binary === 'which' ? undefined : 0 }));
      // Simulate `which ruff` failing (not found) and everything else resolving.
      const spawnWithMissingRuff = (cmd, args) => (args[0] === 'ruff' ? { status: 1 } : { status: 0 });
      const { ok, findings } = runTier1Checks(['lint'], { ...baseDeps, spawnImpl: spawnWithMissingRuff });
      expect(ok).toBe(false);
      const ruffFinding = findings.find(item => item.message.includes('ruff'));
      expect(ruffFinding.level).toBe('error');
      expect(ruffFinding.message).toContain('pip install ruff==0.15.21');
    });

    it('reports no findings when every external tool resolves on PATH', () => {
      const { findings } = runTier1Checks(['lint'], { ...baseDeps, spawnImpl: () => ({ status: 0 }) });
      expect(findings.filter(item => item.stage === 'lint')).toEqual([]);
    });

    it('covers all four external tools named in EXTERNAL_LINT_TOOLS', () => {
      expect(EXTERNAL_LINT_TOOLS.map(tool => tool.binary).sort()).toEqual(['hadolint', 'ruff', 'shellcheck', 'yamllint'].sort());
    });
  });

  describe('runTier1Checks — Playwright cache (browser/visual stages only)', () => {
    const baseDeps = { execImpl: () => 'false\n', existsSyncImpl: () => true, statSyncImpl: () => ({ mtimeMs: 100 }) };

    it('skips the check entirely for stages that need no browser', () => {
      const spawnImpl = jest.fn(() => ({ status: 0 }));
      runTier1Checks(['node'], { ...baseDeps, spawnImpl });
      expect(spawnImpl).not.toHaveBeenCalled();
    });

    it('passes when the dry-run install location already exists on disk', () => {
      const spawnImpl = () => ({ status: 0, stdout: 'Install location:    /home/user/.cache/ms-playwright/chromium-1228\n' });
      const resourceObservers = readyBrowserResourceObservers();
      const { findings, resourceReadiness } = runTier1Checks(['browser'], { ...baseDeps, spawnImpl,
        existsSyncImpl: () => true, resourceObservers });
      expect(findings.filter(item => item.stage === 'browser/visual')).toEqual([]);
      expect(resourceReadiness.status).toBe('ready');
      for (const observer of Object.values(resourceObservers)) expect(observer).toHaveBeenCalledTimes(1);
    });

    it('fails closed when Playwright dry-run reports no install locations', () => {
      const spawnImpl = () => ({ status: 0, stdout: 'Playwright cache status unavailable\n' });
      const { ok, findings } = runTier1Checks(['browser'], { ...baseDeps, spawnImpl,
        resourceObservers: readyBrowserResourceObservers() });

      expect(ok).toBe(false);
      expect(findings).toEqual([
        expect.objectContaining({
          level: 'error',
          stage: 'browser/visual',
          message: expect.stringContaining('no install locations')
        })
      ]);
    });

    it('errors when every reported install location is missing on disk', () => {
      const spawnImpl = () => ({ status: 0, stdout: 'Install location:    /home/user/.cache/ms-playwright/chromium-1228\n' });
      // Only the reported Playwright cache path is "missing" here — node_modules itself still
      // resolves, so this isolates the browser/visual finding from the unrelated preflight one.
      const existsSyncImpl = target => !target.includes('ms-playwright');
      const { ok, findings } = runTier1Checks(['visual'], { ...baseDeps, spawnImpl, existsSyncImpl,
        resourceObservers: readyBrowserResourceObservers() });
      expect(ok).toBe(false);
      expect(findings).toEqual([expect.objectContaining({ level: 'error', stage: 'browser/visual', bootstrappable: true })]);
    });

    it('errors when only SOME reported install locations are missing (partial cache)', () => {
      // Three locations reported (as a real `playwright install --dry-run chromium` run reports:
      // chromium itself, its headless-shell build, and the shared ffmpeg build) but only one is
      // missing — a naive "every location missing" check would wrongly pass this.
      const spawnImpl = () => ({
        status: 0,
        stdout: [
          'Install location:    /home/user/.cache/ms-playwright/chromium-1228',
          'Install location:    /home/user/.cache/ms-playwright/chromium_headless_shell-1228',
          'Install location:    /home/user/.cache/ms-playwright/ffmpeg-1011'
        ].join('\n')
      });
      const existsSyncImpl = target => !target.includes('ffmpeg-1011');
      const { ok, findings } = runTier1Checks(['browser'], { ...baseDeps, spawnImpl, existsSyncImpl,
        resourceObservers: readyBrowserResourceObservers() });
      expect(ok).toBe(false);
      expect(findings).toHaveLength(1);
      expect(findings[0].message).toContain('missing 1 of 3');
      expect(findings[0].message).toContain('ffmpeg-1011');
    });

    it('passes when every one of several reported install locations exists (full cache, no false positive)', () => {
      const spawnImpl = () => ({
        status: 0,
        stdout: [
          'Install location:    /home/user/.cache/ms-playwright/chromium-1228',
          'Install location:    /home/user/.cache/ms-playwright/chromium_headless_shell-1228',
          'Install location:    /home/user/.cache/ms-playwright/ffmpeg-1011'
        ].join('\n')
      });
      const { findings } = runTier1Checks(['browser'], { ...baseDeps, spawnImpl, existsSyncImpl: () => true,
        resourceObservers: readyBrowserResourceObservers() });
      expect(findings.filter(item => item.stage === 'browser/visual')).toEqual([]);
    });

    it('probes with `npx --no-install` so the verify-only probe can never itself trigger an install', () => {
      const spawnImpl = jest.fn(() => ({ status: 0, stdout: 'Install location:    /home/user/.cache/ms-playwright/chromium-1228\n' }));
      runTier1Checks(['browser'], { ...baseDeps, spawnImpl, existsSyncImpl: () => true,
        resourceObservers: readyBrowserResourceObservers() });
      expect(spawnImpl).toHaveBeenCalledWith('npx', ['--no-install', 'playwright', 'install', '--dry-run', 'chromium'], expect.anything());
    });

    it('does not duplicate an error when the dry-run itself cannot run (already covered by node_modules check)', () => {
      const spawnImpl = () => ({ status: 1, stdout: '' });
      const { findings } = runTier1Checks(['browser'], { ...baseDeps, spawnImpl, existsSyncImpl: () => true,
        resourceObservers: readyBrowserResourceObservers() });
      expect(findings.filter(item => item.stage === 'browser/visual')).toEqual([]);
    });
  });

  describe('bootstrapCommandsForStages', () => {
    it('selects npm ci for any node-needing stage, pip install for python, playwright for browser/visual', () => {
      expect(bootstrapCommandsForStages(['lint']).map(command => command.id)).toEqual(['bootstrap-npm-ci']);
      expect(bootstrapCommandsForStages(['python']).map(command => command.id)).toEqual(['bootstrap-pip-install-python-deps']);
      // 'browser' needs both: it runs `npm run test:smoke` (node_modules) AND Playwright's browser.
      expect(bootstrapCommandsForStages(['browser']).map(command => command.id)).toEqual(['bootstrap-npm-ci', 'bootstrap-playwright-install']);
      expect(bootstrapCommandsForStages(['structure', 'python', 'visual']).map(command => command.id)).toEqual([
        'bootstrap-npm-ci',
        'bootstrap-pip-install-python-deps',
        'bootstrap-playwright-install'
      ]);
    });

    it('never selects any bootstrap command when nothing relevant is requested', () => {
      // (Not reachable via the real STAGE_ORDER today, but the helper should degrade safely.)
      expect(bootstrapCommandsForStages([])).toEqual([]);
    });
  });

  describe('runTier2Bootstrap', () => {
    it('runs only the commands relevant to the requested stages, with the right injected env', () => {
      const runCommandImpl = jest.fn(command => ({ id: command.id, status: 'pass', durationMs: 5 }));
      const { ok, results } = runTier2Bootstrap(['python'], { baseEnv: {}, runCommandImpl, scratchOpts: {} });
      expect(ok).toBe(true);
      expect(results).toHaveLength(1);
      expect(runCommandImpl).toHaveBeenCalledWith(expect.objectContaining({ id: 'bootstrap-pip-install-python-deps' }), expect.anything());
    });

    it('is not ok when any bootstrap command fails', () => {
      const runCommandImpl = command => ({ id: command.id, status: command.id === 'bootstrap-npm-ci' ? 'fail' : 'pass', durationMs: 5 });
      const { ok } = runTier2Bootstrap(['lint', 'python'], { baseEnv: {}, runCommandImpl, scratchOpts: {} });
      expect(ok).toBe(false);
    });
  });

  describe('describeTier1Failure', () => {
    it('recommends --bootstrap when every error finding is bootstrappable', () => {
      const message = describeTier1Failure([
        { level: 'error', stage: 'preflight', message: 'node_modules is missing.', bootstrappable: true }
      ]);
      expect(message).toContain('Re-run with --bootstrap');
      expect(message).not.toContain('external lint tools');
    });

    it('never claims --bootstrap installs external lint tools when only non-bootstrappable findings failed', () => {
      const message = describeTier1Failure([
        { level: 'error', stage: 'lint', message: 'ruff was not found on PATH.', bootstrappable: false }
      ]);
      expect(message).not.toContain('Re-run with --bootstrap');
      expect(message).toContain('--bootstrap does not install external lint tools');
    });

    it('mentions both remedies when errors are a mix of bootstrappable and manual-only findings', () => {
      const message = describeTier1Failure([
        { level: 'error', stage: 'preflight', message: 'node_modules is missing.', bootstrappable: true },
        { level: 'error', stage: 'lint', message: 'ruff was not found on PATH.', bootstrappable: false }
      ]);
      expect(message).toContain('Re-run with --bootstrap');
      expect(message).toContain('--bootstrap does not install external lint tools');
    });

    it('omits unrelated lint installation advice for a Node permission failure', () => {
      const message = describeTier1Failure([
        { level: 'error', stage: 'node', message: 'Node fixtures require umask 022.', bootstrappable: false }
      ]);
      expect(message).toContain('preflight failed');
      expect(message).not.toContain('external lint tools');
    });

    it('ignores warn-level findings entirely (only errors drive the message)', () => {
      const message = describeTier1Failure([
        { level: 'warn', stage: 'structure', message: 'shallow clone', bootstrappable: false }
      ]);
      expect(message).not.toContain('Re-run with --bootstrap');
      expect(message).not.toContain('external lint tools');
      expect(message).toContain('preflight failed');
    });
  });
});
