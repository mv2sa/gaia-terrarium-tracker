'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  analyzeChangeImpact,
  CONTRACT_CATEGORIES,
  CATEGORY_CHECKS,
  classifyPath,
  resolveCommitOid,
  CONTROLLED_GIT_ENV
} = require('../scripts/delivery/change-impact');
const {
  frontendAdvisory,
  projectFrontendAdvisory
} = require('../scripts/delivery/frontend-journeys');

const cleanupDirs = [];
afterEach(() => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
});

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'change-impact-git-'));
  cleanupDirs.push(dir);

  const git = (args) => execFileSync('/usr/bin/git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@test.local',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'committer@test.local'
    }
  });

  git(['init', '-b', 'master']);
  git(['config', 'user.name', 'Test Committer']);
  git(['config', 'user.email', 'committer@test.local']);

  // Commit 1: base
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-app', version: '1.0.0' }) + '\n');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lib', 'source-ownership.js'), '// source ownership inventory\n');
  fs.writeFileSync(path.join(dir, 'lib', 'resident-care-backup.js'), '// care backup\n');
  fs.mkdirSync(path.join(dir, 'docs', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'projects', 'project-test.md'), '# Project Test\n');
  fs.mkdirSync(path.join(dir, 'scripts', 'release-ci'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'release-ci', 'evergreen-rename-manifest.js'), '// rename manifest\n');

  git(['add', '.']);
  git(['commit', '-m', 'Initial base commit']);
  const baseOid = git(['rev-parse', 'HEAD']).trim();

  // Commit 2: head with updates and a new file
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'test-app', version: '1.0.1' }) + '\n');
  fs.writeFileSync(path.join(dir, 'lib', 'source-ownership.js'), '// updated source ownership\n');
  fs.writeFileSync(path.join(dir, 'docs', 'projects', 'project-test.md'), '# Project Test Updated\n');
  fs.writeFileSync(path.join(dir, 'unmapped-file.txt'), 'random unassessed file\n');

  git(['add', '.']);
  git(['commit', '-m', 'Head commit with changes']);
  const headOid = git(['rev-parse', 'HEAD']).trim();

  return { dir, baseOid, headOid, git };
}

describe('change-impact diagnostic lane', () => {
  test('actual care source inventory identifies all five affected selections and actual resident boundaries', () => {
    const { dir, baseOid, headOid } = createTempGitRepo();
    const result = analyzeChangeImpact({ base: baseOid, commit: headOid, cwd: dir });
    expect(Object.keys(result.affectedCareSelections)).toEqual(['v7', 'v8', 'v9', 'v10', 'v11']);
    for (const affected of Object.values(result.affectedCareSelections)) {
      expect(affected).toContain('package.json');
      expect(affected).toContain('lib/source-ownership.js');
    }
    expect(result.bindingRefreshRequired).toBe(true);
    expect(result.priorPreimageComparisonRequired).toBe(true);
    expect(classifyPath('lib/services/diagnostic.js')).toContain('resident');
    expect(classifyPath('scripts/delivery/source-command.js')).toContain('inventory');
  });

  test('source inventory contracts classify care for lib/source-ownership.js and package.json', () => {
    // Both lib/source-ownership.js and package.json must be classified under care!
    expect(classifyPath('lib/source-ownership.js')).toContain('care');
    expect(classifyPath('lib/source-ownership.js')).toContain('inventory');

    expect(classifyPath('package.json')).toContain('care');
    expect(classifyPath('package.json')).toContain('manifest');

    expect(classifyPath('lib/resident-care-backup.js')).toContain('care');
    expect(classifyPath('lib/resident-note-ledger.js')).toContain('care');
    expect(classifyPath('lib/bioactive.js')).toContain('care');
  });

  test('URL category matches historical retained link classification docs, not generic routes', () => {
    expect(classifyPath('scripts/release-ci/evergreen-rename-manifest.js')).toContain('URL');
    expect(classifyPath('scripts/release-ci/check-evergreen-rename.js')).toContain('URL');
    expect(classifyPath('docs/projects/project-documentation-accuracy.md')).toContain('URL');
    expect(classifyPath('docs/features/blue-whale-bw07-deployment-runbook.md')).toContain('URL');
    expect(classifyPath('Dockerfile')).toContain('URL');

    // Generic routes are NOT URL retained link classifications
    expect(classifyPath('routes/data-export.js')).not.toContain('URL');
  });

  test('category checks are exact command manifest IDs from scripts/local-ci/command-manifest.js', () => {
    const manifestFile = path.resolve(__dirname, '../scripts/local-ci/command-manifest.js');
    const manifestContent = fs.readFileSync(manifestFile, 'utf8');

    for (const cat of CONTRACT_CATEGORIES) {
      const checks = CATEGORY_CHECKS[cat];
      expect(Array.isArray(checks)).toBe(true);
      expect(checks.length).toBeGreaterThan(0);
      for (const check of checks) {
        // Every check ID must be declared in command-manifest.js or be 'test'
        expect(check === 'test' || manifestContent.includes(`id: '${check}'`)).toBe(true);
      }
    }
  });

  test('resolves exact commit OIDs before diff and rejects tree, blob, or malformed refs', () => {
    const repo = createTempGitRepo();

    // Valid commit refs resolve to 40-char lowercase hex
    const resolvedBase = resolveCommitOid(repo.baseOid, repo.git, repo.dir);
    expect(resolvedBase).toBe(repo.baseOid);

    // Tree OID must be rejected
    const treeOid = repo.git(['rev-parse', `${repo.baseOid}^{tree}`]).trim();
    expect(() => {
      resolveCommitOid(treeOid, repo.git, repo.dir);
    }).toThrow();

    // Option flags or malformed refs must be rejected
    expect(() => {
      resolveCommitOid('-bad-flag', repo.git, repo.dir);
    }).toThrow();
  });

  test('runs on real Git repository: NUL diff, authentic preimages, honest digest labeling', () => {
    const repo = createTempGitRepo();

    const res = analyzeChangeImpact({
      base: repo.baseOid,
      commit: repo.headOid,
      cwd: repo.dir
    });

    expect(res.readOnly).toBe(true);
    expect(res.authority).toBe(false);
    expect(res.base).toBe(repo.baseOid);
    expect(res.commit).toBe(repo.headOid);

    // Changed files
    expect(res.changedFiles).toContain('package.json');
    expect(res.changedFiles).toContain('lib/source-ownership.js');
    expect(res.changedFiles).toContain('docs/projects/project-test.md');
    expect(res.changedFiles).toContain('unmapped-file.txt');

    // Both package.json and lib/source-ownership.js bound to care
    expect(res.bindings.care).toContain('package.json');
    expect(res.bindings.care).toContain('lib/source-ownership.js');
    expect(res.impactedCategories).toContain('care');
    expect(res.impactedCategories).toContain('manifest');
    expect(res.impactedCategories).toContain('inventory');
    expect(res.impactedCategories).toContain('project');

    // Preimage proofs
    const pkgProof = res.preimageProofs.find(p => p.path === 'package.json');
    expect(pkgProof.priorPreimageAvailable).toBe(true);
    expect(pkgProof.priorPreimageProof).toBe('verified');
    expect(pkgProof.canProposeBinding).toBe(false); // honest: file digests are NOT care contract bindings
    expect(pkgProof.fileDigest.algorithm).toBe('sha256');
    expect(pkgProof.fileDigest.oldDigest).toBeDefined();
    expect(pkgProof.fileDigest.newDigest).toBeDefined();

    // New file (unmapped-file.txt) has no prior preimage
    const newProof = res.preimageProofs.find(p => p.path === 'unmapped-file.txt');
    expect(newProof.priorPreimageAvailable).toBe(false);
    expect(newProof.priorPreimageProof).toBe('unavailable');
    expect(newProof.fileDigest.oldDigest).toBeNull();

    // Unassessed paths and full gate contracts
    expect(res.unassessedPaths).toContain('unmapped-file.txt');
    expect(res.hasUnassessedImpact).toBe(true);
    expect(res.needsReview).toBe(true);
    expect(res.requiresFullGate).toBe(true);
    expect(res.waivesFullGate).toBe(false);
    expect(res.frontendAdvisory).toMatchObject({
      authority: false,
      selectionComplete: false,
      fullGateRequired: true,
      journeys: [],
      commands: []
    });
  });

  test('presents the actual overview camera journey for changes on either side of a rename', () => {
    const advisory = frontendAdvisory([
      'public/app/features/overview/live-camera.js',
      'public/app/features/overview/live-camera-renamed.js',
      'tests/smoke/overview-live-camera.spec.js'
    ]);

    expect(advisory.journeys.map(journey => journey.id)).toEqual([
      'overview-live-camera',
      'overview-live-monitor-mode',
      'ex03-overview-timeline',
      'ex03-composed'
    ]);
    expect(advisory.journeys[0].sourcePaths).toEqual([
      'public/app/features/overview/live-camera-renamed.js',
      'public/app/features/overview/live-camera.js',
      'tests/smoke/overview-live-camera.spec.js'
    ]);
    expect(advisory.commands[0].command).toContain('tests/smoke/overview-live-camera.spec.js');
    expect(advisory.commands[0].command).toContain('--workers=4');
    expect(advisory.commands[0].command).not.toContain('overview-live-camera-renamed.js');
  });

  test('keeps report, timelapse, and trends source families specific', () => {
    const advisory = frontendAdvisory([
      'public/app/features/reports/progress.js',
      'public/html/11-tab-settings-sensors-sighting-timelapse.html',
      'public/app/features/trends/sensor-charts.js'
    ]);

    expect(advisory.journeys.map(journey => journey.id)).toEqual([
      'reports-progress',
      'timelapse-error-placement',
      'trends-rolling-window'
    ]);
    expect(advisory.journeys.find(journey => journey.id === 'reports-progress').sourcePaths).toContain('public/app/features/reports/progress.js');
    expect(advisory.journeys.find(journey => journey.id === 'timelapse-error-placement').sourcePaths).toContain('public/html/11-tab-settings-sensors-sighting-timelapse.html');
    expect(advisory.journeys.find(journey => journey.id === 'trends-rolling-window').sourcePaths).toContain('public/app/features/trends/sensor-charts.js');
  });

  test('maps shared shell and stylesheet dependencies broadly with explicit reasons and serial visual commands', () => {
    const advisory = frontendAdvisory([
      'public/html/02-body-loading-splash.html',
      'public/index.css',
      'public/index.html',
      'public/style-guide.html'
    ]);

    expect(advisory.journeys.map(journey => journey.id)).toEqual([
      'overview-live-camera',
      'overview-live-monitor-mode',
      'ex03-overview-timeline',
      'ex03-composed',
      'first-paint',
      'reports-progress',
      'timelapse-error-placement',
      'trends-rolling-window',
      'style-guide-visual',
      'ex03-evidence-visual'
    ]);
    expect(advisory.matchedSources.filter(source => source.familyId === 'shared-dependency')).toHaveLength(2);
    expect(advisory.matchedSources.find(source => source.familyId === 'shared-dependency').reason).toMatch(/shared|broad/i);
    expect(advisory.commands).toHaveLength(2);
    expect(advisory.commands[0].command).toMatch(/playwright\.smoke\.config\.js .* --workers=4$/);
    expect(advisory.commands[1].command).toBe(
      'npx --no-install playwright test --config=playwright.config.js tests/visual/style-guide.spec.js tests/visual/ex03-evidence.spec.js --workers=1'
    );
  });

  test('maps CSS partial-only changes broadly without requiring generated index.css changes', () => {
    for (const partial of [
      'public/css/03-cards-header.css',
      'public/css/22-overview-timeline.css',
      'public/css/13-reports-editing-themes.css'
    ]) {
      const advisory = frontendAdvisory([partial]);
      expect(advisory.journeys).toHaveLength(10);
      expect(advisory.journeys.map(journey => journey.id)).toContain('reports-progress');
      expect(advisory.journeys.map(journey => journey.id)).toContain('overview-live-camera');
      expect(advisory.matchedSources[0]).toMatchObject({
        path: partial,
        familyId: 'shared-dependency'
      });
      expect(advisory.matchedSources[0].reason).toMatch(/shared stylesheet|broad match/i);
      expect(advisory.matchedSources.some(source => source.path === 'public/index.css')).toBe(false);
    }
  });

  test.each(['public/style-guide.html', 'public/style-guide.js'])('maps %s to both registered visual journeys', source => {
    const advisory = frontendAdvisory([source]);

    expect(advisory.journeys.map(journey => journey.id)).toEqual([
      'style-guide-visual',
      'ex03-evidence-visual'
    ]);
    expect(advisory.commands).toEqual([{
      kind: 'visual',
      journeyIds: ['style-guide-visual', 'ex03-evidence-visual'],
      command: 'npx --no-install playwright test --config=playwright.config.js tests/visual/style-guide.spec.js tests/visual/ex03-evidence.spec.js --workers=1'
    }]);
  });

  test('leaves unmapped frontend sources unassessed and selection explicitly incomplete', () => {
    const path = 'public/app/features/unregistered/widget.js';
    const advisory = frontendAdvisory([path]);

    expect(advisory.authority).toBe(false);
    expect(advisory.selectionComplete).toBe(false);
    expect(advisory.fullGateRequired).toBe(true);
    expect(advisory.unassessedFrontendPaths).toEqual([path]);
    expect(advisory.journeys).toEqual([]);
    expect(advisory.commands).toEqual([]);

    const repo = createTempGitRepo();
    const result = analyzeChangeImpact({
      base: repo.baseOid,
      commit: repo.headOid,
      cwd: repo.dir,
      changedFiles: [path]
    });
    expect(result.unassessedPaths).toContain(path);
    expect(result.hasUnassessedImpact).toBe(true);
    expect(result.frontendAdvisory.unassessedFrontendPaths).toEqual([path]);
    expect(result.requiresFullGate).toBe(true);
    expect(result.waivesFullGate).toBe(false);
  });

  test('deduplicates source paths and journey IDs in deterministic registry order', () => {
    const paths = [
      'public/html/06-tab-report.html',
      'public/app/features/reports/progress.js',
      'public/html/06-tab-report.html'
    ];
    const advisory = frontendAdvisory(paths);

    expect(frontendAdvisory([...paths].reverse())).toEqual(advisory);
    expect(advisory.matchedSources.map(source => source.path)).toEqual([
      'public/app/features/reports/progress.js',
      'public/html/06-tab-report.html'
    ]);
    expect(advisory.journeys.map(journey => journey.id)).toEqual(['reports-progress']);
  });

  test('projects only canonical journey IDs and trusted commands; malformed and fake commands are refused', () => {
    const advisory = frontendAdvisory(['public/app/features/overview/live-camera.js']);
    const projected = projectFrontendAdvisory(advisory);

    expect(projected.valid).toBe(true);
    expect(projected.value.journeys.map(journey => journey.id)).toContain('overview-live-camera');
    expect(projected.value.commands[0].command).toContain('--workers=4');
    expect(projected.value.matchedSources[0]).toEqual(expect.objectContaining({
      path: 'public/app/features/overview/live-camera.js',
      familyId: 'overview-camera-monitor'
    }));

    const fakeCommand = structuredClone(advisory);
    fakeCommand.commands[0].command += ' ; echo unsafe';
    expect(projectFrontendAdvisory(fakeCommand)).toEqual({ valid: false, error: 'malformed-frontend-advisory' });

    const fakeJourney = structuredClone(advisory);
    fakeJourney.journeys[0].id = 'unregistered-command';
    expect(projectFrontendAdvisory(fakeJourney)).toEqual({ valid: false, error: 'malformed-frontend-advisory' });

    expect(projectFrontendAdvisory({ ...advisory, arbitraryPayload: 'must not reflect' })).toEqual({
      valid: false,
      error: 'malformed-frontend-advisory'
    });
    expect(projectFrontendAdvisory(frontendAdvisory([]))).toMatchObject({ valid: true, value: { journeys: [], commands: [] } });
  });

  test('reports an explicit incomplete projection budget instead of treating truncation as malformed or complete', () => {
    const paths = Array.from({ length: 101 }, (_, index) => `public/app/features/reports/report-${String(index).padStart(3, '0')}.js`);
    const advisory = frontendAdvisory(paths);

    expect(advisory.matchedSourceCount).toBe(101);
    expect(advisory.matchedSources).toHaveLength(100);
    expect(advisory.matchedSourcesTruncated).toBe(true);
    expect(advisory.selectionComplete).toBe(false);
    expect(projectFrontendAdvisory(advisory)).toEqual({
      valid: false,
      error: 'frontend-advisory-budget',
      selectionComplete: false
    });

    const fakeCommand = structuredClone(advisory);
    fakeCommand.commands[0].command += ' ; echo unsafe';
    expect(projectFrontendAdvisory(fakeCommand)).toEqual({ valid: false, error: 'malformed-frontend-advisory' });
  });

  test('keeps every registered suggestion target and Playwright config present without running a browser', () => {
    const advisory = frontendAdvisory(['public/index.css']);

    for (const suggestedCommand of advisory.commands) {
      const args = suggestedCommand.command.split(' ');
      const config = args.find(argument => argument.startsWith('--config='));
      expect(config).toBeDefined();
      expect(fs.existsSync(path.resolve(__dirname, '..', config.slice('--config='.length)))).toBe(true);
      for (const spec of args.filter(argument => argument.startsWith('tests/'))) {
        expect(fs.existsSync(path.resolve(__dirname, '..', spec))).toBe(true);
      }
    }
  });

  test('pins base and commit OIDs before diff and preimage reads', () => {
    const repo = createTempGitRepo();
    const calls = [];
    const recordingGit = (args, cwd, encoding) => {
      calls.push([...args]);
      return repo.git(args, cwd, encoding);
    };

    analyzeChangeImpact({
      base: repo.baseOid,
      commit: repo.headOid,
      cwd: repo.dir,
      git: recordingGit,
      changedFiles: ['public/app/features/overview/live-camera.js']
    });

    expect(calls.slice(0, 2)).toEqual([
      ['rev-parse', '--verify', `${repo.baseOid}^{commit}`],
      ['rev-parse', '--verify', `${repo.headOid}^{commit}`]
    ]);
    expect(calls.some(args => args[0] === 'cat-file' && args[2] === `${repo.baseOid}:public/app/features/overview/live-camera.js`)).toBe(true);
    expect(calls.some(args => args[0] === 'cat-file' && args[2] === `${repo.headOid}:public/app/features/overview/live-camera.js`)).toBe(true);
  });

  test('controlled git environment does not inherit host environment overrides', () => {
    expect(CONTROLLED_GIT_ENV.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(CONTROLLED_GIT_ENV.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(CONTROLLED_GIT_ENV.PATH).toBe('/usr/bin:/bin');
    expect(CONTROLLED_GIT_ENV.LC_ALL).toBe('C');
  });
});
