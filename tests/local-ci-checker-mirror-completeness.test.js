'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { deriveCheckerClosure } = require('../scripts/delivery/project-closeout-dependencies');
const { createQualificationSourceRoot } = require('./helpers/delivery-project-closeout-qualification-source');

jest.setTimeout(30000);

const SOURCE_ROOT = path.resolve(__dirname, '..');
const GIT_ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1'
});
const FIXTURE_GIT_ENV = Object.freeze({
  ...GIT_ENV,
  GIT_AUTHOR_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
});
const PRESERVED_FIXTURE_FILES = Object.freeze(['server.js', 'playwright.smoke.config.js']);
const INTENTIONAL_EXTRA_FIXTURE_FILES = Object.freeze(['server.js']);
const PROJECT_INDEX_FIXTURE = '# Projects\n\n<!-- project-index:start -->\n<!-- project-index:end -->\n\nFixed fixture framing.\n';

let sourceReference;
let requiredClosure;
let presentSource;
let absentSource;

beforeAll(() => {
  sourceReference = createWorkingTreeReference(SOURCE_ROOT);
  requiredClosure = deriveCheckerClosure({ git: sourceReference.git, tree: sourceReference.tree }).closure;
  presentSource = createQualificationSourceRoot();
  absentSource = createQualificationSourceRoot({ npmrc: null });
});

afterAll(() => {
  presentSource?.cleanup();
  absentSource?.cleanup();
  sourceReference?.cleanup();
});

function runGit(cwd, args, { env = GIT_ENV, encoding = 'utf8', input } = {}) {
  return execFileSync('/usr/bin/git', ['-C', cwd, ...args], {
    cwd,
    env,
    encoding,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024
  });
}

function gitAdapter(cwd, env = GIT_ENV) {
  return {
    nulText(args) { return runGit(cwd, args, { env, encoding: 'utf8' }); },
    text(args) { return runGit(cwd, args, { env, encoding: 'utf8' }).trim(); },
    buffer(args) { return runGit(cwd, args, { env, encoding: null }); }
  };
}

function createWorkingTreeReference(sourceRoot) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'closeout-checker-source-reference-'));
  fs.chmodSync(directory, 0o700);
  const objects = path.join(directory, 'objects');
  fs.mkdirSync(objects, { mode: 0o700 });
  const index = path.join(directory, 'index');
  const alternates = runGit(sourceRoot, ['rev-parse', '--git-path', 'objects']).trim();
  const env = {
    ...GIT_ENV,
    GIT_INDEX_FILE: index,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates
  };

  try {
    // Build an isolated Git tree from the real checkout, including current source edits. The
    // alternate index and object directory keep this read-only with respect to the shared worktree.
    // Scope untracked additions to source/config trees so concurrent Jest workers' transient
    // untracked temp directories in the checkout root or tests/ cannot race with `git add`.
    runGit(sourceRoot, ['read-tree', 'HEAD'], { env });
    runGit(sourceRoot, ['add', '-u', '--', '.'], { env });
    const sourcePaths = ['scripts', 'lib', 'routes', 'tools', '.github', '.husky', 'package.json', 'package-lock.json', '.npmrc']
      .filter(relative => fs.existsSync(path.join(sourceRoot, relative)));
    if (sourcePaths.length) runGit(sourceRoot, ['add', '--all', '--', ...sourcePaths], { env });
    const tree = runGit(sourceRoot, ['write-tree'], { env }).trim();
    return {
      git: gitAdapter(sourceRoot, env),
      tree,
      cleanup() { fs.rmSync(directory, { recursive: true, force: true }); }
    };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function treeEntries(git, tree) {
  const entries = new Map();
  for (const raw of git.nulText(['ls-tree', '-r', '-z', tree]).split('\0').filter(Boolean)) {
    const match = /^(\d+) (\w+) ([a-f0-9]{40})\t([\s\S]+)$/.exec(raw);
    if (!match) throw new Error('Checker mirror tree contains a malformed Git entry.');
    const [, mode, type, oid, file] = match;
    entries.set(file, { path: file, mode, type, oid });
  }
  return entries;
}

function assertMirrorClosureComplete(closure, mirrorRoot) {
  const git = gitAdapter(mirrorRoot);
  const tree = git.text(['rev-parse', 'HEAD^{tree}']);
  const mirroredEntries = treeEntries(git, tree);
  for (const expected of closure.entries) {
    const actual = mirroredEntries.get(expected.path);
    if (!actual) {
      throw new Error(`Qualification source mirror is missing required checker dependency: ${expected.path}`);
    }
    if (actual.mode !== expected.mode) {
      throw new Error(`Qualification source mirror has incorrect mode for checker dependency ${expected.path}: expected ${expected.mode}, found ${actual.mode}`);
    }
    if (actual.type !== expected.type || actual.oid !== expected.oid) {
      throw new Error(`Qualification source mirror has incorrect content for checker dependency: ${expected.path}`);
    }
  }
  return { git, tree, entries: mirroredEntries };
}

function commitFixtureMutation(root, relativePath) {
  runGit(root, ['add', '--all', '--', relativePath], { env: FIXTURE_GIT_ENV });
  runGit(root, ['commit', '-m', `qualification mirror canary ${relativePath}`], { env: FIXTURE_GIT_ENV });
}

describe('local CI qualification-source checker mirror completeness canary', () => {
  test('mirrors the real static checker closure while retaining fixture extras and variants', () => {
    const present = assertMirrorClosureComplete(requiredClosure, presentSource.root);
    const absent = assertMirrorClosureComplete(requiredClosure, absentSource.root);

    for (const source of [presentSource, absentSource]) {
      for (const extra of PRESERVED_FIXTURE_FILES) {
        const sourceFile = path.join(SOURCE_ROOT, extra);
        const mirrorFile = path.join(source.root, extra);
        expect(fs.readFileSync(mirrorFile)).toEqual(fs.readFileSync(sourceFile));
        expect(fs.statSync(mirrorFile).mode & 0o777).toBe(fs.statSync(sourceFile).mode & 0o777);
      }
      for (const extra of INTENTIONAL_EXTRA_FIXTURE_FILES) {
        expect(requiredClosure.entries.some(entry => entry.path === extra)).toBe(false);
      }
      expect(fs.readFileSync(path.join(source.root, 'docs/projects/README.md'), 'utf8'))
        .toBe(PROJECT_INDEX_FIXTURE);
    }

    const presentClosure = deriveCheckerClosure({ git: present.git, tree: present.tree }).closure;
    const absentClosure = deriveCheckerClosure({ git: absent.git, tree: absent.tree }).closure;
    expect(presentClosure.optionalConfig).toMatchObject({
      path: '.npmrc', present: true, mode: '100644', type: 'blob'
    });
    expect(absentClosure.optionalConfig).toEqual({ path: '.npmrc', present: false });
  });

  test('reports an independently required dependency omitted from an owned mirror fixture', () => {
    const source = createQualificationSourceRoot();
    try {
      const omitted = requiredClosure.entries[0];
      fs.rmSync(path.join(source.root, omitted.path));
      commitFixtureMutation(source.root, omitted.path);
      expect(() => assertMirrorClosureComplete(requiredClosure, source.root))
        .toThrow(`Qualification source mirror is missing required checker dependency: ${omitted.path}`);
    } finally { source.cleanup(); }
  });

  test('reports a required dependency mode mismatch in an owned mirror fixture', () => {
    const source = createQualificationSourceRoot();
    try {
      const changed = requiredClosure.entries.find(entry => entry.mode === '100644');
      expect(changed).toBeDefined();
      const file = path.join(source.root, changed.path);
      fs.chmodSync(file, 0o755);
      commitFixtureMutation(source.root, changed.path);
      expect(() => assertMirrorClosureComplete(requiredClosure, source.root))
        .toThrow(`Qualification source mirror has incorrect mode for checker dependency ${changed.path}: expected 100644, found 100755`);
    } finally { source.cleanup(); }
  });
});
