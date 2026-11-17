'use strict';

const { createGoogleClient } = require('../lib/keeper-ai/google-client');
const { ERROR_CODES } = require('../lib/keeper-ai/constants');
const { CARE_ERROR_CODES } = require('../lib/keeper-ai/care/contract');
const { fakeResponse, dummyKey } = require('./helpers/keeper-ai-google-fixture');

describe('Keeper AI Care Client Defenses', () => {
  describe('countCareTokens pre-dispatch defenses', () => {
    test('handles default empty options parameter', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.countCareTokens()).rejects.toMatchObject({
        code: ERROR_CODES.KEY_REQUIRED
      });
    });

    test('rejects unknown option keys passed to care client', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.countCareTokens({
        key: dummyKey,
        model: 'gemini-3.0-flash',
        species: 'Pogona vitticeps',
        unknownClientOption: true
      })).rejects.toMatchObject({
        code: CARE_ERROR_CODES.CARE_INVALID_RESPONSE
      });
    });

    test('rejects pre-aborted signal prior to dispatch without invoking fetch', async () => {
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });
      const controller = new AbortController();
      controller.abort();

      await expect(client.countCareTokens({
        key: dummyKey,
        model: 'gemini-3.0-flash',
        species: 'Pogona vitticeps',
        signal: controller.signal
      })).rejects.toMatchObject({
        code: 'REQUEST_ABORTED'
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('rejects missing, empty, or non-string API key prior to dispatch', async () => {
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.countCareTokens({
        key: '',
        model: 'gemini-3.0-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: ERROR_CODES.KEY_REQUIRED
      });

      await expect(client.countCareTokens({
        key: '   ',
        model: 'gemini-3.0-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: ERROR_CODES.KEY_REQUIRED
      });

      await expect(client.countCareTokens({
        key: 12345,
        model: 'gemini-3.0-flash',
        species: 'Pogona vitticeps'
      })).rejects.toMatchObject({
        code: ERROR_CODES.KEY_REQUIRED
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('handles JSON serialization failure in countCareTokens payload', async () => {
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });
      const spy = jest.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
        throw new Error('synthetic serialization failure');
      });

      try {
        await expect(client.countCareTokens({
          key: dummyKey,
          model: 'gemini-3.0-flash',
          species: 'Pogona vitticeps',
          outputTokenLimit: 4096
        })).rejects.toMatchObject({
          code: ERROR_CODES.INVALID_RESPONSE
        });
      } finally {
        spy.mockRestore();
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('invokes beforeRequest hook and succeeds on valid totalTokens response', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse({ totalTokens: 142 })
      );
      const beforeRequestMock = jest.fn().mockResolvedValueOnce(undefined);
      const client = createGoogleClient({ fetch: mockFetch });

      const result = await client.countCareTokens({
        key: dummyKey,
        model: 'gemini-3.0-flash',
        species: 'Pogona vitticeps',
        outputTokenLimit: 4096,
        beforeRequest: beforeRequestMock
      });

      expect(beforeRequestMock).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ totalTokens: 142 });
    });

    test('rejects malformed non-JSON response from Google countTokens', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce(
        fakeResponse('malformed non-json body', { status: 200 })
      );
      const client = createGoogleClient({ fetch: mockFetch });

      await expect(client.countCareTokens({
        key: dummyKey,
        model: 'gemini-3.0-flash',
        species: 'Pogona vitticeps',
        outputTokenLimit: 4096
      })).rejects.toMatchObject({
        code: ERROR_CODES.INVALID_RESPONSE
      });
    });

    test('rejects invalid, negative, or missing totalTokens in countTokens response', async () => {
      const badResponses = [
        {},
        { totalTokens: -1 },
        { totalTokens: 'not-a-number' },
        { totalTokens: 3.14 }
      ];

      for (const bad of badResponses) {
        const mockFetch = jest.fn().mockResolvedValueOnce(
          fakeResponse(bad)
        );
        const client = createGoogleClient({ fetch: mockFetch });

        await expect(client.countCareTokens({
          key: dummyKey,
          model: 'gemini-3.0-flash',
          species: 'Pogona vitticeps',
          outputTokenLimit: 4096
        })).rejects.toMatchObject({
          code: ERROR_CODES.INVALID_RESPONSE
        });
      }
    });
  });

  describe('generateCareContent pre-dispatch defenses', () => {
    test('handles default empty options parameter in generateCareContent', async () => {
      const client = createGoogleClient({ fetch: jest.fn() });
      await expect(client.generateCareContent()).rejects.toMatchObject({
        code: ERROR_CODES.KEY_REQUIRED
      });
    });

    test('handles JSON serialization failure in generateCareContent payload', async () => {
      const mockFetch = jest.fn();
      const client = createGoogleClient({ fetch: mockFetch });
      const spy = jest.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
        throw new Error('synthetic serialization failure');
      });

      try {
        await expect(client.generateCareContent({
          key: dummyKey,
          model: 'gemini-3.0-flash',
          species: 'Pogona vitticeps',
          outputTokenLimit: 4096
        })).rejects.toMatchObject({
          code: ERROR_CODES.INVALID_RESPONSE
        });
      } finally {
        spy.mockRestore();
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
