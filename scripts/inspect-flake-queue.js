'use strict';

const fs = require('fs');
const path = require('path');
const { git } = require('./local-ci/candidate-inputs');
const { readGateRecurrence } = require('./local-ci/gate-recurrence');
const { projectGateRecurrence } = require('./local-ci/gate-recurrence-view');

const MAX_ROOTS = 16;
const usage = 'Usage: node scripts/inspect-flake-queue.js --checkout <absolute-checkout-root> [--checkout <absolute-checkout-root> ...]';
const invalid = () => { throw new Error('Invalid checkout arguments.'); };

function argumentsToRoots(args) {
  if (!args.length || args.length % 2 || args.length > MAX_ROOTS * 2) invalid();
  const roots = [];
  for (let i = 0; i < args.length; i += 2) {
    const root = args[i + 1];
    if (args[i] !== '--checkout' || !root || !path.isAbsolute(root) ||
        path.resolve(root) !== root || roots.includes(root)) invalid();
    roots.push(root);
  }
  return roots;
}

function gitPath(output) {
  if (!output.endsWith('\n')) return null;
  const value = output.slice(0, -1);
  if (!path.isAbsolute(value) || path.resolve(value) !== value || /[\0\n\r]/.test(value)) return null;
  return value;
}

function identify(root) {
  try {
    if (fs.realpathSync(root) !== root || !fs.statSync(root).isDirectory()) invalid();
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM', 'EIO', 'ESTALE'].includes(error.code)) return null;
    throw error;
  }
  const opts = { noLazyFetch: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, maxBuffer: 4096 };
  try {
    const top = gitPath(git(root, ['rev-parse', '--show-toplevel'], opts));
    if (top === null) return null;
    if (top !== root) invalid();
    const common = gitPath(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], opts));
    if (common === null || common.trim() !== common || fs.realpathSync(common) !== common) return null;
    const stat = fs.statSync(common);
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if (error.message === 'Invalid checkout arguments.') throw error;
    // A directory with no checkout marker is invalid, while a broken marker is
    // a potentially corrupt checkout whose history cannot be assessed.
    try { fs.lstatSync(path.join(root, '.git')); } catch (marker) {
      if (marker.code === 'ENOENT') invalid();
    }
    return null;
  }
}

function summarize(root, aliases, view) {
  if (view.status !== 'observed') return { checkout: root, aliases, status: view.status };
  return { checkout: root, aliases, status: view.status, window: view.window,
    coverage: view.coverage, counts: view.counts, omittedCases: view.omittedCases,
    cases: view.cases.map(row => {
      const first = row.history.find(item => item.status === 'failed');
      const latest = row.history[row.history.length - 1];
      return { file: row.file, id: row.id, firstRetainedFailure: first?.runId || null,
        latestRetained: { runId: latest.runId, status: latest.status }, failures: row.failures,
        passes: row.passes, recurring: row.recurring, passFailSuspicion: row.passFailSuspicion };
    }),
    repeatedCommands: view.commands, omittedCommands: view.omittedCommands };
}

function inspect(roots) {
  const groups = new Map(), scopes = [];
  for (const root of roots) {
    const identity = identify(root);
    if (identity && groups.has(identity)) { groups.get(identity).aliases.push(root); continue; }
    const scope = { root, aliases: [], identity };
    scopes.push(scope);
    if (identity) groups.set(identity, scope);
  }
  return { authority: false, scopes: scopes.map(({ root, aliases, identity }) =>
    summarize(root, aliases, identity ? projectGateRecurrence(readGateRecurrence({ cwd: root })) : { status: 'unavailable' })) };
}

if (require.main === module) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else {
    try { console.log(JSON.stringify(inspect(argumentsToRoots(process.argv.slice(2))))); }
    catch (_) { console.error('Invalid checkout arguments. Use --help for usage.'); process.exitCode = 2; }
  }
}

module.exports = { argumentsToRoots, inspect };
