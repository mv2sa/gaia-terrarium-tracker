'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { regularFile } = require('./integrity');

function serializeCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== 'object') {
    throw new TypeError('Checkpoint must be a non-null object');
  }

  function replacer(key, val) {
    if (typeof val === 'bigint') {
      return { __type: 'BigInt', value: val.toString(10) };
    }
    return val;
  }

  return JSON.stringify(checkpoint, replacer, 2);
}

function deserializeCheckpoint(text) {
  if (typeof text !== 'string') {
    throw new TypeError('Checkpoint serialization must be a string');
  }

  function reviver(key, val) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      if (val.__type === 'BigInt') {
        return BigInt(val.value);
      }
      if (val.type === 'Buffer' && Array.isArray(val.data)) {
        return Buffer.from(val.data);
      }
      if (val.__type === 'Buffer' && typeof val.data === 'string') {
        return Buffer.from(val.data, 'base64');
      }
    }
    return val;
  }

  return JSON.parse(text, reviver);
}

function saveCheckpoint(filePath, checkpoint) {
  const normPath = path.resolve(filePath);
  const dir = path.dirname(normPath);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });

  const text = serializeCheckpoint(checkpoint);
  const tmpPath = `${normPath}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmpPath, text, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmpPath, normPath);
  regularFile(normPath);
}

function loadCheckpoint(filePath) {
  const normPath = path.resolve(filePath);
  if (!fs.existsSync(normPath)) {
    throw new Error(`Checkpoint file not found: ${normPath}`);
  }
  regularFile(normPath);
  const text = fs.readFileSync(normPath, 'utf8');
  return deserializeCheckpoint(text);
}

function advanceCheckpoint({
  currentCheckpoint,
  captureResult,
  stageResult,
  pointId,
  descriptorSha256
}) {
  if (!currentCheckpoint || !captureResult || !stageResult) {
    throw new Error('advanceCheckpoint requires currentCheckpoint, captureResult, and stageResult');
  }

  // Coordinator must persist RETURNED capture.nextCut for next writer
  const nextCut = captureResult.nextCut;
  const nextState = stageResult.nextState;

  const nextCheckpoint = {
    cutOrdinal: nextCut.ordinal,
    parentPoint: {
      pointId,
      descriptorSha256,
      cut: nextCut
    },
    parentCut: nextCut,
    parentState: nextState,
    rawJsonlStates: { ...(captureResult.rawJsonlStates || currentCheckpoint.rawJsonlStates || {}) },
    fixtureState: currentCheckpoint.fixtureState ? {
      ...currentCheckpoint.fixtureState,
      lastCut: nextCut,
      fileIdentities: { ...(nextCut.fileIdentities || currentCheckpoint.fixtureState.fileIdentities || {}) }
    } : null
  };

  return nextCheckpoint;
}

module.exports = {
  serializeCheckpoint,
  deserializeCheckpoint,
  saveCheckpoint,
  loadCheckpoint,
  advanceCheckpoint
};
