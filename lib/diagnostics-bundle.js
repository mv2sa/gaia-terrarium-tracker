'use strict';

const { createZipBuffer } = require('./archive-helper');
const { redactDiagnosticsLog, sensorDiagnosticsLabel } = require('./diagnostics-redaction');

const DIAGNOSTICS_BUNDLE_VERSION = 1;

function diagnosticsManifest({ generatedAt = new Date().toISOString(), setupSnapshot = {}, includedFiles = [] } = {}) {
  return {
    format: 'terrarium-tracker-diagnostics-bundle',
    version: DIAGNOSTICS_BUNDLE_VERSION,
    generated_at: generatedAt,
    setup_status: setupSnapshot.overall_status || 'unknown',
    files: includedFiles,
    privacy: {
      redacted_logs: true,
      raw_photos_included: false,
      raw_observations_included: false,
      auth_state_included: false,
      env_included: false,
      auto_uploaded: false
    }
  };
}

function sensorPurposeAggregate(descriptors = []) {
  const items = Array.isArray(descriptors) ? descriptors : [];
  if (!items.length) {
    return { status: 'unconfigured', total: 0, configured: 0, missing: 0 };
  }
  let configured = 0;
  let missing = 0;
  for (const d of items) {
    if (d && d.purpose && String(d.purpose).trim()) {
      configured += 1;
    } else {
      missing += 1;
    }
  }
  let status = 'mixed';
  if (configured === items.length) status = 'configured';
  else if (missing === items.length) status = 'missing';
  return {
    status,
    total: items.length,
    configured,
    missing
  };
}

function diagnosticsSummary({ setupSnapshot = {}, sensorStatus = {}, notes = [], sensorPurpose = null, sensorDescriptors = null } = {}) {
  const result = {
    setup_status: setupSnapshot.overall_status || 'unknown',
    live_checks_performed: setupSnapshot.live_checks_performed === true,
    sensor_connectivity_label: sensorDiagnosticsLabel(sensorStatus),
    note_count: Array.isArray(notes) ? notes.length : 0
  };
  if (sensorPurpose || sensorDescriptors) {
    result.sensor_purpose = sensorPurpose || sensorPurposeAggregate(sensorDescriptors);
  }
  return result;
}

function safeFeedbackNote(note) {
  const value = String(note || '').trim();
  return value ? `${value}\n` : '';
}

async function createDiagnosticsBundle({
  setupSnapshot = {},
  recentLogs = '',
  feedbackNote = '',
  redaction = {},
  sensorStatus = {},
  sensorPurpose = null,
  sensorDescriptors = null,
  generatedAt = new Date().toISOString()
} = {}) {
  const entries = [];
  const summary = diagnosticsSummary({ setupSnapshot, sensorStatus, notes: feedbackNote ? [feedbackNote] : [], sensorPurpose, sensorDescriptors });
  entries.push({ name: 'setup-checks.json', content: JSON.stringify(setupSnapshot, null, 2) });
  entries.push({ name: 'summary.json', content: JSON.stringify(summary, null, 2) });
  entries.push({
    name: 'logs/recent-redacted.log',
    content: redactDiagnosticsLog(recentLogs || 'No in-memory app log buffer is configured for this bundle yet.', {
      ...redaction,
      feedbackNote
    })
  });
  if (safeFeedbackNote(feedbackNote)) {
    entries.push({ name: 'feedback-note.txt', content: safeFeedbackNote(feedbackNote) });
  }
  const manifest = diagnosticsManifest({
    generatedAt,
    setupSnapshot,
    includedFiles: entries.map(entry => entry.name)
  });
  entries.unshift({ name: 'manifest.json', content: JSON.stringify(manifest, null, 2) });
  const archive = await createZipBuffer(entries);
  return { ...archive, manifest };
}

module.exports = {
  DIAGNOSTICS_BUNDLE_VERSION,
  diagnosticsManifest,
  diagnosticsSummary,
  sensorPurposeAggregate,
  safeFeedbackNote,
  createDiagnosticsBundle
};
