// Local scripted synthetic demo explanation for Arcadia Demo Mode (KA-02 style).
// Never contacts any provider, never reads real state, and expands step instructions strictly
// from the snapshot's curated matched_runbooks.
export function createDemoTroubleshooterManifest(snapshot) {
  const stepCount = (snapshot.matched_runbooks || []).reduce((sum, rb) => sum + (rb.steps?.length || 0), 0);
  const sessionId = `demo-ts-${Date.now()}`;
  const hash = snapshot.diagnostic_snapshot_hash || '0'.repeat(64);
  return {
    session_id: sessionId,
    diagnostic_snapshot_hash: hash,
    prepared_projection_hash: hash,
    idle_expires_at: new Date(Date.now() + 30 * 60000).toISOString(),
    expires_at: new Date(Date.now() + 120 * 60000).toISOString(),
    manifest: {
      projection_version: 'troubleshooter-projection-v1',
      runbook_catalog_version: snapshot.runbook_catalog_version || 'gaia-runbooks-v1',
      diagnostic_snapshot_hash: hash,
      prepared_projection_hash: hash,
      generated_at: snapshot.generated_at,
      timezone: snapshot.timezone || 'Etc/UTC',
      caller_role: snapshot.caller_role || 'keeper',
      requested_subsystem: snapshot.requested?.subsystem || 'all',
      provider: 'google',
      model: { id: 'local-synthetic', name: 'Local synthetic demonstration' },
      counts: {
        facts_included: (snapshot.facts || []).length,
        symptoms_detected: (snapshot.symptoms || []).length,
        matched_runbooks: (snapshot.matched_runbooks || []).length,
        curated_steps: stepCount,
        unmatched_symptoms: snapshot.unmatched_count || 0
      },
      projection_bytes: 1024,
      projection_limit_bytes: 32768,
      compacted: false,
      omissions: [],
      excluded_categories: ['raw_logs', 'stack_traces', 'filesystem_paths', 'urls_and_hostnames', 'credentials', 'photos', 'keeper_notes', 'care_sheets']
    },
    limits: {
      output_tokens: 2000,
      idle_minutes: 30,
      lifetime_minutes: 120
    }
  };
}

export function createDemoTroubleshooterExplanation(snapshot, sessionId) {
  const facts = Array.isArray(snapshot.facts) ? snapshot.facts : [];
  const symptoms = Array.isArray(snapshot.symptoms) ? snapshot.symptoms.filter(item => item.matched) : [];
  const runbooks = Array.isArray(snapshot.matched_runbooks) ? snapshot.matched_runbooks : [];
  const fallbackFactId = facts[0]?.id || 'D-01';
  const factBySubsystem = sub => facts.filter(f => f.subsystem === sub).map(f => f.id);

  // Order upstream infrastructure runbooks (sensors/camera storage) ahead of downstream report/timelapse retries.
  const orderWeight = { sensors_pi: 0, camera: 1, backup_diagnostics: 2, timelapse: 3, reports: 4 };
  const sortedRunbooks = [...runbooks].sort((a, b) => (orderWeight[a.subsystem] ?? 9) - (orderWeight[b.subsystem] ?? 9));

  const ordered_steps = [];
  for (const rb of sortedRunbooks) {
    const rbFacts = factBySubsystem(rb.subsystem);
    const cited = rbFacts.length ? rbFacts.slice(0, 2) : [fallbackFactId];
    for (const [idx, step] of (rb.steps || []).entries()) {
      const priority_label = ordered_steps.length === 0 ? 'Check first'
        : idx === 0 ? 'Check next' : 'If still unresolved';
      ordered_steps.push({
        step_id: step.step_id,
        runbook_id: rb.runbook_id,
        subsystem: rb.subsystem,
        priority_label,
        rationale: idx === 0
          ? `Prioritized because the cited facts (${cited.join(', ')}) indicate an active ${rb.subsystem.replace('_', ' ')} symptom before downstream retries.`
          : `Follow-up curated step from ${rb.runbook_id} grounded in ${cited.join(', ')} if earlier checks do not clear the condition.`,
        evidence_ids: cited,
        title: step.title,
        instruction: step.instruction,
        actor: step.actor,
        in_app_target: step.in_app_target,
        safety_note: step.safety_note,
        doc_reference: rb.doc_reference
      });
    }
  }

  const cross_subsystem_notes = sortedRunbooks.length > 1 ? [{
    title: 'Check upstream source availability before retrying downstream jobs',
    detail: 'Multiple subsystems reported faults in this synthetic snapshot. Confirming upstream connectivity or storage readiness first avoids repeating downstream compilation or render failures.',
    evidence_ids: [...new Set(ordered_steps.slice(0, 3).flatMap(step => step.evidence_ids))],
    symptom_codes: symptoms.map(item => item.symptom_code),
    confidence: 'Medium'
  }] : [];

  const sourceIds = [...new Set([...ordered_steps.flatMap(s => s.evidence_ids), ...facts.slice(0, 3).map(f => f.id)])];
  const source_views = Object.fromEntries(sourceIds.map(id => {
    const found = facts.find(item => item.id === id);
    return [id, found?.source_view || { fact_id: id, subsystem: 'all', terrarium_id: null, scope_name: 'Installation', target: 'reports', label: 'Synthetic diagnostic fact' }];
  }));

  return {
    session_id: sessionId,
    diagnostic_snapshot_hash: snapshot.diagnostic_snapshot_hash,
    prepared_projection_hash: snapshot.diagnostic_snapshot_hash,
    idle_expires_at: new Date(Date.now() + 30 * 60000).toISOString(),
    response: {
      situation_summary: sortedRunbooks.length > 1
        ? 'This scripted local demonstration prioritizes upstream connectivity and storage checks before retrying downstream tasks, using only the matched curated Gaia runbooks.'
        : 'This scripted local demonstration orders the matched curated Gaia runbook steps from immediate in-app checks to operator verification.',
      ordered_steps,
      cross_subsystem_notes,
      uncertainty_and_limits: [
        'This is a local, scripted Arcadia demonstration, not a live AI provider response.',
        'Normalized diagnostics cannot verify physical power, network cabling, or host service state without direct inspection.'
      ],
      approved_source_views: sourceIds
    },
    source_views,
    provenance: {
      provider: 'Local demo',
      model: 'local-synthetic',
      model_version: 'Local demonstration (no provider request)',
      execution: 'local_synthetic',
      generated_at: new Date().toISOString(),
      prompt_version: 'synthetic-demo',
      schema_version: 'troubleshooter-response-v1',
      runbook_catalog_version: snapshot.runbook_catalog_version || 'gaia-runbooks-v1',
      diagnostic_snapshot_hash: snapshot.diagnostic_snapshot_hash,
      prepared_projection_hash: snapshot.diagnostic_snapshot_hash
    },
    usage: { prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 }
  };
}
