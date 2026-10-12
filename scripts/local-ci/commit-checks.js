'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const { hookEnvironment, assertCanonicalIndex } = require('./hook-environment');

const CONTEXT_COMMANDS = [
  ['git', ['diff', '--cached', '--check']],
  [process.execPath, ['scripts/check-project-docs.js', '--staged']],
  [process.execPath, ['scripts/check-design-drift.js']],
  [process.execPath, ['scripts/check-baseline-frozen.js']]
];

// The project/design readers use the index, but their executable implementation and the
// baseline reader still come from disk. Never approve different unstaged inputs to these checks.
function isContextInput(file) {
  return /^(?:scripts\/|\.husky\/|docs\/projects\/)/.test(file) ||
    /^(?:package(?:-lock)?\.json|DESIGN\.md|AGENTS\.md|\.(?:filesize|knip|complexity)-baseline\.json)$/.test(file) ||
    file === '.github/copilot-instructions.md' || file === '.npmrc';
}

function assertContextInputs({ cwd, execImpl, env }) {
  const unstaged = execImpl('git', ['diff', '--name-only', '-z'], { cwd, env, encoding: 'utf8' }).split('\0').filter(Boolean);
  const untracked = execImpl('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd, env, encoding: 'utf8' }).split('\0').filter(Boolean);
  const unsafe = [...unstaged, ...untracked].filter(isContextInput);
  if (unsafe.length) throw new Error(`Context-check read inputs differ from the index; fully stage or restore them first: ${unsafe.join(', ')}`);
}

function runCommitChecks({ cwd = process.cwd(), execImpl = execFileSync, contexts, env: inputEnv = process.env } = {}) {
  assertCanonicalIndex({ cwd, execImpl, inputEnv });
  const env = hookEnvironment(inputEnv);
  assertContextInputs({ cwd, execImpl, env });
  if (contexts !== undefined) {
    if (!Array.isArray(contexts) || !contexts.length) throw new Error('Push contexts must not be empty');
    execImpl(process.execPath, [path.join(__dirname, 'push-context-checks.js'), JSON.stringify(contexts)], { cwd, env, stdio: 'inherit' });
  } else {
    for (const [command, args] of CONTEXT_COMMANDS) {
      execImpl(command, args, { cwd, env, stdio: 'inherit' });
    }
  }
  return { ok: true };
}

if (require.main === module) {
  try {
    runCommitChecks();
  } catch (error) {
    console.error(`Commit context checks failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { runCommitChecks };
