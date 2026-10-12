'use strict';

const {
  REDACTION,
  NOTE_REDACTION,
  escapeRegExp,
  redactKnownValue,
  redactPrivatePaths,
  redactCredentials,
  redactNetworkIdentifiers,
  redactFeedbackNote,
  redactDiagnosticsLog,
  sensorDiagnosticsLabel
} = require('../lib/diagnostics-redaction');

describe('diagnostics-redaction', () => {
  test('escapes regex input and redacts known literal values', () => {
    expect(new RegExp(escapeRegExp('a.b[c]')).test('a.b[c]')).toBe(true);
    expect(redactKnownValue('note: a.b[c]', 'a.b[c]', '[X]')).toBe('note: [X]');
    expect(redactKnownValue('note: secret', 'secret')).toBe('note: [REDACTED]');
    expect(redactKnownValue('unchanged', '', '[X]')).toBe('unchanged');
    expect(redactKnownValue('unchanged', '   ', '[X]')).toBe('unchanged');
    expect(redactKnownValue(null, 'secret', '[X]')).toBe('');
    expect(redactKnownValue('', 'secret', '[X]')).toBe('');
    expect(redactKnownValue('unchanged', null, '[X]')).toBe('unchanged');
  });

  test('redacts configured private data paths and generic home paths', () => {
    const text = [
      'Reading /srv/terrarium/notes/primary/config.json',
      'Frame /srv/terrarium/timelapse/2026/07/05/cam.jpg',
      'Host upload /mnt/private-camera/timelapse/2026/07/05/cam.jpg',
      'Asset /opt/terrarium/public/timelapse/primary/timelapse.mp4',
      'User path /home/alex/.local/share/token'
    ].join('\n');
    const redacted = redactPrivatePaths(text, {
      notesDir: '/srv/terrarium/notes',
      timelapseDir: '/srv/terrarium/timelapse',
      timelapseHostDir: '/mnt/private-camera/timelapse',
      publicDir: '/opt/terrarium/public'
    });
    expect(redacted).toContain('<NOTES_DIR>/primary/config.json');
    expect(redacted).toContain('<TIMELAPSE_DIR>/2026/07/05/cam.jpg');
    expect(redacted).toContain('<TIMELAPSE_HOST_DIR>/2026/07/05/cam.jpg');
    expect(redacted).toContain('<PUBLIC_DIR>/timelapse/primary/timelapse.mp4');
    expect(redacted).toContain('/home/<USER>/.local/share/token');
  });

  test('redacts credentials, long tokens, private IPs, and local hostnames', () => {
    const text = [
      'SETUP_TOKEN=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      'GEMINI_API_KEY=AIzaSyA123456789012345678901234567890123',
      'OPENROUTER_API_KEY=sk-or-v1-abcdefghijklmnopqrstuvwxyz123456',
      'GITHUB_MODELS_TOKEN=github_pat_FAKEORACLETESTabcdefghijklmnopqrstuvwxyz',
      'Gemini URL https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=AIzaSyA123456789012345678901234567890123&alt=json',
      'password: hunter2',
      '"password":"json-secret"',
      '"apiKey":"AIzaSyA123456789012345678901234567890123"',
      'Authorization: Bearer short.token',
      'token=abcd1234',
      'secret: abcdefghijklmnopqrstuvwxyzABCDEF',
      'Pi http://100.114.42.27:8080 and http://terrarium-pi.local:8080',
      'LAN 192.168.1.20',
      'Loopback 127.0.0.1 and private 10.10.10.14'
    ].join('\n');
    const redacted = redactNetworkIdentifiers(redactCredentials(text));
    expect(redacted).toContain('SETUP_TOKEN=[REDACTED]');
    expect(redacted).toContain('GEMINI_API_KEY=[REDACTED]');
    expect(redacted).toContain('OPENROUTER_API_KEY=[REDACTED]');
    expect(redacted).toContain('GITHUB_MODELS_TOKEN=[REDACTED]');
    expect(redacted).toContain('?key=[REDACTED]&alt=json');
    expect(redacted).toContain('"apiKey":"[REDACTED]"');
    expect(redacted).toContain('password=[REDACTED]');
    expect(redacted).toContain('"password":"[REDACTED]"');
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redacted).toContain('token=[REDACTED]');
    expect(redacted).toContain('secret=[REDACTED]');
    expect(redacted).toContain('<PRIVATE_IP>');
    expect(redacted).toContain('<LOCAL_HOSTNAME>');
    expect(redacted).not.toContain('100.114.42.27');
    expect(redacted).not.toContain('terrarium-pi.local');
    expect(redacted).not.toContain('10.10.10.14');
    expect(redacted).not.toContain('127.0.0.1');
    expect(redacted).not.toContain('AIzaSyA123456789012345678901234567890123');
    expect(redacted).not.toContain('sk-or-v1-abcdefghijklmnopqrstuvwxyz123456');
    expect(redacted).not.toContain('github_pat_FAKEORACLETESTabcdefghijklmnopqrstuvwxyz');
  });

  test('removes feedback note text from logs before support bundle collection', () => {
    const note = 'My gecko refused food twice after the misting change.';
    const redacted = redactFeedbackNote(`feedback_note="${note}"`, note);
    expect(redacted).toBe(`feedback_note="${NOTE_REDACTION}"`);
    expect(redacted).not.toContain('refused food');
  });

  test('redacts realistic app, sensor, and auth log shapes', () => {
    const feedbackNote = 'Private beta note with resident name and medication schedule.';
    const raw = [
      '[upload] Renamed and moved uploaded file: /srv/terrarium/notes/primary/photos/uploaded.jpg',
      '[sensors] PI_OFFLINE contacting http://100.114.42.27:8080/api/sensors/latest',
      '[auth] Local Auth storage ready. Setup token file: /srv/terrarium/notes/setup-token.txt',
      'SMTP_PASSWORD=mail-secret',
      `Feedback note: ${feedbackNote}`
    ].join('\n');
    const redacted = redactDiagnosticsLog(raw, {
      notesDir: '/srv/terrarium/notes',
      feedbackNote
    });
    expect(redacted).toContain('<NOTES_DIR>/primary/photos/uploaded.jpg');
    expect(redacted).toContain('<PRIVATE_IP>');
    expect(redacted).toContain('SMTP_PASSWORD=[REDACTED]');
    expect(redacted).toContain(NOTE_REDACTION);
    expect(redacted).not.toContain(feedbackNote);
  });

  test('labels sensor diagnostics as connectivity status instead of welfare status', () => {
    expect(sensorDiagnosticsLabel({ ok: true })).toBe('Sensor connectivity status: connected');
    expect(sensorDiagnosticsLabel({ state: 'ok' })).toBe('Sensor connectivity status: connected');
    expect(sensorDiagnosticsLabel({ ok: false })).toBe('Sensor connectivity status: offline');
    expect(sensorDiagnosticsLabel({ code: 'PI_OFFLINE' })).toBe('Sensor connectivity status: offline');
    expect(sensorDiagnosticsLabel({ state: 'unconfigured' })).toBe('Sensor connectivity status: not configured');
    expect(sensorDiagnosticsLabel({ state: 'anything-else' })).toBe('Sensor connectivity status: unknown');
    expect(sensorDiagnosticsLabel()).toBe('Sensor connectivity status: unknown');
  });

  test('handles blank inputs without throwing', () => {
    expect(redactPrivatePaths(null)).toBe('');
    expect(redactCredentials(null)).toBe('');
    expect(redactNetworkIdentifiers(null)).toBe('');
    expect(redactFeedbackNote(null, 'note')).toBe('');
    expect(redactDiagnosticsLog(null)).toBe('');
    expect(REDACTION).toBe('[REDACTED]');
  });
});
