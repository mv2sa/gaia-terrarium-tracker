// Keep cleanup routed to the adapter that created a review, even after leaving Demo Mode.
export function routeKeeperReviewApi(real, demo, isDemo) {
  const local = new Set();
  return Object.freeze({
    status: (...args) => (isDemo() ? demo : real).status(...args),
    async prepare(options) {
      const synthetic = isDemo();
      const result = await (synthetic ? demo : real).prepare(options);
      if (synthetic) local.add(result.review_id);
      return result;
    },
    turn: options => (local.has(options.reviewId) ? demo : real).turn(options),
    evidence: options => (local.has(options.reviewId) ? demo : real).evidence(options),
    saveReviewTurn: options => (local.has(options.reviewId) || isDemo() ? demo : real).saveReviewTurn(options),
    async end(options) {
      const adapter = local.has(options.reviewId) ? demo : real;
      try { return await adapter.end(options); } finally { local.delete(options.reviewId); }
    }
  });
}

// This adapter is chosen only by trusted Demo Mode state. It never calls fetch.
export function createDemoKeeperApi(getReportContext) {
  const reviews = new Map();
  const contextFor = id => {
    const review = reviews.get(id);
    if (!review) throw Object.assign(new Error('Demo review ended'), { code: 'REVIEW_EXPIRED' });
    return review;
  };
  return Object.freeze({
    async status() { return { configured: true, enabled: true, validated: true, model: 'local-synthetic', daily_limit: 20, usage: { calls: 0 } }; },
    async prepare({ body }) {
      const { snapshot } = getReportContext(), report = snapshot.report;
      const reviewId = `synthetic-${globalThis.crypto?.randomUUID?.() || Date.now()}`;
      const facts = [{ id: 'dates', label: 'Report period', value: `${report.period.startDate} – ${report.period.endDate} (${report.period.timezone})`, section: 'Report scope' },
        { id: 'coverage', label: 'Included section states', value: report.sections.filter(s => s.state !== 'not_included').map(s => `${s.label}: ${s.state.replace(/_/g, ' ')}`).join('; '), section: 'Coverage' }];
      const missing = report.sections.filter(s => ['empty', 'partial', 'unavailable', 'not_measured'].includes(s.state));
      const prepared = { review_id: reviewId, manifest: { scope_name: report.scope.name, period: report.period, model: { id: 'local-synthetic', name: 'Local synthetic demonstration' },
        sections: report.sections.filter(s => s.state !== 'not_included' && (body.include_notes || s.key !== 'notes')).map(s => s.label),
        evidence_count: facts.length, record_count: report.sections.filter(s => body.include_notes || s.key !== 'notes').reduce((sum, s) => sum + s.records.length, 0), compaction: 'No compaction', omissions: ['Photos excluded', ...(body.include_notes ? [] : ['Keeper notes excluded'])], notes_included: body.include_notes, snapshot_id: reviewId },
        expires_at: new Date(Date.now() + 30 * 60000).toISOString(), limits: { output_tokens: 2000, followups: null, idle_minutes: 30, lifetime_minutes: 120 } };
      reviews.set(reviewId, { prepared, report, facts, missing });
      return prepared;
    },
    async turn({ reviewId }) {
      const r = contextFor(reviewId);
      return { review_id: reviewId, snapshot_id: reviewId, response: {
        answer: r.missing.length ? `Start with the limits of this report: ${r.missing.map(s => s.label).join(', ')} ${r.missing.length === 1 ? 'has' : 'have'} incomplete or missing records. An apparent lack of change in those sections would not establish stable enclosure conditions. Compare the available evidence within ${r.report.period.startDate} – ${r.report.period.endDate} before deciding what to measure next.`
          : 'Read the evidence within the report’s exact dates before comparing it with another period. Included records do not by themselves establish complete coverage or explain why a condition changed.',
        evidence_backed_findings: [{ title: r.missing.length ? 'Coverage changes what a quiet report can tell you' : 'Keep the comparison window consistent',
          detail: r.missing.length ? `The saved section states identify gaps in ${r.missing.map(s => s.label).join(', ')}. Check those sources before interpreting a missing event as evidence that nothing happened.` : `The report runs from ${r.report.period.startDate} to ${r.report.period.endDate}. Check that any comparison uses a compatible interval and measurement coverage.`,
          evidence_ids: ['coverage', 'dates'], review_order: 'Review first', confidence: 'Medium' }],
        missing_limited_evidence: ['This is a local, scripted demonstration, not a Gemini response.', ...r.missing.map(s => `${s.label}: ${s.reason || s.state.replace(/_/g, ' ')}.`)],
        manual_questions_checks: ['Which missing source would most change your interpretation? Inspect its retained readings or records before changing any enclosure setting.', 'Do the report dates match the event or change you want to investigate?'],
        approved_source_views: ['dates', 'coverage'] },
        provenance: { provider: 'Google', model: 'local-synthetic', model_version: 'Local demonstration — no provider request', generated_at: new Date().toISOString(), prompt_version: 'synthetic-demo', schema_version: 'keeper-review-v1', snapshot_id: reviewId },
        usage: { calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 }, remaining_followups: null };
    },
    async evidence({ reviewId, evidenceId }) { return contextFor(reviewId).facts.find(f => f.id === evidenceId); },
    async saveReviewTurn() { throw Object.assign(new Error('Synthetic demo reviews are not saved.'), { code: 'DEMO_SAVE_UNAVAILABLE' }); },
    async end({ reviewId }) { reviews.delete(reviewId); return { deleted: true }; }
  });
}
