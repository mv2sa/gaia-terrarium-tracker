'use strict';

const { EventEmitter } = require('events');
const { parseDeliveryArgs, prepareInputs } = require('../scripts/delivery/cli-args');
const { installWorker } = require('../scripts/delivery/cli-worker');
const { safeResult } = require('../scripts/delivery/cli-results');
const { RELEASE_RESERVATION_V2_CLASS, ADMIN_CLASSES, SELECTABLE_CLASSES } =
  require('../scripts/delivery/admin-change-policy');

const HASH = 'a'.repeat(64);

describe('release-reservation-v2 CLI boundary', () => {
  test('selects v2 without changing v1 classifier classes and prepares the explicit anchor', () => {
    expect(RELEASE_RESERVATION_V2_CLASS)
      .toBe(require('../scripts/delivery/release-reservation-v2-store').ACCEPTANCE_CLASS);
    expect(ADMIN_CLASSES).not.toContain(RELEASE_RESERVATION_V2_CLASS);
    expect(SELECTABLE_CLASSES).toEqual([...ADMIN_CLASSES, RELEASE_RESERVATION_V2_CLASS]);
    const parsed = parseDeliveryArgs(['admin', 'validate', '--class', RELEASE_RESERVATION_V2_CLASS,
      '--application-anchor', HASH]);
    expect(prepareInputs(parsed, { env: {} })).toMatchObject({ action: 'admin validate',
      options: { acceptanceClass: RELEASE_RESERVATION_V2_CLASS, applicationAnchorId: HASH } });
  });

  test.each([
    ['v2 refuses v1 anchor', ['admin', 'validate', '--class', RELEASE_RESERVATION_V2_CLASS,
      '--application-anchor', HASH, '--anchor', HASH]],
    ['v2 refuses predecessor lineage', ['admin', 'validate', '--class', RELEASE_RESERVATION_V2_CLASS,
      '--application-anchor', HASH, '--predecessor-operation', 'b'.repeat(32)]],
    ['v2 requires a hash anchor', ['admin', 'validate', '--class', RELEASE_RESERVATION_V2_CLASS]],
    ['v1 refuses application anchor', ['admin', 'validate', '--class', 'release-reservation-v1',
      '--anchor', HASH, '--application-anchor', HASH]],
    ['closeout v2 refuses application anchor', ['admin', 'validate', '--class', 'project-closeout-v2',
      '--application-anchor', HASH]]
  ])('%s', (_name, args) => {
    expect(() => parseDeliveryArgs(args)).toThrow();
  });

  test('worker routes a strict v2 frame to the reservation consumer', async () => {
    const channel = new EventEmitter();
    channel.connected = true;
    channel.send = jest.fn((_value, callback) => callback?.());
    const closed = new Promise(resolve => {
      channel.disconnect = () => { channel.connected = false; resolve(); };
    });
    const validateReleaseReservationV2 = jest.fn(async () => ({ ok: true, evidence: { v2: true } }));
    installWorker(channel, {
      validateReleaseReservationV2,
      connectSupervision: async (_control, { signal }) => ({ signal, run: action => action(), close: jest.fn() })
    });
    channel.emit('message', { version: 1, requestId: 'c'.repeat(32), type: 'start',
      action: 'admin', method: 'validate', control: {},
      options: { cwd: process.cwd(), acceptanceClass: RELEASE_RESERVATION_V2_CLASS,
        applicationAnchorId: HASH } });
    await closed;
    expect(validateReleaseReservationV2).toHaveBeenCalledWith(expect.objectContaining({
      cwd: process.cwd(), acceptanceClass: RELEASE_RESERVATION_V2_CLASS,
      applicationAnchorId: HASH, signal: expect.any(AbortSignal), env: process.env
    }));
    expect(channel.send.mock.calls.find(([message]) => message.type === 'result')[0].value).toMatchObject({
      ok: true, evidence: { v2: true }
    });
  });

  test('worker rejects missing anchor and caller-supplied v1 fields before running', async () => {
    const { POLICY } = require('../scripts/local-ci/delivery-supervision');
    jest.useFakeTimers();
    try {
      const validateReleaseReservationV2 = jest.fn();
      for (const options of [
        { cwd: process.cwd(), acceptanceClass: RELEASE_RESERVATION_V2_CLASS },
        { cwd: process.cwd(), acceptanceClass: RELEASE_RESERVATION_V2_CLASS,
          applicationAnchorId: HASH, anchorId: HASH }
      ]) {
        const channel = new EventEmitter();
        channel.connected = true;
        channel.send = jest.fn((_value, callback) => callback?.());
        channel.disconnect = () => { channel.connected = false; };
        installWorker(channel, { validateReleaseReservationV2,
          connectSupervision: async (_control, { signal }) => ({ signal, run: action => action(), close: jest.fn() }) });
        channel.emit('message', { version: 1, requestId: 'd'.repeat(32), type: 'start',
          action: 'admin', method: 'validate', control: {}, options });
        jest.advanceTimersByTime(POLICY.startupMs);
        await Promise.resolve();
        expect(validateReleaseReservationV2).not.toHaveBeenCalled();
      }
    } finally { jest.useRealTimers(); }
  });

  test('public projection exposes only the closed safe identity and refuses malformed evidence', () => {
    const evidence = { kind: 'release-reservation-v2-evidence', acceptanceClass: RELEASE_RESERVATION_V2_CLASS,
      evidenceId: 'e'.repeat(64), sourceAnchorId: HASH, qualificationId: 'f'.repeat(64) };
    expect(safeResult({ ok: true, evidence }, 'admin validate')).toMatchObject({
      ok: false, authority: false, fullRun: false, receiptPublished: false
    });
    const validateSchema = jest.spyOn(require('../scripts/delivery/release-reservation-v2-store'),
      'validateEvidenceSchema').mockImplementation(() => evidence);
    try {
      expect(safeResult({ ok: true, evidence }, 'admin validate')).toEqual({
        ok: true, readOnly: false, acceptanceClass: RELEASE_RESERVATION_V2_CLASS,
        evidenceId: 'e'.repeat(64), applicationAnchorId: HASH, qualificationId: 'f'.repeat(64),
        fullRun: false, receiptPublished: false, authority: false
      });
    } finally { validateSchema.mockRestore(); }
  });
  test('source inspection projects the exact reservation-v2 acceptance without dropping or leaking fields', () => {
    const acceptance = { runId: '12345678-1234-4234-8234-123456789abc', fingerprint: 'f'.repeat(64),
      candidateTree: 'a'.repeat(40), comparisonBase: 'b'.repeat(40), policy: RELEASE_RESERVATION_V2_CLASS,
      receiptId: 'c'.repeat(64) };
    expect(safeResult({ ok: true, acceptance, private: 'SECRET' }, 'source inspect'))
      .toEqual({ ok: true, acceptance });
  });
});
