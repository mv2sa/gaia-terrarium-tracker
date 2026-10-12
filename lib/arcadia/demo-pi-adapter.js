'use strict';

// Wraps a real (live-capable) Pi HTTP client so any request scoped to a demo terrarium is
// answered from the deterministic fixture-backed demo Pi client instead of ever reaching the
// live Pi. Every reachable `piClient.getJson(...)` call site in this codebase embeds a
// `terrarium=<id>` query parameter identifying which terrarium the reading is for (see
// routes/sensors.js and lib/services/sensors.js), so that parameter is the single signal used
// here to route a request to the demo fixture path instead of the network.
//
// Non-demo requests are passed straight through to the real client, completely unmodified --
// this module never changes behavior for a live terrarium.
const { isDemoTerrariumId, createDemoPiClientOptions } = require('../demo-mode');
const { createPiClient } = require('../pi-fetch');

function extractTerrariumIdFromPiPath(piPath) {
  const match = /(?:^|[?&])terrarium=([^&]+)/.exec(String(piPath || ''));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch (_err) {
    return match[1];
  }
}

// Mutates `realPiClient.getJson` in place (the object stays the same reference; only the method
// is swapped) so every existing consumer that already holds a reference to the client picks up
// demo routing for free, with zero changes to those consumer files. Returns the same object for
// convenience at the call site.
function wrapPiClientForDemo(realPiClient, {
  isDemoId = isDemoTerrariumId,
  demoPiClient = createPiClient(createDemoPiClientOptions())
} = {}) {
  const realGetJson = realPiClient.getJson.bind(realPiClient);
  realPiClient.getJson = (piPath, requestOptions = {}) => {
    const terrariumId = extractTerrariumIdFromPiPath(piPath) || requestOptions.terrariumId;
    if (isDemoId(terrariumId)) return demoPiClient.getJson(piPath, requestOptions);
    return realGetJson(piPath, requestOptions);
  };
  return realPiClient;
}

module.exports = { wrapPiClientForDemo, extractTerrariumIdFromPiPath };
