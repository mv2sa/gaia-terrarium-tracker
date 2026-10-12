'use strict';

const crypto=require('crypto');
const storedCanonical=require('../sensor-assignment-stored-canonical');
const {MODES,canonicalOperation,json,hash,hmac,artifactEnvelope,responseBytes}=require('../sensor-assignment-v3-canonical');

function fail(code,status=400,retryable=false){throw Object.assign(new Error(code),{code,status,retryable});}
function createSensorAssignmentMachine({withAssignmentRequest,readSecret,resolveActiveSigner,assignmentPublishEnabled=false,now=Date.now,audit,onAuditError}={}){
  if(typeof withAssignmentRequest!=='function'){const unavailable=()=>fail('SENSOR_ASSIGNMENT_V8_UNAVAILABLE',503,true);return Object.freeze({fetch:unavailable,acknowledge:unavailable,receipt:unavailable});}
  const auditAfter=(fields)=>{try{if(audit)audit(fields);}catch(error){if(onAuditError)onAuditError(error,fields);}};
  const run=(callback,transport)=>withAssignmentRequest((domain,authorityService)=>{
    if(!transport)return callback(domain);
    if(!authorityService)fail('SENSOR_ASSIGNMENT_V8_UNAVAILABLE',503,true);
    const release=authorityService.admitIngest();
    try{
      authorityService.claimAuthenticatedNonce({credentialId:transport.credentialId,nodeId:transport.nodeId,nonce:transport.nonce,timestampSeconds:transport.timestampSeconds,expiresAtMs:transport.expiresAtMs,lease:release.lease});
      authorityService.authorizeCredential({credentialId:transport.credentialId,nodeId:transport.nodeId,route:'provisioning',lease:release.lease});
      return callback(domain);
    }finally{release();}
  });
  const signerId=value=>typeof value==='string'?value:value&&value.credentialId;
  const secret=id=>{const value=typeof readSecret==='function'&&readSecret({credentialId:id});if(!value)fail('SENSOR_ASSIGNMENT_SIGNER_UNAVAILABLE',503);return value;};
  const envelope=(bytes,id,domain,operationId)=>artifactEnvelope(bytes,id,secret(id),domain,operationId);
  function activeSigner(nodeId,domain){const id=signerId(resolveActiveSigner&&resolveActiveSigner({nodeId,domain}));if(!id)fail('SENSOR_ASSIGNMENT_SIGNER_UNAVAILABLE',503);return id;}
  function fetch(input,transport){return run(domain=>{
    const result=domain.fetchTransition({nodeId:input.node_id,allowPublish:input.allow_publish,publicationEnabled:Boolean(assignmentPublishEnabled),createPublication:transition=>{
      const id=activeSigner(input.node_id,domain),operation=canonicalOperation(transition),bytes=json(operation),sha256=hash(bytes),signature=hmac(secret(id),'bw07-config-transition-fetch-v1',input.node_id,sha256);
      return{signingCredentialId:id,publicationBlob:bytes,publicationHash:sha256,signature};
    }});
    if(result){const operation=JSON.parse(result.publication_blob.toString('utf8')),response={mode:MODES.fetch,protocol_version:'v3',operation,operation_sha256:result.publication_hash,signing_credential_id:result.publication_signer,signature:result.publication_signature};return{value:response,bytes:responseBytes(response,'fetch'),responseSignerId:activeSigner(input.node_id,domain)};}
    const id=activeSigner(input.node_id,domain),operationSha=hash(Buffer.from('null')),response={mode:MODES.fetch,protocol_version:'v3',operation:null,operation_sha256:operationSha,signing_credential_id:id,signature:hmac(secret(id),'bw07-config-transition-fetch-v1',input.node_id,operationSha)};return{value:response,bytes:responseBytes(response,'fetch'),responseSignerId:id};
  },transport);}
  function artifactResponse(stored,operationId,nodeId,setHash){const authorization={artifact:stored.authorization_blob.toString('utf8'),sha256:stored.authorization_hash,signing_credential_id:stored.signing_credential_id,signature:stored.authorization_signature},grant={artifact:stored.grant_blob.toString('utf8'),sha256:stored.grant_hash,signing_credential_id:stored.signing_credential_id,signature:stored.grant_signature};const value={mode:MODES.ack,protocol_version:'v3',node_id:nodeId,operation_id:operationId,operation_set_sha256:setHash,authorization,grant};return{value,bytes:responseBytes(value,'ack')};}
  function acknowledge(input,transport){return run(domain=>{
    const transition=domain.getOperation(input.operation_id);if(!transition||transition.node_id!==input.node_id)fail('SENSOR_ASSIGNMENT_ACK_CONFLICT');
    const prior=domain.getAcknowledgment(input.operation_id);if(prior){domain.acknowledgeTransition({operationId:input.operation_id,requestSha256:input.request_sha256,operationSetSha256:input.operation_set_sha256,staged:input.staged,authorizationBlob:prior.authorization_blob,authorizationHash:prior.authorization_hash,authorizationSignature:prior.authorization_signature,grantBlob:prior.grant_blob,grantHash:prior.grant_hash,grantSignature:prior.grant_signature,signingCredentialId:prior.signing_credential_id});return{...artifactResponse(prior,input.operation_id,input.node_id,input.operation_set_sha256),responseSignerId:activeSigner(input.node_id,domain)};}
    if(input.request_sha256!==transition.request_hash||input.operation_set_sha256!==transition.operation_set_hash)fail('SENSOR_ASSIGNMENT_ACK_CONFLICT');const set=JSON.parse(transition.operation_set_blob),oldSet=[...set.retained,...set.replaced,...set.removed].map(entry=>entry.old).filter(Boolean),newSet=[...set.retained,...set.replaced,...set.added].map(entry=>entry.new).filter(Boolean),id=transition.pinned_credential_id,authorization=storedCanonical.canonicalStoredAuthorization({contract_version:'bw07-config-activation-v1',operation_id:input.operation_id,node_id:input.node_id,intent:transition.intent,request_sha256:transition.request_hash,operation_set_sha256:transition.operation_set_hash,old_set:oldSet,new_set:newSet,expires_at:Number.MAX_SAFE_INTEGER}),authorizationEnvelope=envelope(authorization.bytes,id,'bw07-config-activation-v1',input.operation_id),grant=storedCanonical.canonicalStoredGrant({contract_version:'bw07-config-fence-grant-v1',operation_id:input.operation_id,node_id:input.node_id,authorization_sha256:authorization.sha256,operation_set_sha256:transition.operation_set_hash,old_set:oldSet,new_set:newSet,granted_at_ms:now(),expires_at:Number.MAX_SAFE_INTEGER}),grantEnvelope=envelope(grant.bytes,id,'bw07-config-fence-grant-v1',input.operation_id);
    domain.acknowledgeTransition({operationId:input.operation_id,requestSha256:input.request_sha256,operationSetSha256:input.operation_set_sha256,staged:input.staged,authorizationBlob:authorization.bytes,authorizationHash:authorization.sha256,authorizationSignature:authorizationEnvelope.signature,grantBlob:grant.bytes,grantHash:grant.sha256,grantSignature:grantEnvelope.signature,signingCredentialId:id});return{...artifactResponse({authorization_blob:authorization.bytes,authorization_hash:authorization.sha256,authorization_signature:authorizationEnvelope.signature,grant_blob:grant.bytes,grant_hash:grant.sha256,grant_signature:grantEnvelope.signature,signing_credential_id:id},input.operation_id,input.node_id,input.operation_set_sha256),responseSignerId:activeSigner(input.node_id,domain)};
  },transport);}
  function receipt(input,transport){return run(domain=>{
    const transition=domain.getOperation(input.operation_id);if(!transition||transition.node_id!==input.node_id)fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT');const expected=hmac(secret(input.signing_credential_id),'bw07-config-transition-receipt-v1',input.operation_id,input.receipt_sha256),left=Buffer.from(expected,'hex'),right=Buffer.from(input.signature,'hex');if(left.length!==right.length||!crypto.timingSafeEqual(left,right))fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT');
    domain.acceptReceipt({operationId:input.operation_id,receiptBlob:Buffer.from(input.receipt),receiptHash:input.receipt_sha256,acceptedTransportSigner:input.signing_credential_id,signature:input.signature});const auditFields={operationId:input.operation_id,nodeId:input.node_id,setHash:transition.operation_set_hash,receiptHash:input.receipt_sha256};let committed;try{committed=domain.commitAcceptedReceipt({operationId:input.operation_id});}catch(error){if(error.code==='SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED'){domain.blockReceiptCommit(input.operation_id);auditAfter({event:'sensor_assignment_blocked',outcome:'failure',...auditFields});}throw error;}auditAfter({event:'sensor_assignment_activated',outcome:'success',...auditFields});const value={mode:MODES.receipt,protocol_version:'v3',node_id:input.node_id,operation_id:input.operation_id,receipt_sha256:input.receipt_sha256,committed:Boolean(committed&&committed.committed),state:committed&&committed.committed?'committed':'switched'};return{value,bytes:responseBytes(value,'receipt'),responseSignerId:activeSigner(input.node_id,domain)};
  },transport);}
  return Object.freeze({fetch,acknowledge,receipt});
}
module.exports={createSensorAssignmentMachine};
