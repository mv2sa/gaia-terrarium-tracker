'use strict';

// EV-01A1 executable inventory of stable resident-context integration boundaries.
// This deliberately inventories responsibilities, not vocabulary hits or local variables.
const fs = require('fs');
const path = require('path');

const MANIFEST_PATH = path.join(process.cwd(), 'scripts/local-ci/resident-consumer-manifest.json');
const STATUS = new Set(['integrated', 'pending', 'a2', 'ev01b', 'exempt']);
const TIME = new Set(['current', 'evidence', 'mixed']);
const CLASSIFICATION = new Set(['read', 'prompt', 'cache', 'queue', 'write', 'process']);
const APPLICABILITY = new Set(['current_active_required', 'evidence_time', 'habitat_only_when_empty', 'historical_read', 'a2_activation', 'demo_only']);

function boundaryId(item) { return `${item.file}#${item.symbol}`; }
function readManifest(readFile = file => fs.readFileSync(file, 'utf8'), manifestPath = MANIFEST_PATH) {
  let manifest;
  try { manifest = JSON.parse(readFile(manifestPath)); } catch (error) { throw new Error(`Unable to parse ${manifestPath}: ${error.message}`); }
  return validateManifest(manifest);
}
function validateManifest(manifest) {
  if (!manifest || manifest.schema_version !== 1 || !Array.isArray(manifest.consumers) || !Array.isArray(manifest.required_boundaries)) throw new Error('resident consumer manifest requires schema_version 1, consumers, and required_boundaries');
  const ids = new Set();
  for (const item of manifest.consumers) {
    if (!item || typeof item.file !== 'string' || typeof item.symbol !== 'string' || !item.file || !item.symbol) throw new Error('each consumer requires file and symbol');
    if (!TIME.has(item.time_semantics) || !CLASSIFICATION.has(item.classification) || !STATUS.has(item.status) || !APPLICABILITY.has(item.applicability)) throw new Error(`invalid contract for ${boundaryId(item)}`);
    if (typeof item.store !== 'string' || !item.store.trim() || typeof item.contract !== 'string' || !item.contract.trim()) throw new Error(`consumer ${boundaryId(item)} requires exact store and contract`);
    if ((item.status === 'exempt' || item.status === 'a2' || item.status === 'ev01b') && (typeof item.reason !== 'string' || !item.reason.trim())) throw new Error(`${item.status} consumer ${boundaryId(item)} requires reason`);
    const id = boundaryId(item); if (ids.has(id)) throw new Error(`duplicate consumer ${id}`); ids.add(id);
  }
  const required = new Set(manifest.required_boundaries);
  for (const id of required) if (!ids.has(id)) throw new Error(`missing required boundary ${id}`);
  for (const item of manifest.consumers) if (item.status === 'pending' && !required.has(boundaryId(item))) throw new Error(`pending consumer must be required: ${boundaryId(item)}`);
  return manifest;
}
function symbolPattern(symbol, extension) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (extension === '.py') return new RegExp(`^\\s*def\\s+${escaped}\\s*\\(`, 'm');
  return new RegExp(`(?:function\\s+${escaped}\\s*\\(|(?:const|let|var)\\s+${escaped}\\s*=|\\b${escaped}\\s*\\([^)]*\\)\\s*\\{)`);
}
function boundaryExists(item, readFile) {
  let source; try { source = readFile(item.file); } catch (_) { return false; }
  return symbolPattern(item.symbol, path.extname(item.file)).test(source);
}
function check({ readFile = file => fs.readFileSync(file, 'utf8'), manifestPath = MANIFEST_PATH, complete = false } = {}) {
  const manifest = readManifest(readFile, manifestPath);
  const stale = manifest.consumers.filter(item => !boundaryExists(item, readFile));
  const pending = complete ? manifest.consumers.filter(item => manifest.required_boundaries.includes(boundaryId(item)) && item.status !== 'integrated') : [];
  return { ok: stale.length === 0 && pending.length === 0, stale, pending, manifest };
}
function run(options = {}) {
  const result = check(options);
  if (!result.ok) {
    if (result.stale.length) console.error(`Resident-consumer inventory stale boundaries: ${result.stale.map(boundaryId).join(', ')}`);
    if (result.pending.length) console.error(`Resident-consumer integration incomplete: ${result.pending.map(boundaryId).join(', ')}`);
    return 1;
  }
  const counts = result.manifest.consumers.reduce((out, item) => { out[item.status] = (out[item.status] || 0) + 1; out[item.classification] = (out[item.classification] || 0) + 1; return out; }, {});
  console.log(`Resident-consumer boundary gate passed (${result.manifest.consumers.length} stable boundaries). ${JSON.stringify(counts)}`);
  return 0;
}
if (require.main === module) process.exit(run({ complete: process.argv.includes('--complete') }));
module.exports = { MANIFEST_PATH, boundaryId, validateManifest, readManifest, symbolPattern, boundaryExists, check, run };
