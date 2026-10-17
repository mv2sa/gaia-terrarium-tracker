'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { stageSelectiveBackupDataset } = require('../lib/backup-selective-export');
const { snapshotBaselineFiles } = require('../lib/backup-export');

test.each([true, false])('selective staging checks each source stream and cleans aborted output: %s', async abort => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selective-abort-'));
  fs.chmodSync(root, 0o700);
  const notesDir = path.join(root, 'notes');
  const registry = { default_terrarium: 'custom-enclosure', terrariums: [{ id: 'custom-enclosure', has_camera: false, has_sensors: false }] };
  const reportDir = path.join(notesDir, 'custom-enclosure', 'reports');
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry), { mode: 0o600 });
  const bytes = Buffer.alloc(128 * 1024, 0x61);
  fs.writeFileSync(path.join(reportDir, 'daily.md'), bytes, { mode: 0o600 });
  const scratchDir = path.join(root, 'scratch');
  let checks = 0;
  const failure = Object.assign(new Error('cancelled'), { code: 'OPERATION_ABORTED' });
  try {
    const staged = stageSelectiveBackupDataset({
      notesDir, registry, scratchDir, selection: { terrariums: ['custom-enclosure'], categories: ['core', 'reports'] },
      ports: { snapshotBaselineFiles, check: () => { checks++; if (abort) throw failure; } }
    });
    if (abort) {
      await expect(staged).rejects.toBe(failure);
      expect(fs.existsSync(scratchDir)).toBe(false);
    } else {
      const dataset = await staged;
      const report = dataset.entries.find(entry => entry.name.endsWith('/reports/daily.md'));
      expect(fs.readFileSync(report.filePath)).toEqual(bytes);
      await dataset.cleanup();
    }
    expect(checks).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(reportDir, 'daily.md'))).toEqual(bytes);
  } finally { fs.rmSync(root, { recursive: true }); }
});
