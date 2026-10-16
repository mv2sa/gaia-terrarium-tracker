'use strict';

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');
const {
  fakeResponse,
  dummyKey,
  dummyModel,
  validContents
} = require('./helpers/keeper-ai-google-fixture');

describe('Keeper AI Google REST Client - generateContent Core', () => {
  test('requires key and model', async () => {
    const client = createGoogleClient({ fetch: jest.fn() });
    await expect(client.generateContent()).rejects.toThrow('Google API key is required');
    await expect(client.generateContent({ key: '', model: dummyModel, contents: validContents })).rejects.toThrow('Google API key is required');
    await expect(client.generateContent({ key: dummyKey, model: '', contents: validContents })).rejects.toThrow('Model ID is required');
  });

  test('validates contents before outbound', async () => {
    const client = createGoogleClient({ fetch: jest.fn() });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel
    })).rejects.toThrow('Contents array is required and must not be empty.');

    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: []
    })).rejects.toThrow('Contents array is required and must not be empty.');

    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: [{ role: 'user', parts: [] }]
    })).rejects.toThrow('Each content item must contain a non-empty parts array.');

    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: [null]
    })).rejects.toThrow('Each content item must be an object.');
  });

  test('dispatches structured request with store: false, invokes beforeRequest, and returns parsed JSON', async () => {
    const sampleResponseJson = { answer: 'valid answer', evidence_backed_findings: [] };
    const apiResponse = {
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [{ text: JSON.stringify(sampleResponseJson) }]
          },
          modelVersion: '2.5-flash-001'
        }
      ],
      usageMetadata: {
        promptTokenCount: 500,
        candidatesTokenCount: 200,
        thoughtsTokenCount: 50,
        totalTokenCount: 750
      }
    };

    const beforeRequest = jest.fn();
    const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse(apiResponse));

    const client = createGoogleClient({ fetch: mockFetch });
    const result = await client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: { parts: [{ text: 'sys' }] },
      schema: { type: 'object' },
      thinkingConfig: { thinkingLevel: 'LOW' },
      beforeRequest
    });

    expect(beforeRequest).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const requestBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(requestBody.store).toBe(false);
    expect(requestBody.generationConfig.maxOutputTokens).toBe(LIMITS.OUTPUT_TOKENS);
    expect(requestBody.generationConfig.responseFormat.text.mimeType).toBe('APPLICATION_JSON');
    expect(requestBody.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });

    expect(result.parsedJson).toEqual(sampleResponseJson);
    expect(result.modelVersion).toBe('2.5-flash-001');
    expect(result.usageMetadata.promptTokenCount).toBe(500);
    expect(result.usageMetadata.candidatesTokenCount).toBe(200);
    expect(result.usageMetadata.thoughtsTokenCount).toBe(50);
    expect(result.usageMetadata.thinkingTokenCount).toBe(50);
    expect(result.usageMetadata.totalTokenCount).toBe(750);
    expect(result.rawText).toBeUndefined();
  });

  test('rejects if candidates count is not 1', async () => {
    const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 }
    }));

    const client = createGoogleClient({ fetch: mockFetch });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Expected exactly 1 candidate from Google API, received 0.');
  });

  test('rejects non-STOP finishReason and preserves sanitized usageMetadata', async () => {
    const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{}' }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 200, totalTokenCount: 300 }
    }));

    const client = createGoogleClient({ fetch: mockFetch });
    let thrown;
    try {
      await client.generateContent({
        key: dummyKey,
        model: dummyModel,
        contents: validContents
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeDefined();
    expect(thrown.code).toBe(ERROR_CODES.INVALID_RESPONSE);
    expect(thrown.message).toBe('Candidate generation finished with non-STOP finishReason.');
    expect(thrown.finishReason).toBe('MAX_TOKENS');
    expect(thrown.usageMetadata).toEqual({
      promptTokenCount: 100,
      candidatesTokenCount: 200,
      thoughtsTokenCount: 0,
      totalTokenCount: 300,
      thinkingTokenCount: 0
    });
  });

  test('rejects candidate with null content or invalid candidate object', async () => {
    const mockFetch = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [null],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
    }));

    const client = createGoogleClient({ fetch: mockFetch });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Candidate in Google API response is invalid.');
  });

  test('rejects candidate text with invalid JSON or non-object JSON output', async () => {
    const mockFetchInvalid = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not json' }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 }
    }));

    const client1 = createGoogleClient({ fetch: mockFetchInvalid });
    await expect(client1.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Failed to parse candidate text as JSON.');

    const mockFetchArrayJson = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '["array output"]' }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 }
    }));

    const client2 = createGoogleClient({ fetch: mockFetchArrayJson });
    await expect(client2.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Candidate JSON must be a non-null object.');
  });

  test('rejects top-level response that is malformed JSON or not an object', async () => {
    const mockFetchBrokenJson = jest.fn().mockResolvedValueOnce(fakeResponse('broken top-level json'));
    const c1 = createGoogleClient({ fetch: mockFetchBrokenJson });
    await expect(c1.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Malformed JSON response from Google generateContent.');

    const mockFetchArray = jest.fn().mockResolvedValueOnce(fakeResponse(['array top-level']));
    const c2 = createGoogleClient({ fetch: mockFetchArray });
    await expect(c2.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Invalid JSON response object from Google generateContent.');
  });

  test('validates usageMetadata fields strictly', async () => {
    const client = createGoogleClient({ fetch: jest.fn() });

    // Missing usageMetadata
    const mockNoUsage = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }]
    }));
    const c1 = createGoogleClient({ fetch: mockNoUsage });
    await expect(c1.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Missing usageMetadata');

    // Invalid promptTokenCount
    const mockBadPrompt = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }],
      usageMetadata: { promptTokenCount: 'invalid', candidatesTokenCount: 5 }
    }));
    const c2 = createGoogleClient({ fetch: mockBadPrompt });
    await expect(c2.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Invalid promptTokenCount in usageMetadata.');

    // Invalid candidatesTokenCount
    const mockBadCand = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: -1 }
    }));
    const c3 = createGoogleClient({ fetch: mockBadCand });
    await expect(c3.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Invalid candidatesTokenCount in usageMetadata.');

    // Invalid thoughtsTokenCount
    const mockBadThoughts = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: -10 }
    }));
    const c4 = createGoogleClient({ fetch: mockBadThoughts });
    await expect(c4.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Invalid thoughtsTokenCount in usageMetadata.');

    // Inconsistent totalTokenCount
    const mockBadTotal = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 999 }
    }));
    const c5 = createGoogleClient({ fetch: mockBadTotal });
    await expect(c5.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Invalid totalTokenCount in usageMetadata');
  });

  test('handles streaming reader and response size limit', async () => {
    const chunk1 = Buffer.from('hello ');
    const chunk2 = Buffer.from('world');
    let readCount = 0;
    const reader = {
      read: async () => {
        if (readCount === 0) { readCount++; return { done: false, value: chunk1 }; }
        if (readCount === 1) { readCount++; return { done: false, value: chunk2 }; }
        return { done: true, value: undefined };
      },
      cancel: async () => {}
    };

    const mockFetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { getReader: () => reader }
    });

    const client = createGoogleClient({ fetch: mockFetch, maxResponseBytes: 5 });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Response exceeded maximum allowed size.');
  });

  test('handles successful streaming reader with Uint8Array chunk to completion', async () => {
    const validPayload = JSON.stringify({
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: '{"answer":"stream-ok"}' }] }
      }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 }
    });
    const uint8Chunk = new Uint8Array(Buffer.from(validPayload));
    let readCount = 0;
    const reader = {
      read: async () => {
        if (readCount === 0) {
          readCount++;
          return { done: false, value: uint8Chunk };
        }
        return { done: true, value: undefined };
      },
      cancel: async () => {}
    };

    const mockFetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { getReader: () => reader }
    });

    const client = createGoogleClient({ fetch: mockFetch });
    const result = await client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    });

    expect(result.parsedJson.answer).toBe('stream-ok');
  });

  test('handles chunk with length only (byteLength undefined) and non-Uint8Array chunk rejection', async () => {
    // 1. Non-Uint8Array chunk rejected
    const invalidReader = {
      read: async () => ({ done: false, value: 'string-chunk-not-uint8' }),
      cancel: () => Promise.reject(new Error('cancel failed'))
    };
    const mockFetchInvalid = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { getReader: () => invalidReader }
    });

    const client = createGoogleClient({ fetch: mockFetchInvalid });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Invalid chunk received from stream.');

    // 2. Valid Uint8Array chunk with overridden byteLength undefined uses length
    const chunk = new Uint8Array([1, 2, 3, 4, 5, 6]);
    Object.defineProperty(chunk, 'byteLength', { value: undefined });
    const readerWithLength = {
      read: async () => ({ done: false, value: chunk }),
      cancel: async () => {}
    };
    const mockFetchLength = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: { getReader: () => readerWithLength }
    });
    const client2 = createGoogleClient({ fetch: mockFetchLength, maxResponseBytes: 5 });
    await expect(client2.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Response exceeded maximum allowed size.');
  });

  test('handles Content-Length header exceeding maxResponseBytes before reading stream', async () => {
    const reader = { cancel: jest.fn().mockResolvedValue() };
    const mockFetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-length' ? '10000000' : null)
      },
      body: { getReader: () => reader }
    });

    const client = createGoogleClient({ fetch: mockFetch, maxResponseBytes: 1000 });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Response exceeded maximum allowed size.');
    expect(reader.cancel).toHaveBeenCalled();
  });

  test('handles non-streaming body exceeding maxResponseBytes when Content-Length within cap but UTF8 bytes exceed', async () => {
    const mockFetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-length' ? '5' : null)
      },
      body: null,
      text: async () => '1234567890'
    });

    const client = createGoogleClient({ fetch: mockFetch, maxResponseBytes: 5 });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Response exceeded maximum allowed size.');
  });

  test('handles empty or whitespace response body', async () => {
    const mockFetchEmpty = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-length' ? '3' : null)
      },
      body: null,
      text: async () => '   '
    });

    const client = createGoogleClient({ fetch: mockFetchEmpty });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Empty response received from Google API.');
  });

  test('handles unreadable response body (neither reader nor text function)', async () => {
    const mockFetchUnreadable = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: null
    });

    const client = createGoogleClient({ fetch: mockFetchUnreadable });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Response body is not readable.');
  });

  test('handles non-object response from fetch', async () => {
    const mockFetchNull = jest.fn().mockResolvedValueOnce(null);
    const client = createGoogleClient({ fetch: mockFetchNull });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Invalid response from Google API.');
  });

  test('handles fetch throwing AbortError directly', async () => {
    const abortError = new Error('Aborted');
    abortError.name = 'AbortError';
    const mockFetchAbort = jest.fn().mockRejectedValueOnce(abortError);
    const client = createGoogleClient({ fetch: mockFetchAbort });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Google API request aborted.');
  });

  test('handles fetch timeout when fetch call itself is aborted by timer', async () => {
    const mockFetch = jest.fn().mockImplementation((url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }));

    const client = createGoogleClient({ fetch: mockFetch, timeoutMs: 15 });
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents
    })).rejects.toThrow('Google API request timed out.');
  });

  test('handles already aborted caller signal before outbound fetch', async () => {
    const controller = new AbortController();
    controller.abort();

    const mockFetch = jest.fn();
    const client = createGoogleClient({ fetch: mockFetch });

    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      signal: controller.signal
    })).rejects.toThrow('Google API request aborted.');

    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('extracts top-level modelVersion, candidate modelVersion, or null', async () => {
    const makePayload = (topVersion, candidateVersion) => ({
      ...(topVersion ? { modelVersion: topVersion } : {}),
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: '{"answer":"ok"}' }] },
        ...(candidateVersion ? { modelVersion: candidateVersion } : {})
      }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
    });

    // Top-level version
    const c1 = createGoogleClient({
      fetch: jest.fn().mockResolvedValueOnce(fakeResponse(makePayload('top-v1', null)))
    });
    const res1 = await c1.generateContent({ key: dummyKey, model: dummyModel, contents: validContents });
    expect(res1.modelVersion).toBe('top-v1');

    // Candidate version
    const c2 = createGoogleClient({
      fetch: jest.fn().mockResolvedValueOnce(fakeResponse(makePayload(null, 'cand-v2')))
    });
    const res2 = await c2.generateContent({ key: dummyKey, model: dummyModel, contents: validContents });
    expect(res2.modelVersion).toBe('cand-v2');

    // Neither version provided => null (no invented 1.0)
    const c3 = createGoogleClient({
      fetch: jest.fn().mockResolvedValueOnce(fakeResponse(makePayload(null, null)))
    });
    const res3 = await c3.generateContent({ key: dummyKey, model: dummyModel, contents: validContents });
    expect(res3.modelVersion).toBeNull();
  });
});
