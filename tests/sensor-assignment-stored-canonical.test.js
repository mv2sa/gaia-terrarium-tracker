'use strict';

const crypto = require('crypto');
const stored = require('../lib/sensor-assignment-stored-canonical');

const sha = payload => crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
const revision = (id, payload) => ({ id, payload, sha256: sha(payload) });
const context = { channel: 2, terrarium: 'alpha', label: 'Probe' };
const config = '{\n  "terrarium": "alpha",\n  "label": "Probe",\n  "channel": 2\n}\n';
const calibration = '{\n  "temp_offset_c": -0.0,\n  "humidity_offset_pct": 1e-3\n}\n';
const pointer = { terrarium_id: 'alpha', label: 'Probe', producer_id: 'prod_1', generation_id: 'gen_1', fence: 1, config_revision: revision('config_unique_1', config), calibration_revision: revision('calibration_unique_1', calibration) };

describe('stored persisted pointer compatibility boundary', () => {
  test('accepts and classifies the inseparable legacy pair', () => {
    expect(stored.classifyStoredRevisionPair(pointer.config_revision, pointer.calibration_revision, context)).toBe('legacy');
    expect(stored.canonicalStoredNodeMap('node_A', [pointer]).profiles).toEqual(['legacy']);
  });

  test('rejects a mixed pair, bad hash, and invalid fence', () => {
    const strictCalibration = revision('rev_cal', '{"temp_offset_c":0,"humidity_offset_pct":0}');
    expect(() => stored.classifyStoredRevisionPair(pointer.config_revision, strictCalibration, context)).toThrow();
    expect(() => stored.canonicalStoredNodeMap('node_A', [{ ...pointer, fence: 0 }])).toThrow();
    expect(() => stored.canonicalStoredNodeMap('node_A', [{ ...pointer, config_revision: { ...pointer.config_revision, sha256: '0'.repeat(64) } }])).toThrow();
  });

  test.each([
    '{"terrarium":"alpha","label":"Probe","channel":2}',
    '{\n "terrarium": "alpha",\n  "label": "Probe",\n  "channel": 2\n}\n',
    '{\r\n  "terrarium": "alpha",\r\n  "label": "Probe",\r\n  "channel": 2\r\n}\r\n',
    '{\n  "label": "Probe",\n  "terrarium": "alpha",\n  "channel": 2\n}\n',
    '{\n  "terrarium": "alpha",\n  "label": "Probe",\n  "channel": 2\n}\n\n',
  ])('rejects non-exact legacy config bytes', payload => {
    expect(() => stored.classifyStoredRevisionPair(revision('config_other', payload), pointer.calibration_revision, context)).toThrow();
  });

  test.each([
    ['0', '0'], ['-0', '1'], ['1.25', '-2.5'], ['1e-3', '2E+4']
  ])('accepts exact finite legacy calibration lexemes %s / %s', (temperature, humidity) => {
    const payload = `{\n  "temp_offset_c": ${temperature},\n  "humidity_offset_pct": ${humidity}\n}\n`;
    expect(stored.classifyStoredRevisionPair(pointer.config_revision, revision('calibration_other', payload), context)).toBe('legacy');
  });

  test.each([
    '{"temp_offset_c":0,"humidity_offset_pct":0}',
    '{\n "temp_offset_c": 0,\n  "humidity_offset_pct": 0\n}\n',
    '{\n  "humidity_offset_pct": 0,\n  "temp_offset_c": 0\n}\n',
    '{\n  "temp_offset_c": true,\n  "humidity_offset_pct": 0\n}\n',
    '{\n  "temp_offset_c": 01,\n  "humidity_offset_pct": 0\n}\n',
    '{\n  "temp_offset_c": 1e9999,\n  "humidity_offset_pct": 0\n}\n',
  ])('rejects non-exact or non-finite legacy calibration bytes', payload => {
    expect(() => stored.classifyStoredRevisionPair(pointer.config_revision, revision('calibration_other', payload), context)).toThrow();
  });

  test('accepts strict persisted pairs regardless of unique revision IDs and rejects mixed profiles', () => {
    const strictConfig = revision('config_unique_2', '{"channel":2,"terrarium":"alpha","label":"Probe"}');
    const strictCalibration = revision('calibration_unique_2', '{"temp_offset_c":0,"humidity_offset_pct":0}');
    expect(stored.classifyStoredRevisionPair(strictConfig, strictCalibration, context)).toBe('strict');
    expect(() => stored.classifyStoredRevisionPair(strictConfig, pointer.calibration_revision, context)).toThrow();
  });

  test('retains exact legacy payload bytes in deterministic outer bytes without mutation', () => {
    const input = structuredClone(pointer);
    const actual = stored.canonicalStoredNodeMap('node_A', [pointer]);
    expect(actual.profiles).toEqual(['legacy']);
    expect(actual.value.probes[0].config_revision.payload).toBe(config);
    expect(actual.value.probes[0].calibration_revision.payload).toBe(calibration);
    expect(input).toEqual(pointer);
    expect(stored.canonicalStoredNodeMap('node_A', [pointer]).bytes).toEqual(actual.bytes);
  });

  test('retained/start-fresh stored documents preserve the exact paired legacy pointer', () => {
    const entry={terrarium_id:'alpha',label:'Probe',old:pointer,new:pointer};
    const set=stored.canonicalStoredOperationSet({intent:'start_fresh',retained:[entry],replaced:[],added:[],removed:[]});
    expect(JSON.parse(set.bytes).retained[0].old.config_revision.payload).toBe(config);
    const auth=stored.canonicalStoredAuthorization({contract_version:'bw07-config-activation-v1',operation_id:'01234567-89ab-4cde-8123-456789abcdef',node_id:'node_A',intent:'start_fresh',request_sha256:'a'.repeat(64),operation_set_sha256:set.sha256,old_set:[pointer],new_set:[pointer],expires_at:Number.MAX_SAFE_INTEGER});
    expect(JSON.parse(auth.bytes).old_set[0].calibration_revision.payload).toBe(calibration);
  });

  test('stored boundary rejects malformed scalar, revision, context, and pointer inputs', () => {
    expect(() => stored.classifyStoredRevisionPair(null, pointer.calibration_revision, context)).toThrow();
    expect(() => stored.classifyStoredRevisionPair(pointer.config_revision, pointer.calibration_revision, null)).toThrow();
    expect(() => stored.classifyStoredRevisionPair({ ...pointer.config_revision, payload: '\ud800', sha256: sha('\ud800') }, pointer.calibration_revision, context)).toThrow();
    expect(() => stored.canonicalStoredNodeMap('node_A', Array(9).fill(pointer))).toThrow();
    expect(() => stored.canonicalStoredNodeMap('node_A', [{ ...pointer, producer_id: 'bad.id' }])).toThrow();
    expect(() => stored.normalizeStoredPointers([pointer, pointer])).toThrow();
    expect(() => stored.canonicalStoredOperationSet({ intent: 'bad', retained: [], replaced: [], added: [], removed: [] })).toThrow();
  });

  test('stored operation transitions and artifact envelopes enforce their contracts', () => {
    const strict = { ...pointer, config_revision: revision('strict-c', '{"channel":2,"terrarium":"alpha","label":"Probe"}'), calibration_revision: revision('strict-a', '{"temp_offset_c":0,"humidity_offset_pct":0}') };
    const replacement = { ...strict, generation_id: 'gen_2', fence: 2 };
    const entry = { terrarium_id: 'alpha', label: 'Probe', old: strict, new: replacement };
    expect(stored.canonicalStoredOperationSet({ intent: 'save', retained: [], replaced: [entry], added: [], removed: [] })).toEqual(expect.objectContaining({ bytes: expect.any(Buffer) }));
    expect(() => stored.canonicalStoredOperationSet({ intent: 'save', retained: [{ terrarium_id: 'alpha', label: 'Probe', old: pointer, new: replacement }], replaced: [], added: [], removed: [] })).toThrow();
    expect(() => stored.canonicalStoredOperationSet({ intent: 'start_fresh', retained: [], replaced: [{ ...entry, new: { ...replacement, config_revision: revision('other', '{"channel":2,"terrarium":"alpha","label":"Probe"}') } }], added: [], removed: [] })).toThrow();
    for (const fn of [stored.canonicalStoredAuthorization, stored.canonicalStoredGrant, stored.canonicalStoredReceipt]) expect(typeof fn).toBe('function');
    expect(() => stored.canonicalStoredGrant({ contract_version: 'wrong' })).toThrow();
  });
  test('stored grant and receipt canonicalize complete valid envelopes', () => {
    const strict = { ...pointer, config_revision: revision('strict-c', '{"channel":2,"terrarium":"alpha","label":"Probe"}'), calibration_revision: revision('strict-a', '{"temp_offset_c":0,"humidity_offset_pct":0}') };
    const grant = stored.canonicalStoredGrant({ contract_version: 'bw07-config-fence-grant-v1', operation_id: '01234567-89ab-4cde-8123-456789abcdef', node_id: 'node_A', authorization_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), old_set: [strict], new_set: [strict], granted_at_ms: 1, expires_at: Number.MAX_SAFE_INTEGER });
    expect(grant.bytes.at(-1)).toBe(10);
    const seals = [{ terrarium_id: 'alpha', label: 'Probe', producer_id: 'z', generation_id: 'g2', final_sequence: 2 }, { terrarium_id: 'alpha', label: 'Probe', producer_id: 'a', generation_id: 'g1', final_sequence: 1 }];
    const receipt = stored.canonicalStoredReceipt({ contract_version: 'bw07-config-transition-receipt-v1', operation_id: '01234567-89ab-4cde-8123-456789abcdef', request_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), authorization_sha256: 'c'.repeat(64), grant_sha256: 'd'.repeat(64), retained: [], new: [strict], old_seals: seals, local_committed_at: 2 });
    expect(receipt.value.old_seals.map(item => item.producer_id)).toEqual(['a', 'z']);
  });
  test('stored scalar, pointer, operation-set, and artifact negative branches fail closed', () => {
    const strict = { ...pointer, config_revision: revision('strict-c', '{"channel":2,"terrarium":"alpha","label":"Probe"}'), calibration_revision: revision('strict-a', '{"temp_offset_c":0,"humidity_offset_pct":0}') };
    for (const bad of [{ ...pointer, fence: 1.5 }, { ...pointer, config_revision: { ...pointer.config_revision, id: '' } }, { ...pointer, config_revision: { ...pointer.config_revision, payload: '\udc00', sha256: sha('\udc00') } }, { ...pointer, config_revision: { ...pointer.config_revision, payload: 'x'.repeat(513), sha256: sha('x'.repeat(513)) } }]) expect(() => stored.canonicalStoredNodeMap('node', [bad])).toThrow();
    expect(() => stored.classifyStoredRevisionPair(pointer.config_revision, pointer.calibration_revision, { ...context, channel: 1.5 })).toThrow();
    expect(() => stored.canonicalStoredNodeMap('node', [{ ...strict, config_revision: revision('bad-json', '{') }])).toThrow();
    expect(() => stored.canonicalStoredOperationSet({ intent: 'save', retained: {}, replaced: [], added: [], removed: [] })).toThrow();
    expect(() => stored.canonicalStoredOperationSet({ intent: 'save', retained: [{ terrarium_id: 'alpha', label: 'Probe', old: strict, new: strict }], replaced: [], added: [], removed: [{ terrarium_id: 'alpha', label: 'Probe', old: strict, new: null }] })).toThrow();
    expect(() => stored.canonicalStoredOperationSet({ intent: 'save', retained: [], replaced: [{ terrarium_id: 'alpha', label: 'Probe', old: strict, new: { ...strict, generation_id: 'gen_1' } }], added: [], removed: [] })).toThrow();
    expect(() => stored.canonicalStoredOperationSet({ intent: 'save', retained: [], replaced: [], added: [{ terrarium_id: 'alpha', label: 'Probe', old: null, new: pointer }], removed: [] })).toThrow();
    const auth = { contract_version: 'bw07-config-activation-v1', operation_id: '01234567-89ab-4cde-8123-456789abcdef', node_id: 'node', intent: 'save', request_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), old_set: [], new_set: [], expires_at: Number.MAX_SAFE_INTEGER };
    expect(() => stored.canonicalStoredAuthorization({ ...auth, intent: 'bad' })).toThrow();
    expect(() => stored.canonicalStoredAuthorization({ ...auth, expires_at: 1 })).toThrow();
    expect(() => stored.canonicalStoredReceipt({ contract_version: 'bw07-config-transition-receipt-v1', operation_id: auth.operation_id, request_sha256: 'a'.repeat(64), operation_set_sha256: 'b'.repeat(64), authorization_sha256: 'c'.repeat(64), grant_sha256: 'd'.repeat(64), retained: [], new: [], old_seals: 'bad', local_committed_at: 1 })).toThrow();
  });
  test('stored boundary rejects malformed ids, hashes, strings, contexts, kinds, and seals', () => {
    const strict={...pointer,config_revision:revision('strict-c','{"channel":2,"terrarium":"alpha","label":"Probe"}'),calibration_revision:revision('strict-a','{"temp_offset_c":0,"humidity_offset_pct":0}')};
    for(const bad of [null,{},'bad'])expect(()=>stored.canonicalStoredNodeMap('node',[bad])).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,id:'bad.id'},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,sha256:'bad'},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,payload:'x'.repeat(513),sha256:sha('x'.repeat(513))},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,payload:'x\ud800',sha256:sha('x\ud800')},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,payload:'x\udc00',sha256:sha('x\udc00')},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair(pointer.config_revision,pointer.calibration_revision,{...context,terrarium:'bad--slug'})).toThrow();
    expect(()=>stored.canonicalStoredNodeMap('node',[{...strict,config_revision:revision('no-channel','{"terrarium":"alpha","label":"Probe"}')}])).toThrow();
    expect(()=>stored.canonicalStoredNodeMap('node',[{...strict,label:'Other'}])).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[{terrarium_id:'alpha',label:'Probe',old:null,new:strict}],replaced:[],added:[],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[{terrarium_id:'alpha',label:'Probe',old:strict,new:{...strict,producer_id:'other',generation_id:'g2',fence:2}}],added:[],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[],added:[{terrarium_id:'alpha',label:'Probe',old:strict,new:strict}],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[],added:[],removed:[{terrarium_id:'alpha',label:'Probe',old:null,new:null}]})).toThrow();
    const receipt={contract_version:'bw07-config-transition-receipt-v1',operation_id:'01234567-89ab-4cde-8123-456789abcdef',request_sha256:'a'.repeat(64),operation_set_sha256:'b'.repeat(64),authorization_sha256:'c'.repeat(64),grant_sha256:'d'.repeat(64),retained:[],new:[],old_seals:[],local_committed_at:1};
    expect(()=>stored.canonicalStoredReceipt({...receipt,contract_version:'bad'})).toThrow();
    expect(()=>stored.canonicalStoredReceipt({...receipt,operation_id:'bad'})).toThrow();
    expect(()=>stored.canonicalStoredReceipt({...receipt,request_sha256:'bad'})).toThrow();
    expect(()=>stored.canonicalStoredReceipt({...receipt,local_committed_at:-1})).toThrow();
    expect(()=>stored.canonicalStoredReceipt({...receipt,old_seals:Array(9).fill({})})).toThrow();
    const seal={terrarium_id:'alpha',label:'Probe',producer_id:'p',generation_id:'g',final_sequence:1};
    expect(()=>stored.canonicalStoredReceipt({...receipt,old_seals:[seal,seal]})).toThrow();
    expect(()=>stored.canonicalStoredReceipt({...receipt,old_seals:[{...seal,final_sequence:-1}]})).toThrow();
  });
  test('stored boundary covers scalar defaults and every remaining transition guard', () => {
    const strict={...pointer,config_revision:revision('strict-c','{"channel":2,"terrarium":"alpha","label":"Probe"}'),calibration_revision:revision('strict-a','{"temp_offset_c":0,"humidity_offset_pct":0}')};
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,payload:1},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,payload:'',sha256:sha('')},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,payload:'x\x01',sha256:sha('x\x01')},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.classifyStoredRevisionPair({...pointer.config_revision,payload:'x'.repeat(513),sha256:sha('x'.repeat(513))},pointer.calibration_revision,context)).toThrow();
    expect(()=>stored.canonicalStoredNodeMap('node',[{...strict,fence:0}])).toThrow();
    expect(()=>stored.canonicalStoredNodeMap('node',[{...strict,terrarium_id:'bad--slug'}])).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[{terrarium_id:'alpha',label:'Probe',old:strict,new:{...strict,generation_id:'g2'}}],replaced:[],added:[],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[{terrarium_id:'alpha',label:'Probe',old:strict,new:{...strict,generation_id:'g2',fence:1}}],added:[],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[],added:[{terrarium_id:'alpha',label:'Probe',old:null,new:{...strict,fence:2}}],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[],added:[],removed:[{terrarium_id:'alpha',label:'Probe',old:strict,new:strict}]})).toThrow();
    const replacement={...strict,generation_id:'g2',fence:2};
    expect(()=>stored.canonicalStoredOperationSet({intent:'start_fresh',retained:[],replaced:[{terrarium_id:'alpha',label:'Probe',old:strict,new:replacement}],added:[],removed:[{terrarium_id:'beta',label:'B',old:{...strict,terrarium_id:'beta',label:'B'},new:null}]})).toThrow();
    const emojiConfig='{\n  "terrarium": "alpha",\n  "label": "😀",\n  "channel": 2\n}\n';const emojiCalibration='{\n  "temp_offset_c": 0,\n  "humidity_offset_pct": 0\n}\n';expect(stored.classifyStoredRevisionPair(revision('emoji-c',emojiConfig),revision('emoji-a',emojiCalibration),{channel:2,terrarium:'alpha',label:'😀'})).toBe('legacy');
    expect(()=>stored.canonicalStoredNodeMap('node',[strict,strict])).toThrow();
    expect(()=>stored.normalizeStoredPointers(Array(9).fill(strict))).toThrow();
    expect(()=>stored.normalizeStoredPointers([strict,{...strict,label:'Other'}])).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[],added:[{terrarium_id:'alpha',label:'Probe',old:null,new:{...pointer,config_revision:revision('legacy-new',config)}}],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[],replaced:[{terrarium_id:'alpha',label:'Probe',old:strict,new:{...pointer,generation_id:'g2',fence:2}}],added:[],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'start_fresh',retained:[],replaced:[{terrarium_id:'alpha',label:'Probe',old:strict,new:{...replacement,calibration_revision:revision('other-a','{"temp_offset_c":1,"humidity_offset_pct":0}')}}],added:[],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:[{terrarium_id:'other',label:'Probe',old:strict,new:strict}],replaced:[],added:[],removed:[]})).toThrow();
    expect(()=>stored.canonicalStoredOperationSet({intent:'save',retained:Array(9).fill({terrarium_id:'alpha',label:'Probe',old:strict,new:strict}),replaced:[],added:[],removed:[]})).toThrow();
    const sortedA={...strict,terrarium_id:'a',label:'A',config_revision:revision('a-c','{"channel":1,"terrarium":"a","label":"A"}')};
    expect(stored.canonicalStoredOperationSet({intent:'save',retained:[{terrarium_id:'alpha',label:'Probe',old:strict,new:strict},{terrarium_id:'a',label:'A',old:sortedA,new:sortedA}],replaced:[],added:[],removed:[]}).value.retained[0].terrarium_id).toBe('a');
    const receipt={contract_version:'bw07-config-transition-receipt-v1',operation_id:'01234567-89ab-4cde-8123-456789abcdef',request_sha256:'a'.repeat(64),operation_set_sha256:'b'.repeat(64),authorization_sha256:'c'.repeat(64),grant_sha256:'d'.repeat(64),retained:[],new:[],old_seals:[{terrarium_id:'alpha',label:'Probe',producer_id:'p',generation_id:'z',final_sequence:1},{terrarium_id:'alpha',label:'Probe',producer_id:'p',generation_id:'a',final_sequence:2}],local_committed_at:1};expect(stored.canonicalStoredReceipt(receipt).value.old_seals[0].generation_id).toBe('a');
    expect(()=>stored.canonicalStoredOperationSet({intent:'start_fresh',retained:[],replaced:[],added:[{terrarium_id:'alpha',label:'Probe',old:null,new:strict}],removed:[]})).toThrow(/start_fresh|strict/);
  });
});
