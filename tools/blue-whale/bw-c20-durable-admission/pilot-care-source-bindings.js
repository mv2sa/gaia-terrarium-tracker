'use strict';

// Internal, signed-scope mapping for the supported native care ledgers. The
// descriptors remain inside authority/custody closures; no descriptor is exposed
// by a cohort API.

const path = require('path');

const WORKFLOWS = Object.freeze({
  weight: 'weight_record',
  length: 'length_record'
});

function careLedgerRelativePath(terrariumId, family) {
  if (typeof terrariumId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(terrariumId) ||
      !Object.hasOwn(WORKFLOWS, family)) throw new TypeError('Explicit care family and terrarium are required');
  return `${terrariumId}/care/resident-${family === 'weight' ? 'weights' : 'lengths'}.jsonl`;
}

function initialCareBindingData({ allocationRecord, terrariumId, projections, lengthEnabled = false } = {}) {
  const careAllocations = Array.isArray(allocationRecord?.care) ? allocationRecord.care : [];
  if (!careAllocations.length || (lengthEnabled && careAllocations.length < 2)) {
    throw Object.assign(new Error('Care enrollment requires retained native ledger allocations'), {
      code: 'SOURCE_CONTRACT_MISMATCH'
    });
  }
  const initialBytesByFamily = {};
  for (const family of ['weight', ...(lengthEnabled ? ['length'] : [])]) {
    const relativePath = careLedgerRelativePath(terrariumId, family);
    const projection = projections?.find(item => item.root === 'N' && item.path === relativePath && item.category === 'care');
    if (!projection || typeof projection.bytes !== 'string') {
      throw Object.assign(new Error(`Care enrollment requires the exact ${family} seed projection`), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
    const bytes = Buffer.from(projection.bytes, 'base64');
    if (!bytes.length || bytes.toString('base64') !== projection.bytes) {
      throw Object.assign(new Error(`Care ${family} seed bytes are empty or noncanonical`), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
    if (!careAllocations.some(item => item.relPath === relativePath)) {
      throw Object.assign(new Error(`Care enrollment requires the exact ${family} allocation`), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
    initialBytesByFamily[family] = bytes;
  }
  return Object.freeze({ careAllocations, initialBytesByFamily: Object.freeze(initialBytesByFamily) });
}

function createCareSourceBindings({
  roots, terrariumId, careEnabled = false, lengthEnabled = false,
  allocations = [], projections = [], initialBytesByFamily = {}
} = {}) {
  if (!roots?.N || !Array.isArray(allocations) || !Array.isArray(projections) ||
      (lengthEnabled && !careEnabled)) throw new TypeError('Invalid signed care source binding scope');
  const result = {};
  for (const family of ['weight', 'length']) {
    if (family === 'weight' && !careEnabled || family === 'length' && !lengthEnabled) continue;
    const relativePath = careLedgerRelativePath(terrariumId, family);
    const allocation = allocations.find(item => item.relPath === relativePath);
    const projection = projections.find(item => item.root === 'N' && item.path === relativePath && item.category === 'care');
    const bytes = initialBytesByFamily[family] ?? (projection && typeof projection.bytes === 'string'
      ? Buffer.from(projection.bytes, 'base64') : null);
    if (allocation && (!bytes || !Buffer.isBuffer(bytes) || !bytes.length)) {
      throw Object.assign(new Error(`Missing enrolled seed projection for ${family} ledger`), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
    if (allocation && path.resolve(allocation.sourcePath) !== path.resolve(roots.N, relativePath)) {
      throw Object.assign(new Error(`Signed ${family} allocation path differs from its canonical ledger`), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }
    result[family] = Object.freeze({
      family,
      workflow: WORKFLOWS[family],
      publicationKind: family === 'weight' ? 'care_append' : 'care_length_append',
      relativePath,
      ledgerPath: path.join(roots.N, relativePath),
      allocation: allocation ? Object.freeze({ ...allocation }) : null,
      initialBytes: bytes ? Buffer.from(bytes) : null
    });
  }
  return Object.freeze(result);
}

function careSourceForWorkflow(bindings, workflow) {
  const family = Object.keys(WORKFLOWS).find(key => WORKFLOWS[key] === workflow);
  const source = family && bindings?.[family];
  if (!source) {
    throw Object.assign(new Error(`Care workflow is not in the signed inventory: ${String(workflow)}`), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'WORKFLOW_UNSUPPORTED'
    });
  }
  return source;
}

module.exports = {
  WORKFLOWS, careLedgerRelativePath, createCareSourceBindings, careSourceForWorkflow, initialCareBindingData
};
