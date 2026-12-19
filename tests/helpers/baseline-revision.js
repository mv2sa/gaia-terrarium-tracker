'use strict';

// Read the wire revision: a legacy GET can project defaults absent from the stored document.
async function baselineRevision(client, url = '/api/baseline', headers = {}) {
  const read = await client.get(url).set(headers).expect(200);
  const revision = read.headers['x-baseline-revision'];
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  return revision;
}

module.exports = { baselineRevision };
