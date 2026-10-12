'use strict';
const { AUTHORITY_FORMAT, AUTHORITY_VERSION } = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createFilePublisher } = require('../tools/blue-whale/bw-c20-durable-admission/file-store');
const { assertNotSecretPath, checkCaps } = require('../tools/blue-whale/bw-c20-durable-admission/file-admission');

describe('parent-reconciled durable file obligations', () => {
  let root, options, publisher;
  const put = (relative, bytes) => {
    const file = path.join(options.roots.N, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bytes, { mode: 0o600 }); return file;
  };
  const intent = (id, changes = {}) => ({ operationId: id, writerId: 'native-obs', root: 'N',
    path: 'arbitrary-zone/observations/2026-10-01-observations.jsonl', category: 'obs', operation: 'replace', seed: true,
    beforeVersion: '0', afterVersion: '1', expectedBytes: Buffer.from('head\n{"resident_sighted":true'),
    basis: { scope: 'terrarium', terrariumId: 'arbitrary-zone', registryVersion: 1, contextEpoch: 'generated-epoch' }, ...changes });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-files-reconciled-'));
    const roots = Object.fromEntries(['N', 'T', 'R'].map(key => [key, path.join(root, key)]));
    for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 });
    options = { journalRoot: path.join(root, 'journal'), roots, incarnations: { N: 'n', T: 't', R: 'r' },
      registry: { version: 1, terrariums: [{ id: 'arbitrary-zone' }] } };
    publisher = createFilePublisher(options);
    put('keeper-continuity/events.json', JSON.stringify({ format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: [] }));
  });
  afterEach(() => { publisher.close(); fs.rmSync(root, { recursive: true }); });

  test('a same-process second publisher cannot steal the first lease; malformed owner is retained', () => {
    expect(() => createFilePublisher(options)).toThrow(/locked/);
    publisher.close();
    const lock = path.join(options.journalRoot, '.publisher.lock');
    fs.writeFileSync(lock, '{unknown', { mode: 0o600 });
    expect(() => createFilePublisher(options)).toThrow();
    expect(fs.readFileSync(lock, 'utf8')).toBe('{unknown');
  });

  test('safe unclassified logs and public certificates are not silently omitted by a blanket exclusion', () => {
    expect(() => assertNotSecretPath('arbitrary-zone/animal-history.log')).not.toThrow();
    expect(() => assertNotSecretPath('arbitrary-zone/public.crt')).not.toThrow();
    expect(() => assertNotSecretPath('arbitrary-zone/credentialing-notes.txt')).not.toThrow();
    expect(() => assertNotSecretPath('arbitrary-zone/support.log')).toThrow();
    expect(() => checkCaps({ category: 'profile_authority', path: 'arbitrary-zone/resident.json', size: 262145 })).toThrow();
  });

  test('missing continuity and root incarnation markers cannot become empty data', () => {
    fs.unlinkSync(path.join(options.roots.N, 'keeper-continuity/events.json'));
    expect(() => publisher.assertSealable()).toThrow(/continuity/);
    put('keeper-continuity/events.json', '{}');
    fs.unlinkSync(path.join(options.roots.R, '.bw-research-incarnation'));
    expect(() => publisher.assertSealable()).toThrow(/incarnation/);
  });

  test('EOF carry survives reopen; candidate completion supersedes only EOF, not completed prefix', async () => {
    const seedIntent = intent('seed'); const file = put(seedIntent.path, seedIntent.expectedBytes);
    publisher.prepare(seedIntent); const seed = await publisher.commit('seed', () => {});
    expect(seed.payloads.map(payload => payload.role)).toEqual(['complete', 'eof']);
    const eof = seed.payloads.find(payload => payload.role === 'eof');
    publisher.close(); publisher = createFilePublisher(options);
    const append = Buffer.from('}\n');
    publisher.prepare(intent('delta', { seed: false, operation: 'append', beforeVersion: '1', afterVersion: '2', expectedBytes: append }));
    const delta = await publisher.commit('delta', () => fs.appendFileSync(file, append));
    expect(delta.range.supersedesEof).toBe(eof.sha256);
    expect(publisher.retainedPayload(delta)).toEqual(Buffer.alloc(0));
    expect(publisher.retainedPayload(seed, 0).toString()).toBe('head\n');
    expect(publisher.retainedPayload(seed, 1).toString()).toBe('{"resident_sighted":true');
    expect(fs.statSync(file).size).toBe(Number(delta.range.completedLfOffset));
  });

  test('SIGKILL after durable publication repairs private state and does not run an append twice', () => {
    publisher.close();
    const modulePath = require.resolve('../tools/blue-whale/bw-c20-durable-admission/file-store');
    const fixtureIntent = intent('killed'); put(fixtureIntent.path, fixtureIntent.expectedBytes);
    const script = `const {createFilePublisher}=require(${JSON.stringify(modulePath)});const fs=require('fs');
      const p=createFilePublisher({...${JSON.stringify(options)},fault:phase=>{if(phase==='after-publication-log')process.kill(process.pid,'SIGKILL')}});
      p.prepare({...${JSON.stringify(fixtureIntent)},expectedBytes:Buffer.from(${JSON.stringify(fixtureIntent.expectedBytes.toString())})});p.commit('killed',()=>{});`;
    const result = spawnSync(process.execPath, ['-e', script], { timeout: 15000, env: { PATH: process.env.PATH } });
    expect(result.signal).toBe('SIGKILL');
    publisher = createFilePublisher(options);
    expect(publisher.cursor().sequence).toBe('1');
    expect(publisher.assertSealable()).toBe(true);
    expect(publisher.retainedPayload(publisher.readRange({ after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: options.incarnations },
      through: publisher.cursor() })[0], 0).toString()).toBe('head\n');
  });

  test('continuity emits only new immutable events and rejects history removal', async () => {
    const file = path.join(options.roots.N, 'keeper-continuity/events.json');
    const empty = { format: AUTHORITY_FORMAT, version: AUTHORITY_VERSION, events: [] };
    const writeEvent = async (id, beforeVersion, events) => {
      const bytes = Buffer.from(JSON.stringify({ ...empty, events }));
      publisher.prepare({ operationId: id, writerId: 'native-continuity', root: 'N', path: 'keeper-continuity/events.json',
        category: 'continuity', operation: 'replace', beforeVersion, afterVersion: String(Number(beforeVersion) + 1), expectedBytes: bytes,
        basis: { scope: 'installation', registryVersion: 1 } });
      return publisher.commit(id, () => fs.writeFileSync(file, bytes));
    };
    const first = { event_id: '00000000-0000-4000-8000-000000000001', timestamp: '2026-10-01T00:00:00.000Z', transition: 'owner_promoted', actor_label: 'Keeper', subject_label: 'Keeper' };
    const second = { ...first, event_id: '00000000-0000-4000-8000-000000000002', timestamp: '2026-10-02T00:00:00.000Z' };
    await writeEvent('continuity-1', '0', [first]);
    publisher.close(); publisher = createFilePublisher(options);
    const pub = await writeEvent('continuity-2', '1', [first, second]);
    expect(pub.payloads[0].role).toBe('events');
    expect(JSON.parse(publisher.retainedPayload(pub))).toEqual([second]);
    await expect(writeEvent('continuity-conflict', '2', [second])).rejects.toThrow(/removed or conflicted/);
    expect(publisher.cursor().sequence).toBe('2');
  });
  test('bound publisher rejects work without its generated lease and exposes only immutable catalog metadata', async () => {
    publisher.bindWriterLease((_writer, lease) => { if (lease?.token !== 'active') throw new Error('Missing writer lease'); });
    const seeded = intent('lease-seed'); put(seeded.path, seeded.expectedBytes);
    expect(() => publisher.prepare(seeded)).toThrow(/lease/);
    publisher.prepare({ ...seeded, lease: { token: 'active' } });
    await expect(publisher.commit('lease-seed', () => {})).rejects.toThrow(/lease/);
    await publisher.commit('lease-seed', () => {}, { lease: { token: 'active' } });
    const catalog = publisher.catalog();
    expect(catalog[0].path).toBe(seeded.path);
    expect(JSON.stringify(catalog)).not.toContain('rawCarry');
    catalog[0].afterVersion = 'forged';
    expect(publisher.catalog()[0].afterVersion).toBe('1');
  });
});
