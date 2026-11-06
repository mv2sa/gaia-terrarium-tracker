'use strict';

const { canonicalBytes, domainHash } = require('../scripts/delivery/source-push-recovery-codec');

describe('source push recovery canonical codec', () => {
  test('uses the shared canonical JSON encoding and a stable domain-separated hash vector', () => {
    const value = { z: 'last', a: [1, true, null] };
    expect(canonicalBytes(value)).toEqual(Buffer.from('{"a":[1,true,null],"z":"last"}', 'utf8'));
    expect(domainHash('source-push-recovery-intent-v1', value))
      .toBe('ce0a5972dd3e901227bdff38af3b3e3f37cc71e0dbb200307dd3c160a9638626');
  });

  test.each([null, 'text', false, 0, Number.MAX_SAFE_INTEGER])('accepts canonical scalar %p', value => {
    expect(canonicalBytes(value).toString('utf8')).toBe(JSON.stringify(value));
  });

  test.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, undefined, new Date(0)])
  ('rejects non-JSON-safe or non-integer values', value => {
    expect(() => canonicalBytes(value)).toThrow('Invalid recovery encoding.');
  });

  test('rejects sparse arrays, cycles, non-plain objects, and excessive nesting', () => {
    const sparse = []; sparse.length = 1;
    const cyclic = {}; cyclic.self = cyclic;
    const deep = {}; let cursor = deep;
    for (let index = 0; index < 65; index += 1) { cursor.child = {}; cursor = cursor.child; }
    expect(() => canonicalBytes(sparse)).toThrow('Invalid recovery encoding.');
    expect(() => canonicalBytes(cyclic)).toThrow('Invalid recovery encoding.');
    expect(() => canonicalBytes(Object.create(null))).toThrow('Invalid recovery encoding.');
    expect(() => canonicalBytes(deep)).toThrow('Invalid recovery encoding.');
  });

  test('allows shared acyclic children while rejecting invalid domains and overlong domain labels', () => {
    const child = { value: 1 };
    expect(canonicalBytes({ first: child, second: child }).toString('utf8'))
      .toBe('{"first":{"value":1},"second":{"value":1}}');
    expect(() => domainHash('not-a-source-domain', {})).toThrow('Invalid recovery hash domain.');
    expect(() => domainHash('source-push-recovery-intent-v1', null)).not.toThrow();
    expect(() => domainHash('source-push-recovery-' + 'a'.repeat(120) + '-v1', {}))
      .toThrow('Invalid recovery hash domain.');
    expect(() => domainHash(3, {})).toThrow('Invalid recovery hash domain.');
  });
});
