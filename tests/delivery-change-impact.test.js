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
  });

  test('controlled git environment does not inherit host environment overrides', () => {
    expect(CONTROLLED_GIT_ENV.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(CONTROLLED_GIT_ENV.GIT_CONFIG_GLOBAL).toBe('/dev/null');
    expect(CONTROLLED_GIT_ENV.PATH).toBe('/usr/bin:/bin');
    expect(CONTROLLED_GIT_ENV.LC_ALL).toBe('C');
  });
});
