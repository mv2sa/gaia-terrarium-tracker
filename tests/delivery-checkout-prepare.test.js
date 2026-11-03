'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { prepareCheckout } = require('../scripts/delivery/checkout-prepare');
const { HOOK_CODES, validateHookReadiness } = require('../scripts/delivery/hook-readiness');

const ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null'
});

function hashDirectory(dir) {
  const hash = crypto.createHash('sha256');
  function walk(current) {
    const entries = fs.readdirSync(current).sort();
    for (const entry of entries) {
      const full = path.join(current, entry);
      const stat = fs.lstatSync(full);
      hash.update(entry);
      hash.update(String(stat.mode));
      hash.update(String(stat.size));
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile()) {
        hash.update(fs.readFileSync(full));
      }
    }
  }
  walk(dir);
  return hash.digest('hex');
}

function createPrivateToolset(tmpDir) {
  const toolsetRoot = path.join(tmpDir, 'private-toolset');
  const depRoot = path.join(toolsetRoot, 'dependencies/node_modules');
  const huskyDir = path.join(depRoot, 'husky');
  fs.mkdirSync(huskyDir, { recursive: true, mode: 0o700 });

  const realHusky = path.resolve(__dirname, '../node_modules/husky');
  fs.copyFileSync(path.join(realHusky, 'package.json'), path.join(huskyDir, 'package.json'));
  fs.chmodSync(path.join(huskyDir, 'package.json'), 0o600);
  fs.copyFileSync(path.join(realHusky, 'index.js'), path.join(huskyDir, 'index.js'));
  fs.chmodSync(path.join(huskyDir, 'index.js'), 0o600);
  fs.copyFileSync(path.join(realHusky, 'husky'), path.join(huskyDir, 'husky'));
  fs.chmodSync(path.join(huskyDir, 'husky'), 0o600);

  return {
    toolsetRoot,
    dependencyRoot: depRoot,
    execution: { node: process.execPath }
  };
}

function protectOwnedGitMetadata(repositoryDir, checkoutDir = repositoryDir) {
  fs.chmodSync(repositoryDir, 0o700);
  if (checkoutDir !== repositoryDir) fs.chmodSync(checkoutDir, 0o700);

  const marker = path.join(checkoutDir, '.git');
  if (fs.existsSync(marker)) {
    const markerStat = fs.lstatSync(marker);
    if (markerStat.isFile() && !markerStat.isSymbolicLink()) fs.chmodSync(marker, 0o600);
  }

  const gitDir = execFileSync('/usr/bin/git', ['rev-parse', '--absolute-git-dir'], {
    cwd: checkoutDir, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  const commonDir = execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: checkoutDir, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  if (gitDir !== commonDir && !gitDir.startsWith(commonDir + path.sep)) {
    throw new Error('Fixture Git metadata escaped its owned repository.');
  }

  const directories = [commonDir];
  if (gitDir !== commonDir) {
    const relative = path.relative(commonDir, gitDir);
    let current = commonDir;
    for (const component of relative.split(path.sep)) {
      current = path.join(current, component);
      directories.push(current);
    }
  }
  for (const directory of directories) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Fixture Git metadata directory is not owned and canonical.');
    fs.chmodSync(directory, 0o700);
  }

  for (const file of [path.join(commonDir, 'config'), path.join(gitDir, 'config.worktree'), path.join(gitDir, 'commondir')]) {
    if (!fs.existsSync(file)) continue;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Fixture Git metadata file is not owned and regular.');
    fs.chmodSync(file, 0o600);
  }
}

function setupTestRepository(tmpDir) {
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(repoDir, 0o700);
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: repoDir, env: ENV });
  protectOwnedGitMetadata(repoDir);

  fs.mkdirSync(path.join(repoDir, 'scripts/local-ci'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(repoDir, 'scripts/delivery'), { recursive: true, mode: 0o700 });
  for (const [file, text] of [
    [path.join(repoDir, 'scripts/local-ci/commit-checks.js'), 'module.exports = {};\n'],
    [path.join(repoDir, 'scripts/local-ci/pre-push.js'), 'module.exports = {};\n'],
    [path.join(repoDir, 'scripts/delivery/delivery-hook-entry.js'), 'module.exports = {};\n']
  ]) {
    fs.writeFileSync(file, text, { mode: 0o644 });
    fs.chmodSync(file, 0o644);
  }

  fs.mkdirSync(path.join(repoDir, '.husky'), { recursive: true, mode: 0o700 });
  for (const [file, text] of [
    [path.join(repoDir, '.husky/pre-commit'), '#!/bin/sh\nnode scripts/local-ci/commit-checks.js\n'],
    [path.join(repoDir, '.husky/pre-push'), '#!/bin/sh\nnode scripts/local-ci/pre-push.js "$@"\n']
  ]) {
    fs.writeFileSync(file, text, { mode: 0o644 });
    fs.chmodSync(file, 0o644);
  }

  return repoDir;
}

describe('checkout-prepare programmatic helper', () => {
  let tmpDir, toolsetFixture;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-prepare-test-')));
    fs.chmodSync(tmpDir, 0o700);
    toolsetFixture = createPrivateToolset(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('prepares hooks using private toolset Husky 9.1.7 when local node_modules is missing', async () => {
    const repoDir = setupTestRepository(tmpDir);
    const beforeToolsetHash = hashDirectory(toolsetFixture.toolsetRoot);

    // Verify local node_modules does not exist in repoDir
    expect(fs.existsSync(path.join(repoDir, 'node_modules'))).toBe(false);

    const resolveToolset = jest.fn(() => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    }));

    const result = await prepareCheckout({
      cwd: repoDir,
      resolveToolset
    });

    expect(result.ok).toBe(true);
    expect(result.hooks).toEqual({
      status: 'ready',
      hooksPath: '.husky/_',
      verified: true
    });
    expect(result.dependencies).toEqual({
      status: 'missing',
      localNodeModules: false,
      action: expect.stringContaining('npm ci')
    });
    expect(result.dependencies.action).not.toContain('npm run prepare');

    // Verify resolveToolset called with readOnly: true
    expect(resolveToolset).toHaveBeenCalledWith(expect.objectContaining({
      cwd: repoDir,
      readOnly: true
    }));

    // Verify toolset bytes are strictly unchanged
    const afterToolsetHash = hashDirectory(toolsetFixture.toolsetRoot);
    expect(afterToolsetHash).toBe(beforeToolsetHash);

    // Verify repository-local git config set core.hooksPath
    const localHooks = execFileSync('/usr/bin/git', ['config', '--local', '--get', 'core.hooksPath'], {
      cwd: repoDir,
      env: ENV,
      encoding: 'utf8'
    }).trim();
    expect(localHooks).toBe('.husky/_');

    // Verify repository hook modes preserve existing non-executable Git mode (0o644)
    const preCommitStat = fs.statSync(path.join(repoDir, '.husky/pre-commit'));
    expect(preCommitStat.mode & 0o777).toBe(0o644);
    const prePushStat = fs.statSync(path.join(repoDir, '.husky/pre-push'));
    expect(prePushStat.mode & 0o777).toBe(0o644);

    // Verify generated shims in .husky/_ are executable and bridge is non-executable
    const underHStat = fs.statSync(path.join(repoDir, '.husky/_/h'));
    expect(underHStat.mode & 0o022).toBe(0);
    const underPushStat = fs.statSync(path.join(repoDir, '.husky/_/pre-push'));
    expect(underPushStat.mode & 0o100).toBe(0o100);
    expect(underPushStat.mode & 0o022).toBe(0);
    const underCommitStat = fs.statSync(path.join(repoDir, '.husky/_/pre-commit'));
    expect(underCommitStat.mode & 0o100).toBe(0o100);
    expect(underCommitStat.mode & 0o022).toBe(0);

    // Verify non-mutating trust validator passes completely
    const readiness = validateHookReadiness({ cwd: repoDir });
    expect(readiness.verified).toBe(true);
  });

  test('exact source-byte and mode preservation regression: tracked hooks never chmodded to 0755', async () => {
    const repoDir = setupTestRepository(tmpDir);
    const preCommitFile = path.join(repoDir, '.husky/pre-commit');
    const prePushFile = path.join(repoDir, '.husky/pre-push');

    const commitBytesBefore = fs.readFileSync(preCommitFile);
    const pushBytesBefore = fs.readFileSync(prePushFile);
    const commitModeBefore = fs.statSync(preCommitFile).mode & 0o777;
    const pushModeBefore = fs.statSync(prePushFile).mode & 0o777;
    expect(commitModeBefore).toBe(0o644);
    expect(pushModeBefore).toBe(0o644);

    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    await prepareCheckout({ cwd: repoDir, resolveToolset });

    const commitBytesAfter = fs.readFileSync(preCommitFile);
    const pushBytesAfter = fs.readFileSync(prePushFile);
    const commitModeAfter = fs.statSync(preCommitFile).mode & 0o777;
    const pushModeAfter = fs.statSync(prePushFile).mode & 0o777;

    expect(commitBytesAfter.equals(commitBytesBefore)).toBe(true);
    expect(pushBytesAfter.equals(pushBytesBefore)).toBe(true);
    expect(commitModeAfter).toBe(commitModeBefore);
    expect(pushModeAfter).toBe(pushModeBefore);

    // If a tracked hook has group-write bits (e.g. 0o664), verify it strips 0o022 to 0o644 without adding executable bits
    fs.chmodSync(prePushFile, 0o664);
    await prepareCheckout({ cwd: repoDir, resolveToolset });
    expect(fs.statSync(prePushFile).mode & 0o777).toBe(0o644);
  });

  test.each(['pre-push', 'pre-commit'])('repairs the existing generated %s launcher without changing tracked hook identity', async name => {
    const repoDir = setupTestRepository(tmpDir);
    const options = { cwd: repoDir, resolveToolset: () => toolsetFixture };
    await prepareCheckout(options);
    const bodies = ['pre-push', 'pre-commit'].map(body => {
      const file = path.join(repoDir, '.husky', body);
      return { file, bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 };
    });
    const launcher = path.join(repoDir, '.husky/_', name);
    fs.chmodSync(launcher, 0o600);
    await expect(prepareCheckout(options)).resolves.toMatchObject({ ok: true, hooks: { verified: true } });
    expect(fs.statSync(launcher).mode & 0o100).toBe(0o100);
    expect(fs.statSync(launcher).mode & 0o022).toBe(0);
    expect(validateHookReadiness({ cwd: repoDir }).verified).toBe(true);
    for (const body of bodies) {
      expect(fs.readFileSync(body.file)).toEqual(body.bytes);
      expect(fs.statSync(body.file).mode & 0o777).toBe(body.mode);
      expect(body.mode & 0o111).toBe(0);
    }
  });

  test.each(['missing-body', 'missing-checker', 'unsafe-entry'])('refuses %s before any configuration or hook mutation', async kind => {
    const repoDir = setupTestRepository(tmpDir);
    const targets = {
      'missing-body': '.husky/pre-push',
      'missing-checker': 'scripts/local-ci/pre-push.js',
      'unsafe-entry': 'scripts/delivery/delivery-hook-entry.js'
    };
    const target = path.join(repoDir, targets[kind]);
    if (kind === 'unsafe-entry') fs.chmodSync(target, 0o664);
    else fs.unlinkSync(target);
    const before = hashDirectory(repoDir);
    await expect(prepareCheckout({ cwd: repoDir, resolveToolset: () => toolsetFixture })).rejects.toThrow();
    expect(hashDirectory(repoDir)).toBe(before);
    expect(fs.existsSync(path.join(repoDir, '.husky/_'))).toBe(false);
  });

  test.each(['symlink', 'hardlink'])('refuses a %s configuration target before mutation', async kind => {
    const repoDir = setupTestRepository(tmpDir);
    const config = path.join(repoDir, '.git/config');
    const target = path.join(tmpDir, 'external-config');
    const bytes = fs.readFileSync(config);
    fs.writeFileSync(target, bytes, { mode: 0o600 });
    fs.unlinkSync(config);
    if (kind === 'symlink') fs.symlinkSync(target, config);
    else fs.linkSync(target, config);
    const before = hashDirectory(repoDir);
    await expect(prepareCheckout({ cwd: repoDir, resolveToolset: () => toolsetFixture })).rejects.toThrow();
    expect(hashDirectory(repoDir)).toBe(before);
    expect(fs.readFileSync(target)).toEqual(bytes);
    expect(fs.existsSync(path.join(repoDir, '.husky/_'))).toBe(false);
  });

  test('refuses an effective worktree hook override before changing common configuration', async () => {
    const repoDir = setupTestRepository(tmpDir);
    const identity = { ...ENV, GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' };
    const git = args => execFileSync('/usr/bin/git', args, { cwd: repoDir, env: identity, stdio: 'pipe' });
    git(['add', '.']);
    git(['-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Private hook fixture']);
    git(['config', 'extensions.worktreeConfig', 'true']);
    protectOwnedGitMetadata(repoDir);
    const lane = path.join(tmpDir, 'linked');
    git(['worktree', 'add', '--detach', lane, 'HEAD']);
    protectOwnedGitMetadata(repoDir, lane);
    execFileSync('/usr/bin/git', ['config', '--worktree', 'core.hooksPath', '.custom-hooks'], { cwd: lane, env: identity });
    protectOwnedGitMetadata(repoDir, lane);
    const commonConfig = path.join(repoDir, '.git/config');
    const before = fs.readFileSync(commonConfig);
    await expect(prepareCheckout({ cwd: lane, resolveToolset: () => toolsetFixture })).rejects.toThrow();
    expect(fs.readFileSync(commonConfig)).toEqual(before);
    expect(fs.existsSync(path.join(lane, '.husky/_'))).toBe(false);
    expect(execFileSync('/usr/bin/git', ['config', '--get', 'core.hooksPath'], { cwd: lane, env: identity, encoding: 'utf8' }).trim()).toBe('.custom-hooks');
  });

  test('refuses aliased Git metadata before creating hooks or changing configuration', async () => {
    const repoDir = setupTestRepository(tmpDir);
    const metadata = path.join(tmpDir, 'metadata');
    fs.renameSync(path.join(repoDir, '.git'), metadata);
    fs.symlinkSync(metadata, path.join(repoDir, '.git'));
    const config = path.join(metadata, 'config');
    const bytes = fs.readFileSync(config);
    await expect(prepareCheckout({ cwd: repoDir, resolveToolset: () => toolsetFixture })).rejects.toThrow();
    expect(fs.readFileSync(config)).toEqual(bytes);
    expect(fs.existsSync(path.join(repoDir, '.husky/_'))).toBe(false);
  });

  test('refuses unsafe common metadata ancestry even when the linked checkout is private', async () => {
    const repoDir = setupTestRepository(tmpDir);
    const identity = { ...ENV, GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
      GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' };
    const git = args => execFileSync('/usr/bin/git', args, { cwd: repoDir, env: identity, stdio: 'pipe' });
    git(['add', '.']);
    git(['-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Private metadata fixture']);
    const lane = path.join(tmpDir, 'linked');
    git(['worktree', 'add', '--detach', lane, 'HEAD']);
    protectOwnedGitMetadata(repoDir, lane);
    fs.chmodSync(repoDir, 0o775);
    const config = path.join(repoDir, '.git/config');
    const bytes = fs.readFileSync(config);
    await expect(prepareCheckout({ cwd: lane, resolveToolset: () => toolsetFixture })).rejects.toThrow();
    expect(fs.readFileSync(config)).toEqual(bytes);
    expect(fs.existsSync(path.join(lane, '.husky/_'))).toBe(false);
  });

  test('reports uncertain preparation after an unexpected post-write failure without exposing its error', async () => {
    const repoDir = setupTestRepository(tmpDir);
    await expect(prepareCheckout({ cwd: repoDir, resolveToolset: () => toolsetFixture,
      huskyImpl: () => { throw new Error('PRIVATE_PREPARATION_SENTINEL'); } }))
      .rejects.toMatchObject({ code: HOOK_CODES.WIRING_INVALID, preparationState: 'partial-or-uncertain' });
  });

  test('strict no out-of-scope writes: writes only within .husky and local .git/config', async () => {
    const repoDir = setupTestRepository(tmpDir);
    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const chmodSpy = jest.spyOn(fs, 'chmodSync');
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync');

    try {
      await prepareCheckout({ cwd: repoDir, resolveToolset });

      for (const call of writeSpy.mock.calls) {
        const filePath = String(call[0]);
        expect(filePath.startsWith(path.join(repoDir, '.husky'))).toBe(true);
      }
      for (const call of chmodSpy.mock.calls) {
        const filePath = String(call[0]);
        expect(filePath.startsWith(path.join(repoDir, '.husky'))).toBe(true);
      }
      for (const call of mkdirSpy.mock.calls) {
        const dirPath = String(call[0]);
        expect(dirPath.startsWith(path.join(repoDir, '.husky'))).toBe(true);
      }
    } finally {
      writeSpy.mockRestore();
      chmodSpy.mockRestore();
      mkdirSpy.mockRestore();
    }
  });

  test('refuses native temporary path with group-write mode', async () => {
    const repoDir = setupTestRepository(tmpDir);
    fs.chmodSync(repoDir, 0o775); // group-writable repo dir!

    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    await expect(prepareCheckout({ cwd: repoDir, resolveToolset }))
      .rejects.toThrow();

    try {
      await prepareCheckout({ cwd: repoDir, resolveToolset });
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.MODE_UNSAFE);
      expect(err.message).not.toContain(repoDir);
    }
  });

  test('refuses native temporary path with world-write mode', async () => {
    const repoDir = setupTestRepository(tmpDir);
    fs.chmodSync(repoDir, 0o777); // world-writable repo dir!

    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    await expect(prepareCheckout({ cwd: repoDir, resolveToolset }))
      .rejects.toThrow();
  });

  test('refuses when cwd ancestor has group-write without sticky bit', async () => {
    const nestedParent = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-ancestor-'));
    fs.chmodSync(nestedParent, 0o775); // group-writable without sticky bit!
    const nestedRepo = path.join(nestedParent, 'repo');
    fs.mkdirSync(nestedRepo, { mode: 0o700 });
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: nestedRepo, env: ENV });

    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    try {
      await expect(prepareCheckout({ cwd: nestedRepo, resolveToolset }))
        .rejects.toThrow();
      try {
        await prepareCheckout({ cwd: nestedRepo, resolveToolset });
      } catch (err) {
        expect(err.code).toBe(HOOK_CODES.ANCESTRY_UNSAFE);
        expect(err.message).not.toContain(nestedParent);
      }
    } finally {
      fs.rmSync(nestedParent, { recursive: true, force: true });
    }
  });

  test('refuses when ancestor is a symbolic link (trusted ancestor drift)', async () => {
    const realParent = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-real-'));
    fs.chmodSync(realParent, 0o700);
    const symlinkParent = path.join(tmpDir, 'symlink-ancestor');
    fs.symlinkSync(realParent, symlinkParent);
    const driftRepo = path.join(symlinkParent, 'repo');
    fs.mkdirSync(path.join(realParent, 'repo'), { mode: 0o700 });
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: path.join(realParent, 'repo'), env: ENV });

    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    try {
      await expect(prepareCheckout({ cwd: driftRepo, resolveToolset }))
        .rejects.toThrow();
    } finally {
      fs.rmSync(realParent, { recursive: true, force: true });
    }
  });

  test('refuses when hook file is a symlink or hardlink', async () => {
    const repoDir = setupTestRepository(tmpDir);
    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    // Symlink hook file
    const realScript = path.join(tmpDir, 'external-script.sh');
    fs.writeFileSync(realScript, '#!/bin/sh\nnode scripts/local-ci/pre-push.js\n', { mode: 0o755 });
    fs.unlinkSync(path.join(repoDir, '.husky/pre-push'));
    fs.symlinkSync(realScript, path.join(repoDir, '.husky/pre-push'));

    await expect(prepareCheckout({ cwd: repoDir, resolveToolset }))
      .rejects.toThrow();
    try {
      await prepareCheckout({ cwd: repoDir, resolveToolset });
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.MODE_UNSAFE);
    }

    // Hardlink hook file
    fs.unlinkSync(path.join(repoDir, '.husky/pre-push'));
    fs.linkSync(realScript, path.join(repoDir, '.husky/pre-push'));
    await expect(prepareCheckout({ cwd: repoDir, resolveToolset }))
      .rejects.toThrow();
    try {
      await prepareCheckout({ cwd: repoDir, resolveToolset });
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.MODE_UNSAFE);
    }
  });

  test('refuses custom core.hooksPath without overwriting user configuration', async () => {
    const repoDir = setupTestRepository(tmpDir);
    execFileSync('/usr/bin/git', ['config', '--local', 'core.hooksPath', '.git/hooks'], {
      cwd: repoDir,
      env: ENV
    });
    protectOwnedGitMetadata(repoDir);

    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    await expect(prepareCheckout({ cwd: repoDir, resolveToolset }))
      .rejects.toThrow();

    try {
      await prepareCheckout({ cwd: repoDir, resolveToolset });
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.WIRING_INVALID);
    }

    // Verify user config was not overwritten
    const currentHooks = execFileSync('/usr/bin/git', ['config', '--local', '--get', 'core.hooksPath'], {
      cwd: repoDir,
      env: ENV,
      encoding: 'utf8'
    }).trim();
    expect(currentHooks).toBe('.git/hooks');
  });

  test('refuses unexpected hook wiring (such as SKIP bypass) without overwriting', async () => {
    const repoDir = setupTestRepository(tmpDir);
    fs.writeFileSync(path.join(repoDir, '.husky/pre-push'), '#!/bin/sh\n[ "$SKIP" = 1 ] && exit 0\nnode scripts/local-ci/pre-push.js\n', { mode: 0o755 });

    const resolveToolset = () => ({
      dependencyRoot: toolsetFixture.dependencyRoot,
      execution: toolsetFixture.execution
    });

    await expect(prepareCheckout({ cwd: repoDir, resolveToolset }))
      .rejects.toThrow();
    try {
      await prepareCheckout({ cwd: repoDir, resolveToolset });
    } catch (err) {
      expect(err.code).toBe(HOOK_CODES.WIRING_INVALID);
    }
  });

  test('refuses if private toolset Husky is missing or tampered', async () => {
    const repoDir = setupTestRepository(tmpDir);

    // Missing husky
    const emptyDepRoot = path.join(tmpDir, 'empty-deps');
    fs.mkdirSync(emptyDepRoot, { mode: 0o700 });
    await expect(prepareCheckout({
      cwd: repoDir,
      resolveToolset: () => ({ dependencyRoot: emptyDepRoot, execution: { node: process.execPath } })
    })).rejects.toThrow();

    // Wrong version
    const badVersionDir = path.join(tmpDir, 'bad-version/husky');
    fs.mkdirSync(badVersionDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(badVersionDir, 'package.json'), JSON.stringify({ name: 'husky', version: '8.0.0' }), { mode: 0o600 });
    await expect(prepareCheckout({
      cwd: repoDir,
      resolveToolset: () => ({ dependencyRoot: path.dirname(badVersionDir), execution: { node: process.execPath } })
    })).rejects.toThrow();
  });
});
