'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPOSITORY_ROOT = path.join(__dirname, '..');
const PROJECT_DIR = path.join(REPOSITORY_ROOT, 'docs', 'projects');
const INDEX_PATH = path.join(PROJECT_DIR, 'README.md');
const INDEX_START = '<!-- project-index:start -->';
const INDEX_END = '<!-- project-index:end -->';
const REQUIRED_FIELDS = ['project', 'description', 'status', 'current', 'next', 'updated'];
const OPTIONAL_FIELDS = ['availability', 'availability_note'];
const ALLOWED_FIELDS = new Set([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);
const VALID_STATUSES = new Set(['active', 'complete', 'paused', 'proposed']);
const STATUS_SUMMARY_MAX_LENGTH = 160;
const STAGED_GIT_MAX_BUFFER = 16 * 1024 * 1024;
const AVAILABILITY_LABELS = {
  current: 'Current',
  optional: 'Optional / gated',
  partial: 'Partially retained',
  retired: 'Retired',
  unimplemented: 'Not implemented',
  'not-applicable': 'Not a product feature'
};

function parseScalar(rawValue, field, fileName) {
  const raw = rawValue.trim();
  if (!raw) throw new Error(`${fileName}: ${field} must not be empty`);
  if (raw.startsWith('"')) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== 'string') throw new Error('not a string');
      return parsed;
    } catch (_) {
      throw new Error(`${fileName}: ${field} must be a valid quoted string`);
    }
  }
  if (field !== 'status' || !/^[a-z][a-z-]*$/.test(raw)) {
    throw new Error(`${fileName}: ${field} must be quoted`);
  }
  return raw;
}

function parseProjectMetadata(content, fileName) {
  const normalized = String(content).replace(/\r\n/g, '\n');
  const frontmatter = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!frontmatter) throw new Error(`${fileName}: missing project metadata frontmatter`);

  const metadata = {};
  for (const line of frontmatter[1].split('\n')) {
    const separator = line.indexOf(':');
    if (separator < 1) throw new Error(`${fileName}: invalid metadata line: ${line}`);
    const field = line.slice(0, separator).trim();
    if (!ALLOWED_FIELDS.has(field)) {
      throw new Error(`${fileName}: unsupported metadata field: ${field}`);
    }
    if (Object.hasOwn(metadata, field)) {
      throw new Error(`${fileName}: duplicate metadata field: ${field}`);
    }
    metadata[field] = parseScalar(line.slice(separator + 1), field, fileName);
  }

  const missing = REQUIRED_FIELDS.filter(field => !Object.hasOwn(metadata, field));
  if (missing.length) throw new Error(`${fileName}: missing metadata fields: ${missing.join(', ')}`);
  if (!VALID_STATUSES.has(metadata.status)) {
    throw new Error(`${fileName}: invalid project status: ${metadata.status}`);
  }
  const hasAvailability = Object.hasOwn(metadata, 'availability');
  const hasAvailabilityNote = Object.hasOwn(metadata, 'availability_note');
  if (hasAvailability !== hasAvailabilityNote) {
    throw new Error(`${fileName}: availability and availability_note must be provided together`);
  }
  if (hasAvailability) {
    if (!Object.hasOwn(AVAILABILITY_LABELS, metadata.availability)) {
      throw new Error(`${fileName}: invalid availability: ${metadata.availability}`);
    }
    if (!metadata.availability_note.trim()) {
      throw new Error(`${fileName}: availability_note must not be empty`);
    }
    if (/[\r\n]/.test(metadata.availability_note)) {
      throw new Error(`${fileName}: availability_note must be a single line`);
    }
    if (metadata.availability_note.length > STATUS_SUMMARY_MAX_LENGTH) {
      throw new Error(`${fileName}: availability_note must be ${STATUS_SUMMARY_MAX_LENGTH} characters or fewer`);
    }
  }
  if (metadata.description.length > 100) {
    throw new Error(`${fileName}: description must be 100 characters or fewer`);
  }
  for (const field of ['current', 'next']) {
    if (metadata[field].length > STATUS_SUMMARY_MAX_LENGTH) {
      throw new Error(`${fileName}: ${field} must be ${STATUS_SUMMARY_MAX_LENGTH} characters or fewer`);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(metadata.updated)) {
    throw new Error(`${fileName}: updated must use YYYY-MM-DD`);
  }
  const parsedDate = new Date(`${metadata.updated}T00:00:00Z`);
  if (Number.isNaN(parsedDate.valueOf()) ||
      parsedDate.toISOString().slice(0, 10) !== metadata.updated) {
    throw new Error(`${fileName}: updated is not a valid date`);
  }
  return metadata;
}

function trackerFileNames(entries) {
  return entries
    .filter(entry => /^project-[a-z0-9-]+\.md$/.test(entry))
    .sort();
}

function loadProjects({
  readdirSync = fs.readdirSync,
  readFileSync = fs.readFileSync,
  projectDir = PROJECT_DIR
} = {}) {
  return trackerFileNames(readdirSync(projectDir)).map(fileName => ({
    ...parseProjectMetadata(readFileSync(path.join(projectDir, fileName), 'utf8'), fileName),
    fileName
  }));
}

function stagedContext(execImpl = execFileSync) {
  const runGit = args => {
    try {
      return execImpl('git', args, {
        cwd: REPOSITORY_ROOT,
        encoding: 'utf8',
        maxBuffer: STAGED_GIT_MAX_BUFFER
      });
    } catch (error) {
      if (error && error.code === 'ENOBUFS') {
        throw new Error(`git ${args[0]} output exceeds ${STAGED_GIT_MAX_BUFFER} byte limit`);
      }
      throw error;
    }
  };
  const tracked = runGit(
    ['ls-files', 'docs/projects/project-*.md']
  )
    .split('\n')
    .filter(Boolean)
    .map(fileName => path.basename(fileName));
  const readFileSync = filePath => {
    const relativePath = path.relative(REPOSITORY_ROOT, filePath).replace(/\\/g, '/');
    return runGit(['show', `:${relativePath}`]);
  };
  return {
    readFileSync,
    readdirSync: () => tracked
  };
}

function escapeTableCell(value) {
  return String(value).replace(/\|/g, '\\|');
}

function displayStatus(status) {
  return status[0].toUpperCase() + status.slice(1);
}

function displayAvailability(availability) {
  if (!availability) return 'Not assessed';
  return AVAILABILITY_LABELS[availability] || 'Not assessed';
}

function displayAvailabilityNote(note) {
  return note ? escapeTableCell(note) : '—';
}

function compareProjectNames(left, right) {
  if (left.project < right.project) return -1;
  if (left.project > right.project) return 1;
  return 0;
}

function renderProjectTable(projects) {
  const inProgress = projects.filter(project => project.status !== 'complete');
  const completed = projects.filter(project => project.status === 'complete');
  const activeHeader = [
    INDEX_START,
    '## In progress',
    '',
    '| Project | Description | Status | Availability | Availability note | Current | Next | Updated | Canonical tracker |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  ];
  const activeRows = inProgress
    .sort(compareProjectNames)
    .map(project => [
      `| ${escapeTableCell(project.project)}`,
      escapeTableCell(project.description),
      escapeTableCell(displayStatus(project.status)),
      escapeTableCell(displayAvailability(project.availability)),
      displayAvailabilityNote(project.availability_note),
      escapeTableCell(project.current),
      escapeTableCell(project.next),
      escapeTableCell(project.updated),
      `[Project ${escapeTableCell(project.project)}](${project.fileName}) |`
    ].join(' | '));
  const completedHeader = [
    '',
    '## Completed archive',
    '',
    '| Project | Description | Availability | Availability note | Updated | Canonical tracker |',
    '| --- | --- | --- | --- | --- | --- |'
  ];
  const completedRows = completed
    .sort(compareProjectNames)
    .map(project => [
      `| ${escapeTableCell(project.project)}`,
      escapeTableCell(project.description),
      escapeTableCell(displayAvailability(project.availability)),
      displayAvailabilityNote(project.availability_note),
      escapeTableCell(project.updated),
      `[Project ${escapeTableCell(project.project)}](${project.fileName}) |`
    ].join(' | '));
  return [...activeHeader, ...activeRows, ...completedHeader, ...completedRows, INDEX_END].join('\n');
}

function replaceProjectTable(indexContent, table) {
  const start = indexContent.indexOf(INDEX_START);
  const end = indexContent.indexOf(INDEX_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error('docs/projects/README.md: missing project index markers');
  }
  const afterEnd = end + INDEX_END.length;
  return `${indexContent.slice(0, start)}${table}${indexContent.slice(afterEnd)}`;
}

function expectedIndex(indexContent, projects) {
  return replaceProjectTable(indexContent, renderProjectTable(projects));
}

function run({
  write = false,
  readFileSync = fs.readFileSync,
  writeFileSync = fs.writeFileSync,
  loadProjectsImpl = loadProjects,
  readdirSync = fs.readdirSync,
  logger = console
} = {}) {
  const projects = loadProjectsImpl({ readFileSync, readdirSync });
  const current = readFileSync(INDEX_PATH, 'utf8');
  const expected = expectedIndex(current, projects);
  if (current === expected) {
    logger.log(`Project index is current (${projects.length} trackers).`);
    return true;
  }
  if (write) {
    writeFileSync(INDEX_PATH, expected);
    logger.log(`Updated project index from ${projects.length} trackers.`);
    return true;
  }
  logger.error('Project index is stale. Run: npm run update:project-index');
  return false;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const staged = args.includes('--staged');
  if (args.some(arg => !['--write', '--staged'].includes(arg)) || (write && staged)) {
    console.error('Usage: node scripts/check-project-docs.js [--write | --staged]');
    process.exitCode = 1;
  } else {
    const context = staged ? stagedContext() : {};
    if (!run({ ...context, write })) process.exitCode = 1;
  }
}

module.exports = {
  AVAILABILITY_LABELS,
  compareProjectNames,
  displayAvailability,
  displayAvailabilityNote,
  displayStatus,
  escapeTableCell,
  expectedIndex,
  loadProjects,
  parseProjectMetadata,
  parseScalar,
  renderProjectTable,
  replaceProjectTable,
  run,
  STATUS_SUMMARY_MAX_LENGTH,
  stagedContext,
  trackerFileNames
};
