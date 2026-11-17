'use strict';

function createSampleCareResponse({
  text = 'Bearded dragons thrive at 38°C basking temperature 🦎 with adequate UV lighting.',
  renderedContent = '<div class="google-search-suggestions"><a href="https://www.google.com/search?q=bearded+dragon+care" target="_blank">bearded dragon care guides</a></div>',
  chunks = [
    { web: { uri: 'https://veterinarypartner.vin.com/doc/?id=4952878', title: 'Bearded Dragon Care' } }
  ],
  supports = null,
  finishReason = 'STOP',
  modelVersion = 'gemini-4-flash-preview',
  usageMetadata = {
    promptTokenCount: 150,
    toolUsePromptTokenCount: 50,
    thoughtsTokenCount: 300,
    candidatesTokenCount: 2200,
    totalTokenCount: 2700
  }
} = {}) {
  const textBuf = Buffer.from(text, 'utf8');

  const defaultSupports = [
    {
      groundingChunkIndices: [0],
      segment: {
        partIndex: 0,
        startIndex: 0,
        endIndex: textBuf.length,
        text
      }
    }
  ];

  return {
    candidates: [
      {
        finishReason,
        content: {
          parts: [{ text }]
        },
        groundingMetadata: {
          searchEntryPoint: {
            renderedContent
          },
          groundingChunks: chunks,
          groundingSupports: supports !== null ? supports : defaultSupports
        }
      }
    ],
    usageMetadata,
    modelVersion
  };
}

module.exports = {
  createSampleCareResponse
};
