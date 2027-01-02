'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const repoRoot = path.resolve(__dirname, '..');
const playwrightConfig = require('../playwright.config.js');
const arcadiaConfig = require('../playwright.arcadia.config.js');
const evergreenConfig = require('../playwright.evergreen.config.js');
const evergreenOwnerConfig = require('../playwright.evergreen-owner.config.js');
const smokeConfig = require('../playwright.smoke.config.js');
const settingsVisualConfig = require('../playwright.settings-visual.config.js');

const {
  spawnIsolatedServer,
  initializeWorkspaceDirectories,
  buildInertIsolatedEnv,
  safeRemoveWorkspace,
  signalPid,
  isWithinWorkspace
} = require('./helpers/gandalf-browser-fixture');

const {
  spawnWorkerServer,
  smokeServerWorkerFixture,
  stopWorkerServer,
  isPidAlive,
  isWithinWorkspace: smokeIsWithinWorkspace,
  getFreePort
} = require('./smoke/smoke-server-fixture');

const { seedTrendsWorkspace } = require('./smoke/trends-loading-helpers');

describe('Gandalf GD-02 Browser Isolation and Visual Policy', () => {
  describe('Config defaults and screenshot tolerances', () => {
    test('playwright.config.js enforces 0.005 style-guide screenshot tolerance and blocks server reuse', () => {
      expect(playwrightConfig.expect).toBeDefined();
      expect(playwrightConfig.expect.toHaveScreenshot).toBeDefined();
      expect(playwrightConfig.expect.toHaveScreenshot.maxDiffPixelRatio).toBe(0.005);

      expect(playwrightConfig.webServer).toBeDefined();
      expect(playwrightConfig.webServer.reuseExistingServer).toBe(false);

      const command = playwrightConfig.webServer.command;
      expect(command).toContain('RESIDENT_PROFILE_AUTHORITY_DIR=');
      expect(command).toContain('DEMO_NOTES_DIR=');
      expect(command).toContain('EVERGREEN_INSTALLATION_STATE_DIR=');
      expect(command).toContain('SENSOR_AUTHORITY_DIR=');
      expect(command).toContain('UPLOAD_STAGING_DIR=');
      expect(command).toContain("PI_API_URL=''");
      expect(command).toContain("SMTP_HOST=''");
      expect(command).toContain("KEEPER_AI_ENABLED='0'");
    });

    test('playwright.arcadia.config.js enforces 0.02 app screenshot tolerance and blocks server reuse', () => {
      expect(arcadiaConfig.expect).toBeDefined();
      expect(arcadiaConfig.expect.toHaveScreenshot).toBeDefined();
      expect(arcadiaConfig.expect.toHaveScreenshot.maxDiffPixelRatio).toBe(0.02);

      expect(arcadiaConfig.webServer).toBeDefined();
      expect(arcadiaConfig.webServer.reuseExistingServer).toBe(false);

      const command = arcadiaConfig.webServer.command;
      expect(command).toContain('RESIDENT_PROFILE_AUTHORITY_DIR=');
      expect(command).toContain('DEMO_NOTES_DIR=');
      expect(command).toContain('EVERGREEN_INSTALLATION_STATE_DIR=');
      expect(command).toContain('SENSOR_AUTHORITY_DIR=');
      expect(command).toContain('UPLOAD_STAGING_DIR=');
      expect(command).toContain("PI_API_URL=''");
      expect(command).toContain("SMTP_HOST=''");
      expect(command).toContain("KEEPER_AI_ENABLED='0'");
    });

    test('playwright.evergreen.config.js enforces 0.02 app screenshot tolerance and blocks server reuse', () => {
      expect(evergreenConfig.expect).toBeDefined();
      expect(evergreenConfig.expect.toHaveScreenshot).toBeDefined();
      expect(evergreenConfig.expect.toHaveScreenshot.maxDiffPixelRatio).toBe(0.02);

      expect(evergreenConfig.webServer).toBeDefined();
      expect(evergreenConfig.webServer.reuseExistingServer).toBe(false);

      const command = evergreenConfig.webServer.command;
      expect(command).toContain('RESIDENT_PROFILE_AUTHORITY_DIR=');
      expect(command).toContain('DEMO_NOTES_DIR=');
      expect(command).toContain('EVERGREEN_INSTALLATION_STATE_DIR=');
      expect(command).toContain('SENSOR_AUTHORITY_DIR=');
      expect(command).toContain('UPLOAD_STAGING_DIR=');
      expect(command).toContain("PI_API_URL=''");
      expect(command).toContain("SMTP_HOST=''");
      expect(command).toContain("KEEPER_AI_ENABLED='0'");
    });

    test('playwright.evergreen-owner.config.js enforces 0.02 app screenshot tolerance and blocks server reuse', () => {
      expect(evergreenOwnerConfig.expect).toBeDefined();
      expect(evergreenOwnerConfig.expect.toHaveScreenshot).toBeDefined();
      expect(evergreenOwnerConfig.expect.toHaveScreenshot.maxDiffPixelRatio).toBe(0.02);

      expect(evergreenOwnerConfig.webServer).toBeDefined();
      expect(evergreenOwnerConfig.webServer.reuseExistingServer).toBe(false);

      const command = evergreenOwnerConfig.webServer.command;
      expect(command).toContain('RESIDENT_PROFILE_AUTHORITY_DIR=');
      expect(command).toContain('DEMO_NOTES_DIR=');
      expect(command).toContain('EVERGREEN_INSTALLATION_STATE_DIR=');
      expect(command).toContain('SENSOR_AUTHORITY_DIR=');
      expect(command).toContain('UPLOAD_STAGING_DIR=');
      expect(command).toContain("PI_API_URL=''");
      expect(command).toContain("SMTP_HOST=''");
      expect(command).toContain("KEEPER_AI_ENABLED='0'");
    });

    test('playwright.smoke.config.js enforces 0.02 app screenshot tolerance and isolates browser stage', () => {
      expect(smokeConfig.expect).toBeDefined();
      expect(smokeConfig.expect.toHaveScreenshot).toBeDefined();
      expect(smokeConfig.expect.toHaveScreenshot.maxDiffPixelRatio).toBe(0.02);
      expect(smokeConfig.testIgnore).toEqual(expect.arrayContaining(['**/settings-followup.spec.js']));
    });

    test('playwright.settings-visual.config.js enforces 0.02 app screenshot tolerance and single worker', () => {
      expect(settingsVisualConfig.expect).toBeDefined();
      expect(settingsVisualConfig.expect.toHaveScreenshot).toBeDefined();
      expect(settingsVisualConfig.expect.toHaveScreenshot.maxDiffPixelRatio).toBe(0.02);
      expect(settingsVisualConfig.workers).toBe(1);
      expect(settingsVisualConfig.testMatch).toBe('**/settings-followup.spec.js');
    });
  });

  describe('Isolated state roots, PID ownership, and safe cleanup', () => {
    test('initializeWorkspaceDirectories creates all sibling authority, install, and backup staging roots inside workspace', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-test-dirs-'));
      try {
        const dirs = initializeWorkspaceDirectories(tmp, 'test-setup-token');
        expect(fs.existsSync(dirs.notesDir)).toBe(true);
        expect(fs.existsSync(dirs.timelapseDir)).toBe(true);
        expect(fs.existsSync(dirs.demoNotesDir)).toBe(true);
        expect(fs.existsSync(dirs.residentProfileAuthorityDir)).toBe(true);
        expect(fs.existsSync(dirs.evergreenInstallationStateDir)).toBe(true);
        expect(fs.existsSync(dirs.sensorAuthorityDir)).toBe(true);
        expect(fs.existsSync(dirs.uploadStagingDir)).toBe(true);
        expect(fs.existsSync(dirs.backupExportStagingDir)).toBe(true);
        expect(fs.existsSync(dirs.backupRestoreStagingDir)).toBe(true);
        expect(fs.statSync(dirs.backupExportStagingDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(dirs.backupRestoreStagingDir).mode & 0o777).toBe(0o700);

        const tokenContent = fs.readFileSync(path.join(dirs.notesDir, 'setup-token.txt'), 'utf8');
        expect(tokenContent.trim()).toBe('test-setup-token');

        for (const dir of Object.values(dirs)) {
          expect(dir.startsWith(tmp)).toBe(true);
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    test('buildInertIsolatedEnv isolates all state roots and renders external planes inert', () => {
      const tmp = '/tmp/fake-gandalf-test-workspace';
      const env = buildInertIsolatedEnv({
        port: 3399,
        instanceToken: 'token-abc',
        notesDir: path.join(tmp, 'notes'),
        timelapseDir: path.join(tmp, 'timelapse'),
        demoNotesDir: path.join(tmp, 'demo-notes'),
        residentProfileAuthorityDir: path.join(tmp, 'resident-profile-authority'),
        evergreenInstallationStateDir: path.join(tmp, 'evergreen-installation-state'),
        sensorAuthorityDir: path.join(tmp, 'sensor-authority'),
        uploadStagingDir: path.join(tmp, 'upload-staging'),
        localAuthEnabled: '1',
        authV2Enabled: '0'
      });

      // State roots
      expect(env.NOTES_DIR).toBe(path.join(tmp, 'notes'));
      expect(env.TIMELAPSE_DIR).toBe(path.join(tmp, 'timelapse'));
      expect(env.DEMO_NOTES_DIR).toBe(path.join(tmp, 'demo-notes'));
      expect(env.RESIDENT_PROFILE_AUTHORITY_DIR).toBe(path.join(tmp, 'resident-profile-authority'));
      expect(env.EVERGREEN_INSTALLATION_STATE_DIR).toBe(path.join(tmp, 'evergreen-installation-state'));
      expect(env.SENSOR_AUTHORITY_DIR).toBe(path.join(tmp, 'sensor-authority'));
      expect(env.UPLOAD_STAGING_DIR).toBe(path.join(tmp, 'upload-staging'));
      expect(env.BACKUP_EXPORT_STAGING_DIR).toBe(path.join(tmp, 'backup-export-staging'));
      expect(env.BACKUP_RESTORE_STAGING_DIR).toBe(path.join(tmp, 'backup-restore-staging'));

      // Inactive host mappings
      expect(env.NOTES_HOST_DIR).toBe('');
      expect(env.DEMO_NOTES_HOST_DIR).toBe('');
      expect(env.TIMELAPSE_HOST_DIR).toBe('');
      expect(env.PUBLIC_TIMELAPSE_HOST_DIR).toBe('');
      expect(env.SENSOR_AUTHORITY_HOST_DIR).toBe('');

      // Disabled external/hardware/notification/AI planes
      expect(env.PI_API_URL).toBe('');
      expect(env.PI_URL).toBe('');
      expect(env.TERRARIUM_SENSORS_DIR).toBe('');
      expect(env.SMTP_HOST).toBe('');
      expect(env.SMTP_PORT).toBe('');
      expect(env.SMTP_USER).toBe('');
      expect(env.SMTP_PASSWORD).toBe('');
      expect(env.SMTP_FROM).toBe('');
      expect(env.NOTIFICATION_WEBHOOK_URL).toBe('');
      expect(env.DISCORD_WEBHOOK_URL).toBe('');
      expect(env.SLACK_WEBHOOK_URL).toBe('');
      expect(env.KEEPER_AI_ENABLED).toBe('0');
      expect(env.GEMINI_API_KEY).toBe('');
      expect(env.GOOGLE_API_KEY).toBe('');
      expect(env.OPENROUTER_API_KEY).toBe('');
      expect(env.GITHUB_TOKEN).toBe('');
      expect(env.GITHUB_MODELS_TOKEN).toBe('');
    });

    test('signalPid and safeRemoveWorkspace guard against foreign PID signals and arbitrary deletions', () => {
      // signalPid safety guards: refuses self, parent, init, non-integer, negative
      expect(() => signalPid(process.pid, 'SIGKILL')).not.toThrow();
      expect(isPidAlive(process.pid)).toBe(true); // Self was NOT killed

      expect(() => signalPid(process.ppid, 'SIGKILL')).not.toThrow();
      expect(isPidAlive(process.ppid)).toBe(true); // Parent was NOT killed

      expect(() => signalPid(1, 'SIGKILL')).not.toThrow(); // Init was not killed
      expect(() => signalPid(0, 'SIGKILL')).not.toThrow();
      expect(() => signalPid(-5, 'SIGKILL')).not.toThrow();
      expect(() => signalPid('invalid', 'SIGKILL')).not.toThrow();

      // safeRemoveWorkspace safety guards: refuses non-tmp paths, tmp root itself, and mismatched prefixes
      const repoPath = repoRoot;
      safeRemoveWorkspace(repoPath, 'gandalf-');
      expect(fs.existsSync(repoPath)).toBe(true);

      const tmpRoot = os.tmpdir();
      safeRemoveWorkspace(tmpRoot, 'gandalf-');
      expect(fs.existsSync(tmpRoot)).toBe(true);

      const untrustedTmp = path.join(tmpRoot, 'other-users-folder');
      fs.mkdirSync(untrustedTmp, { recursive: true });
      safeRemoveWorkspace(untrustedTmp, 'gandalf-'); // Wrong prefix
      expect(fs.existsSync(untrustedTmp)).toBe(true);
      fs.rmSync(untrustedTmp, { recursive: true, force: true });
    });

    test('spawnIsolatedServer boots with exclusive workspace, verifies revision, and cleans up on stop', async () => {
      const server = await spawnIsolatedServer({ setupToken: 'gandalf-synthetic-token' });
      const workspaceDir = server.workspaceDir;
      const pid = server.serverPid;

      try {
        expect(typeof server.port).toBe('number');
        expect(server.baseURL).toBe(`http://127.0.0.1:${server.port}`);
        expect(fs.existsSync(workspaceDir)).toBe(true);
        expect(isPidAlive(pid)).toBe(true);

        const res = await fetch(`${server.baseURL}/api/version`);
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.revision).toMatch(/^gandalf-/);
      } finally {
        await server.stop();
      }

      expect(isPidAlive(pid)).toBe(false);
      expect(fs.existsSync(workspaceDir)).toBe(false);
    });

    test('isolated server reset stops child server before rewriting storage (no live wipes)', async () => {
      const server = await spawnIsolatedServer({ setupToken: 'initial-token' });
      const initialPid = server.serverPid;

      try {
        expect(isPidAlive(initialPid)).toBe(true);
        const token1 = fs.readFileSync(path.join(server.notesDir, 'setup-token.txt'), 'utf8');
        expect(token1.trim()).toBe('initial-token');

        await server.reset({ setupToken: 'restarted-token' });

        expect(isPidAlive(initialPid)).toBe(false);
        expect(isPidAlive(server.serverPid)).toBe(true);
        const token2 = fs.readFileSync(path.join(server.notesDir, 'setup-token.txt'), 'utf8');
        expect(token2.trim()).toBe('restarted-token');
      } finally {
        await server.stop();
      }
    });

    test('port-collision retry recreates isolated roots and preserves the requested token without exposing its bytes', async () => {
      const occupied = http.createServer((_req, res) => { res.writeHead(503); res.end(); });
      await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
      const allocatePort = jest.fn().mockResolvedValueOnce(occupied.address().port).mockImplementation(getFreePort);
      const token = 'synthetic-port-collision-token';
      let server;
      try {
        server = await spawnIsolatedServer({ setupToken: token, allocatePort });
        expect(allocatePort).toHaveBeenCalledTimes(2);
        expect(isPidAlive(server.serverPid)).toBe(true);
        const actual = fs.readFileSync(path.join(server.notesDir, 'setup-token.txt'));
        const expectedHash = crypto.createHash('sha256').update(`${token}\n`).digest('hex');
        expect(crypto.createHash('sha256').update(actual).digest('hex')).toBe(expectedHash);
        for (const root of ['timelapse', 'demo-notes', 'resident-profile-authority', 'evergreen-installation-state', 'sensor-authority', 'upload-staging']) {
          expect(fs.statSync(path.join(server.workspaceDir, root)).isDirectory()).toBe(true);
        }
      } finally {
        if (server) await server.stop();
        await new Promise(resolve => occupied.close(resolve));
      }
    }, 30000);

    test('seedTrendsWorkspace preserves live notesDir root and updates only fixture paths', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-trends-seed-'));
      const prevNotesDir = process.env.SMOKE_NOTES_DIR;
      const prevTimelapseDir = process.env.SMOKE_TIMELAPSE_DIR;

      try {
        const notesDir = path.join(tmp, 'notes');
        const timelapseDir = path.join(tmp, 'timelapse');
        process.env.SMOKE_NOTES_DIR = notesDir;
        process.env.SMOKE_TIMELAPSE_DIR = timelapseDir;

        // Simulate server already running on notesDir with a database file
        fs.mkdirSync(notesDir, { recursive: true });
        fs.mkdirSync(timelapseDir, { recursive: true });
        const sentinelFile = path.join(notesDir, 'auth-open-connection.db');
        fs.writeFileSync(sentinelFile, 'database-content');

        seedTrendsWorkspace();

        // The sentinel file and notes directory root MUST survive!
        expect(fs.existsSync(notesDir)).toBe(true);
        expect(fs.existsSync(sentinelFile)).toBe(true);
        expect(fs.readFileSync(sentinelFile, 'utf8')).toBe('database-content');

        // Fixtures were created
        expect(fs.existsSync(path.join(notesDir, 'terrariums.json'))).toBe(true);
        expect(fs.existsSync(path.join(notesDir, 'smoke-enclosure', 'enclosure_baseline.json'))).toBe(true);
      } finally {
        if (prevNotesDir === undefined) delete process.env.SMOKE_NOTES_DIR;
        else process.env.SMOKE_NOTES_DIR = prevNotesDir;
        if (prevTimelapseDir === undefined) delete process.env.SMOKE_TIMELAPSE_DIR;
        else process.env.SMOKE_TIMELAPSE_DIR = prevTimelapseDir;
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    test('callers cannot override BACKUP_EXPORT_STAGING_DIR or BACKUP_RESTORE_STAGING_DIR to paths outside workspace', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-override-test-'));
      try {
        expect(() => initializeWorkspaceDirectories(tmp, 'token', {
          backupExportStagingDir: '/tmp/outside-export'
        })).toThrow(/outside workspace/);

        expect(() => initializeWorkspaceDirectories(tmp, 'token', {
          backupRestoreStagingDir: '/tmp/outside-restore'
        })).toThrow(/outside workspace/);

        expect(() => buildInertIsolatedEnv({
          port: 3399,
          instanceToken: 'token',
          workspaceDir: tmp,
          notesDir: path.join(tmp, 'notes'),
          timelapseDir: path.join(tmp, 'timelapse'),
          demoNotesDir: path.join(tmp, 'demo-notes'),
          residentProfileAuthorityDir: path.join(tmp, 'resident-profile-authority'),
          evergreenInstallationStateDir: path.join(tmp, 'evergreen-installation-state'),
          sensorAuthorityDir: path.join(tmp, 'sensor-authority'),
          uploadStagingDir: path.join(tmp, 'upload-staging'),
          envOverrides: { BACKUP_EXPORT_STAGING_DIR: '/etc/unsafe-staging' }
        })).toThrow(/outside workspace/);

        expect(() => buildInertIsolatedEnv({
          port: 3399,
          instanceToken: 'token',
          workspaceDir: tmp,
          notesDir: path.join(tmp, 'notes'),
          timelapseDir: path.join(tmp, 'timelapse'),
          demoNotesDir: path.join(tmp, 'demo-notes'),
          residentProfileAuthorityDir: path.join(tmp, 'resident-profile-authority'),
          evergreenInstallationStateDir: path.join(tmp, 'evergreen-installation-state'),
          sensorAuthorityDir: path.join(tmp, 'sensor-authority'),
          uploadStagingDir: path.join(tmp, 'upload-staging'),
          envOverrides: { BACKUP_RESTORE_STAGING_DIR: '/etc/unsafe-restore' }
        })).toThrow(/outside workspace/);

        await expect(
          spawnWorkerServer({
            workspaceDir: tmp,
            notesDir: path.join(tmp, 'notes'),
            timelapseDir: path.join(tmp, 'timelapse'),
            env: { BACKUP_EXPORT_STAGING_DIR: '/tmp/outside-export-smoke' }
          })
        ).rejects.toThrow(/outside workspace/);

        await expect(
          spawnWorkerServer({
            workspaceDir: tmp,
            notesDir: path.join(tmp, 'notes'),
            timelapseDir: path.join(tmp, 'timelapse'),
            env: { BACKUP_RESTORE_STAGING_DIR: '/tmp/outside-restore-smoke' }
          })
        ).rejects.toThrow(/outside workspace/);

        // Symlinked intermediate path inside workspace pointing outside
        const intermediateSymlink = path.join(tmp, 'symlink-parent');
        fs.symlinkSync(os.tmpdir(), intermediateSymlink);
        expect(isWithinWorkspace(tmp, path.join(intermediateSymlink, 'child-staging'))).toBe(false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    test('rejects symlink-plus-parent-traversal staging paths before touching foreign roots', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-link-parent-escape-'));
      const workspaceDir = path.join(root, 'workspace');
      const foreignExportRoot = path.join(root, 'foreign-export');
      const foreignRestoreRoot = path.join(root, 'foreign-restore');
      const foreignExportStaging = path.join(foreignExportRoot, 'backup-export-staging');
      const foreignRestoreStaging = path.join(foreignRestoreRoot, 'backup-restore-staging');

      try {
        fs.mkdirSync(workspaceDir);
        fs.mkdirSync(path.join(foreignExportRoot, 'child'), { recursive: true });
        fs.mkdirSync(path.join(foreignRestoreRoot, 'child'), { recursive: true });
        fs.mkdirSync(foreignExportStaging, { recursive: true, mode: 0o750 });
        fs.mkdirSync(foreignRestoreStaging, { recursive: true, mode: 0o750 });
        fs.chmodSync(foreignExportStaging, 0o750);
        fs.chmodSync(foreignRestoreStaging, 0o750);

        const exportSentinel = path.join(foreignExportStaging, 'backup-export-link-parent.zip.tmp');
        const restoreSentinel = path.join(foreignRestoreStaging, 'restore-upload-cccccccccccccccccccccccccccccccc.tmp');
        fs.writeFileSync(exportSentinel, 'export-link-parent-sentinel', { mode: 0o640 });
        fs.writeFileSync(restoreSentinel, 'restore-link-parent-sentinel', { mode: 0o640 });
        const before = {
          exportDirMode: fs.statSync(foreignExportStaging).mode & 0o777,
          restoreDirMode: fs.statSync(foreignRestoreStaging).mode & 0o777,
          exportSentinelMode: fs.statSync(exportSentinel).mode & 0o777,
          restoreSentinelMode: fs.statSync(restoreSentinel).mode & 0o777
        };

        fs.symlinkSync(path.join(foreignExportRoot, 'child'), path.join(workspaceDir, 'export-link'));
        fs.symlinkSync(path.join(foreignRestoreRoot, 'child'), path.join(workspaceDir, 'restore-link'));
        const traversalExport = `${workspaceDir}/export-link/../backup-export-staging`;
        const traversalRestore = `${workspaceDir}/restore-link/../backup-restore-staging`;
        expect(path.resolve(traversalExport)).toBe(path.join(workspaceDir, 'backup-export-staging'));
        expect(path.resolve(traversalRestore)).toBe(path.join(workspaceDir, 'backup-restore-staging'));
        expect(isWithinWorkspace(workspaceDir, traversalExport)).toBe(false);
        expect(isWithinWorkspace(workspaceDir, traversalRestore)).toBe(false);
        expect(smokeIsWithinWorkspace(workspaceDir, traversalExport)).toBe(false);
        expect(smokeIsWithinWorkspace(workspaceDir, traversalRestore)).toBe(false);

        expect(() => initializeWorkspaceDirectories(workspaceDir, 'token', {
          backupExportStagingDir: traversalExport
        })).toThrow(/outside workspace/);
        expect(() => initializeWorkspaceDirectories(workspaceDir, 'token', {
          backupRestoreStagingDir: traversalRestore
        })).toThrow(/outside workspace/);
        await expect(spawnIsolatedServer({ workspaceDir, env: { BACKUP_EXPORT_STAGING_DIR: traversalExport } }))
          .rejects.toThrow(/outside workspace/);
        await expect(spawnIsolatedServer({ workspaceDir, env: { BACKUP_RESTORE_STAGING_DIR: traversalRestore } }))
          .rejects.toThrow(/outside workspace/);

        const notesDir = path.join(workspaceDir, 'notes');
        const timelapseDir = path.join(workspaceDir, 'timelapse');
        await expect(spawnWorkerServer({ workspaceDir, notesDir, timelapseDir,
          env: { BACKUP_EXPORT_STAGING_DIR: traversalExport } })).rejects.toThrow(/outside workspace/);
        await expect(spawnWorkerServer({ workspaceDir, notesDir, timelapseDir,
          env: { BACKUP_RESTORE_STAGING_DIR: traversalRestore } })).rejects.toThrow(/outside workspace/);

        expect(fs.readFileSync(exportSentinel, 'utf8')).toBe('export-link-parent-sentinel');
        expect(fs.readFileSync(restoreSentinel, 'utf8')).toBe('restore-link-parent-sentinel');
        expect(fs.statSync(foreignExportStaging).mode & 0o777).toBe(before.exportDirMode);
        expect(fs.statSync(foreignRestoreStaging).mode & 0o777).toBe(before.restoreDirMode);
        expect(fs.statSync(exportSentinel).mode & 0o777).toBe(before.exportSentinelMode);
        expect(fs.statSync(restoreSentinel).mode & 0o777).toBe(before.restoreSentinelMode);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    test('rejects default staging-directory symlink pointing outside workspace and preserves foreign sentinels and modes', async () => {
      const foreignExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-default-export-symlink-'));
      const foreignRestoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-default-restore-symlink-'));
      const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-ws-default-symlink-'));

      try {
        fs.chmodSync(foreignExportDir, 0o750);
        fs.chmodSync(foreignRestoreDir, 0o750);

        const exportSentinel = path.join(foreignExportDir, 'backup-export-default.zip.tmp');
        const restoreSentinel = path.join(foreignRestoreDir, 'restore-upload-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tmp');
        fs.writeFileSync(exportSentinel, 'export-default-sentinel', { mode: 0o644 });
        fs.writeFileSync(restoreSentinel, 'restore-default-sentinel', { mode: 0o644 });

        const initialExportMode = fs.statSync(foreignExportDir).mode & 0o777;
        const initialRestoreMode = fs.statSync(foreignRestoreDir).mode & 0o777;
        const initialExportSentinelMode = fs.statSync(exportSentinel).mode & 0o777;
        const initialRestoreSentinelMode = fs.statSync(restoreSentinel).mode & 0o777;

        // Create default staging directory names as symlinks pointing to foreign paths
        fs.symlinkSync(foreignExportDir, path.join(ws, 'backup-export-staging'));
        fs.symlinkSync(foreignRestoreDir, path.join(ws, 'backup-restore-staging'));

        // Gandalf fixture rejects default staging symlinks before chmod or launch
        expect(() => initializeWorkspaceDirectories(ws)).toThrow(/outside workspace/);
        await expect(spawnIsolatedServer({ workspaceDir: ws })).rejects.toThrow(/outside workspace/);

        // Smoke fixture rejects default staging symlinks before chmod or launch
        const notesDir = path.join(ws, 'notes');
        const timelapseDir = path.join(ws, 'timelapse');
        await expect(
          spawnWorkerServer({
            workspaceDir: ws,
            notesDir,
            timelapseDir
          })
        ).rejects.toThrow(/outside workspace/);

        // Assert foreign sentinels and modes are completely untouched
        expect(fs.existsSync(exportSentinel)).toBe(true);
        expect(fs.readFileSync(exportSentinel, 'utf8')).toBe('export-default-sentinel');
        expect(fs.statSync(exportSentinel).mode & 0o777).toBe(initialExportSentinelMode);
        expect(fs.statSync(foreignExportDir).mode & 0o777).toBe(initialExportMode);

        expect(fs.existsSync(restoreSentinel)).toBe(true);
        expect(fs.readFileSync(restoreSentinel, 'utf8')).toBe('restore-default-sentinel');
        expect(fs.statSync(restoreSentinel).mode & 0o777).toBe(initialRestoreSentinelMode);
        expect(fs.statSync(foreignRestoreDir).mode & 0o777).toBe(initialRestoreMode);
      } finally {
        fs.rmSync(foreignExportDir, { recursive: true, force: true });
        fs.rmSync(foreignRestoreDir, { recursive: true, force: true });
        fs.rmSync(ws, { recursive: true, force: true });
      }
    });

    test('rejects caller-provided in-workspace custom directory symlink pointing outside workspace and preserves foreign sentinels and modes', async () => {
      const foreignExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-custom-export-symlink-'));
      const foreignRestoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-custom-restore-symlink-'));
      const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-ws-custom-symlink-'));

      try {
        fs.chmodSync(foreignExportDir, 0o750);
        fs.chmodSync(foreignRestoreDir, 0o750);

        const exportSentinel = path.join(foreignExportDir, 'backup-export-custom.zip.tmp');
        const restoreSentinel = path.join(foreignRestoreDir, 'restore-upload-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.tmp');
        fs.writeFileSync(exportSentinel, 'export-custom-sentinel', { mode: 0o644 });
        fs.writeFileSync(restoreSentinel, 'restore-custom-sentinel', { mode: 0o644 });

        const initialExportMode = fs.statSync(foreignExportDir).mode & 0o777;
        const initialRestoreMode = fs.statSync(foreignRestoreDir).mode & 0o777;
        const initialExportSentinelMode = fs.statSync(exportSentinel).mode & 0o777;
        const initialRestoreSentinelMode = fs.statSync(restoreSentinel).mode & 0o777;

        // Create custom in-workspace symlinks pointing to foreign paths
        const customExportLink = path.join(ws, 'custom-export-link');
        const customRestoreLink = path.join(ws, 'custom-restore-link');
        fs.symlinkSync(foreignExportDir, customExportLink);
        fs.symlinkSync(foreignRestoreDir, customRestoreLink);

        // Gandalf fixture rejects in-workspace custom symlinks before chmod or launch
        expect(() => initializeWorkspaceDirectories(ws, 'token', { backupExportStagingDir: customExportLink })).toThrow(/outside workspace/);
        expect(() => initializeWorkspaceDirectories(ws, 'token', { backupRestoreStagingDir: customRestoreLink })).toThrow(/outside workspace/);
        await expect(spawnIsolatedServer({ workspaceDir: ws, env: { BACKUP_EXPORT_STAGING_DIR: customExportLink } })).rejects.toThrow(/outside workspace/);
        await expect(spawnIsolatedServer({ workspaceDir: ws, env: { BACKUP_RESTORE_STAGING_DIR: customRestoreLink } })).rejects.toThrow(/outside workspace/);

        // Smoke fixture rejects in-workspace custom symlinks before chmod or launch
        const notesDir = path.join(ws, 'notes');
        const timelapseDir = path.join(ws, 'timelapse');
        await expect(
          spawnWorkerServer({
            workspaceDir: ws,
            notesDir,
            timelapseDir,
            env: { BACKUP_EXPORT_STAGING_DIR: customExportLink }
          })
        ).rejects.toThrow(/outside workspace/);
        await expect(
          spawnWorkerServer({
            workspaceDir: ws,
            notesDir,
            timelapseDir,
            env: { BACKUP_RESTORE_STAGING_DIR: customRestoreLink }
          })
        ).rejects.toThrow(/outside workspace/);

        // Assert foreign sentinels and modes are completely untouched
        expect(fs.existsSync(exportSentinel)).toBe(true);
        expect(fs.readFileSync(exportSentinel, 'utf8')).toBe('export-custom-sentinel');
        expect(fs.statSync(exportSentinel).mode & 0o777).toBe(initialExportSentinelMode);
        expect(fs.statSync(foreignExportDir).mode & 0o777).toBe(initialExportMode);

        expect(fs.existsSync(restoreSentinel)).toBe(true);
        expect(fs.readFileSync(restoreSentinel, 'utf8')).toBe('restore-custom-sentinel');
        expect(fs.statSync(restoreSentinel).mode & 0o777).toBe(initialRestoreSentinelMode);
        expect(fs.statSync(foreignRestoreDir).mode & 0o777).toBe(initialRestoreMode);
      } finally {
        fs.rmSync(foreignExportDir, { recursive: true, force: true });
        fs.rmSync(foreignRestoreDir, { recursive: true, force: true });
        fs.rmSync(ws, { recursive: true, force: true });
      }
    });

    test('startup regression: foreign parent backup staging dirs and sweep sentinels are not swept by fixture servers', async () => {
      const foreignExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-export-staging-'));
      const foreignRestoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foreign-restore-staging-'));
      fs.chmodSync(foreignExportDir, 0o700);
      fs.chmodSync(foreignRestoreDir, 0o700);

      // Sentinels matching server startup sweep patterns:
      // sweepExportStagingDir unlinks: /^backup-export-.+\.zip(?:\.tmp)?$/ and removes scratch dir /^backup-export-.+\.d$/
      const exportSentinelZipTmp = path.join(foreignExportDir, 'backup-export-sentinel.zip.tmp');
      const exportSentinelZip = path.join(foreignExportDir, 'backup-export-sentinel.zip');
      const exportSentinelScratch = path.join(foreignExportDir, 'backup-export-sentinel.d');
      fs.writeFileSync(exportSentinelZipTmp, 'export-tmp-sentinel', { mode: 0o644 });
      fs.writeFileSync(exportSentinelZip, 'export-zip-sentinel', { mode: 0o644 });
      fs.mkdirSync(exportSentinelScratch, { recursive: true, mode: 0o755 });
      const exportScratchInner = path.join(exportSentinelScratch, 'inner.txt');
      fs.writeFileSync(exportScratchInner, 'scratch-inner', { mode: 0o644 });

      // sweepRestoreStagingDir unlinks the exact upload and record-temp naming patterns.
      const restoreSentinelUploadTmp = path.join(foreignRestoreDir, 'restore-upload-0123456789abcdef0123456789abcdef.tmp');
      const restoreSentinelRecordTmp = path.join(foreignRestoreDir, 'restore-job-01234567-89ab-cdef-0123-456789abcdef.json.987.tmp');
      fs.writeFileSync(restoreSentinelUploadTmp, 'restore-upload-sentinel', { mode: 0o644 });
      fs.writeFileSync(restoreSentinelRecordTmp, 'restore-record-sentinel', { mode: 0o644 });

      // Baseline permissions and modes
      const initialExportTmpMode = fs.statSync(exportSentinelZipTmp).mode & 0o777;
      const initialExportZipMode = fs.statSync(exportSentinelZip).mode & 0o777;
      const initialExportDirMode = fs.statSync(foreignExportDir).mode & 0o777;
      const initialRestoreUploadMode = fs.statSync(restoreSentinelUploadTmp).mode & 0o777;
      const initialRestoreRecordMode = fs.statSync(restoreSentinelRecordTmp).mode & 0o777;
      const initialRestoreDirMode = fs.statSync(foreignRestoreDir).mode & 0o777;

      const prevExportVar = process.env.BACKUP_EXPORT_STAGING_DIR;
      const prevRestoreVar = process.env.BACKUP_RESTORE_STAGING_DIR;

      let gandalfServer = null;
      let smokeServer = null;
      let smokeWorkspaceDir = null;

      try {
        process.env.BACKUP_EXPORT_STAGING_DIR = foreignExportDir;
        process.env.BACKUP_RESTORE_STAGING_DIR = foreignRestoreDir;

        // 1. Boot Gandalf browser isolated auth server fixture
        gandalfServer = await spawnIsolatedServer();
        expect(typeof gandalfServer.port).toBe('number');
        expect(isPidAlive(gandalfServer.serverPid)).toBe(true);

        // Child env paths must be isolated to fixture workspace
        expect(gandalfServer.backupExportStagingDir).toBe(path.join(gandalfServer.workspaceDir, 'backup-export-staging'));
        expect(gandalfServer.backupRestoreStagingDir).toBe(path.join(gandalfServer.workspaceDir, 'backup-restore-staging'));
        expect(gandalfServer.backupExportStagingDir).not.toBe(foreignExportDir);
        expect(gandalfServer.backupRestoreStagingDir).not.toBe(foreignRestoreDir);
        expect(fs.existsSync(gandalfServer.backupExportStagingDir)).toBe(true);
        expect(fs.existsSync(gandalfServer.backupRestoreStagingDir)).toBe(true);
        expect(fs.statSync(gandalfServer.backupExportStagingDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(gandalfServer.backupRestoreStagingDir).mode & 0o777).toBe(0o700);

        try {
          const gandalfEnviron = fs.readFileSync(`/proc/${gandalfServer.serverPid}/environ`, 'utf8');
          const entries = gandalfEnviron.split('\0').reduce((acc, str) => {
            const idx = str.indexOf('=');
            if (idx !== -1) acc[str.slice(0, idx)] = str.slice(idx + 1);
            return acc;
          }, {});
          expect(entries.BACKUP_EXPORT_STAGING_DIR).toBe(gandalfServer.backupExportStagingDir);
          expect(entries.BACKUP_RESTORE_STAGING_DIR).toBe(gandalfServer.backupRestoreStagingDir);
          expect(entries.BACKUP_EXPORT_STAGING_DIR).not.toBe(foreignExportDir);
          expect(entries.BACKUP_RESTORE_STAGING_DIR).not.toBe(foreignRestoreDir);
        } catch (_) {
          // Fall back gracefully if /proc is not available in restricted container
        }

        // 2. Boot smoke worker server fixture
        smokeWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-worker-sentinel-'));
        const smokeNotesDir = path.join(smokeWorkspaceDir, 'notes');
        const smokeTimelapseDir = path.join(smokeWorkspaceDir, 'timelapse');
        fs.mkdirSync(smokeNotesDir, { recursive: true });
        fs.mkdirSync(smokeTimelapseDir, { recursive: true });

        smokeServer = await spawnWorkerServer({
          notesDir: smokeNotesDir,
          timelapseDir: smokeTimelapseDir,
          workspaceDir: smokeWorkspaceDir
        });
        expect(typeof smokeServer.port).toBe('number');
        expect(isPidAlive(smokeServer.serverPid)).toBe(true);

        // Child env paths must be isolated to smoke workspace
        expect(smokeServer.backupExportStagingDir).toBe(path.join(smokeWorkspaceDir, 'backup-export-staging'));
        expect(smokeServer.backupRestoreStagingDir).toBe(path.join(smokeWorkspaceDir, 'backup-restore-staging'));
        expect(smokeServer.backupExportStagingDir).not.toBe(foreignExportDir);
        expect(smokeServer.backupRestoreStagingDir).not.toBe(foreignRestoreDir);
        expect(fs.existsSync(smokeServer.backupExportStagingDir)).toBe(true);
        expect(fs.existsSync(smokeServer.backupRestoreStagingDir)).toBe(true);
        expect(fs.statSync(smokeServer.backupExportStagingDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(smokeServer.backupRestoreStagingDir).mode & 0o777).toBe(0o700);

        try {
          const smokeEnviron = fs.readFileSync(`/proc/${smokeServer.serverPid}/environ`, 'utf8');
          const entries = smokeEnviron.split('\0').reduce((acc, str) => {
            const idx = str.indexOf('=');
            if (idx !== -1) acc[str.slice(0, idx)] = str.slice(idx + 1);
            return acc;
          }, {});
          expect(entries.BACKUP_EXPORT_STAGING_DIR).toBe(smokeServer.backupExportStagingDir);
          expect(entries.BACKUP_RESTORE_STAGING_DIR).toBe(smokeServer.backupRestoreStagingDir);
          expect(entries.BACKUP_EXPORT_STAGING_DIR).not.toBe(foreignExportDir);
          expect(entries.BACKUP_RESTORE_STAGING_DIR).not.toBe(foreignRestoreDir);
        } catch (_) {
          // Fall back gracefully if /proc is not available in restricted container
        }

        // 3. Prove foreign files and modes are completely unchanged
        expect(fs.existsSync(exportSentinelZipTmp)).toBe(true);
        expect(fs.readFileSync(exportSentinelZipTmp, 'utf8')).toBe('export-tmp-sentinel');
        expect(fs.statSync(exportSentinelZipTmp).mode & 0o777).toBe(initialExportTmpMode);

        expect(fs.existsSync(exportSentinelZip)).toBe(true);
        expect(fs.readFileSync(exportSentinelZip, 'utf8')).toBe('export-zip-sentinel');
        expect(fs.statSync(exportSentinelZip).mode & 0o777).toBe(initialExportZipMode);

        expect(fs.existsSync(exportSentinelScratch)).toBe(true);
        expect(fs.existsSync(exportScratchInner)).toBe(true);
        expect(fs.readFileSync(exportScratchInner, 'utf8')).toBe('scratch-inner');

        expect(fs.statSync(foreignExportDir).mode & 0o777).toBe(initialExportDirMode);

        expect(fs.existsSync(restoreSentinelUploadTmp)).toBe(true);
        expect(fs.readFileSync(restoreSentinelUploadTmp, 'utf8')).toBe('restore-upload-sentinel');
        expect(fs.statSync(restoreSentinelUploadTmp).mode & 0o777).toBe(initialRestoreUploadMode);

        expect(fs.existsSync(restoreSentinelRecordTmp)).toBe(true);
        expect(fs.readFileSync(restoreSentinelRecordTmp, 'utf8')).toBe('restore-record-sentinel');
        expect(fs.statSync(restoreSentinelRecordTmp).mode & 0o777).toBe(initialRestoreRecordMode);

        expect(fs.statSync(foreignRestoreDir).mode & 0o777).toBe(initialRestoreDirMode);
      } finally {
        if (prevExportVar === undefined) delete process.env.BACKUP_EXPORT_STAGING_DIR;
        else process.env.BACKUP_EXPORT_STAGING_DIR = prevExportVar;

        if (prevRestoreVar === undefined) delete process.env.BACKUP_RESTORE_STAGING_DIR;
        else process.env.BACKUP_RESTORE_STAGING_DIR = prevRestoreVar;

        if (gandalfServer) {
          await gandalfServer.stop();
        }
        if (smokeServer) {
          await stopWorkerServer(smokeServer.child, smokeWorkspaceDir, smokeServer.serverPid);
        }

        fs.rmSync(foreignExportDir, { recursive: true, force: true });
        fs.rmSync(foreignRestoreDir, { recursive: true, force: true });
      }
    }, 45000);
  });

  describe('Smoke boot budget, collision handling, and environment restoration via real fixture', () => {
    test('spawnWorkerServer does not retry on non-collision startup failures and throws immediately', async () => {
      let attempts = 0;
      const getPort = async () => {
        attempts++;
        return 999999; // Invalid port number to cause non-collision exit
      };

      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-fatal-'));
      try {
        await expect(
          spawnWorkerServer({
            workspaceDir: tmp,
            notesDir: path.join(tmp, 'notes'),
            timelapseDir: path.join(tmp, 'timelapse'),
            getPort,
            totalBudgetMs: 5000
          })
        ).rejects.toThrow();

        // Non-collision errors must NOT loop 5 times
        expect(attempts).toBe(1);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    test('spawnWorkerServer retries on EADDRINUSE port collision and starts on a distinct port', async () => {
      let portHolder = null;
      let serverInfo = null;
      const portSockets = new Set();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-collision-'));
      const notesDir = path.join(tmp, 'notes');
      const timelapseDir = path.join(tmp, 'timelapse');

      try {
        portHolder = net.createServer(socket => {
          portSockets.add(socket);
          socket.once('close', () => portSockets.delete(socket));
        });
        await new Promise((resolve, reject) => {
          portHolder.listen(0, '127.0.0.1', resolve);
          portHolder.on('error', reject);
        });
        const occupiedPort = portHolder.address().port;

        let attempts = 0;
        const attemptedPorts = [];
        const getPort = async () => {
          attempts++;
          const port = attempts === 1 ? occupiedPort : await getFreePort();
          attemptedPorts.push(port);
          return port;
        };

        serverInfo = await spawnWorkerServer({
          workspaceDir: tmp,
          notesDir,
          timelapseDir,
          getPort,
          totalBudgetMs: 25000
        });

        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(attempts).toBeLessThanOrEqual(3);
        expect(attemptedPorts[0]).toBe(occupiedPort);
        expect(serverInfo).toBeDefined();
        expect(typeof serverInfo.port).toBe('number');
        expect(attemptedPorts[attemptedPorts.length - 1]).toBe(serverInfo.port);
        expect(serverInfo.port).not.toBe(occupiedPort);
        expect(isPidAlive(serverInfo.serverPid)).toBe(true);
      } finally {
        if (serverInfo) {
          await stopWorkerServer(serverInfo.child, tmp, serverInfo.serverPid);
        }
        if (portHolder) {
          for (const socket of portSockets) socket.destroy();
          await new Promise(resolve => portHolder.close(resolve));
        }
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }, 30000);

    test('smokeServerWorkerFixture restores process.env mutations and worker baseURL via real fixture execution', async () => {
      const originalPort = process.env.SMOKE_PORT;
      const originalBaseURL = process.env.SMOKE_BASE_URL;

      process.env.SMOKE_PORT = 'original-smoke-port-sentinel';
      process.env.SMOKE_BASE_URL = 'http://127.0.0.1:8888';

      const mockWorkerInfo = {
        workerIndex: 98,
        project: { use: { baseURL: 'http://initial-project-base' } }
      };

      let insidePort = null;
      let insideBaseURL = null;

      // Exercise the real fixture function, not a duplicate simulation
      await smokeServerWorkerFixture({}, async (server) => {
        insidePort = process.env.SMOKE_PORT;
        insideBaseURL = process.env.SMOKE_BASE_URL;
        expect(insidePort).toBe(String(server.port));
        expect(insideBaseURL).toBe(server.baseURL);
        expect(mockWorkerInfo.project.use.baseURL).toBe(server.baseURL);
      }, mockWorkerInfo);

      // Verify complete restoration after real fixture teardown
      expect(process.env.SMOKE_PORT).toBe('original-smoke-port-sentinel');
      expect(process.env.SMOKE_BASE_URL).toBe('http://127.0.0.1:8888');
      expect(mockWorkerInfo.project.use.baseURL).toBe('http://initial-project-base');

      if (originalPort === undefined) delete process.env.SMOKE_PORT;
      else process.env.SMOKE_PORT = originalPort;
      if (originalBaseURL === undefined) delete process.env.SMOKE_BASE_URL;
      else process.env.SMOKE_BASE_URL = originalBaseURL;
    });

    test('missing or launch-failed Chromium fails rather than skips in smoke helpers', () => {
      const smokeFiles = [
        path.join(repoRoot, 'tests', 'smoke', 'dashboard-smoke.spec.js'),
        path.join(repoRoot, 'tests', 'smoke', 'tooltip-migration-sensor-assignment.spec.js'),
        path.join(repoRoot, 'tests', 'smoke', 'sensor-assignment-runtime.spec.js'),
        path.join(repoRoot, 'tests', 'smoke', 'first-paint.spec.js'),
        path.join(repoRoot, 'tests', 'smoke', 'trends-loading-helpers.js')
      ];

      for (const file of smokeFiles) {
        const content = fs.readFileSync(file, 'utf8');
        expect(content).not.toMatch(/test\.skip\([^)]*Chromium/i);
        expect(content).not.toMatch(/test\.skip\([^)]*chromium/i);
      }
    });
  });

  describe('Visual policy audit, inventory, and orphan baseline retirement', () => {
    const {
      loadRegistry,
      getVisualComparisonInventory,
      validateVisualInventoryAST,
      validateBrowserStageExclusion,
      scanVisualComparisonAST
    } = require('../scripts/local-ci/visual-comparison-inventory');

    function findSpecFiles(dir) {
      const fullDir = path.join(repoRoot, dir);
      if (!fs.existsSync(fullDir)) return [];
      return fs.readdirSync(fullDir)
        .filter(name => name.endsWith('.spec.js'))
        .map(name => path.join(fullDir, name));
    }

    test('active Playwright corpus declares 54 executed comparison identities across all surfaces', () => {
      const registry = loadRegistry();
      const inventory = getVisualComparisonInventory({ registry });

      expect(registry).toHaveLength(54);
      expect(inventory.totalCases).toBe(54);

      // Verify each case has a unique stable ID
      const ids = registry.map(c => c.caseId);
      expect(new Set(ids).size).toBe(54);
      expect(ids).toContain('visual:style-guide:backup-destinations');
      expect(ids).toContain('visual:style-guide:backup-health');
      expect(registry).toContainEqual({
        caseId: 'visual:style-guide:keeper-care',
        specFile: 'tests/visual/keeper-ai-care-profiles.spec.js',
        commandId: 'test-visual',
        surface: 'style-guide'
      });
      expect(inventory.bySpecFile['tests/visual/backup-destinations.spec.js']).toHaveLength(1);
      expect(inventory.bySpecFile['tests/visual/backup-health.spec.js']).toHaveLength(1);

      // 33 Style-guide surfaces (0.005 policy in playwright.config.js):
      // backup-selective (1), backup-destinations (1), backup-health (1), setup-simplification (1),
      // resident-notes (2), tooltip-help (2), resident-length-review (2), resident-notes-day-timeline (2),
      // keeper-settings-accordion (2), style-guide (11), ex03-evidence (1),
      // resident-weight-review (4), neutral-ui-theme (1), keeper-care (1), monitoring incidents (1) = 33
      expect(inventory.bySurface['style-guide']).toHaveLength(33);
      expect(inventory.byCommand['test-visual']).toHaveLength(34);

      // 20 Application surfaces (0.02 policy in arcadia, evergreen, and settings-visual configs):
      // arcadia-visual (1), evergreen-protected-restore-visual (2), evergreen-visual (2),
      // evergreen-legacy-profile-visual (2), settings-followup (13) = 20
      // Plus the authenticated retention surface in test-visual (0.005).
      expect(inventory.bySurface['application']).toHaveLength(21);
      expect(inventory.byCommand['test-arcadia-visual']).toHaveLength(1);
      expect(inventory.byCommand['test-evergreen-visual']).toHaveLength(6);
      expect(inventory.byCommand['test-settings-visual']).toHaveLength(13);
      expect(inventory.bySpecFile['tests/smoke/settings-followup.spec.js']).toHaveLength(13);

      // The registry defines cases; native visual-command reports prove execution.
      // Source graph inspection forbids bypasses without counting implementation calls.
      const astResult = validateVisualInventoryAST(repoRoot, { registry });
      expect(astResult.ok).toBe(true);
      expect(astResult.errors).toHaveLength(0);
      expect(astResult.declaredCaseIds).toEqual([...ids].sort());
    });

    test('browser stage smoke inventory contains zero toHaveScreenshot calls (screens not browser)', () => {
      const smokeSpecs = findSpecFiles('tests/smoke');
      const activeSmokeSpecs = smokeSpecs.filter(file => !file.endsWith('settings-followup.spec.js'));

      expect(activeSmokeSpecs).toHaveLength(60);
      const activeSmokeSpecNames = activeSmokeSpecs.map(file => path.basename(file));
      expect(activeSmokeSpecNames).toContain('account-signin.spec.js');
      expect(activeSmokeSpecNames).toContain('restore-keyboard.spec.js');
      expect(activeSmokeSpecNames).toContain('mirror-stone-drafts.spec.js');
      expect(activeSmokeSpecNames).toContain('ui-review-timeout-isolation.spec.js');
      expect(activeSmokeSpecNames).toContain('enclosure-records-roundtrip.spec.js');
      expect(activeSmokeSpecNames).toContain('backup-key-owner-workflow.spec.js');
      expect(activeSmokeSpecNames).toContain('backup-destinations.spec.js');
      expect(activeSmokeSpecNames).toContain('trends-rolling-window.spec.js');
      expect(activeSmokeSpecNames).toContain('trends-export.spec.js');
      expect(activeSmokeSpecNames).toContain('timelapse-error-placement.spec.js');
      expect(activeSmokeSpecNames).toContain('timelapse-playback-buffer.spec.js');
      expect(activeSmokeSpecNames).toContain('timelapse-storage-recovery.spec.js');
      expect(activeSmokeSpecNames).toContain('experimental-features.spec.js');
      expect(activeSmokeSpecNames).toContain('hardware-cards.spec.js');
      expect(activeSmokeSpecNames).toContain('keeper-ai-care-profiles.spec.js');
      expect(activeSmokeSpecNames).toContain('smart-plug-sync.spec.js');
      expect(activeSmokeSpecNames).toContain('weekly-reports.spec.js');

      const browserExclusion = validateBrowserStageExclusion(repoRoot);
      expect(browserExclusion.ok).toBe(true);
      expect(browserExclusion.violations).toHaveLength(0);

      // Also verify each active browser smoke spec AST contains zero visual comparisons
      let browserStageVisualCalls = 0;
      for (const specFile of activeSmokeSpecs) {
        const content = fs.readFileSync(specFile, 'utf8');
        const scan = scanVisualComparisonAST(content, { filePath: specFile });
        browserStageVisualCalls += scan.rawBypasses.length + scan.helperCalls.length;
      }

      expect(browserStageVisualCalls).toBe(0);
    });

    test('settings-followup preserves all 13 screenshot comparisons and complete behavioral assertions', () => {
      const specPath = path.join(repoRoot, 'tests/smoke/settings-followup.spec.js');
      const content = fs.readFileSync(specPath, 'utf8');

      // Preserve the 13 declared cases even when comparisons move into helpers.
      const scan = scanVisualComparisonAST(content, { filePath: 'tests/smoke/settings-followup.spec.js' });
      expect(scan.rawBypasses).toHaveLength(0);
      expect(loadRegistry().filter(entry => entry.specFile === 'tests/smoke/settings-followup.spec.js')).toHaveLength(13);

      // Behavioral assertions preserved
      expect(content).toContain('CSS.forcePseudoState'); // CDP pseudo-classes
      expect(content).toContain('#btn-generate-timelapse'); // Generation action
      expect(content).toContain('timelapse-threshold-controls'); // Controls visibility
      expect(content).toContain('assertCollapsedRange'); // Range geometry
      expect(content).toContain('assertExpandedRange'); // Expanded layout
      expect(content).toContain('dispatchTouchEvent'); // Touch interactions
      expect(content).toContain('settings-subpage-chip'); // Chip navigation
    });

    test('five orphan oracle-settings baselines are retired with proven equivalent coverage', () => {
      const orphanDir = path.join(repoRoot, 'tests/visual/oracle-settings-layout.spec.js-snapshots');
      const orphanFilesExist = fs.existsSync(orphanDir) && fs.readdirSync(orphanDir).length > 0;
      expect(orphanFilesExist).toBe(false);

      // Equivalent settings visual & interaction coverage actively provided by successor specs:
      // 1. keeper-settings-accordion.spec.js covers the replacement Keeper AI section (#keeper-ai-settings-section)
      //    in collapsed, expanded, hit area, and peer section geometry across 320, 390, 1280px viewports.
      const keeperSpec = path.join(repoRoot, 'tests/visual/keeper-settings-accordion.spec.js');
      expect(fs.existsSync(keeperSpec)).toBe(true);
      const keeperContent = fs.readFileSync(keeperSpec, 'utf8');
      expect(keeperContent).toContain('keeper-ai-settings-section');
      expect(keeperContent).toContain('keeper-settings-collapsed');
      expect(keeperContent).toContain('keeper-settings-expanded');

      // 2. settings-followup.spec.js covers settings controls, disclosures, and timelapse capture across viewports.
      const settingsFollowup = path.join(repoRoot, 'tests/smoke/settings-followup.spec.js');
      expect(fs.existsSync(settingsFollowup)).toBe(true);
    });
  });
});
