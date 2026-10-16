'use strict';

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const {
  fakeResponse,
  dummyKey,
  dummyModel,
  validContents
} = require('./helpers/keeper-ai-google-fixture');

describe('Keeper AI Google REST Client - Validation and Branch Permutations', () => {
  test('exercises remaining branch permutations across helpers and requests', async () => {
    // 1. safeCancel with sync non-promise / sync throw / non-func
    const mockFetchCheck = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-length' ? '10' : null)
      },
      body: {
        getReader: () => {
          let step = 0;
          return {
            read: async () => {
              if (step === 0) {
                step++;
                return { done: false, value: null };
              }
              if (step === 1) {
                step++;
                return { done: false, value: Buffer.from(JSON.stringify({
                  candidates: [{
                    finishReason: null,
                    content: null
                  }],
                  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, thoughtsTokenCount: null }
                })) };
              }
              return { done: true, value: undefined };
            },
            cancel: () => undefined
          };
        }
      }
    });

    const client = createGoogleClient({ fetch: mockFetchCheck });
    let thrown;
    try {
      await client.generateContent({
        key: dummyKey,
        model: `models/${dummyModel}`,
        contents: validContents,
        systemInstruction: 'Enclosure assistant'
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown.message).toBe('Candidate generation finished with non-STOP finishReason.');
    expect(thrown.finishReason).toBe('UNKNOWN');
    expect(thrown.usageMetadata.totalTokenCount).toBe(2);

    // 2. candidate.content is object without parts
    const mockFetchContentNoParts = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: {} }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
    }));
    const cContentNoParts = createGoogleClient({ fetch: mockFetchContentNoParts });
    await expect(cContentNoParts.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Expected exactly 1 text part in candidate, received 0.');

    // 3. generateContent with candidates missing
    const mockFetchNoCandidates = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: null,
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
    }));
    const c3 = createGoogleClient({ fetch: mockFetchNoCandidates });
    await expect(c3.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Expected exactly 1 candidate from Google API, received 0.');

    // 4. listModels with empty catalog object (data.models undefined), name non-string, supportedGenerationMethods non-array,
    // and duplicate models where existing already has version and thinking
    const pageWithBranchVariations = {
      models: [
        { name: 123 },
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: null, inputTokenLimit: 20000, outputTokenLimit: 4000 },
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 4000, version: 'v1', thinking: true },
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 4000, version: 'v2', thinking: false }
      ]
    };
    const mockFetchBranches = jest.fn().mockResolvedValueOnce(fakeResponse(pageWithBranchVariations));
    const c4 = createGoogleClient({ fetch: mockFetchBranches });
    const res4 = await c4.listModels(dummyKey);
    expect(res4.models[0].version).toBe('v1');
    expect(res4.models[0].thinking).toBe(true);

    // 5. listModels with data.models missing
    const mockFetchNoModels = jest.fn().mockResolvedValueOnce(fakeResponse({}));
    const c5 = createGoogleClient({ fetch: mockFetchNoModels });
    const res5 = await c5.listModels(dummyKey);
    expect(res5.models).toEqual([]);

    // 6. usageMetadata.totalTokenCount is not a safe integer
    const mockFetchBadTotalType = jest.fn().mockResolvedValueOnce(fakeResponse({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: '2' }
    }));
    const c6 = createGoogleClient({ fetch: mockFetchBadTotalType });
    await expect(c6.generateContent({ key: dummyKey, model: dummyModel, contents: validContents }))
      .rejects.toThrow('Invalid totalTokenCount in usageMetadata');

    // 7. safeCancel with reader.cancel throwing synchronously, and reader.cancel not a function
    const readerSyncThrow = {
      cancel: () => { throw new Error('sync throw'); },
      read: async () => ({ done: true, value: undefined })
    };
    const mockFetchSyncThrow = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 500,
      body: { getReader: () => readerSyncThrow }
    });
    const c7 = createGoogleClient({ fetch: mockFetchSyncThrow });
    await expect(c7.listModels(dummyKey)).rejects.toThrow('Google API models listing failed (500).');

    const mockFetchNotFunc = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 500,
      body: { getReader: () => ({ cancel: 'not a function' }) }
    });
    const c8 = createGoogleClient({ fetch: mockFetchNotFunc });
    await expect(c8.listModels(dummyKey)).rejects.toThrow('Google API models listing failed (500).');
  });

  test('validates thinkingConfig variations and rejections', async () => {
    const client = createGoogleClient({ fetch: jest.fn() });

    // Invalid string thinkingLevel
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: 'ULTRA'
    })).rejects.toThrow('Invalid thinkingLevel "ULTRA"');

    // Mixed thinkingLevel and thinkingBudget
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: { thinkingLevel: 'LOW', thinkingBudget: 100 }
    })).rejects.toThrow('cannot mix thinkingLevel and thinkingBudget');

    // thinkingLevel with extra properties
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: { thinkingLevel: 'LOW', extra: true }
    })).rejects.toThrow('thinkingLevel must be LOW, MEDIUM, HIGH, or MINIMAL with no additional fields');

    // thinkingBudget with extra properties
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: { thinkingBudget: 50, extra: true }
    })).rejects.toThrow('thinkingBudget must be a non-negative safe integer with no additional fields');

    // thinkingBudget negative or non-integer
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: { thinkingBudget: -5 }
    })).rejects.toThrow('thinkingBudget must be a non-negative safe integer');

    // Invalid thinkingConfig type
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: 12345
    })).rejects.toThrow('Invalid thinkingConfig configuration.');

    // thinkingConfig object without level or budget
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: { other: 123 }
    })).rejects.toThrow('Invalid thinkingConfig configuration.');

    // Valid numeric thinkingBudget
    let capturedBody;
    const mockFetch = jest.fn().mockImplementationOnce(async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return fakeResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"answer":"budget-ok"}' }] } }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
      });
    });
    const cBudget = createGoogleClient({ fetch: mockFetch });
    const resBudget = await cBudget.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      thinkingConfig: { thinkingBudget: 50 }
    });
    expect(capturedBody.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 50 });
    expect(resBudget.parsedJson.answer).toBe('budget-ok');
  });

  test('validates systemInstruction and schema variations', async () => {
    const client = createGoogleClient({ fetch: jest.fn() });

    // Non-object schema
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      schema: 'not-an-object'
    })).rejects.toThrow('Schema must be a valid JSON Schema object.');

    // Invalid systemInstruction type
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: 123
    })).rejects.toThrow('Invalid systemInstruction configuration.');

    // systemInstruction object with unknown properties
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: { text: 'ok', unknown: 'bad' }
    })).rejects.toThrow('Unknown property "unknown" in systemInstruction.');

    // systemInstruction parts with unexpected properties
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: { parts: [{ text: 'ok', extra: true }] }
    })).rejects.toThrow('Unexpected property "extra" in systemInstruction part.');

    // systemInstruction parts with invalid part
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: { parts: [null] }
    })).rejects.toThrow('Each systemInstruction part must contain non-empty text.');

    // systemInstruction object with parts and extra key
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: { parts: [{ text: 'ok' }], extra: true }
    })).rejects.toThrow('Unknown property "extra" in systemInstruction.');

    // systemInstruction string empty
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: ''
    })).rejects.toThrow('SystemInstruction text must not be empty.');

    // systemInstruction object with empty parts array
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      systemInstruction: { parts: [] }
    })).rejects.toThrow('Invalid systemInstruction configuration.');

    // content item with unknown property
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: [{ role: 'user', parts: [{ text: 'hi' }], extra: true }]
    })).rejects.toThrow('Unknown property "extra" in content item.');

    // part in item.parts is not an object
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: [{ role: 'user', parts: ['not-an-object'] }]
    })).rejects.toThrow('Each part must be an object.');

    // part in item.parts has empty text
    await expect(client.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: [{ role: 'user', parts: [{ text: '' }] }]
    })).rejects.toThrow('Each part must contain non-empty plain text.');
  });

  test('validates abort handling before and during beforeRequest across client methods', async () => {
    // 1. listModels called with already aborted signal
    const preAborted = new AbortController();
    preAborted.abort();
    const client = createGoogleClient({ fetch: jest.fn() });
    await expect(client.listModels(dummyKey, { signal: preAborted.signal }))
      .rejects.toThrow('Google API request aborted.');

    // 2. callerSignal aborts inside beforeRequest right before executeBoundedRequest
    const controller = new AbortController();
    let abortedInsideCallback = false;
    const client2 = createGoogleClient({ fetch: jest.fn() });
    await expect(client2.generateContent({
      key: dummyKey,
      model: dummyModel,
      contents: validContents,
      signal: controller.signal,
      beforeRequest: () => {
        abortedInsideCallback = true;
        controller.abort();
      }
    })).rejects.toThrow('Google API request aborted.');
    expect(abortedInsideCallback).toBe(true);

    // 3. listModels callerSignal aborts after page 1 before next page
    const controller3 = new AbortController();
    const mockFetchPage = jest.fn().mockImplementation(async () => {
      controller3.abort();
      return fakeResponse({
        models: [{
          name: 'models/gemini-2.5-flash',
          supportedGenerationMethods: ['generateContent', 'countTokens'],
          inputTokenLimit: 20000,
          outputTokenLimit: 4000
        }],
        nextPageToken: 'tok-next'
      });
    });
    const client3 = createGoogleClient({ fetch: mockFetchPage });
    await expect(client3.listModels(dummyKey, {
      signal: controller3.signal
    })).rejects.toThrow('Google API request aborted.');
    expect(mockFetchPage).toHaveBeenCalledTimes(1);

    // 4. Duplicate models with various version and thinking permutations
    const pageWithDupVariations1 = {
      models: [
        { name: 'models/gemini-dup-test', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 4000 }
      ],
      nextPageToken: 'tok-dup-2'
    };
    const pageWithDupVariations2 = {
      models: [
        { name: 'models/gemini-dup-test', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 4000 }
      ],
      nextPageToken: 'tok-dup-3'
    };
    const pageWithDupVariations3 = {
      models: [
        { name: 'models/gemini-dup-test', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 20000, outputTokenLimit: 4000, version: '1.0', thinking: true }
      ]
    };
    const mockFetchDups = jest.fn()
      .mockResolvedValueOnce(fakeResponse(pageWithDupVariations1))
      .mockResolvedValueOnce(fakeResponse(pageWithDupVariations2))
      .mockResolvedValueOnce(fakeResponse(pageWithDupVariations3));
    const client4 = createGoogleClient({ fetch: mockFetchDups });
    const res4 = await client4.listModels(dummyKey);
    expect(res4.models[0].version).toBe('1.0');
    expect(res4.models[0].thinking).toBe(true);
  });
});
