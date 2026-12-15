'use strict';

const RUNBOOK_CATALOG_VERSION = 'gaia-runbooks-v1';

const SUBSYSTEM_IDS = Object.freeze([
  'sensors_pi',
  'camera',
  'reports',
  'timelapse',
  'backup_diagnostics'
]);

const IN_APP_TARGETS = Object.freeze({
  overview: Object.freeze({ id: 'overview', label: 'Open Overview', tab: 'tab-overview', settingsSection: null }),
  reports: Object.freeze({ id: 'reports', label: 'Stay in Reports', tab: 'tab-reports', settingsSection: null }),
  buzz_inbox: Object.freeze({ id: 'buzz_inbox', label: 'Open Monitoring incidents', tab: 'tab-reports', settingsSection: 'buzz' }),
  settings_setup: Object.freeze({ id: 'settings_setup', label: 'Open Setup & Hardware', tab: 'tab-settings', settingsSection: 'setup-hardware' }),
  settings_sensors: Object.freeze({ id: 'settings_sensors', label: 'Open Sensor Assignment', tab: 'tab-settings', settingsSection: 'setup-hardware' }),
  settings_camera: Object.freeze({ id: 'settings_camera', label: 'Open Camera Settings', tab: 'tab-settings', settingsSection: 'setup-hardware' }),
  settings_timelapse: Object.freeze({ id: 'settings_timelapse', label: 'Open Timelapse Configuration', tab: 'tab-settings', settingsSection: 'timelapse' }),
  settings_backup: Object.freeze({ id: 'settings_backup', label: 'Open Backup & Restore', tab: 'tab-settings', settingsSection: 'data-support' }),
  settings_diagnostics: Object.freeze({ id: 'settings_diagnostics', label: 'Open Support & Diagnostics', tab: 'tab-settings', settingsSection: 'data-support' })
});

const SYMPTOM_CODES = Object.freeze({
  // Sensors & Raspberry Pi connectivity
  SYM_SEN_PI_NOT_CONFIGURED: 'SYM_SEN_PI_NOT_CONFIGURED',
  SYM_SEN_PI_UNREACHABLE: 'SYM_SEN_PI_UNREACHABLE',
  SYM_SEN_PI_API_ERROR: 'SYM_SEN_PI_API_ERROR',
  SYM_SEN_PI_UPGRADE_OR_TRANSITION: 'SYM_SEN_PI_UPGRADE_OR_TRANSITION',
  SYM_SEN_PROBE_STALE_OR_MISSING: 'SYM_SEN_PROBE_STALE_OR_MISSING',
  SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT: 'SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT',
  SYM_SEN_TIMESTAMP_INVALID: 'SYM_SEN_TIMESTAMP_INVALID',
  SYM_SEN_HISTORY_AUTHORITY_UNAVAILABLE: 'SYM_SEN_HISTORY_AUTHORITY_UNAVAILABLE',
  // Camera ingestion & capture health
  SYM_CAM_STORAGE_UNREADABLE: 'SYM_CAM_STORAGE_UNREADABLE',
  SYM_CAM_PREFIX_CONFLICT: 'SYM_CAM_PREFIX_CONFLICT',
  SYM_CAM_FRAMES_MISSING: 'SYM_CAM_FRAMES_MISSING',
  SYM_CAM_FRAMES_STALE: 'SYM_CAM_FRAMES_STALE',
  SYM_CAM_TIMESTAMP_INVALID: 'SYM_CAM_TIMESTAMP_INVALID',
  SYM_CAM_LIVE_CERT_OR_PIN: 'SYM_CAM_LIVE_CERT_OR_PIN',
  SYM_CAM_LIVE_AUTH_OR_LOCKED: 'SYM_CAM_LIVE_AUTH_OR_LOCKED',
  SYM_CAM_LIVE_UNREACHABLE: 'SYM_CAM_LIVE_UNREACHABLE',
  // Data Report compilation
  SYM_RPT_RESTORE_BLOCKED: 'SYM_RPT_RESTORE_BLOCKED',
  SYM_RPT_BUSY_OR_IN_PROGRESS: 'SYM_RPT_BUSY_OR_IN_PROGRESS',
  SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT: 'SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT',
  SYM_RPT_STORAGE_OR_SIZE_LIMIT: 'SYM_RPT_STORAGE_OR_SIZE_LIMIT',
  SYM_RPT_COMPILATION_OR_VALIDATION_FAILED: 'SYM_RPT_COMPILATION_OR_VALIDATION_FAILED',
  SYM_RPT_CONTEXT_OR_SCOPE_INVALID: 'SYM_RPT_CONTEXT_OR_SCOPE_INVALID',
  SYM_RPT_WEEKLY_SWEEP_FAILED: 'SYM_RPT_WEEKLY_SWEEP_FAILED',
  // Timelapse generation
  SYM_TLP_STORAGE_PRESSURE: 'SYM_TLP_STORAGE_PRESSURE',
  SYM_TLP_STORAGE_QUOTA_OR_ACCESS: 'SYM_TLP_STORAGE_QUOTA_OR_ACCESS',
  SYM_TLP_CLEANUP_PENDING: 'SYM_TLP_CLEANUP_PENDING',
  SYM_TLP_FRAMES_MISSING_OR_FILTERED: 'SYM_TLP_FRAMES_MISSING_OR_FILTERED',
  SYM_TLP_QUALITY_CACHE_OR_BUSY: 'SYM_TLP_QUALITY_CACHE_OR_BUSY',
  SYM_TLP_ENCODE_FAILED: 'SYM_TLP_ENCODE_FAILED',
  SYM_TLP_STABILIZATION_BYPASSED: 'SYM_TLP_STABILIZATION_BYPASSED',
  // Backup & diagnostics operations
  SYM_BKP_RESTORE_FENCED: 'SYM_BKP_RESTORE_FENCED',
  SYM_BKP_RECONCILIATION_REQUIRED: 'SYM_BKP_RECONCILIATION_REQUIRED',
  SYM_BKP_SCHEDULE_CONFIG_OR_JOURNAL_FAULT: 'SYM_BKP_SCHEDULE_CONFIG_OR_JOURNAL_FAULT',
  SYM_BKP_SCHEDULE_FAILED_OR_MISSED: 'SYM_BKP_SCHEDULE_FAILED_OR_MISSED',
  SYM_BKP_CAPACITY_OR_WRITE_FAULT: 'SYM_BKP_CAPACITY_OR_WRITE_FAULT',
  SYM_BKP_DIAGNOSTICS_BUNDLE_FAILED: 'SYM_BKP_DIAGNOSTICS_BUNDLE_FAILED',
  // Unmatched closed fallback (never eligible for AI)
  SYM_UNMATCHED: 'SYM_UNMATCHED'
});

const TRIGGER_CODE_ALLOWLIST = Object.freeze({
  // Sensors & Pi
  PI_OFFLINE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE }),
  PI_NOT_CONFIGURED: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PI_NOT_CONFIGURED }),
  SENSOR_SOURCE_UNAVAILABLE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE }),
  BUZZ_HUB_OUTAGE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE }),
  BUZZ_PROBE_OUTAGE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING }),
  SENSOR_STALE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING }),
  BASKING_PROBE_UNAVAILABLE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT }),
  BASKING_PROBE_AMBIGUOUS: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT }),
  SENSOR_HISTORY_UNAVAILABLE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_HISTORY_AUTHORITY_UNAVAILABLE }),
  SENSOR_AUTHORITY_UNAVAILABLE: Object.freeze({ subsystem: 'sensors_pi', symptom_code: SYMPTOM_CODES.SYM_SEN_HISTORY_AUTHORITY_UNAVAILABLE }),
  // Camera
  CAMERA_UNAVAILABLE: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_STORAGE_UNREADABLE }),
  CAMERA_PREFIX_REQUIRED: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_PREFIX_CONFLICT }),
  CAMERA_MISSING: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_FRAMES_MISSING }),
  CAMERA_STALE: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_FRAMES_STALE }),
  CAMERA_FRAME_TIME_INVALID: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_TIMESTAMP_INVALID }),
  CAMERA_CERTIFICATE_CHANGED: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_CERT_OR_PIN }),
  CAMERA_PIN_NOT_CONFIGURED: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_CERT_OR_PIN }),
  CAMERA_AUTH_REJECTED: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_AUTH_OR_LOCKED }),
  CAMERA_LOCKED: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_AUTH_OR_LOCKED }),
  CAMERA_CREDENTIAL_MISSING: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_AUTH_OR_LOCKED }),
  CAMERA_CREDENTIAL_STORAGE_INSECURE: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_AUTH_OR_LOCKED }),
  CAMERA_TIMEOUT: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_UNREACHABLE }),
  CAMERA_UNREACHABLE: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_UNREACHABLE }),
  CAMERA_RESPONSE_INVALID: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_UNREACHABLE }),
  CAMERA_HOST_INVALID: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_UNREACHABLE }),
  CAMERA_CONFIG_UNAVAILABLE: Object.freeze({ subsystem: 'camera', symptom_code: SYMPTOM_CODES.SYM_CAM_LIVE_UNREACHABLE }),
  // Data Reports
  REPORT_RESTORE_BLOCKED: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_RESTORE_BLOCKED }),
  RESTORED_INSTALLATION_READ_ONLY: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_RESTORE_BLOCKED }),
  REPORT_GENERATION_BUSY: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_BUSY_OR_IN_PROGRESS }),
  REPORT_GENERATION_IN_PROGRESS: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_BUSY_OR_IN_PROGRESS }),
  REPORT_IN_PROGRESS: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_BUSY_OR_IN_PROGRESS }),
  REPORT_SAVE_UNCERTAIN: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT }),
  REPORT_TIMEOUT: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT }),
  REPORT_RESULT_UNCONFIRMED: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT }),
  REPORT_RESPONSE_UNREADABLE: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT }),
  REPORT_RESPONSE_INVALID: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT }),
  REPORT_SAVE_FAILED: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_STORAGE_OR_SIZE_LIMIT }),
  REPORT_SAVE_TOO_LARGE: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_STORAGE_OR_SIZE_LIMIT }),
  REPORT_GENERATION_FAILED: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED }),
  REPORT_VALIDATION_FAILED: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED }),
  RESIDENT_CONTEXT_UNAVAILABLE: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID }),
  RESIDENT_CONTEXT_AMBIGUOUS: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID }),
  REPORT_SCOPE_REQUIRED: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID }),
  REPORT_SCOPE_UNAVAILABLE: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID }),
  DATA_REPORT_RANGE_INVALID: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID }),
  REPORT_WEEKLY_FAILED: Object.freeze({ subsystem: 'reports', symptom_code: SYMPTOM_CODES.SYM_RPT_WEEKLY_SWEEP_FAILED }),
  // Timelapse
  TIMELAPSE_STAGING_SPACE: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_STORAGE_PRESSURE }),
  TIMELAPSE_STAGING_LIMIT: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_STORAGE_PRESSURE }),
  TIMELAPSE_STAGING_ISOLATION: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_STORAGE_QUOTA_OR_ACCESS }),
  TIMELAPSE_CLEANUP_PENDING: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_CLEANUP_PENDING }),
  TIMELAPSE_FRAMES_UNAVAILABLE: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_FRAMES_MISSING_OR_FILTERED }),
  TIMELAPSE_NO_MATCHING_FRAMES: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_FRAMES_MISSING_OR_FILTERED }),
  TIMELAPSE_RANGE_INVALID: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_FRAMES_MISSING_OR_FILTERED }),
  TIMELAPSE_QUALITY_BUSY: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_QUALITY_CACHE_OR_BUSY }),
  TIMELAPSE_QUALITY_CACHE_UNAVAILABLE: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_QUALITY_CACHE_OR_BUSY }),
  TIMELAPSE_ENCODE_VERIFICATION: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_ENCODE_FAILED }),
  TIMELAPSE_RENDER_FAILED: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_ENCODE_FAILED }),
  TIMELAPSE_STABILIZATION_BYPASSED: Object.freeze({ subsystem: 'timelapse', symptom_code: SYMPTOM_CODES.SYM_TLP_STABILIZATION_BYPASSED }),
  // Backup & diagnostics
  BACKUP_SCHEDULE_RESTORE_FENCED: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_RESTORE_FENCED }),
  BACKUP_DELIVERY_RECONCILIATION_REQUIRED: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_RECONCILIATION_REQUIRED }),
  BACKUP_SCHEDULE_CONFIG_INVALID: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_SCHEDULE_CONFIG_OR_JOURNAL_FAULT }),
  BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_SCHEDULE_CONFIG_OR_JOURNAL_FAULT }),
  BACKUP_SCHEDULE_FAILED: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_SCHEDULE_FAILED_OR_MISSED }),
  BACKUP_EXPORT_DISK_FULL: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_CAPACITY_OR_WRITE_FAULT }),
  BACKUP_DELIVERY_CAPACITY_INSUFFICIENT: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_CAPACITY_OR_WRITE_FAULT }),
  DIAGNOSTICS_BUNDLE_FAILED: Object.freeze({ subsystem: 'backup_diagnostics', symptom_code: SYMPTOM_CODES.SYM_BKP_DIAGNOSTICS_BUNDLE_FAILED })
});

function step(step_id, title, instruction, actor, in_app_target, safety_note) {
  return Object.freeze({ step_id, title, instruction, actor, in_app_target, safety_note });
}

function runbook({ runbook_id, subsystem, symptom_codes, title, summary, required_role, doc_reference, steps }) {
  const ordered = steps.map((item, idx) => Object.freeze({ ...item, default_order: idx + 1 }));
  return Object.freeze({
    runbook_id,
    subsystem,
    symptom_codes: Object.freeze([...symptom_codes]),
    title,
    summary,
    required_role,
    doc_reference,
    steps: Object.freeze(ordered)
  });
}

const RUNBOOKS = Object.freeze([
  // ── Sensors & Raspberry Pi connectivity ──────────────────────────────────
  runbook({
    runbook_id: 'RB-SEN-01',
    subsystem: 'sensors_pi',
    symptom_codes: [SYMPTOM_CODES.SYM_SEN_PI_NOT_CONFIGURED],
    title: 'Sensor hub address is not configured',
    summary: 'At least one scope has sensors enabled, but the installation does not have a configured Pi sensor API address.',
    required_role: 'owner',
    doc_reference: 'docs/troubleshooting/pi-sensors.md',
    steps: [
      step('STEP-SEN-01-A', 'Confirm whether this enclosure uses live sensors', 'Review the enclosure capability settings in Settings -> Setup & Hardware to confirm whether sensor telemetry is intended for this enclosure.', 'owner', 'settings_setup', 'Disabling sensors marks telemetry as Not measured without deleting retained history.'),
      step('STEP-SEN-01-B', 'Configure the sensor-hub connection on the host', 'Have the server operator verify the installation environment supplies the sensor-hub API setting and restart the app through the documented deployment flow.', 'operator', null, 'Never paste credentials, private IPs, or raw environment files into notes or support messages.'),
      step('STEP-SEN-01-C', 'Run Setup Validation retest', 'After the host setting is applied, run Retest in Settings -> Setup & Hardware to confirm the sensor hub responds.', 'owner', 'settings_setup', 'Sensor connectivity status reflects instrumentation reachability, not animal welfare status.')
    ]
  }),
  runbook({
    runbook_id: 'RB-SEN-02',
    subsystem: 'sensors_pi',
    symptom_codes: [SYMPTOM_CODES.SYM_SEN_PI_UNREACHABLE, SYMPTOM_CODES.SYM_SEN_PI_API_ERROR],
    title: 'Raspberry Pi sensor hub unreachable or returning errors',
    summary: 'Gaia could not obtain valid current telemetry from the Raspberry Pi sensor-hub API.',
    required_role: 'keeper',
    doc_reference: 'docs/troubleshooting/pi-sensors.md',
    steps: [
      step('STEP-SEN-02-A', 'Check whether recent readings remain cached in Overview', 'Check Overview and Fleet review to see whether one enclosure or the entire hub is affected, and note the timestamp of the last recorded reading.', 'keeper', 'overview', 'Offline telemetry means current enclosure conditions are unknown; inspect enclosures physically if needed.'),
      step('STEP-SEN-02-B', 'Verify sensor-hub power and network link', 'Check physically that the Raspberry Pi sensor hub is powered on and connected to the local network or Tailscale path without altering enclosure heating or lighting equipment.', 'keeper', null, 'Keep physical checks observational; do not alter heaters, lamps, or thermostats while diagnosing telemetry.'),
      step('STEP-SEN-02-C', 'Check sensor-hub services and API health on the Pi', 'Ask the installation Owner or host operator to follow the Sensor hub troubleshooting runbook to inspect the sensor daemon and API services on the Pi and verify reachability from the app host.', 'operator', null, 'Follow docs/troubleshooting/pi-sensors.md; avoid deleting databases or editing sensor logs directly.'),
      step('STEP-SEN-02-D', 'Confirm recovery in Setup Validation and Sensor Assignment', 'Once the sensor hub responds again, run Retest in Setup Validation and confirm expected probes appear in Settings -> Sensor Assignment.', 'owner', 'settings_sensors', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-SEN-03',
    subsystem: 'sensors_pi',
    symptom_codes: [SYMPTOM_CODES.SYM_SEN_PI_UPGRADE_OR_TRANSITION, SYMPTOM_CODES.SYM_SEN_HISTORY_AUTHORITY_UNAVAILABLE],
    title: 'Sensor hub upgrade, transition, or history authority unavailable',
    summary: 'Sensor monitoring or canonical sensor history reported a pending transition, required Pi update, or unavailable authority store.',
    required_role: 'owner',
    doc_reference: 'docs/hardware/pi-install.md',
    steps: [
      step('STEP-SEN-03-A', 'Inspect Monitoring incidents coverage status', 'Open Monitoring incidents or Fleet review coverage disclosures to confirm whether monitoring coverage is partial or pending transition.', 'keeper', 'buzz_inbox', null),
      step('STEP-SEN-03-B', 'Review Pi service version and authority readiness', 'Have the Owner or host operator check the Pi installation and sensor operational audit runbooks before scheduling any maintenance restart.', 'operator', null, 'Do not delete or manually modify canonical SQLite files or outbox journals.'),
      step('STEP-SEN-03-C', 'Verify historical reads after maintenance', 'After the transition or authority check completes, refresh Overview and Reports to verify sensor history coverage resumes.', 'owner', 'reports', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-SEN-04',
    subsystem: 'sensors_pi',
    symptom_codes: [SYMPTOM_CODES.SYM_SEN_PROBE_STALE_OR_MISSING, SYMPTOM_CODES.SYM_SEN_TIMESTAMP_INVALID],
    title: 'Stale, missing, or invalid-timestamp sensor probe readings',
    summary: 'One or more configured probes have no valid fresh reading within 30 minutes or reported an invalid/future timestamp.',
    required_role: 'keeper',
    doc_reference: 'docs/troubleshooting/pi-sensors.md',
    steps: [
      step('STEP-SEN-04-A', 'Rule out a brief heater or settling window', 'Check whether the gap is short and recent; SHT31 probes can pause briefly during scheduled heater-cycle or settling periods.', 'keeper', 'overview', 'Do not interpret a brief instrumentation gap as an enclosure climate all-clear.'),
      step('STEP-SEN-04-B', 'Inspect probe connector seating and cable routing visually', 'Visually inspect the affected probe connector and wiring into the I2C mux for loose seating or moisture intrusion without moving enclosure heating fixtures.', 'keeper', null, 'Treat wiring and I2C issues as instrumentation faults, not an enclosure welfare conclusion.'),
      step('STEP-SEN-04-C', 'Check probe detection in Sensor Assignment', 'Ask the Owner to open Settings -> Sensor Assignment and run a bus rescan to verify whether the probe responds and check whether its label is still mapped.', 'owner', 'settings_sensors', 'Sensor history and calibration stay keyed by (terrarium, label), never by mux channel alone.'),
      step('STEP-SEN-04-D', 'Verify host and Pi system clocks if timestamps are invalid', 'If an invalid or future timestamp was flagged, ask the host operator to verify NTP time synchronization on both the Raspberry Pi and app host.', 'operator', null, null)
    ]
  }),
  runbook({
    runbook_id: 'RB-SEN-05',
    subsystem: 'sensors_pi',
    symptom_codes: [SYMPTOM_CODES.SYM_SEN_PROBE_INVENTORY_OR_BASKING_CONFLICT],
    title: 'Probe inventory or basking-probe assignment conflict',
    summary: 'A saved basking probe designation could not be matched uniquely, or sensor probe inventory is ambiguous.',
    required_role: 'owner',
    doc_reference: 'docs/features/keeper-ai-fleet-review.md',
    steps: [
      step('STEP-SEN-05-A', 'Inspect Sensor Assignment labels for duplicates or renames', 'Open Settings -> Sensor Assignment and confirm each probe in the enclosure has a distinct, intentional microclimate label.', 'owner', 'settings_sensors', 'Renaming or reassigning a probe never silently transfers a basking designation.'),
      step('STEP-SEN-05-B', 'Review and reselect basking probes in enclosure Settings', 'Open the enclosure environment settings and explicitly reselect valid basking probes by (terrarium, label) before saving.', 'owner', 'settings_setup', 'Basking probes identify measurement locations, not animal body temperature.'),
      step('STEP-SEN-05-C', 'Refresh the Fleet review queue', 'Return to Reports and refresh the Fleet review queue to confirm the basking-probe warning clears.', 'keeper', 'reports', null)
    ]
  }),

  // ── Camera ingestion & capture health ────────────────────────────────────
  runbook({
    runbook_id: 'RB-CAM-01',
    subsystem: 'camera',
    symptom_codes: [SYMPTOM_CODES.SYM_CAM_STORAGE_UNREADABLE],
    title: 'Camera frame storage is unconfigured or unreadable',
    summary: 'The configured camera frame archive directory could not be read by Gaia.',
    required_role: 'owner',
    doc_reference: 'docs/troubleshooting/camera-uploads.md',
    steps: [
      step('STEP-CAM-01-A', 'Verify whether camera capability is enabled intentionally', 'Check the enclosure settings in Settings -> Setup & Hardware to confirm camera ingestion is intended for this enclosure.', 'owner', 'settings_setup', null),
      step('STEP-CAM-01-B', 'Verify mount alignment and read permissions on the app host', 'Have the host operator follow the Camera uploads troubleshooting runbook to verify that the host camera upload folder is mounted to the app runtime camera directory and readable by the app user.', 'operator', null, 'Never expose private mount paths or raw camera files when requesting support.'),
      step('STEP-CAM-01-C', 'Confirm storage readability in Setup Validation', 'Run Setup Validation in Settings -> Setup & Hardware to confirm camera frame storage reports readable.', 'owner', 'settings_setup', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-CAM-02',
    subsystem: 'camera',
    symptom_codes: [SYMPTOM_CODES.SYM_CAM_PREFIX_CONFLICT],
    title: 'Multi-camera filename prefix conflict',
    summary: 'Multiple camera-capable enclosures are configured without unique camera_prefix values, so ambiguous frames are intentionally refused.',
    required_role: 'owner',
    doc_reference: 'docs/hardware/camera.md',
    steps: [
      step('STEP-CAM-02-A', 'Review camera_prefix across all camera-capable enclosures', 'Open Settings -> Setup & Hardware for every camera-capable enclosure and confirm each has a non-empty, case-insensitively unique camera_prefix matching its camera filenames.', 'owner', 'settings_camera', 'Gaia intentionally refuses ambiguous multi-camera frames rather than assigning them to a default enclosure.'),
      step('STEP-CAM-02-B', 'Confirm camera upload naming matches the YYYYMMDDHHMMSS .jpg contract', 'Verify each camera emits .jpg filenames starting with its assigned prefix and ending with a valid 14-digit capture timestamp.', 'owner', null, null),
      step('STEP-CAM-02-C', 'Refresh Overview and Fleet review', 'Return to Overview or Reports to confirm each enclosure resolves its own frames cleanly.', 'keeper', 'overview', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-CAM-03',
    subsystem: 'camera',
    symptom_codes: [SYMPTOM_CODES.SYM_CAM_FRAMES_MISSING, SYMPTOM_CODES.SYM_CAM_FRAMES_STALE, SYMPTOM_CODES.SYM_CAM_TIMESTAMP_INVALID],
    title: 'Camera frames missing, stale, or carrying invalid timestamps',
    summary: 'No matching recent .jpg frame was found within 24 hours, or the latest frame file modification time is invalid or in the future.',
    required_role: 'keeper',
    doc_reference: 'docs/troubleshooting/camera-uploads.md',
    steps: [
      step('STEP-CAM-03-A', 'Check for a normal camera schedule sleep window', 'Confirm whether the last saved frame matches the camera snapshot schedule end time before treating an expected overnight pause as a fault.', 'keeper', 'overview', 'File modification time describes storage recency only; it does not prove camera health or animal visibility.'),
      step('STEP-CAM-03-B', 'Check camera power and network connection', 'Inspect camera power and network indicator lights visually to confirm the camera is online.', 'keeper', null, null),
      step('STEP-CAM-03-C', 'Verify upload service, date-folder structure, and clock accuracy', 'Have the Owner or host operator follow docs/troubleshooting/camera-uploads.md to check the FTP/upload service, confirm .jpg files land under YYYY/MM/DD/ with the expected camera prefix, and verify host/camera clock sync if timestamps are in the future.', 'operator', 'settings_camera', 'Preserve filesystem mtimes when copying or restoring camera frames.')
    ]
  }),
  runbook({
    runbook_id: 'RB-CAM-04',
    subsystem: 'camera',
    symptom_codes: [SYMPTOM_CODES.SYM_CAM_LIVE_CERT_OR_PIN],
    title: 'Live camera certificate approval required or certificate changed',
    summary: 'Live camera view is blocked until the Owner verifies and approves the camera HTTPS certificate fingerprint.',
    required_role: 'owner',
    doc_reference: 'docs/features/live-camera.md',
    steps: [
      step('STEP-CAM-04-A', 'Use the saved snapshot fallback while live view is paused', 'Overview continues displaying the last saved camera snapshot while live view remains safely paused.', 'keeper', 'overview', 'Do not label a saved fallback snapshot as live footage.'),
      step('STEP-CAM-04-B', 'Verify whether a camera firmware update or reset rotated the certificate', 'Confirm out-of-band whether the camera certificate legitimately changed (such as after a firmware update or hardware swap) before re-approving.', 'owner', null, 'Never blindly approve an unexpected certificate change on an untrusted network.'),
      step('STEP-CAM-04-C', 'Run Test connection and approve the certificate in Camera Settings', 'Open Settings -> Setup & Hardware, test the live camera connection, inspect the displayed fingerprint, and save the approved pin.', 'owner', 'settings_camera', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-CAM-05',
    subsystem: 'camera',
    symptom_codes: [SYMPTOM_CODES.SYM_CAM_LIVE_AUTH_OR_LOCKED, SYMPTOM_CODES.SYM_CAM_LIVE_UNREACHABLE],
    title: 'Live camera sign-in rejected, locked, or unreachable',
    summary: 'The server could not authenticate to or reach the configured live camera endpoint.',
    required_role: 'owner',
    doc_reference: 'docs/features/live-camera.md',
    steps: [
      step('STEP-CAM-05-A', 'Pause retries if the camera reported temporary lockout', 'If the camera rejected sign-in or locked out after failed attempts, stop activating live view until the lockout window clears.', 'keeper', 'overview', 'Repeated polling against bad credentials can prolong camera lockout.'),
      step('STEP-CAM-05-B', 'Review camera credentials, address, and HTTPS port in Settings', 'Ask the Owner to open Settings -> Setup & Hardware and verify the camera address, HTTPS port, channel, and credentials, then run Test connection.', 'owner', 'settings_camera', 'Camera credentials stay write-only on the server and are never shown in Diagnostics or AI payloads.'),
      step('STEP-CAM-05-C', 'Confirm camera reachability from the app host', 'If Test connection still times out or cannot reach the camera, ask the host operator to verify camera power, LAN routing, and HTTPS availability on the camera.', 'operator', null, null)
    ]
  }),

  // ── Data Report compilation ──────────────────────────────────────────────
  runbook({
    runbook_id: 'RB-RPT-01',
    subsystem: 'reports',
    symptom_codes: [SYMPTOM_CODES.SYM_RPT_RESTORE_BLOCKED],
    title: 'Reports blocked by active restore or restored read-only mode',
    summary: 'Report generation and saving are temporarily fenced during a backup restore, or this installation is running in read-only restored mode.',
    required_role: 'keeper',
    doc_reference: 'docs/features/reports-workspace.md',
    steps: [
      step('STEP-RPT-01-A', 'Wait for an active restore to settle before generating', 'If an Owner is applying or verifying a backup restore, wait for restore completion before requesting a new report.', 'keeper', 'reports', 'Do not retry repeatedly while a restore fence is active.'),
      step('STEP-RPT-01-B', 'Use existing saved historical reports if in restored read-only mode', 'In a read-only restored installation, view and download retained reports instead of saving new snapshots to disk.', 'keeper', 'reports', null),
      step('STEP-RPT-01-C', 'Check staged restore status in Backup & Restore', 'If restore appears stuck, ask the Owner to inspect Settings -> Data & Support -> Backup & Restore for pending staged-restore status.', 'owner', 'settings_backup', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-RPT-02',
    subsystem: 'reports',
    symptom_codes: [SYMPTOM_CODES.SYM_RPT_BUSY_OR_IN_PROGRESS, SYMPTOM_CODES.SYM_RPT_SAVE_UNCERTAIN_OR_TIMEOUT],
    title: 'Report busy, timed out, or save outcome unconfirmed',
    summary: 'A report request is already running, exceeded the browser wait window, or lost transport confirmation before saving could be verified.',
    required_role: 'keeper',
    doc_reference: 'docs/features/reports-workspace.md',
    steps: [
      step('STEP-RPT-02-A', 'Check the saved report before generating again', 'Use Reload saved report / Check saved report in Reports (read-only) to see whether the prior report already finished and saved.', 'keeper', 'reports', 'Generating again while an earlier run is still in progress does not cancel the earlier run and may overwrite the saved slot.'),
      step('STEP-RPT-02-B', 'Allow active report workers to finish if the server is busy', 'Wait a moment when another enclosure or scheduled weekly sweep is actively compiling, then check the saved report again.', 'keeper', 'reports', null),
      step('STEP-RPT-02-C', 'Acknowledge unconfirmed outcome explicitly before a fresh manual run', 'Only after confirming the report is not still saving, acknowledge the unconfirmed-outcome notice in Reports and start a new generation.', 'keeper', 'reports', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-RPT-03',
    subsystem: 'reports',
    symptom_codes: [SYMPTOM_CODES.SYM_RPT_STORAGE_OR_SIZE_LIMIT, SYMPTOM_CODES.SYM_RPT_COMPILATION_OR_VALIDATION_FAILED, SYMPTOM_CODES.SYM_RPT_WEEKLY_SWEEP_FAILED],
    title: 'Data Report storage, compilation, validation, or weekly sweep failure',
    summary: 'Report compilation, format validation, atomic publication, or the scheduled Saturday weekly sweep did not complete.',
    required_role: 'keeper',
    doc_reference: 'docs/features/report-failure-diagnostics.md',
    steps: [
      step('STEP-RPT-03-A', 'Confirm whether upstream sensor sources are reachable', 'Check the Sensors & Pi status first; missing or failing sensor sources can leave reports degraded or unable to finish.', 'keeper', 'reports', 'A definite report failure leaves any prior saved report intact and never mutates raw observation logs.'),
      step('STEP-RPT-03-B', 'Check storage writability and free space on the data volume', 'If saving failed or hit a storage/size limit, ask the Owner or host operator to verify write permissions and free disk space on the notes data volume.', 'operator', 'settings_diagnostics', 'Never delete or hand-edit *-observations.jsonl files to free space.'),
      step('STEP-RPT-03-C', 'Retry once after resolving upstream or storage limits', 'Retry manual generation (or refresh Weekly reports history after startup/next cycle) and record the exact sanitized error code if it repeats.', 'keeper', 'reports', null),
      step('STEP-RPT-03-D', 'Collect a redacted Diagnostics Bundle if failures repeat', 'Ask the Owner to download a local redacted Diagnostics Bundle in Settings -> Data & Support -> Support & Diagnostics and include the sanitized report error code.', 'owner', 'settings_diagnostics', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-RPT-04',
    subsystem: 'reports',
    symptom_codes: [SYMPTOM_CODES.SYM_RPT_CONTEXT_OR_SCOPE_INVALID],
    title: 'Report enclosure scope, date range, or resident context unavailable',
    summary: 'The selected enclosure scope, custom calendar date range, or saved resident/enclosure records could not be validated for this report.',
    required_role: 'keeper',
    doc_reference: 'docs/features/reports-workspace.md',
    steps: [
      step('STEP-RPT-04-A', 'Reselect a registered enclosure in the header switcher', 'Choose an active registered enclosure in the header switcher and resolve any legacy scope mismatch banner in Reports.', 'keeper', 'reports', 'Gaia never falls back to a default enclosure when an explicit scope is unknown.'),
      step('STEP-RPT-04-B', 'Verify custom report dates are valid and within 366 inclusive calendar days', 'Confirm both start and end dates are real calendar dates in order and span at most 366 inclusive installation-local dates.', 'keeper', 'reports', null),
      step('STEP-RPT-04-C', 'Reload saved enclosure and resident context', 'Open Settings for the enclosure to confirm baseline and resident context load cleanly, then return to Reports and try again.', 'keeper', 'settings_setup', null)
    ]
  }),

  // ── Timelapse generation ─────────────────────────────────────────────────
  runbook({
    runbook_id: 'RB-TLP-01',
    subsystem: 'timelapse',
    symptom_codes: [SYMPTOM_CODES.SYM_TLP_STORAGE_PRESSURE, SYMPTOM_CODES.SYM_TLP_STORAGE_QUOTA_OR_ACCESS, SYMPTOM_CODES.SYM_TLP_CLEANUP_PENDING],
    title: 'Timelapse temporary or output storage limit, quota, or pending cleanup',
    summary: 'Timelapse preparation or encoding stopped because scratch/output storage was below reserve, hit a budget or quota limit, was unreadable, or has pending temporary cleanup.',
    required_role: 'keeper',
    doc_reference: 'docs/troubleshooting/storage-data-paths.md',
    steps: [
      step('STEP-TLP-01-A', 'Check whether narrowing the selection applies', 'If the storage failure happened during photo selection or copying while free space remained above reserve, switch to Daily Best or choose a shorter date or time range.', 'keeper', 'settings_timelapse', 'A smaller selection cannot resolve a minimum free-space reserve shortfall, quota limit, or pending cleanup.'),
      step('STEP-TLP-01-B', 'Wait for concurrent renders to release reserved temporary budget', 'If another enclosure is actively rendering a timelapse, wait for it to finish so shared staging reservations are released.', 'keeper', 'settings_timelapse', null),
      step('STEP-TLP-01-C', 'Verify free space, quotas, mount access, and pending cleanup on the host', 'Ask the Owner or host operator to inspect temporary scratch and generated-video storage capacity, quotas, write permissions, and pending timelapse cleanup.', 'operator', 'settings_diagnostics', 'Original camera photos remain untouched on disk; do not delete source camera frames to clear render scratch.')
    ]
  }),
  runbook({
    runbook_id: 'RB-TLP-02',
    subsystem: 'timelapse',
    symptom_codes: [SYMPTOM_CODES.SYM_TLP_FRAMES_MISSING_OR_FILTERED],
    title: 'Timelapse camera photos missing, filtered out, or range invalid',
    summary: 'No readable camera photos matched the requested date range, time-of-day window, and quality filters.',
    required_role: 'keeper',
    doc_reference: 'docs/hardware/camera.md',
    steps: [
      step('STEP-TLP-02-A', 'Confirm camera frames exist for this enclosure first', 'Check the Camera capture diagnostics or Overview snapshot to confirm frames are present and not blocked by a storage or prefix fault.', 'keeper', 'overview', 'Previous saved timelapse videos remain unchanged when a new selection finds no frames.'),
      step('STEP-TLP-02-B', 'Review custom date and time-of-day bounds', 'Open Timelapse Configuration and verify custom From/To dates and HH:MM times match the camera filename clock and are in chronological order.', 'keeper', 'settings_timelapse', null),
      step('STEP-TLP-02-C', 'Check quality filter thresholds in All Photos mode', 'If using All Photos mode, review Darkness, Blur, and Condensation sensitivity sliders or try Daily Best mode.', 'keeper', 'settings_timelapse', 'Image quality filters describe frame clarity only, not enclosure wetness or resident activity.')
    ]
  }),
  runbook({
    runbook_id: 'RB-TLP-03',
    subsystem: 'timelapse',
    symptom_codes: [SYMPTOM_CODES.SYM_TLP_QUALITY_CACHE_OR_BUSY, SYMPTOM_CODES.SYM_TLP_ENCODE_FAILED],
    title: 'Timelapse quality cache unavailable/busy or video encoding failed',
    summary: 'The local photo quality scanner was busy or its cache was unavailable, or FFmpeg encoding verification did not complete.',
    required_role: 'keeper',
    doc_reference: 'docs/features/timelapse-media-quality.md',
    steps: [
      step('STEP-TLP-03-A', 'Wait if another timelapse preparation is active', 'Only one quality scan runs at a time; wait for any active preparation to finish before starting a new render.', 'keeper', 'settings_timelapse', null),
      step('STEP-TLP-03-B', 'Clear the enclosure quality cache if cache errors persist', 'Use the secondary Clear quality cache control in Timelapse Configuration for the affected enclosure, then retry generation.', 'keeper', 'settings_timelapse', 'Clearing the quality cache removes only disposable metric cache rows and never alters source photos or saved videos.'),
      step('STEP-TLP-03-C', 'Check output space and try Downscale to HD if encoding failed', 'Verify generated media storage is writable with free space, or test a shorter range / Downscale to HD and collect a redacted Diagnostics Bundle if encoding fails again.', 'owner', 'settings_diagnostics', null)
    ]
  }),
  runbook({
    runbook_id: 'RB-TLP-04',
    subsystem: 'timelapse',
    symptom_codes: [SYMPTOM_CODES.SYM_TLP_STABILIZATION_BYPASSED],
    title: 'Timelapse stabilization fell back to original framing',
    summary: 'The timelapse video finished using original framing because 2D alignment was bypassed (for example unsupported frames, crop budget, busy worker, or timeout).',
    required_role: 'keeper',
    doc_reference: 'docs/features/timelapse-media-quality.md',
    steps: [
      step('STEP-TLP-04-A', 'Inspect the completed timelapse playback first', 'Play the generated video in Timelapse Configuration; original framing is preserved whenever stabilization is bypassed.', 'keeper', 'settings_timelapse', 'Bypassed stabilization describes 2D image alignment limits only, not physical camera damage.'),
      step('STEP-TLP-04-B', 'Narrow the frame range or retry when the worker is idle', 'If bypassed due to timeout, worker busy, or budget limits, try a shorter date range or Daily Best mode when no other render is running.', 'keeper', 'settings_timelapse', null),
      step('STEP-TLP-04-C', 'Opt out of stabilization for wide framing changes if preferred', 'If the camera angle shifted significantly across dates, toggle Stabilize timelapse off for that render to skip alignment work.', 'keeper', 'settings_timelapse', null)
    ]
  }),

  // ── Backup & diagnostics operations (Owner-only) ─────────────────────────
  runbook({
    runbook_id: 'RB-BKP-01',
    subsystem: 'backup_diagnostics',
    symptom_codes: [SYMPTOM_CODES.SYM_BKP_RESTORE_FENCED, SYMPTOM_CODES.SYM_BKP_RECONCILIATION_REQUIRED],
    title: 'Scheduled backups restore-fenced or awaiting reconciliation',
    summary: 'Automated backup scheduling is paused after restore activity or latched pending Owner verification of an interrupted or uncertain publication.',
    required_role: 'owner',
    doc_reference: 'docs/features/blue-whale-bw-c11-health-storage.md',
    steps: [
      step('STEP-BKP-01-A', 'Inspect Backup health & storage status in Settings', 'Open Settings -> Data & Support -> Backup & Restore and review the exact schedule state, latest verified recovery point, and reconciliation notice.', 'owner', 'settings_backup', 'Failed or uncertain runs never replace the latest verified recovery point.'),
      step('STEP-BKP-01-B', 'Confirm active restore work is complete before clearing fences', 'Verify no staged restore is in progress and that restored installation data is confirmed before taking any operator reconciliation step.', 'owner', 'settings_backup', 'Do not manually delete lock or journal files while backup or restore work may be active.'),
      step('STEP-BKP-01-C', 'Follow the documented Blue Whale reconciliation procedure', 'Use the verified operator recovery and reconciliation checklist rather than forcing overwrites; take a manual portable ZIP export if you need an immediate copy.', 'operator', 'settings_backup', 'A manual download does not verify fault-domain independence by itself.')
    ]
  }),
  runbook({
    runbook_id: 'RB-BKP-02',
    subsystem: 'backup_diagnostics',
    symptom_codes: [SYMPTOM_CODES.SYM_BKP_SCHEDULE_CONFIG_OR_JOURNAL_FAULT, SYMPTOM_CODES.SYM_BKP_SCHEDULE_FAILED_OR_MISSED],
    title: 'Backup schedule configuration, journal, or missed/failed cycle',
    summary: 'Scheduled backup configuration is invalid, the durable schedule journal could not be read, or a scheduled cycle failed or is overdue.',
    required_role: 'owner',
    doc_reference: 'docs/features/blue-whale-bw-c11-health-storage.md',
    steps: [
      step('STEP-BKP-02-A', 'Review Backup health & storage alerts', 'Open Settings -> Data & Support -> Backup & Restore and refresh Backup health & storage to inspect the current schedule state and last error code.', 'owner', 'settings_backup', null),
      step('STEP-BKP-02-B', 'Verify destination availability and host storage health', 'Confirm the registered backup destination is mounted, readable/writable by the app user, and distinct from excluded source roots.', 'operator', 'settings_backup', 'Never expose private destination paths or key recovery files in support logs.'),
      step('STEP-BKP-02-C', 'Create a manual portable backup while investigating', 'If scheduled protection is delayed, download a manual portable ZIP from Choose your backup so current care records remain protected.', 'owner', 'settings_backup', 'Keep any managed-key recovery file separately from encrypted archives.')
    ]
  }),
  runbook({
    runbook_id: 'RB-BKP-03',
    subsystem: 'backup_diagnostics',
    symptom_codes: [SYMPTOM_CODES.SYM_BKP_CAPACITY_OR_WRITE_FAULT, SYMPTOM_CODES.SYM_BKP_DIAGNOSTICS_BUNDLE_FAILED],
    title: 'Backup storage capacity or diagnostics bundle creation failed',
    summary: 'Backup export/destination storage reported low capacity or write failure, or local Diagnostics Bundle creation did not complete.',
    required_role: 'owner',
    doc_reference: 'docs/troubleshooting/storage-data-paths.md',
    steps: [
      step('STEP-BKP-03-A', 'Check per-pool free headroom in Backup health & storage', 'Open Settings -> Data & Support -> Backup & Restore and inspect free space on each filesystem pool (source, staging, and destination separately).', 'owner', 'settings_backup', 'Free space is reported per pool and never summed across separate pools.'),
      step('STEP-BKP-03-B', 'Verify data-directory write permissions and registry health', 'Have the host operator follow docs/troubleshooting/storage-data-paths.md to verify free disk space, inodes, and container write permissions on the notes and staging volumes.', 'operator', 'settings_diagnostics', 'Avoid deleting primary observation JSONL or SQLite files directly.'),
      step('STEP-BKP-03-C', 'Retry Diagnostics Bundle generation after checking storage', 'Return to Settings -> Data & Support -> Support & Diagnostics and retry Download Diagnostics Bundle.', 'owner', 'settings_diagnostics', 'Diagnostics bundles stay local, exclude raw photos and observations, and are never uploaded automatically.')
    ]
  })
]);

const RUNBOOKS_BY_ID = Object.freeze(Object.fromEntries(RUNBOOKS.map(item => [item.runbook_id, item])));
const RUNBOOK_BY_SYMPTOM = Object.freeze(Object.fromEntries(
  RUNBOOKS.flatMap(item => item.symptom_codes.map(code => [code, item]))
));
const STEPS_BY_ID = Object.freeze(Object.fromEntries(
  RUNBOOKS.flatMap(item => item.steps.map(entry => [entry.step_id, Object.freeze({
    ...entry,
    runbook_id: item.runbook_id,
    subsystem: item.subsystem,
    doc_reference: item.doc_reference
  })]))
));

function matchRunbooksForSymptoms(symptomCodes) {
  const seen = new Set();
  const matched = [];
  for (const code of Array.isArray(symptomCodes) ? symptomCodes : []) {
    const found = typeof code === 'string' && Object.hasOwn(RUNBOOK_BY_SYMPTOM, code) ? RUNBOOK_BY_SYMPTOM[code] : null;
    if (!found || seen.has(found.runbook_id)) continue;
    seen.add(found.runbook_id);
    matched.push(found);
  }
  return matched;
}

function findRunbookForSymptom(symptomCode) {
  return typeof symptomCode === 'string' && Object.hasOwn(RUNBOOK_BY_SYMPTOM, symptomCode)
    ? RUNBOOK_BY_SYMPTOM[symptomCode]
    : null;
}

function findRunbookStep(stepId) {
  return typeof stepId === 'string' && Object.hasOwn(STEPS_BY_ID, stepId) ? STEPS_BY_ID[stepId] : null;
}

module.exports = {
  RUNBOOK_CATALOG_VERSION,
  SUBSYSTEM_IDS,
  IN_APP_TARGETS,
  SYMPTOM_CODES,
  TRIGGER_CODE_ALLOWLIST,
  RUNBOOKS,
  RUNBOOKS_BY_ID,
  RUNBOOK_BY_SYMPTOM,
  STEPS_BY_ID,
  matchRunbooksForSymptoms,
  findRunbookForSymptom,
  findRunbookStep
};
