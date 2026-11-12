'use strict';

const fs = require('fs');
const path = require('path');

function isCanonicalAbsolute(value) {
  return typeof value === 'string' && path.isAbsolute(value) && path.normalize(value) === value;
}

function assertCanonicalDirectory(directory) {
  if (!isCanonicalAbsolute(directory)) throw new Error('Prepared toolset repository binding is invalid.');
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory) {
    throw new Error('Prepared toolset repository is noncanonical.');
  }
}

function preparedToolsetRepository(execPath = process.execPath) {
  if (!isCanonicalAbsolute(execPath)) throw new Error('Prepared toolset interpreter path is invalid.');

  const toolRoot = path.resolve(execPath, '../../..');
  if (path.join(toolRoot, 'node', 'bin', 'node') !== execPath) {
    throw new Error('Prepared toolset interpreter provenance is invalid.');
  }
  assertCanonicalDirectory(toolRoot);

  const metadataDirectory = path.dirname(toolRoot);
  assertCanonicalDirectory(metadataDirectory);

  if (path.basename(metadataDirectory) === '.git') {
    const repositoryRoot = path.dirname(metadataDirectory);
    assertCanonicalDirectory(repositoryRoot);
    if (path.join(repositoryRoot, '.git') !== metadataDirectory) {
      throw new Error('Prepared toolset repository binding is invalid.');
    }
    try {
      fs.lstatSync(path.join(metadataDirectory, 'gitdir'));
      throw new Error('Prepared toolset repository binding is ambiguous.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return repositoryRoot;
  }

  const bindingFile = path.join(metadataDirectory, 'gitdir');
  const bindingStat = fs.lstatSync(bindingFile);
  if (!bindingStat.isFile()) throw new Error('Prepared toolset worktree binding is invalid.');

  const worktreeGitFile = fs.readFileSync(bindingFile, 'utf8').trim();
  if (!isCanonicalAbsolute(worktreeGitFile) || path.basename(worktreeGitFile) !== '.git') {
    throw new Error('Prepared toolset worktree binding is invalid.');
  }

  const repositoryRoot = path.dirname(worktreeGitFile);
  assertCanonicalDirectory(repositoryRoot);

  const repositoryGitFile = path.join(repositoryRoot, '.git');
  const repositoryGitStat = fs.lstatSync(repositoryGitFile);
  if (!repositoryGitStat.isFile() || fs.realpathSync(repositoryGitFile) !== repositoryGitFile) {
    throw new Error('Prepared toolset worktree binding is invalid.');
  }

  const repositoryBinding = fs.readFileSync(repositoryGitFile, 'utf8').trim();
  const prefix = 'gitdir: ';
  if (!repositoryBinding.startsWith(prefix)) throw new Error('Prepared toolset worktree binding is invalid.');

  const adminDirectory = repositoryBinding.slice(prefix.length);
  if (!isCanonicalAbsolute(adminDirectory) || adminDirectory !== metadataDirectory) {
    throw new Error('Prepared toolset worktree binding is invalid.');
  }
  assertCanonicalDirectory(adminDirectory);

  return repositoryRoot;
}

module.exports = { preparedToolsetRepository };
