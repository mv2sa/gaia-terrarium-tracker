'use strict';

// CLI for reserving a release identity in the durable JSONL ledger.
//
// Dry-run by default; pass --apply to mutate the ledger.
//
// Usage:
//   node scripts/release-ci/reserve-release-id-cli.cjs \
//     --version 2.1.0 --revision <40-char-sha> --reserved-by operator \
//     [--repository old|gaia] [--ledger path/to/release-ledger.jsonl] [--apply]

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { reserveReleaseId } = require('../../lib/services/release-ledger');
const {
  DEFAULT_IMAGE_REPOSITORY_SELECTOR,
  OLD_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR,
  IMAGE_REPOSITORY_SELECTORS,
  DEFAULT_IMAGE_REPOSITORY,
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY,
  IMAGE_REPOSITORIES,
  resolveImageRepository,
  resolveImageRepositorySelector
} = require('../../lib/image-repository-policy');

const IMAGE_REPOSITORY = 'ghcr.io/mv2sa/terrarium-tracker';

const KNOWN_FLAGS = new Set([
  '--version',
  '--revision',
  '--reserved-by',
  '--ledger',
  '--repository',
  '--apply'
]);

function parseArgs(argv) {
  const args = {
    apply: false,
    repository: DEFAULT_IMAGE_REPOSITORY_SELECTOR,
    imageRepository: DEFAULT_IMAGE_REPOSITORY
  };
  const seenFlags = new Set();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: "${arg}".`);
    }

    if (!KNOWN_FLAGS.has(arg)) {
      throw new Error(`Unknown flag: "${arg}".`);
    }

    if (seenFlags.has(arg)) {
      throw new Error(`Duplicate flag: "${arg}".`);
    }
    seenFlags.add(arg);

    if (arg === '--apply') {
      args.apply = true;
      continue;
    }

    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`Flag "${arg}" requires a value.`);
    }

    const value = argv[++i];

    if (arg === '--version') {
      args.version = value;
    } else if (arg === '--revision') {
      args.revision = value;
    } else if (arg === '--reserved-by') {
      args.reservedBy = value;
    } else if (arg === '--ledger') {
      args.ledgerPath = value;
    } else if (arg === '--repository') {
      const selector = resolveImageRepositorySelector(value);
      args.repository = selector;
      args.imageRepository = resolveImageRepository(selector);
    }
  }

  return args;
}

function defaultExec(cmd, args) {
  try {
    const stdout = execFileSync(cmd, args, { encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: err.stdout ? String(err.stdout) : '',
      stderr: err.stderr ? String(err.stderr) : String(err.message)
    };
  }
}

function main({
  argv = process.argv.slice(2),
  fs: fsImpl = fs,
  exec = defaultExec,
  logger = console,
  exit = process.exit
} = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    logger.error(`Error: ${err.message}`);
    return exit(1);
  }

  const ledgerPath = args.ledgerPath
    ? path.resolve(args.ledgerPath)
    : path.resolve(__dirname, '..', '..', 'release-ledger.jsonl');

  if (!args.version || !args.revision || !args.reservedBy) {
    logger.error('Usage: reserve-release-id --version <semver> --revision <sha> --reserved-by <who> [--repository old|gaia] [--apply]');
    return exit(1);
  }

  try {
    const result = reserveReleaseId({
      fs: fsImpl,
      ledgerPath,
      version: args.version,
      revision: args.revision,
      reservedBy: args.reservedBy,
      apply: args.apply || false,
      exec,
      imageRepositories: [
        args.imageRepository,
        ...[OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY]
          .filter(repository => repository !== args.imageRepository)
      ],
      logger
    });
    return exit(result.applied ? 0 : 0);
  } catch (err) {
    logger.error(`Error: ${err.message}`);
    return exit(1);
  }
}

module.exports = {
  DEFAULT_IMAGE_REPOSITORY_SELECTOR,
  OLD_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR,
  IMAGE_REPOSITORY_SELECTORS,
  DEFAULT_IMAGE_REPOSITORY,
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY,
  IMAGE_REPOSITORY,
  IMAGE_REPOSITORIES,
  resolveImageRepository,
  resolveImageRepositorySelector,
  KNOWN_FLAGS,
  parseArgs,
  defaultExec,
  main
};
