'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const { checkDesignDrift } = require('../check-design-drift');
const { loadProjects, run: checkProjects } = require('../check-project-docs');
const { checkBaselineFrozen } = require('../check-baseline-frozen');
const { hookEnvironment } = require('./hook-environment');

const GIT_OUTPUT_MAX_BUFFER = 16 * 1024 * 1024;

function checkPushContexts({
  cwd = process.cwd(),
  contexts,
  env = process.env,
  logger = console,
  execImpl = execFileSync
}) {
  const git = args => {
    try {
      return execImpl('git', args, {
        cwd,
        env: hookEnvironment(env),
        encoding: 'utf8',
        maxBuffer: GIT_OUTPUT_MAX_BUFFER
      });
    } catch (error) {
      if (error && error.code === 'ENOBUFS') {
        throw new Error(`Outgoing Git ${args[0]} output exceeds ${GIT_OUTPUT_MAX_BUFFER} byte limit`);
      }
      throw error;
    }
  };
  for (const { commit, base, comparisonBase } of contexts) {
    for (const oid of [commit, base, comparisonBase]) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid || '')) throw new Error('Push context requires pinned commit OIDs');
      git(['cat-file', '-e', `${oid}^{commit}`]);
    }
    // Never use HEAD or an empty staged diff for a post-commit push decision.
    git(['diff', '--check', base, commit, '--']);
    const files = git(['diff', '--name-only', '--no-renames', '-z', base, commit, '--']).split('\0').filter(Boolean);
    const deletedFiles = git(['diff', '--name-only', '--no-renames', '--diff-filter=D', '-z', base, commit, '--']).split('\0').filter(Boolean);
    const read = file => git(['show', `${commit}:${file}`]);
    // Pre-read every present changed file: legacy design readers tolerate absent files, but an
    // outgoing Git object read failure must not silently remove a file from review.
    const contents = new Map(files.filter(file => !deletedFiles.includes(file)).map(file => [file, read(file)]));
    const design = checkDesignDrift(files, { env, logger, deletedFiles, readFileSyncImpl: file => contents.get(file) });
    if (!design.ok) throw new Error('Outgoing design context failed');
    const projectDir = path.join(cwd, 'docs/projects');
    const projects = loadProjects({ projectDir,
      readdirSync: () => git(['ls-tree', '--name-only', commit, 'docs/projects/']).split('\n').filter(Boolean).map(file => path.basename(file)),
      readFileSync: file => read(path.relative(cwd, file)) });
    if (!checkProjects({ logger, loadProjectsImpl: () => projects, readFileSync: () => read('docs/projects/README.md') })) {
      throw new Error('Outgoing project documentation context failed');
    }
    for (const baselineBase of new Set([base, comparisonBase])) {
      const readOptional = (ref, file) => git(['ls-tree', '--name-only', ref, '--', file]).trim() ? git(['show', `${ref}:${file}`]) : null;
      const baseline = checkBaselineFrozen({ baseRef: baselineBase,
        readCurrent: file => readOptional(commit, file), readBase: readOptional });
      if (!baseline.ok) throw new Error(`Outgoing baseline context failed: ${baseline.violations.join('; ')}`);
    }
  }
  return { ok: true };
}

if (require.main === module) {
  try { checkPushContexts({ contexts: JSON.parse(process.argv[2]) }); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { checkPushContexts };
