'use strict';

// Advisory PR soft size-limit checker.
//
// Measures `git diff --numstat -z -M <base>...<head>` using the same counting rules as
// `mv2sa/.github`'s `pr-intake.yml` `needs:split` advisory:
//   - additions + deletions > 4,000 triggers an advisory warning
//   - tests and docs are included
//   - lockfiles and Gaia generated/vendored artifacts are excluded
//   - never fails a run on size (exits 0; only CLI/git/redaction errors exit 1)

const { execFileSync } = require('child_process');

const SOFT_SIZE_LIMIT = 4000;
const GIT_OUTPUT_MAX_BUFFER = 16 * 1024 * 1024;
const LOCKFILE_PATTERN = /(^|\/)(bun\.lock|bun\.lockb|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;
const FORBIDDEN_SECRET_FLAG_PATTERN = /^(?:-p(?:$|.+)|--(?:password|pass|passwd|secret|token|api-key|auth)(?:$|=))/i;
const VALID_REF_PATTERN = /^[^\s\x00-\x1f\x7f]+$/;
const EXTRA_SIZE_EXCLUDES = Object.freeze([
  'public/index.html',
  'public/index.css',
  'public/vendor/'
]);

const IPV4_SEGMENT = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_CORE = `(?:${IPV4_SEGMENT}\\.){3}${IPV4_SEGMENT}`;
const IPV4_RE = new RegExp(`(?<![0-9]|\\d\\.)${IPV4_CORE}(?!\\d|\\.\\d)`, 'g');
const IPV6_TOKEN_RE = new RegExp(
  `(^|[^0-9A-Fa-f:])((?:[0-9a-f]{0,4}:){2,7}(?:${IPV4_CORE}|[0-9a-f]{0,4})(?:%(?:25)?[A-Za-z0-9_-]+(?:\\.\\d+)*)?)(?=$|[^0-9A-Fa-f:.]|(?:\\.(?!\\d)))`,
  'gi'
);
const MAC_RE = /(^|[^0-9A-Fa-f:])((?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2})(?=$|[^0-9A-Fa-f:])/gi;
const EXACT_COLON_MAC_RE = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const SHELLY_DEVICE_ID_RE = /(^|[^A-Za-z0-9])(shelly[a-z0-9-]*-[0-9a-f]{6,24})(?=$|[^A-Za-z0-9])/gi;
const KV_VALUE_PATTERN = String.raw`(?:\\"(?:\\\\\\"|\\\\|\\[^"]|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!\[REDACTED\]|<REDACTED_[A-Z_]+>)[^\s,;'"\r\n]+)`;
const SERIAL_OR_DEVICE_KV_RE = new RegExp(`(^|[^A-Za-z0-9])((?:serial|sn|device[_-]?id)(?:["']|\\\\")?\\s*[:=]\\s*${KV_VALUE_PATTERN})`, 'gi');
const AUTH_HEADER_RE = /(^|[^A-Za-z0-9])((?:Digest|Bearer|Basic)\s+(?!\[REDACTED\])[^\r\n]+)/gi;
const CREDENTIAL_KV_RE = new RegExp(`(^|[^A-Za-z0-9])((?:password|passwd|passphrase|secret|token|api[_-]?key)(?:["']|\\\\")?\\s*[:=]\\s*${KV_VALUE_PATTERN})`, 'gi');
const KNOWN_TOKEN_RE = /(^|[^A-Za-z0-9])((?:github_pat|ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z_]{20,}|sk-(?:or-v1-)?[0-9A-Za-z_-]{20,}|AIza[0-9A-Za-z_-]{20,}|sntry[us]_[0-9A-Za-z_.-]{16,})(?=$|[^A-Za-z0-9])/g;
const POSIX_PRIVATE_PATH_RE = /(^|[^A-Za-z0-9.-])\/(?:home|Users|root|etc|var|tmp|private|opt|mnt|media|srv)\/[^\s"'`,;)]+/g;
const WINDOWS_PATH_RE = /(^|[^A-Za-z0-9])([A-Za-z]:[\\/][^\s"'`,;)]+)/g;
const LOCAL_HOST_RE = /(^|[^A-Za-z0-9])([a-z0-9-]+\.local)(?=$|[^A-Za-z0-9])/gi;

function looksLikeIpv6Token(addr) {
  const base = String(addr || '').split('%')[0];
  return (base.includes('::') && /[0-9a-f]/i.test(base)) || base.split(':').filter(Boolean).length >= 4;
}

function redactMetadataText(input) {
  let out = String(input ?? '');
  out = out.replace(WINDOWS_PATH_RE, '$1<REDACTED_PATH>');
  out = out.replace(POSIX_PRIVATE_PATH_RE, '$1<REDACTED_PATH>');
  out = out.replace(AUTH_HEADER_RE, '$1[REDACTED]');
  out = out.replace(CREDENTIAL_KV_RE, '$1[REDACTED]');
  out = out.replace(KNOWN_TOKEN_RE, '$1[REDACTED]');
  out = out.replace(SERIAL_OR_DEVICE_KV_RE, '$1<REDACTED_DEVICE_ID>');
  out = out.replace(SHELLY_DEVICE_ID_RE, '$1<REDACTED_DEVICE_ID>');
  out = out.replace(IPV6_TOKEN_RE, (full, lead, token) => (
    !EXACT_COLON_MAC_RE.test(token) && looksLikeIpv6Token(token) ? `${lead}<REDACTED_IP>` : full
  ));
  out = out.replace(MAC_RE, '$1<REDACTED_MAC>');
  out = out.replace(IPV4_RE, '<REDACTED_IP>');
  out = out.replace(LOCAL_HOST_RE, '$1<REDACTED_HOST>');
  return out;
}

function findSensitiveLeaks(text) {
  const source = String(text ?? '');
  const leaks = [];
  if (new RegExp(IPV4_RE.source).test(source)) leaks.push('ipv4');
  const ipv6Re = new RegExp(IPV6_TOKEN_RE.source, 'gi');
  let match;
  while ((match = ipv6Re.exec(source)) !== null) {
    if (!EXACT_COLON_MAC_RE.test(match[2]) && looksLikeIpv6Token(match[2])) {
      leaks.push('ipv6');
      break;
    }
  }
  if (new RegExp(MAC_RE.source, 'i').test(source)) leaks.push('mac');
  if (new RegExp(SHELLY_DEVICE_ID_RE.source, 'i').test(source) ||
      new RegExp(SERIAL_OR_DEVICE_KV_RE.source, 'i').test(source)) leaks.push('device-id');
  if (new RegExp(AUTH_HEADER_RE.source, 'i').test(source)) leaks.push('auth-header');
  if (new RegExp(CREDENTIAL_KV_RE.source, 'i').test(source) ||
      new RegExp(KNOWN_TOKEN_RE.source).test(source)) leaks.push('credential');
  if (new RegExp(POSIX_PRIVATE_PATH_RE.source).test(source) ||
      new RegExp(WINDOWS_PATH_RE.source).test(source)) leaks.push('local-path');
  if (new RegExp(LOCAL_HOST_RE.source, 'i').test(source)) leaks.push('local-host');
  return [...new Set(leaks)];
}

function assertNoSensitiveLeaks(text) {
  const leaks = findSensitiveLeaks(text);
  if (leaks.length > 0) {
    const err = new Error(`Refused to emit unredacted PR size output (${leaks.join(', ')})`);
    err.code = 'REDACTION_LEAK';
    throw err;
  }
}

function sanitizeReport(result) {
  return {
    ...result,
    base: redactMetadataText(result.base),
    head: redactMetadataText(result.head),
    topFiles: Array.isArray(result.topFiles)
      ? result.topFiles.map(item => ({ ...item, file: redactMetadataText(item.file) }))
      : []
  };
}

function validateGitRef(ref, label) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || ref.includes('..') || !VALID_REF_PATTERN.test(ref)) {
    throw new Error(`Invalid Git ref for ${label}`);
  }
  return ref;
}

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSoftLimitExcluded(file, extraExcludes = EXTRA_SIZE_EXCLUDES) {
  const normalized = normalizePath(file);
  if (!normalized) return false;
  if (LOCKFILE_PATTERN.test(normalized)) return true;
  return extraExcludes.some(ex => normalized === ex || normalized.startsWith(ex));
}

function parseNumstatZ(raw) {
  const tokens = String(raw || '').split('\0');
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) {
      i += 1;
      continue;
    }
    const firstTab = token.indexOf('\t');
    const secondTab = firstTab >= 0 ? token.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      i += 1;
      continue;
    }
    const rawAdds = token.slice(0, firstTab);
    const rawDels = token.slice(firstTab + 1, secondTab);
    let filePath = token.slice(secondTab + 1);
    if (filePath === '') {
      // `git diff --numstat -z -M` emits `<adds>\t<dels>\t\0<old>\0<new>\0` for renames/copies.
      filePath = tokens[i + 2] || '';
      i += 3;
    } else {
      i += 1;
    }
    const additions = rawAdds === '-' ? 0 : (Number.parseInt(rawAdds, 10) || 0);
    const deletions = rawDels === '-' ? 0 : (Number.parseInt(rawDels, 10) || 0);
    const normalized = normalizePath(filePath);
    if (normalized) {
      entries.push({ file: normalized, additions, deletions, delta: additions + deletions });
    }
  }
  return entries;
}

function evaluateEntries(entries, {
  limit = SOFT_SIZE_LIMIT,
  extraExcludes = EXTRA_SIZE_EXCLUDES
} = {}) {
  let additions = 0;
  let deletions = 0;
  let excludedLines = 0;
  let excludedFiles = 0;
  const countedFiles = [];

  for (const entry of entries) {
    if (isSoftLimitExcluded(entry.file, extraExcludes)) {
      excludedLines += entry.delta;
      excludedFiles += 1;
    } else {
      additions += entry.additions;
      deletions += entry.deletions;
      if (entry.delta > 0) countedFiles.push(entry);
    }
  }

  const countedLines = additions + deletions;
  const topFiles = [...countedFiles]
    .sort((a, b) => b.delta - a.delta || a.file.localeCompare(b.file))
    .slice(0, 8);

  return {
    limit,
    additions,
    deletions,
    countedLines,
    excludedLines,
    countedFileCount: entries.length - excludedFiles,
    excludedFileCount: excludedFiles,
    exceedsLimit: limit > 0 && countedLines > limit,
    topFiles
  };
}

function measurePrSize({
  cwd = process.cwd(),
  base = 'origin/master',
  head = 'HEAD',
  limit = SOFT_SIZE_LIMIT,
  extraExcludes = EXTRA_SIZE_EXCLUDES,
  env,
  execImpl = execFileSync
} = {}) {
  const safeBase = validateGitRef(base, '--base');
  const safeHead = validateGitRef(head, '--head');
  const execOpts = {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_OUTPUT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {})
  };
  const raw = execImpl('git', ['diff', '--numstat', '-z', '-M', `${safeBase}...${safeHead}`, '--'], execOpts);
  const entries = parseNumstatZ(raw);
  return {
    base: safeBase,
    head: safeHead,
    ...evaluateEntries(entries, { limit, extraExcludes })
  };
}

function formatCount(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function printResult(result, { logger = console, json = false, leakCheck = assertNoSensitiveLeaks } = {}) {
  const safeResult = sanitizeReport(result);
  if (json) {
    const serialized = JSON.stringify(safeResult, null, 2);
    leakCheck(serialized);
    logger.log(serialized);
    return;
  }
  const summary = `${formatCount(safeResult.countedLines)} counted changed lines (+${formatCount(safeResult.additions)} / -${formatCount(safeResult.deletions)}) vs ${formatCount(safeResult.limit)}-line soft limit`;
  const excludedNote = safeResult.excludedLines > 0
    ? ` (excluded ${formatCount(safeResult.excludedLines)} lockfile/generated lines)`
    : '';
  if (safeResult.exceedsLimit) {
    const lines = [
      `\nWARN: PR diff (${safeResult.base}...${safeResult.head}) exceeds the soft size limit: ${summary}${excludedNote}.`
    ];
    if (safeResult.topFiles.length > 0) {
      lines.push('Largest counted files:');
      for (const f of safeResult.topFiles) {
        lines.push(`  - ${f.file} (+${formatCount(f.additions)} / -${formatCount(f.deletions)})`);
      }
    }
    lines.push('Split into smaller PRs if possible, or document the exception rationale in the PR description (advisory; does not block push or merge).');
    leakCheck(lines.join('\n'));
    for (const line of lines) logger.warn(line);
  } else {
    const line = `PR size check (${safeResult.base}...${safeResult.head}): ${summary}${excludedNote} — within soft limit.`;
    leakCheck(line);
    logger.log(line);
  }
}

function warnIfOverSoftLimit({
  cwd = process.cwd(),
  base = 'origin/master',
  head = 'HEAD',
  limit = SOFT_SIZE_LIMIT,
  env,
  logger = console,
  execImpl = execFileSync
} = {}) {
  try {
    const result = measurePrSize({ cwd, base, head, limit, env, execImpl });
    if (result.exceedsLimit) printResult(result, { logger });
    return result;
  } catch (_) {
    return null;
  }
}

function parseCliArgs(argv) {
  for (const token of argv) {
    if (FORBIDDEN_SECRET_FLAG_PATTERN.test(String(token || ''))) {
      throw new Error('Forbidden credential option is not accepted by check:pr-size');
    }
  }
  const options = { base: 'origin/master', head: 'HEAD', limit: SOFT_SIZE_LIMIT, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--base' || arg === '--head' || arg === '--limit') {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      const val = argv[i + 1];
      if (typeof val !== 'string' || !val || val.startsWith('-')) {
        throw new Error(`Invalid option-shaped or empty value for ${arg}`);
      }
      i += 1;
      if (arg === '--limit') {
        const parsed = Number(val);
        if (!Number.isInteger(parsed) || parsed < 1) throw new Error('Invalid positive integer for --limit');
        options.limit = parsed;
      } else if (arg === '--base') {
        options.base = validateGitRef(val, '--base');
      } else {
        options.head = validateGitRef(val, '--head');
      }
    } else {
      throw new Error('Unrecognized or malformed CLI option (use --help for usage)');
    }
  }
  return options;
}

function main({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  execImpl = execFileSync,
  logger = console,
  exit = process.exit
} = {}) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    logger.error(`check:pr-size: ${error.message}`);
    exit(1);
    return;
  }
  if (options.help) {
    logger.log('Usage: node scripts/check-pr-size.js [--base <ref>] [--head <ref>] [--limit <lines>] [--json]');
    exit(0);
    return;
  }
  try {
    const result = measurePrSize({ cwd, base: options.base, head: options.head, limit: options.limit, execImpl });
    printResult(result, { logger, json: options.json });
    exit(0);
  } catch (error) {
    let reason = 'unable to read git diff for the requested refs';
    if (error && error.code === 'ENOBUFS') reason = 'git diff output exceeded buffer limit';
    else if (error && error.code === 'REDACTION_LEAK') reason = 'refused to emit unredacted output';
    logger.error(`check:pr-size failed: ${reason}`);
    exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  SOFT_SIZE_LIMIT,
  EXTRA_SIZE_EXCLUDES,
  redactMetadataText,
  findSensitiveLeaks,
  assertNoSensitiveLeaks,
  sanitizeReport,
  isSoftLimitExcluded,
  parseNumstatZ,
  evaluateEntries,
  measurePrSize,
  printResult,
  warnIfOverSoftLimit,
  parseCliArgs,
  main
};
