'use strict';

const nodeCrypto = require('crypto');
const { SYMPTOM_CODES } = require('./troubleshooter-runbooks');
const { buildDiagnosticSnapshot } = require('./troubleshooter-facts');

function buildDemoSensorsPi(scopeId, scopeName) {
  return {
    status: 'fault_detected',
    checked_count: 1,
    note: 'Synthetic Arcadia sensor diagnostic fixture.',
    facts: [
      {
        local_key: 'demo_sen_hub',
        category: 'pi_connectivity',
        terrarium_id: null,
        scope_name: 'Installation',
        label: 'Pi sensor hub status',
        in_app_target: 'settings_setup',
        value: { pi_api_configured: true, history_source: 'pi', buzz_coverage: 'partial', buzz_coverage_reason: 'pi_unreachable' }
      },
      {
        local_key: 'demo_sen_enc',
        category: 'enclosure_sensors',
        terrarium_id: scopeId,
        scope_name: scopeName,
        label: 'Enclosure sensor freshness',
        in_app_target: 'overview',
        value: { has_sensors: true, live_status: 'unavailable', cache_status: 'fresh', stale_probe_count: 1, basking_probe_fault_count: 0 }
      }
    ],
    symptoms: [
      {
        symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE,
        severity: 'error',
        terrarium_id: scopeId,
        enclosure_name: scopeName,
        fact_ids: ['demo_sen_hub', 'demo_sen_enc'],
        source: 'server'
      }
    ]
  };
}

function buildDemoCamera(scopeId, scopeName) {
  return {
    status: 'ok',
    checked_count: 1,
    note: 'Synthetic camera archive reports fresh frames.',
    facts: [
      {
        local_key: 'demo_cam_enc',
        category: 'camera_freshness',
        terrarium_id: scopeId,
        scope_name: scopeName,
        label: 'Camera frame storage',
        in_app_target: 'overview',
        value: { storage_configured: true, storage_readable: true, ownership_status: 'configured', freshness_status: 'fresh', frame_age_hours: 1.5, live_view_configured: false }
      }
    ],
    symptoms: []
  };
}

function buildDemoReports(scopeId, scopeName) {
  return {
    status: 'fault_detected',
    checked_count: 1,
    note: 'Synthetic report status reflects upstream telemetry unavailability.',
    facts: [
      {
        local_key: 'demo_rpt_enc',
        category: 'report_execution',
        terrarium_id: scopeId,
        scope_name: scopeName,
        label: 'Data Report status',
        in_app_target: 'reports',
        value: { notes_storage_writable: true, restore_blocked: false, latest_snapshot_status: 'saved', active_generation: false, recent_terminal_status: 'failed', recent_terminal_code: 'REPORT_GENERATION_FAILED' }
      }
    ],
    symptoms: [
      {
        symptom_code: SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED,
        severity: 'warning',
        terrarium_id: scopeId,
        enclosure_name: scopeName,
        fact_ids: ['demo_rpt_enc'],
        source: 'server'
      }
    ]
  };
}

function buildDemoTimelapse(scopeId, scopeName) {
  return {
    status: 'ok',
    checked_count: 1,
    note: 'Synthetic timelapse render state is idle.',
    facts: [
      {
        local_key: 'demo_tlp_enc',
        category: 'timelapse_render',
        terrarium_id: scopeId,
        scope_name: scopeName,
        label: 'Timelapse render state',
        in_app_target: 'settings_timelapse',
        value: { output_storage_writable: true, render_status: 'idle', stabilization_status: 'aligned' }
      }
    ],
    symptoms: []
  };
}

// Committed synthetic fixture for Arcadia Demo Mode. Never reads real files, sensors, cameras, or keys.
function buildDemoDiagnosticSnapshot({
  subsystem = 'all',
  terrariumId = null,
  triggerCode = null,
  now = Date.now,
  timezone = 'Etc/UTC',
  crypto = nodeCrypto
} = {}) {
  const scopeId = terrariumId || 'demo-canopy';
  const scopeName = terrariumId ? terrariumId : 'Cloud Forest (Demo)';
  const rawSubsystems = {
    sensors_pi: buildDemoSensorsPi(scopeId, scopeName),
    camera: buildDemoCamera(scopeId, scopeName),
    reports: buildDemoReports(scopeId, scopeName),
    timelapse: buildDemoTimelapse(scopeId, scopeName),
    backup_diagnostics: {
      status: 'owner_only',
      checked_count: 0,
      note: 'Backup and diagnostics details are read-only synthetic placeholders in Demo Mode.',
      facts: [],
      symptoms: []
    }
  };

  return buildDiagnosticSnapshot({
    rawSubsystems,
    role: 'keeper',
    requested: { subsystem, terrarium_id: terrariumId, trigger_code: triggerCode },
    restoredMode: false,
    timezone,
    nowMs: now(),
    scope: 'demo',
    crypto
  });
}

module.exports = { buildDemoDiagnosticSnapshot };
