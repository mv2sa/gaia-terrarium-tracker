'use strict';

const crypto = require('crypto');
const path = require('path');
const { migrateOccupancyAuthorityV1ToV2, validateOccupancyAuthority } = require('../occupancy-authority');
const { transition } = require('../resident-lifecycle');
const { withFileMutationLock } = require('../fs-mutation-lock');
const { createDurableAtomicWriter } = require('../occupancy-persistence');
const { fsyncDirectory } = require('../atomic-write');

const VERSION = 2;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EPOCH = /^[a-f0-9]{64}$/;
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

function createResidentLifecycleService(deps) {
  const { fs, mutateRegistryDurably, syncRegistryPrimaryResident, generateMarkdown, generateBaselineMarkdown = generateMarkdown,
    now = () => new Date(), writer = createDurableAtomicWriter({ fs }) } = deps;
  const lock = deps.lock || withFileMutationLock;
  const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}` : JSON.stringify(value);
  const hash = value => crypto.createHash('sha256').update(Buffer.isBuffer(value) || typeof value === 'string' ? value : canonical(value)).digest('hex');
  const json = value => JSON.stringify(value);
  const pathsFor = p => ({ journalDir: `${p.baselineJsonFile}.lifecycle-journals`, replayDir: `${p.baselineJsonFile}.lifecycle-replays`, restoreDir: `${p.baselineJsonFile}.restore-repair-journals` });
  const fileFor = (p, kind, id) => path.join(pathsFor(p)[kind], `${id}.json`);
  const readBytes = file => { try { return fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw fail('LIFECYCLE_AUTHORITY_UNAVAILABLE', 'Authority is unavailable'); } };
  const readJson = file => { const b = readBytes(file); if (!b) return null; try { return JSON.parse(b.toString()); } catch (_) { throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', `Corrupt lifecycle state: ${file}`); } };
  const ensureDir = dir => { if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fsyncDirectory(fs, path.dirname(dir)); } };
  const durable = (file, content) => { ensureDir(path.dirname(file)); writer(file, typeof content === 'string' ? content : json(content)); };
  const remove = file => { try { fs.unlinkSync(file); fsyncDirectory(fs, path.dirname(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
  const restoreFile = (p, id) => path.join(pathsFor(p).restoreDir, `${id}.json`);
  function restoreJournals(p) { try { return fs.readdirSync(pathsFor(p).restoreDir).filter(n => n.endsWith('.json')).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot enumerate restore repair journals'); } }
  const registryEntry = (value, id) => Array.isArray(value?.terrariums) ? value.terrariums.find(item => item && item.id === id) || null : null;
  const registryEntryRecord = entry => { const bytes = entry == null ? null : Buffer.from(JSON.stringify(entry)); return { exists: Boolean(bytes), bytes: bytes ? bytes.toString('base64') : null, hash: bytes ? hash(bytes) : null }; };
  const scalarRecord = (registry, key) => {
    const value = Object.prototype.hasOwnProperty.call(registry || {}, key)
      ? { exists: true, value: registry[key] }
      : { exists: false };
    const bytes = Buffer.from(JSON.stringify(value));
    return { bytes: bytes.toString('base64'), hash: hash(bytes) };
  };
  function prepareRestoreRepairLocked(p, { targetBytes, markdownBytes = null, aliasIntent = null, expectedRegistry = null, targetRegistry = null, expectedRegistryEntry, targetRegistryEntry }) {
    const authority = Buffer.from(targetBytes); const markdown = markdownBytes == null ? null : Buffer.from(markdownBytes);
    const terrariumId = p.terrariumId || p.terrarium?.id;
    const record = { version: 2, terrarium_id: terrariumId,
      expected_authority: { exists: Boolean(readBytes(p.baselineJsonFile)), hash: (() => { const b = readBytes(p.baselineJsonFile); return b ? hash(b) : null; })() },
      target_authority: { bytes: authority.toString('base64'), hash: hash(authority), epoch: JSON.parse(authority.toString()).context_epoch },
      markdown: markdown && { target: p.baselineFile, bytes: markdown.toString('base64'), hash: hash(markdown) }, alias_intent: aliasIntent,
      expected_registry: registryEntryRecord(expectedRegistryEntry === undefined ? registryEntry(expectedRegistry, terrariumId) : expectedRegistryEntry),
      target_registry: registryEntryRecord(targetRegistryEntry === undefined ? registryEntry(targetRegistry, terrariumId) : targetRegistryEntry),
      expected_registry_default: scalarRecord(expectedRegistry, 'default_terrarium'),
      target_registry_default: scalarRecord(targetRegistry, 'default_terrarium'), publication_completed: false };
    const journal = restoreFile(p, record.terrarium_id);
    const existing = readJson(journal);
    if (existing) {
      validateRestoreRecord(existing, `${record.terrarium_id}.json`, p);
      // The preimage is immutable. A retry may replay the exact plan, but may never
      // silently capture a newer preimage or rebase a target after files have landed.
      const requested = ['terrarium_id', 'target_authority', 'markdown', 'alias_intent', 'expected_registry', 'target_registry', 'expected_registry_default', 'target_registry_default', 'publication_completed'];
      if (!same(Object.fromEntries(requested.map(k => [k, existing[k]])), Object.fromEntries(requested.map(k => [k, record[k]])))) {
        throw fail('LIFECYCLE_RESTORE_INTENT_CONFLICT', 'Restore repair intent conflicts with the existing journal');
      }
      return existing;
    }
    durable(journal, record); return record;
  }
  function completeRestoreRepairLocked(p, epoch) {
    const names = restoreJournals(p); if (!names.length) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore repair journal is missing');
    const record = readJson(path.join(pathsFor(p).restoreDir, names[0]));
    const authority = readBytes(p.baselineJsonFile); if (!authority || hash(authority) !== record.target_authority.hash || epoch !== record.target_authority.epoch) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore authority does not match repair journal');
    return { alias_intent: record.alias_intent, journal: path.join(pathsFor(p).restoreDir, names[0]) };
  }
  function markRestorePublicationCompletedLocked(p) {
    for (const name of restoreJournals(p)) {
      const file = path.join(pathsFor(p).restoreDir, name);
      const record = validateRestoreRecord(readJson(file), name, p);
      if (!record.publication_completed) durable(file, { ...record, publication_completed: true });
    }
    return { marked: true };
  }
  function finalizeRestoreRepairLocked(p, { epoch, verifyRegistry } = {}) {
    const descriptor = registry => Object.prototype.hasOwnProperty.call(registry || {}, 'default_terrarium')
      ? { exists: true, value: registry.default_terrarium } : { exists: false };
    const decode = part => part.exists ? JSON.parse(Buffer.from(part.bytes, 'base64').toString('utf8')) : null;
    const decodeScalar = part => JSON.parse(Buffer.from(part.bytes, 'base64').toString('utf8'));
    for (const name of restoreJournals(p)) {
      const file = path.join(pathsFor(p).restoreDir, name); const record = validateRestoreRecord(readJson(file), name, p);
      const authority = readBytes(p.baselineJsonFile);
      if (!record.publication_completed || !authority || hash(authority) !== record.target_authority.hash || record.target_authority.epoch !== epoch) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore repair verification failed');
      if (record.markdown) { const md = readBytes(record.markdown.target); if (!md || hash(md) !== record.markdown.hash) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore Markdown verification failed'); }
      if (typeof deps.loadRegistry === 'function') {
        const live = deps.loadRegistry({ raw: true, strict: true });
        if (!same(registryEntry(live, record.terrarium_id), decode(record.target_registry)) ||
            !same(descriptor(live), decodeScalar(record.target_registry_default))) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore registry verification failed');
      } else if (verifyRegistry && !verifyRegistry(record.alias_intent)) {
        throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore registry verification failed');
      }
      remove(file);
    }
    return { finalized: true };
  }

  function discoverRestoreRepairIds({ notesDir, terrariumIdPattern, referenceIds = [] }) {
    const ids = []; const references = new Set(referenceIds);
    let entries;
    try { entries = fs.readdirSync(notesDir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot enumerate restore repair discovery root'); }
    for (const entry of entries) {
      const id = entry.name;
      if (!entry.isDirectory() || !terrariumIdPattern.test(id) || references.has(id)) continue;
      const baselineJsonFile = path.join(notesDir, id, 'enclosure_baseline.json');
      const restoreDir = `${baselineJsonFile}.restore-repair-journals`;
      let stat;
      try { stat = fs.lstatSync(restoreDir); } catch (e) { if (e.code === 'ENOENT') continue; throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Unsafe restore repair discovery path'); }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Unsafe restore repair discovery path');
      let journals;
      try { journals = fs.readdirSync(restoreDir, { withFileTypes: true }); } catch (_) { throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot enumerate restore repair journals'); }
      for (const journal of journals) {
        if (!journal.name.endsWith('.json') || journal.name !== `${id}.json` || !journal.isFile()) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Unsafe restore repair journal path');
        const journalPath = path.join(restoreDir, journal.name);
        let journalStat; try { journalStat = fs.lstatSync(journalPath); } catch (_) { throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Unsafe restore repair journal path'); }
        if (journalStat.isSymbolicLink() || !journalStat.isFile()) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Unsafe restore repair journal path');
        validateRestoreRecord(readJson(journalPath), journal.name, { terrariumId: id, baselineJsonFile, baselineFile: path.join(notesDir, id, 'enclosure_baseline.txt') });
        ids.push(id);
      }
    }
    return [...new Set(ids)].sort();
  }

  async function recoverRestoreRepairsLocked(p) {
    for (const name of restoreJournals(p)) {
      const file = path.join(pathsFor(p).restoreDir, name);
      const r = validateRestoreRecord(readJson(file), name, p);
      const authority = readBytes(p.baselineJsonFile);
      const authorityState = authority && hash(authority) === r.target_authority.hash ? 'target'
        : (!authority && !r.expected_authority.exists) || (authority && r.expected_authority.exists && hash(authority) === r.expected_authority.hash) ? 'preimage' : 'third';
      const raw = typeof deps.loadRegistry === 'function' ? deps.loadRegistry({ raw: true, strict: true }) : null;
      const currentEntry = raw ? registryEntry(raw, r.terrarium_id) : null;
      const decode = part => part.exists ? JSON.parse(Buffer.from(part.bytes, 'base64').toString('utf8')) : null;
      const decodeScalar = part => JSON.parse(Buffer.from(part.bytes, 'base64').toString('utf8'));
      const expectedDefault = decodeScalar(r.expected_registry_default);
      const targetDefault = decodeScalar(r.target_registry_default);
      const descriptor = registry => Object.prototype.hasOwnProperty.call(registry, 'default_terrarium')
        ? { exists: true, value: registry.default_terrarium } : { exists: false };
      const defaultState = raw ? (same(descriptor(raw), targetDefault) ? 'target'
        : same(descriptor(raw), expectedDefault) ? 'preimage' : 'third') : 'target';
      const registryState = raw ? (same(currentEntry, decode(r.target_registry)) ? 'target' : same(currentEntry, decode(r.expected_registry)) ? 'preimage' : 'third') : 'target';
      if (authorityState === 'preimage') {
        if (registryState === 'third' || defaultState === 'third') throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore repair is in an unknown state');
        if (raw && mutateRegistryDurably && (registryState === 'target' || defaultState === 'target')) await mutateRegistryDurably(current => {
          const expected = decode(r.expected_registry);
          const target = decode(r.target_registry);
          const lockedEntry = registryEntry(current, r.terrarium_id);
          const lockedDefault = descriptor(current);
          if (!same(lockedEntry, expected) && !same(lockedEntry, target)) throw fail('REGISTRY_CAS_MISMATCH', 'Registry changed during restore repair');
          if (!same(lockedDefault, expectedDefault) && !same(lockedDefault, targetDefault)) throw fail('REGISTRY_CAS_MISMATCH', 'Registry default changed during restore repair');
          const items = current.terrariums.filter(item => item?.id !== r.terrarium_id);
          if (expected) items.push(expected);
          const next = { ...current, terrariums: items };
          if (expectedDefault.exists) next.default_terrarium = expectedDefault.value;
          else delete next.default_terrarium;
          return next;
        });
        remove(file); continue;
      }
      if (authorityState === 'third' || registryState === 'third' || defaultState === 'third' ||
          (registryState === 'target' && defaultState === 'target' && !r.publication_completed)) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore repair is in an unknown state');
      try {
        if (r.markdown) writer(r.markdown.target, Buffer.from(r.markdown.bytes, 'base64'));
        let publishedRegistry = null;
        if (raw && mutateRegistryDurably && (registryState === 'preimage' || defaultState === 'preimage')) {
          publishedRegistry = await mutateRegistryDurably(current => {
          const target = decode(r.target_registry);
          const expected = decode(r.expected_registry);
          const lockedEntry = registryEntry(current, r.terrarium_id);
          const lockedDefault = descriptor(current);
          if (!same(lockedEntry, expected) && !same(lockedEntry, target)) throw fail('REGISTRY_CAS_MISMATCH', 'Registry changed during restore repair');
          if (!same(lockedDefault, expectedDefault) && !same(lockedDefault, targetDefault)) throw fail('REGISTRY_CAS_MISMATCH', 'Registry default changed during restore repair');
          const items = current.terrariums.filter(item => item?.id !== r.terrarium_id);
          if (target) items.push(target);
          const next = { ...current, terrariums: items };
          if (targetDefault.exists) next.default_terrarium = targetDefault.value;
          else delete next.default_terrarium;
          return next;
          });
          durable(file, { ...r, publication_completed: true });
          r.publication_completed = true;
        }
        const after = readBytes(p.baselineJsonFile);
        if (!after || hash(after) !== r.target_authority.hash) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore authority verification failed');
        if (r.markdown) { const md = readBytes(r.markdown.target); if (!md || hash(md) !== r.markdown.hash) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore Markdown verification failed'); }
        const verifiedRegistry = publishedRegistry || (typeof deps.loadRegistry === 'function' ? deps.loadRegistry({ raw: true, strict: true }) : null);
        if (verifiedRegistry && (!same(registryEntry(verifiedRegistry, r.terrarium_id), decode(r.target_registry)) ||
            !same(descriptor(verifiedRegistry), targetDefault) || !r.publication_completed)) throw fail('LIFECYCLE_REPAIR_PENDING', 'Restore registry verification failed');
        remove(file);
      } catch (error) { throw Object.assign(error, { repair_status: 'required' }); }
    }
  }
  const authorityFromBytes = b => {
    if (!b) throw fail('LIFECYCLE_AUTHORITY_UNAVAILABLE', 'Authority is unavailable');
    let value; try { value = JSON.parse(b.toString()); } catch (_) { throw fail('LIFECYCLE_AUTHORITY_UNAVAILABLE', 'Malformed authority'); }
    const persistedEpoch = value.context_epoch;
    if (value.schema_version === 1) {
      if (!validateOccupancyAuthority(value).valid) throw fail('LIFECYCLE_AUTHORITY_UNAVAILABLE', 'Malformed authority');
      return { value, persistedEpoch, migrated: true };
    }
    if (value.schema_version !== 2 || !validateOccupancyAuthority(value).valid) throw fail('LIFECYCLE_AUTHORITY_UNAVAILABLE', 'Malformed authority');
    return { value, persistedEpoch, migrated: false };
  };
  const response = (authority, id) => { const resident = authority.primary_resident_id ? authority.residents.find(r => r.id === authority.primary_resident_id) : null; return { ok: true, operation_id: id, context_epoch: authority.context_epoch, authority, active_authority: { primary_resident_id: authority.primary_resident_id, resident: resident || null, residents: authority.residents, context_epoch: authority.context_epoch } }; };
  const intent = (p, next) => {
    const rendered = generateBaselineMarkdown ? generateBaselineMarkdown(next, p.terrarium || { id: p.terrariumId }, { authority: true }) : undefined;
    const markdown = rendered === undefined ? null : (Buffer.isBuffer(rendered) ? rendered : Buffer.from(String(rendered)));
    const primary = next.residents.find(r => r.id === next.primary_resident_id) || null;
    const target = p.baselineFile || null;
    return { target, bytes: markdown ? markdown.toString('base64') : null, hash: markdown ? hash(markdown) : null, marker: Boolean(target), registry: primary ? { name: primary.name.trim(), species: primary.species.trim() } : null };
  };
  const b64 = value => typeof value === 'string' && value.length > 0 && value.replace(/\s/g, '') === value &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0 && Buffer.from(value, 'base64').length > 0 &&
    Buffer.from(value, 'base64').toString('base64') === value;
  const same = (a, b) => canonical(a) === canonical(b);
  function validateRestoreRecord(r, filename, p) {
    if (!r || r.version !== 2 || !exactKeys(r, ['version','terrarium_id','expected_authority','target_authority','markdown','alias_intent','expected_registry','target_registry','expected_registry_default','target_registry_default','publication_completed']) || typeof r.publication_completed !== 'boolean' || filename !== `${r.terrarium_id}.json`) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore repair journal');
    if (!exactKeys(r.expected_authority, ['exists', 'hash']) || (r.expected_authority.exists ? !EPOCH.test(r.expected_authority.hash) && !/^[a-f0-9]{64}$/.test(r.expected_authority.hash) : r.expected_authority.hash !== null) || !exactKeys(r.target_authority, ['bytes', 'hash', 'epoch']) || !b64(r.target_authority.bytes) || hash(Buffer.from(r.target_authority.bytes, 'base64')) !== r.target_authority.hash || !EPOCH.test(r.target_authority.epoch)) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore authority target');
    for (const part of [r.expected_registry, r.target_registry]) if (!exactKeys(part, ['exists', 'bytes', 'hash']) || part.exists !== Boolean(part.bytes) || (part.exists ? (!b64(part.bytes) || hash(Buffer.from(part.bytes, 'base64')) !== part.hash) : part.hash !== null)) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore registry entry');
    for (const part of [r.expected_registry, r.target_registry]) if (part.exists) { const value = JSON.parse(Buffer.from(part.bytes, 'base64')); if (!value || typeof value !== 'object' || Array.isArray(value) || value.id !== r.terrarium_id) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore registry entry scope'); }
    for (const part of [r.expected_registry_default, r.target_registry_default]) {
      if (!exactKeys(part, ['bytes', 'hash']) || !b64(part.bytes) || hash(Buffer.from(part.bytes, 'base64')) !== part.hash) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore registry default');
      const value = JSON.parse(Buffer.from(part.bytes, 'base64')); if (!exactKeys(value, value.exists ? ['exists', 'value'] : ['exists']) || typeof value.exists !== 'boolean') throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore registry default');
    }
    if (r.markdown !== null && (!exactKeys(r.markdown, ['target', 'bytes', 'hash']) || r.markdown.target !== p.baselineFile || !b64(r.markdown.bytes) || hash(Buffer.from(r.markdown.bytes, 'base64')) !== r.markdown.hash)) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore Markdown target');
    if (r.alias_intent !== null && !exactKeys(r.alias_intent, ['name', 'species'])) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt restore alias intent');
    return r;
  }
  function abandonRestoreRepairLocked(p) {
    for (const name of restoreJournals(p)) { const file = path.join(pathsFor(p).restoreDir, name); const r = validateRestoreRecord(readJson(file), name, p); const current = readBytes(p.baselineJsonFile);
      if ((!current && !r.expected_authority.exists) || (current && r.expected_authority.exists && hash(current) === r.expected_authority.hash)) remove(file);
      else if (current && hash(current) === r.target_authority.hash) continue;
      else throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot safely abandon restore repair'); }
    return { abandoned: true };
  }
  const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === keys.slice().sort().join('\0');
  function validateRecord(r, kind, filename, p) {
    const terrariumId = p.terrariumId || p.terrarium?.id;
    let expectedValue;
    let canonicalValue;
    try { expectedValue = JSON.parse(Buffer.from(r?.expected_bytes || '', 'base64').toString('utf8')); canonicalValue = JSON.parse(r?.canonical_json); } catch (_) { throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', `Corrupt lifecycle ${kind}`); }
    if (!exactKeys(r, ['version', 'terrarium_id', 'operation', 'operation_id', 'request_fingerprint', 'captured_instant', 'expected_epoch', 'new_epoch', 'expected_bytes', 'expected_bytes_hash', 'canonical_json', 'canonical_json_hash', 'next_authority', 'response', 'response_hash', 'markdown', 'registry_alias']) || r.version !== VERSION || !UUID_V4.test(r.operation_id) || filename !== `${r.operation_id}.json` ||
      r.terrarium_id !== terrariumId || !['create', 'archive', 'reactivate', 'succession'].includes(r.operation) || !EPOCH.test(r.expected_epoch) || !EPOCH.test(r.new_epoch) ||
      !/^[a-f0-9]{64}$/.test(r.request_fingerprint) || !b64(r.expected_bytes) || hash(Buffer.from(r.expected_bytes, 'base64')) !== r.expected_bytes_hash ||
      typeof r.canonical_json !== 'string' || hash(r.canonical_json) !== r.canonical_json_hash || !same(expectedValue.context_epoch, r.expected_epoch) ||
      !validateOccupancyAuthority(expectedValue).valid || canonicalValue.schema_version !== 2 || r.next_authority?.schema_version !== 2 || !validateOccupancyAuthority(canonicalValue).valid || !same(canonicalValue, r.next_authority) || canonicalValue.context_epoch !== r.new_epoch ||
      !r.response || !same(r.response, response(r.next_authority, r.operation_id)) || hash(r.response) !== r.response_hash ||
      typeof r.captured_instant !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.captured_instant) || Number.isNaN(Date.parse(r.captured_instant)) || !r.markdown ||
      !exactKeys(r.markdown, ['target', 'bytes', 'hash', 'marker', 'registry']) ||
      (r.markdown.bytes !== null && (!b64(r.markdown.bytes) || hash(Buffer.from(r.markdown.bytes, 'base64')) !== r.markdown.hash)) ||
      (r.markdown.bytes === null && r.markdown.hash !== null) || typeof r.markdown.marker !== 'boolean' ||
      (r.markdown.target !== null && (typeof r.markdown.target !== 'string' || !pathInside(p, r.markdown.target))) ||
      !same(r.registry_alias, r.markdown.registry) || r.markdown.target !== null && r.markdown.target !== p.baselineFile ||
      (r.markdown.target === null && (r.markdown.marker || r.markdown.bytes !== null)) ||
      (r.markdown.target !== null && (!r.markdown.marker || r.markdown.bytes === null)) ||
      !same(r.registry_alias, intent(p, r.next_authority).registry)) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', `Corrupt lifecycle ${kind}`);
    return r;
  }
  const pathInside = (p, target) => { const base = path.dirname(p.baselineJsonFile); const relative = path.relative(base, path.resolve(target)); return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)); };
  function validateReplay(r, p, filename) {
    if (!exactKeys(r, ['version', 'terrarium_id', 'operation_id', 'request_fingerprint', 'committed_epoch', 'response', 'response_hash']) || r.version !== VERSION || filename !== `${r.operation_id}.json` || r.terrarium_id !== (p.terrariumId || p.terrarium?.id) ||
      !UUID_V4.test(r.operation_id) || !/^[a-f0-9]{64}$/.test(r.request_fingerprint) || !EPOCH.test(r.committed_epoch) ||
      !r.response || r.response.authority?.schema_version !== 2 || !validateOccupancyAuthority(r.response.authority).valid || !same(r.response, response(r.response.authority, r.operation_id)) || r.response.context_epoch !== r.committed_epoch ||
      !/^[a-f0-9]{64}$/.test(r.response_hash) || hash(r.response) !== r.response_hash) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Corrupt lifecycle replay');
    return r;
  }
  async function applyDerived(p, r) {
    if (r.markdown.target) {
      writer(r.markdown.target, Buffer.from(r.markdown.bytes, 'base64'));
      try { fs.unlinkSync(`${r.markdown.target}.regeneration-required`); fsyncDirectory(fs, path.dirname(r.markdown.target)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    if (mutateRegistryDurably) {
      await mutateRegistryDurably(current => {
        const terrariumId = p.terrariumId || p.terrarium?.id;
        let updatedTerrarium = null;
        const terrariums = current.terrariums.map(item => {
          if (!item || item.id !== terrariumId) return item;
          updatedTerrarium = { ...item };
          if (r.registry_alias) {
            updatedTerrarium.resident = r.registry_alias.name;
            updatedTerrarium.species = r.registry_alias.species;
          } else {
            delete updatedTerrarium.resident;
            delete updatedTerrarium.species;
          }
          return updatedTerrarium;
        });
        if (!updatedTerrarium) throw fail('LIFECYCLE_REGISTRY_TARGET_MISSING', 'Lifecycle registry target is missing');
        return {
          registry: { ...current, terrariums },
          publish: (_registry, add) => add(updatedTerrarium)
        };
      });
    } else if (syncRegistryPrimaryResident) await syncRegistryPrimaryResident(p, r.registry_alias);
  }
  function replayRecord(p, r) { const f = fileFor(p, 'replayDir', r.operation_id); const replay = { version: VERSION, terrarium_id: r.terrarium_id, operation_id: r.operation_id, request_fingerprint: r.request_fingerprint, committed_epoch: r.new_epoch, response: r.response, response_hash: r.response_hash }; durable(f, replay); }
  async function recoverLocked(p) {
    await recoverRestoreRepairsLocked(p);
    const dir = pathsFor(p).journalDir; let names = []; try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot enumerate lifecycle journals'); }
    for (const name of names.filter(n => n.endsWith('.json')).sort()) {
      const jf = path.join(dir, name); const r = validateRecord(readJson(jf), 'journal', name, p); const current = readBytes(p.baselineJsonFile);
      let committed = current && current.equals(Buffer.from(r.canonical_json, 'utf8'));
      if (current && current.equals(Buffer.from(r.expected_bytes, 'base64'))) {
        try {
          durable(p.baselineJsonFile, r.canonical_json);
          committed = true;
        } catch (error) {
          if (error.replacementVisible) Object.assign(error, { committed: true, response: r.response, repair_status: 'required' });
          throw error;
        }
      } else if (!committed) throw fail('LIFECYCLE_REPAIR_PENDING', 'Lifecycle repair is pending');
      try {
        const rf = fileFor(p, 'replayDir', r.operation_id); const existing = readJson(rf);
        if (existing) {
          const validated = validateReplay(existing, p, `${r.operation_id}.json`);
          const expectedReplay = { version: VERSION, terrarium_id: r.terrarium_id, operation_id: r.operation_id, request_fingerprint: r.request_fingerprint, committed_epoch: r.new_epoch, response: r.response, response_hash: r.response_hash };
          if (!same(validated, expectedReplay)) throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Replay does not match journal');
        } else replayRecord(p, r);
        await applyDerived(p, r);
        remove(jf);
      } catch (error) {
        Object.assign(error, { committed: true, response: r.response, repair_status: 'required' });
        throw error;
      }
    }
    return { pending: false };
  }
  async function assertRepairClearLocked(p) { await recoverLocked(p); return true; }
  async function completeRestoreLocked(p, restoredEpoch, { repairRegistry = false } = {}) {
    const loaded = authorityFromBytes(readBytes(p.baselineJsonFile));
    if (loaded.persistedEpoch !== restoredEpoch) throw fail('LIFECYCLE_EPOCH_CONFLICT', 'Restored lifecycle epoch does not match authority');
    const { journalDir, replayDir } = pathsFor(p);
    let journals = [];
    try { journals = fs.readdirSync(journalDir).filter(name => name.endsWith('.json')); }
    catch (error) { if (error.code !== 'ENOENT') throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot enumerate lifecycle journals'); }
    if (journals.length) throw fail('LIFECYCLE_REPAIR_PENDING', 'Lifecycle repair is pending');
    let replays = [];
    try { replays = fs.readdirSync(replayDir).filter(name => name.endsWith('.json')).sort(); }
    catch (error) { if (error.code !== 'ENOENT') throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot enumerate lifecycle replays'); }
    for (const name of replays) {
      const replayFile = path.join(replayDir, name);
      const replay = validateReplay(readJson(replayFile), p, name);
      if (replay.committed_epoch !== restoredEpoch) remove(replayFile);
    }
    const plannedIntent = intent(p, loaded.value);
    if (plannedIntent.target) {
      writer(plannedIntent.target, Buffer.from(plannedIntent.bytes, 'base64'));
      try { fs.unlinkSync(`${plannedIntent.target}.regeneration-required`); fsyncDirectory(fs, path.dirname(plannedIntent.target)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return { restored: true, context_epoch: restoredEpoch, registry_alias: plannedIntent.registry };
  }
  async function recover(p) { return lock(`${p.baselineJsonFile}.mutation-lock`, () => recoverLocked(p), { fsImpl: fs, busyError: () => fail('LIFECYCLE_LOCK_BUSY', 'Lifecycle lock is busy') }); }
  async function recoverAtStartup(p) { return lock(`${p.baselineJsonFile}.mutation-lock`, () => recoverLocked(p), { fsImpl: fs, startupRecovery: true, isOwnerAlive: owner => { try { return fs.readFileSync(`/proc/${owner.pid}/stat`, 'utf8').trim().split(' ')[21] === owner.start_ticks; } catch (_) { return null; } }, busyError: () => fail('LIFECYCLE_LOCK_BUSY', 'Lifecycle lock is busy') }); }
  async function operate({ tPaths: p, operation, body }) {
    if (!body || !UUID_V4.test(body.operation_id) || !EPOCH.test(body.expected_context_epoch)) throw fail('LIFECYCLE_INVALID_REQUEST', 'operation_id and a 64-hex expected_context_epoch are required');
    return lock(`${p.baselineJsonFile}.mutation-lock`, async () => {
      await recoverLocked(p); const fp = hash({ operation, body }); const replayFile = fileFor(p, 'replayDir', body.operation_id); const priorRaw = readJson(replayFile); const currentBytes = readBytes(p.baselineJsonFile); const loaded = authorityFromBytes(currentBytes); const instant = now();
      const prior = priorRaw && validateReplay(priorRaw, p, `${body.operation_id}.json`);
      if (prior) { if (prior.request_fingerprint !== fp) throw fail('LIFECYCLE_OPERATION_CONFLICT', 'Operation ID was already used with different request'); if (prior.committed_epoch === loaded.persistedEpoch) return prior.response; throw fail('LIFECYCLE_OPERATION_SUPERSEDED', 'Operation was superseded'); }
      if (body.expected_context_epoch !== loaded.persistedEpoch) throw fail('LIFECYCLE_EPOCH_CONFLICT', 'Context epoch is stale');
      const current = loaded.migrated ? migrateOccupancyAuthorityV1ToV2({ baseline: loaded.value, installationTimezone: loaded.value.installation_timezone, migrationInstant: instant }) : loaded.value;
      const next = transition(current, operation, body, instant); const result = response(next, body.operation_id); const canonicalJson = json(next); const plannedIntent = intent(p, next); const r = { version: VERSION, terrarium_id: p.terrariumId || p.terrarium?.id, operation, operation_id: body.operation_id, request_fingerprint: fp, captured_instant: new Date(instant).toISOString(), expected_epoch: loaded.persistedEpoch, new_epoch: next.context_epoch, expected_bytes: currentBytes.toString('base64'), expected_bytes_hash: hash(currentBytes), canonical_json: canonicalJson, canonical_json_hash: hash(canonicalJson), next_authority: next, response: result, response_hash: hash(result), markdown: plannedIntent, registry_alias: plannedIntent.registry };
      const journal = fileFor(p, 'journalDir', body.operation_id); durable(journal, r);
      let committed = false;
      try { const before = readBytes(p.baselineJsonFile); if (!before || !before.equals(currentBytes)) throw fail('LIFECYCLE_EPOCH_CONFLICT', 'Baseline changed during lifecycle mutation.'); writer(p.baselineJsonFile, canonicalJson); committed = true; } catch (e) { if (committed || e.replacementVisible) { e.committed = true; e.response = result; e.repair_status = 'required'; } throw e; }
      try { replayRecord(p, r); await applyDerived(p, r); remove(journal); } catch (e) { e.committed = true; e.response = result; e.repair_status = 'required'; throw e; }
      return result;
    }, { fsImpl: fs, busyError: () => fail('LIFECYCLE_LOCK_BUSY', 'Lifecycle lock is busy') });
  }
  const load = p => authorityFromBytes(readBytes(p.baselineJsonFile)).value;
  return { operate, load, recover, recoverAtStartup, recoverLocked, assertRepairClearLocked, completeRestoreLocked, prepareRestoreRepairLocked, completeRestoreRepairLocked, markRestorePublicationCompletedLocked, finalizeRestoreRepairLocked, abandonRestoreRepairLocked, discoverRestoreRepairIds, hasPendingRepair: p => restoreJournals(p).length > 0 || (() => { try { return fs.readdirSync(pathsFor(p).journalDir).some(n => n.endsWith('.json')); } catch (e) { if (e.code === 'ENOENT') return false; throw fail('LIFECYCLE_DURABLE_STATE_CORRUPT', 'Cannot enumerate lifecycle journals'); } })() };
}
module.exports = { createResidentLifecycleService };
