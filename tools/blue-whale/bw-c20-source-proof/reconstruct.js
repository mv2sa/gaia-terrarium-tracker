'use strict';

const fs = require('fs');
const path = require('path');
const {
  RESEARCH_MARKER,
  INCLUDED_TABLES,
  DROPPED_TABLES,
  assertSafeHex,
  assertSafeRelativePath,
  assertSafeResolvedTarget,
  canonicalJson,
  computePointId,
  getTableColumnMapping,
  extractRowPkTuple,
  normalizeInputKeyTuple,
  validateRowCells,
  loadAdmissionIndex,
  assertPointAdmitted
} = require('./fragments');
const { sha256, createJsonlError } = require('./jsonl');
const { ownedRoot, regularFile, applicationCategory, validateCut } = require('./integrity');

function compareCells(cellA, cellB) {
  const isNullA = !cellA || cellA[0] === 'N';
  const isNullB = !cellB || cellB[0] === 'N';
  if (isNullA && isNullB) return 0;
  if (isNullA) return -1;
  if (isNullB) return 1;

  const typeA = cellA[0];
  const typeB = cellB[0];
  if (typeA !== typeB) {
    return typeA < typeB ? -1 : 1;
  }

  if (typeA === 'I') {
    const biA = BigInt(cellA[1]);
    const biB = BigInt(cellB[1]);
    return biA < biB ? -1 : biA > biB ? 1 : 0;
  }

  if (typeA === 'R') {
    const dblA = Buffer.from(cellA[1], 'hex').readDoubleBE(0);
    const dblB = Buffer.from(cellB[1], 'hex').readDoubleBE(0);
    return dblA < dblB ? -1 : dblA > dblB ? 1 : 0;
  }

  if (typeA === 'T' || typeA === 'B') {
    const bufA = Buffer.from(cellA[1], 'base64');
    const bufB = Buffer.from(cellB[1], 'base64');
    return Buffer.compare(bufA, bufB);
  }

  return 0;
}

function compareRows(cellsA, cellsB, tableSpec, colNameToIndex) {
  const orderByStr = tableSpec.orderBy || '';
  const clauses = orderByStr.split(',').map(s => s.trim()).filter(Boolean);

  for (const clause of clauses) {
    const parts = clause.split(/\s+/);
    const rawCol = parts[0];
    const dir = parts[1] || 'ASC';
    const isDesc = dir.toUpperCase() === 'DESC';

    const colName = rawCol === 'rowid' && tableSpec.source_rowid_column
      ? tableSpec.source_rowid_column
      : rawCol;

    const idx = colNameToIndex[colName];
    if (idx === undefined) {
      throw createJsonlError('UNKNOWN_ORDER_BY_COL', `Column ${colName} not found in table columns`);
    }

    const cmp = compareCells(cellsA[idx], cellsB[idx]);
    if (cmp !== 0) {
      return isDesc ? -cmp : cmp;
    }
  }

  return 0;
}

function parseNdjsonLines(buf) {
  const rows = [];
  let start = 0;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    let lineBuf;
    if (nl === -1) {
      lineBuf = buf.subarray(start);
      start = buf.length;
    } else {
      lineBuf = buf.subarray(start, nl);
      start = nl + 1;
    }
    const str = lineBuf.toString('utf8').trim();
    if (str.length > 0) {
      rows.push(JSON.parse(str));
    }
  }
  return rows;
}

function reconstructPoint({
  archiveDir,
  pointId,
  targetDir,
  computeFileInventory = false
}) {
  const resolvedArchive = ownedRoot(archiveDir);
  const resolvedTarget = ownedRoot(targetDir, { create: true, fresh: true });
  const admissionIndex = loadAdmissionIndex(resolvedArchive);

  assertSafeHex(pointId, 'pointId');

  // Verify archive directory structure
  if (!fs.existsSync(resolvedArchive)) {
    throw createJsonlError('ARCHIVE_MISSING', `Archive directory not found: ${resolvedArchive}`);
  }
  const pointsDir = path.join(resolvedArchive, 'points');
  const fragmentsDir = path.join(resolvedArchive, 'fragments');
  if (!fs.existsSync(pointsDir) || !fs.existsSync(fragmentsDir)) {
    throw createJsonlError('ARCHIVE_INVALID', 'Archive directory missing points or fragments subdirectory');
  }

  // Trace and rigorously verify lineage chain from pointId back to seed root
  const lineageChain = [];
  const visitedPointIds = new Set();
  let currId = pointId;

  while (currId) {
    assertSafeHex(currId, 'pointId');
    if (visitedPointIds.has(currId)) {
      throw createJsonlError('LINEAGE_CYCLE_DETECTED', `Lineage cycle detected at point ${currId}`);
    }
    visitedPointIds.add(currId);

    const pointPath = path.join(pointsDir, `${currId}.json`);
    if (!fs.existsSync(pointPath)) {
      throw createJsonlError('MISSING_POINT_LINEAGE', `Point descriptor missing in lineage: ${currId}`);
    }

    regularFile(pointPath);
    const pointBytes = fs.readFileSync(pointPath);
    let parsed;
    try {
      parsed = JSON.parse(pointBytes.toString('utf8'));
    } catch (_) {
      throw createJsonlError('CORRUPT_DESCRIPTOR', `Point descriptor JSON parse failure: ${currId}`);
    }

    if (parsed.header !== RESEARCH_MARKER) {
      throw createJsonlError('INVALID_HEADER', `Point descriptor ${currId} has invalid header: ${parsed.header}`);
    }

    if (computePointId(parsed) !== currId) {
      throw createJsonlError('POINT_ID_MISMATCH', `Point descriptor content does not hash to pointId: ${currId}`);
    }
    if (parsed.pointId !== currId) throw createJsonlError('POINT_ID_MISMATCH', 'Descriptor identity field disagrees with its filename');
    validateCut(parsed.cut, parsed.seed === true);
    assertPointAdmitted(parsed, admissionIndex);
    for (const table of Object.keys(parsed.tablePatches || {})) {
      if (!INCLUDED_TABLES.includes(table)) throw createJsonlError('UNKNOWN_TABLE', 'Unclassified delta table refused');
    }

    parsed._diskSha = sha256(pointBytes);
    lineageChain.unshift(parsed);
    currId = parsed.parentPointId;
  }

  // Validate seed point
  const seedPoint = lineageChain[0];
  if (!seedPoint.seed || seedPoint.parentPointId !== null) {
    throw createJsonlError('INVALID_SEED_POINT', 'Root of lineage chain is not a valid seed point');
  }
  if (!seedPoint.baseTables || typeof seedPoint.baseTables !== 'object') {
    throw createJsonlError('INVALID_SEED_POINT', 'Seed point missing baseTables map');
  }

  // Every included table MUST be present in seed baseTables
  for (const tableName of INCLUDED_TABLES) {
    if (!Object.hasOwn(seedPoint.baseTables, tableName)) {
      throw createJsonlError('MISSING_INCLUDED_TABLE', `Authoritative seed missing included table: ${tableName}`);
    }
  }

  // No unclassified or dropped tables allowed in baseTables
  for (const t of Object.keys(seedPoint.baseTables)) {
    if (DROPPED_TABLES.includes(t)) {
      throw createJsonlError('SECURITY_VIOLATION', `Dropped table found in seed baseTables: ${t}`);
    }
    if (!INCLUDED_TABLES.includes(t)) {
      throw createJsonlError('UNKNOWN_TABLE', `Unrecognized table found in seed baseTables: ${t}`);
    }
  }

  // Verify parent-child links across the lineage chain
  for (let i = 1; i < lineageChain.length; i++) {
    const parent = lineageChain[i - 1];
    const child = lineageChain[i];

    if (child.parentPointId !== parent.pointId) {
      throw createJsonlError('LINEAGE_BREAK', `Child parentPointId ${child.parentPointId} does not match parent ${parent.pointId}`);
    }

    if (child.parentDescriptorSha256 !== parent._diskSha) {
      throw createJsonlError(
        'ADMISSION_FAILED',
        `Child parentDescriptorSha256 (${child.parentDescriptorSha256}) does not match parent disk bytes SHA (${parent._diskSha})`
      );
    }

    if (child.cut.parentOrdinal !== parent.cut.ordinal) {
      throw createJsonlError(
        'CHRONOLOGY_MISMATCH',
        `Child cut.parentOrdinal (${child.cut.parentOrdinal}) does not match parent cut.ordinal (${parent.cut.ordinal})`
      );
    }

    if (child.cut.ordinal <= parent.cut.ordinal) {
      throw createJsonlError(
        'CHRONOLOGY_MISMATCH',
        `Child cut.ordinal (${child.cut.ordinal}) must strictly advance parent cut.ordinal (${parent.cut.ordinal})`
      );
    }

    if (child.context.incarnation !== parent.context.incarnation) {
      throw createJsonlError('CONTEXT_MISMATCH', 'Child context incarnation diverges from parent');
    }
    if (child.context.specDigest !== parent.context.specDigest) {
      throw createJsonlError('CONTEXT_MISMATCH', 'Child context specDigest diverges from parent');
    }
    if (child.context.schemaDigest !== parent.context.schemaDigest) {
      throw createJsonlError('CONTEXT_MISMATCH', 'Child context schemaDigest diverges from parent');
    }
    if (child.context.filterDigest !== parent.context.filterDigest) {
      throw createJsonlError('CONTEXT_MISMATCH', 'Child context filterDigest diverges from parent');
    }
  }

  // Fragment readback verification helper
  const verifiedFragments = new Map();
  function loadAndVerifyFragment(hash) {
    assertSafeHex(hash, 'fragmentHash');
    if (verifiedFragments.has(hash)) {
      return verifiedFragments.get(hash);
    }
    const fragPath = path.join(fragmentsDir, `${hash}.fragment`);
    if (!fs.existsSync(fragPath)) {
      throw createJsonlError('MISSING_FRAGMENT', `Referenced fragment file missing from archive: ${hash}`);
    }
    regularFile(fragPath);
    const bytes = fs.readFileSync(fragPath);
    if (sha256(bytes) !== hash) {
      throw createJsonlError('CORRUPT_FRAGMENT', `Fragment readback SHA-256 mismatch for ${hash}`);
    }
    verifiedFragments.set(hash, bytes);
    return bytes;
  }

  // Create isolated fresh destination directory with 0700
  fs.mkdirSync(resolvedTarget, { mode: 0o700, recursive: true });
  const authTargetDir = assertSafeResolvedTarget(resolvedTarget, 'sensor-authority');
  fs.mkdirSync(authTargetDir, { mode: 0o700, recursive: true });

  const reconstructedFiles = [];

  // Fold and reconstruct all 41 included tables in DATA-spec ordering
  for (const tableName of INCLUDED_TABLES) {
    const { pkColumns, colNameToIndex, colDefs, tableSpec } = getTableColumnMapping(tableName);
    const tableRows = new Map(); // canonicalJson(pkTuple) -> cells

    // 1. Ingest seed base fragments
    const baseFrags = seedPoint.baseTables[tableName] || [];
    for (const frag of baseFrags) {
      const fragBytes = loadAndVerifyFragment(frag.hash);
      const rows = parseNdjsonLines(fragBytes);
      for (const row of rows) {
        validateRowCells(tableName, row);
        const pkTuple = extractRowPkTuple(row, pkColumns, colNameToIndex);
        if (tableRows.has(canonicalJson(pkTuple))) throw createJsonlError('DUPLICATE_KEY', 'Duplicate primary key in seed');
        tableRows.set(canonicalJson(pkTuple), row);
      }
    }

    // 2. Fold delta table patches sequentially
    for (let i = 1; i < lineageChain.length; i++) {
      const deltaPoint = lineageChain[i];
      const patches = deltaPoint.tablePatches?.[tableName];
      if (!Array.isArray(patches)) continue;

      for (const op of patches) {
        if (op.operation === 'delete') {
          const pkKey = canonicalJson(normalizeInputKeyTuple(op.key, pkColumns, colDefs));
          if (!tableRows.has(pkKey)) throw createJsonlError('MISSING_ROW', 'Delete does not name an existing row');
          tableRows.delete(pkKey);
        } else if (op.operation === 'insert' || op.operation === 'update') {
          const fragBytes = loadAndVerifyFragment(op.fragmentHash);
          const rows = parseNdjsonLines(fragBytes);
          if (rows.length !== 1 || op.rowCount !== 1) throw createJsonlError('INVALID_ROW_CHANGE', 'A row patch must contain exactly one row');
          for (const row of rows) {
            validateRowCells(tableName, row);
            const pkTuple = extractRowPkTuple(row, pkColumns, colNameToIndex);
            if (canonicalJson(pkTuple) !== canonicalJson(normalizeInputKeyTuple(op.key, pkColumns, colDefs))) {
              throw createJsonlError('ROW_KEY_MISMATCH', 'Patch key differs from its encoded row');
            }
            const exists = tableRows.has(canonicalJson(pkTuple));
            if ((op.operation === 'insert' && exists) || (op.operation === 'update' && !exists)) {
              throw createJsonlError('INVALID_ROW_CHANGE', 'Insert/update violates prior row state');
            }
            tableRows.set(canonicalJson(pkTuple), row);
          }
        } else throw createJsonlError('UNKNOWN_OPERATION', 'Unknown table operation in point');
      }
    }

    // 3. Sort active rows by DATA-spec orderBy
    const sortedRows = Array.from(tableRows.values());
    sortedRows.sort((a, b) => compareRows(a, b, tableSpec, colNameToIndex));

    const outLines = sortedRows.map(r => JSON.stringify(r));
    const content = outLines.length > 0 ? outLines.join('\n') + '\n' : '';
    const tableDest = path.join(authTargetDir, `${tableName}.jsonl`);
    fs.writeFileSync(tableDest, Buffer.from(content, 'utf8'), { mode: 0o600, flag: 'wx' });
    reconstructedFiles.push(`sensor-authority/${tableName}.jsonl`);
  }

  // Safety confirmation: All 6 dropped tables MUST BE ABSENT
  for (const dropped of DROPPED_TABLES) {
    const droppedFile = path.join(authTargetDir, `${dropped}.jsonl`);
    if (fs.existsSync(droppedFile)) {
      throw createJsonlError('SECURITY_VIOLATION', `Dropped table leaked into restored output: ${dropped}`);
    }
  }

  // Fold and reconstruct application files
  const activeFiles = new Map(); // relPath -> {hash,isEof}[]; completed prefixes may never be superseded
  function fileReferences(frags, category) {
    if (!Array.isArray(frags) || frags.some((f, i) => !f || (f.isEof && (category !== 'observations' || i !== frags.length - 1)))) {
      throw createJsonlError('INVALID_EOF_FRAGMENT', 'Only the trailing observation fragment can be EOF');
    }
    return frags.map(f => ({ hash: assertSafeHex(f.hash), isEof: f.isEof === true }));
  }

  if (seedPoint.baseFiles) {
    for (const [relPath, frags] of Object.entries(seedPoint.baseFiles)) {
      const safeRel = assertSafeRelativePath(relPath);
      const category = applicationCategory(safeRel);
      activeFiles.set(safeRel, fileReferences(frags, category));
    }
  }

  for (let i = 1; i < lineageChain.length; i++) {
    const deltaPoint = lineageChain[i];
    if (!deltaPoint.filePatches) continue;

    for (const [relPath, patch] of Object.entries(deltaPoint.filePatches)) {
      const safeRel = assertSafeRelativePath(relPath);
      const category = applicationCategory(safeRel, patch.category);

      if (patch.operation === 'replace') {
        activeFiles.set(safeRel, fileReferences(patch.fragments, category));
      } else if (patch.operation === 'append') {
        // Append
        let curr = activeFiles.get(safeRel);
        if (!curr) {
          curr = [];
          activeFiles.set(safeRel, curr);
        }

        if (patch.supersedesEOF) {
          const trailing = curr[curr.length - 1];
          const lastHash = trailing?.hash;
          if (!trailing?.isEof || lastHash !== patch.supersedesEOF) {
            throw createJsonlError(
              'STALE_SUPERSEDES_EOF',
              `Stale supersedesEOF for ${safeRel}: expected current trailing EOF ${lastHash}, got ${patch.supersedesEOF}`
            );
          }
          curr.pop();
        }

        curr.push(...fileReferences(patch.fragments, category));
        if (curr.slice(0, -1).some(f => f.isEof)) throw createJsonlError('INVALID_EOF_FRAGMENT', 'Unfinished fragments cannot occur inside a completed prefix');
      } else throw createJsonlError('UNKNOWN_OPERATION', 'Unknown file operation in point');
    }
  }

  for (const [relPath, fragHashes] of activeFiles.entries()) {
    const destPath = assertSafeResolvedTarget(resolvedTarget, relPath);
    fs.mkdirSync(path.dirname(destPath), { mode: 0o700, recursive: true });

    const chunks = [];
    for (const fragment of fragHashes) {
      const bytes = loadAndVerifyFragment(fragment.hash);
      if (fragment.isEof && bytes.at(-1) === 0x0a) throw createJsonlError('INVALID_EOF_FRAGMENT', 'Completed line falsely marked as EOF');
      chunks.push(bytes);
    }

    const fileBuf = Buffer.concat(chunks);
    fs.writeFileSync(destPath, fileBuf, { mode: 0o600, flag: 'wx' });
    reconstructedFiles.push(relPath);
  }

  // Invariant: Keeper continuity must exist
  const continuityPath = path.join(resolvedTarget, 'N', 'keeper-continuity', 'events.json');
  if (!fs.existsSync(continuityPath)) {
    throw createJsonlError('MISSING_CONTINUITY', 'Reconstructed point missing keeper continuity events.json');
  }

  // Fold and reconstruct media files
  const activeMedia = new Map(); // relPath -> medInfo

  if (seedPoint.baseMedia) {
    for (const [relPath, info] of Object.entries(seedPoint.baseMedia)) {
      const safeRel = assertSafeRelativePath(relPath);
      activeMedia.set(safeRel, {
        hash: info.hash,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode || 0o600
      });
    }
  }

  for (let i = 1; i < lineageChain.length; i++) {
    const deltaPoint = lineageChain[i];
    if (!deltaPoint.mediaPatches) continue;

    for (const patch of deltaPoint.mediaPatches) {
      const safeRel = assertSafeRelativePath(patch.relativePath);
      if (patch.operation === 'delete') {
        activeMedia.delete(safeRel);
      } else if (patch.operation === 'add' || patch.operation === 'replace') {
        activeMedia.set(safeRel, {
          hash: patch.hash,
          size: patch.size,
          mtimeMs: patch.mtimeMs,
          mode: patch.mode || 0o600
        });
      } else throw createJsonlError('UNKNOWN_OPERATION', 'Unknown media operation in point');
    }
  }

  for (const [relPath, medInfo] of activeMedia.entries()) {
    const destPath = assertSafeResolvedTarget(path.join(resolvedTarget, 'media'), relPath);
    fs.mkdirSync(path.dirname(destPath), { mode: 0o700, recursive: true });

    const medBytes = loadAndVerifyFragment(medInfo.hash);
    if (medBytes.length !== medInfo.size) throw createJsonlError('CORRUPT_FRAGMENT', 'Media size disagrees with its descriptor');
    const mode = medInfo.mode || 0o600;
    if (!Number.isSafeInteger(mode) || (mode & ~0o777) || (mode & 0o022)) throw createJsonlError('UNSAFE_FILE', 'Unsafe media mode');
    fs.writeFileSync(destPath, medBytes, { mode, flag: 'wx' });

    if (medInfo.mtimeMs !== null && medInfo.mtimeMs !== undefined) {
      const mtime = new Date(medInfo.mtimeMs);
      fs.utimesSync(destPath, mtime, mtime);
    }
    reconstructedFiles.push(`media/${relPath}`);
  }

  const result = {
    ok: true,
    pointId,
    reconstructedFiles,
    fileCount: reconstructedFiles.length
  };

  // Explicitly named fileInventory (distinct from full DLA Class A framed semantic roots)
  if (computeFileInventory) {
    const fileHashes = {};
    for (const rel of reconstructedFiles) {
      const full = path.join(resolvedTarget, rel);
      fileHashes[rel] = sha256(fs.readFileSync(full));
    }
    result.fileInventory = {
      fileCount: reconstructedFiles.length,
      fileHashes
    };
  }

  return result;
}

module.exports = {
  compareCells,
  compareRows,
  parseNdjsonLines,
  reconstructPoint
};
