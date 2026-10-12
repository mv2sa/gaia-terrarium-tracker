'use strict';

const crypto=require('crypto');const {execFileSync}=require('child_process');const canonical=require('../lib/sensor-assignment-canonical');const v3=require('../lib/sensor-assignment-v3-canonical');
const uuid='01234567-89ab-4cde-8123-456789abcdef',hex='a'.repeat(64);
const payload='{"channel":0,"terrarium":"terra","label":"temp"}',calibration='{"temp_offset_c":0,"humidity_offset_pct":0}';
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const pointer={terrarium_id:'terra',label:'temp',producer_id:'p',generation_id:'g',fence:1,config_revision:{id:'c',sha256:sha(payload),payload},calibration_revision:{id:'a',sha256:sha(calibration),payload:calibration}};
const receipt=canonical.canonicalReceipt({contract_version:'bw07-config-transition-receipt-v1',operation_id:uuid,request_sha256:hex,operation_set_sha256:hex,authorization_sha256:hex,grant_sha256:hex,retained:[],new:[pointer],old_seals:[],local_committed_at:1});

test('parses exact fetch, ACK, and receipt request bytes',()=>{
  const fetch=Buffer.from('{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":true}');expect(v3.parseRequest(fetch)).toEqual({mode:v3.MODES.fetch,protocol_version:'v3',node_id:'node',allow_publish:true});
  const ack={mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:uuid,request_sha256:hex,operation_set_sha256:hex,staged:[pointer]};expect(v3.parseRequest(v3.json(ack))).toEqual(ack);
  const request={mode:v3.MODES.receipt,protocol_version:'v3',node_id:'node',operation_id:uuid,receipt:receipt.bytes.toString(),receipt_sha256:receipt.sha256,signing_credential_id:'cred',signature:'b'.repeat(64)};expect(v3.parseRequest(v3.json(request))).toEqual(request);
});

test.each([
  Buffer.from('{'),Buffer.from('\ufeff{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":true}'),
  Buffer.from('{"protocol_version":"v3","mode":"config-transition-fetch","node_id":"node","allow_publish":true}'),
  Buffer.from('{"mode":"unknown","protocol_version":"v3"}'),Buffer.from([0xff]),
])('rejects malformed/noncanonical request %#',bytes=>expect(()=>v3.parseRequest(bytes)).toThrow(expect.objectContaining({code:'SENSOR_PROVISIONING_INVALID'})));

test('rejects mode fields, hashes, pointers, receipts, signatures, and actual encoded caps',()=>{
  const fetch={mode:v3.MODES.fetch,protocol_version:'v3',node_id:'node',allow_publish:true};expect(()=>v3.parseRequest(v3.json({...fetch,extra:true}))).toThrow();expect(()=>v3.parseRequest(v3.json({...fetch,allow_publish:'true'}))).toThrow();
  const ack={mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:uuid,request_sha256:hex,operation_set_sha256:hex,staged:[pointer]};expect(()=>v3.parseRequest(v3.json({...ack,request_sha256:'bad'}))).toThrow();expect(()=>v3.parseRequest(v3.json({...ack,staged:{}}))).toThrow();
  const r={mode:v3.MODES.receipt,protocol_version:'v3',node_id:'node',operation_id:uuid,receipt:receipt.bytes.toString(),receipt_sha256:receipt.sha256,signing_credential_id:'cred',signature:'b'.repeat(64)};expect(()=>v3.parseRequest(v3.json({...r,receipt:'{}'}))).toThrow();expect(()=>v3.parseRequest(v3.json({...r,signature:'bad'}))).toThrow();
  expect(()=>v3.parseRequest(v3.json({...r,receipt:'{\n'}))).toThrow();expect(()=>v3.parseRequest(v3.json({...r,receipt_sha256:'0'.repeat(64)}))).toThrow();
  expect(()=>v3.parseRequest(Buffer.alloc(v3.LIMITS.receiptRequest+1,32))).toThrow(expect.objectContaining({status:413}));for(const kind of ['fetch','ack','receipt']){expect(()=>v3.checkRequestSize(v3.LIMITS[`${kind}Request`]+1,kind)).toThrow(expect.objectContaining({status:413}));expect(()=>v3.checkRequestSize(v3.LIMITS[`${kind}Request`],kind)).not.toThrow();}
  const huge={...ack,staged:Array.from({length:8},(_,i)=>({...pointer,terrarium_id:`t${i}`,label:'😀'.repeat(64),producer_id:`p${i}`,generation_id:`g${i}`,config_revision:{...pointer.config_revision,id:`c${i}`,payload:`{"channel":${i},"terrarium":"t${i}","label":"${'😀'.repeat(64)}"}`,sha256:sha(`{"channel":${i},"terrarium":"t${i}","label":"${'😀'.repeat(64)}"}`)},calibration_revision:{...pointer.calibration_revision,id:`a${i}`}}))};expect(v3.parseRequest(v3.json(huge)).staged).toHaveLength(8);
});

test('rejects non-buffer, BOM, wrong protocol and invalid receipt body hash',()=>{expect(()=>v3.parseRequest('x')).toThrow(expect.objectContaining({status:413}));const bom=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from('{"mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":true}')]);expect(()=>v3.parseRequest(bom)).toThrow();expect(()=>v3.parseRequest(v3.json({mode:v3.MODES.fetch,protocol_version:'v2',node_id:'node',allow_publish:true}))).toThrow();});
test('rejects JSON scalars and noncanonical but semantically valid bytes',()=>{expect(()=>v3.parseRequest(Buffer.from('null'))).toThrow();expect(()=>v3.parseRequest(Buffer.from('{ "mode":"config-transition-fetch","protocol_version":"v3","node_id":"node","allow_publish":true}'))).toThrow();});
test('rejects semantically valid but noncanonical receipt artifact bytes',()=>{const spaced=`${JSON.stringify(JSON.parse(receipt.bytes),null,2)}\n`,request={mode:v3.MODES.receipt,protocol_version:'v3',node_id:'node',operation_id:uuid,receipt:spaced,receipt_sha256:sha(spaced),signing_credential_id:'cred',signature:'b'.repeat(64)};expect(()=>v3.parseRequest(v3.json(request))).toThrow();});

test('canonical operation and response bytes enforce exact contracts and caps',()=>{
  const operation={operation_id:uuid,node_id:'node',intent:'save',base_version:hex,desired_version:hex,request_sha256:hex,created_at:1,published_at:2,retained:[],replaced:[],added:[],removed:[],operation_set_sha256:hex};expect(v3.canonicalOperation(operation)).toEqual(operation);expect(()=>v3.canonicalOperation({...operation,extra:1})).toThrow();
  const response={mode:v3.MODES.fetch,protocol_version:'v3',operation:null,operation_sha256:sha('null'),signing_credential_id:'cred',signature:'b'.repeat(64)};expect(v3.responseBytes(response,'fetch')).toEqual(v3.json(response));expect(()=>v3.responseBytes({...response,padding:'x'},'fetch')).toThrow();expect(()=>v3.responseBytes({...response,operation:'x'.repeat(17000)},'fetch')).toThrow(expect.objectContaining({code:'SENSOR_PROVISIONING_RESPONSE_TOO_LARGE'}));
  expect(v3.LIMITS.ackResponse).toBe(65536);expect(v3.LIMITS.fetchResponse).toBe(16384);expect(v3.LIMITS.receiptResponse).toBe(4096);
  const ack={mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:uuid,operation_set_sha256:hex,authorization:'',grant:''};
  const base=v3.json(ack).length, accepted={...ack,authorization:'a'.repeat(65536-base)};
  expect(v3.responseBytes(accepted,'ack').length).toBe(65536);
  expect(()=>v3.responseBytes({...accepted,authorization:accepted.authorization+'a'},'ack')).toThrow(expect.objectContaining({code:'SENSOR_PROVISIONING_RESPONSE_TOO_LARGE'}));
  expect(()=>v3.canonicalOperation({...operation,intent:'bad'})).toThrow();expect(()=>v3.canonicalOperation({...operation,created_at:1.5})).toThrow();expect(()=>v3.canonicalOperation({...operation,base_version:'bad'})).toThrow();
});

test('Python and Node publish the same bounded ACK response limit',()=>{
  const value=execFileSync('python3',['-c',"from sensors.sensor_provisioning import V3_ACK_RESPONSE_LIMIT; print(V3_ACK_RESPONSE_LIMIT)"],{encoding:'utf8',cwd:require('path').join(__dirname,'..')}).trim();expect(Number(value)).toBe(v3.LIMITS.ackResponse);
});

test('length-prefix, HMAC, envelope and Python vectors are exact',()=>{
  const script="import struct,hmac,hashlib; b=struct.pack('>Q',len('é'.encode()))+'é'.encode()+struct.pack('>Q',len('😀'.encode()))+'😀'.encode();print(hmac.new(bytes([7])*32,b,hashlib.sha256).hexdigest())",secret=Buffer.alloc(32,7);expect(v3.hmac(secret,'é','😀')).toBe(execFileSync('python3',['-c',script],{encoding:'utf8'}).trim());const envelope=v3.artifactEnvelope(receipt.bytes,'cred',secret,'domain',uuid);expect(envelope).toEqual({artifact:receipt.bytes.toString(),sha256:receipt.sha256,signing_credential_id:'cred',signature:v3.hmac(secret,'domain',uuid,'cred',receipt.sha256)});
  expect(()=>v3.artifactEnvelope(receipt.bytes,'bad.id',secret,'domain',uuid)).toThrow();
});

test('ACK, publication, and receipt preserve approved migrated legacy pointers for start-fresh',()=>{const config='{\n  "terrarium": "terra",\n  "label": "temp",\n  "channel": 0\n}\n',cal='{\n  "temp_offset_c": -0.25,\n  "humidity_offset_pct": 1e-3\n}\n',legacy={...pointer,config_revision:{id:'legacy-c',sha256:sha(config),payload:config},calibration_revision:{id:'legacy-a',sha256:sha(cal),payload:cal}},next={...legacy,generation_id:'g2',fence:2},ack={mode:v3.MODES.ack,protocol_version:'v3',node_id:'node',operation_id:uuid,request_sha256:hex,operation_set_sha256:hex,staged:[next]};expect(v3.parseRequest(v3.json(ack)).staged[0].calibration_revision.payload).toBe(cal);const operation={operation_id:uuid,node_id:'node',intent:'start_fresh',base_version:hex,desired_version:hex,request_sha256:hex,created_at:1,published_at:2,retained:[],replaced:[{terrarium_id:'terra',label:'temp',old:legacy,new:next}],added:[],removed:[],operation_set_sha256:hex};expect(v3.canonicalOperation(operation).replaced[0].new.config_revision.payload).toBe(config);const legacyReceipt=require('../lib/sensor-assignment-stored-canonical').canonicalStoredReceipt({contract_version:'bw07-config-transition-receipt-v1',operation_id:uuid,request_sha256:hex,operation_set_sha256:hex,authorization_sha256:hex,grant_sha256:hex,retained:[],new:[next],old_seals:[],local_committed_at:1}),request={mode:v3.MODES.receipt,protocol_version:'v3',node_id:'node',operation_id:uuid,receipt:legacyReceipt.bytes.toString(),receipt_sha256:legacyReceipt.sha256,signing_credential_id:'cred',signature:'b'.repeat(64)};expect(v3.parseRequest(v3.json(request)).receipt).toBe(legacyReceipt.bytes.toString());});
