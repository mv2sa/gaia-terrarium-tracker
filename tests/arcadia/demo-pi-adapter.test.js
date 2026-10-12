'use strict';

const { wrapPiClientForDemo, extractTerrariumIdFromPiPath } = require('../../lib/arcadia/demo-pi-adapter');

describe('lib/arcadia/demo-pi-adapter', () => {
  describe('extractTerrariumIdFromPiPath', () => {
    test('extracts terrarium= from a query string with a leading ?', () => {
      expect(extractTerrariumIdFromPiPath('/api/sensors?terrarium=demo-arcadia&label=probe1')).toBe('demo-arcadia');
    });

    test('extracts terrarium= when it is not the first query parameter', () => {
      expect(extractTerrariumIdFromPiPath('/api/sensors?label=probe1&terrarium=primary')).toBe('primary');
    });

    test('decodes a URL-encoded value', () => {
      expect(extractTerrariumIdFromPiPath('/api/sensors?terrarium=demo%2Darcadia')).toBe('demo-arcadia');
    });

    test('falls back to the raw match if decodeURIComponent throws on a malformed sequence', () => {
      expect(extractTerrariumIdFromPiPath('/api/sensors?terrarium=%E0%A4%A')).toBe('%E0%A4%A');
    });

    test('returns null when there is no terrarium= parameter', () => {
      expect(extractTerrariumIdFromPiPath('/api/sensors?label=probe1')).toBeNull();
    });

    test('returns null for undefined/empty/non-string input', () => {
      expect(extractTerrariumIdFromPiPath(undefined)).toBeNull();
      expect(extractTerrariumIdFromPiPath('')).toBeNull();
      expect(extractTerrariumIdFromPiPath(null)).toBeNull();
    });
  });

  describe('wrapPiClientForDemo', () => {
    function makeRealClient(getJsonImpl) {
      return {
        getJson: getJsonImpl || jest.fn(async () => ({ from: 'real' }))
      };
    }

    test('routes a demo-scoped request to the injected demoPiClient, never the real client', async () => {
      const realGetJson = jest.fn(async () => ({ from: 'real' }));
      const realClient = makeRealClient(realGetJson);
      const demoGetJson = jest.fn(async () => ({ from: 'demo' }));
      const demoPiClient = { getJson: demoGetJson };

      const wrapped = wrapPiClientForDemo(realClient, {
        isDemoId: id => id === 'demo-arcadia',
        demoPiClient
      });

      const result = await wrapped.getJson('/api/sensors/latest?terrarium=demo-arcadia&label=probe1');
      expect(result).toEqual({ from: 'demo' });
      expect(demoGetJson).toHaveBeenCalledWith('/api/sensors/latest?terrarium=demo-arcadia&label=probe1', {});
      expect(realGetJson).not.toHaveBeenCalled();
    });

    test('passes a non-demo request straight through to the real client, unmodified', async () => {
      const realGetJson = jest.fn(async () => ({ from: 'real' }));
      const realClient = makeRealClient(realGetJson);
      const demoGetJson = jest.fn(async () => ({ from: 'demo' }));

      const wrapped = wrapPiClientForDemo(realClient, {
        isDemoId: id => id === 'demo-arcadia',
        demoPiClient: { getJson: demoGetJson }
      });

      const result = await wrapped.getJson('/api/sensors/latest?terrarium=primary&label=probe1');
      expect(result).toEqual({ from: 'real' });
      expect(demoGetJson).not.toHaveBeenCalled();
      expect(realGetJson).toHaveBeenCalledWith('/api/sensors/latest?terrarium=primary&label=probe1', {});
    });

    test('a path with no terrarium= param is never routed to the demo client', async () => {
      const realGetJson = jest.fn(async () => ({ from: 'real' }));
      const realClient = makeRealClient(realGetJson);
      const demoGetJson = jest.fn(async () => ({ from: 'demo' }));

      const wrapped = wrapPiClientForDemo(realClient, {
        isDemoId: id => id === 'demo-arcadia',
        demoPiClient: { getJson: demoGetJson }
      });

      await wrapped.getJson('/api/status');
      expect(realGetJson).toHaveBeenCalled();
      expect(demoGetJson).not.toHaveBeenCalled();
    });

    test('routes a scope-exempt Pi path using explicit request context', async () => {
      const realGetJson = jest.fn(async () => ({ from: 'real' }));
      const demoGetJson = jest.fn(async () => ({ from: 'demo' }));
      const wrapped = wrapPiClientForDemo(makeRealClient(realGetJson), {
        isDemoId: id => id === 'demo-arcadia',
        demoPiClient: { getJson: demoGetJson }
      });

      await expect(wrapped.getJson('/api/sensors/scan', {
        terrariumId: 'demo-arcadia'
      })).resolves.toEqual({ from: 'demo' });
      expect(demoGetJson).toHaveBeenCalledWith('/api/sensors/scan', {
        terrariumId: 'demo-arcadia'
      });
      expect(realGetJson).not.toHaveBeenCalled();
    });

    test('forwards requestOptions through to whichever client handles the call', async () => {
      const demoGetJson = jest.fn(async () => ({ from: 'demo' }));
      const wrapped = wrapPiClientForDemo(makeRealClient(), {
        isDemoId: () => true,
        demoPiClient: { getJson: demoGetJson }
      });
      await wrapped.getJson('/api/sensors/latest?terrarium=demo-arcadia', { timeoutMs: 500 });
      expect(demoGetJson).toHaveBeenCalledWith('/api/sensors/latest?terrarium=demo-arcadia', { timeoutMs: 500 });
    });

    test('mutates and returns the same client object reference (existing holders see demo routing for free)', () => {
      const realClient = makeRealClient();
      const wrapped = wrapPiClientForDemo(realClient, { isDemoId: () => false, demoPiClient: { getJson: async () => ({}) } });
      expect(wrapped).toBe(realClient);
    });

    test('defaults isDemoId/demoPiClient when not provided (uses the real demo-mode/pi-fetch wiring)', () => {
      const realClient = makeRealClient();
      expect(() => wrapPiClientForDemo(realClient)).not.toThrow();
    });
  });
});
