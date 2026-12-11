'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createSavedReviewsStore, MAX_SAVED_REVIEWS_PER_SCOPE } = require('../lib/keeper-ai/saved-reviews');
const { RETENTION_MS } = require('../lib/keeper-ai/artifact-io');
const { operationalDataPathReason } = require('../lib/source-ownership');

describe('saved on-demand reviews store', () => {
  let dir, store, now;
  const scope = { id: 'canopy', kind: 'enclosure', name: 'Canopy Vivarium' };

  const makeRecord = (overrides = {}) => ({
    question: 'What changed across the week?',
    generated_at: new Date(now).toISOString(),
    notes_included: false,
    source: {
      kind: 'latest',
      saved_at: new Date(now).toISOString(),
      snapshot_id: 'snap-1',
      review_id: 'rev-1',
      turn_index: 0
    },
    manifest: { scope_name: 'Canopy Vivarium', sections: ['Sensors'], evidence_count: 1, record_count: 1, notes_included: false, snapshot_id: 'snap-1' },
    provenance: {
      provider: 'Google',
      model: 'gemini-4-argon',
      model_version: 'gemini-4-argon',
      execution: 'provider',
      generated_at: new Date(now).toISOString(),
      prompt_version: 'keeper-ai-turn-v6',
      schema_version: 'keeper-ai-response-v2',
      snapshot_id: 'snap-1'
    },
    usage: { prompt_tokens: 100, output_tokens: 40, thinking_tokens: 10, total_tokens: 150 },
    response: {
      answer: 'Humidity stayed inside the configured band.',
      evidence_backed_findings: [{
        title: 'Consistent humidity',
        detail: 'Observed values remained steady.',
        evidence_ids: ['e1'],
        review_order: 'Review first',
        confidence: 'Medium'
      }],
      missing_limited_evidence: ['One brief sensor gap.'],
      manual_questions_checks: ['Check mister reservoir.'],
      approved_source_views: ['e1']
    },
    cited_evidence: [{ id: 'e1', label: 'Humidity mean', value: { mean: 72 }, section: 'Sensor Telemetry' }],
    ...overrides
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-review-'));
    now = Date.parse('2026-01-01T00:00:00.000Z');
    store = createSavedReviewsStore({ notesDir: dir, fs, path, crypto, nowMs: () => now });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('saves idempotently, strips stray fields, resolves frozen evidence, and has no early delete API', () => {
    const withStray = { ...makeRecord(), raw_provider_envelope: 'secret', extra: true };
    const saved = store.saveReview({ scope, record: withStray });
    expect(saved).toMatchObject({ saved: true, already_saved: false, count: 1, max_saved: MAX_SAVED_REVIEWS_PER_SCOPE });
    expect(store.saveReview({ scope, record: makeRecord() })).toMatchObject({ already_saved: true, count: 1, save_id: saved.save_id });

    const detail = store.readSavedReview({ scope, saveId: saved.save_id });
    expect(detail).not.toHaveProperty('cited_evidence');
    expect(detail).not.toHaveProperty('raw_provider_envelope');
    expect(detail).not.toHaveProperty('extra');
    expect(detail.provenance.provider).toBe('Google');

    const ev = store.readSavedReviewEvidence({ scope, saveId: saved.save_id, evidenceId: 'e1' });
    expect(ev).toEqual({ id: 'e1', label: 'Humidity mean', value: { mean: 72 }, section: 'Sensor Telemetry' });
    expect(() => store.readSavedReviewEvidence({ scope, saveId: saved.save_id, evidenceId: 'uncited' }))
      .toThrow(expect.objectContaining({ code: 'EVIDENCE_NOT_FOUND', status: 404 }));
    expect(() => store.readSavedReview({ scope, saveId: 'bad-id' })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_INVALID', status: 400 }));
    expect(() => store.readSavedReview({ scope, saveId: `ai-review-${now}-00000000-0000-4000-8000-000000000000` }))
      .toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_NOT_FOUND', status: 404 }));
    expect(store.deleteReview).toBeUndefined();
    expect(operationalDataPathReason(`${scope.id}/.keeper-reports/${saved.save_id}.json`)).toBe('derived-report');
  });

  test('enforces strict 12-item capacity and measures 12-week expiry from generated_at', () => {
    const firstGen = now;
    for (let i = 0; i < 12; i++) {
      now = firstGen + i * 3600000;
      const item = makeRecord({ generated_at: new Date(now).toISOString() });
      item.source.turn_index = i;
      item.provenance.generated_at = item.generated_at;
      store.saveReview({ scope, record: item });
    }
    const extra = makeRecord({ generated_at: new Date(now + 1000).toISOString() });
    extra.source.turn_index = 12;
    extra.provenance.generated_at = extra.generated_at;
    expect(() => store.saveReview({ scope, record: extra })).toThrow(expect.objectContaining({
      code: 'SAVED_REVIEW_LIMIT_REACHED',
      status: 409,
      earliest_expiry_at: new Date(firstGen + RETENTION_MS).toISOString()
    }));

    // Saving an older answer whose generated_at is 11 weeks ago expires in 1 week, not 12 weeks from save time.
    now = firstGen + RETENTION_MS;
    // Exactly at 12 weeks from firstGen, the first review is expired and hidden from read-only list.
    const listed = store.listSavedReviews({ scope });
    expect(listed.count).toBe(11);
    const reportsDir = path.join(dir, scope.id, '.keeper-reports');
    // listSavedReviews is pure read-only: still 12 files on disk until save/prune runs.
    expect(fs.readdirSync(reportsDir).filter(f => f.startsWith('ai-review-'))).toHaveLength(12);

    const oldGen = now - (RETENTION_MS - 86400000);
    const olderAnswer = makeRecord({ generated_at: new Date(oldGen).toISOString() });
    olderAnswer.source.turn_index = 99;
    olderAnswer.provenance.generated_at = olderAnswer.generated_at;
    const savedOlder = store.saveReview({ scope, record: olderAnswer });
    expect(savedOlder.count).toBe(12);
    expect(savedOlder.expires_at).toBe(new Date(oldGen + RETENTION_MS).toISOString());

    now = firstGen + 2 * RETENTION_MS;
    expect(store.pruneExpired({ scope })).toEqual({ pruned: 12 });
    expect(store.listSavedReviews({ scope })).toMatchObject({ count: 0, earliest_expiry_at: null, reviews: [] });
  });

  test('ENOSPC and post-rename failures isolate primary observation files and existing saves', () => {
    const obsDir = path.join(dir, scope.id, 'observations');
    fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });
    const obsFile = path.join(obsDir, '2026-01-01-observations.jsonl');
    const obsBytes = Buffer.from('{"type":"caretaker_note","note":"primary"}\n');
    fs.writeFileSync(obsFile, obsBytes, { mode: 0o600 });

    const first = store.saveReview({ scope, record: makeRecord() });
    const firstFile = path.join(dir, scope.id, '.keeper-reports', `${first.save_id}.json`);
    const firstBytes = fs.readFileSync(firstFile);

    const enospcStore = createSavedReviewsStore({
      notesDir: dir,
      fs: { ...fs, writeSync: () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } },
      path, crypto, nowMs: () => now + 5000
    });
    const secondRec = makeRecord({ generated_at: new Date(now + 5000).toISOString() });
    secondRec.source.turn_index = 1;
    secondRec.provenance.generated_at = secondRec.generated_at;
    expect(() => enospcStore.saveReview({ scope, record: secondRec }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_DISK_FULL', status: 503 }));

    expect(fs.readFileSync(obsFile)).toEqual(obsBytes);
    expect(fs.readFileSync(firstFile)).toEqual(firstBytes);
    // Extra unknown manifest fields or forbidden nested evidence keys fail closed as SAVED_REVIEW_CORRUPT.
    const reportsDir = path.join(dir, scope.id, '.keeper-reports');
    const saved = store.saveReview({ scope, record: makeRecord({ generated_at: new Date(now + 10000).toISOString(), source: { kind: 'latest', saved_at: new Date(now).toISOString(), snapshot_id: 'snap-1', review_id: 'rev-1', turn_index: 5 } }) });
    const savedPath = path.join(reportsDir, `${saved.save_id}.json`);
    const raw = JSON.parse(fs.readFileSync(savedPath, 'utf8'));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, manifest: { ...raw.manifest, unexpected: 'x' } }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, manifest: { ...raw.manifest, period: { startDate: '2026-01-01', privatePath: '/etc/shadow' } } }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, cited_evidence: [{ id: 'e1', label: 'H', value: { path: '/private/file' }, section: 'S' }] }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, cited_evidence: [{ id: 'e1', label: 'H', value: { privatePath: '/private/file' }, section: 'S' }] }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, manifest: { ...raw.manifest, model: { id: 'm', extra: 1 } } }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, manifest: { ...raw.manifest, omissions: [123] } }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, usage: { prompt_tokens: -1, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 } }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, provenance: { ...raw.provenance, execution: 'invalid' } }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    let deep = { leaf: 1 };
    for (let i = 0; i < 25; i++) deep = { nested: deep };
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, cited_evidence: [{ id: 'e1', label: 'H', value: deep, section: 'S' }] }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify({ ...raw, cited_evidence: [{ id: 'e1', label: 'H', value: { api_key: 'secret' }, section: 'S' }] }), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.writeFileSync(savedPath, 'null', { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'ARTIFACT_CORRUPT' }));
    fs.writeFileSync(savedPath, JSON.stringify(raw), { mode: 0o600 });
  });

  test('rejects tampered, extra-key, uncited-evidence, and unsafe files', () => {
    const badExtra = makeRecord();
    badExtra.cited_evidence.push({ id: 'unused', label: 'Unused', value: 1, section: 'Other' });
    expect(() => store.saveReview({ scope, record: badExtra })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));

    const saved = store.saveReview({ scope, record: makeRecord() });
    const file = path.join(dir, scope.id, '.keeper-reports', `${saved.save_id}.json`);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    parsed.injected = 'bad';
    fs.writeFileSync(file, JSON.stringify(parsed), { mode: 0o600 });
    expect(() => store.readSavedReview({ scope, saveId: saved.save_id })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));

    fs.chmodSync(file, 0o644);
    expect(() => store.listSavedReviews({ scope })).toThrow(expect.objectContaining({ code: 'ARTIFACT_PATH_UNSAFE' }));
    fs.chmodSync(file, 0o600);
    fs.unlinkSync(file);

    // Invalid usage, invalid provenance, invalid report_id, and stray non-matching filename prefix.
    const badProv = makeRecord();
    badProv.provenance.execution = 'invalid';
    expect(() => store.saveReview({ scope, record: badProv })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));

    const badSourceReportId = makeRecord();
    badSourceReportId.source.report_id = '   ';
    expect(() => store.saveReview({ scope, record: badSourceReportId })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));

    const badPrefixFile = path.join(dir, scope.id, '.keeper-reports', 'ai-review-not-valid.json');
    fs.writeFileSync(badPrefixFile, '{}', { mode: 0o600 });
    expect(() => store.listSavedReviews({ scope })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    fs.unlinkSync(badPrefixFile);

    // Non-object record and missing usage defaults cleanly.
    expect(() => store.saveReview({ scope, record: null })).toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_CORRUPT' }));
    const noUsage = makeRecord({ usage: undefined });
    noUsage.source.turn_index = 42;
    const savedNoUsage = store.saveReview({ scope, record: noUsage });
    expect(store.readSavedReview({ scope, saveId: savedNoUsage.save_id }).usage).toEqual({
      prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0
    });
    // Reading an expired saved review returns 404.
    now += RETENTION_MS + 1000;
    expect(() => store.readSavedReview({ scope, saveId: savedNoUsage.save_id }))
      .toThrow(expect.objectContaining({ code: 'SAVED_REVIEW_NOT_FOUND', status: 404 }));
  });
});
