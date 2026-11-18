'use strict';

const crypto = require('crypto');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function sourceRequestIdentity({ kind, pin, number, method, destination, title, body, requestId }) {
  const pinnedIdentity = Object.fromEntries(['repo', 'head', 'tree', 'branch', 'base', 'baseOid']
    .map(key => [key, pin[key]]));
  return hash(JSON.stringify({ kind, pin: pinnedIdentity, number, method, destination,
    titleHash: title === undefined ? null : hash(title), bodyHash: body === undefined ? null : hash(body),
    requestId: requestId || null }));
}

module.exports = { sourceRequestIdentity };
