'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const {
  collectDeployReadinessObservations,
  inspectDockerConfig,
  findStaticPluginCandidate,
  validateDockerCommand,
  ALLOWED_MAJOR_VERSIONS
} = require('../scripts/delivery/deploy-readiness-docker');
const { checkDeployReadiness } = require('../scripts/delivery/deploy-readiness');

const cleanupDirs = [];
afterEach(() => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
});

function createTempDir(prefix = 'readiness-docker-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  fs.chmodSync(dir, 0o700);
  return fs.realpathSync(dir);
}

describe('deploy-readiness-docker passive collector', () => {
  describe('static plugin precedence and no-fallback security', () => {
    test('staticprecedence: duplicate candidate in extraDirs wins over home cli-plugins', () => {
      const base = createTempDir('prec-dup-');
      const extraDir = path.join(base, 'extra-plugins');
      const homeDir = path.join(base, 'home');
      const homePlugins = path.join(homeDir, '.docker', 'cli-plugins');
      fs.mkdirSync(extraDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(homePlugins, { recursive: true, mode: 0o700 });

      const extraCompose = path.join(extraDir, 'docker-compose');
      const homeCompose = path.join(homePlugins, 'docker-compose');
      fs.writeFileSync(extraCompose, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(homeCompose, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const dirs = [extraDir, homePlugins];
      const selected = findStaticPluginCandidate('compose', dirs, fs);
      expect(selected).toBe(extraCompose);
    });

    test('higherunsafe nofallback: unsafe candidate in higher precedence dir wins and does not fall back', () => {
      const base = createTempDir('prec-unsafe-');
      const homeDir = path.join(base, 'home');
      const homePlugins = path.join(homeDir, '.docker', 'cli-plugins');
      const systemDir = path.join(base, 'system-plugins');
      fs.mkdirSync(homePlugins, { recursive: true, mode: 0o700 });
      fs.mkdirSync(systemDir, { recursive: true, mode: 0o700 });

      // Higher precedence: homePlugins has world-writable (unsafe) docker-compose
      const unsafeCompose = path.join(homePlugins, 'docker-compose');
      fs.writeFileSync(unsafeCompose, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
      fs.chmodSync(unsafeCompose, 0o777); // Explicit chmod after create to prevent umask 022 masking

      // Lower precedence: systemDir has safe docker-compose
      const safeCompose = path.join(systemDir, 'docker-compose');
      fs.writeFileSync(safeCompose, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const dirs = [homePlugins, systemDir];
      const selected = findStaticPluginCandidate('compose', dirs, fs);
      // Higher precedence candidate must be selected, no fallback to safeCompose
      expect(selected).toBe(unsafeCompose);

      // When passed to checkDeployReadiness, it must BLOCK with PLUGIN_EXECUTABLE_INSECURE
      const installDir = createTempDir('inst-');
      const stateDir = createTempDir('state-');
      fs.writeFileSync(path.join(installDir, '.env'), 'TZ=UTC\n', { mode: 0o600 });
      fs.writeFileSync(path.join(installDir, 'docker-compose.yml'), 'services:\n  app:\n    image: test\n', { mode: 0o600 });
      fs.writeFileSync(path.join(installDir, 'docker-compose.internal.yml'), 'services:\n  app:\n    image: test\n', { mode: 0o600 });

      const result = checkDeployReadiness({
        installation: installDir,
        stateDir,
        runtimeObservations: {
          composePluginPath: selected,
          observedTz: 'UTC'
        }
      });

      expect(result.components.selectedPluginMode.status).toBe('blocked');
      expect(result.blockers.some(b => b.code === 'PLUGIN_EXECUTABLE_INSECURE')).toBe(true);
    });

    test('EACCES no lowercandidate: unreadable candidate in higher dir throws and does not fallback', () => {
      const base = createTempDir('prec-eacces-');
      const highDir = path.join(base, 'high-plugins');
      const lowDir = path.join(base, 'low-plugins');
      fs.mkdirSync(highDir, { mode: 0o700 });
      fs.mkdirSync(lowDir, { mode: 0o700 });

      const lowCompose = path.join(lowDir, 'docker-compose');
      fs.writeFileSync(lowCompose, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const mockFs = {
        ...fs,
        lstatSync: (filePath) => {
          if (filePath.startsWith(highDir)) {
            const err = new Error('Permission denied');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(filePath);
        }
      };

      expect(() => findStaticPluginCandidate('compose', [highDir, lowDir], mockFs)).toThrow(
        /PLUGIN_CANDIDATE_UNASSESSED/
      );
    });
  });

  describe('Docker config inspection (pathmode/UID/nofollow)', () => {
    test('missing config directory or file makes config status missing without mkdir or repair', () => {
      const base = createTempDir('config-missing-');
      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('CONFIG_DIR_MISSING');
      // Must not create .docker
      expect(fs.existsSync(path.join(base, '.docker'))).toBe(false);
    });

    test('rejects symlink config directory (nofollow)', () => {
      const base = createTempDir('config-symlink-dir-');
      const realDocker = path.join(base, 'real-docker');
      fs.mkdirSync(realDocker, { mode: 0o700 });
      const symlinkDocker = path.join(base, '.docker');
      fs.symlinkSync(realDocker, symlinkDocker);

      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('CONFIG_DIR_NOT_REGULAR_DIRECTORY');
    });

    test('rejects group or world writable config directory', () => {
      const base = createTempDir('config-writable-dir-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o775 });
      fs.chmodSync(dockerDir, 0o775); // Explicit chmod after create
      fs.writeFileSync(path.join(dockerDir, 'config.json'), '{}', { mode: 0o600 });

      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('CONFIG_DIR_WRITABLE');
    });

    test('rejects symlink config.json file (nofollow)', () => {
      const base = createTempDir('config-symlink-file-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const realConfig = path.join(base, 'real-config.json');
      fs.writeFileSync(realConfig, '{}', { mode: 0o600 });
      fs.symlinkSync(realConfig, path.join(dockerDir, 'config.json'));

      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('CONFIG_FILE_NOT_REGULAR');
    });

    test('rejects group or world writable config.json file', () => {
      const base = createTempDir('config-writable-file-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const cfgPath = path.join(dockerDir, 'config.json');
      fs.writeFileSync(cfgPath, '{}', { mode: 0o666 });
      fs.chmodSync(cfgPath, 0o666); // Explicit chmod after create

      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('CONFIG_FILE_WRITABLE');
    });

    test('rejects hardlinked config.json file (nlink > 1)', () => {
      const base = createTempDir('config-hardlink-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const cfgPath = path.join(dockerDir, 'config.json');
      const linkPath = path.join(base, 'hardlink.json');
      fs.writeFileSync(cfgPath, '{}', { mode: 0o600 });
      fs.linkSync(cfgPath, linkPath);

      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('CONFIG_FILE_NOT_REGULAR');
    });

    test('rejects primitive JSON (primitiveJSON invalid not default)', () => {
      const base = createTempDir('config-primitive-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const cfgPath = path.join(dockerDir, 'config.json');

      fs.writeFileSync(cfgPath, '"string-not-object"', { mode: 0o600 });
      expect(inspectDockerConfig({ home: base, fsImpl: fs }).ok).toBe(false);

      fs.writeFileSync(cfgPath, '12345', { mode: 0o600 });
      expect(inspectDockerConfig({ home: base, fsImpl: fs }).ok).toBe(false);

      fs.writeFileSync(cfgPath, '[1, 2, 3]', { mode: 0o600 });
      expect(inspectDockerConfig({ home: base, fsImpl: fs }).ok).toBe(false);
    });

    test('boundedextraDirs: rejects extraDirs exceeding 32 bound, non-canonical, or containing control characters', () => {
      const base = createTempDir('config-bounded-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const cfgPath = path.join(dockerDir, 'config.json');

      // More than 32 extra dirs
      const tooManyDirs = Array.from({ length: 33 }, (_, i) => `/opt/plugins-${i}`);
      fs.writeFileSync(cfgPath, JSON.stringify({ cliPluginsExtraDirs: tooManyDirs }), { mode: 0o600 });
      expect(inspectDockerConfig({ home: base, fsImpl: fs }).reason).toBe(
        'CLI_PLUGINS_EXTRA_DIRS_BOUND_EXCEEDED'
      );

      // Relative path in extra dirs
      fs.writeFileSync(cfgPath, JSON.stringify({ cliPluginsExtraDirs: ['./relative/dir'] }), { mode: 0o600 });
      expect(inspectDockerConfig({ home: base, fsImpl: fs }).reason).toBe(
        'CLI_PLUGINS_EXTRA_DIRS_INVALID'
      );

      // Control character in extra dirs
      fs.writeFileSync(cfgPath, JSON.stringify({ cliPluginsExtraDirs: ['/opt/plugins\n'] }), { mode: 0o600 });
      expect(inspectDockerConfig({ home: base, fsImpl: fs }).reason).toBe(
        'CLI_PLUGINS_EXTRA_DIRS_INVALID'
      );
    });

    test('rejects config file exceeding 64KB bounded limit', () => {
      const base = createTempDir('config-large-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const cfgPath = path.join(dockerDir, 'config.json');
      fs.writeFileSync(cfgPath, ' '.repeat(65 * 1024), { mode: 0o600 });

      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('CONFIG_FILE_TOO_LARGE');
    });

    test('valid config extracts cliPluginsExtraDirs only without exposing raw JSON or auth secrets', () => {
      const base = createTempDir('config-valid-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const extra = path.join(base, 'custom-plugins');
      fs.mkdirSync(extra, { mode: 0o700 });
      const cfgPath = path.join(dockerDir, 'config.json');
      fs.writeFileSync(cfgPath, JSON.stringify({
        auths: { 'registry.example.com': { auth: 'SECRET_TOKEN_12345' } },
        cliPluginsExtraDirs: [extra]
      }), { mode: 0o600 });

      const res = inspectDockerConfig({ home: base, fsImpl: fs });
      expect(res.ok).toBe(true);
      expect(res.extraDirs).toEqual([extra]);
      expect(res.auths).toBeUndefined();
      expect(JSON.stringify(res)).not.toContain('SECRET_TOKEN_12345');
    });
  });

  describe('static inspection never executes plugin binary or metadata subcommand', () => {
    test('staticnevermetadatarun: collectDeployReadinessObservations never spawns plugin binary', async () => {
      const base = createTempDir('no-exec-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dockerDir, 'config.json'), '{}', { mode: 0o600 });
      const pluginDir = path.join(dockerDir, 'cli-plugins');
      fs.mkdirSync(pluginDir, { mode: 0o700 });

      const markerFile = path.join(base, 'plugin-was-executed.marker');
      const fakePlugin = path.join(pluginDir, 'docker-compose');
      fs.writeFileSync(fakePlugin, `#!/bin/sh\ntouch "${markerFile}"\nexit 0\n`, { mode: 0o755 });

      const runImplSpy = jest.fn(async (_bin, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'unix:///var/run/docker.sock';
        if (args[2] === 'ps') return '';
        return '';
      });

      const obs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'test-project' },
        home: base,
        fsImpl: fs,
        runImpl: runImplSpy
      });

      expect(obs.composePluginPath).toBe(fakePlugin);
      expect(fs.existsSync(markerFile)).toBe(false);
      // Run implementation was only called for /usr/bin/docker, never the plugin binary
      for (const call of runImplSpy.mock.calls) {
        expect(call[0]).toBe('/usr/bin/docker');
      }
    });
  });

  describe('fail-closed context handling and exact argv, endpoint, ID, and TZ parsing', () => {
    test('invalid or absent context fails closed without fallback to default', async () => {
      const base = createTempDir('fail-closed-ctx-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dockerDir, 'config.json'), '{}', { mode: 0o600 });

      const runSpy = jest.fn();

      // Case 1: absent context
      const resNoCtx = await collectDeployReadinessObservations({
        request: { projectName: 'test-project' },
        home: base,
        fsImpl: fs,
        runImpl: runSpy
      });
      expect(resNoCtx.observedTz).toBeNull();
      expect(runSpy).not.toHaveBeenCalled();

      // Case 2: invalid context characters
      const resInvalidCtx = await collectDeployReadinessObservations({
        request: { context: 'invalid context with spaces!', projectName: 'test-project' },
        home: base,
        fsImpl: fs,
        runImpl: runSpy
      });
      expect(resInvalidCtx.observedTz).toBeNull();
      expect(runSpy).not.toHaveBeenCalled();
    });

    test('validateDockerCommand allows only closed templates and strictly qualifies fields', () => {
      expect(validateDockerCommand(['--version'])).toBe('version');
      expect(validateDockerCommand([
        '--context', 'default', 'context', 'inspect',
        '--format', '{{(index .Endpoints "docker").Host}}', 'default'
      ])).toBe('context-inspect');
      expect(validateDockerCommand([
        '--context', 'default', 'ps', '-a', '--no-trunc',
        '--filter', 'label=com.docker.compose.project=proj',
        '--filter', 'label=com.docker.compose.service=app',
        '--format', '{{.ID}}'
      ])).toBe('ps');
      expect(validateDockerCommand([
        '--context', 'default', 'container', 'inspect',
        '--format', '{{.Id}}{{"\\t"}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "TZ"}}{{println .}}{{end}}{{end}}',
        'abc123def456'
      ])).toBe('container-inspect');

      // Forbids arbitrary or dangerous commands
      expect(() => validateDockerCommand(['info'])).toThrow(/FORBIDDEN_DOCKER_SUBCOMMAND/);
      expect(() => validateDockerCommand(['compose', 'version'])).toThrow(/FORBIDDEN_DOCKER_SUBCOMMAND/);
      expect(() => validateDockerCommand(['exec', 'sh'])).toThrow(/FORBIDDEN_DOCKER_SUBCOMMAND/);
      expect(() => validateDockerCommand(['run', 'alpine'])).toThrow(/FORBIDDEN_DOCKER_SUBCOMMAND/);
      expect(() => validateDockerCommand(['pull', 'image'])).toThrow(/FORBIDDEN_DOCKER_SUBCOMMAND/);
    });

    test('endpoint parsing accepts single Unix absolute endpoint only, rejecting TCP and SSH', async () => {
      const base = createTempDir('parse-endpoint-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dockerDir, 'config.json'), '{}', { mode: 0o600 });

      // TCP endpoint rejection
      const tcpRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'tcp://127.0.0.1:2375\n';
        return '';
      });

      const tcpObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: tcpRun
      });
      expect(tcpObs.observedTz).toBeNull();
      // ps should not be called when endpoint is rejected
      expect(tcpRun.mock.calls.some(c => c[1][2] === 'ps')).toBe(false);

      // SSH endpoint rejection
      const sshRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'ssh://user@remote-host\n';
        return '';
      });

      const sshObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: sshRun
      });
      expect(sshObs.observedTz).toBeNull();
    });

    test('ps parsing requires exact one hex ID; zero or multi returns null without container inspect', async () => {
      const base = createTempDir('parse-ps-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dockerDir, 'config.json'), '{}', { mode: 0o600 });

      // Case 1: Zero containers
      const zeroRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'unix:///var/run/docker.sock\n';
        if (args[2] === 'ps') return '';
        return '';
      });

      const zeroObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: zeroRun
      });
      expect(zeroObs.observedTz).toBeNull();
      expect(zeroRun.mock.calls.some(c => c[1][2] === 'container')).toBe(false);

      // Case 2: Multiple containers
      const multiRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'unix:///var/run/docker.sock\n';
        if (args[2] === 'ps') return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n';
        return '';
      });

      const multiObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: multiRun
      });
      expect(multiObs.observedTz).toBeNull();
      expect(multiRun.mock.calls.some(c => c[1][2] === 'container')).toBe(false);
    });

    test('container inspect parsing parses exact single line, preserves equals, and rejects multiple TZ or control chars', async () => {
      const base = createTempDir('parse-inspect-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dockerDir, 'config.json'), '{}', { mode: 0o600 });
      const cid = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';

      // 1. Success case: single line, exact same id, preserves equals
      const successRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'unix:///var/run/docker.sock\n';
        if (args[2] === 'ps') return `${cid}\n`;
        if (args[2] === 'container') return `${cid}\tTZ=America/New_York=extra\n`;
        return '';
      });

      const successObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: successRun
      });
      expect(successObs.observedTz).toBe('America/New_York=extra');

      // 2. Multiple TZ lines -> rejected
      const multiTzRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'unix:///var/run/docker.sock\n';
        if (args[2] === 'ps') return `${cid}\n`;
        if (args[2] === 'container') return `${cid}\tTZ=UTC\nTZ=America/New_York\n`;
        return '';
      });
      const multiTzObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: multiTzRun
      });
      expect(multiTzObs.observedTz).toBeNull();

      // 3. Missing ID / wrong ID -> rejected
      const wrongIdRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'unix:///var/run/docker.sock\n';
        if (args[2] === 'ps') return `${cid}\n`;
        if (args[2] === 'container') return `wrongid\tTZ=UTC\n`;
        return '';
      });
      const wrongIdObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: wrongIdRun
      });
      expect(wrongIdObs.observedTz).toBeNull();

      // 4. Control characters -> rejected
      const ctrlCharRun = jest.fn(async (_b, args) => {
        if (args[0] === '--version') return 'Docker version 29.1.3, build test';
        if (args[2] === 'context') return 'unix:///var/run/docker.sock\n';
        if (args[2] === 'ps') return `${cid}\n`;
        if (args[2] === 'container') return `${cid}\tTZ=UTC\x00malicious\n`;
        return '';
      });
      const ctrlCharObs = await collectDeployReadinessObservations({
        request: { context: 'default', projectName: 'proj' },
        home: base,
        fsImpl: fs,
        runImpl: ctrlCharRun
      });
      expect(ctrlCharObs.observedTz).toBeNull();
    });
  });

  describe('readonlyfs mutationdenial: passive collection does not mutate filesystem', () => {
    test('does not write or create any files during observation collection', async () => {
      const base = createTempDir('mutation-denial-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dockerDir, 'config.json'), '{}', { mode: 0o600 });

      const writeSpy = jest.spyOn(fs, 'writeFileSync');
      const mkdirSpy = jest.spyOn(fs, 'mkdirSync');
      const rmSpy = jest.spyOn(fs, 'rmSync');
      const chmodSpy = jest.spyOn(fs, 'chmodSync');

      try {
        const obs = await collectDeployReadinessObservations({
          request: { context: 'default', projectName: 'proj' },
          home: base,
          fsImpl: fs,
          runImpl: async () => 'Docker version 29.1.3, build test'
        });

        expect(obs.limitations.length).toBeGreaterThan(0);
        expect(writeSpy).not.toHaveBeenCalled();
        expect(mkdirSpy).not.toHaveBeenCalled();
        expect(rmSpy).not.toHaveBeenCalled();
        expect(chmodSpy).not.toHaveBeenCalled();
      } finally {
        writeSpy.mockRestore();
        mkdirSpy.mockRestore();
        rmSpy.mockRestore();
        chmodSpy.mockRestore();
      }
    });
  });

  describe('native metadata sentinel on host Docker binary', () => {
    test('native metadataSentinel nouserconfigwrites: core commands do not invoke plugin metadata or mutate config', () => {
      if (!fs.existsSync('/usr/bin/docker')) return;

      const base = createTempDir('native-sentinel-');
      const dockerDir = path.join(base, '.docker');
      fs.mkdirSync(dockerDir, { mode: 0o700 });
      const cfgFile = path.join(dockerDir, 'config.json');
      fs.writeFileSync(cfgFile, '{"auths":{}}', { mode: 0o600 });
      const pluginDir = path.join(dockerDir, 'cli-plugins');
      fs.mkdirSync(pluginDir, { mode: 0o700 });

      const markerPath = path.join(base, 'sentinel-invoked.mark');
      const fakeCompose = path.join(pluginDir, 'docker-compose');
      fs.writeFileSync(
        fakeCompose,
        `#!/bin/sh\necho "INVOKED" >> "${markerPath}"\nif [ "$1" = "docker-cli-plugin-metadata" ]; then echo '{"SchemaVersion":"0.1.0","Vendor":"Test","Version":"0.0.1"}'; fi\nexit 0\n`,
        { mode: 0o755 }
      );

      const env = {
        PATH: '/usr/bin:/bin',
        HOME: base,
        DOCKER_CONFIG: dockerDir,
        LC_ALL: 'C'
      };

      const runCore = args => {
        try {
          return cp.execFileSync('/usr/bin/docker', args, {
            env,
            encoding: 'utf8',
            timeout: 5000,
            stdio: ['pipe', 'pipe', 'pipe']
          });
        } catch (err) {
          return err.stdout || '';
        }
      };

      // 1. Version command
      runCore(['--version']);
      // 2. Context inspect command
      runCore(['--context', 'default', 'context', 'inspect', '--format', '{{(index .Endpoints "docker").Host}}', 'default']);
      // 3. Filtered ps command for nonexistent canary project
      const canaryProject = 'canary-uuid-12345678-1234-1234-1234-123456789abc';
      runCore([
        '--context', 'default', 'ps', '-a', '--no-trunc',
        `--filter`, `label=com.docker.compose.project=${canaryProject}`,
        '--filter', 'label=com.docker.compose.service=app',
        '--format', '{{.ID}}'
      ]);
      // 4. Container inspect for nonexistent canary ID
      runCore([
        '--context', 'default', 'container', 'inspect',
        '--format', '{{.Id}}\t{{range .Config.Env}}{{if eq (index (split . "=") 0) "TZ"}}{{println .}}{{end}}{{end}}',
        '000000000000'
      ]);

      // Assert marker file was NEVER created
      expect(fs.existsSync(markerPath)).toBe(false);

      // Assert user config was NOT written/mutated
      const cfgContent = fs.readFileSync(cfgFile, 'utf8');
      expect(cfgContent).toBe('{"auths":{}}');
    });
  });
});
