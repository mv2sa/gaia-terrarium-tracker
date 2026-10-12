'use strict';

const {
  createDiagnosticsObservabilityGroup
} = require('../lib/server-wiring/diagnostics-observability-group');

test('creates one shared redacted ring with scoped operational loggers', () => {
  const underlying = {
    debug: jest.fn(),
    info: jest.fn(),
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn()
  };
  const group = createDiagnosticsObservabilityGroup({
    maxEvents: 3,
    maxBytes: 1024,
    redactionOptions: { notesDir: '/private/notes' },
    underlying,
    dateFactory: () => new Date('2026-07-15T00:00:00.000Z')
  });

  group.backupLogger.error('failed at', '/private/notes/primary');
  group.diagnosticLogger.warn('sensor host', '192.168.1.10');
  group.backupLogger.error('backup storage unavailable');
  group.diagnosticLogger.error('context dump unavailable');
  expect(group).not.toHaveProperty('safetyLogger');
  expect(group).not.toHaveProperty('privacyConsentLogger');
  expect(JSON.stringify(group.diagnosticsLogRing.snapshot())).not.toContain('/private/notes');

  expect(group.diagnosticsLogger).toEqual(expect.objectContaining({
    info: expect.any(Function),
    child: expect.any(Function)
  }));
  expect(group.diagnosticsLogRing.snapshot()).toEqual([
    expect.objectContaining({
      level: 'warn',
      scope: 'diagnostics',
      message: 'sensor host <PRIVATE_IP>'
    }),
    expect.objectContaining({
      level: 'error',
      scope: 'backup',
      message: 'backup storage unavailable'
    }),
    expect.objectContaining({
      level: 'error',
      scope: 'diagnostics',
      message: 'context dump unavailable'
    })
  ]);
  expect(underlying.error).toHaveBeenCalledWith('failed at', '/private/notes/primary');
  expect(underlying.warn).toHaveBeenCalledWith('sensor host', '192.168.1.10');
});
