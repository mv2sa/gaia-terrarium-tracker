'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');
const stored = require('./sensor-assignment-stored-canonical');

const LIMITS = Object.freeze({ fetchRequest:1024,fetchResponse:16384,ackRequest:16384,ackResponse:65536,receiptRequest:32768,receiptResponse:4096 });
const MODES = Object.freeze({ fetch:'config-transition-fetch',ack:'config-transition-ack',receipt:'config-transition-receipt' });
const KEYS = Object.freeze({
  fetch:['mode','protocol_version','node_id','allow_publish'],
  ack:['mode','protocol_version','node_id','operation_id','request_sha256','operation_set_sha256','staged'],
  receipt:['mode','protocol_version','node_id','operation_id','receipt','receipt_sha256','signing_credential_id','signature'],
  operation:['operation_id','node_id','intent','base_version','desired_version','request_sha256','created_at','published_at','retained','replaced','added','removed','operation_set_sha256'],
  fetchResponse:['mode','protocol_version','operation','operation_sha256','signing_credential_id','signature'],
  ackResponse:['mode','protocol_version','node_id','operation_id','operation_set_sha256','authorization','grant'],
  receiptResponse:['mode','protocol_version','node_id','operation_id','receipt_sha256','committed','state'],
  envelope:['artifact','sha256','signing_credential_id','signature']
});

function fail(code='SENSOR_PROVISIONING_INVALID',status=400){throw Object.assign(new Error(code),{code,status});}
function exact(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).join('\0')!==keys.join('\0'))fail();}
function decode(bytes){try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(bytes);}catch(_){fail();}}
function hash(bytes){return crypto.createHash('sha256').update(bytes).digest('hex');}
function json(value){return canonical.jsonBytes(value);}
function lengthPrefixed(...parts){return Buffer.concat(parts.map(part=>{const value=Buffer.from(part,'utf8'),length=Buffer.alloc(8);length.writeBigUInt64BE(BigInt(value.length));return Buffer.concat([length,value]);}));}
function hmac(secret,...parts){return crypto.createHmac('sha256',secret).update(lengthPrefixed(...parts)).digest('hex');}
function hex(value,name){return canonical.normalizeHash(value,name);}
function signature(value){if(typeof value!=='string'||!/^[0-9a-f]{64}$/.test(value))fail();return value;}
function normalizeStaged(values){if(!Array.isArray(values)||values.length>8)fail();return stored.normalizeStoredPointers(values);}
function checkRequestSize(length,kind){if(length>LIMITS[`${kind}Request`])fail('SENSOR_NODE_BODY_TOO_LARGE',413);}
function canonicalReceiptString(value){
  if(typeof value!=='string'||!value.endsWith('\n'))fail();
  let parsed;try{parsed=JSON.parse(value.slice(0,-1));}catch(_){fail();}
  const receipt=stored.canonicalStoredReceipt(parsed);if(!receipt.bytes.equals(Buffer.from(value)))fail();return receipt;
}
function parseRequest(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length>LIMITS.receiptRequest)fail('SENSOR_NODE_BODY_TOO_LARGE',413);
  const text=decode(bytes);let value;try{value=JSON.parse(text);}catch(_){fail();}
  const mode=value&&value.mode,kind=mode===MODES.fetch?'fetch':mode===MODES.ack?'ack':mode===MODES.receipt?'receipt':null;if(!kind)fail();
  exact(value,KEYS[kind]);if(value.protocol_version!=='v3')fail();canonical.normalizeId(value.node_id,'node_id');
  if(kind==='fetch'){if(typeof value.allow_publish!=='boolean')fail();}
  if(kind==='ack'){canonical.normalizeUuid(value.operation_id);hex(value.request_sha256,'request_sha256');hex(value.operation_set_sha256,'operation_set_sha256');value={...value,staged:normalizeStaged(value.staged)};}
  if(kind==='receipt'){canonical.normalizeUuid(value.operation_id);const receipt=canonicalReceiptString(value.receipt);hex(value.receipt_sha256,'receipt_sha256');if(hash(receipt.bytes)!==value.receipt_sha256)fail();canonical.normalizeId(value.signing_credential_id,'signing_credential_id');signature(value.signature);}
  const canonicalBytes=json(value);checkRequestSize(bytes.length,kind);if(!canonicalBytes.equals(bytes))fail();return value;
}
function canonicalOperation(value){exact(value,KEYS.operation);canonical.normalizeUuid(value.operation_id);canonical.normalizeId(value.node_id,'node_id');if(!['save','start_fresh'].includes(value.intent))fail();hex(value.base_version,'base_version');hex(value.desired_version,'desired_version');hex(value.request_sha256,'request_sha256');hex(value.operation_set_sha256,'operation_set_sha256');if(!Number.isSafeInteger(value.created_at)||!Number.isSafeInteger(value.published_at))fail();const set=stored.canonicalStoredOperationSet({intent:value.intent,retained:value.retained,replaced:value.replaced,added:value.added,removed:value.removed}).value;return{...value,...set};}
function artifactEnvelope(artifact,signingCredentialId,secret,domain,operationId){const bytes=Buffer.from(artifact),sha256=hash(bytes);return{artifact:bytes.toString('utf8'),sha256,signing_credential_id:canonical.normalizeId(signingCredentialId,'signing_credential_id'),signature:hmac(secret,domain,operationId,signingCredentialId,sha256)};}
function responseBytes(value,kind){exact(value,KEYS[`${kind}Response`]);const bytes=json(value);if(bytes.length>LIMITS[`${kind}Response`])fail('SENSOR_PROVISIONING_RESPONSE_TOO_LARGE',503);return bytes;}

module.exports={LIMITS,MODES,parseRequest,checkRequestSize,canonicalOperation,json,hash,hmac,artifactEnvelope,responseBytes};
