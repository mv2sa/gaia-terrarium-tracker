'use strict';

const {
  DIAGNOSTICS_BUNDLE_VERSION,
  diagnosticsManifest,
  diagnosticsSummary,
  safeFeedbackNote,
  createDiagnosticsBundle
} = require('../lib/diagnostics-bundle');
const { listZipEntries, readZipEntryBuffer } = require('../lib/archive-helper');

describe('diagnostics-bundle', () => {
  const setupSnapshot = {
    overall_status: 'warning',
    live_checks_performed: false,
    global_checks: [{ id: 'storage-notes', status: 'ok' }]
  };

  test('builds a privacy-forward manifest', () => {
    expect(diagnosticsManifest({
      generatedAt: '2026-01-01T00:00:00.000Z',
      setupSnapshot,
      includedFiles: ['summary.json']
    })).toMatchObject({
      format: 'terrarium-tracker-diagnostics-bundle',
      version: DIAGNOSTICS_BUNDLE_VERSION,
      setup_status: 'warning',
      files: ['summary.json'],
      privacy: {
        redacted_logs: true,
        raw_photos_included: false,
        raw_observations_included: false,
        auth_state_included: false,
        env_included: false,
        auto_uploaded: false
      }
    });
    expect(diagnosticsManifest().setup_status).toBe('unknown');
  });

  test('summarizes setup and sensor connectivity status', () => {
    expect(diagnosticsSummary({ setupSnapshot, sensorStatus: { code: 'PI_OFFLINE' }, notes: ['note'] })).toEqual({
      setup_status: 'warning',
      live_checks_performed: false,
      sensor_connectivity_label: 'Sensor connectivity status: offline',
      note_count: 1
    });
    expect(diagnosticsSummary({ notes: 'not-array' }).note_count).toBe(0);
    expect(diagnosticsSummary().sensor_connectivity_label).toBe('Sensor connectivity status: unknown');
  });

  test('normalizes optional feedback notes', () => {
    expect(safeFeedbackNote(' keeper note ')).toBe('keeper note\n');
    expect(safeFeedbackNote('')).toBe('');
  });

  test('creates a redacted ZIP bundle without leaking feedback note into logs', async () => {
    const feedbackNote = 'My private resident note.';
    const geminiKey = 'AIzaSyA123456789012345678901234567890123';
    const openRouterKey = 'sk-or-v1-abcdefghijklmnopqrstuvwxyz123456';
    const bundle = await createDiagnosticsBundle({
      setupSnapshot,
      recentLogs: `error with /srv/notes/primary/config.json and /mnt/private-camera/timelapse/2026/07/05/cam.jpg and note ${feedbackNote} https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=${geminiKey} OPENROUTER_API_KEY=${openRouterKey}`,
      feedbackNote,
      redaction: { notesDir: '/srv/notes', timelapseHostDir: '/mnt/private-camera/timelapse' },
      sensorStatus: { ok: false },
      generatedAt: '2026-01-01T00:00:00.000Z'
    });
    expect(bundle.sha256).toMatch(/^[a-f0-9]{64}$/);
    const entries = (await listZipEntries(bundle.buffer)).map(entry => entry.name).sort();
    expect(entries).toEqual([
      'feedback-note.txt',
      'logs/recent-redacted.log',
      'manifest.json',
      'setup-checks.json',
      'summary.json'
    ]);
    const log = (await readZipEntryBuffer(bundle.buffer, 'logs/recent-redacted.log')).toString('utf8');
    expect(log).toContain('<NOTES_DIR>/primary/config.json');
    expect(log).toContain('<TIMELAPSE_HOST_DIR>/2026/07/05/cam.jpg');
    expect(log).toContain('[REDACTED_FEEDBACK_NOTE]');
    expect(log).toContain('OPENROUTER_API_KEY=[REDACTED]');
    expect(log).toContain('?key=[REDACTED]');
    expect(log).not.toContain(feedbackNote);
    expect(log).not.toContain(geminiKey);
    expect(log).not.toContain(openRouterKey);
    const explicitNote = (await readZipEntryBuffer(bundle.buffer, 'feedback-note.txt')).toString('utf8');
    expect(explicitNote).toBe(`${feedbackNote}\n`);
    const manifest = JSON.parse((await readZipEntryBuffer(bundle.buffer, 'manifest.json')).toString('utf8'));
    expect(manifest.privacy.auto_uploaded).toBe(false);
  });

  test('omits feedback-note file when no note is provided', async () => {
    const bundle = await createDiagnosticsBundle({ setupSnapshot });
    const entries = (await listZipEntries(bundle.buffer)).map(entry => entry.name);
    expect(entries).not.toContain('feedback-note.txt');
    const log = (await readZipEntryBuffer(bundle.buffer, 'logs/recent-redacted.log')).toString('utf8');
    expect(log).toContain('No in-memory app log buffer');
    const defaults = await createDiagnosticsBundle();
    const defaultEntries = (await listZipEntries(defaults.buffer)).map(entry => entry.name);
    expect(defaultEntries).toContain('manifest.json');
  });

  test('never includes auth.db or auth sidecar files in the bundle', async () => {
    const bundle = await createDiagnosticsBundle({
      setupSnapshot,
      recentLogs: 'error reading /srv/notes/auth/auth.db and /srv/notes/auth/local-auth.json and /srv/notes/setup-token.txt',
      redaction: { notesDir: '/srv/notes' }
    });
    const entries = (await listZipEntries(bundle.buffer)).map(entry => entry.name);
    expect(entries).not.toContain('auth/auth.db');
    expect(entries).not.toContain('auth/local-auth.json');
    expect(entries).not.toContain('setup-token.txt');
    const manifest = JSON.parse((await readZipEntryBuffer(bundle.buffer, 'manifest.json')).toString('utf8'));
    expect(manifest.privacy.auth_state_included).toBe(false);
  });

  test('redacts auth.db and auth sidecar paths from recent logs', async () => {
    const bundle = await createDiagnosticsBundle({
      setupSnapshot,
      recentLogs: [
        'error reading /srv/notes/auth/auth.db',
        'error reading /srv/notes/auth/local-auth.json',
        'error reading /srv/notes/auth/oracle-providers.json',
        'error reading /srv/notes/auth/oracle-ledger.json',
        'error reading /srv/notes/auth/legacy-import-staging.json',
        'error reading /srv/notes/auth/recovery-transaction.json',
        'error reading /srv/notes/setup-token.txt'
      ].join('\n'),
      redaction: { notesDir: '/srv/notes' }
    });
    const log = (await readZipEntryBuffer(bundle.buffer, 'logs/recent-redacted.log')).toString('utf8');
    expect(log).toContain('<NOTES_DIR>/auth/auth.db');
    expect(log).toContain('<NOTES_DIR>/auth/local-auth.json');
    expect(log).toContain('<NOTES_DIR>/auth/oracle-providers.json');
    expect(log).toContain('<NOTES_DIR>/auth/oracle-ledger.json');
    expect(log).toContain('<NOTES_DIR>/auth/legacy-import-staging.json');
    expect(log).toContain('<NOTES_DIR>/auth/recovery-transaction.json');
    expect(log).toContain('<NOTES_DIR>/setup-token.txt');
    expect(log).not.toContain('/srv/notes/auth/auth.db');
  });
});
