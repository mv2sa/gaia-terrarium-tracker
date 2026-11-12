'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { preparedToolsetRepository } = require('./prepared-toolset-repository');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function createRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepared-toolset-'));
  roots.push(root);
  return root;
}

function createPreparedNode(toolRoot) {
  const executable = path.join(toolRoot, 'node', 'bin', 'node');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, 'prepared node fixture');
  return executable;
}

describe('prepared toolset repository resolver', () => {
  test('resolves a toolset under a main checkout .git directory', () => {
    const parent = createRoot();
    const repositoryRoot = path.join(parent, 'checkout');
    const metadataDirectory = path.join(repositoryRoot, '.git');
    const toolRoot = path.join(metadataDirectory, 'ex02-toolset');
    fs.mkdirSync(toolRoot, { recursive: true });
    const executable = createPreparedNode(toolRoot);

    expect(preparedToolsetRepository(executable)).toBe(repositoryRoot);
  });

  test('resolves a linked worktree through its reciprocal canonical gitdir binding', () => {
    const parent = createRoot();
    const repositoryRoot = path.join(parent, 'linked-checkout');
    const metadataDirectory = path.join(parent, 'common.git', 'worktrees', 'lane');
    const toolRoot = path.join(metadataDirectory, 'ex02-toolset');
    fs.mkdirSync(toolRoot, { recursive: true });
    fs.mkdirSync(repositoryRoot, { recursive: true });
    fs.writeFileSync(path.join(metadataDirectory, 'gitdir'), `${path.join(repositoryRoot, '.git')}\n`);
    fs.writeFileSync(path.join(repositoryRoot, '.git'), `gitdir: ${metadataDirectory}\n`);
    const executable = createPreparedNode(toolRoot);

    expect(preparedToolsetRepository(executable)).toBe(repositoryRoot);
  });

  test('rejects a noncanonical worktree binding and a non-prepared interpreter path', () => {
    const parent = createRoot();
    const repositoryRoot = path.join(parent, 'linked-checkout');
    const metadataDirectory = path.join(parent, 'common.git', 'worktrees', 'lane');
    const toolRoot = path.join(metadataDirectory, 'ex02-toolset');
    fs.mkdirSync(toolRoot, { recursive: true });
    fs.mkdirSync(repositoryRoot, { recursive: true });
    fs.writeFileSync(path.join(metadataDirectory, 'gitdir'), `relative/${path.join(repositoryRoot, '.git')}\n`);
    fs.writeFileSync(path.join(repositoryRoot, '.git'), `gitdir: ${metadataDirectory}\n`);
    const executable = createPreparedNode(toolRoot);

    expect(() => preparedToolsetRepository(executable)).toThrow(/binding is invalid/);
    expect(() => preparedToolsetRepository(path.join(toolRoot, 'node', 'other', 'node')))
      .toThrow(/interpreter provenance is invalid/);
  });
});
