'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseCameraFrameFilename,
  cameraPrefixMatchesBasename,
  cameraOwnersFromRegistry
} = require('../lib/camera-filename');

const ROOT_DIR = path.join(__dirname, '..');

function runPythonJson(snippet, payload) {
  const stdout = execFileSync(
    'python3',
    ['-I', '-S', '-B', '-c', snippet],
    {
      cwd: ROOT_DIR,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', PYTHONPATH: ROOT_DIR },
      timeout: 30000
    }
  );
  return JSON.parse(stdout);
}

describe('BW-C13 raw_camera_backup contract parity', () => {
  test('parse_camera_frame_filename matches lib/camera-filename.js across edge vectors', () => {
    const filenames = [
      'canopy_20260705123000.jpg',
      'Cam Room_20250601000001.jpg',
      'north-wing.20240229235959.JPEG',
      'enclosure 2-20230229120000.jpg',
      'cam_20261301000000.jpg',
      'cam_20260431120000.jpg',
      'cam_20260705240000.jpg',
      'cam_20260705126000.jpg',
      'cam_20260705120060.jpg',
      'uploaded_20260705123000.jpg',
      'UPLOADED-20260705123000.jpeg',
      'uploaded 20260705123000.jpg',
      'uploaded.20260705123000.jpg',
      'uploaded20260705123000.jpg',
      'uploadedcam_20260705123000.jpg',
      '20260705123000.jpg',
      'cam_2026070512300.jpg',
      'cam_20260705123000.png',
      'cam_20260705123000.mp4',
      'cam_\u0662\u0660\u0662\u0666\u0660\u0667\u0660\u0665\u0661\u0662\u0663\u0660\u0660\u0660.jpg',
      'uploaded\u008520260705123000.jpg',
      'uploaded\u00a020260705123000.jpg',
      'cam\u2028_20260705123000.jpg',
      'cam\u2029_20260705123000.jpg',
      `${'longprefix_'.repeat(12)}20260705123000.jpg`,
      'notes.txt',
      ''
    ];

    const pyResults = runPythonJson(
      'import json, sys; sys.path.insert(0, "."); '
      + 'from raw_camera_backup.camera_contract import parse_camera_frame_filename; '
      + 'names = json.loads(sys.stdin.read()); '
      + 'print(json.dumps([parse_camera_frame_filename(n) for n in names]))',
      filenames
    );

    const jsResults = filenames.map(name => parseCameraFrameFilename(name));
    expect(pyResults).toEqual(jsResults);
  });

  test('match_camera_prefix matches cameraPrefixMatchesBasename', () => {
    const pairs = [
      ['canopy_', 'canopy'],
      ['CANOPY-east_', 'canopy'],
      ['canopy east_', 'canopy'],
      ['canopy.1_', 'canopy'],
      ['canopy', 'canopy'],
      ['canopy2_', 'canopy'],
      ['other_', 'canopy'],
      ['canopy_', ''],
      ['canopy\u0085x_', 'canopy'],
      ['canopy\u00a0x_', 'canopy'],
      ['Cam Room_', '  cam room  ']
    ];

    const pyResults = runPythonJson(
      'import json, sys; sys.path.insert(0, "."); '
      + 'from raw_camera_backup.camera_contract import match_camera_prefix; '
      + 'pairs = json.loads(sys.stdin.read()); '
      + 'print(json.dumps([match_camera_prefix(a, b) for a, b in pairs]))',
      pairs
    );

    const jsResults = pairs.map(([base, prefix]) => cameraPrefixMatchesBasename(base, prefix));
    expect(pyResults).toEqual(jsResults);
  });

  test('project_camera_registry matches cameraOwnersFromRegistry without leaking extra fields', () => {
    const registry = {
      terrariums: [
        { id: 'zeta', camera_prefix: '  Cam Z ', has_camera: true, notes: 'private', secret: 'drop' },
        { id: 'bom-trim', camera_prefix: '\ufeffCamB\ufeff', has_camera: true },
        { id: 'nel-keep', camera_prefix: '\u0085CamN\u0085', has_camera: true },
        { id: '\ufeff', camera_prefix: 'drop-empty-id', has_camera: true },
        { id: 'alpha', has_camera: true },
        { id: 'disabled-no-prefix', has_camera: false },
        { id: 'disabled-with-prefix', has_camera: false, camera_prefix: 'east' },
        { id: 'room-ref', role: 'reference', camera_prefix: 'ref' },
        { id: 'demo', camera_prefix: 'demo' },
        { id: 'demo-2', camera_prefix: 'demo2' }
      ]
    };

    const pyOwners = runPythonJson(
      'import json, sys; sys.path.insert(0, "."); '
      + 'from raw_camera_backup.camera_contract import project_camera_registry; '
      + 'print(json.dumps(project_camera_registry(json.loads(sys.stdin.read()))))',
      registry
    );

    const jsOwners = cameraOwnersFromRegistry(registry)
      .map(item => ({ id: item.id, camera_prefix: item.cameraPrefix }))
      .sort((a, b) => a.id.localeCompare(b.id));

    expect(pyOwners).toEqual(jsOwners);
  });

  test('raw_camera_backup Python unittest suite passes cleanly under isolated stdlib Python', () => {
    const output = execFileSync(
      'python3',
      ['-I', '-S', '-B', '-m', 'unittest', 'discover', '-s', 'raw_camera_backup/tests', '-t', '.', '-v'],
      {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: process.env.TMPDIR || '/tmp' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000
      }
    );
    expect(typeof output).toBe('string');
  });

  test('BW-C14 CLI scratch restore, dry-run conflict preview, and confirmed merge contract', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c14-contract-'));
    try {
      const source = path.join(tmpRoot, 'source');
      const dest = path.join(tmpRoot, 'dest');
      const scratch = path.join(tmpRoot, 'scratch');
      const target = path.join(tmpRoot, 'target');
      fs.mkdirSync(source, { mode: 0o700 });
      fs.mkdirSync(dest, { mode: 0o700 });
      fs.mkdirSync(scratch, { mode: 0o700 });
      fs.mkdirSync(target, { mode: 0o755 });
      fs.chmodSync(target, 0o755);

      const frameA = '2026/07/05/canopy_20260705123000.jpg';
      const frameB = '2026/07/05/canopy_20260705123100.jpg';
      fs.mkdirSync(path.join(source, '2026', '07', '05'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(source, frameA), Buffer.from('jpeg-frame-a'));
      fs.writeFileSync(path.join(source, frameB), Buffer.from('jpeg-frame-b'));

      const runCli = (args, expectFail = false) => {
        const cliArgs = ['-I', '-S', '-B', '-c',
          'import sys; sys.path.insert(0, "."); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
          ...args];
        try {
          const stdout = execFileSync('python3', cliArgs, {
            cwd: ROOT_DIR,
            encoding: 'utf8',
            env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: process.env.TMPDIR || '/tmp' },
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 30000
          });
          expect(expectFail).toBe(false);
          return JSON.parse(stdout);
        } catch (err) {
          expect(expectFail).toBe(true);
          expect(err.status).toBe(1);
          return JSON.parse(String(err.stderr || ''));
        }
      };

      const backedUp = runCli(['backup', '--source-dir', source, '--dest', dest,
        '--min-free-bytes', '0', '--min-free-inodes', '0']);
      expect(backedUp.ok).toBe(true);

      const staged = runCli(['restore-stage', '--dest', dest, '--scratch', scratch,
        '--min-free-bytes', '0', '--min-free-inodes', '0']);
      expect(staged.ok).toBe(true);
      expect(staged.hashes_verified).toBe(true);
      expect(staged.disjoint_inodes_verified).toBe(true);
      expect(staged.nlink_one_verified).toBe(true);

      // Conflict in target fails closed without overwriting existing bytes.
      fs.mkdirSync(path.join(target, '2026', '07', '05'), { recursive: true, mode: 0o755 });
      fs.chmodSync(path.join(target, '2026'), 0o755);
      fs.chmodSync(path.join(target, '2026', '07'), 0o755);
      fs.chmodSync(path.join(target, '2026', '07', '05'), 0o755);
      const conflictPath = path.join(target, frameA);
      fs.writeFileSync(conflictPath, Buffer.from('existing-conflict'));

      const conflictPreview = runCli(['merge-preview', '--scratch', scratch, '--target', target]);
      expect(conflictPreview.can_apply).toBe(false);
      expect(conflictPreview.summary.conflict_count).toBe(1);
      expect(conflictPreview.summary.to_add_count).toBe(1);

      const refused = runCli(['merge-apply', '--scratch', scratch, '--target', target,
        '--confirm-plan', conflictPreview.plan_sha256,
        '--min-free-bytes', '0', '--min-free-inodes', '0'], true);
      expect(refused).toEqual({ ok: false, code: 'MERGE_CONFLICTS' });
      expect(fs.readFileSync(conflictPath, 'utf8')).toBe('existing-conflict');
      expect(fs.existsSync(path.join(target, frameB))).toBe(false);

      // Resolving conflict to exact match allows confirmed non-destructive merge of frameB only.
      fs.writeFileSync(conflictPath, Buffer.from('jpeg-frame-a'));
      const cleanPreview = runCli(['merge-preview', '--scratch', scratch, '--target', target]);
      expect(cleanPreview.can_apply).toBe(true);
      expect(cleanPreview.summary.exact_match_count).toBe(1);
      expect(cleanPreview.summary.to_add_count).toBe(1);

      const merged = runCli(['merge-apply', '--scratch', scratch, '--target', target,
        '--confirm-plan', cleanPreview.plan_sha256,
        '--min-free-bytes', '0', '--min-free-inodes', '0']);
      expect(merged.ok).toBe(true);
      expect(merged.copied_files).toBe(1);
      expect(merged.skipped_exact_matches).toBe(1);
      expect(merged.overwritten_files).toBe(0);
      expect(fs.readFileSync(path.join(target, frameB), 'utf8')).toBe('jpeg-frame-b');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
