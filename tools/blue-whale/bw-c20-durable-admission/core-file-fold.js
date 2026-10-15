'use strict';

const { validateAuthorityDocument, AUTHORITY_FORMAT, AUTHORITY_VERSION } = require('../../../lib/keeper-continuity-schema');
const { normalizeAndAssertPath } = require('./file-path-security');
const { assertNotSecretPath } = require('./file-admission');
const { canonicalJson, sha256Hex } = require('./contracts');
const { parseStrict } = require('./core-artifacts');
const { isCareLedgerPath } = require('./pilot-care-policy');

function foldFiles({ artifacts, publications, allowWeightPreference = false }) {
  const files = new Map();
  const continuity = new Map();
  const seenOperations = new Set();
  for (const pub of publications) {
    if (!['N', 'T', 'R'].includes(pub.root) || !['append', 'replace', 'delete'].includes(pub.operation)) throw new Error('Unknown file publication root or operation');
    if (!pub.operationId || seenOperations.has(pub.operationId)) throw new Error('Conflicting file operation replay');
    seenOperations.add(pub.operationId);
    const relative = normalizeAndAssertPath(pub.path);
    assertNotSecretPath(relative);
    const key = `${pub.root}:${relative}`;
    const prior = files.get(key);
    if (String(pub.beforeVersion) !== (prior?.version || '0') || typeof pub.afterVersion !== 'string' || !pub.afterVersion) throw new Error('File source basis version is missing or conflicting');
    if (!Array.isArray(pub.payloads)) throw new Error('Publication payload inventory is missing');
    const payloads = pub.payloads.map(payload => {
      const bytes = artifacts.get(pub.root === 'T' ? 'media' : 'app', payload.path);
      if (bytes.length !== payload.size || sha256Hex(bytes) !== payload.sha256) throw new Error('Publication fragment digest/size differs');
      return { ...payload, bytes };
    });
    if (pub.operation === 'delete') {
      if (!prior || payloads.length) throw new Error('Invalid file removal predecessor or payload');
      files.delete(key);
      continue;
    }
    if (pub.category === 'continuity') {
      if (relative !== 'keeper-continuity/events.json' || pub.root !== 'N' || payloads.length !== 1 || payloads[0].role !== 'events') throw new Error('Invalid continuity artifact scope');
      const events = parseStrict(payloads[0].bytes);
      if (!Array.isArray(events)) throw new Error('Continuity delta is not an event array');
      for (const event of events) {
        const existing = continuity.get(event.event_id);
        if (existing && canonicalJson(existing) !== canonicalJson(event)) throw new Error('Conflicting continuity event identity');
        continuity.set(event.event_id, event);
      }
      const document = { format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION,
        events: [...continuity.values()].sort((a, b) => a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0) };
      validateAuthorityDocument(document);
      if (!pub.continuity_encoding || ![null, 2].includes(pub.continuity_encoding.indent) || typeof pub.continuity_encoding.newline !== 'boolean') throw new Error('Continuity serialization basis is missing');
      const bytes = Buffer.from(JSON.stringify(document, null, pub.continuity_encoding.indent) + (pub.continuity_encoding.newline ? '\n' : ''));
      files.set(key, { root: pub.root, path: relative, version: pub.afterVersion, bytes, media: null });
      continue;
    }
    if (['obs', 'observations', 'care'].includes(pub.category)) {
      if (!pub.range || !/^(0|[1-9]\d*)$/.test(pub.range.from) || !/^(0|[1-9]\d*)$/.test(pub.range.to) ||
          BigInt(pub.range.to) < BigInt(pub.range.from) || !/^(0|[1-9]\d*)$/.test(pub.range.completedLfOffset) ||
          BigInt(pub.range.completedLfOffset) > BigInt(pub.range.to)) throw new Error('Invalid JSONL source range');
      if (pub.seed ? prior || pub.range.from !== '0' : !prior || prior.rawSize !== pub.range.from) throw new Error('JSONL source range does not follow its exact predecessor');
      if ((pub.range.supersedesEof || null) !== (prior?.eofHash || null)) throw new Error('EOF supersession differs from the exact previous EOF identity');
      const complete = payloads.filter(payload => payload.role === 'complete');
      const eof = payloads.filter(payload => payload.role === 'eof');
      if (complete.length !== 1 || eof.length > 1 || complete.length + eof.length !== payloads.length) throw new Error('Invalid completed/EOF fragment layout');
      const prefix = prior?.completeBytes || Buffer.alloc(0);
      if (pub.category === 'care') {
        // Care is raw byte identity restricted to the notes-root care ledgers; a
        // care-category publication on any other root or path is misuse.
        if (pub.root !== 'N' || !isCareLedgerPath(relative)) throw new Error('Invalid care artifact path or root');
        // Care is raw byte identity with an explicit completed/EOF split. The
        // completed fragment ends at an LF, the EOF fragment carries no LF, the
        // completed LF offset equals the carried prefix length, the raw size equals
        // the reconstructed bytes, and the exact superseded EOF bytes are carried
        // as the projection prefix (a publication cannot replace them arbitrarily).
        const completeBytes = complete[0].bytes;
        const eofBytes = eof[0]?.bytes || Buffer.alloc(0);
        if (completeBytes.length && completeBytes[completeBytes.length - 1] !== 10) throw new Error('Care completed fragment does not end at an LF');
        if (eofBytes.includes(10)) throw new Error('Care EOF fragment contains an LF');
        if (BigInt(pub.range.completedLfOffset) !== BigInt(prefix.length + completeBytes.length)) throw new Error('Care completed LF offset does not match the carried prefix');
        const carried = Buffer.concat([prefix, completeBytes, eofBytes]);
        if (BigInt(pub.range.to) !== BigInt(carried.length)) throw new Error('Care raw size does not match the reconstructed bytes');
        const priorEof = prior ? (prior.bytes || Buffer.alloc(0)).subarray(prefix.length) : Buffer.alloc(0);
        if (priorEof.length) {
          if (sha256Hex(priorEof) !== (prior.eofHash || null)) throw new Error('Care predecessor EOF identity is inconsistent');
          if (!Buffer.concat([completeBytes, eofBytes]).subarray(0, priorEof.length).equals(priorEof)) throw new Error('Care projection does not carry the exact superseded EOF prefix');
        }
        files.set(key, { root: pub.root, path: relative, version: pub.afterVersion,
          completeBytes: Buffer.concat([prefix, completeBytes]), eofHash: eof[0]?.sha256 || null,
          rawSize: pub.range.to, bytes: carried, media: null });
        continue;
      }
      const completeBytes = Buffer.concat([prefix, complete[0].bytes]);
      const eofBytes = eof[0]?.bytes || Buffer.alloc(0);
      files.set(key, { root: pub.root, path: relative, version: pub.afterVersion, completeBytes,
        eofHash: eof[0]?.sha256 || null, rawSize: pub.range.to, bytes: Buffer.concat([completeBytes, eofBytes]), media: null });
      continue;
    }
    if (pub.category === 'care_preference') {
      const transition = pub.preferenceTransition;
      if (pub.seed === true) {
        if (pub.root !== 'N' || !/^([A-Za-z0-9_-]+)\/care\/resident-length-preferences\.json$/.test(relative) ||
            pub.operation !== 'replace' || prior || pub.beforeVersion !== '0' || pub.afterVersion !== '1' ||
            !Array.isArray(pub.payloads) || pub.payloads.length !== 1 || pub.payloads[0].role !== 'postimage' ||
            transition !== undefined || (pub.range !== undefined && pub.range !== null) ||
            (pub.media !== undefined && pub.media !== null)) {
          throw new Error('Invalid care preference full-version seed');
        }
        const bytes = payloads[0].bytes;
        try { require('./pilot-length-preference-policy').assertNativePreferenceBytes(bytes); }
        catch (error) { throw new Error(`Invalid native care preference seed: ${error.message}`); }
        files.set(key, { root: 'N', path: relative, version: '1', preferenceVersion: '1',
          rawSize: String(bytes.length), bytes: Buffer.from(bytes), media: null });
        continue;
      }
      const fields = transition && typeof transition === 'object' ? Object.keys(transition).sort() : [];
      if (pub.root !== 'N' || !/^([A-Za-z0-9_-]+)\/care\/resident-length-preferences\.json$/.test(relative) ||
          pub.operation !== 'replace' || !prior || !Array.isArray(pub.payloads) || pub.payloads.length !== 1 ||
          pub.payloads[0].role !== 'postimage' || fields.join(',') !== 'fromVersion,toVersion' ||
          !/^[1-9][0-9]*$/.test(transition.fromVersion || '') || !/^[1-9][0-9]*$/.test(transition.toVersion || '') ||
          transition.fromVersion !== prior.preferenceVersion ||
          BigInt(transition.toVersion) !== BigInt(transition.fromVersion) + 1n ||
          (pub.range !== undefined && pub.range !== null) || (pub.media !== undefined && pub.media !== null)) {
        throw new Error('Invalid care preference full-version transition');
      }
      const bytes = payloads[0].bytes;
      try { require('./pilot-length-preference-policy').assertNativePreferenceBytes(bytes); }
      catch (error) { throw new Error(`Invalid native care preference postimage: ${error.message}`); }
      files.set(key, { root: 'N', path: relative, version: pub.afterVersion,
        preferenceVersion: transition.toVersion, rawSize: String(bytes.length), bytes: Buffer.from(bytes), media: null });
      continue;
    }
    if (pub.category === 'care_weight_unit_preference') {
      if (!allowWeightPreference) throw new Error('Weight preference decoding requires the explicit v11 reader');
      const transition = pub.preferenceTransition;
      if (pub.seed === true) {
        if (pub.root !== 'N' || !/^([A-Za-z0-9_-]+)\/care\/resident-weight-preferences\.json$/.test(relative) ||
            pub.operation !== 'replace' || prior || pub.beforeVersion !== '0' || pub.afterVersion !== '1' ||
            !Array.isArray(pub.payloads) || pub.payloads.length !== 1 || pub.payloads[0].role !== 'postimage' ||
            transition !== undefined || (pub.range !== undefined && pub.range !== null) || (pub.media !== undefined && pub.media !== null)) {
          throw new Error('Invalid weight preference full-version seed');
        }
        const bytes = payloads[0].bytes;
        try { require('./pilot-weight-preference-policy').assertNativeWeightPreferenceBytes(bytes); }
        catch (error) { throw new Error(`Invalid native weight preference seed: ${error.message}`); }
        files.set(key, { root: 'N', path: relative, version: '1', preferenceVersion: '1',
          rawSize: String(bytes.length), bytes: Buffer.from(bytes), media: null });
        continue;
      }
      const fields = transition && typeof transition === 'object' ? Object.keys(transition).sort() : [];
      if (pub.root !== 'N' || !/^([A-Za-z0-9_-]+)\/care\/resident-weight-preferences\.json$/.test(relative) ||
          pub.operation !== 'replace' || !prior || !Array.isArray(pub.payloads) || pub.payloads.length !== 1 ||
          pub.payloads[0].role !== 'postimage' || fields.join(',') !== 'fromVersion,toVersion' ||
          !/^[1-9][0-9]*$/.test(transition.fromVersion || '') || !/^[1-9][0-9]*$/.test(transition.toVersion || '') ||
          transition.fromVersion !== prior.preferenceVersion || BigInt(transition.toVersion) !== BigInt(transition.fromVersion) + 1n ||
          (pub.range !== undefined && pub.range !== null) || (pub.media !== undefined && pub.media !== null)) {
        throw new Error('Invalid weight preference full-version transition');
      }
      const bytes = payloads[0].bytes;
      try { require('./pilot-weight-preference-policy').assertNativeWeightPreferenceBytes(bytes); }
      catch (error) { throw new Error(`Invalid native weight preference postimage: ${error.message}`); }
      files.set(key, { root: 'N', path: relative, version: pub.afterVersion,
        preferenceVersion: transition.toVersion, rawSize: String(bytes.length), bytes: Buffer.from(bytes), media: null });
      continue;
    }
    if (pub.operation !== 'replace' || payloads.length !== 1 || payloads[0].role !== 'postimage') throw new Error('Invalid exact file postimage');
    if (pub.root === 'T' && (!pub.media || !Number.isFinite(pub.media.mtimeMs) || !pub.media.ownerTerrarium)) throw new Error('Media timestamp or ownership is missing');
    files.set(key, { root: pub.root, path: relative, version: pub.afterVersion, bytes: payloads[0].bytes, media: pub.media });
  }
  return files;
}

module.exports = { foldFiles };
