'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createControlledFixture, applyFixtureDelta } = require('../tools/blue-whale/bw-c20-source-proof/fixtures');
const { captureAuthorityDelta } = require('../tools/blue-whale/bw-c20-source-proof/capture');
const { drainObserverLog, createWitness } = require('../tools/blue-whale/bw-c20-source-proof/witness');

describe('BW-C20 mandatory trusted-cut boundaries', () => {
  let root, fixture, roots;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-trust-'));
    fixture = createControlledFixture({ root, scale: 128 });
    roots = { root: fixture.root, appDir: fixture.appDir, mediaDir: fixture.mediaDir, dbPath: fixture.dbPath };
  });
  afterEach(() => { fixture.close(); fs.rmSync(root, { recursive: true }); });
  function capture(witness, parentCut = fixture.seedCut, containedSourceRoots = roots) {
    return captureAuthorityDelta({ db: fixture.db, witness, context: fixture.context, parentCut, containedSourceRoots });
  }

  test.each(['digest', 'seriesTips', 'fileIdentities'])('omitting %s cannot silently disable trusted-parent admission', field => {
    const { witness } = applyFixtureDelta(fixture);
    expect(() => capture(witness, { ...fixture.seedCut, [field]: undefined })).toThrow(/mandatory trust inputs/);
  });

  test('omitting source roots cannot skip pre/post capture drift checks', () => {
    const { witness } = applyFixtureDelta(fixture);
    expect(() => capture(witness, fixture.seedCut, null)).toThrow(/source roots are mandatory/);
  });

  test('missing one trusted series or file identity fails closed', () => {
    const { witness } = applyFixtureDelta(fixture);
    expect(() => capture(witness, { ...fixture.seedCut, seriesTips: {} })).toThrow(/trusted parent tip/);
    expect(() => capture(witness, { ...fixture.seedCut, fileIdentities: {} })).toThrow(/trusted parent/);
  });

  test('a witnessed direct series mutation without an event cannot become the next trusted tip', () => {
    const series = fixture.db.prepare('SELECT series_id FROM sensor_logical_series LIMIT 1').get();
    fixture.db.prepare('UPDATE sensor_logical_series SET name=? WHERE series_id=?').run('unjustified synthetic mutation', series.series_id);
    const changes = drainObserverLog(fixture.db);
    const witness = createWitness({ ...fixture.context, cut: { ordinal: 1, parentOrdinal: 0 }, changes, files: [], media: [] });
    expect(() => capture(witness)).toThrow(/not justified/);
  });

  test('next tips derive from validated folds with no post-snapshot all-series read', () => {
    const { witness } = applyFixtureDelta(fixture, { transitionsCount: 2 });
    const sql = [];
    const original = fixture.db.prepare.bind(fixture.db);
    fixture.db.prepare = statement => { sql.push(statement); return original(statement); };
    let result;
    try { result = capture(witness); } finally { fixture.db.prepare = original; }
    expect(sql.filter(statement => /FROM\s+sensor_logical_series\b/i.test(statement)).every(statement => /WHERE\s+series_id\s*=\s*\?/i.test(statement))).toBe(true);
    expect(sql.at(-1)).toBe('ROLLBACK');
    const series = fixture.db.prepare('SELECT series_id, purpose, purpose_version, name, name_version FROM sensor_logical_series LIMIT 1').get();
    expect(result.nextCut.seriesTips[series.series_id]).toEqual(expect.objectContaining(series));
    expect(result.nextCut.digest).toBe(witness.digest);
  });
});
