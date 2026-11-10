'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseScriptDependencies, resolveRelativeModule, isBuiltin, validateExternal,
  deriveCheckerClosure } = require('../scripts/delivery/project-closeout-dependencies');
const { validateProjectCloseoutCandidate } = require('../scripts/delivery/project-closeout-acceptance');
const { createProjectCloseoutStore, domainHash } = require('../scripts/delivery/project-closeout-store');
const { createProjectCloseoutFixture } = require('./helpers/delivery-project-closeout-v2');
const { createQualificationSourceRoot } = require('./helpers/delivery-project-closeout-qualification-source');

let presentSource, absentSource;
beforeAll(() => {
  presentSource = createQualificationSourceRoot();
  absentSource = createQualificationSourceRoot({ npmrc: null });
});
afterAll(() => { presentSource?.cleanup(); absentSource?.cleanup(); });

function gitAdapter(cwd) {
  return {
    nulText(args) { return execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8' }); },
    text(args) { return execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8' }).trim(); },
    buffer(args) { return execFileSync('/usr/bin/git', args, { cwd }); }
  };
}

function resetBase(fixture) {
  fixture.git(['checkout', '-B', 'master', fixture.sourceCommit]);
  fixture.git(['update-ref', 'refs/remotes/origin/master', fixture.sourceCommit]);
}

function commitBaseMutation(fixture, relative, mutate, message) {
  resetBase(fixture);
  mutate(path.join(fixture.repoDir, relative));
  fixture.git(['add', '--all', '--', relative]);
  fixture.git(['commit', '-m', message]);
  const base = fixture.git(['rev-parse', 'HEAD']);
  fixture.git(['update-ref', 'refs/remotes/origin/master', base]);
  fixture.commitCloseout();
  return base;
}

function validationOptions(fixture, snapshotImpl, runSnapshotProcessImpl) {
  return { cwd: fixture.repoDir, acceptanceClass: 'project-closeout-v2',
    captureCandidateImpl: fixture.captureCandidate, readRemote: fixture.readRemote,
    now: () => fixture.createdAt + 2 * 24 * 60 * 60 * 1000,
    bootIdImpl: () => fixture.rootBoot, snapshotImpl, runSnapshotProcessImpl };
}

async function assertRefusesBeforeProfile(fixture) {
  const store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
  const qualificationBefore = store.listQualifications(), evidenceBefore = store.listEvidence();
  const registryExisted = fs.existsSync(store.registryDir);
  const receiptBefore = fs.readFileSync(fixture.rootReceiptPath);
  const snapshotImpl = jest.fn();
  const runSnapshotProcessImpl = jest.fn();
  await expect(validateProjectCloseoutCandidate(validationOptions(fixture, snapshotImpl, runSnapshotProcessImpl))).rejects.toThrow();
  expect(snapshotImpl).not.toHaveBeenCalled();
  expect(runSnapshotProcessImpl).not.toHaveBeenCalled();
  expect(store.listQualifications()).toEqual(qualificationBefore);
  expect(store.listEvidence()).toEqual(evidenceBefore);
  expect(fs.existsSync(store.registryDir)).toBe(registryExisted);
  expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(receiptBefore);
}

function rehashQualification(record) {
  const body = { ...record };
  delete body.qualificationId;
  return { qualificationId: domainHash('qualification', body, 'qualificationId'), ...body };
}

// Fixture Git objects, source journal operations, registered anchors and merge proof are real and
// isolated. Historical GET/review artifacts and the positive-control snapshot runner are synthetic;
// the tests never contact a host or run the application/full gate.
describe('project-closeout-v2 checker dependency qualification', () => {
  test.each([
    ['template-expression require', "const code = `x${require('./leaf.js')}`;", [
      { specifier: './leaf.js', kind: 'require' }
    ]],
    ['fixed template require and computed member calls', "require(`./one.js`); module.require('./two.cjs'); module['require']('./three.mjs');", [
      { specifier: './one.js', kind: 'require' },
      { specifier: './two.cjs', kind: 'require' },
      { specifier: './three.mjs', kind: 'require' }
    ]],
    ['static import, re-export, dynamic import and import-meta resolve',
      "import './one.mjs'; export {x} from './two.mjs'; import('./three.mjs'); import.meta.resolve('./four.mjs');", [
        { specifier: './one.mjs', kind: 'import' },
        { specifier: './two.mjs', kind: 'import' },
        { specifier: './three.mjs', kind: 'import' },
        { specifier: './four.mjs', kind: 'import' }
      ]]
  ])('statically discovers %s without evaluating checker source', (_name, source, expected) => {
    expect(parseScriptDependencies(source, 'scripts/fixture.mjs')).toEqual(expected);
  });

  test('parses CommonJS .cjs roots and refuses aliased or computed dynamic loaders', () => {
    expect(parseScriptDependencies("module.require('./fixed.cjs');", 'scripts/fixture.cjs'))
      .toEqual([{ specifier: './fixed.cjs', kind: 'require' }]);
    expect(() => parseScriptDependencies('const loader = require; loader(name);', 'scripts/fixture.cjs')).toThrow(/aliases require/i);
    expect(() => parseScriptDependencies('module[key](`./fixed.cjs`);', 'scripts/fixture.cjs')).toThrow(/computed dynamic/i);
  });

  test('refuses absolute, escaping, missing, and unresolved dynamic module specifiers', () => {
    expect(() => resolveRelativeModule('scripts/check.js', '/etc/passwd', 'require', new Map())).toThrow(/absolute|unsafe/i);
    expect(() => resolveRelativeModule('scripts/check.js', '../../../../outside.js', 'require', new Map())).toThrow(/escape/i);
    expect(() => resolveRelativeModule('scripts/check.js', './missing.js', 'require', new Map())).toThrow(/missing/i);
    expect(() => parseScriptDependencies("require(moduleName);", 'scripts/check.js')).toThrow(/dynamic/i);
    expect(() => parseScriptDependencies("import(moduleName);", 'scripts/check.mjs')).toThrow(/dynamic/i);
  });

  test('recognizes builtins and admits only external packages pinned by project manifest and lock', () => {
    const pinned = { packageJson: { dependencies: { yaml: '2.9.0' } },
      lockRoot: { dependencies: { yaml: '2.9.0' } },
      packages: { 'node_modules/yaml': { version: '2.9.0', integrity: 'sha512-fixture' } } };
    expect(isBuiltin('fs')).toBe(true);
    expect(isBuiltin('node:fs/promises')).toBe(true);
    expect(() => validateExternal('yaml/dist/index.js', pinned)).not.toThrow();
    expect(() => validateExternal('unpinned-package', pinned)).toThrow(/pinned dependency manifest/i);
  });

  test('checker closure carries an explicit present or absent project .npmrc marker', async () => {
    const absentGit = gitAdapter(absentSource.root), presentGit = gitAdapter(presentSource.root);
    const absent = deriveCheckerClosure({ git: absentGit, tree: absentGit.text(['rev-parse', 'HEAD^{tree}']) }).closure;
    const present = deriveCheckerClosure({ git: presentGit, tree: presentGit.text(['rev-parse', 'HEAD^{tree}']) }).closure;
    const repositoryConfig = path.resolve(__dirname, '../playwright.smoke.config.js');
    const mirroredConfigs = [absentSource.root, presentSource.root]
      .map(root => path.join(root, 'playwright.smoke.config.js'));
    expect(absent.optionalConfig).toEqual({ path: '.npmrc', present: false });
    expect(present.optionalConfig).toMatchObject({ path: '.npmrc', present: true, mode: '100644', type: 'blob' });
    expect(present.optionalConfig.oid).toMatch(/^[a-f0-9]{40}$/);
    for (const mirroredConfig of mirroredConfigs) {
      expect(fs.readFileSync(mirroredConfig)).toEqual(fs.readFileSync(repositoryConfig));
      expect(fs.statSync(mirroredConfig).mode & 0o777).toBe(fs.statSync(repositoryConfig).mode & 0o777);
    }
    expect(absent.entries.some(entry => entry.path === 'playwright.smoke.config.js')).toBe(true);
    expect(present.entries.some(entry => entry.path === 'playwright.smoke.config.js')).toBe(true);
    expect(absent.digest).not.toBe(present.digest);
  });

  test('adding project .npmrc refuses before profile execution and leaves inventories untouched', async () => {
    // The fixture uses a real isolated Git tree, source journal and registered merge anchor;
    // its GET-only historical remote/review inputs are synthetic, and no profile process runs.
    const fixture = await createProjectCloseoutFixture();
    try {
      commitBaseMutation(fixture, '.npmrc', file => fs.writeFileSync(file, 'script-shell=/bin/true\n', { mode: 0o644 }),
        'add project npm config to checker base');
      await assertRefusesBeforeProfile(fixture);
    } finally { fixture.cleanup(); }
  });

  describe('independent present-config and subprocess-checker base changes', () => {
    let fixture;
    beforeAll(async () => { fixture = await createProjectCloseoutFixture({ sourceRoot: presentSource.root }); });
    afterAll(() => fixture?.cleanup());

    test.each([
      ['remove a historically present .npmrc', '.npmrc', file => fs.unlinkSync(file)],
      ['change .npmrc bytes', '.npmrc', file => fs.writeFileSync(file, 'script-shell=/bin/true\n', { mode: 0o644 })],
      ['change .npmrc mode', '.npmrc', file => fs.chmodSync(file, 0o755)],
      ['replace .npmrc with a symlink type', '.npmrc', file => {
        fs.unlinkSync(file); fs.symlinkSync('package.json', file);
      }],
      ['change check-design-drift subprocess implementation', 'scripts/check-design-drift.js', file => fs.appendFileSync(file, '\n// independent checker drift\n')],
      ['change check-baseline-frozen subprocess implementation', 'scripts/check-baseline-frozen.js', file => fs.appendFileSync(file, '\n// independent checker drift\n')],
      ['change push-context-checks subprocess implementation', 'scripts/local-ci/push-context-checks.js', file => fs.appendFileSync(file, '\n// independent checker drift\n')]
    ])('%s refuses before profile execution and does not mutate v2 inventories', async (_name, relative, mutate) => {
      commitBaseMutation(fixture, relative, mutate, `checker base mutation ${relative}`);
      await assertRefusesBeforeProfile(fixture);
    });
  });

  test('unrelated application-source base movement stays eligible without rerunning the application gate', async () => {
    const fixture = await createProjectCloseoutFixture({ sourceRoot: presentSource.root });
    try {
      const receiptBefore = fs.readFileSync(fixture.rootReceiptPath);
      commitBaseMutation(fixture, 'server.js', file => fs.appendFileSync(file, '\n// unrelated application-source advance\n'),
        'unrelated application-source base advance');
      const snapshotDir = path.join(fixture.rootDir, 'qualification-positive-snapshot');
      const snapshotImpl = jest.fn(async () => {
        const cwd = path.join(snapshotDir, 'checkout');
        fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
        return { cwd, verify: () => true, cleanup: () => fs.rmSync(snapshotDir, { recursive: true, force: true }) };
      });
      const runSnapshotProcessImpl = jest.fn(async () => { throw new Error('POSITIVE_CONTROL_PROFILE_REACHED'); });
      await expect(validateProjectCloseoutCandidate(validationOptions(fixture, snapshotImpl, runSnapshotProcessImpl)))
        .rejects.toThrow('POSITIVE_CONTROL_PROFILE_REACHED');
      expect(snapshotImpl).toHaveBeenCalledTimes(1);
      expect(runSnapshotProcessImpl).toHaveBeenCalledTimes(1);
      const store = createProjectCloseoutStore({ commonDir: fixture.commonDir });
      expect(store.listQualifications()).toHaveLength(1);
      expect(store.listEvidence()).toEqual([]);
      const qualification = store.readQualification(store.listQualifications()[0]);
      expect(qualification.sourceCommit).toBe(fixture.sourceCommit);
      expect(qualification.checkerClosure.entries.some(entry => entry.path === 'server.js')).toBe(false);
      expect(qualification.checkerClosure.entries.some(entry => entry.path === 'playwright.smoke.config.js')).toBe(true);
      expect(qualification.checkerClosure.optionalConfig.present).toBe(true);
      expect(fs.readFileSync(fixture.rootReceiptPath)).toEqual(receiptBefore);

      const qualificationId = qualification.qualificationId;
      const originalBytes = fs.readFileSync(path.join(store.qualificationsDir, `${qualificationId}.json`));
      const missingMarker = structuredClone(qualification);
      delete missingMarker.checkerClosure.optionalConfig;
      expect(() => store.writeQualification(rehashQualification(missingMarker))).toThrow(/invalid field set/i);
      const changedMarker = structuredClone(qualification);
      changedMarker.checkerClosure.optionalConfig.oid = 'f'.repeat(40);
      expect(() => store.writeQualification(rehashQualification(changedMarker))).toThrow(/closure digest mismatch/i);
      expect(fs.readFileSync(path.join(store.qualificationsDir, `${qualificationId}.json`))).toEqual(originalBytes);
      expect(store.readQualification(qualificationId)).toEqual(qualification);
    } finally { fixture.cleanup(); }
  });
});
