'use strict';

const {
  REDACTED,
  REDACTED_IP,
  REDACTED_MAC,
  REDACTED_DEVICE_ID,
  normalizeMacVariants,
  looksLikeIpv6Token,
  createRedactor
} = require('../tools/shared/cli-redaction');
const { createRedactor: createBa02Redactor } = require('../tools/babylon/ba02-bench-harness/redaction');

describe('tools/shared/cli-redaction', () => {
  it('redacts full, compressed, scoped, and MAC-shaped IPv6 addresses without residue even when the MAC is registered', () => {
    const redactor = createRedactor({
      initialSensitive: [{ kind: 'mac', value: 'aa:bb:cc:dd:ee:ff' }]
    });

    expect(redactor.redactText('host aa:bb:cc:dd:ee:ff:1234:5678 ok')).toBe(`host ${REDACTED_IP} ok`);
    expect(redactor.redactText('host 2001:db8:aa:bb:cc:dd:ee:ff ok')).toBe(`host ${REDACTED_IP} ok`);
    expect(redactor.redactText('host fe80::1%eth0 ok')).toBe(`host ${REDACTED_IP} ok`);
    expect(redactor.redactText('host 2001:db8:1:2:3:4:5:: ok')).toBe(`host ${REDACTED_IP} ok`);
    expect(redactor.redactText('mac aa:bb:cc:dd:ee:ff ok')).toBe(`mac ${REDACTED_MAC} ok`);
    expect(redactor.redactText('mac AA-BB-CC-DD-EE-FF ok')).toBe(`mac ${REDACTED_MAC} ok`);
    expect(redactor.redactText('raw aabbccddeeff ok')).toBe(`raw ${REDACTED_MAC} ok`);
    expect(looksLikeIpv6Token('aa:bb:cc:dd:ee:ff')).toBe(false);
    expect(looksLikeIpv6Token('aa:bb:cc:dd:ee:ff:1234:5678')).toBe(true);
  });

  it('drops exact and compound credential/serial keys before serialization and rejects them in the leak canary', () => {
    const redactor = createRedactor({
      initialSensitive: [
        { kind: 'password', value: 'synthetic-bench-pass' },
        { kind: 'serial', value: 'SN-SYNTH-9988' },
        { kind: 'deviceId', value: 'shellyplus1pm-aabbccddeeff' },
        { kind: 'path', value: '/private/bench/output' }
      ]
    });

    const sanitized = redactor.redactValue({
      summary: 'Connected shellyplus1pm-aabbccddeeff (SN-SYNTH-9988) at 192.168.1.44 from /private/bench/output',
      password: 'synthetic-bench-pass',
      wifiPassword: 'unregistered-wifi-pass',
      serialNumber: 'UNREG-SN-001',
      deviceSerial: 'UNREG-DEV-002',
      apiKey: 'unregistered-api-key',
      macAddress: 'unregistered-mac-label',
      canaryLeakCheckPassed: true,
      firmwareId: '1.2.3-stable',
      nested: [{ note: 'Digest username="admin", response="deadbeef"' }]
    });

    expect(sanitized.password).toBeUndefined();
    expect(sanitized.wifiPassword).toBeUndefined();
    expect(sanitized.serialNumber).toBeUndefined();
    expect(sanitized.deviceSerial).toBeUndefined();
    expect(sanitized.apiKey).toBeUndefined();
    expect(sanitized.macAddress).toBeUndefined();
    expect(sanitized.canaryLeakCheckPassed).toBe(true);
    expect(sanitized.firmwareId).toBe('1.2.3-stable');
    expect(sanitized.summary).toContain(REDACTED_DEVICE_ID);
    expect(sanitized.summary).toContain('<REDACTED_SERIAL>');
    expect(sanitized.summary).toContain(REDACTED_IP);
    expect(sanitized.summary).toContain('<REDACTED_PATH>');
    expect(sanitized.nested[0].note).toBe(`Digest ${REDACTED}`);
    expect(() => redactor.assertNoSensitiveValueLeaks(sanitized, 'report')).not.toThrow();

    expect(() => redactor.assertNoSensitiveValueLeaks({ wifiPassword: 'unregistered' }, 'report')).toThrow(/unredacted report/);
    expect(() => redactor.assertNoSensitiveValueLeaks({ serialNumber: 'UNREG-001' }, 'report')).toThrow(/unredacted report/);
    expect(() => redactor.assertNoSensitiveValueLeaks({ deviceSerial: 'UNREG-002' }, 'report')).toThrow(/unredacted report/);

    let caught = null;
    try {
      redactor.assertNoSensitiveLeaks('leaked 192.168.1.44', 'text report');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.code).toBe('CLI_REDACTION_LEAK');
  });

  it('preserves BA02_REDACTION_LEAK error code in the Babylon harness wrapper and normalizes MAC variants', () => {
    const ba02 = createBa02Redactor();
    let caught = null;
    try {
      ba02.assertNoSensitiveValueLeaks({ address: '10.0.0.5' }, 'ba02 report');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.code).toBe('BA02_REDACTION_LEAK');
    expect(normalizeMacVariants('aa:bb:cc:dd:ee:ff')).toContain('AA-BB-CC-DD-EE-FF');
  });
});
