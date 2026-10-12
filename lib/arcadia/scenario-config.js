'use strict';

// Retained writable preferences only. Uploads never enqueue analysis or scoring.

function buildConfig() {
  return {
    temperatureUnit: 'c',
    demo: true
  };
}

module.exports = { buildConfig };
