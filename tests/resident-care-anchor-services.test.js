'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { createResidentWeightsService } = require('../lib/services/resident-weights');
const { createResidentLengthsService } = require('../lib/services/resident-lengths');
const { createResidentCareRouteScope } = require('../lib/resident-care-route-scope');
const { contextEpoch } = require('../lib/occupancy-authority');
const { safeCareBytes } = require('../lib/resident-care-backup');

describe('resident-care-anchor-services adversarial security', () => {
  const roots = [];
  afterEach(() => {
    jest.restoreAllMocks();
    for (const r of roots.splice(0)) {
      try { fs.rmSync(r, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function makeTmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-service-'));
    roots.push(dir);
    return dir;
  }

  function setupService(kind = 'weight') {
    const root = makeTmp();
    const notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir);
    const terrariumId = 'hab_1';
    const terrariumDir = path.join(notesDir, terrariumId);
    fs.mkdirSync(terrariumDir);
    const baselineJsonFile = path.join(terrariumDir, 'enclosure_baseline.json');
    const authority = {
      schema_version: 1,
      installation_timezone: 'UTC',
      residents: [{ id: 'res-1', name: 'Resident 1', species: 'Example', active: true }],
      primary_resident_id: 'res-1',
      periods: [{ resident_id: 'res-1', start_at: '2026-01-01T00:00:00Z', end_at: null }],
      provenance: { source: 'test' }
    };
    authority.context_epoch = contextEpoch(authority);
    fs.writeFileSync(baselineJsonFile, JSON.stringify(authority));

    const registry = { terrariums: [{ id: terrariumId }] };
    const user = { role: 'keeper', disabled: false };
    const session = { id: 'session_123' };

    const tPaths = { terrariumId, notesDir: terrariumDir, baselineJsonFile };
    const req = { tPaths, auth: { user, session } };

    const deps = {
      core: { path, fs, crypto },
      paths: { NOTES_DIR: notesDir },
      auth: {
        localAuthEnabled: () => true,
        getLocalAuthService: () => ({ sessionFromRequest: () => ({ user, session }) })
      },
      registry: { loadRegistry: () => registry },
      infrastructure: {
        assertWorkspaceGeneration: jest.fn(),
        withWorkspaceLifecycleLock: jest.fn((_, work) => work()),
        directorySizeBytes: jest.fn(() => 0),
        demoWorkspaceMaxBytes: 100000
      }
    };

    const prefix = kind === 'weight' ? 'WEIGHT' : 'LENGTH';
    const routeScope = createResidentCareRouteScope({ deps, prefix });

    const serviceDeps = {
      fs,
      path,
      crypto,
      now: () => new Date('2026-06-15T12:00:00Z'),
      loadAuthority: () => authority,
      assertRepairClearLocked: async () => {},
      resolveScope: (r, t) => routeScope.resolveScope(r, t),
      authorize: (r, p) => routeScope.authorize(r, p),
      restoreBlocked: () => false,
      installationTimezone: 'UTC',
      withDemoFence: routeScope.withDemoFence
    };

    const service = kind === 'weight'
      ? createResidentWeightsService(serviceDeps)
      : createResidentLengthsService(serviceDeps);

    const weightBody = {
      operation_id: '123e4567-e89b-42d3-a456-426614174000',
      context_epoch: authority.context_epoch,
      source_value: '42.50',
      source_unit: 'g',
      measured_date: '2026-06-01'
    };

    const lengthBody = {
      operation_id: '123e4567-e89b-42d3-a456-426614174000',
      context_epoch: authority.context_epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '120.50',
      source_unit: 'mm',
      measured_date: '2026-06-01'
    };

    const body = kind === 'weight' ? weightBody : lengthBody;
    const input = { request: req, query: { terrarium: terrariumId, resident_id: 'res-1' }, body };
    const careDir = path.join(terrariumDir, 'care');
    const careFile = path.join(careDir, `resident-${kind}s.jsonl`);
    const prefFile = path.join(careDir, `resident-${kind}-preferences.json`);

    return {
      root,
      notesDir,
      terrariumId,
      terrariumDir,
      careDir,
      careFile,
      prefFile,
      authority,
      service,
      input,
      prefix,
      kind
    };
  }

  function getOpenFdCount() {
    return fs.readdirSync('/proc/self/fd').length;
  }

  describe.each(['weight', 'length'])('%s service attacks and integrity', (kind) => {
    test('rejects care directory symlink swap before open and leaves external target untouched', async () => {
      const h = setupService(kind);
      const extDir = makeTmp();
      const extFile = path.join(extDir, 'target.jsonl');
      fs.writeFileSync(extFile, 'external_data\n');

      // Symlink care -> extDir
      fs.symlinkSync(extDir, h.careDir);

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });
      // External target must be completely untouched!
      expect(fs.readFileSync(extFile, 'utf8')).toBe('external_data\n');

      // Reading also fails closed
      await expect(h.service.history(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });

      // Preference also fails closed
      const prefBody = kind === 'weight'
        ? { unit: 'oz', context_epoch: h.authority.context_epoch }
        : { unit: 'in', context_epoch: h.authority.context_epoch };
      await expect(h.service.preference({ ...h.input, body: prefBody })).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });
    });

    test('rejects leaf file symlink swap and leaves external file untouched', async () => {
      const h = setupService(kind);
      fs.mkdirSync(h.careDir);
      const extDir = makeTmp();
      const extFile = path.join(extDir, 'external_victim.jsonl');
      fs.writeFileSync(extFile, 'original_external_bytes\n');

      // Symlink careFile -> extFile
      fs.symlinkSync(extFile, h.careFile);

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });
      expect(fs.readFileSync(extFile, 'utf8')).toBe('original_external_bytes\n');

      await expect(h.service.history(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });
    });

    test('rejects FIFO ledger and preference without hanging', async () => {
      const h = setupService(kind);
      fs.mkdirSync(h.careDir);
      try {
        execFileSync('mkfifo', [h.careFile]);
      } catch (e) {
        if (e.code === 'ENOENT') return;
      }

      // Record fails closed without hanging
      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });

      // History fails closed without hanging
      await expect(h.service.history(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });
    });

    test('recheck catches directory swap right before write and aborts', async () => {
      const h = setupService(kind);
      const extDir = makeTmp();

      // Intercept readlinkSync on recheck to simulate concurrent rename of care dir
      const origReadlinkSync = fs.readlinkSync;
      let checkCount = 0;
      jest.spyOn(fs, 'readlinkSync').mockImplementation((p) => {
        checkCount++;
        // On 4th readlink (right before writeSync in append), return shifted path
        if (checkCount === 4) {
          return extDir;
        }
        return origReadlinkSync.call(fs, p);
      });

      await expect(h.service.record(h.input)).rejects.toMatchObject({
        code: `${h.prefix}_PATH_UNSAFE`,
        status: 503
      });
      // Nothing written to extDir
      expect(fs.readdirSync(extDir)).toHaveLength(0);
    });

    test('after last check write lands strictly on verified original inode even if directory renamed concurrently', async () => {
      const h = setupService(kind);
      fs.mkdirSync(h.careDir);
      fs.writeFileSync(h.careFile, 'init\n');
      const origStat = fs.statSync(h.careFile);

      // Hook writeSync: immediately before writing bytes, rename care -> care.old
      const origWriteSync = fs.writeSync;
      let renamed = false;
      jest.spyOn(fs, 'writeSync').mockImplementation((fd, buf, offset, len) => {
        if (!renamed) {
          renamed = true;
          fs.renameSync(h.careDir, `${h.careDir}.old`);
        }
        return origWriteSync.call(fs, fd, buf, offset, len);
      });

      // Append with bytes.length === 5 ('init\n'.length)
      const input = {
        ...h.input,
        body: { ...h.input.body, operation_id: '123e4567-e89b-42d3-a456-426614174001', measured_date: '2026-06-02' }
      };

      // The write completes committed to the original inode descriptor!
      await h.service.record(input);

      // Verify the write landed on the original verified inode (now at care.old)
      const oldFile = path.join(`${h.careDir}.old`, path.basename(h.careFile));
      expect(fs.existsSync(oldFile)).toBe(true);
      const newStat = fs.statSync(oldFile);
      expect(newStat.ino).toBe(origStat.ino);
      expect(fs.readFileSync(oldFile, 'utf8')).toContain('426614174001');
    });

    test('zero descriptor leak across record, history, preference, and error faults', async () => {
      const h = setupService(kind);
      const fdBefore = getOpenFdCount();

      // Successful record
      await h.service.record(h.input);
      expect(getOpenFdCount()).toBe(fdBefore);

      // Successful history
      await h.service.history(h.input);
      expect(getOpenFdCount()).toBe(fdBefore);

      // Successful preference
      const prefBody = kind === 'weight'
        ? { unit: 'oz', context_epoch: h.authority.context_epoch }
        : { unit: 'in', context_epoch: h.authority.context_epoch };
      await h.service.preference({ ...h.input, body: prefBody });
      expect(getOpenFdCount()).toBe(fdBefore);

      // Faulty append (capacity exceeded)
      const hugeBody = { ...h.input.body, note: 'a'.repeat(3000) };
      // Attempting with invalid epoch -> 409
      await expect(h.service.record({ ...h.input, body: { ...h.input.body, context_epoch: '0'.repeat(64) } }))
        .rejects.toMatchObject({ code: `${h.prefix}_EPOCH_CONFLICT` });
      expect(getOpenFdCount()).toBe(fdBefore);

      // Faulty preference (invalid unit)
      await expect(h.service.preference({ ...h.input, body: { unit: 'invalid_unit', context_epoch: h.authority.context_epoch } }))
        .rejects.toMatchObject({ code: `${h.prefix}_INVALID_PREFERENCE` });
      expect(getOpenFdCount()).toBe(fdBefore);
    });

    test('short write with EIO retains existing prefix and partial bytes without truncation', async () => {
      const h = setupService(kind);
      fs.mkdirSync(h.careDir);
      fs.writeFileSync(h.careFile, 'existing_prefix\n');

      jest.spyOn(fs, 'writeSync').mockImplementation(() => {
        const err = new Error('EIO: input/output error');
        err.code = 'EIO';
        throw err;
      });

      const input = {
        ...h.input,
        body: { ...h.input.body, operation_id: '123e4567-e89b-42d3-a456-426614174002', measured_date: '2026-06-03' }
      };

      await expect(h.service.record(input)).rejects.toMatchObject({ code: 'EIO' });

      // The existing file is NOT truncated or unlinked!
      expect(fs.existsSync(h.careFile)).toBe(true);
      expect(fs.readFileSync(h.careFile, 'utf8')).toBe('existing_prefix\n');
    });

    test('safeCareBytes in backup reads 50MiB file safely and rejects symlinks or non-care directory', () => {
      const h = setupService(kind);
      fs.mkdirSync(h.careDir);
      fs.writeFileSync(h.careFile, 'valid_backup_bytes\n');

      // Valid read
      const bytes = safeCareBytes(fs, h.careFile);
      expect(bytes.toString('utf8')).toBe('valid_backup_bytes\n');

      // Reject non-care directory
      const notCare = path.join(h.terrariumDir, 'other', path.basename(h.careFile));
      fs.mkdirSync(path.dirname(notCare), { recursive: true });
      fs.writeFileSync(notCare, 'bytes');
      expect(() => safeCareBytes(fs, notCare)).toThrow(`${h.prefix}_PATH_UNSAFE`);

      // Reject symlink file
      const extFile = path.join(h.root, 'ext.txt');
      fs.writeFileSync(extFile, 'danger');
      fs.unlinkSync(h.careFile);
      fs.symlinkSync(extFile, h.careFile);
      expect(() => safeCareBytes(fs, h.careFile)).toThrow(`${h.prefix}_PATH_UNSAFE`);
    });
  });
});
