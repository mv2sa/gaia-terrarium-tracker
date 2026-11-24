'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createSourceJournal } = require('../../scripts/delivery/source-journal');
const { verifySourceRetentionTestRepository } = require('../../scripts/delivery/source-history-isolation');
const { inspectSourceSupervisionCapacity } = require('../../scripts/delivery/source-supervision-admission');

// Independent test oracles: the native registry and source journal have different limits.
const NATIVE_LIMIT = 272;
const JOURNAL_LIMIT = 256;

function writePrivate(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
}

function seedSourceHistoryPressure(repository, { native = NATIVE_LIMIT - 4, journal = JOURNAL_LIMIT - 4 } = {}) {
  const common = verifySourceRetentionTestRepository(repository), registry = path.join(common, 'delivery-source-v1');
  if ([native, journal].some(count => !Number.isSafeInteger(count) || count < 1) ||
      native > NATIVE_LIMIT || journal > JOURNAL_LIMIT) {
    throw new Error('Invalid isolated store pressure target.');
  }
  fs.mkdirSync(registry, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(registry, 'operations'), { recursive: true, mode: 0o700 });
  const nativeRoot = path.join(common, 'delivery-supervision-v1');
  fs.mkdirSync(nativeRoot, { recursive: true, mode: 0o700 });
  const haveNative = inspectSourceSupervisionCapacity(repository.cwd).live;
  const journalStore = createSourceJournal({ commonDir: common });
  const haveJournal = journalStore.capacitySnapshot().operations;
  if (haveNative > native || haveJournal >= journal) throw new Error('Isolated pressure would displace live records.');
  for (let index = 0; index < native - haveNative; index++) {
    const requestId = `f${index.toString(16).padStart(31, '0')}`;
    fs.mkdirSync(path.join(nativeRoot, requestId), { mode: 0o700 });
  }

  // Count-only rejected rows; no synthetic remote verification or native seal.
  const templateHandle = journalStore.begin('merge',
    { repo: 'fixture/pressure', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'fixture',
      base: 'main', baseOid: 'c'.repeat(40) }, 7, 'synthetic-pressure', {
      runId: 'pressure', fingerprint: 'pressure', candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40)
    }, { reviewId: 'pressure' });
  templateHandle.finish('rejected');
  if (templateHandle.close().lockState !== 'released') throw new Error('Pressure fixture reservation was not released.');
  const templateId = templateHandle.operationId;
  const templateBinding = JSON.parse(fs.readFileSync(path.join(registry, `${templateId}.locator`, 'binding.json'), 'utf8'));
  const templateRecord = journalStore.read(templateId);
  for (let index = 0; index < journal - haveJournal - 1; index++) {
    const operationId = `e${index.toString(16).padStart(31, '0')}`;
    const binding = { ...templateBinding, operationId };
    const bindingDigest = crypto.createHash('sha256').update(JSON.stringify(binding)).digest('hex');
    const record = { ...templateRecord, operationId, bindingDigest };
    const locator = path.join(registry, `${operationId}.locator`);
    fs.mkdirSync(locator, { mode: 0o700 });
    writePrivate(path.join(locator, 'binding.json'), binding);
    writePrivate(path.join(registry, 'operations', `${operationId}.json`), record);
    writePrivate(path.join(registry, `${operationId}.cleanup`),
      { version: 1, operationId, bindingDigest, state: 'released' });
  }
  return Object.freeze({ native, journal, templateOperationId: templateId });
}

module.exports = { NATIVE_LIMIT, JOURNAL_LIMIT, seedSourceHistoryPressure };
