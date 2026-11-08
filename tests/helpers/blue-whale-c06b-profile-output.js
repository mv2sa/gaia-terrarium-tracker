'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CLASSES = ['MaxListenersExceededWarning', 'TimeoutOverflowWarning', 'UnhandledPromiseRejection',
  'ERR_UNHANDLED_REJECTION', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED',
  'ERR_INVALID_STATE', 'ERR_OUT_OF_RANGE', 'RangeError', 'TypeError', 'ENOSPC', 'EMFILE',
  'EIO', 'JavaScript heap out of memory', 'Allocation failed', 'superagent request was sent twice',
  'double callback bug', 'Closing file descriptor', 'garbage collection', 'DeprecationWarning', 'ExperimentalWarning'];

// Diagnostic observer only: the unchanged supervisor still rejects and stops
// every worker that emits stdout/stderr. Never persist raw messages or frames.
function observeUnexpectedWorkerOutput(child, reportDirectory, caseId) {
  let text = '', bytes = 0, records = 0;
  for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => {
    if (records >= 3) return;
    records += 1;
    try {
      bytes += chunk.length;
      text = (text + chunk.toString('utf8')).slice(0, 4096);
      const diagnostic = { caseId, stream, observedBytes: bytes, rawTextPersisted: false,
        classes: CLASSES.filter(name => text.includes(name)),
        abortListenerWarning: /MaxListenersExceededWarning[\s\S]*abort listeners/.test(text),
        listenerCount: /(?:detected\.|detected:)\s*(\d+)\s+abort listeners/.exec(text)?.[1] || null };
      const file = path.join(reportDirectory, `c06b-output-${crypto.randomBytes(8).toString('hex')}.json`);
      fs.writeFileSync(file, JSON.stringify(diagnostic, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (_) {
      // Diagnostic failure must never prevent the next listener from rejecting
      // the original output and stopping its owned worker group.
    }
  });
}

module.exports = { observeUnexpectedWorkerOutput };
