'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INITIAL_COMPARISON_MODE = 'initial-public-migration-v1';
const INITIAL_MIGRATION_CONTRACT = Object.freeze({ version: 1, mode: INITIAL_COMPARISON_MODE,
  syntheticRoot: '2e1281517bd2a91a64d6c1cc04b54d9657b9098a',
  mechanicalBaseline: '49588fe05da1dac1b371d9f53aaa3a7bdd178341',
  mechanicalBaselineTree: '32221735fbcb7f10994c8656480d3c75d2a3124f' });
const ERROR = 'Missing origin/master and no valid initial migration comparison binding.';
const TRACKING_REF = 'refs/remotes/origin/master';
const KEYS = ['version', 'mode', 'syntheticRoot', 'mechanicalBaseline', 'mechanicalBaselineTree', 'sourcePin', 'evidenceDigest'];

function resolveExactTrackingBase(cwd, gitImpl, fsImpl = fs) {
  try {
    gitImpl(cwd, ['--no-replace-objects', 'show-ref', '--verify', '--quiet', TRACKING_REF]);
  } catch (error) {
    if (error.status === 1) {
      try {
        const common = gitImpl(cwd, ['--no-replace-objects', 'rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
        try { fsImpl.lstatSync(path.join(common, TRACKING_REF)); throw new Error(ERROR); }
        catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
      } catch (dirError) { throw dirError.message === ERROR ? dirError : new Error(ERROR); }
      return null;
    }
    throw new Error(ERROR);
  }
  try {
    const oid = gitImpl(cwd, ['--no-replace-objects', 'show-ref', '--verify', '--hash', TRACKING_REF]).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw new Error(ERROR);
    const commit = gitImpl(cwd, ['--no-replace-objects', 'rev-parse', '--verify', `${oid}^{commit}`]).trim();
    if (commit !== oid) throw new Error(ERROR);
    return commit;
  } catch (_) { throw new Error(ERROR); }
}

function readBinding(cwd, gitImpl, fsImpl, contract) {
  const common = fsImpl.realpathSync(gitImpl(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  const directory = path.join(common, 'public-source-launch');
  const stat = fsImpl.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw new Error(ERROR);
  let fd;
  try {
    fd = fsImpl.openSync(path.join(directory, 'initial-comparison-base.json'), fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    const info = fsImpl.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.nlink !== 1 || info.size > 16384) throw new Error(ERROR);
    const bytes = fsImpl.readFileSync(fd);
    if (bytes.length !== info.size || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new Error(ERROR);
    const binding = JSON.parse(bytes.toString('utf8'));
    if (!binding || Array.isArray(binding) || Object.keys(binding).sort().join(',') !== [...KEYS].sort().join(',') ||
        KEYS.slice(0, 5).some(key => binding[key] !== contract[key]) || binding.version !== 1 ||
        !/^[a-f0-9]{40}$/.test(binding.sourcePin) || !/^[a-f0-9]{64}$/.test(binding.evidenceDigest)) throw new Error(ERROR);
    return Object.fromEntries(KEYS.map(key => [key, binding[key]]));
  } finally { if (fd !== undefined) fsImpl.closeSync(fd); }
}

function resolveComparisonBase({ cwd, head, candidateTree, gitImpl, fsImpl = fs, contract = INITIAL_MIGRATION_CONTRACT }) {
  const tracked = resolveExactTrackingBase(cwd, gitImpl, fsImpl);
  if (tracked) return { comparisonBase: tracked, binding: null };
  try {
    const verified = readBinding(cwd, gitImpl, fsImpl, contract);
    if (gitImpl(cwd, ['--no-replace-objects', 'for-each-ref', '--count=1', 'refs/replace/']).trim()) throw new Error(ERROR);
    const roots = gitImpl(cwd, ['--no-replace-objects', 'rev-list', '--max-parents=0', head]).trim().split(/\s+/);
    const tree = gitImpl(cwd, ['--no-replace-objects', 'rev-parse', '--verify', `${contract.mechanicalBaseline}^{tree}`]).trim();
    if (roots.length !== 1 || roots[0] !== contract.syntheticRoot || tree !== contract.mechanicalBaselineTree ||
        head === contract.mechanicalBaseline || candidateTree === contract.mechanicalBaselineTree) throw new Error(ERROR);
    gitImpl(cwd, ['--no-replace-objects', 'merge-base', '--is-ancestor', contract.mechanicalBaseline, head]);
    const digest = crypto.createHash('sha256').update(JSON.stringify(verified)).digest('hex');
    return { comparisonBase: contract.mechanicalBaseline, binding: { mode: contract.mode, digest } };
  } catch (_) { throw new Error(ERROR); }
}

function resolveInitialPushContext({ cwd, commits, gitImpl, fsImpl = fs, contract = INITIAL_MIGRATION_CONTRACT }) {
  if (resolveExactTrackingBase(cwd, gitImpl, fsImpl)) return null;
  if (commits.length !== 1 || commits[0].remoteRef !== 'refs/heads/master' || !/^0+$/.test(commits[0].remoteOid)) throw new Error(ERROR);
  const { commit, remoteRef } = commits[0];
  const candidateTree = gitImpl(cwd, ['--no-replace-objects', 'rev-parse', '--verify', `${commit}^{tree}`]).trim();
  const resolved = resolveComparisonBase({ cwd, head: commit, candidateTree, gitImpl, fsImpl, contract });
  if (!resolved.binding) throw new Error(ERROR);
  return [{ commit, base: resolved.comparisonBase, comparisonBase: resolved.comparisonBase,
    remoteRef, comparisonBaseBinding: resolved.binding }];
}

module.exports = {
  INITIAL_COMPARISON_MODE,
  INITIAL_MIGRATION_CONTRACT,
  resolveExactTrackingBase,
  resolveComparisonBase,
  resolveInitialPushContext
};
