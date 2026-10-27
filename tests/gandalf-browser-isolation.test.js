'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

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
  signalPid
} = require('./helpers/gandalf-browser-fixture');

const {
  spawnWorkerServer,
  smokeServerWorkerFixture,
  stopWorkerServer,
  isPidAlive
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
    test('initializeWorkspaceDirectories creates all 7 sibling authority and install roots inside workspace', () => {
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
    function findSpecFiles(dir) {
      const fullDir = path.join(repoRoot, dir);
      if (!fs.existsSync(fullDir)) return [];
      return fs.readdirSync(fullDir)
        .filter(name => name.endsWith('.spec.js'))
        .map(name => path.join(fullDir, name));
    }

    test('active Playwright corpus has exactly 49 toHaveScreenshot calls across all surfaces', () => {
      const specDirs = ['tests/visual', 'tests/arcadia-browser', 'tests/evergreen-browser', 'tests/smoke'];
      const allSpecs = specDirs.flatMap(findSpecFiles);

      let totalCalls = 0;
      const callsByFile = {};

      for (const specFile of allSpecs) {
        const content = fs.readFileSync(specFile, 'utf8');
        const matches = content.match(/\.toHaveScreenshot\b/g);
        if (matches) {
          const relPath = path.relative(repoRoot, specFile);
          callsByFile[relPath] = matches.length;
          totalCalls += matches.length;
        }
      }

      // Exactly 49 toHaveScreenshot calls across active specs
      expect(totalCalls).toBe(49);

      // 29 Style-guide surfaces (0.005 policy in playwright.config.js):
      // backup-selective (1), setup-simplification (1), resident-notes (2), tooltip-help (2),
      // resident-length-review (2), resident-notes-day-timeline (2), keeper-settings-accordion (2),
      // style-guide (11), ex03-evidence (1), resident-weight-review (4), neutral-ui-theme (1) = 29
      const styleGuideCalls = Object.entries(callsByFile)
        .filter(([file]) => file.startsWith('tests/visual/'))
        .reduce((sum, [, count]) => sum + count, 0);
      expect(styleGuideCalls).toBe(29);

      // 20 Application surfaces (0.02 policy in arcadia, evergreen, and settings-visual configs):
      // arcadia-visual (1), evergreen-protected-restore-visual (2), evergreen-visual (2),
      // evergreen-legacy-profile-visual (2), settings-followup (13) = 20
      const appCalls = Object.entries(callsByFile)
        .filter(([file]) => !file.startsWith('tests/visual/'))
        .reduce((sum, [, count]) => sum + count, 0);
      expect(appCalls).toBe(20);
      expect(callsByFile['tests/smoke/settings-followup.spec.js']).toBe(13);
    });

    test('browser stage smoke inventory contains zero toHaveScreenshot calls (screens not browser)', () => {
      const smokeSpecs = findSpecFiles('tests/smoke');
      const activeSmokeSpecs = smokeSpecs.filter(file => !file.endsWith('settings-followup.spec.js'));

      // 32 active smoke spec files in browser stage
      expect(activeSmokeSpecs.length).toBe(32);

      let browserStageScreenshots = 0;
      for (const specFile of activeSmokeSpecs) {
        const content = fs.readFileSync(specFile, 'utf8');
        const matches = content.match(/\.toHaveScreenshot\b/g);
        if (matches) browserStageScreenshots += matches.length;
      }

      expect(browserStageScreenshots).toBe(0);
    });

    test('settings-followup preserves all 13 screenshot comparisons and complete behavioral assertions', () => {
      const specPath = path.join(repoRoot, 'tests/smoke/settings-followup.spec.js');
      const content = fs.readFileSync(specPath, 'utf8');

      // 13 screenshot comparisons
      const screenshots = content.match(/\.toHaveScreenshot\b/g);
      expect(screenshots).toHaveLength(13);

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
