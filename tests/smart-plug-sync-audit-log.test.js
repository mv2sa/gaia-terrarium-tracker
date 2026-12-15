'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  AUDIT_LOG_FILE,
  AUDIT_LOG_ROTATED_FILE,
  redactAuditText,
  sanitizeAuditRecord,
  parsePersistedAuditRecord,
  anonymizeForDiagnostics,
  createSmartPlugAuditLog
} = require('../lib/smart-plug-sync/audit-log');
const { isAuthProtectedPath, assertNotAuthProtectedPath } = require('../lib/auth-data-protection');

describe('Smart Plug Sync operational audit and fault log', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sps-audit-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('stores private 0600 NDJSON under NOTES_DIR/auth and is excluded from backup/restore', () => {
    let now = Date.parse('2026-12-14T12:00:00Z');
    const log = createSmartPlugAuditLog({ fs, path, notesDir: dir, nowMs: () => now });
    const res = log.record({
      severity: 'info', category: 'lifecycle', event: 'plug_registered', outcome: 'ok',
      actor: { type: 'owner', userId: 'owner-42' }, plugId: 'plug-1', plugName: 'Bench bulb',
      details: { model: 'S4PL-00116US' }
    });
    expect(res.written).toBe(true);
    const active = path.join(dir, 'auth', AUDIT_LOG_FILE);
    const rotated = path.join(dir, 'auth', AUDIT_LOG_ROTATED_FILE);
    expect(fs.statSync(active).mode & 0o777).toBe(0o600);
    expect(isAuthProtectedPath(dir, active)).toBe(true);
    expect(isAuthProtectedPath(dir, rotated)).toBe(true);
    expect(() => assertNotAuthProtectedPath(dir, active)).toThrow(/protected/i);
    expect(() => assertNotAuthProtectedPath(dir, rotated)).toThrow(/protected/i);
  });

  test('strictly redacts passwords, Digest headers, nonces, hashes, IPs, MACs, and unknown detail keys', () => {
    const secretPw = 'TopSecretShellyPass99!';
    const ip = '192.168.42.77';
    const digest = 'Digest username="admin", realm="shelly-1", nonce="abc987", response="deadbeef0123456789abcdef0123456789abcdef", cnonce="ff0011"';
    const rec = sanitizeAuditRecord({
      severity: 'error', category: 'fault', event: 'plug_auth_fault', outcome: 'failed',
      actor: { type: 'owner', userId: 'owner-1' },
      plugId: 'plug-1',
      plugName: `Plug ${ip} ${secretPw} aa:bb:cc:dd:ee:ff`,
      reason: 'auth',
      details: {
        errorCode: 'auth',
        sensorLabel: `${digest} at /home/marcos/private`,
        password: secretPw,
        address: ip,
        deviceId: 'shellyplugusg4-aabbcc',
        headers: { authorization: digest },
        faults: ['overtemp', 'bogus-flag']
      }
    }, { nowMs: () => Date.parse('2026-12-14T12:00:00Z'), secrets: [secretPw, ip] });

    const serialized = JSON.stringify(rec);
    expect(serialized).not.toContain(secretPw);
    expect(serialized).not.toContain(ip);
    expect(serialized).not.toContain('deadbeef0123456789abcdef0123456789abcdef');
    expect(serialized).not.toContain('abc987');
    expect(serialized).not.toContain('aa:bb:cc:dd:ee:ff');
    expect(serialized).not.toContain('shellyplugusg4-aabbcc');
    expect(serialized).not.toContain('/home/marcos');
    expect(rec.details.password).toBeUndefined();
    expect(rec.details.address).toBeUndefined();
    expect(rec.details.headers).toBeUndefined();
    expect(rec.details.faults).toEqual(['overtemp', 'unknown-device-error']);
    expect(redactAuditText('')).toBe('');
    expect(redactAuditText(null)).toBe('');
  });

  test('rotates active segment to .1 within hard disk bound and reads across both segments', () => {
    let now = Date.parse('2026-12-14T12:00:00Z');
    let seq = 0;
    const log = createSmartPlugAuditLog({
      fs, path, notesDir: dir, nowMs: () => (now += 1000),
      randomUUID: () => `ev-${String(++seq).padStart(8, '0')}`,
      maxSegmentBytes: 1200
    });
    for (let i = 0; i < 8; i++) {
      log.record({
        severity: i % 2 === 0 ? 'info' : 'error',
        category: i % 2 === 0 ? 'schedule' : 'fault',
        event: i % 2 === 0 ? 'schedule_reconciled' : 'plug_unreachable',
        outcome: i % 2 === 0 ? 'ok' : 'failed',
        terrariumId: i < 4 ? 'fern' : 'moss',
        plugId: `plug-${i % 2}`,
        plugName: `Plug ${i % 2}`,
        details: { output: i % 2 === 0 }
      });
    }
    const active = path.join(dir, 'auth', AUDIT_LOG_FILE);
    const rotated = path.join(dir, 'auth', AUDIT_LOG_ROTATED_FILE);
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(rotated)).toBe(true);
    expect(fs.statSync(active).size).toBeLessThanOrEqual(1500);

    const all = log.query({ limit: 50 });
    expect(all.events.length).toBeGreaterThanOrEqual(4);
    expect(all.storage.activeBytes).toBeGreaterThan(0);
    expect(all.storage.rotatedBytes).toBeGreaterThan(0);
    expect(all.storage.maxTotalBytes).toBe(2400);

    const page1 = log.query({ limit: 2 });
    expect(page1.events).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    const page2 = log.query({ limit: 2, before: page1.nextCursor });
    expect(page2.events.length).toBeGreaterThan(0);
    expect(page2.events[0].id).not.toBe(page1.events[1].id);

    const byTs = log.query({ limit: 10, before: page1.events[0].ts });
    expect(byTs.events.every(e => Date.parse(e.ts) < Date.parse(page1.events[0].ts))).toBe(true);
    expect(log.query({ before: '2000-01-01T00:00:00Z' }).events).toEqual([]);
    expect(log.query({ before: 'rotated-out-event-id' })).toMatchObject({ events: [], hasMore: false, nextCursor: null });

    const faultsOnly = log.query({ faultsOnly: '1', severity: 'error', category: 'fault', plugId: 'plug-1', terrariumId: 'moss' });
    expect(faultsOnly.events.every(e => e.severity === 'error' && e.plugId === 'plug-1' && e.terrariumId === 'moss')).toBe(true);
    const exportedFiltered = log.exportNdjson({ mode: 'sanitized', category: 'fault', faultsOnly: true });
    expect(exportedFiltered.trim().split('\n').every(line => JSON.parse(line).category === 'fault')).toBe(true);
  });

  test('coalesces repeated 5-second faults and flushes repeatCount on interval or recovery', () => {
    let now = Date.parse('2026-12-14T12:00:00Z');
    const log = createSmartPlugAuditLog({
      fs, path, notesDir: dir, nowMs: () => now, coalesceIntervalMs: 60000
    });
    const first = log.record({
      severity: 'warn', category: 'fault', event: 'plug_unreachable', outcome: 'failed',
      plugId: 'p1', reason: 'transport'
    }, { coalesceKey: 'fault:p1' });
    expect(first.written).toBe(true);

    now += 5000;
    const dup1 = log.record({
      severity: 'warn', category: 'fault', event: 'plug_unreachable', outcome: 'failed',
      plugId: 'p1', reason: 'transport'
    }, { coalesceKey: 'fault:p1' });
    expect(dup1).toEqual({ written: false, coalesced: true });

    now += 5000;
    log.record({
      severity: 'warn', category: 'fault', event: 'plug_unreachable', outcome: 'failed',
      plugId: 'p1', reason: 'transport'
    }, { coalesceKey: 'fault:p1' });

    now += 65000;
    const heartbeat = log.record({
      severity: 'warn', category: 'fault', event: 'plug_unreachable', outcome: 'failed',
      plugId: 'p1', reason: 'transport'
    }, { coalesceKey: 'fault:p1' });
    expect(heartbeat.written).toBe(true);
    expect(heartbeat.record.details.repeatCount).toBe(3);

    now += 5000;
    log.record({
      severity: 'warn', category: 'fault', event: 'plug_unreachable', outcome: 'failed',
      plugId: 'p1', reason: 'transport'
    }, { coalesceKey: 'fault:p1' });
    const recovered = log.record({
      severity: 'info', category: 'fault', event: 'plug_recovered', outcome: 'recovered',
      plugId: 'p1'
    }, { clearCoalesceKey: 'fault:p1' });
    expect(recovered.written).toBe(true);
    expect(recovered.record.details.repeatCount).toBe(1);
    log.clearCoalesce('fault:p1');
  });

  test('immediately retries a fault whose first append failed', () => {
    let now = Date.parse('2026-12-14T12:00:00Z');
    const writeFileSync = jest.fn(fs.writeFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    const log = createSmartPlugAuditLog({ fs: { ...fs, writeFileSync }, path, notesDir: dir, nowMs: () => now, logger: null });
    const fault = { severity: 'warn', category: 'fault', event: 'plug_unreachable', outcome: 'failed', plugId: 'p1' };
    const options = { coalesceKey: 'fault:p1' };
    expect(log.record(fault, options)).toMatchObject({ written: false, error: true });
    now += 5000;
    expect(log.record(fault, options).written).toBe(true);
    expect(log.query().events).toHaveLength(1);
  });

  test('exports sanitized diagnostics anonymizing plug names, enclosures, actors, and sensor labels', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const log = createSmartPlugAuditLog({ fs, path, notesDir: dir, nowMs: () => now });
    log.record({
      severity: 'info', category: 'trigger', event: 'trigger_activated', outcome: 'ok',
      actor: { type: 'owner', userId: 'alice-owner' },
      terrariumId: 'canopy-gecko', target: 'hardware:hw_11111111',
      bindingId: 'bind-real-1', plugId: 'plug-real-1', plugName: 'Living Room Mister',
      details: { sensorLabel: 'Upper Canopy Probe', metric: 'humidity_pct', threshold: 65, observedValue: 58.4, toggleAfterSec: 30 }
    });
    const sanitizedText = log.exportNdjson({ mode: 'sanitized' });
    expect(sanitizedText).not.toContain('alice-owner');
    expect(sanitizedText).not.toContain('canopy-gecko');
    expect(sanitizedText).not.toContain('Living Room Mister');
    expect(sanitizedText).not.toContain('Upper Canopy Probe');
    expect(sanitizedText).not.toContain('bind-real-1');
    const [parsed] = sanitizedText.trim().split('\n').map(line => JSON.parse(line));
    expect(parsed).toMatchObject({
      plugId: 'plug-1', plugName: 'plug-1', terrariumId: 'enclosure-1',
      bindingId: 'binding-1', actor: { type: 'owner', userId: 'owner-1' },
      details: { sensorLabel: 'sensor-1', metric: 'humidity_pct', threshold: 65, observedValue: 58.4 }
    });

    const localText = log.exportNdjson({ mode: 'local' });
    expect(localText).toContain('Living Room Mister');
    expect(anonymizeForDiagnostics([parsed])[0].plugId).toBe('plug-1');
  });

  test('preserves corrupt trailing lines on read and fails safely on ENOSPC, symlink, FIFO, or lock errors', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const warn = jest.fn();
    const log = createSmartPlugAuditLog({ fs, path, notesDir: dir, nowMs: () => now, logger: { warn } });
    expect(log.query().events).toEqual([]);
    expect(log.exportNdjson()).toBe('');

    log.record({
      severity: 'critical', category: 'override', event: 'override_started', outcome: 'ok',
      actor: { type: 'owner', userId: 'owner-1' }, plugId: 'p1'
    });
    const active = path.join(dir, 'auth', AUDIT_LOG_FILE);
    fs.appendFileSync(active, '{corrupt-half-line\n{"v":2,"bad":true}\n', { mode: 0o600 });
    const q = log.query();
    expect(q.events).toHaveLength(1);
    expect(q.unparseableLines).toBe(2);
    expect(q.summary24h.criticals).toBe(1);
    expect(q.summary24h.overrides).toBe(1);

    // Invalid record classifications fail safely without throwing out of record()
    expect(log.record({ severity: 'info', category: 'bad', event: 'bad', outcome: 'ok' })).toEqual({ written: false, error: true });
    expect(log.getWriteErrorCount()).toBe(1);
    expect(warn).toHaveBeenCalledWith('[smart-plug-sync] SMART_PLUG_SYNC_AUDIT_WRITE_FAILED');

    // Symlink tampering fails closed on write and read
    fs.unlinkSync(active);
    fs.symlinkSync(path.join(dir, 'other'), active);
    expect(log.record({ severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok' })).toEqual({ written: false, error: true });
    expect(() => log.query()).toThrow();

    // FIFO rejected without blocking
    fs.unlinkSync(active);
    execFileSync('mkfifo', ['-m', '600', active]);
    expect(log.record({ severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok' })).toEqual({ written: false, error: true });

    expect(parsePersistedAuditRecord(null)).toBeNull();
    expect(parsePersistedAuditRecord({ v: 1, severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok', id: '', ts: 'bad' })).toBeNull();
    expect(parsePersistedAuditRecord({
      v: 1, id: 'valid-id-1234', ts: '2026-12-14T12:00:00.000Z',
      severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok',
      actor: { type: 'system', userId: null }, details: { faults: 'not-array', apowerW: null, output: false, model: 'S4PL-00116US' }
    })).toMatchObject({ details: { apowerW: null, output: false, model: 'S4PL-00116US' } });
    expect(anonymizeForDiagnostics([{
      v: 1, id: 'id-1', ts: '2026-12-14T12:00:00.000Z', severity: 'info', category: 'lifecycle',
      event: 'plug_removed', outcome: 'ok', actor: { type: 'system', userId: null },
      terrariumId: null, target: null, bindingId: null, plugId: null, plugName: null, reason: null
    }])[0].plugId).toBeNull();
    expect(() => sanitizeAuditRecord(null)).toThrow();
    expect(sanitizeAuditRecord({
      severity: 'unknown', category: 'lifecycle', event: 'plug_removed', outcome: 'ok',
      plugId: '550e8400-e29b-41d4-a716-446655440000',
      target: 'hardware:hw_550e8400-e29b-41d4-a716-446655440000',
      plugName: 'Bench plug label '.repeat(6),
      details: { sensorLabel: '   ', apowerW: NaN, model: 123, overrideId: '660e8400-e29b-41d4-a716-446655440000' }
    })).toMatchObject({
      plugId: '550e8400-e29b-41d4-a716-446655440000',
      target: 'hardware:hw_550e8400-e29b-41d4-a716-446655440000',
      details: { overrideId: '660e8400-e29b-41d4-a716-446655440000' }
    });
    expect(sanitizeAuditRecord({
      severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok',
      plugName: 'Bench plug label '.repeat(6)
    }).plugName).toHaveLength(64);
    expect(sanitizeAuditRecord({
      severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok',
      plugId: '192.168.1.50',
      bindingId: 'aa:bb:cc:dd:ee:ff',
      terrariumId: 'deadbeef0123456789abcdef0123456789abcdef',
      details: { source: 'aa:bb:cc:dd:ee:ff' }
    })).toMatchObject({
      plugId: null, bindingId: null, terrariumId: null
    });
    expect(sanitizeAuditRecord({
      severity: 'info', category: 'relay', event: 'relay_anomaly_detected', outcome: 'failed',
      details: { source: 'button' }
    }).details.source).toBe('button');
    expect(sanitizeAuditRecord({
      severity: 'info', category: 'relay', event: 'relay_anomaly_detected', outcome: 'failed',
      details: { source: 'untrusted-device-string' }
    }).details).toBeUndefined();
  });

  test('reclaims stale audit lock and handles busy non-stale lock fail-safely', () => {
    let now = Date.parse('2026-12-14T12:00:00Z');
    const log = createSmartPlugAuditLog({ fs, path, notesDir: dir, nowMs: () => now, logger: { warn: jest.fn() } });
    fs.mkdirSync(path.join(dir, 'auth'), { recursive: true, mode: 0o700 });
    const lockPath = path.join(dir, 'auth', `${AUDIT_LOG_FILE}.mutation-lock`);
    fs.mkdirSync(lockPath, { mode: 0o700 });
    const stat = fs.statSync(lockPath);
    now = stat.mtimeMs + 5000;
    const busy = log.record({ severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok' });
    expect(busy).toEqual({ written: false, error: true });
    now = stat.mtimeMs + 60000;
    const recovered = log.record({ severity: 'info', category: 'lifecycle', event: 'plug_removed', outcome: 'ok' });
    expect(recovered.written).toBe(true);
  });

  test('preserves a torn tail and starts the next durable record on a separate line', () => {
    const active = path.join(dir, 'auth', AUDIT_LOG_FILE);
    const tail = '{"v":1,"event":';
    const log = createSmartPlugAuditLog({ fs, path, notesDir: dir });
    fs.mkdirSync(path.dirname(active), { mode: 0o700 });
    fs.writeFileSync(active, tail, { mode: 0o600 });

    expect(log.record({ category: 'lifecycle', event: 'binding_stop_verified', outcome: 'ok' }).written).toBe(true);
    expect(fs.readFileSync(active, 'utf8').startsWith(`${tail}\n`)).toBe(true);
    expect(log.query()).toMatchObject({
      unparseableLines: 1,
      events: [{ event: 'binding_stop_verified' }]
    });
  });
});
