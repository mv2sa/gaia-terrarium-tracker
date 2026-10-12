'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const specData = require('../../../lib/sensor-authority-dla/spec.json');
const { decodeCell, decodeRow, encodeCell } = require('../../../lib/sensor-authority-dla/codec');
const { lstatOptional, rejectLinks, ownedRoot, regularFile, applicationCategory, validateCut } = require('./integrity');
const {
  DEFAULT_MAX_FRAGMENT_BYTES,
  sha256,
  createJsonlError,
  chunkBuffers,
  seedJsonlState
} = require('./jsonl');

const RESEARCH_MARKER = 'GAIA_BW_C20_RESEARCH_V1';
const HEX64_REGEX = /^[0-9a-f]{64}$/;
const MAX_CONTINUITY_BYTES = 10 * 1024 * 1024; // 10 MiB research envelope

const INCLUDED_TABLES = Object.freeze(
  Object.keys(specData.tables).filter(t => specData.tables[t].action === 'include').sort()
);

const DROPPED_TABLES = Object.freeze(
  Object.keys(specData.tables).filter(t => specData.tables[t].action === 'drop').sort()
);

function assertSafeHex(value, name = 'hash') {
  if (typeof value !== 'string' || !HEX64_REGEX.test(value)) {
    throw createJsonlError('INVALID_HEX', `Invalid ${name}: must be 64-character lowercase hex`);
  }
  return value;
}

function assertSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 1024) {
    throw createJsonlError('INVALID_PATH', 'Relative path must be a non-empty string <= 1024 chars');
  }
  if (relPath.includes('\0')) {
    throw createJsonlError('INVALID_PATH', 'Path contains forbidden null byte');
  }
  if (path.isAbsolute(relPath)) {
    throw createJsonlError('PATH_ESCAPE', `Path must be relative, got absolute: ${relPath}`);
  }
  const normalized = path.posix.normalize(relPath);
  if (normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) {
    throw createJsonlError('PATH_ESCAPE', `Path traversal detected: ${relPath}`);
  }
  if (normalized !== relPath || relPath.includes('\\') || normalized === '.' || relPath.split('/').some(p => !p || p === '..' || p === '.')) {
    throw createJsonlError('PATH_ESCAPE', 'Noncanonical relative path refused');
  }
  return normalized;
}

function assertSafeResolvedTarget(targetDir, relPath) {
  const normRel = assertSafeRelativePath(relPath);
  const resolved = path.resolve(targetDir, normRel);
  const targetResolved = path.resolve(targetDir);
  if (!resolved.startsWith(targetResolved + path.sep) && resolved !== targetResolved) {
    throw createJsonlError('PATH_ESCAPE', `Resolved path escapes target root: ${resolved}`);
  }
  rejectLinks(resolved);
  return resolved;
}

function canonicalJson(obj) {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'bigint') return obj.toString();
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

function computePointId(pointObj) {
  const copy = { ...pointObj };
  delete copy.pointId;
  delete copy.createdAt;
  return crypto.createHash('sha256').update(canonicalJson(copy), 'utf8').digest('hex');
}

function computeWitnessDigest(witness) {
  if (!witness || typeof witness !== 'object') {
    throw createJsonlError('INVALID_WITNESS', 'Witness must be a non-null object');
  }
  if (witness.version !== 1) throw createJsonlError('INVALID_WITNESS', 'Unknown witness version');
  validateCut(witness.cut);
  const { digest: _ignored, ...rest } = witness;
  const calculated = crypto.createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex');
  if (witness.digest !== undefined && witness.digest !== calculated) throw createJsonlError('INVALID_WITNESS', 'Witness digest does not match its content');
  return calculated;
}

function getTableColumnMapping(tableName) {
  const tableSpec = specData.tables[tableName];
  if (!Object.hasOwn(specData.tables, tableName) || tableSpec.action !== 'include') {
    throw createJsonlError('UNKNOWN_TABLE', `Table ${tableName} not in authoritative specification`);
  }
  const columns = [];
  const colNameToIndex = {};
  const colDefs = {};

  if (tableSpec.source_rowid_column) {
    const colName = tableSpec.source_rowid_column;
    colNameToIndex[colName] = columns.length;
    const def = { name: colName, type: 'INTEGER', notnull: true, pk: 0 };
    columns.push(def);
    colDefs[colName] = def;
  }

  for (const [colName, colDef] of Object.entries(tableSpec.columns)) {
    if (colDef.action === 'drop') continue;
    colNameToIndex[colName] = columns.length;
    const def = {
      name: colName,
      type: (colDef.dla_type || colDef.source_type).toUpperCase(),
      notnull: Boolean(colDef.notnull),
      pk: colDef.pk || 0
    };
    columns.push(def);
    colDefs[colName] = def;
  }

  return {
    pkColumns: Array.isArray(tableSpec.pk) ? tableSpec.pk : [],
    columns,
    colNameToIndex,
    colDefs,
    tableSpec
  };
}

function validateRowCells(tableName, cells) {
  decodeRow(cells, getTableColumnMapping(tableName).columns);
  return cells;
}

function normalizePkColumnValue(val, colDef) {
  if (val === null || val === undefined) {
    if (colDef.notnull) throw createJsonlError('KEY_TYPE_ERROR', `PK column ${colDef.name} cannot be null`);
    return ['N'];
  }
  if (Array.isArray(val)) {
    const decoded = decodeCell(val, colDef.type);
    if (decoded === null && colDef.notnull) throw createJsonlError('KEY_TYPE_ERROR', 'Required primary key is NULL');
    return val;
  }

  if (colDef.type === 'INTEGER') {
    let bi;
    if (typeof val === 'bigint') bi = val;
    else if (typeof val === 'number') {
      if (!Number.isSafeInteger(val)) throw createJsonlError('KEY_TYPE_ERROR', 'Numeric integer keys must be safe integers');
      bi = BigInt(val);
    } else if (typeof val === 'string') {
      if (!/^-?(0|[1-9][0-9]*)$/.test(val)) throw createJsonlError('KEY_TYPE_ERROR', `Invalid integer PK string: ${val}`);
      bi = BigInt(val);
    } else throw createJsonlError('KEY_TYPE_ERROR', `Unsupported integer PK value: ${typeof val}`);
    if (bi < -9223372036854775808n || bi > 9223372036854775807n) {
      throw createJsonlError('KEY_OUT_OF_BOUNDS', `Integer PK out of int64 bounds: ${bi}`);
    }
    return ['I', bi.toString(10)];
  }

  if (colDef.type === 'TEXT') {
    let str;
    if (typeof val === 'string') str = val;
    else if (Buffer.isBuffer(val)) {
      const cell = ['T', val.toString('base64')];
      decodeCell(cell, 'TEXT');
      return cell;
    }
    else throw createJsonlError('KEY_TYPE_ERROR', `Unsupported TEXT PK value: ${typeof val}`);
    const cell = encodeCell(str, 'TEXT');
    decodeCell(cell, 'TEXT');
    return cell;
  }

  if (colDef.type === 'REAL') {
    if (typeof val !== 'number' || !Number.isFinite(val)) throw createJsonlError('KEY_TYPE_ERROR', `REAL PK must be finite: ${val}`);
    const buf = Buffer.alloc(8);
    buf.writeDoubleBE(val, 0);
    return ['R', buf.toString('hex')];
  }

  if (colDef.type === 'BLOB') {
    const buf = Buffer.isBuffer(val) ? val : Buffer.from(val);
    return ['B', buf.toString('base64')];
  }

  throw createJsonlError('KEY_TYPE_ERROR', `Unsupported PK column type: ${colDef.type}`);
}

function extractRowPkTuple(cells, pkColumns, colNameToIndex) {
  return pkColumns.map(pkCol => {
    const idx = colNameToIndex[pkCol];
    if (idx === undefined) throw createJsonlError('INVALID_PK_DEFINITION', `PK column ${pkCol} not found`);
    const cell = cells[idx];
    if (!cell || !Array.isArray(cell)) throw createJsonlError('INVALID_CELL', `Row missing cell at index ${idx}`);
    decodeCell(cell);
    return cell;
  });
}

function normalizeInputKeyTuple(key, pkColumns, colDefs) {
  if (Array.isArray(key)) {
    if (key.length !== pkColumns.length) throw createJsonlError('KEY_WIDTH_MISMATCH', `PK length mismatch`);
    return pkColumns.map((col, i) => normalizePkColumnValue(key[i], colDefs[col]));
  }
  if (key !== null && typeof key === 'object') {
    if (Object.keys(key).length !== pkColumns.length) throw createJsonlError('INVALID_KEY_SHAPE', 'Unexpected primary-key properties');
    return pkColumns.map(col => {
      if (!Object.hasOwn(key, col)) throw createJsonlError('KEY_MISSING_PROPERTY', `Missing PK property: ${col}`);
      return normalizePkColumnValue(key[col], colDefs[col]);
    });
  }
  if (pkColumns.length === 1) return [normalizePkColumnValue(key, colDefs[pkColumns[0]])];
  throw createJsonlError('INVALID_KEY_SHAPE', `Composite key requires object/array matching PK columns`);
}

function writePrivateFile(filePath, contentBuf) {
  rejectLinks(filePath);
  if (lstatOptional(filePath)) regularFile(filePath);
  fs.mkdirSync(path.dirname(filePath), { mode: 0o700, recursive: true });
  const tmpPath = `${filePath}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  fs.writeFileSync(tmpPath, contentBuf, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmpPath, filePath);
}

function writeFragment(targetDir, hash, contentBuf) {
  assertSafeHex(hash, 'fragmentHash');
  const fragPath = path.join(targetDir, 'fragments', `${hash}.fragment`);
  if (!lstatOptional(fragPath)) writePrivateFile(fragPath, contentBuf);
  regularFile(fragPath);
  if (sha256(fs.readFileSync(fragPath)) !== hash) throw createJsonlError('CORRUPT_FRAGMENT', 'Existing fragment does not match its hash');
  return fragPath;
}

function loadAdmissionIndex(targetDir) {
  const p = path.join(targetDir, 'points', 'admission-index.json');
  if (fs.existsSync(p)) {
    regularFile(p);
    const index = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!index || Array.isArray(index) || typeof index !== 'object') throw createJsonlError('CORRUPT_ADMISSION_INDEX', 'Invalid admission index');
    for (const [key, value] of Object.entries(index)) {
      if (!/^(root|[0-9a-f]{64})_cut_[0-9]+$/.test(key)) throw createJsonlError('CORRUPT_ADMISSION_INDEX', 'Unknown admission index entry');
      assertSafeHex(value, 'admittedPoint');
    }
    return index;
  }
  return {};
}

function saveAdmissionIndex(targetDir, index) {
  const p = path.join(targetDir, 'points', 'admission-index.json');
  writePrivateFile(p, Buffer.from(JSON.stringify(index, null, 2), 'utf8'));
}

function assertPointAdmitted(point, index) {
  const key = point.seed ? `root_cut_${point.cut.ordinal}` : `${point.parentPointId}_cut_${point.cut.ordinal}`;
  if (index[key] !== point.pointId) throw createJsonlError('UNADMITTED_POINT', 'Point is not admitted by the published index');
}

function writeStagedFragment(tmpStage, bytes, stagedList, hashSet) {
  const hash = sha256(bytes);
  assertSafeHex(hash, 'fragmentHash');
  const fragPath = path.join(tmpStage, `${hash}.fragment`);
  writePrivateFile(fragPath, bytes);
  stagedList.push({ hash, path: fragPath, bytes });
  hashSet.add(hash);
  return { hash, size: bytes.length };
}

function seedFragments({
  projectionDir,
  mediaDir = null,
  targetDir,
  context,
  cut = { ordinal: 0, parentOrdinal: null },
  maxFragmentBytes = DEFAULT_MAX_FRAGMENT_BYTES
}) {
  ownedRoot(targetDir, { create: true });
  const priorAdmission = loadAdmissionIndex(targetDir);
  validateCut(cut, true);
  if (!context || !context.incarnation || !context.specDigest || !context.schemaDigest || !context.filterDigest) {
    throw createJsonlError('INVALID_CONTEXT', 'Context must supply incarnation, specDigest, schemaDigest, and filterDigest');
  }

  const resolvedProjection = path.resolve(projectionDir);
  if (!fs.existsSync(resolvedProjection)) throw createJsonlError('PROJECTION_MISSING', `Projection missing: ${resolvedProjection}`);
  rejectLinks(resolvedProjection);

  const continuityFile = path.join(resolvedProjection, 'N', 'keeper-continuity', 'events.json');
  if (!fs.existsSync(continuityFile)) throw createJsonlError('MISSING_CONTINUITY', 'Missing keeper continuity events.json');

  regularFile(continuityFile);
  const contBytes = fs.readFileSync(continuityFile);
  if (contBytes.length > MAX_CONTINUITY_BYTES) throw createJsonlError('CONTINUITY_EXCEEDS_ENVELOPE', `Continuity exceeds research limit`);

  fs.mkdirSync(path.join(targetDir, 'fragments'), { mode: 0o700, recursive: true });
  fs.mkdirSync(path.join(targetDir, 'points'), { mode: 0o700, recursive: true });

  const allFragmentHashes = new Set();
  const baseTables = {};
  let totalTableBytes = 0;
  const expectedTableFiles = new Set(INCLUDED_TABLES.map(name => name + '.jsonl'));
  for (const name of fs.readdirSync(path.join(resolvedProjection, 'sensor-authority'))) {
    if (!expectedTableFiles.has(name)) throw createJsonlError('UNKNOWN_TABLE', 'Unclassified projected authority file');
  }

  for (const tableName of INCLUDED_TABLES) {
    const tablePath = path.join(resolvedProjection, 'sensor-authority', `${tableName}.jsonl`);
    if (!fs.existsSync(tablePath)) throw createJsonlError('MISSING_INCLUDED_TABLE', `Seed missing included table: ${tableName}`);

    regularFile(tablePath);
    const content = fs.readFileSync(tablePath);
    for (const line of content.toString('utf8').split('\n').filter(Boolean)) validateRowCells(tableName, JSON.parse(line));
    totalTableBytes += content.length;
    const baseFrags = [];

    if (content.length > 0) {
      const lineBuffers = [];
      let start = 0;
      while (start < content.length) {
        const nl = content.indexOf(0x0a, start);
        if (nl === -1) { lineBuffers.push(content.subarray(start)); break; }
        lineBuffers.push(content.subarray(start, nl + 1));
        start = nl + 1;
      }
      for (const frag of chunkBuffers(lineBuffers, maxFragmentBytes, false)) {
        writeFragment(targetDir, frag.hash, frag.bytes);
        allFragmentHashes.add(frag.hash);
        baseFrags.push({ hash: frag.hash, size: frag.size });
      }
    }
    baseTables[tableName] = baseFrags;
  }

  const baseFiles = {};
  const jsonlStates = {};

  const careDir = path.join(resolvedProjection, 'care');
  if (fs.existsSync(careDir)) {
    for (const f of fs.readdirSync(careDir).sort()) {
      regularFile(path.join(careDir, f));
      if (f.endsWith('.jsonl')) {
        const rel = path.posix.join('care', f);
        const { fragments, state } = seedJsonlState({
          sourceFile: path.join(careDir, f), category: 'care', context, incarnation: context.incarnation, maxFragmentBytes
        });
        fragments.forEach(fr => { writeFragment(targetDir, fr.hash, fr.bytes); allFragmentHashes.add(fr.hash); });
        baseFiles[rel] = fragments.map(fr => ({ hash: fr.hash, size: fr.size, isEof: false }));
        jsonlStates[rel] = state;
      }
    }
  }

  const nDir = path.join(resolvedProjection, 'N');
  if (fs.existsSync(nDir)) {
    for (const tid of fs.readdirSync(nDir).sort()) {
      if (tid === 'keeper-continuity') continue;
      const obsDir = path.join(nDir, tid, 'observations');
      if (fs.existsSync(obsDir)) {
        for (const f of fs.readdirSync(obsDir).sort()) {
          regularFile(path.join(obsDir, f));
          if (f.endsWith('.jsonl')) {
            const rel = path.posix.join('N', tid, 'observations', f);
            const { fragments, state } = seedJsonlState({
              sourceFile: path.join(obsDir, f), category: 'observations', context, incarnation: context.incarnation, maxFragmentBytes
            });
            fragments.forEach(fr => { writeFragment(targetDir, fr.hash, fr.bytes); allFragmentHashes.add(fr.hash); });
            baseFiles[rel] = fragments.map(fr => ({ hash: fr.hash, size: fr.size, isEof: Boolean(fr.isEof) }));
            jsonlStates[rel] = state;
          }
        }
      }
    }
  }

  const rDir = path.join(resolvedProjection, 'R');
  if (fs.existsSync(rDir)) {
    for (const tid of fs.readdirSync(rDir).sort()) {
      const tDir = path.join(rDir, tid);
      if (fs.existsSync(tDir)) {
        for (const f of fs.readdirSync(tDir).sort()) {
          regularFile(path.join(tDir, f));
          if (f.endsWith('.json')) {
            const rel = path.posix.join('R', tid, f);
            const buf = fs.readFileSync(path.join(tDir, f));
            const h = sha256(buf);
            writeFragment(targetDir, h, buf);
            allFragmentHashes.add(h);
            baseFiles[rel] = [{ hash: h, size: buf.length, isEof: false }];
          }
        }
      }
    }
  }

  const contHash = sha256(contBytes);
  writeFragment(targetDir, contHash, contBytes);
  allFragmentHashes.add(contHash);
  baseFiles['N/keeper-continuity/events.json'] = [{ hash: contHash, size: contBytes.length, isEof: false }];

  const baseMedia = {};
  if (mediaDir && fs.existsSync(mediaDir)) {
    const resolvedMedia = path.resolve(mediaDir);
    function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        rejectLinks(full);
        if (!ent.isDirectory() && !ent.isFile()) throw createJsonlError('UNSAFE_FILE', 'Special media input refused');
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) {
          const safeRel = assertSafeRelativePath(path.relative(resolvedMedia, full).replace(/\\/g, '/'));
          const buf = fs.readFileSync(full);
          const stat = regularFile(full);
          const h = sha256(buf);
          writeFragment(targetDir, h, buf);
          allFragmentHashes.add(h);
          baseMedia[safeRel] = { hash: h, size: buf.length, mtimeMs: Math.floor(stat.mtimeMs), mode: stat.mode & 0o777 };
        }
      }
    }
    walk(resolvedMedia);
  }

  const point = {
    header: RESEARCH_MARKER,
    seed: true,
    parentPointId: null,
    parentDescriptorSha256: null,
    context: {
      incarnation: context.incarnation, specDigest: context.specDigest,
      schemaDigest: context.schemaDigest, filterDigest: context.filterDigest
    },
    cut: { ordinal: cut.ordinal || 0, parentOrdinal: cut.parentOrdinal !== undefined ? cut.parentOrdinal : null },
    baseTables, baseFiles, baseMedia,
    newFragments: Array.from(allFragmentHashes).sort()
  };

  const pointId = computePointId(point);
  point.pointId = pointId;

  const pointBuf = Buffer.from(JSON.stringify(point, null, 2), 'utf8');
  const seedKey = `root_cut_${point.cut.ordinal}`;
  const priorId = priorAdmission[seedKey];
  if (priorId && priorId !== pointId) throw createJsonlError('CONFLICTING_REPLAY', 'A different seed already occupies this cut');
  const pointFile = path.join(targetDir, 'points', `${pointId}.json`);
  if (priorId) {
    regularFile(pointFile);
    if (!fs.readFileSync(pointFile).equals(pointBuf)) throw createJsonlError('ADMISSION_FAILED', 'Seed replay descriptor changed');
  } else writePrivateFile(pointFile, pointBuf);
  const descriptorSha256 = sha256(pointBuf);

  const admissionIndex = priorAdmission;
  admissionIndex[`root_cut_${point.cut.ordinal}`] = pointId;
  if (!priorId) saveAdmissionIndex(targetDir, admissionIndex);

  return {
    pointId,
    point,
    descriptorSha256,
    captureState: { lastPointId: pointId, cut: point.cut, context: point.context, jsonlStates },
    accounting: { fragmentCount: allFragmentHashes.size, totalTableBytes, descriptorBytes: pointBuf.length }
  };
}

function stageDelta({
  targetDir,
  parentPoint,
  context,
  witness,
  tableChanges = {},
  fileChanges = {},
  mediaChanges = [],
  state
}) {
  ownedRoot(targetDir);
  const admissionIndex = loadAdmissionIndex(targetDir);
  if (!Object.keys(admissionIndex).length) throw createJsonlError('CORRUPT_ADMISSION_INDEX', 'Missing admitted seed basis');
  const witnessDigest = computeWitnessDigest(witness);
  if (!parentPoint || !parentPoint.pointId) throw createJsonlError('MISSING_BASIS', 'Missing parentPoint basis');
  assertSafeHex(parentPoint.pointId, 'parentPointId');

  const parentFile = path.join(targetDir, 'points', `${parentPoint.pointId}.json`);
  if (!fs.existsSync(parentFile)) throw createJsonlError('MISSING_BASIS', `Parent point file not found: ${parentFile}`);

  regularFile(parentFile);
  const parentBytes = fs.readFileSync(parentFile);
  const actualParentSha = sha256(parentBytes);
  if (parentPoint.descriptorSha256 && actualParentSha !== parentPoint.descriptorSha256) {
    throw createJsonlError('ADMISSION_FAILED', 'Parent point descriptor SHA-256 mismatch');
  }

  const parsedParent = JSON.parse(parentBytes.toString('utf8'));
  if (parsedParent.header !== RESEARCH_MARKER || parsedParent.pointId !== parentPoint.pointId || computePointId(parsedParent) !== parentPoint.pointId) {
    throw createJsonlError('ADMISSION_FAILED', 'Parent pointId does not match descriptor content');
  }
  validateCut(parsedParent.cut, parsedParent.seed === true);
  assertPointAdmitted(parsedParent, admissionIndex);

  if (witness.cut.parentOrdinal !== parsedParent.cut.ordinal) {
    throw createJsonlError('CHRONOLOGY_MISMATCH', `cut.parentOrdinal mismatch: ${witness.cut.parentOrdinal} vs ${parsedParent.cut.ordinal}`);
  }
  if (witness.cut.ordinal <= parsedParent.cut.ordinal) {
    throw createJsonlError('CHRONOLOGY_MISMATCH', `cut.ordinal must advance: ${witness.cut.ordinal} <= ${parsedParent.cut.ordinal}`);
  }

  if (witness.incarnation !== parsedParent.context.incarnation || witness.incarnation !== context.incarnation) {
    throw createJsonlError('CONTEXT_MISMATCH', 'Incarnation mismatch against parent basis or context');
  }
  if (witness.specDigest !== parsedParent.context.specDigest || witness.specDigest !== context.specDigest) {
    throw createJsonlError('CONTEXT_MISMATCH', 'Spec digest mismatch against parent basis or context');
  }
  if (witness.schemaDigest !== parsedParent.context.schemaDigest || witness.schemaDigest !== context.schemaDigest) {
    throw createJsonlError('CONTEXT_MISMATCH', 'Schema digest mismatch against parent basis or context');
  }
  if (witness.filterDigest !== parsedParent.context.filterDigest || witness.filterDigest !== context.filterDigest) {
    throw createJsonlError('CONTEXT_MISMATCH', 'Filter digest mismatch against parent basis or context');
  }

  const tmpStage = path.join(targetDir, `.stage-tmp-${crypto.randomBytes(8).toString('hex')}`);
  fs.mkdirSync(tmpStage, { mode: 0o700, recursive: true });

  try {
    const stagedFragments = [];
    const newFragmentHashes = new Set();
    let newFragmentBytesTotal = 0;
    const tablePatches = {};

    for (const [tableName, changes] of Object.entries(tableChanges)) {
      if (DROPPED_TABLES.includes(tableName)) throw createJsonlError('SECURITY_VIOLATION', `Refusing delta for dropped table: ${tableName}`);
      if (!INCLUDED_TABLES.includes(tableName)) throw createJsonlError('UNKNOWN_TABLE', `Unknown table in changes: ${tableName}`);
      if (!Array.isArray(changes)) throw createJsonlError('INVALID_ROW_CHANGE', 'Table changes must be an array');
      if (changes.length === 0) continue;

      const { pkColumns, colNameToIndex, colDefs } = getTableColumnMapping(tableName);
      const patchesForTable = [];

      for (const change of changes) {
        const op = change.operation;
        if (!['insert', 'append', 'update', 'overlay', 'delete'].includes(op)) {
          throw createJsonlError('UNKNOWN_OPERATION', `Unsupported table change operation: ${op}`);
        }

        if (op === 'delete') {
          if (change.cells !== undefined) validateRowCells(tableName, change.cells);
          if (change.key === undefined && change.cells === undefined) {
            throw createJsonlError('INVALID_ROW_CHANGE', `Delete change missing key: ${tableName}`);
          }
          const normalizedKeyTuple = change.key !== undefined
            ? normalizeInputKeyTuple(change.key, pkColumns, colDefs)
            : extractRowPkTuple(change.cells, pkColumns, colNameToIndex);
          patchesForTable.push({ operation: 'delete', key: normalizedKeyTuple });
          continue;
        }

        if (!change.cells || !Array.isArray(change.cells)) {
          throw createJsonlError('INVALID_ROW_CHANGE', `Row change missing typed cells: ${tableName}`);
        }
        validateRowCells(tableName, change.cells);

        const pkTupleFromCells = extractRowPkTuple(change.cells, pkColumns, colNameToIndex);
        if (change.key !== undefined && change.key !== null) {
          const pkTupleFromKey = normalizeInputKeyTuple(change.key, pkColumns, colDefs);
          if (canonicalJson(pkTupleFromCells) !== canonicalJson(pkTupleFromKey)) {
            throw createJsonlError('ROW_KEY_MISMATCH', `Supplied key does not match PK from cells: ${tableName}`);
          }
        }

        const rowLine = Buffer.from(JSON.stringify(change.cells) + '\n', 'utf8');
        const frag = writeStagedFragment(tmpStage, rowLine, stagedFragments, newFragmentHashes);
        newFragmentBytesTotal += frag.size;

        patchesForTable.push({
          operation: (op === 'update' || op === 'overlay') ? 'update' : 'insert',
          key: pkTupleFromCells,
          fragmentHash: frag.hash,
          rowCount: 1
        });
      }

      if (patchesForTable.length > 0) tablePatches[tableName] = patchesForTable;
    }

    const filePatches = {};
    const nextJsonlStates = { ...(state?.jsonlStates || {}) };

    for (const [relPath, fileChange] of Object.entries(fileChanges)) {
      const safeRel = assertSafeRelativePath(relPath);
      const category = applicationCategory(safeRel, fileChange.category);
      const op = fileChange.operation || (fileChange.fragments ? 'append' : 'jsonl');
      if (!['replace', 'append', 'jsonl'].includes(op)) throw createJsonlError('UNKNOWN_OPERATION', 'Unknown application operation');
      if ((category === 'profile' || category === 'continuity') && op !== 'replace') {
        throw createJsonlError('INVALID_FILE_CHANGE', 'Documents require replacement semantics');
      }
      const supplied = fileChange.fragments || (Buffer.isBuffer(fileChange.bytes) ? [{ bytes: fileChange.bytes }] : []);
      if (!Array.isArray(supplied) || (op === 'replace' && supplied.length === 0)) {
        throw createJsonlError('INVALID_FILE_CHANGE', 'Invalid application fragment list');
      }
      let bytesTotal = 0;
      const frags = supplied.map(fr => {
        if (!Buffer.isBuffer(fr.bytes)) throw createJsonlError('INVALID_FILE_CHANGE', 'Fragment bytes must be a Buffer');
        const computed = { hash: sha256(fr.bytes), size: fr.bytes.length };
        if ((fr.hash !== undefined && fr.hash !== computed.hash) || (fr.size !== undefined && fr.size !== computed.size)) {
          throw createJsonlError('CORRUPT_FRAGMENT', 'Caller fragment metadata does not match its bytes');
        }
        bytesTotal += computed.size;
        return { ...computed, isEof: Boolean(fr.isEof), bytes: fr.bytes };
      });
      if (frags.some((fr, i) => fr.isEof && (category !== 'observations' || i !== frags.length - 1 || fr.bytes.at(-1) === 0x0a))) {
        throw createJsonlError('INVALID_EOF_FRAGMENT', 'Only the trailing unfinished observation fragment may be EOF');
      }
      if (fileChange.supersedesEOF && state?.jsonlStates?.[safeRel]?.lastEofFragmentHash !== fileChange.supersedesEOF) {
        throw createJsonlError('STALE_SUPERSEDES_EOF', 'Supersession does not name the captured unfinished tail');
      }
      if (category === 'continuity' && bytesTotal > MAX_CONTINUITY_BYTES) {
        throw createJsonlError('CONTINUITY_EXCEEDS_ENVELOPE', 'Continuity exceeds the named research envelope');
      }
      for (const fr of frags) {
        writeStagedFragment(tmpStage, fr.bytes, stagedFragments, newFragmentHashes);
        newFragmentBytesTotal += fr.size;
      }
      if (op === 'replace' || frags.length > 0 || fileChange.supersedesEOF) {
        filePatches[safeRel] = {
          operation: op === 'replace' ? 'replace' : 'append',
          category,
          fragments: frags.map(({ hash, size, isEof }) => ({ hash, size, isEof })),
          supersedesEOF: fileChange.supersedesEOF ? assertSafeHex(fileChange.supersedesEOF, 'supersedesEOF') : null
        };
      }

      if (fileChange.nextState) nextJsonlStates[safeRel] = fileChange.nextState;
    }

    const mediaPatches = [];
    for (const med of mediaChanges) {
      const safeRel = assertSafeRelativePath(med.relativePath);
      if (med.operation === 'delete') {
        mediaPatches.push({ operation: 'delete', relativePath: safeRel });
      } else {
        const frag = writeStagedFragment(tmpStage, med.bytes, stagedFragments, newFragmentHashes);
        newFragmentBytesTotal += frag.size;
        mediaPatches.push({
          operation: med.operation || 'add',
          relativePath: safeRel,
          hash: frag.hash,
          size: frag.size,
          mtimeMs: med.mtimeMs !== undefined ? Math.floor(med.mtimeMs) : null,
          mode: med.mode || 0o600
        });
      }
    }

    const point = {
      header: RESEARCH_MARKER,
      seed: false,
      parentPointId: parsedParent.pointId,
      parentDescriptorSha256: actualParentSha,
      context: {
        incarnation: context.incarnation, specDigest: context.specDigest,
        schemaDigest: context.schemaDigest, filterDigest: context.filterDigest
      },
      cut: { ordinal: witness.cut.ordinal, parentOrdinal: witness.cut.parentOrdinal },
      witnessDigest,
      tablePatches, filePatches, mediaPatches,
      newFragments: Array.from(newFragmentHashes).sort()
    };

    const pointId = computePointId(point);
    point.pointId = pointId;

    const admissionKey = `${parsedParent.pointId}_cut_${witness.cut.ordinal}`;
    const existingPointId = admissionIndex[admissionKey];

    if (existingPointId) {
      if (existingPointId === pointId) {
        fs.rmSync(tmpStage, { recursive: true, force: true });
        const existingPath = path.join(targetDir, 'points', `${pointId}.json`);
        regularFile(existingPath);
        const existingPoint = JSON.parse(fs.readFileSync(existingPath, 'utf8'));
        if (computePointId(existingPoint) !== pointId) throw createJsonlError('ADMISSION_FAILED', 'Replay point descriptor changed');
        for (const hash of existingPoint.newFragments) {
          const file = path.join(targetDir, 'fragments', `${assertSafeHex(hash)}.fragment`);
          regularFile(file);
          if (sha256(fs.readFileSync(file)) !== hash) throw createJsonlError('CORRUPT_FRAGMENT', 'Replay object changed');
        }
        return {
          pointId, point: existingPoint, descriptorSha256: sha256(fs.readFileSync(existingPath)),
          nextState: { lastPointId: pointId, cut: existingPoint.cut, context: existingPoint.context, jsonlStates: nextJsonlStates },
          accounting: { replayed: true, newFragmentsCount: 0, newFragmentBytes: 0, descriptorBytes: 0,
            totalNewBytes: 0, replayStagingBytes: newFragmentBytesTotal,
            accountingScope: 'final archive payload bytes; replay temporary writes and readback are separately metered' }
        };
      }
      throw createJsonlError('CONFLICTING_REPLAY', `Conflicting delta replay for ${admissionKey}`);
    }

    const pointBuf = Buffer.from(JSON.stringify(point, null, 2), 'utf8');
    writePrivateFile(path.join(tmpStage, `${pointId}.json`), pointBuf);

    const fragmentsDir = path.join(targetDir, 'fragments');
    fs.mkdirSync(fragmentsDir, { mode: 0o700, recursive: true });

    for (const staged of stagedFragments) {
      const finalFragPath = path.join(fragmentsDir, `${staged.hash}.fragment`);
      if (!fs.existsSync(finalFragPath)) writePrivateFile(finalFragPath, staged.bytes);
      if (sha256(fs.readFileSync(finalFragPath)) !== staged.hash) {
        throw createJsonlError('CORRUPT_FRAGMENT', `Readback verification failed: ${staged.hash}`);
      }
    }

    const finalPointPath = path.join(targetDir, 'points', `${pointId}.json`);
    fs.mkdirSync(path.dirname(finalPointPath), { mode: 0o700, recursive: true });
    fs.renameSync(path.join(tmpStage, `${pointId}.json`), finalPointPath);

    admissionIndex[admissionKey] = pointId;
    saveAdmissionIndex(targetDir, admissionIndex);
    fs.rmSync(tmpStage, { recursive: true, force: true });

    return {
      pointId,
      point,
      descriptorSha256: sha256(pointBuf),
      nextState: { lastPointId: pointId, cut: point.cut, context: point.context, jsonlStates: nextJsonlStates },
      accounting: {
        newFragmentsCount: newFragmentHashes.size,
        newFragmentBytes: newFragmentBytesTotal,
        descriptorBytes: pointBuf.length,
        totalNewBytes: newFragmentBytesTotal + pointBuf.length
      }
    };
  } catch (err) {
    if (fs.existsSync(tmpStage)) fs.rmSync(tmpStage, { recursive: true, force: true });
    throw err;
  }
}

module.exports = {
  RESEARCH_MARKER,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  assertSafeHex,
  assertSafeRelativePath,
  assertSafeResolvedTarget,
  canonicalJson,
  computePointId,
  computeWitnessDigest,
  loadAdmissionIndex,
  assertPointAdmitted,
  getTableColumnMapping,
  validateRowCells,
  normalizePkColumnValue,
  extractRowPkTuple,
  normalizeInputKeyTuple,
  seedFragments,
  stageDelta
};
