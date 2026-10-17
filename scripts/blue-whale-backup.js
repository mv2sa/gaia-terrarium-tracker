#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { createBackupRecoveryService } = require('../lib/services/backup-recovery');
const { parsePointIndex } = require('../lib/backup-recovery/descriptor');
const { isPathOverlap } = require('../lib/backup-recovery/resources');
const { createApplyContextFactory } = require('./blue-whale-apply-context');

const ALLOWED_COMMANDS = new Set([
  'capture',
  'preview',
  'apply'
]);

const ALLOWED_FLAGS_BY_COMMAND = {
  capture: new Set([
    'root-n',
    'root-r',
    'root-t',
    'root-a',
    'app-repo',
    'media-repo',
    'password-file',
    'binary-path',
    'scratch-dir',
    'out-point',
    'help'
  ]),
  preview: new Set([
    'point',
    'destination',
    'app-repo',
    'media-repo',
    'password-file',
    'binary-path',
    'scratch-dir',
    'help'
  ]),
  apply: new Set([
    'point',
    'destination',
    'confirmation-hash',
    'apply',
    'app-repo',
    'media-repo',
    'password-file',
    'binary-path',
    'scratch-dir',
    'out-job',
    'job-id',
    'help'
  ])
};

const SAFE_MESSAGES = {
  CLI_ARGUMENT_REQUIRED: 'Required command-line argument was not provided',
  CLI_UNKNOWN_FLAG: 'Unknown command-line flag',
  CLI_DUPLICATE_FLAG: 'Duplicate command-line flag',
  CLI_INVALID_FLAG: 'Invalid command-line flag option',
  CLI_UNKNOWN_COMMAND: 'Unknown command',
  CLI_UNEXPECTED_ARGUMENT: 'Unexpected positional arguments',
  CLI_FILE_NOT_FOUND: 'Required file does not exist',
  CLI_DIR_NOT_FOUND: 'Required directory does not exist',
  CLI_FILE_INVALID: 'Target is not a safe regular file',
  CLI_DIR_INVALID: 'Target is not a safe directory',
  CLI_POINT_FILE_REQUIRED: 'Point record file path is required',
  CLI_POINT_INLINE_FORBIDDEN: 'Inline JSON forbidden; point must be a file path',
  CLI_POINT_NOT_FOUND: 'Point record file does not exist',
  CLI_POINT_INVALID: 'Point record must be a single-link regular file',
  CLI_POINT_PERMISSIONS_INSECURE: 'Point record file permissions must be 0600',
  CLI_POINT_TOO_LARGE: 'Point record file exceeds size limit',
  CLI_POINT_MALFORMED: 'Point record file is malformed JSON',
  CLI_APPLY_CONFIRMATION_REQUIRED: 'Apply confirmation flag is required',
  CLI_OUTPUT_OVERLAP_FORBIDDEN: 'Output path overlaps with protected storage',
  CLI_OUTPUT_UNSAFE: 'Output path or parent directory is insecure',
  EEXIST: 'Output file already exists; refusing to overwrite',
  CONFIRMATION_HASH_REQUIRED: 'confirmationHash is required to apply restoration',
  CONFIRMATION_HASH_MISMATCH: 'Confirmation hash does not match restoration preview',
  RESTORE_JOB_INVALID: 'Restore job record is invalid',
  CLI_CAPTURE_SESSION_REQUIRED: 'Capture requires the live controlled-source operator process; a session token or disk record is not capture authority'
};

function cliError(message, code = 'CLI_ERROR') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function sanitizeCliErrorMessage(code) {
  if (SAFE_MESSAGES[code]) {
    return SAFE_MESSAGES[code];
  }
  return 'Command execution failed';
}

function parseArgs(argv) {
  const parsed = {
    command: null,
    flags: {},
    positionals: []
  };

  const args = argv.slice(2);
  let i = 0;
  const seenFlags = new Set();

  while (i < args.length) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      parsed.flags.help = true;
      i++;
    } else if (arg.startsWith('--')) {
      let key = arg.slice(2);
      let value = null;

      const eqIdx = key.indexOf('=');
      if (eqIdx !== -1) {
        value = key.slice(eqIdx + 1);
        key = key.slice(0, eqIdx);
      }

      if (seenFlags.has(key)) {
        throw cliError(`Duplicate flag: --${key}`, 'CLI_DUPLICATE_FLAG');
      }
      seenFlags.add(key);

      if (key === 'apply') {
        if (value !== null) {
          throw cliError('--apply must be a bare flag without a value', 'CLI_INVALID_FLAG');
        }
        if (i + 1 < args.length && !args[i + 1].startsWith('--') && (args[i + 1] === 'true' || args[i + 1] === 'false')) {
          throw cliError('--apply must be a bare flag without a value', 'CLI_INVALID_FLAG');
        }
        parsed.flags.apply = true;
        i++;
      } else if (value !== null) {
        parsed.flags[key] = value;
        i++;
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        parsed.flags[key] = args[i + 1];
        i += 2;
      } else {
        parsed.flags[key] = true;
        i++;
      }
    } else if (!parsed.command) {
      if (!ALLOWED_COMMANDS.has(arg)) {
        throw cliError(`Unknown command: ${arg}`, 'CLI_UNKNOWN_COMMAND');
      }
      parsed.command = arg;
      i++;
    } else {
      parsed.positionals.push(arg);
      i++;
    }
  }

  if (parsed.positionals.length > 0) {
    throw cliError(`Unexpected positional arguments: ${parsed.positionals.join(', ')}`, 'CLI_UNEXPECTED_ARGUMENT');
  }

  if (parsed.command && ALLOWED_FLAGS_BY_COMMAND[parsed.command]) {
    const allowed = ALLOWED_FLAGS_BY_COMMAND[parsed.command];
    for (const flag of Object.keys(parsed.flags)) {
      if (!allowed.has(flag)) {
        throw cliError(`Unknown flag for command '${parsed.command}': --${flag}`, 'CLI_UNKNOWN_FLAG');
      }
    }
  }

  return parsed;
}

function printUsage() {
  const text = `
Usage: node scripts/blue-whale-backup.js <command> [options]

Commands:
  capture              Execute coherent source cut and backup to repositories
  preview              Validate destination and preview restoration from repositories
  apply                Apply confirmed restoration into private empty destination

Options:
  --help, -h               Show this help message
  --root-n <path>          Path to Notes root directory (N)
  --root-r <path>          Path to Resident profile authority root directory (R)
  --root-t <path>          Path to Timelapse media root directory (T)
  --root-a <path>          Path to Sensor authority root directory (A)
  --app-repo <path>        Path to restic application repository
  --media-repo <path>      Path to restic media repository
  --password-file <path>   Path to restic password file
  --binary-path <path>     Explicit path to restic executable binary
  --scratch-dir <path>     Explicit private scratch directory
  --point <path>           Point index JSON file path (0600 mode)
  --destination <path>     Destination installation root directory
  --confirmation-hash <h>  Confirmation hash generated from preview
  --apply                  Explicit confirmation flag required for apply (bare only)
  --out-point <path>       Output path to save captured point index JSON (wx 0600)
  --out-job <path>         Output path to save applied restore job record JSON (wx 0600)
  --job-id <uuid>          Resume the same verified interrupted restore job

Capture is an in-process operator command: main(argv, null, { session }). The live
controller owns the populated staging workspace and named writers. Standalone
capture cannot attach through a string token; preview and apply are standalone.
`;
  console.log(text.trim());
}

function assertExplicitFile(filePath, label) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw cliError(`${label} is required`, 'CLI_ARGUMENT_REQUIRED');
  }
  const resolved = path.resolve(filePath);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch (_) {
    throw cliError(`${label} does not exist: ${resolved}`, 'CLI_FILE_NOT_FOUND');
  }
  if (real !== resolved) {
    throw cliError(`${label} must be a canonical path: ${resolved}`, 'CLI_FILE_INVALID');
  }

  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw cliError(`${label} must be a single-link regular file: ${resolved}`, 'CLI_FILE_INVALID');
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw cliError(`${label} owner UID mismatch`, 'CLI_FILE_INVALID');
    }
  } finally {
    fs.closeSync(fd);
  }
  return resolved;
}

function assertExplicitDir(dirPath, label) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw cliError(`${label} is required`, 'CLI_ARGUMENT_REQUIRED');
  }
  const resolved = path.resolve(dirPath);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch (_) {
    throw cliError(`${label} does not exist: ${resolved}`, 'CLI_DIR_NOT_FOUND');
  }
  if (real !== resolved) {
    throw cliError(`${label} must be a canonical path: ${resolved}`, 'CLI_DIR_INVALID');
  }

  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw cliError(`${label} must be a directory: ${resolved}`, 'CLI_DIR_INVALID');
  }
  if ((stat.mode & 0o777) !== 0o700) {
    throw cliError(`${label} permissions must be 0700: ${resolved}`, 'CLI_DIR_INVALID');
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw cliError(`${label} owner UID mismatch`, 'CLI_DIR_INVALID');
  }
  return resolved;
}

function parsePointFile(pointPath) {
  if (typeof pointPath !== 'string' || !pointPath.trim()) {
    throw cliError('--point <path> is required', 'CLI_POINT_FILE_REQUIRED');
  }
  if (pointPath.trim().startsWith('{')) {
    throw cliError('--point must be a file path, inline JSON is forbidden', 'CLI_POINT_INLINE_FORBIDDEN');
  }
  const resolved = path.resolve(pointPath);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch (_) {
    throw cliError(`Point record file does not exist: ${resolved}`, 'CLI_POINT_NOT_FOUND');
  }
  if (real !== resolved) {
    throw cliError('Point record path must be canonical', 'CLI_POINT_INVALID');
  }

  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let buf;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw cliError('Point record must be a single-link regular file', 'CLI_POINT_INVALID');
    }
    if ((stat.mode & 0o777) !== 0o600) {
      throw cliError('Point record file must have 0600 permissions', 'CLI_POINT_PERMISSIONS_INSECURE');
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw cliError('Point record owner UID mismatch', 'CLI_POINT_INVALID');
    }
    if (stat.size > 1024 * 1024) {
      throw cliError('Point record file size exceeds limit of 1 MiB', 'CLI_POINT_TOO_LARGE');
    }

    buf = Buffer.alloc(stat.size);
    let bytesRead = 0;
    while (bytesRead < stat.size) {
      const read = fs.readSync(fd, buf, bytesRead, stat.size - bytesRead, bytesRead);
      if (read === 0) break;
      bytesRead += read;
    }
    if (bytesRead !== stat.size) {
      throw cliError('Unexpected EOF reading point record', 'CLI_POINT_MALFORMED');
    }
  } finally {
    fs.closeSync(fd);
  }

  return parsePointIndex(buf.toString('utf8'));
}

function writeExclusiveSecureJson(outputPath, data, forbiddenOverlapPaths = []) {
  if (!outputPath) return;
  const resolved = path.resolve(outputPath);

  const parent = path.dirname(resolved);
  let realParent;
  try {
    realParent = fs.realpathSync(parent);
  } catch (_) {
    throw cliError('Output parent directory does not exist', 'CLI_OUTPUT_UNSAFE');
  }
  if (realParent !== parent) {
    throw cliError('Output parent directory is not canonical', 'CLI_OUTPUT_UNSAFE');
  }

  const parentStat = fs.lstatSync(parent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw cliError('Output parent must be a directory', 'CLI_OUTPUT_UNSAFE');
  }
  if ((parentStat.mode & 0o777) !== 0o700) {
    throw cliError('Output parent directory permissions must be 0700', 'CLI_OUTPUT_UNSAFE');
  }
  if (typeof process.getuid === 'function' && parentStat.uid !== process.getuid()) {
    throw cliError('Output parent directory owner mismatch', 'CLI_OUTPUT_UNSAFE');
  }

  for (const forbidden of forbiddenOverlapPaths) {
    if (forbidden && isPathOverlap(resolved, forbidden)) {
      throw cliError(`Output file path overlaps with protected path: ${forbidden}`, 'CLI_OUTPUT_OVERLAP_FORBIDDEN');
    }
  }

  const content = `${JSON.stringify(data, null, 2)}\n`;
  const fd = fs.openSync(
    resolved,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
    0o600
  );
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const parentFd = fs.openSync(parent, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
  try { fs.fsyncSync(parentFd); }
  finally { fs.closeSync(parentFd); }
}

function extractRoots(flags) {
  const n = flags['root-n'];
  const r = flags['root-r'];
  const t = flags['root-t'];
  const a = flags['root-a'];

  if (n && r && t && a) {
    return {
      N: assertExplicitDir(n, '--root-n'),
      R: assertExplicitDir(r, '--root-r'),
      T: assertExplicitDir(t, '--root-t'),
      A: assertExplicitDir(a, '--root-a')
    };
  }
  return null;
}

async function runCaptureCommand({ flags, service, operatorContext }) {
  const session = operatorContext?.session;
  if (!session || typeof session !== 'object') {
    throw cliError('Live capture session required', 'CLI_CAPTURE_SESSION_REQUIRED');
  }
  const roots = extractRoots(flags);
  if (!roots) throw cliError('All source roots --root-n, --root-r, --root-t, --root-a are required', 'CLI_ARGUMENT_REQUIRED');
  const binaryPath = assertExplicitFile(flags['binary-path'], '--binary-path');
  const scratchDir = assertExplicitDir(flags['scratch-dir'], '--scratch-dir');
  const appRepoDir = assertExplicitDir(flags['app-repo'], '--app-repo');
  const mediaRepoDir = assertExplicitDir(flags['media-repo'], '--media-repo');
  const passwordFile = assertExplicitFile(flags['password-file'], '--password-file');
  const repos = { binaryPath, appRepoDir, mediaRepoDir, passwordFile, scratchDir };
  const point = await service.capture({ session, paths: roots, repos });
  if (flags['out-point']) {
    writeExclusiveSecureJson(flags['out-point'], point, [
      roots.N, roots.R, roots.T, roots.A, repos.appRepoDir, repos.mediaRepoDir, repos.scratchDir
    ]);
  }
  console.log(JSON.stringify({ ok: true, point }));
  return 0;
}

async function runPreviewCommand({ flags, service }) {
  const point = parsePointFile(flags.point);
  const destinationRoot = assertExplicitDir(flags.destination, '--destination');
  const binaryPath = assertExplicitFile(flags['binary-path'], '--binary-path');
  const scratchDir = assertExplicitDir(flags['scratch-dir'], '--scratch-dir');
  const appRepoDir = assertExplicitDir(flags['app-repo'], '--app-repo');
  const mediaRepoDir = assertExplicitDir(flags['media-repo'], '--media-repo');
  const passwordFile = assertExplicitFile(flags['password-file'], '--password-file');
  const repos = { binaryPath, appRepoDir, mediaRepoDir, passwordFile, scratchDir };
  const preview = await service.previewRestore({ point, destinationRoot, repos });
  console.log(JSON.stringify({ ok: true, preview }));
  return 0;
}

async function runApplyCommand({ flags, service }) {
  if (!flags.apply) throw cliError('--apply flag is required to confirm restoration', 'CLI_APPLY_CONFIRMATION_REQUIRED');
  const point = parsePointFile(flags.point);
  const destinationRoot = assertExplicitDir(flags.destination, '--destination');
  const confirmationHash = flags['confirmation-hash'];
  if (!confirmationHash || typeof confirmationHash !== 'string') {
    throw cliError('--confirmation-hash is required', 'CLI_ARGUMENT_REQUIRED');
  }
  const jobId = flags['job-id'];
  if (jobId !== undefined && (typeof jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(jobId))) {
    throw cliError('Resume job ID must be a canonical UUIDv4', 'RESTORE_JOB_ID_INVALID');
  }
  const binaryPath = assertExplicitFile(flags['binary-path'], '--binary-path');
  const scratchDir = assertExplicitDir(flags['scratch-dir'], '--scratch-dir');
  const appRepoDir = assertExplicitDir(flags['app-repo'], '--app-repo');
  const mediaRepoDir = assertExplicitDir(flags['media-repo'], '--media-repo');
  const passwordFile = assertExplicitFile(flags['password-file'], '--password-file');
  const repos = { binaryPath, appRepoDir, mediaRepoDir, passwordFile, scratchDir };
  const jobRoot = path.join(path.dirname(destinationRoot), '.gaia-restore-jobs');
  const result = await service.applyRestore({ point, destinationRoot, confirmationHash, jobRoot, jobId, repos });
  const { job: jobRecord, jobPath, paths } = result;
  if (!jobRecord || typeof jobPath !== 'string' || !paths) {
    throw cliError('Restore returned no completed job and explicit paths', 'RESTORE_JOB_INVALID');
  }
  if (flags['out-job']) {
    writeExclusiveSecureJson(flags['out-job'], jobRecord, [
      destinationRoot, repos.appRepoDir, repos.mediaRepoDir, repos.scratchDir
    ]);
  }
  console.log(JSON.stringify({ ok: true, job: jobRecord, jobPath, paths }));
  return 0;
}

async function main(argv = process.argv, injectedService = null, operatorContext = null) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    const code = (err && typeof err === 'object' && typeof err.code === 'string') ? err.code : 'CLI_PARSE_ERROR';
    const message = sanitizeCliErrorMessage(code, err && err.message);
    console.error(JSON.stringify({ ok: false, code, message }));
    return 1;
  }

  if (parsed.flags.help || !parsed.command) {
    printUsage();
    return 0;
  }

  const service = injectedService || createBackupRecoveryService({
    fs,
    path,
    Database,
    createKeeperContinuityService,
    createSensorAuthorityService,
    createApplyContext: createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database })
  });

  try {
    switch (parsed.command) {
      case 'capture':
        return await runCaptureCommand({ flags: parsed.flags, service, operatorContext });
      case 'preview':
        return await runPreviewCommand({ flags: parsed.flags, service });
      case 'apply':
        return await runApplyCommand({ flags: parsed.flags, service });

      default:
        throw cliError(`Unknown command: ${parsed.command}`, 'CLI_UNKNOWN_COMMAND');
    }
  } catch (err) {
    const code = (err && typeof err === 'object' && typeof err.code === 'string') ? err.code : 'COMMAND_FAILED';
    const message = sanitizeCliErrorMessage(code, err && err.message);
    console.error(JSON.stringify({ ok: false, code, message }));
    return 1;
  }
}

if (require.main === module) {
  main().then(code => {
    if (code !== 0) process.exit(code);
  }).catch(() => {
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  main,
  printUsage,
  sanitizeCliErrorMessage,
  createApplyContextFactory
};
