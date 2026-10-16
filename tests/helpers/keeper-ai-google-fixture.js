'use strict';

function fakeResponse(data, { status = 200, headers = {} } = {}) {
  const bodyText = typeof data === 'string' ? data : JSON.stringify(data);
  return new Response(bodyText, {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    }
  });
}

const dummyKey = 'AIzaSyD-dummy-test-key-1234567890';
const dummyModel = 'gemini-2.5-flash';
const validContents = [{ role: 'user', parts: [{ text: 'Synthesize enclosure target.' }] }];
const sampleContents = [{ role: 'user', parts: [{ text: 'Synthesize enclosure climate.' }] }];
const sampleSystemInstruction = { parts: [{ text: 'You are an enclosure keeper assistant.' }] };

module.exports = {
  fakeResponse,
  dummyKey,
  dummyModel,
  validContents,
  sampleContents,
  sampleSystemInstruction
};
