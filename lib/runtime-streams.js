'use strict';

const path = require('path');

// A source closes independently of its HTTP consumer. Disconnect only requests
// destruction; ownership is released by the source's actual close callback.
function pipeRuntimeStream(source, res, onError) {
  return new Promise(resolve => {
    source.once('close', resolve);
    source.once('error', () => source.destroy());
    res.once('close', () => source.destroy());
    try { source.pipe(res); }
    catch (error) { onError(error); source.destroy(); }
  });
}

function sendRuntimeFile(res, filePath) {
  return new Promise(resolve => {
    res.sendFile(path.basename(filePath), { root: path.dirname(filePath) }, error => {
      if (error && !res.destroyed) {
        if (res.headersSent) res.destroy();
        else res.status(error.statusCode || 500).end();
      }
      resolve();
    });
  });
}

module.exports = { pipeRuntimeStream, sendRuntimeFile };
