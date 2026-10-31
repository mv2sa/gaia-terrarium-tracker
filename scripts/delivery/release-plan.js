'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { verifyDualImage, DIGEST_PATTERN } = require('../release-ci/verify-dual-image');
const { verify: verifyPublishedMetadata } = require('../release-ci/verify-published-metadata');
const { isStrictSemver, isFullRevision, readLedger, assertLedgerIntegrity } = require('../../lib/services/release-ledger');
const { oneReservation } = require('../release-ci/release-source');
const { OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY } = require('../../lib/image-repository-policy');

const PLATFORMS = ['linux/amd64', 'linux/arm64'];
const REPOSITORIES = [OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY];
const KEYS = ['version', 'expectedDigest', 'revision', 'platform'];
const MAX_BYTES = 4 * 1024 * 1024;
const refuse = () => { throw new Error('Release identity verification refused.'); };

/**
 * Read-only published identity planning. deps: {cwd=process.cwd(),fsImpl=fs,
 * execFileSyncImpl=execFileSync,env=process.env}. These are programmatic seams,
 * not request options. No executable/path/ledger override is accepted by plan.
 *
 * plan({version:strictSemver,expectedDigest:'sha256:<64 lowercase hex>',
 * revision:'<40 lowercase hex>',platform:'linux/amd64'|'linux/arm64'})
 * -> Promise<{ok:true,version,revision,indexDigest,platform,manifestDigest,imageRef,
 * verified:true,publicationAuthorization:false,deploymentAuthorization:false}>.
 * Error: {ok:false,error:{category,message},publicationAuthorization:false,
 * deploymentAuthorization:false}; no child output or metadata is returned.
 *
 * Reads only cwd/release-ledger.jsonl; requires its reservation and locally known
 * revision ancestral to origin/master. Reuses both existing registry verifiers.
 * Metadata reads are pinned to the verified immutable index, not mutable tags.
 * This proves published identity ONLY, never gate/review/source acceptance or
 * authority to reserve, publish, pull, deploy, or mutate anything.
 */
function createReleaseDelivery(deps = {}) {
  const cwd = path.resolve(deps.cwd || process.cwd());
  const disk = deps.fsImpl || fs;
  const exec = deps.execFileSyncImpl || execFileSync;
  const env = { PATH: '/usr/bin:/bin', HOME: (deps.env || process.env).HOME, LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', DOCKER_CLI_HINTS: 'false' };
  function execute(binary, args, text = true) {
    const output = exec(binary, args, { cwd, env, encoding: text ? 'utf8' : null,
      shell: false, timeout: 30000, maxBuffer: MAX_BYTES, stdio: ['ignore', 'pipe', 'pipe'] });
    if (typeof output !== 'string' && !Buffer.isBuffer(output)) refuse();
    if (Buffer.byteLength(output) > MAX_BYTES) refuse();
    return output;
  }
  const git = args => String(execute('/usr/bin/git', args)).trim();
  function ledgerBytes() {
    const file = path.join(cwd, 'release-ledger.jsonl');
    if (disk.realpathSync(cwd) !== cwd || disk.realpathSync(file) !== file) refuse();
    const fd = disk.openSync(file, disk.constants.O_RDONLY | disk.constants.O_NOFOLLOW);
    try {
      const before = disk.fstatSync(fd);
      if (!before.isFile() || before.size > MAX_BYTES) refuse();
      const bytes = disk.readFileSync(fd);
      const after = disk.fstatSync(fd);
      if (bytes.length > MAX_BYTES || before.size !== after.size || before.mtimeMs !== after.mtimeMs
        || before.ctimeMs !== after.ctimeMs) refuse();
      return bytes;
    } finally { disk.closeSync(fd); }
  }
  return {
    async plan(request) {
      let category = 'argument';
      try {
        if (!request || Object.getPrototypeOf(request) !== Object.prototype
          || Reflect.ownKeys(request).some(key => !KEYS.includes(key))) refuse();
        const { version, expectedDigest, revision, platform } = request;
        if (typeof version !== 'string' || version.length > 128 || !isStrictSemver(version)
          || typeof expectedDigest !== 'string' || !DIGEST_PATTERN.test(expectedDigest)
          || !isFullRevision(revision) || !PLATFORMS.includes(platform)) refuse();
        category = 'ledger';
        const bytes = ledgerBytes();
        const entries = readLedger(bytes.toString('utf8'));
        assertLedgerIntegrity(entries);
        if (oneReservation(entries, version).revision !== revision) refuse();
        category = 'source';
        if (git(['rev-parse', '--show-toplevel']) !== cwd
          || git(['rev-parse', '--verify', `${revision}^{commit}`]) !== revision) refuse();
        const master = git(['rev-parse', '--verify', 'refs/remotes/origin/master^{commit}']);
        if (!isFullRevision(master)) refuse();
        git(['merge-base', '--is-ancestor', revision, master]);
        const validRefs = new Set(REPOSITORIES.flatMap(repo => [`${repo}:${version}`, `${repo}@${expectedDigest}`]));
        const rawExec = (command, args) => {
          if (command !== 'docker' || args.length !== 5 || args.slice(0, 4).join(' ') !== 'buildx imagetools inspect --raw'
            || !validRefs.has(args[4])) refuse();
          return { status: 0, stdout: execute('/usr/bin/docker', args, false), stderr: '' };
        };
        category = 'registry';
        const verified = verifyDualImage({ version, expectedDigest,
          ledgerPath: path.join(cwd, 'release-ledger.jsonl'),
          fs: { readFileSync: file => {
            if (file !== path.join(cwd, 'release-ledger.jsonl')) refuse();
            return bytes.toString('utf8');
          } }, exec: rawExec });
        category = 'metadata';
        const metadataExec = (command, args) => {
          const repository = REPOSITORIES.find(repo => `${repo}:${version}` === args[5]);
          const formats = PLATFORMS.map(item => `{{json (index .Image "${item}")}}`);
          if (command !== 'docker' || args.length !== 6 || args.slice(0, 4).join(' ') !== 'buildx imagetools inspect --format'
            || !formats.includes(args[4]) || !repository) refuse();
          return String(execute('/usr/bin/docker', [...args.slice(0, 5), `${repository}@${expectedDigest}`]));
        };
        if (verifyPublishedMetadata({ version, revision, exec: metadataExec }) !== true) refuse();
        category = 'changed';
        if (!ledgerBytes().equals(bytes)
          || git(['rev-parse', '--verify', 'refs/remotes/origin/master^{commit}']) !== master) refuse();
        return { ok: true, version, revision, indexDigest: expectedDigest, platform,
          manifestDigest: verified.platforms[platform], imageRef: `${GAIA_IMAGE_REPOSITORY}@${expectedDigest}`,
          verified: true, publicationAuthorization: false, deploymentAuthorization: false };
      } catch (_) {
        return { ok: false, error: { category, message: `Release plan refused: ${category}.` },
          publicationAuthorization: false, deploymentAuthorization: false };
      }
    }
  };
}
module.exports = { createReleaseDelivery };
