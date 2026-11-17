'use strict';

function makeMockResponse(data, status = 200) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return new Response(text, {
    status,
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text, 'utf8'))
    }
  });
}

function createCareGenerateResponse({
  text = 'Bearded dragon basking care: Maintain 38-40°C basking surface with 12% UVB.',
  renderedContent = '<div class="chips"><a href="https://www.google.com/search?q=bearded+dragon+care" target="_blank">bearded dragon care</a></div>',
  chunks = [
    { web: { uri: 'https://veterinarypartner.vin.com/doc/?id=4952878', title: 'Bearded Dragon Guidelines' } }
  ],
  toolPromptTokens = 40,
  candidatesTokens = 350,
  thoughtsTokens = 120,
  promptTokens = 100
} = {}) {
  const textBuf = Buffer.from(text, 'utf8');
  return {
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          parts: [{ text }]
        },
        groundingMetadata: {
          searchEntryPoint: { renderedContent },
          groundingChunks: chunks,
          groundingSupports: [
            {
              groundingChunkIndices: [0],
              segment: {
                partIndex: 0,
                startIndex: 0,
                endIndex: textBuf.length,
                text
              }
            }
          ]
        }
      }
    ],
    usageMetadata: {
      promptTokenCount: promptTokens,
      toolUsePromptTokenCount: toolPromptTokens,
      thoughtsTokenCount: thoughtsTokens,
      candidatesTokenCount: candidatesTokens,
      totalTokenCount: promptTokens + toolPromptTokens + thoughtsTokens + candidatesTokens
    },
    modelVersion: 'gemini-4-flash-preview'
  };
}

module.exports = {
  makeMockResponse,
  createCareGenerateResponse
};
