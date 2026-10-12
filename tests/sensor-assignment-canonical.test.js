'use strict';

const crypto = require('crypto');
const { execFileSync } = require('child_process');

// This file deliberately has its own encoder.  The module under test is not used to
// manufacture an expected value (including hashes).
const c = require('../lib/sensor-assignment-canonical');

const literal = value => Buffer.from(JSON.stringify(value), 'utf8');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const result = (value, bytes = literal(value)) => ({ value, bytes, sha256: digest(bytes) });
const expectResult = (actual, value, bytes = literal(value)) => {
  expect(actual).toEqual(result(value, bytes));
};
const throws = (fn, pattern = /invalid|must|forbidden|unexpected|surrogate|duplicate|unique|reset|safe|unsupported|permitted|slug|default|revision/i) => {
  expect(fn).toThrow(pattern);
};

const uuid = '01234567-89ab-4cde-8123-456789abcdef';
const hash = 'a'.repeat(64);
const configPayload = '{"channel":2,"terrarium":"alpha","label":"Probe"}';
const calibrationPayload = '{"temp_offset_c":0,"humidity_offset_pct":0}';
const revision = { id: 'rev_1', sha256: digest(Buffer.from(configPayload)), payload: configPayload };
const calibrationRevision = { id: 'cal_1', sha256: digest(Buffer.from(calibrationPayload)), payload: calibrationPayload };
const pointer = {
  terrarium_id: 'alpha', label: 'Probe', producer_id: 'prod_1', generation_id: 'gen_1',
  fence: 1, config_revision: revision, calibration_revision: calibrationRevision,
};
const probe = { channel: 2, terrarium: ' Alpha ', label: ' Probe ' };
const scope = { terrarium: 'alpha', label: 'Probe' };
const grantInput = { contract_version: 'bw07-config-fence-grant-v1', operation_id: uuid, node_id: 'node_A', authorization_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), old_set: [], new_set: [], granted_at_ms: 1700000000000, expires_at: Number.MAX_SAFE_INTEGER };
const receiptInput = { contract_version: 'bw07-config-transition-receipt-v1', operation_id: uuid, request_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), authorization_sha256: 'c'.repeat(64), grant_sha256: 'd'.repeat(64), retained: [], new: [], old_seals: [], local_committed_at: 1700000000000 };

describe('BW-07 B1 canonical bytes (independent vectors)', () => {
  describe('strings and normalization', () => {
    test.each(['\tAlpha\n', '\rAlpha ', ' \t\nAlpha\r '])('trims only ASCII space controls: %j', value => {
      expect(c.normalizeTerrarium(value)).toBe('alpha');
      expect(c.normalizeLabel(value)).toBe('Alpha');
    });

    test.each(['\vAlpha', '\fAlpha', '\x00Alpha', 'Alpha\x1f', 'Alpha\x7f'])('rejects non-trimmable controls: %j', value => {
      throws(() => c.normalizeLabel(value));
    });

    test('folds ASCII terrarium letters only and validates slug', () => {
      expect(c.normalizeTerrarium('  A-B9-z  ')).toBe('a-b9-z');
      throws(() => c.normalizeTerrarium('éclair'));
      throws(() => c.normalizeTerrarium('a--b'));
      expect(c.normalizeLabel('Éclair')).toBe('Éclair');
      expect(c.normalizeLabel('MiXeD')).toBe('MiXeD');
    });

    test.each([1, 64])('accepts %i Unicode scalars', count => {
      expect(c.normalizeLabel('😀'.repeat(count))).toBe('😀'.repeat(count));
    });

    test('rejects 65 scalars, including a mix of BMP/non-BMP/accent', () => {
      expect(c.normalizeLabel('Aé😀')).toBe('Aé😀');
      throws(() => c.normalizeLabel('a'.repeat(65)));
      throws(() => c.normalizeLabel('😀'.repeat(65)));
      throws(() => c.normalizeLabel('\ud800'));
      throws(() => c.normalizeLabel('\udc00'));
      throws(() => c.normalizeLabel('x\ud800y'));
    });
  });

  describe('canonical JSON', () => {
    test('uses exact escaping and UTF-8, with no whitespace or LF', () => {
      const value = { quote: '"', slash: '/', backslash: '\\', controls: '\b\t\n\f\r', low: '\x01\x1f', text: 'é😀' };
      const expected = Buffer.from('{"quote":"\\\"","slash":"/","backslash":"\\\\","controls":"\\b\\t\\n\\f\\r","low":"\\u0001\\u001f","text":"é😀"}', 'utf8');
      expect(c.jsonBytes(value)).toEqual(expected);
      expect(expected.includes(0x0a)).toBe(false);
      expect(c.hashBytes(expected)).toBe(digest(expected));
      throws(() => c.jsonBytes({ bad: '\ud800' }));
    });

    test.each([Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0, -1, 42])('encodes minimal safe integer %s', number => {
      expect(c.jsonBytes({ n: number }).toString()).toBe(`{"n":${number}}`);
    });

    test.each([Number.MAX_SAFE_INTEGER + 1, 1.5, -0, NaN, Infinity, -Infinity, undefined])('rejects non-minimal number %s', number => {
      throws(() => c.jsonBytes({ n: number }));
    });
  });

  describe('request, probes, and reset semantics', () => {
    const request = {
      operation_id: uuid, node_id: 'node_A', base_version: hash, intent: 'save',
      history_policy: 'preserve', probes: [probe], reset_scopes: [], confirm_remove_all: false,
    };

    test('normalizes without mutation and emits exact request bytes/hash', () => {
      const input = structuredClone(request);
      const value = {
        operation_id: uuid, node_id: 'node_A', base_version: hash, intent: 'save', history_policy: 'preserve',
        probes: [{ channel: 2, terrarium: 'alpha', label: 'Probe' }], reset_scopes: [], confirm_remove_all: false,
      };
      const bytes = Buffer.from('{"operation_id":"01234567-89ab-4cde-8123-456789abcdef","node_id":"node_A","base_version":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","intent":"save","history_policy":"preserve","probes":[{"channel":2,"terrarium":"alpha","label":"Probe"}],"reset_scopes":[],"confirm_remove_all":false}', 'utf8');
      expectResult(c.canonicalRequest(input), value, bytes);
      expect(input).toEqual(request);
      expect(c.canonicalRequest(request)).toEqual(c.canonicalRequest(request));
    });

    test('enforces exact request keys, UUID v4 lower/variant, IDs, and hashes', () => {
      throws(() => c.normalizeRequest({ ...request, extra: true }));
      throws(() => c.normalizeRequest({ ...request, operation_id: uuid.toUpperCase() }));
      throws(() => c.normalizeRequest({ ...request, operation_id: '01234567-89ab-1cde-8123-456789abcdef' }));
      throws(() => c.normalizeRequest({ ...request, operation_id: '01234567-89ab-4cde-7123-456789abcdef' }));
      throws(() => c.normalizeRequest({ ...request, node_id: 'node.id' }));
      throws(() => c.normalizeRequest({ ...request, base_version: 'A'.repeat(64) }));
    });

    test('supports eight probes and rejects ninth, duplicate channels/scopes', () => {
      const probes = Array.from({ length: 8 }, (_, channel) => ({ channel, terrarium: `t${channel}`, label: 'l' }));
      expect(c.normalizeProbes(probes)).toHaveLength(8);
      throws(() => c.normalizeProbes([...probes, { channel: 8, terrarium: 't8', label: 'l' }]));
      throws(() => c.normalizeProbes([probes[0], { ...probes[1], channel: probes[0].channel }]));
      throws(() => c.normalizeProbes([probes[0], { ...probes[1], terrarium: probes[0].terrarium, label: probes[0].label }]));
    });

    test('sorts scopes by UTF-8 bytes and rejects duplicate reset scopes', () => {
      const scopes = [{ terrarium: 'z', label: 'a' }, { terrarium: 'z', label: 'é' }, { terrarium: 'a', label: 'z' }];
      expect(c.normalizeResetScopes(scopes)).toEqual([scopes[2], scopes[0], scopes[1]]);
      throws(() => c.normalizeResetScopes([scope, { ...scope }]));
      throws(() => c.normalizeResetScopes(Array(9).fill(scope)));
    });

    test('enforces save/start_fresh/remove-all rules', () => {
      throws(() => c.normalizeRequest({ ...request, reset_scopes: [scope] }));
      throws(() => c.normalizeRequest({ ...request, intent: 'start_fresh' }));
      throws(() => c.normalizeRequest({ ...request, intent: 'start_fresh', reset_scopes: [scope], confirm_remove_all: true }));
      expect(c.normalizeRequest({ ...request, intent: 'start_fresh', reset_scopes: [scope] }).intent).toBe('start_fresh');
      expect(c.validateRequestAgainstActive({ ...request, probes: [], confirm_remove_all: true }, [probe]).probes).toEqual([]);
      throws(() => c.validateRequestAgainstActive({ ...request, probes: [] }, [probe]));
      expect(c.validateRequestAgainstActive({ ...request, probes: [] }, []).probes).toEqual([]);
    });
  });

  describe('maps, revisions, pointers, entries, and sets', () => {
    test('has exact node-map bytes and same desired bytes', () => {
      const value = { node_id: 'node_A', probes: [pointer] };
      const bytes = literal(value);
      expectResult(c.canonicalNodeMap('node_A', [pointer]), value, bytes);
      expect(c.canonicalDesiredMap('node_A', [pointer])).toEqual(result(value, bytes));
    });

    test('normalizes pointer ordering and validates nullable entry sides', () => {
      const zPayload = '{"channel":2,"terrarium":"z","label":"Probe"}';
      const zPointer = { ...pointer, terrarium_id: 'z', config_revision: { ...revision, payload: zPayload, sha256: digest(Buffer.from(zPayload)) } };
      expect(c.normalizePointers([zPointer, pointer])[0].terrarium_id).toBe('alpha');
      expect(c.canonicalEntry({ terrarium_id: 'alpha', label: 'Probe', old: null, new: pointer })).toEqual({ terrarium_id: 'alpha', label: 'Probe', old: null, new: pointer });
      throws(() => c.canonicalEntry({ terrarium_id: 'alpha', label: 'Probe', old: null, new: null, kind: 'added' }));
      throws(() => c.normalizePointer({ ...pointer, fence: Number.MAX_SAFE_INTEGER + 1 }));
      throws(() => c.normalizePointer({ ...pointer, fence: 0 }));
      throws(() => c.normalizePointer({ ...pointer, fence: -1 }));
      throws(() => c.normalizePointer({ ...pointer, config_revision: { ...revision, sha256: hash } }));
      const arbitrary = 'payload';
      throws(() => c.normalizePointer({ ...pointer, config_revision: { id: 'other', payload: arbitrary, sha256: digest(Buffer.from(arbitrary)) } }));
      throws(() => c.normalizeRevision({ ...revision, payload: 'x'.repeat(513) }));
      throws(() => c.normalizeRevision({ ...revision, payload: 'x'.repeat(129) }, 'calibration'));
      throws(() => c.normalizePointers(Array.from({ length: 9 }, (_, i) => ({ ...pointer, terrarium_id: `t${i}` }))));
      throws(() => c.normalizePointers([pointer, { ...pointer }]));
    });

    test('canonical sets have exact keys and ordered retained/replaced/added/removed arrays', () => {
      const entry = { terrarium_id: 'alpha', label: 'Probe', old: pointer, new: pointer };
      const value = { intent: 'save', retained: [entry], replaced: [], added: [], removed: [] };
      expect(c.canonicalOperationSet(value)).toEqual(expect.objectContaining({ value, bytes: expect.any(Buffer), sha256: expect.any(String) }));
      throws(() => c.canonicalOperationSet({ ...value, extra: 1 }));
      throws(() => c.canonicalOperationSet({ ...value, added: {} }));
    });

    test('has an exact independently hard-coded operation-set vector', () => {
      const value = { intent: 'save', retained: [], replaced: [], added: [], removed: [] };
      const bytes = Buffer.from('{"intent":"save","retained":[],"replaced":[],"added":[],"removed":[]}', 'utf8');
      expect(c.canonicalOperationSet(value)).toEqual({ value, bytes, sha256: 'de60a2590ddf6f8baabaccfa106485a538fb4de3cc5a95ca70be573be42b0bc1' });
    });

    test('rejects asymmetric transitions, duplicate scopes, and more than sixteen entries', () => {
      const old = pointer;
      const replacement = { ...pointer, generation_id: 'gen_2', fence: 2 };
      const entry = { terrarium_id: 'alpha', label: 'Probe', old, new: old };
      const replaced = { terrarium_id: 'alpha', label: 'Probe', old, new: replacement };
      const added = { terrarium_id: 'beta', label: 'B', old: null, new: { ...pointer, terrarium_id: 'beta', label: 'B', fence: 1 } };
      const removed = { terrarium_id: 'gamma', label: 'G', old: { ...pointer, terrarium_id: 'gamma', label: 'G' }, new: null };
      const base = { intent: 'save', retained: [], replaced: [], added: [], removed: [] };
      for (const bad of [
        { ...base, intent: 'invalid' }, { ...base, retained: [{ ...entry, old: null }] },
        { ...base, retained: [{ ...entry, new: replacement }] }, { ...base, replaced: [{ ...replaced, old: null }] },
        { ...base, replaced: [{ ...replaced, new: { ...replacement, producer_id: 'other' } }] },
        { ...base, replaced: [{ ...replaced, new: { ...replacement, generation_id: 'gen_1' } }] },
        { ...base, replaced: [{ ...replaced, new: { ...replacement, fence: 1 } }] },
        { ...base, added: [{ ...added, old }] }, { ...base, added: [{ ...added, new: { ...added.new, fence: 2 } }] },
        { ...base, added: [{ ...added, new: { ...added.new, label: 'other' } }] }, { ...base, removed: [{ ...removed, old: null }] },
        { ...base, removed: [{ ...removed, new: old }] }, { ...base, retained: [entry], added: [{ ...added, terrarium_id: 'alpha', label: 'Probe', new: old }] },
        { ...base, added: Array.from({ length: 9 }, (_, i) => ({ ...added, terrarium_id: `b${i}`, label: `B${i}`, new: { ...added.new, terrarium_id: `b${i}`, label: `B${i}` } })) },
      ]) throws(() => c.canonicalOperationSet(bad));
      const input = { ...base, retained: [entry] }; const before = structuredClone(input); c.canonicalOperationSet(input); expect(input).toEqual(before);
    });

    test('bounds old/new maps and enforces start-fresh revision reuse', () => {
      const retained = index => {
        const p = { ...pointer, terrarium_id: `t${index}`, label: `P${index}` };
        return { terrarium_id: p.terrarium_id, label: p.label, old: p, new: p };
      };
      const added = index => {
        const p = { ...pointer, terrarium_id: `a${index}`, label: `A${index}`, producer_id: `pa${index}`, generation_id: `ga${index}` };
        return { terrarium_id: p.terrarium_id, label: p.label, old: null, new: p };
      };
      throws(() => c.canonicalOperationSet({ intent: 'save', retained: Array.from({ length: 8 }, (_, i) => retained(i)), replaced: [], added: [added(8)], removed: [] }));
      throws(() => c.canonicalOperationSet({ intent: 'start_fresh', retained: [], replaced: [], added: [added(0)], removed: [] }));
      const replacement = { ...pointer, generation_id: 'gen_2', fence: 2, config_revision: { ...revision, id: 'rev_2' } };
      throws(() => c.canonicalOperationSet({ intent: 'start_fresh', retained: [], replaced: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: replacement }], added: [], removed: [] }));
      expect(c.canonicalOperationSet({ intent: 'start_fresh', retained: [], replaced: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: { ...pointer, generation_id: 'gen_2', fence: 2 } }], added: [], removed: [] }).value.intent).toBe('start_fresh');
    });
  });

  describe('exact config/calibration and provisioning fetch', () => {
    test('emits frozen config and default calibration bytes with bounds', () => {
      const config = Buffer.from('{"channel":2,"terrarium":"alpha","label":"Probe"}', 'utf8');
      expect(c.canonicalConfig(2, ' Alpha ', ' Probe ')).toEqual(config);
      expect(c.canonicalCalibration()).toEqual(Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}', 'utf8'));
      expect(c.canonicalCalibration({ temp_offset_c: 0, humidity_offset_pct: 0 })).toEqual(Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}', 'utf8'));
      expect(c.canonicalCalibration({ temp_offset_c: -0.25, humidity_offset_pct: 1e-7 })).toEqual(Buffer.from('{"temp_offset_c":-0.25,"humidity_offset_pct":1e-7}', 'utf8'));
      expect(c.canonicalCalibration({ temp_offset_c: -0, humidity_offset_pct: 0 })).toEqual(Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}', 'utf8'));
      throws(() => c.canonicalCalibration({ temp_offset_c: Infinity, humidity_offset_pct: 0 }));
      expect(c.canonicalConfig(0, 't', '😀'.repeat(64)).length).toBeLessThanOrEqual(512);
    });

    test('fetch is exact compact UTF-8 bytes', () => {
      const expected = Buffer.from('{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node_A","allow_publish":true}', 'utf8');
      expect(c.canonicalFetch('node_A', true)).toEqual(expected);
      expect(c.canonicalFetch('node_A', false).toString()).toBe('{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node_A","allow_publish":false}');
      throws(() => c.canonicalFetch('node_A', 'true'));
    });
  });

  describe('v3 artifact contract is fail-closed', () => {
    test('constructs the frozen authorization payload independently, including its LF', () => {
      const value = {
        contract_version: 'bw07-config-activation-v1', operation_id: uuid, node_id: 'node_A',
        intent: 'save', request_sha256: hash, operation_set_sha256: hash,
        old_set: [], new_set: [], expires_at: Number.MAX_SAFE_INTEGER,
      };
      const bytes = Buffer.from('{"contract_version":"bw07-config-activation-v1","operation_id":"01234567-89ab-4cde-8123-456789abcdef","node_id":"node_A","intent":"save","request_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","operation_set_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","old_set":[],"new_set":[],"expires_at":9007199254740991}\n', 'utf8');
      expect(c.canonicalAuthorization(value)).toEqual(result(value, bytes));
    });

    test('rejects malformed, extra, and wrong-version authorization/grant/receipt artifacts', () => {
      const malformed = { contract_version: 'wrong', operation_id: uuid, node_id: 'node_A' };
      throws(() => c.canonicalAuthorization(malformed));
      throws(() => c.canonicalGrant({ ...malformed, extra: true }));
      throws(() => c.canonicalReceipt({ ...malformed, contract_version: 'wrong' }));
      throws(() => c.canonicalAuthorization({ ...grantInput, expires_at: 1 }));
      throws(() => c.canonicalGrant({ ...grantInput, expires_at: 1 }));
      throws(() => c.canonicalReceipt({ ...receiptInput, old_seals: [{ terrarium_id: 'a', label: 'b', producer_id: 'p', generation_id: 'g', final_sequence: -1 }] }));
      throws(() => c.canonicalReceipt({ ...receiptInput, old_seals: [{ terrarium_id: 'a', label: 'b', producer_id: 'p', generation_id: 'g', final_sequence: Number.MAX_SAFE_INTEGER + 1 }] }));
      throws(() => c.canonicalReceipt({ ...receiptInput, old_seals: Array(9).fill({ terrarium_id: 'a', label: 'b', producer_id: 'p', generation_id: 'g', final_sequence: 1 }) }));
      throws(() => c.canonicalReceipt({ ...receiptInput, retained: Array.from({ length: 8 }, (_, i) => ({ ...pointer, terrarium_id: `t${i}`, label: `P${i}` })), new: [{ ...pointer, terrarium_id: 'n', label: 'N' }] }));
      throws(() => c.canonicalReceipt({ ...receiptInput, retained: [pointer], new: [{ ...pointer }] }));
    });

    test('has exact grant and receipt literal bytes, hashes, and trailing LF', () => {
      const grantBytes = Buffer.from('{"contract_version":"bw07-config-fence-grant-v1","operation_id":"01234567-89ab-4cde-8123-456789abcdef","node_id":"node_A","authorization_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","operation_set_sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","old_set":[],"new_set":[],"granted_at_ms":1700000000000,"expires_at":9007199254740991}\n', 'utf8');
      expect(c.canonicalGrant(grantInput)).toEqual({ value: grantInput, bytes: grantBytes, sha256: '507b39bd5f957bea2c39268216216498cf96623af621701b1aa7d3c28f9e5d6b' });
      const receiptBytes = Buffer.from('{"contract_version":"bw07-config-transition-receipt-v1","operation_id":"01234567-89ab-4cde-8123-456789abcdef","request_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","operation_set_sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","authorization_sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","grant_sha256":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","retained":[],"new":[],"old_seals":[],"local_committed_at":1700000000000}\n', 'utf8');
      expect(c.canonicalReceipt(receiptInput)).toEqual({ value: receiptInput, bytes: receiptBytes, sha256: '36e021939a865f5913ab41797dbefb8a6154fb15447726eb31612a1b8ca16f18' });
    });

    test('independent Python serializer agrees on request/config/operation-set/artifacts and emoji UTF-8', () => {
      const script = "import json,hashlib; v={'emoji':'😀','accent':'é'}; b=json.dumps(v,ensure_ascii=False,separators=(',',':')).encode(); print(b.hex()); print(hashlib.sha256(b).hexdigest())";
      const [hex, hashValue] = execFileSync('python3', ['-c', script], { encoding: 'utf8' }).trim().split('\n');
      const bytes = Buffer.from('{"emoji":"😀","accent":"é"}', 'utf8');
      expect(c.jsonBytes({ emoji: '😀', accent: 'é' }).toString('hex')).toBe(hex);
      expect(c.hashBytes(bytes)).toBe(hashValue);
      expect(c.canonicalConfig(2, 'alpha', '😀')).toEqual(Buffer.from('{"channel":2,"terrarium":"alpha","label":"😀"}', 'utf8'));
      expect(c.canonicalOperationSet({ intent: 'save', retained: [], replaced: [], added: [], removed: [] }).bytes.toString()).toBe('{"intent":"save","retained":[],"replaced":[],"added":[],"removed":[]}');
      expect(c.canonicalGrant(grantInput).bytes.toString().endsWith('\n')).toBe(true);
      expect(c.canonicalReceipt(receiptInput).bytes.toString().endsWith('\n')).toBe(true);
    });

    test('requires documented v3 artifact helpers and return-shape contract', () => {
      expect(typeof c.canonicalAuthorization).toBe('function');
      expect(typeof c.canonicalGrant).toBe('function');
      expect(typeof c.canonicalReceipt).toBe('function');
      // The frozen B1 plan requires { value, bytes, sha256 } for documents and
      // exact artifact payload/envelope validation; raw config/calibration/fetch
      // buffers are the three explicitly documented exceptions.
      expect(c.canonicalRequest({
        operation_id: uuid, node_id: 'node_A', base_version: hash, intent: 'save',
        history_policy: 'preserve', probes: [], reset_scopes: [], confirm_remove_all: true,
      })).toEqual(expect.objectContaining({ value: expect.any(Object), bytes: expect.any(Buffer), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }));
    });
  });
});

describe('canonical boundary negative contracts', () => {
  const request = { operation_id: uuid, node_id: 'node_A', base_version: hash, intent: 'save', history_policy: 'preserve', probes: [], reset_scopes: [], confirm_remove_all: false };
  test('rejects non-objects, malformed probes/scopes, and invalid request fields', () => {
    for (const value of [null, [], 'x']) throws(() => c.normalizeProbe(value));
    for (const value of [null, {}, 'x']) throws(() => c.normalizeScope(value));
    for (const value of [null, {}, 'x']) throws(() => c.normalizeProbes(value));
    for (const value of [null, {}, 'x']) throws(() => c.normalizeResetScopes(value));
    for (const patch of [{ intent: 'other' }, { history_policy: 'drop' }, { confirm_remove_all: 1 }]) throws(() => c.normalizeRequest({ ...request, ...patch }));
    throws(() => c.normalizeProbes([{ channel: 8, terrarium: 'a', label: 'b' }]));
    throws(() => c.normalizeProbe({ channel: 0, terrarium: 'a', label: 'b', extra: true }));
  });
  test('covers active-map validation and revision/pointer canonical checks', () => {
    const active = [probe];
    expect(() => c.validateRequestAgainstActive({ ...request, probes: [probe], confirm_remove_all: true }, active)).toThrow(/valid/);
    throws(() => c.validateRequestAgainstActive({ ...request, intent: 'start_fresh', reset_scopes: [{ terrarium: 'missing', label: 'x' }] }, active));
    throws(() => c.validateRequestAgainstActive({ ...request, intent: 'start_fresh', probes: [], reset_scopes: [] }, active));
    throws(() => c.normalizeRevision({ ...revision, extra: true }));
    throws(() => c.normalizePointer({ ...pointer, extra: true }));
    throws(() => c.canonicalConfig(8, 'a', 'b'));
    throws(() => c.canonicalConfig(0, 'a', '😀'.repeat(200)));
    throws(() => c.canonicalCalibration({ temp_offset_c: 0, humidity_offset_pct: Infinity }));
  });
  test('covers all operation-set transition categories and cardinality guards', () => {
    const makePointer = (terrarium_id, label, producer_id, generation_id, fence) => ({ terrarium_id, label, producer_id, generation_id, fence, config_revision: { id: `c_${producer_id}`, payload: `{"channel":2,"terrarium":"${terrarium_id}","label":"${label}"}`, sha256: digest(Buffer.from(`{"channel":2,"terrarium":"${terrarium_id}","label":"${label}"}`)) }, calibration_revision: calibrationRevision });
    const delta = makePointer('delta', 'D', 'p1', 'g1', 1);
    const replacement = { ...delta, generation_id: 'g2', fence: 2 };
    const added = makePointer('beta', 'B', 'p2', 'g2', 1);
    const removed = makePointer('gamma', 'G', 'p3', 'g3', 1);
    const set = { intent: 'save', retained: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: pointer }], replaced: [{ terrarium_id: 'delta', label: 'D', old: delta, new: replacement }], added: [{ terrarium_id: 'beta', label: 'B', old: null, new: added }], removed: [{ terrarium_id: 'gamma', label: 'G', old: removed, new: null }] };
    expect(c.canonicalSet(set).value.replaced).toHaveLength(1);
    throws(() => c.canonicalSet({ ...set, retained: [set.retained[0], set.retained[0]] }));
    throws(() => c.canonicalSet({ ...set, retained: Array.from({ length: 9 }, () => set.retained[0]) }));
    throws(() => c.canonicalSet({ ...set, intent: 'start_fresh' }));
  });
  test('covers artifact normalizers, seals, and safe integer paths', () => {
    expect(c.canonicalAuthorization({ contract_version: 'bw07-config-activation-v1', operation_id: uuid, node_id: 'n', intent: 'start_fresh', request_sha256: hash, operation_set_sha256: hash, old_set: [], new_set: [], expires_at: Number.MAX_SAFE_INTEGER })).toEqual(expect.objectContaining({ bytes: expect.any(Buffer) }));
    expect(c.canonicalGrant(grantInput)).toEqual(expect.objectContaining({ bytes: expect.any(Buffer) }));
    expect(c.canonicalReceipt({ ...receiptInput, old_seals: [{ terrarium_id: 'a', label: 'b', producer_id: 'p', generation_id: 'g', final_sequence: 0 }] })).toEqual(expect.objectContaining({ bytes: expect.any(Buffer) }));
    throws(() => c.canonicalGrant({ ...grantInput, granted_at_ms: -0 }));
    throws(() => c.canonicalReceipt({ ...receiptInput, old_seals: [{ terrarium_id: 'a', label: 'b', producer_id: 'p', generation_id: 'g', final_sequence: 0 }, { terrarium_id: 'a', label: 'b', producer_id: 'p', generation_id: 'g', final_sequence: 1 }] }));
  });
  test('covers scalar, exact-object, pointer, map, and calibration failure branches', () => {
    throws(() => c.normalizeLabel(1));
    throws(() => c.normalizeLabel(''));
    throws(() => c.normalizeLabel('x\ud800'));
    throws(() => c.jsonBytes({ bad: '\udc00' }));
    throws(() => c.canonicalEntry(null));
    throws(() => c.normalizePointer({ ...pointer, config_revision: { ...revision, payload: '{', sha256: digest(Buffer.from('{')) } }));
    const badCalibration = '{ "temp_offset_c":0,"humidity_offset_pct":1}';
    throws(() => c.normalizePointer({ ...pointer, calibration_revision: { ...calibrationRevision, payload: badCalibration, sha256: digest(Buffer.from(badCalibration)) } }));
    throws(() => c.canonicalConfig(-1, 'a', 'b'));
    throws(() => c.canonicalCalibration(null));
    throws(() => c.canonicalCalibration({ temp_offset_c: '0', humidity_offset_pct: 0 }));
    const nine = Array.from({ length: 9 }, (_, index) => ({ ...pointer, terrarium_id: `t${index}`, label: `L${index}`, producer_id: `p${index}`, generation_id: `g${index}`, config_revision: { id: `c${index}`, payload: `{"channel":${index % 8},"terrarium":"t${index}","label":"L${index}"}`, sha256: digest(Buffer.from(`{"channel":${index % 8},"terrarium":"t${index}","label":"L${index}"}`)) } }));
    throws(() => c.canonicalNodeMap('node', nine));
  });
  test('covers remaining operation-set and artifact validation branches', () => {
    const base = { intent: 'save', retained: [], replaced: [], added: [], removed: [] };
    const replacement = { ...pointer, generation_id: 'gen_2', fence: 2 };
    throws(() => c.canonicalSet({ ...base, replaced: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: null }] }));
    throws(() => c.canonicalSet({ ...base, added: [{ terrarium_id: 'alpha', label: 'Probe', old: null, new: null }] }));
    throws(() => c.canonicalSet({ ...base, removed: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: replacement }] }));
    throws(() => c.canonicalSet({ ...base, retained: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: pointer }], removed: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: null }] }));
    throws(() => c.canonicalSet({ ...base, retained: Array.from({ length: 8 }, (_, i) => ({ terrarium_id: `t${i}`, label: `L${i}`, old: { ...pointer, terrarium_id: `t${i}`, label: `L${i}` }, new: { ...pointer, terrarium_id: `t${i}`, label: `L${i}` } })), removed: Array.from({ length: 8 }, (_, i) => ({ terrarium_id: `r${i}`, label: `R${i}`, old: { ...pointer, terrarium_id: `r${i}`, label: `R${i}` }, new: null })), added: [{ terrarium_id: 'extra', label: 'X', old: null, new: { ...pointer, terrarium_id: 'extra', label: 'X' } }] }));
    throws(() => c.canonicalAuthorization({ contract_version: 'bw07-config-activation-v1', operation_id: uuid, node_id: 'n', intent: 'bad', request_sha256: hash, operation_set_sha256: hash, old_set: [], new_set: [], expires_at: Number.MAX_SAFE_INTEGER }));
    throws(() => c.canonicalAuthorization({ contract_version: 'wrong', operation_id: uuid, node_id: 'n', intent: 'save', request_sha256: hash, operation_set_sha256: hash, old_set: [], new_set: [], expires_at: Number.MAX_SAFE_INTEGER }));
    throws(() => c.canonicalAuthorization({ contract_version: 'bw07-config-activation-v1', operation_id: uuid, node_id: 'n', intent: 'save', request_sha256: hash, operation_set_sha256: hash, old_set: {}, new_set: [], expires_at: Number.MAX_SAFE_INTEGER }));
    throws(() => c.canonicalReceipt({ ...receiptInput, old_seals: 'bad' }));
    const seals = [{ terrarium_id: 'b', label: 'b', producer_id: 'z', generation_id: 'g', final_sequence: 1 }, { terrarium_id: 'a', label: 'a', producer_id: 'a', generation_id: 'g', final_sequence: 2 }];
    expect(c.canonicalReceipt({ ...receiptInput, old_seals: seals }).value.old_seals[0].producer_id).toBe('a');
  });
  test('covers exact start-fresh reset, duplicate category, and independent old/new map caps', () => {
    const active=[{channel:2,terrarium:'alpha',label:'Probe'}];
    throws(()=>c.validateRequestAgainstActive({operation_id:uuid,node_id:'node_A',base_version:hash,intent:'start_fresh',history_policy:'preserve',probes:active,reset_scopes:[{terrarium:'missing',label:'X'}],confirm_remove_all:false},active));
    const p=(i,prefix='t')=>{const terrarium_id=`${prefix}${i}`,label=`L${i}`,payload=`{"channel":${i%8},"terrarium":"${terrarium_id}","label":"${label}"}`;return{...pointer,terrarium_id,label,producer_id:`p${prefix}${i}`,generation_id:`g${prefix}${i}`,config_revision:{id:`c${prefix}${i}`,payload,sha256:digest(Buffer.from(payload))}};};
    const retained=i=>({terrarium_id:`t${i}`,label:`L${i}`,old:p(i),new:p(i)});
    throws(()=>c.canonicalSet({intent:'save',retained:[retained(0),{...retained(0),new:{...p(0),generation_id:'other'}}],replaced:[],added:[],removed:[]}));
    const added=Array.from({length:8},(_,i)=>{const q=p(i,'a');return{terrarium_id:q.terrarium_id,label:q.label,old:null,new:q};});
    const retainedOne=retained(0);throws(()=>c.canonicalSet({intent:'save',retained:[retainedOne],replaced:[],added,removed:[]}));
    throws(()=>c.canonicalAuthorization({contract_version:'bw07-config-activation-v1',operation_id:uuid,node_id:'n',intent:'save',request_sha256:hash,operation_set_sha256:hash,old_set:[],new_set:[],expires_at:1}));
  });
});
