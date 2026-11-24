'use strict';

// Retirement is intentionally read-only in production. The v1 archive reader
// lives in source-supervision-retirement-view.js and remains available there.
const unavailable = () => {
  throw new Error('Source supervision retirement unavailable.');
};

module.exports = {
  planSourceSupervisionRetirement: unavailable,
  retireSourceSupervision: unavailable
};
