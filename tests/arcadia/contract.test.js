'use strict';

const contract = require('../../lib/arcadia-contract.json');

describe('EX01 retained Arcadia contract', () => {
  const surfaces = [...contract.global_surface_policies, ...contract.visible_surface_policies];
  const routes = surfaces.flatMap(surface => surface.routes);
  const policy = Object.fromEntries(surfaces.flatMap(surface => surface.routes.map(route => [route, surface.policy])));

  test('session authority never permits real scope or outbound integration fallback', () => {
    expect(contract.runtime).toMatchObject({ requires_local_auth: true, workspace_scope: 'authenticated_session',
      missing_workspace_policy: 'fail_closed_before_real_registry', real_scope_fallback_allowed: false,
      allow_external_network: false, chart_runtime: 'local_version_pinned' });
    expect(contract.runtime.workspace_idle_ttl_seconds).toBe(86400);
    expect(contract.runtime.workspace_max_bytes).toBe(100 * 1024 * 1024);
    expect(contract.runtime.outbound_tripwire_targets).toEqual(expect.arrayContaining([
      'real_notes_root', 'real_backup_root', 'real_camera_roots', 'pi_api', 'oracle_provider', 'legacy_ai_cli', 'smtp'
    ]));
  });
  test('archive is explicitly forbidden; retained routes have distinct canonical policies', () => {
    expect(new Set(routes).size).toBe(routes.length);
    expect(new Set(surfaces.map(surface => surface.id)).size).toBe(surfaces.length);
    expect(policy).toMatchObject({
      'GET /api/archive': 'reject', 'GET /api/archive/download': 'reject',
      'GET /api/observations': 'normal_scoped_read',
      'POST /api/caretaker-note': 'normal_scoped_read_write',
      'POST /api/upload': 'normal_scoped_read_write_with_quota',
      'GET /api/uploads': 'normal_scoped_read_write_with_quota',
      'GET /api/images/uploaded/:filename': 'normal_scoped_read',
      'GET /api/sensors/history': 'demo_adapter_and_session_cache',
      'GET /api/sensors/latest': 'demo_adapter_and_session_cache',
      'GET /api/environment-events': 'normal_scoped_read',
      'POST /api/baseline': 'normal_scoped_read_write',
      'POST /api/residents/:residentId/photo': 'normal_scoped_read_write_with_quota',
      'GET /api/backup/export': 'explain_unavailable',
      'POST /api/backup/restore/apply': 'reject',
      'POST /api/timelapse/render': 'simulate_committed_clip',
      'GET /api/timelapse-candidates/ffmpeg-list': 'normal_scoped_read',
      'GET /api/context-dump': 'simulate_safe_session_output'
    });
    expect(surfaces.every(surface => surface.routes.length || surface.visibility === 'not_arcadia_visible')).toBe(true);
  });
  test('environment timing uses the existing scoped canonical route rather than a demo fallback', () => {
    const { decide } = require('../../lib/authorization');
    expect(policy['GET /api/environment-events']).toBe('normal_scoped_read');
    expect(routes.filter(route => route.includes('/api/environment-events'))).toEqual(['GET /api/environment-events']);
    expect(decide({ role: 'keeper', path: '/api/environment-events', isDemoScope: true }))
      .toMatchObject({ allowed: true, reason: 'demo_scope', classification: 'keeper' });
  });
  test('retired routes and fake AI tasks are absent rather than no-op endpoints', () => {
    expect(contract.ai_actions).toBeUndefined();
    for (const route of routes) {
      expect(route).not.toMatch(/\/api\/(?:report(?:\/|$)|list-reports|generate-report|suggest-photo|unconfirmed-sightings|last-sighting|analyze-latest|catch-up|feedback|oracle|ai-status|agy-status|diagnostic(?:\/|$)|care-sheet\/generate|environment-targets\/generate|care-profile-targets\/generate)/);
      expect(route).not.toMatch(/\/(?:score|reanalyze|reconcile|reconciliation|observation\/edit|observations\/delete|baseline\/export)(?:\/|$)/);
    }
  });
  test('retains raw evidence, manual profiles, media provenance and bounded fixture sizes', () => {
    expect(contract.history).toMatchObject({ rolling_days: 365, high_resolution_days: 45,
      minimum_recent_observation_days: 30, minimum_recent_observation_entries: 180, minimum_sensor_rows: 12000 });
    expect(contract.content.required_fixture_sections).toEqual([
      'registry', 'baseline', 'config', 'observations', 'sensor_history', 'caretaker_notes', 'uploads', 'provenance', 'assets'
    ]);
    expect(contract.content.required_baseline_sections).toContain('care_profiles');
    expect(contract.content.required_baseline_sections).not.toContain('care_reconciliation');
    expect(contract.content.sensor_identity).toEqual(['terrarium', 'label']);
    expect(contract.content.required_asset_ids).toHaveLength(13);
    expect(contract.content.required_asset_ids).toEqual(expect.arrayContaining(['godofredo-profile-left', 'godofredo-profile-right', 'arcadia-timelapse-clip']));
    expect(contract.frontend_state_contract).toMatchObject({ server_status_is_demo_source_of_truth: true,
      local_storage_may_assert_backend_demo_mode: false, reset_requires_confirmation_and_focus_recovery: true, demo_ribbon_persistent: true });
    expect(contract.test_profiles).toEqual(['showcase', 'sensor-gap', 'offline-integrations', 'partial-history', 'mutated']);
  });
});
