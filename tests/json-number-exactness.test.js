'use strict';

const { parseExactRegistryBytes } = require('../lib/json-number-exactness');

describe('registry numeric round-trip guard', () => {
  test.each(['1.0', '1e2', '0.10', '5e-324', '9007199254740991', '-12.3000', '0', '0.0e4', '1.2300e-2'])('accepts %s without changing its stored numeric value', literal => {
    const bytes = Buffer.from(`{"custom":${literal}}`);
    const original = Buffer.from(bytes);
    const value = parseExactRegistryBytes(bytes);
    expect(Object.is(value.custom, JSON.parse(JSON.stringify(value)).custom)).toBe(true);
    expect(bytes).toEqual(original);
  });

  test.each(['9007199254740993', '-0', '0.30000000000000000001', '4.9406564584124654e-324', '1e999', '1e-999'])('refuses silent precision loss for %s', literal => {
    expect(() => parseExactRegistryBytes(Buffer.from(`{"terrariums":[{"custom/key~":${literal}}]}`))).toThrow(expect.objectContaining({
      code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer: '/terrariums/0/custom~1key~0', status: 409
    }));
  });

  test.each(['', '{bad', '{"a":1,}', '{/* comment */"a":1}', '{"a":1,"a":2}', '{"":"a","":"b"}'])('rejects malformed or ambiguous registry JSON %s', text => {
    expect(() => parseExactRegistryBytes(Buffer.from(text))).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_CONFLICT' }));
  });

  test('rejects invalid UTF-8 and non-byte inputs instead of replacement-decoding', () => {
    expect(() => parseExactRegistryBytes(Buffer.from([0xff]))).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_CONFLICT' }));
    for (const value of [null, undefined, '{}']) expect(() => parseExactRegistryBytes(value)).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_CONFLICT' }));
  });

  test('supports byte views and nested non-number data without injecting or deleting fields', () => {
    const bytes = new Uint8Array(Buffer.from('{"__proto__":{"note":"retained"},"nested":[true,false,null,"text",{}]}'));
    const value = parseExactRegistryBytes(bytes);
    expect(Object.hasOwn(value, '__proto__')).toBe(true);
    expect(value.nested).toEqual([true, false, null, 'text', {}]);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  });
});
