'use strict';

const {
  SPEC,
  INCLUDED_TABLES,
  getSourceProjectDescriptors,
  readSourceRows
} = require('../../../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../../../lib/sensor-authority-dla/codec');
const { foldTables } = require('./core-table-fold');
const { foldFiles } = require('./core-file-fold');
const {
  convertSeedFileToLegacy,
  convertNativeFilePubToLegacy
} = require('./pilot-control-wire');
const { captureSeedFiles } = require('./pilot-component-seed-files');

const ZERO_DIGEST = '0'.repeat(64);

function foldAndCompareBootstrapTables({ db, seedData, allTransactions }) {
  const seedTablesMap = new Map();
  for (const tableObj of seedData.tables) {
    const ndjson = tableObj.rows.length
      ? tableObj.rows.map(r => JSON.stringify(r)).join('\n') + '\n'
      : '';
    seedTablesMap.set(`seed/${tableObj.name}.jsonl`, Buffer.from(ndjson, 'utf8'));
  }

  const artifactFacade = {
    manifest: {
      seed_tables: seedData.tables.map(t => ({
        table: t.name,
        path: `seed/${t.name}.jsonl`
      }))
    },
    get(namespace, p) {
      if (seedTablesMap.has(p)) return seedTablesMap.get(p);
      throw new Error(`Missing seed artifact: ${p}`);
    }
  };

  const foldedTablesMap = foldTables({
    artifacts: artifactFacade,
    transactions: allTransactions
  });

  const descriptors = getSourceProjectDescriptors();
  for (const table of INCLUDED_TABLES) {
    const desc = descriptors[table];
    const cleanRows = [...readSourceRows(db, desc)];
    const encodedRows = cleanRows.map(r => encodeRow(r, desc.projectedColumns));
    const expectedBytes = Buffer.from(
      encodedRows.length ? encodedRows.map(r => JSON.stringify(r)).join('\n') + '\n' : ''
    );
    const foldedBytes = foldedTablesMap.get(table);
    if (!foldedBytes || !foldedBytes.equals(expectedBytes)) {
      throw new Error(`Folded table content mismatch for table: ${table}`);
    }
  }

  return foldedTablesMap;
}

function foldAndCompareBootstrapFiles({
  fileContext, seedData, allFilePublications, continuityEnabled = false,
  careReadAdmission = null, sourceLedger = null, weightPreferenceEnabled = false
}) {
  const fileState = new Map();
  const payloadMap = new Map();
  const legacyPubs = [];

  for (const f of seedData.projections) {
    const legacySeq = String(legacyPubs.length + 1);
    const legacyParent = legacyPubs.length
      ? legacyPubs[legacyPubs.length - 1].digest
      : ZERO_DIGEST;

    const { legacyRow, payloadBuffers } = convertSeedFileToLegacy(
      f,
      'seed',
      legacySeq,
      legacyParent,
      fileState,
      { weightPreferenceEnabled }
    );
    legacyPubs.push(legacyRow);
    for (const pb of payloadBuffers) {
      payloadMap.set(pb.path, pb.bytes);
    }
  }

  for (const pub of allFilePublications) {
    const legacySeq = String(legacyPubs.length + 1);
    const legacyParent = legacyPubs.length
      ? legacyPubs[legacyPubs.length - 1].digest
      : ZERO_DIGEST;

    const { legacyRow, payloadBuffers } = convertNativeFilePubToLegacy(
      pub,
      fileState,
      'delta',
      legacySeq,
      legacyParent,
      { weightPreferenceEnabled }
    );
    legacyPubs.push(legacyRow);
    for (const pb of payloadBuffers) {
      payloadMap.set(pb.path, pb.bytes);
    }
  }

  const fileArtifactsFacade = {
    get(namespace, p) {
      if (payloadMap.has(p)) return payloadMap.get(p);
      throw new Error(`Missing file payload artifact: ${p}`);
    }
  };

  const foldedFiles = foldFiles({
    artifacts: fileArtifactsFacade,
    publications: legacyPubs,
    allowWeightPreference: weightPreferenceEnabled
  });

  const currentFiles = captureSeedFiles(fileContext, { continuityEnabled, careReadAdmission, sourceLedger });
  const currentByKey = new Map();
  for (const cf of currentFiles) {
    currentByKey.set(`${cf.root}:${cf.path}`, cf);
  }

  if (foldedFiles.size !== currentByKey.size) {
    throw new Error(
      `Folded files count (${foldedFiles.size}) does not match current source files count (${currentByKey.size})`
    );
  }

  for (const [key, folded] of foldedFiles.entries()) {
    const current = currentByKey.get(key);
    if (!current) {
      throw new Error(`Folded file missing from current source: ${key}`);
    }
    const currentBytes = Buffer.from(current.bytes, 'base64');
    if (!folded.bytes.equals(currentBytes)) {
      throw new Error(`Folded file byte mismatch for ${key}`);
    }
  }

  return foldedFiles;
}

module.exports = {
  foldAndCompareBootstrapTables,
  foldAndCompareBootstrapFiles
};
