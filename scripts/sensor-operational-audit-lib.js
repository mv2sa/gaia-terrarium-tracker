'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const http = require('http');
const https = require('https');
const Database = require('better-sqlite3');
const { openSensorAuthorityStoreSnapshotReadOnlyV8 } = require('../lib/sensor-authority-store-v8');
const { schemaFingerprint: schemaFingerprintV8, expectedV8Fingerprint } = require('../lib/sensor-authority-schema-v8');
const { openSensorAuthorityStoreSnapshotReadOnlyV9 } = require('../lib/sensor-authority-store-v9');
const { schemaFingerprint: schemaFingerprintV9, expectedV9Fingerprint } = require('../lib/sensor-authority-schema-v9');
const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../lib/sensor-authority-store-v10');
const { schemaFingerprint: schemaFingerprintV10, expectedV10Fingerprint } = require('../lib/sensor-authority-schema-v10');
const { normalizeTerrarium, normalizeLabel } = require('../lib/sensor-assignment-canonical');

const RUNTIME_KEYS = Object.freeze([
  'SENSOR_AUTHORITY_ENABLED', 'SENSOR_AUTHORITY_RUNTIME_SCHEMA',
  'SENSOR_ASSIGNMENT_CONTROLS_ENABLED', 'SENSOR_ASSIGNMENT_PUBLISH_ENABLED', 'SENSOR_PURPOSE_EDIT_ENABLED',
  'SENSOR_HISTORY_SOURCE'
]);
const TABLES = Object.freeze({
  requests_total: 'sensor_assignment_requests', operations_total: 'sensor_assignment_operations',
  state_events_total: 'sensor_assignment_state_events', entries_total: 'sensor_assignment_entries',
  publications_total: 'sensor_assignment_publications', artifacts_total: 'sensor_assignment_artifacts',
  receipts_total: 'sensor_assignment_receipts', closing_watermarks_total: 'sensor_assignment_closing_watermarks',
  reservations_total: 'sensor_assignment_scope_reservations'
});
const invalid = code => Object.assign(new Error(code), { code });

function parseArgs(argv, env) {
  const values = {
    pretty: false,
    expect_phase_e: false,
    expect_v9_controls_off: false,
    expect_v10_controls_off: false,
    freshness_seconds: 1200,
    timeout_ms: 2000
  };
  const names = {
    container: 'SENSOR_AUDIT_CONTAINER',
    authority_db: 'SENSOR_AUDIT_AUTHORITY_DB',
    pi_url: 'SENSOR_AUDIT_PI_URL',
    expected_schema: 'SENSOR_AUDIT_EXPECTED_SCHEMA'
  };
  const booleanFlags = new Set([
    '--pretty',
    '--expect-phase-e',
    '--expect-v9-controls-off',
    '--expect-v10-controls-off'
  ]);
  const valueFlags = new Set([
    '--container',
    '--authority-db',
    '--pi-url',
    '--expected-schema',
    '--freshness-seconds',
    '--timeout-ms'
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--apply') throw invalid('APPLY_FORBIDDEN');
    if (booleanFlags.has(token)) {
      values[token.slice(2).replaceAll('-', '_')] = true;
      continue;
    }
    if (!valueFlags.has(token)) throw invalid('UNKNOWN_ARGUMENT');
    const next = argv[++index];
    if (next === undefined || next.startsWith('--')) throw invalid('INVALID_CONFIG');
    values[token.slice(2).replaceAll('-', '_')] = next;
  }
  for (const [key, name] of Object.entries(names)) {
    if (values[key] === undefined && env[name]) values[key] = env[name];
  }
  for (const key of ['freshness_seconds', 'timeout_ms']) {
    if (!/^\d+$/.test(String(values[key])) || Number(values[key]) < 1 || Number(values[key]) > 2147483647) throw invalid('INVALID_CONFIG');
    values[key] = Number(values[key]);
  }
  if (values.expected_schema !== undefined && !['v8', 'v9', 'v10'].includes(values.expected_schema)) {
    throw invalid('INVALID_CONFIG');
  }
  if (values.authority_db !== undefined && !path.isAbsolute(values.authority_db)) throw invalid('INVALID_CONFIG');
  if (values.pi_url !== undefined) {
    let url;
    try { url = new URL(values.pi_url); } catch { throw invalid('INVALID_CONFIG'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw invalid('INVALID_CONFIG');
  }
  return values;
}

function execJson(args, execFileSyncImpl) {
  return JSON.parse(execFileSyncImpl('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
}
function collectDocker(container, execFileSyncImpl) {
  const value = execJson(['inspect', '--type', 'container', '--format', '{{json .}}', container], execFileSyncImpl);
  const runtime = {};
  for (const entry of value.Config?.Env || []) {
    const split = String(entry).indexOf('='); const key = split < 0 ? String(entry) : String(entry).slice(0, split);
    if (RUNTIME_KEYS.includes(key)) runtime[key] = split < 0 ? '' : String(entry).slice(split + 1);
  }
  const networks = Object.keys(value.NetworkSettings?.Networks || {}).sort().map(name => {
    const network = execJson(['network', 'inspect', '--format', '{{json .}}', name], execFileSyncImpl);
    const item = Array.isArray(network) ? network[0] : network;
    const raw = item?.Options?.['com.docker.network.driver.mtu'];
    return { name, mtu: /^\d+$/.test(String(raw)) ? Number(raw) : null };
  });
  return {
    runtime,
    container: { running: value.State?.Running === true, health: value.State?.Health?.Status || 'unavailable', restart_count: Number(value.RestartCount || 0), started_at: value.State?.StartedAt || null },
    networks
  };
}

function requestJson(baseUrl, timeoutMs, transports) {
  return new Promise(resolve => {
    let target; try { target = new URL('/api/sensors/operational-status', baseUrl); } catch { resolve(null); return; }
    if (!['http:', 'https:'].includes(target.protocol)) { resolve(null); return; }
    const request = transports[target.protocol].get(target, { timeout: timeoutMs }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk; });
      response.on('end', () => { try { resolve({ status: response.statusCode, body: JSON.parse(body) }); } catch { resolve(null); } });
    });
    request.on('timeout', () => request.destroy()); request.on('error', () => resolve(null));
  });
}

function parseNodeMaps(rows) {
  const result = [];
  for (const row of rows) {
    let map; try { map = JSON.parse(Buffer.from(row.map_blob).toString('utf8')); } catch { return null; }
    if (map.node_id !== row.node_id || !Array.isArray(map.probes)) return null;
    for (const probe of map.probes) {
      let config; try { config = JSON.parse(probe.config_revision.payload); } catch { return null; }
      if (!Number.isInteger(config.channel)) return null;
      result.push({ node_id: row.node_id, channel: config.channel, terrarium_id: probe.terrarium_id, label: probe.label });
    }
  }
  return result.sort(compareIdentity);
}
function compareIdentity(left, right) { return JSON.stringify(left).localeCompare(JSON.stringify(right)); }
function identityKey(value) { return `${value.node_id}\0${value.channel}`; }
function classifyParity(server, pi) {
  if (!server || !pi) return { status: 'unavailable', match: false, missing_on_pi: [], extra_on_pi: [], changed: [] };
  const valid = values => new Set(values.map(identityKey)).size === values.length && new Set(values.map(value => `${value.node_id}\0${value.terrarium_id}\0${value.label}`)).size === values.length;
  if (!valid(server) || !valid(pi)) return { status: 'failed', match: false, missing_on_pi: [], extra_on_pi: [], changed: ['duplicate_identity'] };
  const left = new Map(server.map(value => [identityKey(value), value])); const right = new Map(pi.map(value => [identityKey(value), value]));
  const missing = [...left.keys()].filter(key => !right.has(key)); const extra = [...right.keys()].filter(key => !left.has(key));
  const changed = [...left.keys()].filter(key => right.has(key) && (left.get(key).terrarium_id !== right.get(key).terrarium_id || left.get(key).label !== right.get(key).label));
  return { status: missing.length || extra.length || changed.length ? 'failed' : 'ok', match: !missing.length && !extra.length && !changed.length, missing_on_pi: missing, extra_on_pi: extra, changed };
}

function collectAuthority(db, nowMs, freshnessSeconds, targetSchema = 'v8') {
  if (!['v8', 'v9', 'v10'].includes(targetSchema)) throw invalid('AUTHORITY_SCHEMA_INVALID');
  const expectedVersion = { v8: 8, v9: 9, v10: 10 }[targetSchema];
  if (db.pragma('user_version', { simple: true }) !== expectedVersion) throw invalid('AUTHORITY_SCHEMA_INVALID');
  const fingerprint = { v8: schemaFingerprintV8, v9: schemaFingerprintV9, v10: schemaFingerprintV10 }[targetSchema](db);
  const expectedFingerprint = { v8: expectedV8Fingerprint, v9: expectedV9Fingerprint, v10: expectedV10Fingerprint }[targetSchema]();
  if (JSON.stringify(fingerprint) !== JSON.stringify(expectedFingerprint)) throw invalid('AUTHORITY_FINGERPRINT_INVALID');
  const integrity = db.pragma('integrity_check');
  if (!integrity.length || integrity.some(row => row.integrity_check !== 'ok')) throw invalid('AUTHORITY_INTEGRITY_FAILED');
  if (db.pragma('foreign_key_check').length) throw invalid('AUTHORITY_FOREIGN_KEY_FAILED');

  const ledger = {};
  for (const [key, table] of Object.entries(TABLES)) ledger[key] = db.prepare(`SELECT COUNT(*) count FROM ${table}`).get().count;
  ledger.operations_by_phase = Object.fromEntries(db.prepare('SELECT phase,COUNT(*) count FROM sensor_assignment_operations GROUP BY phase ORDER BY phase').all().map(row => [row.phase, row.count]));
  ledger.unresolved = db.prepare("SELECT operation_id,node_id,phase FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched') ORDER BY operation_id").all();
  ledger.unresolved_count = ledger.unresolved.length;
  const inventory = {
    nodes_total: db.prepare('SELECT COUNT(*) count FROM sensor_assignment_node_maps').get().count,
    producers_total: db.prepare('SELECT COUNT(*) count FROM sensor_producers').get().count,
    generations_total: db.prepare('SELECT COUNT(*) count FROM sensor_generations').get().count,
    active_capture_producers: db.prepare("SELECT COUNT(*) count FROM sensor_generations WHERE purpose='capture' AND state='active'").get().count,
    staged_capture_generations: db.prepare("SELECT COUNT(*) count FROM sensor_generations WHERE purpose='capture' AND state='staged'").get().count,
    retired_capture_generations: db.prepare("SELECT COUNT(*) count FROM sensor_generations WHERE purpose='capture' AND state='retired'").get().count,
    legacy_import_generations: db.prepare("SELECT COUNT(*) count FROM sensor_generations WHERE purpose='legacy_import'").get().count
  };
  const nodeMaps = parseNodeMaps(db.prepare('SELECT node_id,map_blob FROM sensor_assignment_node_maps ORDER BY node_id').all());
  if (!nodeMaps) throw invalid('AUTHORITY_MAP_INVALID');
  const latest = db.prepare("SELECT g.terrarium_id,g.label,MAX(e.observed_at_utc) latest FROM sensor_generations g LEFT JOIN sensor_events e ON e.producer_id=g.producer_id AND e.generation_id=g.generation_id AND e.event_type='reading' WHERE g.purpose='capture' AND g.state='active' GROUP BY g.producer_id,g.generation_id,g.terrarium_id,g.label ORDER BY g.terrarium_id,g.label").all();
  const freshness = latest.map(row => { const time = Date.parse(row.latest); const fresh = Number.isFinite(time) && time <= nowMs && time >= nowMs - freshnessSeconds * 1000; return { terrarium_id: row.terrarium_id, label: row.label, latest: row.latest, status: fresh ? 'fresh' : 'stale' }; });
  const result = { status: 'ok', schema: { user_version: expectedVersion, fingerprint_valid: true, integrity: 'ok', foreign_keys: 'ok' }, ledger, inventory, node_maps: nodeMaps, freshness };
  if (targetSchema === 'v9' || targetSchema === 'v10') {
    const seriesCounts = db.prepare("SELECT COUNT(*) AS total, COUNT(CASE WHEN status='active' THEN 1 END) AS active, COUNT(CASE WHEN status='retired' THEN 1 END) AS retired, COUNT(CASE WHEN status='detached' THEN 1 END) AS detached, COUNT(CASE WHEN status='staged' THEN 1 END) AS staged FROM sensor_logical_series").get();
    const reservationsCount = db.prepare('SELECT COUNT(*) count FROM sensor_logical_name_reservations').get().count;
    const membershipsCount = db.prepare('SELECT COUNT(*) count FROM sensor_logical_memberships').get().count;
    const unmappedActiveCount = db.prepare("SELECT COUNT(*) AS count FROM sensor_generations g WHERE g.purpose='capture' AND g.state='active' AND g.label != 'heater' AND NOT EXISTS (SELECT 1 FROM sensor_logical_memberships m JOIN sensor_logical_series s ON s.series_id=m.series_id WHERE m.producer_id=g.producer_id AND s.status='active')").get().count;
    const activeSeriesWithoutActiveGen = db.prepare("SELECT COUNT(*) AS count FROM sensor_logical_series s WHERE s.status='active' AND NOT EXISTS (SELECT 1 FROM sensor_logical_memberships m JOIN sensor_generations g ON g.producer_id=m.producer_id WHERE m.series_id=s.series_id AND g.state='active' AND g.purpose='capture')").get().count;
    const activeNonHeaterComplete = unmappedActiveCount === 0 && activeSeriesWithoutActiveGen === 0;
    const zeroUnresolved = ledger.unresolved_count === 0 && inventory.staged_capture_generations === 0 && seriesCounts.staged === 0;
    result.logical_series = {
      total: seriesCounts.total,
      active: seriesCounts.active,
      retired: seriesCounts.retired,
      detached: seriesCounts.detached,
      staged: seriesCounts.staged,
      reservations_total: reservationsCount,
      memberships_total: membershipsCount,
      active_non_heater_memberships_complete: activeNonHeaterComplete,
      zero_unresolved_operations: zeroUnresolved
    };
    if (targetSchema === 'v10') {
      result.purpose_authority = {
        requests_total: db.prepare('SELECT COUNT(*) count FROM sensor_logical_purpose_requests').get().count,
        events_total: db.prepare('SELECT COUNT(*) count FROM sensor_logical_purpose_events').get().count,
        import_applications_total: db.prepare('SELECT COUNT(*) count FROM sensor_logical_import_applications').get().count,
        series_advanced: db.prepare('SELECT COUNT(*) count FROM sensor_logical_series WHERE purpose_version>1').get().count,
        series_not_version_one: db.prepare('SELECT COUNT(*) count FROM sensor_logical_series WHERE purpose_version <> 1').get().count
      };
    }
  }
  return result;
}

function sanitizePi(value, nowMs, freshnessSeconds) {
  if (!value || !Array.isArray(value.active_scopes) || typeof value.transition !== 'object') return null;
  const node = typeof value.node_id === 'string' ? value.node_id : null;
  if (!node || !/^[A-Za-z0-9_-]{1,64}$/.test(node) || !['pi', 'server'].includes(value.config_source) || typeof value.config_sync_enabled !== 'boolean' || typeof value.sender_enabled !== 'boolean') return null;
  const states = ['fetched', 'staged', 'acknowledged', 'switched', 'committed', 'blocked']; const counts = value.transition.state_counts;
  if (!counts || Object.keys(counts).sort().join(',') !== [...states].sort().join(',') || states.some(state => !Number.isSafeInteger(counts[state]) || counts[state] < 0) || !Number.isSafeInteger(value.transition.unresolved_count) || value.transition.unresolved_count < 0) return null;
  const freshness = []; const activeMap = [];
  for (const scope of value.active_scopes) {
    if (!Number.isInteger(scope.channel) || scope.channel < 0 || scope.channel > 7 || typeof scope.terrarium_id !== 'string' || typeof scope.label !== 'string' || (scope.latest_sample_timestamp !== null && typeof scope.latest_sample_timestamp !== 'string')) return null;
    let terrarium; let label; try { terrarium = normalizeTerrarium(scope.terrarium_id); label = normalizeLabel(scope.label); } catch { return null; }
    if (terrarium !== scope.terrarium_id || label !== scope.label) return null;
    if (/[:/@\\]|https?/i.test(label) || /[\u0000-\u001f\u007f]/.test(label)) return null;
    const time = Date.parse(scope.latest_sample_timestamp); const canonicalTime = Number.isFinite(time) && new Date(time).toISOString() === scope.latest_sample_timestamp;
    if (scope.latest_sample_timestamp !== null && !canonicalTime) return null;
    const fresh = canonicalTime && time <= nowMs && time >= nowMs - freshnessSeconds * 1000;
    activeMap.push({ node_id: node, channel: scope.channel, terrarium_id: terrarium, label }); freshness.push({ terrarium_id: terrarium, label, latest: scope.latest_sample_timestamp, status: fresh ? 'fresh' : 'stale' });
  }
  if (new Set(activeMap.map(identityKey)).size !== activeMap.length || new Set(activeMap.map(item => `${item.terrarium_id}\0${item.label}`)).size !== activeMap.length) return null;
  return { status: 'ok', runtime: { config_source: value.config_source, config_sync_enabled: value.config_sync_enabled, sender_enabled: value.sender_enabled, node_id: node }, active_map: activeMap.sort(compareIdentity), transition: { state_counts: Object.fromEntries(states.map(state => [state, counts[state]])), unresolved_count: value.transition.unresolved_count }, freshness };
}

function finding(code, component, severity = 'critical') { return { severity, code, component }; }

function checkControlsOff(report, options, version) {
  const schemaName = `v${version}`;
  const runtime = report.app.runtime || {};
  const container = report.app.container || {};
  const pi = report.pi.runtime || {};
  const expectedSchema = options?.expected_schema || options?.runtime_schema;

  const appOk = report.app.status === 'ok' &&
    container.running === true &&
    container.health === 'healthy' &&
    container.restart_count === 0;
  const authOk = report.authority.status === 'ok' &&
    report.authority.schema?.user_version === version &&
    report.authority.schema?.fingerprint_valid &&
    report.authority.schema?.integrity === 'ok' &&
    report.authority.schema?.foreign_keys === 'ok';
  const piOk = report.pi.status === 'ok';
  const parityOk = report.parity.status === 'ok' && report.parity.match === true;
  const mtuOk = report.docker_mtu.status === 'ok';
  const schemaOk = runtime.runtime_schema === schemaName && (!expectedSchema || expectedSchema === schemaName);
  const runtimeOk = runtime.authority_enabled &&
    schemaOk &&
    runtime.history_source === 'server' &&
    runtime.assignment_controls_enabled === false &&
    runtime.assignment_publish_enabled === false &&
    (version < 10 || runtime.purpose_edit_enabled === false);
  const piRuntimeOk = pi.config_source === 'server' &&
    pi.config_sync_enabled === true &&
    pi.sender_enabled === false;
  const logicalOk = Boolean(report.authority.logical_series &&
    report.authority.logical_series.active_non_heater_memberships_complete === true &&
    report.authority.logical_series.zero_unresolved_operations === true &&
    report.authority.logical_series.staged === 0 &&
    report.authority.ledger?.unresolved_count === 0 &&
    report.authority.inventory?.staged_capture_generations === 0);
  const piFreshAndIdle = Boolean(piOk &&
    report.pi.transition?.unresolved_count === 0 &&
    report.pi.freshness?.every(item => item.status === 'fresh'));
  const authorityTimelineOk = Boolean(authOk && report.authority.freshness?.every(item => {
    const piItem = report.pi.freshness?.find(candidate => candidate.terrarium_id === item.terrarium_id && candidate.label === item.label);
    const authorityTime = Date.parse(item.latest);
    const piTime = Date.parse(piItem?.latest);
    return Number.isFinite(authorityTime) && Number.isFinite(piTime) && authorityTime <= piTime;
  }));
  const purposeOk = version < 10 || Boolean(
    report.authority.purpose_authority &&
    report.authority.purpose_authority.requests_total === 0 &&
    report.authority.purpose_authority.events_total === 0 &&
    report.authority.purpose_authority.import_applications_total === 0 &&
    report.authority.purpose_authority.series_advanced === 0 &&
    report.authority.purpose_authority.series_not_version_one === 0
  );

  return appOk && authOk && piOk && parityOk && mtuOk && runtimeOk && piRuntimeOk && logicalOk && piFreshAndIdle && authorityTimelineOk && purposeOk;
}

function finalize(report, options) {
  const opts = typeof options === 'boolean' ? { expect_phase_e: options } : options;
  const findings = [];
  if (report.app.status !== 'ok') findings.push(finding('APP_UNAVAILABLE', 'app'));
  if (report.authority.status !== 'ok') findings.push(finding('AUTHORITY_UNAVAILABLE', 'authority'));
  if (report.pi.status !== 'ok') findings.push(finding('PI_UNAVAILABLE', 'pi'));
  if (report.parity.status !== 'ok') findings.push(finding('ASSIGNMENT_PARITY_UNVERIFIED', 'parity'));
  if (report.docker_mtu.status !== 'ok') findings.push(finding('DOCKER_MTU_INVALID', 'docker'));

  if (report.authority.status === 'ok') {
    const isControlsOff = Boolean(opts?.expect_v9_controls_off || opts?.expect_v10_controls_off);
    const authorityStale = !isControlsOff && report.authority.freshness.some(item => item.status !== 'fresh');
    const authorityNotIdle = report.authority.ledger.unresolved_count > 0 ||
      (report.authority.logical_series && report.authority.logical_series.staged > 0) ||
      (report.authority.inventory && report.authority.inventory.staged_capture_generations > 0);
    if (authorityNotIdle || authorityStale) findings.push(finding('AUTHORITY_NOT_IDLE_OR_FRESH', 'authority'));

    if (report.authority.logical_series) {
      if (!report.authority.logical_series.active_non_heater_memberships_complete) {
        findings.push(finding('LOGICAL_MEMBERSHIP_INCOMPLETE', 'authority'));
      }
      if (!report.authority.logical_series.zero_unresolved_operations) {
        findings.push(finding('LOGICAL_UNRESOLVED_OPERATIONS', 'authority'));
      }
    }
  }

  if (report.pi.status === 'ok') {
    const piStale = report.pi.freshness.some(item => item.status !== 'fresh');
    const piNotIdle = report.pi.transition.unresolved_count > 0;
    if (piNotIdle || piStale) findings.push(finding('PI_NOT_IDLE_OR_FRESH', 'pi'));
  }

  const runtime = report.app.runtime || {};
  const pi = report.pi.runtime || {};
  const expectedSchema = opts?.expected_schema || opts?.runtime_schema;

  if (opts?.expect_phase_e) {
    if (report.app.status !== 'ok') {
      findings.push(finding('PHASE_E_NOT_READY', 'runtime'));
    } else {
      const schemaOk = expectedSchema
        ? (runtime.runtime_schema === expectedSchema && (!report.authority.schema || report.authority.schema.user_version === ({ v8: 8, v9: 9, v10: 10 })[expectedSchema]))
        : (['v8', 'v9', 'v10'].includes(runtime.runtime_schema) && (!report.authority.schema || report.authority.schema.user_version === ({ v8: 8, v9: 9, v10: 10 })[runtime.runtime_schema]));
      const ready = runtime.authority_enabled &&
        schemaOk &&
        runtime.assignment_controls_enabled &&
        runtime.assignment_publish_enabled &&
        runtime.history_source === 'server' &&
        pi.config_source === 'server' &&
        pi.config_sync_enabled &&
        pi.sender_enabled &&
        report.app.container?.restart_count === 0 &&
        report.parity.status === 'ok' &&
        report.parity.match === true &&
        report.docker_mtu.status === 'ok';
      if (!ready) findings.push(finding('PHASE_E_NOT_READY', 'runtime'));
    }
  }

  if (opts?.expect_v9_controls_off) {
    if (!checkControlsOff(report, opts, 9)) {
      findings.push(finding('V9_CONTROLS_OFF_NOT_READY', 'runtime'));
    }
  }

  if (opts?.expect_v10_controls_off) {
    if (!checkControlsOff(report, opts, 10)) {
      findings.push(finding('V10_CONTROLS_OFF_NOT_READY', 'runtime'));
    }
  }

  const seen = new Set();
  const uniqueFindings = [];
  for (const f of findings) {
    const k = `${f.severity}:${f.code}:${f.component}`;
    /* istanbul ignore else -- each finding code is emitted at most once per finalize; the dedup guard is defensive. */
    if (!seen.has(k)) {
      seen.add(k);
      uniqueFindings.push(f);
    }
  }

  report.findings = uniqueFindings;
  report.overall_status = uniqueFindings.length ? (['APP_UNAVAILABLE', 'AUTHORITY_UNAVAILABLE', 'PI_UNAVAILABLE', 'ASSIGNMENT_PARITY_UNVERIFIED'].some(code => uniqueFindings.some(item => item.code === code)) ? 'incomplete' : 'failed') : 'ok';
  return { report, exitCode: uniqueFindings.length ? 1 : 0 };
}

async function audit(options, dependencies) {
  const defaults = {
    fs, Database, now: Date.now, collectDocker, requestJson,
    openAuthorityV8: openSensorAuthorityStoreSnapshotReadOnlyV8,
    openAuthorityV9: openSensorAuthorityStoreSnapshotReadOnlyV9,
    openAuthorityV10: openSensorAuthorityStoreSnapshotReadOnlyV10,
    execFileSync, transports: { 'http:': http, 'https:': https }
  };
  const deps = { ...defaults, ...dependencies };
  const report = {
    audit_schema_version: 1,
    generated_at: new Date(deps.now()).toISOString(),
    mode: 'read_only',
    applied: false,
    app: { status: 'unavailable', runtime: {}, container: {} },
    authority: { status: 'unavailable' },
    pi: { status: 'unavailable' },
    parity: { status: 'unavailable', match: false, missing_on_pi: [], extra_on_pi: [], changed: [] },
    docker_mtu: { status: 'unavailable', networks: [] },
    findings: []
  };

  if (options?.container) try {
    const docker = deps.collectDocker(options.container, deps.execFileSync);
    const runtime = docker.runtime;
    report.app = {
      status: docker.container.running && docker.container.health === 'healthy' ? 'ok' : 'failed',
      runtime: {
        authority_enabled: runtime.SENSOR_AUTHORITY_ENABLED === '1',
        runtime_schema: runtime.SENSOR_AUTHORITY_RUNTIME_SCHEMA,
        assignment_controls_enabled: runtime.SENSOR_ASSIGNMENT_CONTROLS_ENABLED === '1',
        assignment_publish_enabled: runtime.SENSOR_ASSIGNMENT_PUBLISH_ENABLED === '1',
        purpose_edit_enabled: runtime.SENSOR_PURPOSE_EDIT_ENABLED === '1',
        history_source: runtime.SENSOR_HISTORY_SOURCE
      },
      container: docker.container
    };
    report.docker_mtu = {
      status: docker.networks.length && docker.networks.every(item => Number.isInteger(item.mtu) && item.mtu <= 1280) ? 'ok' : 'failed',
      networks: docker.networks
    };
  } catch { report.app.status = 'failed'; }

  const expectedSchema = options?.expected_schema || options?.runtime_schema;
  const observedRuntimeSchema = report.app.runtime?.runtime_schema;
  let targetSchema = null;
  if (observedRuntimeSchema !== undefined) {
    if (expectedSchema !== undefined && expectedSchema !== observedRuntimeSchema) {
      targetSchema = null;
    } else {
      targetSchema = observedRuntimeSchema;
    }
  } else if (expectedSchema !== undefined) {
    targetSchema = expectedSchema;
  }

  if (options?.authority_db) {
    if (!['v8', 'v9', 'v10'].includes(targetSchema)) {
      report.authority = { status: 'failed' };
    } else {
      try {
        const stat = deps.fs.lstatSync(options.authority_db);
        if (stat.isSymbolicLink() || !stat.isFile()) throw invalid('AUTHORITY_PATH_INVALID');
        const opener = targetSchema === 'v10'
          ? (deps.openAuthority || deps.openAuthorityV10)
          : targetSchema === 'v9'
            ? (deps.openAuthority || deps.openAuthorityV9)
            : (deps.openAuthority || deps.openAuthorityV8);
        const db = await opener({ dbPath: options.authority_db, Database: deps.Database, fs: deps.fs });
        try {
          report.authority = collectAuthority(db, deps.now(), options.freshness_seconds, targetSchema);
        } finally {
          try { db.close(); } catch { /* read-only snapshot cleanup */ }
        }
      } catch {
        report.authority = { status: 'failed' };
      }
    }
  }

  if (options?.pi_url) try {
    const response = await deps.requestJson(options.pi_url, options.timeout_ms, deps.transports);
    const pi = response?.status === 200 ? sanitizePi(response.body, deps.now(), options.freshness_seconds) : null;
    report.pi = pi || { status: 'unavailable' };
  } catch {
    report.pi = { status: 'unavailable' };
  }

  report.parity = classifyParity(report.authority.node_maps || null, report.pi.active_map || null);
  return finalize(report, options);
}

module.exports = { RUNTIME_KEYS, TABLES, parseArgs, collectDocker, requestJson, parseNodeMaps, classifyParity, collectAuthority, sanitizePi, finalize, audit };
