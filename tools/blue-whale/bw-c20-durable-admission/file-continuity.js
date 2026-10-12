'use strict';

const { canonicalJson } = require('./contracts');
const { BlockedStateError } = require('./file-errors');
const { validateAuthorityDocument } = require('../../../lib/keeper-continuity-schema');

/**
 * Detects whether contentBuf matches standard JSON serialization for the continuity authority document
 * across compact and 2-space pretty printing, with or without a trailing LF.
 *
 * @param {Buffer} contentBuf
 * @param {object} document
 * @returns {{ indent: null | 2, newline: boolean } | null}
 */
function detectContinuityEncoding(contentBuf, document) {
  for (const indent of [null, 2]) {
    for (const newline of [false, true]) {
      const candidate = Buffer.from(JSON.stringify(document, null, indent) + (newline ? '\n' : ''));
      if (contentBuf.equals(candidate)) {
        return { indent, newline };
      }
    }
  }
  return null;
}

/**
 * Projects a replace operation for keeper continuity authority document:
 * validates document structure, checks history continuity against prior events,
 * detects serialization encoding, and computes the event delta.
 *
 * @param {object} params
 * @param {Buffer} params.contentBuf
 * @param {Array<object>} [params.priorEvents]
 * @returns {{ document: object, continuityEncoding: { indent: null | 2, newline: boolean }, nextState: object, deltaBytes: Buffer }}
 */
function continuityReplaceProjection({ contentBuf, priorEvents = [] }) {
  const document = JSON.parse(contentBuf.toString('utf8'));
  validateAuthorityDocument(document);

  const continuityEncoding = detectContinuityEncoding(contentBuf, document);
  if (!continuityEncoding) {
    throw new BlockedStateError('Unsupported continuity serialization requires explicit resynchronization');
  }

  for (const prior of priorEvents) {
    const matched = document.events.some(
      event => event.event_id === prior.event_id && canonicalJson(event) === canonicalJson(prior)
    );
    if (!matched) {
      throw new BlockedStateError('Continuity history was removed or conflicted');
    }
  }

  const known = new Set(priorEvents.map(event => event.event_id));
  const deltaEvents = document.events.filter(event => !known.has(event.event_id));
  const deltaBytes = Buffer.from(JSON.stringify(deltaEvents));
  const nextState = {
    category: 'continuity',
    events: document.events,
    rawCarry: Buffer.alloc(0)
  };

  return {
    document,
    continuityEncoding,
    nextState,
    deltaBytes
  };
}

module.exports = {
  detectContinuityEncoding,
  continuityReplaceProjection
};
