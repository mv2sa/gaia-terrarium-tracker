'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { loginOwner, sha256Hex } = require('./http-client');

function listFilesRecursive(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const results = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile()) results.push(path.relative(rootDir, fullPath));
    }
  }
  walk(rootDir);
  return results;
}

function snapshotDirectoryHashes(rootDir) {
  return listFilesRecursive(rootDir).map(relPath => ({
    path: relPath,
    sha256: sha256Hex(fs.readFileSync(path.join(rootDir, relPath)))
  }));
}

async function verifyAuthAndRegistry({ baseUrl, sourceOwner, cleanOwner, terrariums }) {
  const cleanLogin = await loginOwner(baseUrl, cleanOwner);
  assert.equal(cleanLogin.status, 200, `Clean-host Owner login failed after restart: ${cleanLogin.rawText}`);
  const client = cleanLogin.client;

  const sourceLogin = await loginOwner(baseUrl, sourceOwner);
  assert.equal(sourceLogin.status, 401, 'Source Owner credentials must not transfer to clean host');

  const terrariumRes = await client.requestJson('GET', '/api/terrariums');
  assert.equal(terrariumRes.status, 200, `GET /api/terrariums failed: ${terrariumRes.rawText}`);
  assert.equal(terrariumRes.body.needs_setup, false);
  const restoredIds = (terrariumRes.body.terrariums || []).map(item => item.id).sort();
  assert.deepEqual(
    restoredIds,
    [terrariums.primaryId, terrariums.secondaryId, terrariums.referenceId].sort()
  );

  const unknownRes = await client.requestJson('GET', '/api/baseline?terrarium=unknown-terrarium-bw-c18');
  assert.ok(
    unknownRes.status === 400 || unknownRes.status === 404,
    `Unknown explicit terrarium must fail closed, got ${unknownRes.status}`
  );
  return client;
}

async function verifyBaselinesAndCare(client, fixture, seededCare) {
  const { primaryId, secondaryId } = fixture.terrariums;
  const residentId = fixture.activeResidentId;

  const primaryBaselineRes = await client.requestJson('GET', `/api/baseline?terrarium=${encodeURIComponent(primaryId)}`);
  assert.equal(primaryBaselineRes.status, 200, `GET /api/baseline failed: ${primaryBaselineRes.rawText}`);
  const baseline = primaryBaselineRes.body?.data || primaryBaselineRes.body?.baseline || primaryBaselineRes.body;
  assert.equal(baseline.context_epoch, fixture.primaryBaseline.context_epoch);
  assert.equal(baseline.primary_resident_id, residentId);
  assert.deepEqual(
    (baseline.residents || []).map(item => ({ id: item.id, active: item.active })),
    [
      { id: fixture.activeResidentId, active: true },
      { id: fixture.archivedResidentId, active: false }
    ]
  );
  assert.equal(Array.isArray(baseline.hardware_cards), true);
  assert.equal(baseline.hardware_cards.length, fixture.hardwareCards.length);
  assert.deepEqual(
    baseline.hardware_cards.map(card => ({ id: card.id, type: card.type, name: card.name })),
    fixture.hardwareCards.map(card => ({ id: card.id, type: card.type, name: card.name }))
  );
  assert.equal(baseline.hardware_cards[1].triggers[0].sensor_label, fixture.sensorLabels.primary);

  const secondaryRes = await client.requestJson('GET', `/api/baseline?terrarium=${encodeURIComponent(secondaryId)}`);
  assert.equal(secondaryRes.status, 200);
  const secondaryBaseline = secondaryRes.body?.data || secondaryRes.body?.baseline || secondaryRes.body;
  assert.equal(secondaryBaseline.primary_resident_id, 'res-slate');
  assert.ok(
    (secondaryBaseline.residents || []).some(item => item.id === 'res-slate' && item.active === true),
    'Secondary enclosure resident must restore accurately'
  );

  const notesRes = await client.requestJson(
    'GET',
    `/api/resident-notes?terrarium=${encodeURIComponent(primaryId)}&resident_id=${encodeURIComponent(residentId)}`
  );
  assert.equal(notesRes.status, 200, `GET /api/resident-notes failed: ${notesRes.rawText}`);
  assert.ok(
    (notesRes.body.items || []).some(item => item.note_id === seededCare.noteId && item.note === seededCare.noteText),
    'Restored resident note missing from GET /api/resident-notes'
  );

  const weightsRes = await client.requestJson(
    'GET',
    `/api/resident-weights?terrarium=${encodeURIComponent(primaryId)}&resident_id=${encodeURIComponent(residentId)}`
  );
  assert.equal(weightsRes.status, 200, `GET /api/resident-weights failed: ${weightsRes.rawText}`);
  assert.ok(
    (weightsRes.body.items || []).some(
      item => item.record_id === seededCare.weightRecord.record_id && item.grams === seededCare.weightRecord.grams
    ),
    'Restored resident weight record missing from GET /api/resident-weights'
  );

  const lengthsRes = await client.requestJson(
    'GET',
    `/api/resident-lengths?terrarium=${encodeURIComponent(primaryId)}&resident_id=${encodeURIComponent(residentId)}&series=svl`
  );
  assert.equal(lengthsRes.status, 200, `GET /api/resident-lengths failed: ${lengthsRes.rawText}`);
  assert.ok(
    (lengthsRes.body.items || []).some(
      item => item.record_id === seededCare.lengthRecord.record_id && item.millimetres === seededCare.lengthRecord.millimetres
    ),
    'Restored resident length record missing from GET /api/resident-lengths'
  );
}

async function fetchReadOnlyReport(client, primaryId) {
  const url = `/api/reports?terrarium=${encodeURIComponent(primaryId)}&startDate=2026-10-15&endDate=2026-10-16`;
  let lastRes = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    lastRes = await client.requestJson('GET', url);
    if (lastRes.status === 200) return lastRes;
    const retryable = lastRes.status === 503 ||
      (lastRes.status === 500 && lastRes.body?.code === 'REPORT_GENERATION_FAILED');
    if (!retryable) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return lastRes;
}

async function verifyObservationsMediaAndReports(client, cleanEnv, fixture, seededCare, applyBody) {
  const { primaryId } = fixture.terrariums;

  const obsPath = path.join(cleanEnv.NOTES_DIR, fixture.observationRelPath);
  const restoredObsBytes = fs.readFileSync(obsPath);
  assert.equal(
    Buffer.compare(restoredObsBytes, seededCare.expectedRestoredObservationBytes),
    0,
    'Restored observations JSONL did not match exact byte/line fidelity expectation'
  );
  assert.equal(restoredObsBytes.includes(fixture.pendingCandidateLine), false, 'Pending candidate row must stay excluded');

  const obsApiRes = await client.requestJson(
    'GET',
    `/api/observations?terrarium=${encodeURIComponent(primaryId)}&date=2026-10-15`
  );
  assert.equal(obsApiRes.status, 200, `GET /api/observations failed: ${obsApiRes.rawText}`);
  assert.ok(Array.isArray(obsApiRes.body) && obsApiRes.body.length >= 1);
  assert.ok(
    obsApiRes.body.some(row => row.type === 'caretaker_note' && row.note === 'Synthetic misting nozzle check'),
    'Restored caretaker note missing from GET /api/observations'
  );
  assert.equal(
    obsApiRes.body.some(row => row.type === 'camera_frame'),
    false,
    'Clean host must not fabricate external camera frames in GET /api/observations'
  );

  const restoredPhoto = fs.readFileSync(path.join(cleanEnv.NOTES_DIR, fixture.uploadPhotoRelPath));
  assert.equal(Buffer.compare(restoredPhoto, fixture.uploadPhotoBytes), 0, 'Uploaded photo bytes must restore verbatim');
  const uploadsRes = await client.requestJson('GET', `/api/uploads?terrarium=${encodeURIComponent(primaryId)}`);
  assert.equal(uploadsRes.status, 200, `GET /api/uploads failed: ${uploadsRes.rawText}`);
  assert.ok(Array.isArray(uploadsRes.body), 'GET /api/uploads must return an array');
  const uploadedItem = uploadsRes.body.find(item => item.filename === fixture.uploadPhotoFilename);
  assert.ok(uploadedItem && typeof uploadedItem.url === 'string', 'Restored upload missing from GET /api/uploads');
  const servedPhoto = await client.requestBuffer('GET', uploadedItem.url);
  assert.equal(servedPhoto.status, 200, `GET ${uploadedItem.url} failed (${servedPhoto.status})`);
  assert.equal(Buffer.compare(servedPhoto.buffer, fixture.uploadPhotoBytes), 0, 'Served uploaded photo bytes mismatch');
  assert.equal(applyBody.restore_audit?.uploaded_image_count, 1);
  assert.deepEqual(listFilesRecursive(cleanEnv.TIMELAPSE_DIR), [], 'Clean host must not fabricate raw camera frames');

  const restoredHistReport = fs.readFileSync(path.join(cleanEnv.NOTES_DIR, fixture.historicalReportRelPath));
  assert.equal(Buffer.compare(restoredHistReport, fixture.historicalReportBytes), 0);

  const reportRes = await fetchReadOnlyReport(client, primaryId);
  assert.equal(reportRes.status, 200, `Read-only GET /api/reports failed without Pi: ${reportRes.rawText}`);
  assert.equal(typeof reportRes.body?.markdown, 'string');
  assert.ok(reportRes.body.markdown.length > 50, 'Generated report markdown should be populated');
  assert.equal(
    fs.existsSync(path.join(cleanEnv.NOTES_DIR, primaryId, '.keeper-reports', 'latest.json')),
    false,
    'Read-only GET /api/reports must not write derived .keeper-reports/latest.json snapshot'
  );
}

async function verifySensorsAndDormantAuthority(client, cleanEnv, fixture, applyBody) {
  const { primaryId, secondaryId, referenceId } = fixture.terrariums;

  const historyRes = await client.requestJson(
    'GET',
    `/api/sensors/history?terrarium=${encodeURIComponent(primaryId)}&date=2026-10-15`
  );
  assert.equal(historyRes.status, 200, `GET /api/sensors/history failed: ${historyRes.rawText}`);
  assert.ok(Array.isArray(historyRes.body) && historyRes.body.length >= 2);
  assert.ok(historyRes.body.every(row => row.label === fixture.sensorLabels.primary));

  const secondaryHistoryRes = await client.requestJson(
    'GET',
    `/api/sensors/history?terrarium=${encodeURIComponent(secondaryId)}&date=2026-10-15`
  );
  assert.equal(secondaryHistoryRes.status, 200, `GET /api/sensors/history (secondary) failed: ${secondaryHistoryRes.rawText}`);
  assert.ok(Array.isArray(secondaryHistoryRes.body) && secondaryHistoryRes.body.length >= 2);
  assert.ok(secondaryHistoryRes.body.every(row => row.label === fixture.sensorLabels.secondary));

  const refHistoryRes = await client.requestJson(
    'GET',
    `/api/sensors/history?terrarium=${encodeURIComponent(referenceId)}&date=2026-10-15`
  );
  assert.equal(refHistoryRes.status, 200, `GET /api/sensors/history (reference) failed: ${refHistoryRes.rawText}`);
  assert.ok(Array.isArray(refHistoryRes.body) && refHistoryRes.body.length >= 2);
  assert.ok(refHistoryRes.body.every(row => row.label === fixture.sensorLabels.reference));

  const trendsRes = await client.requestJson(
    'GET',
    `/api/sensor-trends?terrarium=${encodeURIComponent(primaryId)}&range=7d&end=2026-10-16`
  );
  assert.equal(trendsRes.status, 200, `GET /api/sensor-trends failed without Pi: ${trendsRes.rawText}`);
  assert.equal(trendsRes.body?.metadata?.source_policy, 'restored_sensor_cache');
  assert.equal(trendsRes.body?.metadata?.live_pi_unavailable, true);
  assert.equal(trendsRes.body?.metadata?.cache_available, true);

  assert.equal(
    fs.existsSync(path.join(cleanEnv.SENSOR_AUTHORITY_DIR, 'sensor-authority.db')),
    false,
    'Live sensor authority must remain dormant and uncreated on clean host'
  );

  const recoveryId = applyBody.sensor_authority?.recovery_id || applyBody.sensorAuthority?.recovery_id;
  assert.ok(typeof recoveryId === 'string' && recoveryId.length > 0, 'Restored DLA recovery_id must be reported');
  const dlaPath = path.join(cleanEnv.SENSOR_RECOVERY_ROOT, recoveryId, 'dla.sqlite');
  assert.equal(fs.existsSync(dlaPath), true, `Expected dormant DLA sqlite at ${dlaPath}`);

  const db = new Database(dlaPath, { readonly: true, fileMustExist: true });
  try {
    const calRows = db.prepare(
      'SELECT terrarium_id, label, payload_json FROM sensor_calibration_revisions ORDER BY terrarium_id, label'
    ).all();
    assert.equal(calRows.length, 3);
    const primaryCal = calRows.find(r => r.terrarium_id === primaryId && r.label === fixture.sensorLabels.primary);
    assert.ok(primaryCal, 'Primary calibration revision keyed by (terrarium, label) missing in dormant DLA');
    assert.deepEqual(JSON.parse(primaryCal.payload_json), { temp_offset_c: -0.25, humidity_offset_pct: 1.5 });

    const eventRows = db.prepare(
      'SELECT terrarium_id, label, calibrated_value FROM sensor_events ORDER BY terrarium_id, label'
    ).all();
    const eventValues = Array.from(eventRows, r => ({
      key: `${r.terrarium_id}:${r.label}`,
      calibrated_value: r.calibrated_value
    })).sort((a, b) => a.key.localeCompare(b.key));
    assert.deepEqual(
      eventValues,
      [
        { key: `${primaryId}:${fixture.sensorLabels.primary}`, calibrated_value: 24.75 },
        { key: `${secondaryId}:${fixture.sensorLabels.secondary}`, calibrated_value: 27.5 },
        { key: `${referenceId}:${fixture.sensorLabels.reference}`, calibrated_value: 21.8 }
      ].sort((a, b) => a.key.localeCompare(b.key))
    );
    const credTables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='sensor_node_credentials'"
    ).all();
    assert.equal(credTables.length, 0, 'Dormant DLA projection must exclude machine-credential tables');
  } finally {
    db.close();
  }
  return { recoveryId };
}

function verifyExcludedSecretsAbsent(cleanEnv, fixture, sourceRoot, authProof, excludedCheckedOnSource) {
  assert.equal(fs.existsSync(sourceRoot), false, 'Source instance directory must remain destroyed');
  for (const relPath of excludedCheckedOnSource) {
    assert.equal(
      fs.existsSync(path.join(cleanEnv.NOTES_DIR, relPath)),
      false,
      `Excluded source path must not transfer to clean host: ${relPath}`
    );
  }
  const cleanSetupTokenHash = sha256Hex(fs.readFileSync(path.join(cleanEnv.NOTES_DIR, 'setup-token.txt')));
  const cleanLocalAuthHash = sha256Hex(fs.readFileSync(path.join(cleanEnv.NOTES_DIR, 'auth', 'local-auth.json')));
  assert.equal(
    cleanSetupTokenHash,
    authProof.cleanSetupTokenSha256Before,
    'Clean-host setup-token.txt must not be overwritten during restore'
  );
  assert.notEqual(
    cleanSetupTokenHash,
    authProof.sourceSetupTokenSha256,
    'Source setup-token.txt must not transfer to clean host'
  );
  assert.notEqual(
    cleanLocalAuthHash,
    authProof.sourceLocalAuthSha256,
    'Source auth/local-auth.json must not transfer to clean host'
  );
  for (const relPath of listFilesRecursive(cleanEnv.NOTES_DIR)) {
    if (relPath === 'setup-token.txt' || relPath === path.join('auth', 'local-auth.json')) continue;
    const raw = fs.readFileSync(path.join(cleanEnv.NOTES_DIR, relPath));
    for (const canary of fixture.sourceCanaryStrings) {
      assert.equal(
        raw.includes(canary),
        false,
        `Source-only canary "${canary}" leaked into clean host file ${relPath}`
      );
    }
  }
}

async function verifyRestoredInstallation({
  baseUrl,
  cleanEnv,
  sourceRoot,
  sourceOwner,
  cleanOwner,
  fixture,
  seededCare,
  applyBody,
  authProof,
  excludedCheckedOnSource
}) {
  const client = await verifyAuthAndRegistry({
    baseUrl,
    sourceOwner,
    cleanOwner,
    terrariums: fixture.terrariums
  });
  await verifyBaselinesAndCare(client, fixture, seededCare);
  await verifyObservationsMediaAndReports(client, cleanEnv, fixture, seededCare, applyBody);
  const sensorEvidence = await verifySensorsAndDormantAuthority(client, cleanEnv, fixture, applyBody);
  verifyExcludedSecretsAbsent(cleanEnv, fixture, sourceRoot, authProof, excludedCheckedOnSource);
  return {
    verifiedTerrariums: [fixture.terrariums.primaryId, fixture.terrariums.secondaryId, fixture.terrariums.referenceId],
    dormantDlaRecoveryId: sensorEvidence.recoveryId,
    excludedPathsVerifiedAbsent: excludedCheckedOnSource.length,
    setupTokenIsolated: true,
    canaryScanClean: true
  };
}

module.exports = {
  listFilesRecursive,
  snapshotDirectoryHashes,
  verifyRestoredInstallation
};
