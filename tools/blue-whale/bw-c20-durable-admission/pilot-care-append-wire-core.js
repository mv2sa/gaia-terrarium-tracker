'use strict';

// Pure predecessor/projection conversion shared by fixed typed facades. It does
// not validate publication authority, read a source, or issue a capability.

const { sha256Hex, IntegrationContractError } = require('./contracts');

function createAppendWireCore({
  category,
  pathAllowed,
  decodeFragment,
  errorPrefix,
  errorCodes = {},
  ledgerLabel,
  missingCode,
  pathCode,
  pathDescription
} = {}) {
  if (typeof category !== 'string' || typeof pathAllowed !== 'function' || typeof decodeFragment !== 'function' ||
      typeof errorPrefix !== 'string' || typeof ledgerLabel !== 'string' || !errorCodes || typeof errorCodes !== 'object' ||
      typeof missingCode !== 'string' || typeof pathCode !== 'string' || typeof pathDescription !== 'string') {
    throw new TypeError('Append wire core requires fixed facade policy dependencies');
  }

  function fail(suffix, message, code = `${errorPrefix}_${suffix}`) {
    throw new IntegrationContractError(errorCodes[suffix] || code, message);
  }

  return function convertAppendWire({ nativePub, sealSha256, key, normalized, prior, afterVersion }) {
    if (!prior) {
      throw new IntegrationContractError(
        missingCode,
        `${missingCode}: ${ledgerLabel} append requires an existing enrolled ${ledgerLabel} file for ${key}`
      );
    }
    const priorComplete = prior.completeBytes;
    const priorBytes = prior.bytes;
    if (!Buffer.isBuffer(priorComplete) || !Buffer.isBuffer(priorBytes) ||
        typeof prior.rawSize !== 'string' || !/^(0|[1-9]\d*)$/.test(prior.rawSize) ||
        prior.rawSize !== String(priorBytes.length) || priorComplete.length > priorBytes.length ||
        !priorBytes.subarray(0, priorComplete.length).equals(priorComplete) ||
        (priorComplete.length && priorComplete[priorComplete.length - 1] !== 10) ||
        prior.root !== 'N' || prior.path !== normalized) {
      fail('PREDECESSOR_STATE', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} predecessor bytes/complete/EOF/raw-size/last-LF state is inconsistent`);
    }
    const priorEof = priorBytes.subarray(priorComplete.length);
    const lastLf = priorBytes.lastIndexOf(10);
    const expectedPrefixLength = lastLf >= 0 ? lastLf + 1 : 0;
    if (priorComplete.length !== expectedPrefixLength || priorEof.includes(10)) {
      fail('PREDECESSOR_STATE', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} predecessor bytes/complete/EOF/raw-size/last-LF state is inconsistent`);
    }
    if (priorEof.length ? prior.eofHash !== sha256Hex(priorEof) : prior.eofHash !== null) {
      fail('PREDECESSOR_EOF', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} predecessor EOF identity is inconsistent`);
    }
    if (nativePub.root !== 'N' || !pathAllowed(normalized)) {
      fail('APPEND_PATH', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} append is restricted to ${pathDescription}`, pathCode);
    }

    const range = nativePub.sourceRange;
    if (BigInt(range.to) <= BigInt(range.from)) {
      fail('APPEND_REPLAY', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} append must advance the source with no replay or drop`);
    }
    if (prior.rawSize !== range.from) {
      fail('RANGE_PREDECESSOR_MISMATCH', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} range from (${range.from}) does not follow prior size (${prior.rawSize})`);
    }
    if ((range.supersedesEof || null) !== (prior.eofHash || null)) {
      fail('EOF_MISMATCH', `EOF_MISMATCH: ${ledgerLabel} supersession differs from prior EOF identity`);
    }

    const op = nativePub.projectedOperation;
    const completeBuf = decodeFragment(op.completeBytes);
    const eofBuf = decodeFragment(op.eofBytes);
    const prefix = priorComplete;
    const projected = Buffer.concat([completeBuf, eofBuf]);
    if (priorEof.length && !projected.subarray(0, priorEof.length).equals(priorEof)) {
      fail('EOF_PROVENANCE', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} projection does not carry the exact superseded EOF prefix`);
    }
    if (BigInt(range.completedLfOffset) !== BigInt(prefix.length + completeBuf.length)) {
      fail('LF_OFFSET', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} completed LF offset does not match the carried prefix`);
    }
    const newComplete = Buffer.concat([prefix, completeBuf]);
    const newBytes = Buffer.concat([newComplete, eofBuf]);
    if (BigInt(range.to) !== BigInt(newBytes.length)) {
      fail('RAW_SIZE', `${ledgerLabel[0].toUpperCase()}${ledgerLabel.slice(1)} raw size does not match the reconstructed bytes`);
    }

    const completeRelPath = `file-payloads/${sealSha256}/${nativePub.sequence}-complete.bin`;
    const payloads = [{ path: completeRelPath, size: completeBuf.length, sha256: sha256Hex(completeBuf), role: 'complete' }];
    const payloadBuffers = [{ path: completeRelPath, bytes: completeBuf, root: nativePub.root }];
    if (eofBuf.length > 0) {
      const eofRelPath = `file-payloads/${sealSha256}/${nativePub.sequence}-eof.bin`;
      payloads.push({ path: eofRelPath, size: eofBuf.length, sha256: sha256Hex(eofBuf), role: 'eof' });
      payloadBuffers.push({ path: eofRelPath, bytes: eofBuf, root: nativePub.root });
    }

    return {
      operation: 'append',
      category,
      payloads,
      payloadBuffers,
      range,
      media: null,
      nextState: {
        root: 'N',
        path: normalized,
        version: afterVersion,
        completeBytes: newComplete,
        eofHash: eofBuf.length ? sha256Hex(eofBuf) : null,
        rawSize: range.to,
        bytes: newBytes,
        media: null
      }
    };
  };
}

module.exports = { createAppendWireCore };
