'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { operationalDataPathReason, createSourceOwnershipDiagnostic } = require('../lib/source-ownership');
const { includeNotesRelativePath, walkFiles } = require('../lib/backup-export');
const { classifyNotesPath } = require('../lib/backup-v2-categories');
const { assertRestoreManifestPathAllowed } = require('../lib/restore-preview');
const { createDiagnosticsBundle } = require('../lib/diagnostics-bundle');

test('latest report subtree is excluded from source audit, Backup v1/v2 exports, and restore admission', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-report-exclusion-'));
  try {
    const notesDir = path.join(root, 'notes');
    const reportDir = path.join(notesDir, 'primary', '.keeper-reports');
    fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(reportDir, 'latest.json'), '{"private":"derived"}', { mode: 0o600 });
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({ terrariums: [{ id: 'primary' }] }));

    expect(operationalDataPathReason('primary/.keeper-reports/latest.json')).toBe('derived-report');
    expect(includeNotesRelativePath('primary/.keeper-reports/latest.json', { terrariums: [{ id: 'primary' }] })).toBe(false);
    const excluded = [];
    const files = walkFiles(notesDir, { registry: { terrariums: [{ id: 'primary' }] }, excludedRoots: excluded });
    expect(files.map(file => file.relativePath)).not.toContain('primary/.keeper-reports/latest.json');
    expect(excluded).toContainEqual({ root: 'primary/.keeper-reports/', reason: 'derived-report' });

    expect(classifyNotesPath('primary/.keeper-reports/latest.json', {
      registry: { terrariums: [{ id: 'primary' }] }, selectedIds: ['primary']
    })).toMatchObject({ kind: 'excluded', reason: 'derived-report', itemize: false });
    expect(() => assertRestoreManifestPathAllowed('notes/primary/.keeper-reports/latest.json', {
      version: 1, terrariums: [{ id: 'primary' }]
    })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));

    const diagnostic = createSourceOwnershipDiagnostic({ fs, path }).auditNotesRoot(notesDir);
    expect(diagnostic.findings.executable_source).not.toContain('primary/.keeper-reports/latest.json');
    const bundle = await createDiagnosticsBundle({ setupSnapshot: {}, recentLogs: 'no report content' });
    expect(bundle.manifest.files).toEqual(['setup-checks.json', 'summary.json', 'logs/recent-redacted.log']);
    expect(JSON.stringify(bundle.manifest)).not.toContain('.keeper-reports');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
