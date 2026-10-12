'use strict';

// This boundary is deliberately separate from sensor-assignment-canonical.  The latter
// describes new authoring; this module describes bytes which have already been persisted.
const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');

const NUMBER = '-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?';
const NUMBER_RE = new RegExp(`^${NUMBER}$`);
const REVISION_KEYS = ['id', 'sha256', 'payload'];
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;

function fail(message) {
  throw Object.assign(new Error(message), { code: 'SENSOR_ASSIGNMENT_STORED_CANONICAL_INVALID' });
}
function exactObject(value, keys, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) fail(`${name} has unexpected keys.`);
}
function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function id(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) fail(`${name} is invalid.`);
  return value;
}
function uuid(value) { if (typeof value !== 'string' || !UUID4.test(value)) fail('operation_id is invalid.'); return value; }
function hex(value, name) { if (typeof value !== 'string' || !HEX64.test(value)) fail(`${name} is invalid.`); return value; }
function integer(value, name, minimum) { if (!Number.isSafeInteger(value) || value < minimum) fail(`${name} is invalid.`); return value; }
function scalarString(value, name, allowLf) {
  if (typeof value !== 'string' || !value.length) fail(`${name} must be a string.`);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) fail(`${name} contains an unpaired surrogate.`);
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) fail(`${name} contains an unpaired surrogate.`);
    else if (code < 0x20 && !(allowLf && code === 0x0a) || code === 0x7f) fail(`${name} contains a forbidden control.`);
  }
  return value;
}
function contextOf(context) {
  if (!context || typeof context !== 'object') fail('Revision pair context is required.');
  if (!Number.isInteger(context.channel) || context.channel < 0 || context.channel > 7) fail('channel is invalid.');
  return { channel: context.channel, terrarium: canonical.normalizeTerrarium(context.terrarium), label: canonical.normalizeLabel(context.label) };
}
function revision(value, kind) {
  exactObject(value, REVISION_KEYS, `${kind} revision`);
  scalarString(value.payload, `${kind} payload`, true);
  const raw = Buffer.from(value.payload, 'utf8');
  const cap = kind === 'config' ? 512 : 128;
  if (raw.length > cap || hash(raw) !== value.sha256 || !/^[0-9a-f]{64}$/.test(value.sha256)) fail(`${kind} revision bytes are invalid.`);
  id(value.id, `${kind} revision id`);
  return { id: value.id, sha256: value.sha256, payload: value.payload, raw };
}
function legacyConfig(payload, context) {
  const expected = Buffer.concat([
    Buffer.from('{\n  "terrarium": '), canonical.jsonBytes(context.terrarium),
    Buffer.from(',\n  "label": '), canonical.jsonBytes(context.label),
    Buffer.from(',\n  "channel": '), Buffer.from(String(context.channel), 'ascii'), Buffer.from('\n}\n')
  ]).toString('utf8');
  return payload === expected;
}
function legacyCalibration(payload) {
  const match = /^\{\n  "temp_offset_c": (-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?),\n  "humidity_offset_pct": (-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\n\}\n$/.exec(payload);
  if (!match || !NUMBER_RE.test(match[1]) || !NUMBER_RE.test(match[2])) return false;
  return Number.isFinite(Number(match[1])) && Number.isFinite(Number(match[2]));
}
function classifyStoredRevisionPair(configRevision, calibrationRevision, context) {
  const scope = contextOf(context);
  const config = revision(configRevision, 'config');
  const calibration = revision(calibrationRevision, 'calibration');
  const strictConfig = config.payload === canonical.canonicalConfig(scope.channel, scope.terrarium, scope.label).toString('utf8');
  let strictCalibration = false;
  try { strictCalibration = calibration.payload === canonical.canonicalCalibration(JSON.parse(calibration.payload)).toString('utf8'); } catch (_) { strictCalibration = false; }
  const legacyConfigMatch = legacyConfig(config.payload, scope);
  const legacyCalibrationMatch = legacyCalibration(calibration.payload);
  if (strictConfig && strictCalibration) return 'strict';
  if (legacyConfigMatch && legacyCalibrationMatch) return 'legacy';
  fail('Revision pair is mixed or not a recognized persisted profile.');
}
function normalizeStoredPointer(value) {
  exactObject(value, ['terrarium_id', 'label', 'producer_id', 'generation_id', 'fence', 'config_revision', 'calibration_revision'], 'pointer');
  const terrarium_id = canonical.normalizeTerrarium(value.terrarium_id);
  const label = canonical.normalizeLabel(value.label);
  if (!Number.isSafeInteger(value.fence) || value.fence < 1 || Object.is(value.fence, -0)) fail('fence must be a positive safe integer.');
  const producer_id = id(value.producer_id, 'producer_id');
  const generation_id = id(value.generation_id, 'generation_id');
  const context = { channel: undefined, terrarium: terrarium_id, label };
  // Channel is persisted in the configuration payload, and is intentionally checked
  // before accepting either profile.
  const configText = value.config_revision.payload;
  let decoded;
  try { decoded = JSON.parse(configText); } catch (_) { fail('config payload is invalid JSON.'); }
  context.channel = decoded && Number.isInteger(decoded.channel) ? decoded.channel : -1;
  const profiles = classifyStoredRevisionPair(value.config_revision, value.calibration_revision, context);
  return { value: { terrarium_id, label, producer_id, generation_id, fence: value.fence, config_revision: { id: value.config_revision.id, sha256: value.config_revision.sha256, payload: value.config_revision.payload }, calibration_revision: { id: value.calibration_revision.id, sha256: value.calibration_revision.sha256, payload: value.calibration_revision.payload } }, profiles };
}
function canonicalStoredNodeMap(nodeId, pointers) {
  if (!Array.isArray(pointers) || pointers.length > 8) fail('Pointer array must contain at most eight pointers.');
  const normalized = pointers.map(normalizeStoredPointer).sort((a, b) => canonical.scopeCompare(a.value, b.value));
  const scopes = new Set();
  for (const pointer of normalized) {
    const scope = `${pointer.value.terrarium_id}\0${pointer.value.label}`;
    if (scopes.has(scope)) fail('Pointer scopes must be unique.');
    scopes.add(scope);
  }
  const value = { node_id: id(nodeId, 'node_id'), probes: normalized.map(item => item.value) };
  const bytes = canonical.jsonBytes(value);
  return { value, bytes, sha256: hash(bytes), profiles: normalized.map(item => item.profiles) };
}

function normalizeStoredPointers(pointers) {
  if (!Array.isArray(pointers) || pointers.length > 8) fail('Pointer array must contain at most eight pointers.');
  const normalized = pointers.map(normalizeStoredPointer).sort((a, b) => canonical.scopeCompare(a.value, b.value));
  const scopes = new Set();
  for (const pointer of normalized) { const scope=`${pointer.value.terrarium_id}\0${pointer.value.label}`; if(scopes.has(scope))fail('Pointer scopes must be unique.'); scopes.add(scope); }
  return normalized.map(item => item.value);
}
function normalizeStoredEntry(entry) {
  exactObject(entry, ['terrarium_id','label','old','new'], 'entry');
  const terrarium_id=canonical.normalizeTerrarium(entry.terrarium_id),label=canonical.normalizeLabel(entry.label);
  const oldResult=entry.old===null?null:normalizeStoredPointer(entry.old),newResult=entry.new===null?null:normalizeStoredPointer(entry.new);
  const old=oldResult&&oldResult.value,newPointer=newResult&&newResult.value;
  for(const pointer of [old,newPointer])if(pointer&&(pointer.terrarium_id!==terrarium_id||pointer.label!==label))fail('Entry scope does not match pointer.');
  return {value:{terrarium_id,label,old,new:newPointer},oldProfile:oldResult&&oldResult.profiles,newProfile:newResult&&newResult.profiles};
}
function canonicalStoredOperationSet(input) {
  exactObject(input,['intent','retained','replaced','added','removed'],'operation set');
  if(!['save','start_fresh'].includes(input.intent))fail('Operation intent is invalid.');
  const value={intent:input.intent};const scopes=new Set();
  for(const kind of ['retained','replaced','added','removed']){if(!Array.isArray(input[kind])||input[kind].length>8)fail(`${kind} is invalid.`);const normalized=input[kind].map(normalizeStoredEntry).sort((a,b)=>canonical.scopeCompare(a.value,b.value));value[kind]=normalized.map(item=>item.value);for(const item of normalized){const entry=item.value,scope=`${entry.terrarium_id}\0${entry.label}`;if(scopes.has(scope))fail('Operation scopes must be unique.');scopes.add(scope);if(kind==='retained'&&(!entry.old||!entry.new||!canonical.jsonBytes(entry.old).equals(canonical.jsonBytes(entry.new))))fail('Retained pointers differ.');if(kind==='replaced'&&(!entry.old||!entry.new||entry.old.producer_id!==entry.new.producer_id||entry.old.generation_id===entry.new.generation_id||entry.new.fence<=entry.old.fence))fail('Replacement is invalid.');if(kind==='added'&&(entry.old||!entry.new||entry.new.fence!==1))fail('Addition is invalid.');if(kind==='removed'&&(!entry.old||entry.new))fail('Removal is invalid.');if(kind==='added'&&item.newProfile!=='strict')fail('Added pointers must use strict PR5b revisions.');if(kind==='replaced'&&input.intent==='save'&&item.newProfile!=='strict')fail('Save replacements must use strict PR5b revisions.');}}
  const oldPointers=[...value.retained.map(x=>x.old),...value.replaced.map(x=>x.old),...value.removed.map(x=>x.old)],newPointers=[...value.retained.map(x=>x.new),...value.replaced.map(x=>x.new),...value.added.map(x=>x.new)];
  normalizeStoredPointers(oldPointers);normalizeStoredPointers(newPointers);
  if(input.intent==='start_fresh'){if(value.added.length||value.removed.length)fail('start_fresh cannot add or remove.');for(const entry of value.replaced){if(!canonical.jsonBytes(entry.old.config_revision).equals(canonical.jsonBytes(entry.new.config_revision))||!canonical.jsonBytes(entry.old.calibration_revision).equals(canonical.jsonBytes(entry.new.calibration_revision)))fail('start_fresh revisions differ.');}}
  const raw=canonical.jsonBytes(value);return{value,bytes:raw,sha256:hash(raw)};
}
function canonicalStoredAuthorization(input){return canonicalStoredArtifact(input,'bw07-config-activation-v1',['contract_version','operation_id','node_id','intent','request_sha256','operation_set_sha256','old_set','new_set','expires_at']);}
function canonicalStoredGrant(input){return canonicalStoredArtifact(input,'bw07-config-fence-grant-v1',['contract_version','operation_id','node_id','authorization_sha256','operation_set_sha256','old_set','new_set','granted_at_ms','expires_at']);}
function canonicalStoredReceipt(input){return canonicalStoredArtifact(input,'bw07-config-transition-receipt-v1',['contract_version','operation_id','request_sha256','operation_set_sha256','authorization_sha256','grant_sha256','retained','new','old_seals','local_committed_at']);}
function canonicalStoredArtifact(input,version,keys){exactObject(input,keys,'artifact');if(input.contract_version!==version)fail('Artifact version is invalid.');const normalized={};for(const key of keys){let value=input[key];if(key==='operation_id')value=uuid(value);else if(['request_sha256','operation_set_sha256','authorization_sha256','grant_sha256'].includes(key))value=hex(value,key);else if(key==='node_id')value=id(value,'node_id');else if(key==='intent'&&!['save','start_fresh'].includes(value))fail('intent is invalid.');else if(['old_set','new_set','retained','new'].includes(key))value=normalizeStoredPointers(value);else if(key==='expires_at'&&value!==Number.MAX_SAFE_INTEGER)fail('expires_at is invalid.');else if(key==='granted_at_ms')value=integer(value,'granted_at_ms',0);else if(key==='local_committed_at')value=integer(value,'local_committed_at',0);else if(key==='old_seals'){if(!Array.isArray(value)||value.length>8)fail('old_seals is invalid.');const seen=new Set();value=value.map(seal=>{exactObject(seal,['terrarium_id','label','producer_id','generation_id','final_sequence'],'seal');const item={terrarium_id:canonical.normalizeTerrarium(seal.terrarium_id),label:canonical.normalizeLabel(seal.label),producer_id:id(seal.producer_id,'producer_id'),generation_id:id(seal.generation_id,'generation_id'),final_sequence:integer(seal.final_sequence,'final_sequence',0)};const identity=`${item.producer_id}\0${item.generation_id}`;if(seen.has(identity))fail('old_seals duplicate.');seen.add(identity);return item;}).sort((a,b)=>canonical.utf8Compare(a.producer_id,b.producer_id)||canonical.utf8Compare(a.generation_id,b.generation_id));}normalized[key]=value;}const raw=Buffer.concat([canonical.jsonBytes(normalized),Buffer.from('\n')]);return{value:normalized,bytes:raw,sha256:hash(raw)};}

module.exports = { canonicalStoredNodeMap, canonicalStoredOperationSet, canonicalStoredAuthorization, canonicalStoredGrant, canonicalStoredReceipt, normalizeStoredPointers, classifyStoredRevisionPair };
