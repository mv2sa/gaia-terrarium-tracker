'use strict';

const crypto = require('crypto');

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_CALIBRATION = Object.freeze({ temp_offset_c: 0, humidity_offset_pct: 0 });
const KEYS = Object.freeze({
  probe: ['channel', 'terrarium', 'label'], scope: ['terrarium', 'label'], request: ['operation_id', 'node_id', 'base_version', 'intent', 'history_policy', 'probes', 'reset_scopes', 'confirm_remove_all'],
  node: ['node_id', 'probes'], revision: ['id', 'sha256', 'payload'], pointer: ['terrarium_id', 'label', 'producer_id', 'generation_id', 'fence', 'config_revision', 'calibration_revision'], entry: ['terrarium_id', 'label', 'old', 'new'], set: ['intent', 'retained', 'replaced', 'added', 'removed']
});

function fail(message, code = 'SENSOR_ASSIGNMENT_CANONICAL_INVALID') { throw Object.assign(new Error(message), { code }); }
function ownKeys(value) { return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : []; }
function exact(value, keys, name) { if (ownKeys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) fail(`${name} has unexpected keys.`); }
function trimAscii(value) { return value.replace(/^[\x09\x0a\x0d\x20]+|[\x09\x0a\x0d\x20]+$/g, ''); }
function validString(value, name, trim, limit = 64) {
  if (typeof value !== 'string') fail(`${name} must be a string.`);
  if (trim) value = trimAscii(value);
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) { if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) fail(`${name} contains an unpaired surrogate.`); i += 1; }
    else if (c >= 0xdc00 && c <= 0xdfff) fail(`${name} contains an unpaired surrogate.`);
    else if (c < 0x20 || c === 0x7f) fail(`${name} contains a forbidden control.`);
    count += 1;
  }
  if (!count || count > limit) fail(`${name} must contain 1-${limit} Unicode scalar values.`);
  return value;
}
function normalizeTerrarium(value) { const s = validString(value, 'terrarium', true); const folded = s.replace(/[A-Z]/g, c => c.toLowerCase()); if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(folded)) fail('terrarium must be an ASCII slug.'); return folded; }
function normalizeLabel(value) { return validString(value, 'label', true); }
function normalizeId(value, name = 'id') { if (typeof value !== 'string' || !ID.test(value)) fail(`${name} is invalid.`); return value; }
function safeInt(value, name) { if (!Number.isSafeInteger(value) || Object.is(value, -0)) fail(`${name} must be a minimal safe integer.`); return value; }
function jsonString(value) {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) { const c = value.charCodeAt(i); if (c >= 0xd800 && c <= 0xdbff) { if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) fail('Unpaired surrogate.'); i += 1; out += value[i - 1] + value[i]; continue; } if (c >= 0xdc00 && c <= 0xdfff) fail('Unpaired surrogate.'); const ch = value[i]; if (ch === '"') out += '\\"'; else if (ch === '\\') out += '\\\\'; else if (c === 8) out += '\\b'; else if (c === 9) out += '\\t'; else if (c === 10) out += '\\n'; else if (c === 12) out += '\\f'; else if (c === 13) out += '\\r'; else if (c < 0x20) out += `\\u00${c.toString(16).padStart(2, '0')}`; else out += ch; }
  return `${out}"`;
}
function jsonValue(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return jsonString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(safeInt(value, 'number'));
  if (Array.isArray(value)) return `[${value.map(jsonValue).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).map(k => `${jsonString(k)}:${jsonValue(value[k])}`).join(',')}}`;
  fail('Unsupported canonical JSON value.');
}
function bytes(value) { return Buffer.from(jsonValue(value), 'utf8'); }
function result(value, raw) { return { value, bytes: raw, sha256: crypto.createHash('sha256').update(raw).digest('hex') }; }
function document(value, lf = false) { const raw = bytes(value); return result(value, lf ? Buffer.concat([raw, Buffer.from('\n')]) : raw); }
function hashBytes(raw) { return crypto.createHash('sha256').update(raw).digest('hex'); }
function utf8Compare(a, b) { return Buffer.compare(Buffer.from(a), Buffer.from(b)); }
function scopeCompare(a, b) { return utf8Compare(a.terrarium || a.terrarium_id, b.terrarium || b.terrarium_id) || utf8Compare(a.label, b.label); }
function normalizeProbe(value) { exact(value, KEYS.probe, 'probe'); if (!Number.isInteger(value.channel) || value.channel < 0 || value.channel > 7) fail('channel is invalid.'); return { channel: value.channel, terrarium: normalizeTerrarium(value.terrarium), label: normalizeLabel(value.label) }; }
function normalizeScope(value) { exact(value, KEYS.scope, 'scope'); return { terrarium: normalizeTerrarium(value.terrarium), label: normalizeLabel(value.label) }; }
function normalizeProbes(input) { if (!Array.isArray(input) || input.length > 8) fail('At most eight probes are permitted.'); const out = input.map(normalizeProbe).sort((a, b) => a.channel - b.channel); const channels = new Set(), scopes = new Set(); for (const p of out) { const s = `${p.terrarium}\0${p.label}`; if (channels.has(p.channel) || scopes.has(s)) fail('Probe channels and scopes must be unique.'); channels.add(p.channel); scopes.add(s); } return out; }
function normalizeResetScopes(input) { if (!Array.isArray(input) || input.length > 8) fail('At most eight reset scopes are permitted.'); const out = input.map(normalizeScope).sort(scopeCompare); for (let i = 1; i < out.length; i += 1) if (!scopeCompare(out[i - 1], out[i])) fail('Duplicate reset scope.'); return out; }
function normalizeUuid(value) { if (typeof value !== 'string' || !UUID4.test(value)) fail('operation_id must be lowercase UUID v4.', 'SENSOR_ASSIGNMENT_OPERATION_INVALID'); return value; }
function normalizeHash(value, name) { if (typeof value !== 'string' || !HEX64.test(value)) fail(`${name} must be lowercase SHA-256.`); return value; }
function normalizeRequest(input) { exact(input, KEYS.request, 'request'); if (input.intent !== 'save' && input.intent !== 'start_fresh') fail('intent is invalid.'); if (input.history_policy !== 'preserve') fail('history_policy must be preserve.'); if (typeof input.confirm_remove_all !== 'boolean') fail('confirm_remove_all must be boolean.'); const probes = normalizeProbes(input.probes); const reset = normalizeResetScopes(input.reset_scopes); if (input.intent === 'save' && reset.length) fail('save cannot reset scopes.'); if (input.intent === 'start_fresh' && (input.confirm_remove_all || !reset.length)) fail('start_fresh reset rules violated.'); return { operation_id: normalizeUuid(input.operation_id), node_id: normalizeId(input.node_id, 'node_id'), base_version: normalizeHash(input.base_version, 'base_version'), intent: input.intent, history_policy: 'preserve', probes, reset_scopes: reset, confirm_remove_all: input.confirm_remove_all }; }
function validateRequestAgainstActive(request, activeProbes) {
  const normalized = normalizeRequest(request); const active = normalizeProbes(activeProbes);
  const activeScopes = new Set(active.map(item => `${item.terrarium}\0${item.label}`));
  if (normalized.intent === 'save') {
    if (!normalized.probes.length && active.length && !normalized.confirm_remove_all) fail('Removing all assignments must be confirmed.');
    if (normalized.confirm_remove_all && (!active.length || normalized.probes.length)) fail('confirm_remove_all is valid only when removing a nonempty map.');
  } else {
    if (normalized.probes.length !== active.length || normalized.probes.some((item, index) => item.channel !== active[index].channel || item.terrarium !== active[index].terrarium || item.label !== active[index].label)) fail('start_fresh desired map must equal the active map.');
    if (normalized.reset_scopes.some(item => !activeScopes.has(`${item.terrarium}\0${item.label}`))) fail('start_fresh reset scopes must be active.');
  }
  return normalized;
}
function normalizeRevision(value, kind = 'config') { exact(value, KEYS.revision, 'revision'); const payload = validString(value.payload, 'payload', false, Infinity); const payloadBytes = Buffer.from(payload, 'utf8'); const cap = kind === 'calibration' ? 128 : 512; if (payloadBytes.length > cap) fail(`${kind} revision payload exceeds ${cap} bytes.`); if (normalizeHash(value.sha256, 'sha256') !== hashBytes(payloadBytes)) fail('revision sha256 does not match payload.'); return { id: normalizeId(value.id), sha256: value.sha256, payload }; }
function normalizePointer(value) { exact(value, KEYS.pointer, 'pointer'); if (!Number.isSafeInteger(value.fence) || value.fence < 1) fail('fence must be a positive safe integer.'); const terrarium_id=normalizeTerrarium(value.terrarium_id),label=normalizeLabel(value.label),config_revision=normalizeRevision(value.config_revision,'config'),calibration_revision=normalizeRevision(value.calibration_revision,'calibration'); let config,calibration;try{config=JSON.parse(config_revision.payload);calibration=JSON.parse(calibration_revision.payload);}catch(_){fail('revision payload must be canonical JSON.');} if(config_revision.payload!==canonicalConfig(config.channel,config.terrarium,config.label).toString('utf8')||config.terrarium!==terrarium_id||config.label!==label)fail('config revision payload does not match pointer scope.');if(calibration_revision.payload!==canonicalCalibration(calibration).toString('utf8'))fail('calibration revision payload is not canonical.');return { terrarium_id,label,producer_id:normalizeId(value.producer_id,'producer_id'),generation_id:normalizeId(value.generation_id,'generation_id'),fence:value.fence,config_revision,calibration_revision }; }
function normalizePointers(input) { if (!Array.isArray(input) || input.length > 8) fail('Pointer array must contain at most eight pointers.'); const out = input.map(normalizePointer).sort(scopeCompare); for (let i = 1; i < out.length; i += 1) if (!scopeCompare(out[i - 1], out[i])) fail('Pointer scopes must be unique.'); return out; }
function canonicalRequest(input) { const value = normalizeRequest(input); return document(value); }
function canonicalNodeMap(nodeId, probes) { return document({ node_id: normalizeId(nodeId, 'node_id'), probes: normalizePointers(probes) }); }
function canonicalDesiredMap(nodeId, probes) { return canonicalNodeMap(nodeId, probes); }
function canonicalConfig(channel, terrarium, label) { if (!Number.isInteger(channel) || channel < 0 || channel > 7) fail('channel is invalid.'); return bytes({ channel, terrarium: normalizeTerrarium(terrarium), label: normalizeLabel(label) }); }
function canonicalCalibration(value = DEFAULT_CALIBRATION) { exact(value, ['temp_offset_c', 'humidity_offset_pct'], 'calibration'); const encode=number=>{if(typeof number!=='number'||!Number.isFinite(number))fail('Calibration offsets must be finite numbers.');return JSON.stringify(Object.is(number,-0)?0:number);};return Buffer.from(`{"temp_offset_c":${encode(value.temp_offset_c)},"humidity_offset_pct":${encode(value.humidity_offset_pct)}}`); }
function canonicalEntry(value) { exact(value, KEYS.entry, 'entry'); return { terrarium_id: normalizeTerrarium(value.terrarium_id), label: normalizeLabel(value.label), old: value.old === null ? null : normalizePointer(value.old), new: value.new === null ? null : normalizePointer(value.new) }; }
function pointerBytes(pointer) { return bytes(pointer); }
function sameScope(entry, pointer) { return entry.terrarium_id === pointer.terrarium_id && entry.label === pointer.label; }
function assertCompleteMap(parts, name) {
  const pointers = parts.flat();
  if (pointers.length > 8) fail(`${name} must contain at most eight pointers.`);
  const scopes = new Set();
  for (const pointer of pointers) {
    const scope = `${pointer.terrarium_id}\0${pointer.label}`;
    if (scopes.has(scope)) fail(`${name} pointer scopes must be unique.`);
    scopes.add(scope);
  }
}
function canonicalSet(input) {
  exact(input, KEYS.set, 'operation set');
  if (input.intent !== 'save' && input.intent !== 'start_fresh') fail('intent is invalid.');
  for (const key of KEYS.set.slice(1)) if (!Array.isArray(input[key]) || input[key].length > 8) fail(`${key} must contain at most eight entries.`);
  const categories = {};
  for (const key of KEYS.set.slice(1)) {
    categories[key] = input[key].map(raw => {
      const entry = canonicalEntry(raw); const oldPointer = entry.old; const newPointer = entry.new;
      if (key === 'retained' && (!oldPointer || !newPointer || !sameScope(entry, oldPointer) || !sameScope(entry, newPointer) || !pointerBytes(oldPointer).equals(pointerBytes(newPointer)))) fail('retained entry sides must be identical nonnull pointers.');
      if (key === 'replaced' && (!oldPointer || !newPointer || !sameScope(entry, oldPointer) || !sameScope(entry, newPointer) || oldPointer.producer_id !== newPointer.producer_id || oldPointer.generation_id === newPointer.generation_id || newPointer.fence <= oldPointer.fence)) fail('replaced entry transition is invalid.');
      if (key === 'added' && (oldPointer !== null || !newPointer || !sameScope(entry, newPointer) || newPointer.fence !== 1)) fail('added entry transition is invalid.');
      if (key === 'removed' && (!oldPointer || newPointer !== null || !sameScope(entry, oldPointer))) fail('removed entry transition is invalid.');
      return entry;
    }).sort(scopeCompare);
    for (let i = 1; i < categories[key].length; i += 1) if (!scopeCompare(categories[key][i - 1], categories[key][i])) fail('Duplicate operation-set scope.');
  }
  const scopes = new Set(); for (const key of KEYS.set.slice(1)) for (const entry of categories[key]) { const scope = `${entry.terrarium_id}\0${entry.label}`; if (scopes.has(scope)) fail('Operation-set scopes must be globally unique.'); scopes.add(scope); }
  assertCompleteMap([categories.retained.map(entry => entry.old), categories.replaced.map(entry => entry.old), categories.removed.map(entry => entry.old)], 'Old map');
  assertCompleteMap([categories.retained.map(entry => entry.new), categories.replaced.map(entry => entry.new), categories.added.map(entry => entry.new)], 'New map');
  if (input.intent === 'start_fresh') {
    if (categories.added.length || categories.removed.length) fail('start_fresh must not add or remove scopes.');
    for (const entry of categories.replaced) {
      if (!pointerBytes(entry.old.config_revision).equals(pointerBytes(entry.new.config_revision)) || !pointerBytes(entry.old.calibration_revision).equals(pointerBytes(entry.new.calibration_revision))) fail('start_fresh must reuse exact revision identities and bytes.');
    }
  }
  return document({ intent: input.intent, retained: categories.retained, replaced: categories.replaced, added: categories.added, removed: categories.removed });
}
function normalizeArtifactSet(value, name) { if (!Array.isArray(value)) fail(`${name} must be an array.`); return normalizePointers(value); }
function artifact(input, keys, version, normalize) { exact(input, keys, 'artifact'); if (input.contract_version !== version) fail('artifact contract_version is invalid.'); const value = normalize(input); return document(value, true); }
function canonicalFetch(nodeId, allowPublish) { if (typeof allowPublish !== 'boolean') fail('allow_publish must be boolean.'); return bytes({ mode: 'config-transition-fetch', protocol_version: 'v3', node_id: normalizeId(nodeId, 'node_id'), allow_publish: allowPublish }); }
function canonicalAuthorization(v) { return artifact(v, ['contract_version', 'operation_id', 'node_id', 'intent', 'request_sha256', 'operation_set_sha256', 'old_set', 'new_set', 'expires_at'], 'bw07-config-activation-v1', input => ({ contract_version: input.contract_version, operation_id: normalizeUuid(input.operation_id), node_id: normalizeId(input.node_id, 'node_id'), intent: input.intent === 'save' || input.intent === 'start_fresh' ? input.intent : fail('intent is invalid.'), request_sha256: normalizeHash(input.request_sha256, 'request_sha256'), operation_set_sha256: normalizeHash(input.operation_set_sha256, 'operation_set_sha256'), old_set: normalizeArtifactSet(input.old_set, 'old_set'), new_set: normalizeArtifactSet(input.new_set, 'new_set'), expires_at: input.expires_at === MAX_SAFE ? input.expires_at : fail('expires_at must be the operation lifetime sentinel.') })); }
function canonicalGrant(v) { return artifact(v, ['contract_version', 'operation_id', 'node_id', 'authorization_sha256', 'operation_set_sha256', 'old_set', 'new_set', 'granted_at_ms', 'expires_at'], 'bw07-config-fence-grant-v1', input => ({ contract_version: input.contract_version, operation_id: normalizeUuid(input.operation_id), node_id: normalizeId(input.node_id, 'node_id'), authorization_sha256: normalizeHash(input.authorization_sha256, 'authorization_sha256'), operation_set_sha256: normalizeHash(input.operation_set_sha256, 'operation_set_sha256'), old_set: normalizeArtifactSet(input.old_set, 'old_set'), new_set: normalizeArtifactSet(input.new_set, 'new_set'), granted_at_ms: safeInt(input.granted_at_ms, 'granted_at_ms'), expires_at: input.expires_at === MAX_SAFE ? input.expires_at : fail('expires_at must be the operation lifetime sentinel.') })); }
function normalizeSeal(value) { exact(value, ['terrarium_id', 'label', 'producer_id', 'generation_id', 'final_sequence'], 'seal'); if (!Number.isSafeInteger(value.final_sequence) || value.final_sequence < 0) fail('final_sequence must be a nonnegative safe integer.'); return { terrarium_id: normalizeTerrarium(value.terrarium_id), label: normalizeLabel(value.label), producer_id: normalizeId(value.producer_id, 'producer_id'), generation_id: normalizeId(value.generation_id, 'generation_id'), final_sequence: value.final_sequence }; }
function canonicalReceipt(v) { return artifact(v, ['contract_version', 'operation_id', 'request_sha256', 'operation_set_sha256', 'authorization_sha256', 'grant_sha256', 'retained', 'new', 'old_seals', 'local_committed_at'], 'bw07-config-transition-receipt-v1', input => { if (!Array.isArray(input.old_seals) || input.old_seals.length > 8) fail('old_seals must contain at most eight entries.'); const seals = input.old_seals.map(normalizeSeal).sort((a, b) => utf8Compare(a.producer_id, b.producer_id) || utf8Compare(a.generation_id, b.generation_id)); for (let i = 1; i < seals.length; i += 1) if (seals[i - 1].producer_id === seals[i].producer_id && seals[i - 1].generation_id === seals[i].generation_id) fail('old_seals must be unique.'); const retained = normalizePointers(input.retained); const next = normalizePointers(input.new); assertCompleteMap([retained, next], 'Receipt resulting map'); return { contract_version: input.contract_version, operation_id: normalizeUuid(input.operation_id), request_sha256: normalizeHash(input.request_sha256, 'request_sha256'), operation_set_sha256: normalizeHash(input.operation_set_sha256, 'operation_set_sha256'), authorization_sha256: normalizeHash(input.authorization_sha256, 'authorization_sha256'), grant_sha256: normalizeHash(input.grant_sha256, 'grant_sha256'), retained, new: next, old_seals: seals, local_committed_at: safeInt(input.local_committed_at, 'local_committed_at') }; }); }

module.exports = { MAX_SAFE, DEFAULT_CALIBRATION, HEX64, UUID4, KEYS, normalizeTerrarium, normalizeLabel, normalizeId, normalizeUuid, normalizeHash, normalizeProbe, normalizeProbes, normalizeScope, normalizeResetScopes, normalizeRequest, validateRequestAgainstActive, normalizeRevision, normalizePointer, normalizePointers, canonicalRequest, canonicalNodeMap, canonicalDesiredMap, canonicalConfig, canonicalCalibration, canonicalEntry, canonicalSet, canonicalOperationSet: canonicalSet, canonicalFetch, canonicalAuthorization, canonicalGrant, canonicalReceipt, jsonBytes: bytes, hashBytes, document, utf8Compare, scopeCompare };
