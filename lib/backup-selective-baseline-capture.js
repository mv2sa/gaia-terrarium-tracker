'use strict';

// Marker-aware baseline/resident-care group capture for the selective-v2 export (Project Blue
// Whale BW-03). Extracted from lib/backup-selective-export.js so the exporter stays under the
// file-size soft cap and this cohesive capture policy lives in one reviewable unit.
//
// All known baseline JSON/TXT and resident-care ledger/preference paths for every grouped terrarium
// are enumerated up front (whether they currently exist or not), so the ordinary fallback never
// re-stages a path this group is authoritative for -- in particular a stale `enclosure_baseline.txt`
// that snapshotBaselineFiles deliberately suppressed because a regeneration marker was present.
// Unknown core files (e.g. care/profile.json) are still left in the plan because they are not part
// of this known set.

const path = require('path');
const fs = require('fs');
const { sha256Hex } = require('./archive-helper');
const { resolveQuotaLimits, makeQuotaError } = require('./backup-selective-quota');
const { readRegularFileBuffer: defaultReadRegularFileBuffer } = require('./backup-observation-snapshot');
const { RESIDENT_CARE_NAMES, residentCareTerrarium } = require('./resident-care-backup');

// The exact baseline sibling filenames (authoritative JSON, derived Markdown, and the operational
// regeneration marker). Mirrors backup-export.js's BASELINE_NAMES.
const BASELINE_SIBLING_NAMES = new Set([
  'enclosure_baseline.json',
  'enclosure_baseline.txt',
  'enclosure_baseline.txt.regeneration-required'
]);
const BASELINE_NAMES = new Set(['enclosure_baseline.json', 'enclosure_baseline.txt']);

function knownBaselineAndCarePaths(plan) {
  const paths = new Set();
  const rootByTerrarium = new Map();
  for (const file of plan.files) {
    const parts = file.relativePath.split('/');
    if (parts.length === 2 && parts[0] && BASELINE_SIBLING_NAMES.has(parts[1])) {
      paths.add(`notes/${file.relativePath}`);
    }
    if ((parts.length === 2 && BASELINE_NAMES.has(parts[1])) || residentCareTerrarium(`notes/${file.relativePath}`)) {
      rootByTerrarium.set(parts[0], parts[0]);
    }
  }
  for (const id of rootByTerrarium.keys()) {
    for (const name of BASELINE_SIBLING_NAMES) {
      paths.add(`notes/${id}/${name}`);
    }
    for (const name of RESIDENT_CARE_NAMES) {
      paths.add(`notes/${id}/care/${name}`);
    }
  }
  return { handledPaths: paths, grouped: new Set(rootByTerrarium.keys()) };
}

async function stageBaselineAndCareFiles({ plan, notesDir, scratchDir, canonicalSelection, fileIndexRef, quotaLimits, ports = {} }) {
  const known = knownBaselineAndCarePaths(plan);
  if (known.grouped.size === 0) {
    return { stagedRecords: [], handledPaths: known.handledPaths };
  }

  const snapshotBaseline = ports.snapshotBaselineFiles;
  if (typeof snapshotBaseline !== 'function') {
    throw new TypeError('stageBaselineAndCareFiles requires ports.snapshotBaselineFiles function');
  }
  const limits = quotaLimits || resolveQuotaLimits(ports);
  const subsetRegistry = { terrariums: canonicalSelection.terrariums.map(id => ({ id })) };
  const groupData = { totalBytes: 0 };

  // A bounded descriptor read for v2: inspect the exact opened fd's size via the injected
  // callback, reject a file that grew past the per-file budget before the read allocates, and
  // reject once the whole captured group would exceed the aggregate budget. The callback returns
  // the captured size so readRegularFileBuffer reads EXACTLY that many bytes from the same fd.
  const readRegularFileBuffer = ports.readRegularFileBuffer || defaultReadRegularFileBuffer;
  function boundedRead(filePath) {
    const bytes = readRegularFileBuffer(filePath, notesDir, fs, stat => {
      if (stat.size > limits.maxFileBytes) {
        throw makeQuotaError('file_size', {
          path: filePath,
          size: stat.size,
          total_bytes: groupData.totalBytes + stat.size
        }, canonicalSelection);
      }
      return stat.size;
    });
    groupData.totalBytes += bytes.length;
    if (groupData.totalBytes > limits.maxTotalBytes) {
      throw makeQuotaError('total_bytes', {
        total_bytes: groupData.totalBytes
      }, canonicalSelection);
    }
    return bytes;
  }

  const snapshotRecords = await snapshotBaseline(
    plan.files.filter(f => known.handledPaths.has(f.path)),
    notesDir,
    { buffer: true, registry: subsetRegistry, readRegularFileBuffer: boundedRead }
  );

  const stagedRecords = [];
  for (const record of snapshotRecords) {
    if (!record.buffer) continue;
    const scratchPath = path.join(scratchDir, `${String(fileIndexRef.current++).padStart(6, '0')}.part`);
    fs.writeFileSync(scratchPath, record.buffer, { flag: 'wx', mode: 0o600 });
    const size = record.buffer.length;
    const sha256 = sha256Hex(record.buffer);
    const filePath = `notes/${record.relativePath}`;

    stagedRecords.push({
      path: filePath,
      relativePath: record.relativePath,
      size,
      sha256,
      transform: 'verbatim',
      scratchPath
    });
  }

  return { stagedRecords, handledPaths: known.handledPaths };
}

module.exports = {
  stageBaselineAndCareFiles
};
