'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const { createCareScope } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { createLengthService, generateInitialLengthLedger, lengthLedgerPath } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');

describe('BW-C20 Stage A native length append fixture', () => {
  let scratchRoot;
  let files;
  let service;
  let events;
  let ledgerPath;
  let epoch;
  const terrariumId = 'length-stage-a';
  const fixedNow = () => new Date('2026-10-11T12:00:00.000Z');
  const opId = value => `123e4567-e89b-42d3-a456-${String(value).padStart(12, '0')}`;

  function event(operationId, fields = {}) {
    return {
      operation_id: opId(operationId),
      context_epoch: epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '120.50',
      source_unit: 'mm',
      measured_date: '2026-10-02',
      ...fields
    };
  }

  function request(body, { residentId = files.residentActive, corrects = null } = {}) {
    return {
      request: Object.freeze({ fixture: 'generated-pilot' }),
      query: { terrarium: terrariumId, resident_id: residentId },
      body,
      recordId: corrects
    };
  }

  beforeEach(async () => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-length-native-'));
    fs.chmodSync(scratchRoot, 0o700);
    files = createPilotFileFixture({
      root: path.join(scratchRoot, 'files'),
      terrariumId,
      historyRows: 0,
      careEnabled: false
    });
    const baselinePath = path.join(files.roots.N, terrariumId, 'enclosure_baseline.json');
    const baselineFile = path.join(files.roots.N, terrariumId, 'enclosure_baseline.txt');
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    for (const resident of baseline.residents) {
      resident.name = resident.id === files.residentArchived ? 'Former native length resident' : 'Native length resident';
      resident.species = 'Example';
    }
    baseline.context_epoch = contextEpoch(baseline);
    fs.writeFileSync(baselinePath, `${JSON.stringify(baseline)}\n`, { mode: 0o600 });
    await createResidentLifecycleService({
      fs,
      now: fixedNow,
      generateBaselineMarkdown: authority => `# ${authority.primary_resident_id || 'none'}\n`,
      syncRegistryPrimaryResident: () => {}
    }).operate({
      tPaths: {
        terrariumId, baselineJsonFile: baselinePath, baselineFile,
        restoreStagingDir: path.join(path.dirname(files.roots.N), 'backup-restore-staging')
      },
      operation: 'reactivate',
      body: {
        operation_id: opId(800), expected_context_epoch: baseline.context_epoch,
        resident_id: files.residentArchived, arrival_date: '2020-01-01'
      }
    });
    epoch = JSON.parse(fs.readFileSync(baselinePath, 'utf8')).context_epoch;
    files.registry.contexts[terrariumId] = epoch;
    events = [
      event(801),
      event(802, {
        measurement_type: 'total', measurement_label: null,
        source_value: '5.25', source_unit: 'cm'
      }),
      event(803, {
        measurement_type: 'other', measurement_label: 'Tail',
        source_value: '1.25', source_unit: 'in', measured_date: '2026-10-03'
      })
    ];
    ledgerPath = lengthLedgerPath({ roots: files.roots, terrariumId });
    const initial = await generateInitialLengthLedger({
      roots: files.roots, terrariumId, residentId: files.residentActive, events, now: fixedNow
    });
    expect(fs.readFileSync(ledgerPath).equals(initial)).toBe(true);
    const scope = createCareScope({ roots: files.roots, terrariumId });
    service = createLengthService({ fs, scope, now: fixedNow });
  });

  afterEach(() => {
    files?.cleanup();
    if (scratchRoot && fs.existsSync(scratchRoot)) fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  test('initial records are written by the real native service with version 1, decimal units, and generated actor', async () => {
    const raw = fs.readFileSync(ledgerPath);
    const rows = raw.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.version)).toEqual([1, 1, 1]);
    expect(rows.map(row => row.type)).toEqual(['resident_length', 'resident_length', 'resident_length']);
    expect(rows.map(row => row.measurement_type)).toEqual(['svl', 'total', 'other']);
    expect(rows.map(row => row.measurement_label)).toEqual([null, null, 'Tail']);
    expect(rows.map(row => row.source_unit)).toEqual(['mm', 'cm', 'in']);
    expect(rows.map(row => row.millimetres)).toEqual(['120.5', '52.5', '31.75']);
    expect(rows.every(row => row.actor.kind === 'local' && row.actor.label === 'generated-pilot')).toBe(true);
    expect(rows.every(row => row.context_epoch === epoch)).toBe(true);
    expect(fs.lstatSync(ledgerPath).nlink).toBe(1);
    expect(fs.statSync(ledgerPath).mode & 0o777).toBe(0o600);
  });

  test('correction can change series; exact replay is stable and changed UUID request conflicts without rewriting', async () => {
    const initial = fs.readFileSync(ledgerPath);
    const correctionBody = event(804, {
      measurement_type: 'other', measurement_label: 'Tail',
      source_value: '2.50', source_unit: 'cm', note: 'Native series-changing correction'
    });
    const correction = await service.record(request(correctionBody, { corrects: opId(801) }));
    expect(correction.replayed).toBe(false);
    expect(correction.record.corrects).toBe(opId(801));
    expect(correction.record.series_key).toBe('other:Tail');

    const afterCorrection = fs.readFileSync(ledgerPath);
    expect(afterCorrection.subarray(0, initial.length).equals(initial)).toBe(true);
    const replay = await service.record(request(correctionBody, { corrects: opId(801) }));
    expect(replay.replayed).toBe(true);
    expect(fs.readFileSync(ledgerPath).equals(afterCorrection)).toBe(true);

    await expect(service.record(request({ ...correctionBody, source_value: '2.75' }, { corrects: opId(801) })))
      .rejects.toMatchObject({ code: 'LENGTH_OPERATION_CONFLICT' });
    await expect(service.record(request(event(805), { corrects: opId(801) })))
      .rejects.toMatchObject({ code: 'LENGTH_CORRECTION_CONFLICT' });
    expect(fs.readFileSync(ledgerPath).equals(afterCorrection)).toBe(true);
  });

  test('amendment of the current leaf preserves the raw prefix and replayed superseded operation identity', async () => {
    const original = fs.readFileSync(ledgerPath);
    const first = event(806, { source_value: '2.5', source_unit: 'cm', measurement_type: 'other', measurement_label: 'Amended' });
    await service.record(request(first, { corrects: opId(801) }));
    const second = event(807, { source_value: '3.0', source_unit: 'cm', measurement_type: 'other', measurement_label: 'Amended' });
    const amendment = await service.record(request(second, { corrects: opId(806) }));
    expect(amendment.record.corrects).toBe(opId(806));
    const after = fs.readFileSync(ledgerPath);
    expect(after.subarray(0, original.length).equals(original)).toBe(true);
    expect((await service.record(request(first, { corrects: opId(801) }))).replayed).toBe(true);
    expect(fs.readFileSync(ledgerPath).equals(after)).toBe(true);
  });

  test('same-series same-date conflicts refuse while other series and archived residency stay distinct', async () => {
    const sameDateTotal = event(808, { measurement_type: 'total', measurement_label: null });
    await expect(service.record(request(sameDateTotal))).rejects.toMatchObject({ code: 'LENGTH_DATE_CONFLICT' });

    const sameDateOther = event(809, {
      measurement_type: 'other', measurement_label: 'Alpha', source_value: '2.0', source_unit: 'cm'
    });
    const result = await service.record(request(sameDateOther));
    expect(result.replayed).toBe(false);
    await expect(service.record(request(event(810, {
      measurement_type: 'other', measurement_label: 'Alpha', source_value: '2.1', source_unit: 'cm'
    }))))
      .rejects.toMatchObject({ code: 'LENGTH_DATE_CONFLICT' });

    const otherResident = await service.record(request(event(811, {
      measurement_type: 'svl', measurement_label: null, measured_date: '2026-10-02'
    }), {
      residentId: files.residentArchived
    }));
    expect(otherResident.record.resident_id).toBe(files.residentArchived);
  });

  test('native label, future-date, and residency guards refuse without source mutation', async () => {
    const before = fs.readFileSync(ledgerPath);
    await expect(service.record(request(event(812, {
      measurement_type: 'other', measurement_label: 'tail', measured_date: '2026-10-04'
    })))).rejects.toMatchObject({ code: 'LENGTH_LABEL_CONFLICT' });
    await expect(service.record(request(event(813, { measured_date: '2026-10-12' }))))
      .rejects.toMatchObject({ code: 'LENGTH_FUTURE_DATE' });
    await expect(service.record(request(event(817, { measurement_type: 'length' }))))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_TYPE' });
    await expect(service.record(request(event(814, { measured_date: '2019-12-31' }), {
      residentId: files.residentArchived
    }))).rejects.toMatchObject({ code: 'LENGTH_OUTSIDE_RESIDENCY' });
    expect(fs.readFileSync(ledgerPath).equals(before)).toBe(true);
  });

  test('real restore-lock and held-baseline refusals preserve native source bytes', async () => {
    const before = fs.readFileSync(ledgerPath);
    const restoreDir = path.join(path.dirname(files.roots.N), 'backup-restore-staging');
    fs.mkdirSync(restoreDir, { recursive: true, mode: 0o700 });
    const restoreLock = path.join(restoreDir, 'restore.lock');
    fs.writeFileSync(restoreLock, JSON.stringify({ jobId: 'length-restore-fixture' }), { mode: 0o600 });
    await expect(service.record(request(event(815, { measured_date: '2026-10-04' }))))
      .rejects.toMatchObject({ code: 'LENGTH_RESTORE_BLOCKED' });
    expect(fs.readFileSync(ledgerPath).equals(before)).toBe(true);
    fs.unlinkSync(restoreLock);

    const baselineLock = `${path.join(files.roots.N, terrariumId, 'enclosure_baseline.json')}.mutation-lock`;
    let release;
    let acquired;
    const gotLock = new Promise(resolve => { acquired = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const holder = withFileMutationLock(baselineLock, async () => { acquired(); await held; }, { fsImpl: fs });
    await gotLock;
    await expect(service.record(request(event(816, { measured_date: '2026-10-04' }))))
      .rejects.toMatchObject({ code: 'LENGTH_LOCK_BUSY' });
    expect(fs.readFileSync(ledgerPath).equals(before)).toBe(true);
    release();
    await holder;
  });
});
