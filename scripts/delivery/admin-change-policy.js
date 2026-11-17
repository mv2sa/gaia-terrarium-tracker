'use strict';

const path = require('path');
const {
  validateEntry,
  formatLedgerEntry,
  readLedger,
  assertLedgerIntegrity
} = require('../../lib/services/release-ledger');
const { assertReleasePublishable } = require('../release-ci/quarantined-releases');
const {
  parseProjectMetadata,
  expectedIndex,
  compareProjectNames
} = require('../check-project-docs');

const ADMIN_CLASSES = Object.freeze(['release-reservation-v1', 'project-closeout-v1', 'project-closeout-v2']);
const RELEASE_RESERVATION_CLASS = 'release-reservation-v1';
const PROJECT_CLOSEOUT_CLASS = 'project-closeout-v1';
const PROJECT_CLOSEOUT_V2_CLASS = 'project-closeout-v2';
const RELEASE_RESERVATION_V2_CLASS = 'release-reservation-v2';
const SELECTABLE_CLASSES = Object.freeze([...ADMIN_CLASSES, RELEASE_RESERVATION_V2_CLASS]);

const OID_40 = /^[a-f0-9]{40}$/;
const VALID_TREE_MODES = new Set(['100644', '100755', '120000']);
const ALLOWED_LIFECYCLE_FIELDS = new Set([
  'status', 'current', 'next', 'updated', 'availability', 'availability_note'
]);

function fail(message) {
  throw new Error(message || 'Administrative change policy violation.');
}

function parseTreeOutput(treeOutput) {
  if (Array.isArray(treeOutput)) {
    const entries = treeOutput.map(entry => {
      const p = entry.path || entry.name;
      if (!p || typeof p !== 'string') fail('Tree entry missing path.');
      if (!VALID_TREE_MODES.has(entry.mode)) fail(`Unsupported tree mode '${entry.mode}' for '${p}'.`);
      if (entry.type !== 'blob') fail(`Unsupported tree object type '${entry.type}' for '${p}'.`);
      if (!OID_40.test(entry.oid)) fail(`Invalid object OID '${entry.oid}' for '${p}'.`);
      return { mode: entry.mode, type: entry.type, oid: entry.oid, path: p };
    });
    if (new Set(entries.map(entry => entry.path)).size !== entries.length) {
      fail('Tree manifest contains duplicate paths.');
    }
    return entries;
  }

  if (typeof treeOutput !== 'string') {
    fail('readTree must return a string or array of tree entries.');
  }

  if (!treeOutput) return [];

  const items = treeOutput.split('\0').filter(Boolean);
  const entries = items.map(line => {
    const match = /^(\d+) (\w+) ([a-f0-9]{40})\t([\s\S]+)$/.exec(line);
    if (!match) fail(`Malformed tree entry: ${line}`);
    const [, mode, type, oid, entryPath] = match;
    if (!VALID_TREE_MODES.has(mode)) fail(`Unsupported tree mode '${mode}' for '${entryPath}'.`);
    if (type !== 'blob') fail(`Unsupported tree entry type '${type}' for '${entryPath}'.`);
    return { mode, type, oid, path: entryPath };
  });
  if (new Set(entries.map(entry => entry.path)).size !== entries.length) {
    fail('Tree manifest contains duplicate paths.');
  }
  return entries;
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  fail('Blob content must be a Buffer or string.');
}

function toText(data, label) {
  const bytes = toBuffer(data);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) fail(`${label} must be valid UTF-8.`);
  return text;
}

function parseLedgerText(content, label) {
  let entries;
  try {
    entries = readLedger(content);
    assertLedgerIntegrity(entries);
  } catch (error) {
    fail(`${label} is invalid: ${error.message}`);
  }
  const lines = content.split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (_) {
      fail(`${label} contains malformed JSON.`);
    }
    if (!validateEntry(entry).valid || formatLedgerEntry(entry) !== line) {
      fail(`${label} contains a noncanonical or duplicate-key entry.`);
    }
  }
  return entries;
}

function validateLedgerReservation(baseBytes, candBytes, anchorRevision) {
  const baseText = baseBytes.toString('utf8');
  const candText = candBytes.toString('utf8');
  if (!Buffer.from(baseText, 'utf8').equals(baseBytes) || !Buffer.from(candText, 'utf8').equals(candBytes)) {
    fail('Release ledger must be valid UTF-8.');
  }
  if (baseBytes.length && baseBytes.at(-1) !== 10) {
    fail('Existing release ledger must end at a newline before appending.');
  }
  const baseEntries = parseLedgerText(baseText, 'Base release ledger');
  if (!candText.startsWith(baseText)) {
    fail('Candidate release-ledger.jsonl modified existing ledger history (not an append).');
  }
  const candEntries = parseLedgerText(candText, 'Candidate release ledger');
  const suffix = candText.slice(baseText.length);
  const lines = suffix.split('\n');
  if (lines.length !== 2 || !lines[0] || lines[1] !== '') {
    fail('Appended ledger content must contain exactly one newline-terminated entry with no blank extra lines.');
  }
  const line = lines[0];
  let entry;
  try {
    entry = JSON.parse(line);
  } catch (_) {
    fail('Appended ledger line is not valid JSON.');
  }
  const validation = validateEntry(entry);
  if (!validation.valid || formatLedgerEntry(entry) !== line) {
    fail(`Invalid or noncanonical reservation entry: ${validation.errors.join('; ')}`);
  }
  if (!OID_40.test(anchorRevision || '') || entry.revision !== anchorRevision) {
    fail('Reservation revision must equal the verified post-squash anchor commit.');
  }
  try {
    assertReleasePublishable(entry.version);
  } catch (_) {
    fail(`Release version ${entry.version} is quarantined.`);
  }
  if (candEntries.length !== baseEntries.length + 1 || candEntries.at(-1)?.version !== entry.version) {
    fail('Candidate ledger must contain exactly one new reservation.');
  }
  return entry;
}

function parseRawTracker(content, fileName) {
  const match = /^(---)(\r?\n)([\s\S]*?)(\r?\n)(---)(\r?\n|$)([\s\S]*)$/.exec(content);
  if (!match) fail(`${fileName}: missing project metadata frontmatter.`);
  const lines = match[3].match(/[^\n]*\n|[^\n]+$/g) || [];
  const immutableLines = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r?\n$/, '');
    const separator = line.indexOf(':');
    if (separator < 1) fail(`${fileName}: invalid metadata line.`);
    const key = line.slice(0, separator).trim();
    if (!ALLOWED_LIFECYCLE_FIELDS.has(key)) immutableLines.push(rawLine);
  }
  return {
    immutableHeader: immutableLines.join(''),
    openingNewline: match[2],
    closingNewline: match[4],
    afterDelimiter: match[6],
    body: match[7]
  };
}

function validateTrackerChange(baseText, candidateText, fileName) {
  const baseMeta = parseProjectMetadata(baseText, fileName);
  const candidateMeta = parseProjectMetadata(candidateText, fileName);
  const baseRaw = parseRawTracker(baseText, fileName);
  const candidateRaw = parseRawTracker(candidateText, fileName);
  if (baseMeta.project !== candidateMeta.project) fail('Project name must be preserved.');
  if (baseMeta.description !== candidateMeta.description) fail('Project description must be preserved.');
  const allKeys = new Set([...Object.keys(baseMeta), ...Object.keys(candidateMeta)]);
  for (const key of allKeys) {
    if (baseMeta[key] !== candidateMeta[key] && !ALLOWED_LIFECYCLE_FIELDS.has(key)) {
      fail(`Field '${key}' is not an allowed lifecycle frontmatter edit.`);
    }
  }
  if (baseMeta.status === 'complete' && candidateMeta.status !== 'complete') fail('Cannot reopen completed project.');
  if (baseMeta.status === 'paused' && candidateMeta.status !== 'paused') fail('Cannot resume paused project.');
  if (baseRaw.openingNewline !== candidateRaw.openingNewline ||
      baseRaw.closingNewline !== candidateRaw.closingNewline ||
      baseRaw.afterDelimiter !== candidateRaw.afterDelimiter ||
      baseRaw.immutableHeader !== candidateRaw.immutableHeader) {
    fail('Project closeout changed immutable project frontmatter bytes.');
  }
  if (!candidateRaw.body.startsWith(baseRaw.body)) {
    fail('Preexisting project tracker body was modified or truncated (history rewrite forbidden).');
  }
  if (!candidateRaw.body.slice(baseRaw.body.length).trim()) {
    fail('Project closeout must append nonempty milestone evidence.');
  }
  return { ...candidateMeta, fileName };
}

async function validateProjectIndex(baseMap, candMap, readBlob, trackerPattern, changedReadme) {
  const baseEntry = baseMap.get('docs/projects/README.md');
  const candidateEntry = candMap.get('docs/projects/README.md');
  if (!baseEntry || !candidateEntry) fail('docs/projects/README.md must exist in both trees.');
  if (baseEntry.mode !== '100644' || baseEntry.type !== 'blob' ||
      candidateEntry.mode !== '100644' || candidateEntry.type !== 'blob') {
    fail('docs/projects/README.md must be a regular 100644 blob.');
  }
  const baseReadme = toText(await readBlob(baseEntry.oid, 'docs/projects/README.md'), 'Base project index');
  const candidateReadme = toText(await readBlob(candidateEntry.oid, 'docs/projects/README.md'), 'Candidate project index');
  const projects = [];
  for (const [file, entry] of candMap) {
    if (trackerPattern.test(file)) {
      const baseTracker = baseMap.get(file);
      if (!baseTracker || entry.mode !== '100644' || entry.type !== 'blob' ||
          baseTracker.mode !== '100644' || baseTracker.type !== 'blob') {
        fail(`Project tracker ${file} must be an existing regular 100644 blob.`);
      }
      const name = path.basename(file);
      const text = toText(await readBlob(entry.oid, file), `Project tracker ${file}`);
      projects.push({ ...parseProjectMetadata(text, name), fileName: name });
    }
  }
  projects.sort(compareProjectNames);
  const expected = expectedIndex(baseReadme, projects);
  if (candidateReadme !== expected || (!changedReadme && candidateReadme !== baseReadme)) {
    fail('docs/projects/README.md does not match the generated index from base framing and candidate trackers.');
  }
}

function syncResult(value, label) {
  if (value && typeof value.then === 'function') fail(`${label} must be synchronous.`);
  return value;
}

function validateProjectIndexSync(baseMap, candMap, readBlob, trackerPattern, changedReadme) {
  const baseEntry = baseMap.get('docs/projects/README.md');
  const candidateEntry = candMap.get('docs/projects/README.md');
  if (!baseEntry || !candidateEntry) fail('docs/projects/README.md must exist in both trees.');
  if (baseEntry.mode !== '100644' || baseEntry.type !== 'blob' ||
      candidateEntry.mode !== '100644' || candidateEntry.type !== 'blob') {
    fail('docs/projects/README.md must be a regular 100644 blob.');
  }
  const baseReadme = toText(syncResult(readBlob(baseEntry.oid, 'docs/projects/README.md'), 'readBlob'), 'Base project index');
  const candidateReadme = toText(syncResult(readBlob(candidateEntry.oid, 'docs/projects/README.md'), 'readBlob'), 'Candidate project index');
  const projects = [];
  for (const [file, entry] of candMap) {
    if (!trackerPattern.test(file)) continue;
    const baseTracker = baseMap.get(file);
    if (!baseTracker || entry.mode !== '100644' || entry.type !== 'blob' ||
        baseTracker.mode !== '100644' || baseTracker.type !== 'blob') {
      fail(`Project tracker ${file} must be an existing regular 100644 blob.`);
    }
    const name = path.basename(file);
    const text = toText(syncResult(readBlob(entry.oid, file), 'readBlob'), `Project tracker ${file}`);
    projects.push({ ...parseProjectMetadata(text, name), fileName: name });
  }
  projects.sort(compareProjectNames);
  const expected = expectedIndex(baseReadme, projects);
  if (candidateReadme !== expected || (!changedReadme && candidateReadme !== baseReadme)) {
    fail('docs/projects/README.md does not match the generated index from base framing and candidate trackers.');
  }
}

function validateProjectCloseoutDeltaSync({ baseMap, candMap, readBlob, changedPaths, addedPaths, deletedPaths }) {
  if (addedPaths.length > 0) fail(`Project closeout cannot add new paths: ${addedPaths.join(', ')}`);
  if (deletedPaths.length > 0) fail(`Project closeout cannot delete paths: ${deletedPaths.join(', ')}`);
  const trackerPattern = /^docs\/projects\/project-[a-z0-9-]+\.md$/;
  const changedTrackers = changedPaths.filter(file => trackerPattern.test(file));
  const changedReadme = changedPaths.includes('docs/projects/README.md');
  const otherChanges = changedPaths.filter(file => !trackerPattern.test(file) && file !== 'docs/projects/README.md');
  if (otherChanges.length > 0) fail(`Project closeout modified unauthorized paths: ${otherChanges.join(', ')}`);
  if (changedTrackers.length !== 1) fail(`Project closeout must modify exactly one existing project tracker, observed ${changedTrackers.length}`);
  const trackerPath = changedTrackers[0];
  const baseTrackerEntry = baseMap.get(trackerPath);
  const candidateTrackerEntry = candMap.get(trackerPath);
  if (!baseTrackerEntry) fail(`Project tracker ${trackerPath} does not exist in base tree (new trackers forbidden).`);
  if (candidateTrackerEntry.mode !== '100644' || baseTrackerEntry.mode !== '100644' ||
      candidateTrackerEntry.type !== 'blob' || baseTrackerEntry.type !== 'blob') {
    fail(`Project tracker must be an existing regular 100644 blob.`);
  }
  const fileName = path.basename(trackerPath);
  const baseText = toText(syncResult(readBlob(baseTrackerEntry.oid, trackerPath), 'readBlob'), 'Base project tracker');
  const candidateText = toText(syncResult(readBlob(candidateTrackerEntry.oid, trackerPath), 'readBlob'), 'Candidate project tracker');
  validateTrackerChange(baseText, candidateText, fileName);
  validateProjectIndexSync(baseMap, candMap, readBlob, trackerPattern, changedReadme);
  return { acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS, trackerPath, changedPaths };
}

function validateProjectCloseoutV2DeltaSync({ baseTree, candidateTree, readTree, readBlob } = {}) {
  if (!readTree || typeof readTree !== 'function' || !readBlob || typeof readBlob !== 'function') {
    fail('Synchronous project closeout classifier requires Git tree and blob readers.');
  }
  const baseEntries = parseTreeOutput(syncResult(readTree(baseTree), 'readTree'));
  const candidateEntries = parseTreeOutput(syncResult(readTree(candidateTree), 'readTree'));
  const baseMap = new Map(baseEntries.map(entry => [entry.path, entry]));
  const candidateMap = new Map(candidateEntries.map(entry => [entry.path, entry]));
  const addedPaths = [];
  const deletedPaths = [];
  const changedPaths = [];
  for (const [file, candidateEntry] of candidateMap) {
    const baseEntry = baseMap.get(file);
    if (!baseEntry) {
      addedPaths.push(file);
      changedPaths.push(file);
    } else if (candidateEntry.oid !== baseEntry.oid || candidateEntry.mode !== baseEntry.mode ||
        candidateEntry.type !== baseEntry.type) {
      changedPaths.push(file);
    }
  }
  for (const file of baseMap.keys()) {
    if (!candidateMap.has(file)) {
      deletedPaths.push(file);
      if (!changedPaths.includes(file)) changedPaths.push(file);
    }
  }
  if (changedPaths.length === 0) fail('Administrative candidate must introduce at least one change.');
  return validateProjectCloseoutDeltaSync({ baseMap, candMap: candidateMap, readBlob,
    changedPaths, addedPaths, deletedPaths });
}

async function validateReleaseReservationDelta({
  baseMap,
  candMap,
  anchorRevision,
  readBlob,
  changedPaths,
  addedPaths,
  deletedPaths
}) {
  if (changedPaths.length !== 1 || changedPaths[0] !== 'release-ledger.jsonl') {
    fail(`Release reservation may only modify release-ledger.jsonl, observed: ${changedPaths.join(', ')}`);
  }
  if (addedPaths.length > 0) {
    fail(`Release reservation cannot add new paths: ${addedPaths.join(', ')}`);
  }
  if (deletedPaths.length > 0) {
    fail(`Release reservation cannot delete paths: ${deletedPaths.join(', ')}`);
  }

  const baseEntry = baseMap.get('release-ledger.jsonl');
  const candEntry = candMap.get('release-ledger.jsonl');
  if (!baseEntry || !candEntry) {
    fail('release-ledger.jsonl must exist in both base and candidate trees.');
  }

  if (candEntry.mode !== '100644' || baseEntry.mode !== '100644') {
    fail(`release-ledger.jsonl must have mode 100644, observed base=${baseEntry.mode}, candidate=${candEntry.mode}`);
  }
  if (candEntry.type !== 'blob') {
    fail(`release-ledger.jsonl must be a blob, observed ${candEntry.type}`);
  }

  const baseBytes = toBuffer(await readBlob(baseEntry.oid, 'release-ledger.jsonl'));
  const candBytes = toBuffer(await readBlob(candEntry.oid, 'release-ledger.jsonl'));
  const parsedEntry = validateLedgerReservation(baseBytes, candBytes, anchorRevision);

  return {
    acceptanceClass: RELEASE_RESERVATION_CLASS,
    entry: parsedEntry,
    changedPaths
  };
}

async function validateProjectCloseoutDelta({
  baseMap,
  candMap,
  readBlob,
  changedPaths,
  addedPaths,
  deletedPaths,
  acceptanceClass = PROJECT_CLOSEOUT_CLASS
}) {
  if (addedPaths.length > 0) {
    fail(`Project closeout cannot add new paths: ${addedPaths.join(', ')}`);
  }
  if (deletedPaths.length > 0) {
    fail(`Project closeout cannot delete paths: ${deletedPaths.join(', ')}`);
  }

  const trackerPattern = /^docs\/projects\/project-[a-z0-9-]+\.md$/;
  const changedTrackers = changedPaths.filter(p => trackerPattern.test(p));
  const changedReadme = changedPaths.filter(p => p === 'docs/projects/README.md');
  const otherChanges = changedPaths.filter(p => !trackerPattern.test(p) && p !== 'docs/projects/README.md');

  if (otherChanges.length > 0) {
    fail(`Project closeout modified unauthorized paths: ${otherChanges.join(', ')}`);
  }
  if (changedTrackers.length !== 1) {
    fail(`Project closeout must modify exactly one existing project tracker, observed ${changedTrackers.length}`);
  }

  const trackerPath = changedTrackers[0];
  const baseTrackerEntry = baseMap.get(trackerPath);
  const candTrackerEntry = candMap.get(trackerPath);

  if (!baseTrackerEntry) {
    fail(`Project tracker ${trackerPath} does not exist in base tree (new trackers forbidden).`);
  }
  if (candTrackerEntry.mode !== '100644' || baseTrackerEntry.mode !== '100644') {
    fail(`Project tracker must have mode 100644, observed base=${baseTrackerEntry.mode}, candidate=${candTrackerEntry.mode}`);
  }
  if (candTrackerEntry.type !== 'blob') {
    fail(`Project tracker must be a blob, observed ${candTrackerEntry.type}`);
  }

  const trackerFileName = path.basename(trackerPath);
  const baseTrackerStr = toText(await readBlob(baseTrackerEntry.oid, trackerPath), 'Base project tracker');
  const candTrackerStr = toText(await readBlob(candTrackerEntry.oid, trackerPath), 'Candidate project tracker');
  validateTrackerChange(baseTrackerStr, candTrackerStr, trackerFileName);
  await validateProjectIndex(baseMap, candMap, readBlob, trackerPattern, changedReadme.length > 0);

  return {
    acceptanceClass,
    trackerPath,
    changedPaths
  };
}

async function validateAdminDelta({
  acceptanceClass,
  baseTree,
  candidateTree,
  anchorRevision,
  readTree,
  readBlob
}) {
  if (!ADMIN_CLASSES.includes(acceptanceClass)) {
    fail(`Unknown or unsupported administrative acceptance class: '${acceptanceClass}'.`);
  }
  if (!readTree || typeof readTree !== 'function') {
    fail('readTree function is required.');
  }
  if (!readBlob || typeof readBlob !== 'function') {
    fail('readBlob function is required.');
  }

  const baseRaw = await readTree(baseTree);
  const candRaw = await readTree(candidateTree);

  const baseEntries = parseTreeOutput(baseRaw);
  const candEntries = parseTreeOutput(candRaw);

  const baseMap = new Map(baseEntries.map(e => [e.path, e]));
  const candMap = new Map(candEntries.map(e => [e.path, e]));

  const addedPaths = [];
  const deletedPaths = [];
  const changedPaths = [];

  for (const [p, candEntry] of candMap.entries()) {
    const baseEntry = baseMap.get(p);
    if (!baseEntry) {
      addedPaths.push(p);
      changedPaths.push(p);
    } else if (
      candEntry.oid !== baseEntry.oid ||
      candEntry.mode !== baseEntry.mode ||
      candEntry.type !== baseEntry.type
    ) {
      changedPaths.push(p);
    }
  }

  for (const [p] of baseMap.entries()) {
    if (!candMap.has(p)) {
      deletedPaths.push(p);
      if (!changedPaths.includes(p)) changedPaths.push(p);
    }
  }

  if (changedPaths.length === 0) {
    fail('Administrative candidate must introduce at least one change.');
  }

  if (acceptanceClass === RELEASE_RESERVATION_CLASS) {
    return await validateReleaseReservationDelta({
      baseMap,
      candMap,
      anchorRevision,
      readBlob,
      changedPaths,
      addedPaths,
      deletedPaths
    });
  }

  if (acceptanceClass === PROJECT_CLOSEOUT_CLASS || acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS) {
    return await validateProjectCloseoutDelta({
      baseMap,
      candMap,
      readBlob,
      changedPaths,
      addedPaths,
      deletedPaths,
      acceptanceClass
    });
  }

  fail(`Unknown acceptance class: ${acceptanceClass}`);
}

module.exports = {
  validateAdminDelta,
  validateProjectCloseoutV2DeltaSync,
  ADMIN_CLASSES,
  RELEASE_RESERVATION_CLASS,
  PROJECT_CLOSEOUT_CLASS,
  PROJECT_CLOSEOUT_V2_CLASS,
  RELEASE_RESERVATION_V2_CLASS,
  SELECTABLE_CLASSES
};
