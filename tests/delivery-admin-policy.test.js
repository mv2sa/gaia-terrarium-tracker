'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
  validateAdminDelta,
  RELEASE_RESERVATION_CLASS,
  PROJECT_CLOSEOUT_CLASS
} = require('../scripts/delivery/admin-change-policy');
const { formatLedgerEntry } = require('../lib/services/release-ledger');
const { parseProjectMetadata, expectedIndex } = require('../scripts/check-project-docs');

describe('admin-change-policy', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-policy-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('release-reservation-v1', () => {
    const anchorRevision = '1'.repeat(40);
    const baseEntry = {
      version: '1.0.0',
      revision: '0'.repeat(40),
      reserved_at: '2026-01-01T00:00:00Z',
      reserved_by: 'Author'
    };
    const baseContent = formatLedgerEntry(baseEntry) + '\n';

    function makeTrees(candContent, {
      baseBlob = baseContent,
      extraChangedPath = null,
      candMode = '100644',
      candType = 'blob'
    } = {}) {
      const baseTreeEntries = [
        { mode: '100644', type: 'blob', oid: 'a'.repeat(40), path: 'release-ledger.jsonl' },
        { mode: '100644', type: 'blob', oid: 'b'.repeat(40), path: 'package.json' }
      ];

      const candTreeEntries = [
        { mode: candMode, type: candType, oid: 'c'.repeat(40), path: 'release-ledger.jsonl' },
        { mode: '100644', type: 'blob', oid: 'b'.repeat(40), path: 'package.json' }
      ];

      if (extraChangedPath) {
        candTreeEntries.push({
          mode: '100644',
          type: 'blob',
          oid: 'd'.repeat(40),
          path: extraChangedPath
        });
      }

      const blobs = {
        ['a'.repeat(40)]: baseBlob,
        ['c'.repeat(40)]: candContent,
        ['b'.repeat(40)]: '{"name":"app"}',
        ['d'.repeat(40)]: 'extra'
      };

      const readTree = async (treeOid) => (treeOid === 'base' ? baseTreeEntries : candTreeEntries);
      const readBlob = async (oid) => blobs[oid] || '';

      return { readTree, readBlob };
    }

    test('admits valid canonical single reservation entry', async () => {
      const newEntry = {
        version: '1.1.0',
        revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Deployer'
      };
      const candContent = baseContent + formatLedgerEntry(newEntry) + '\n';
      const { readTree, readBlob } = makeTrees(candContent);

      const result = await validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      });

      expect(result.acceptanceClass).toBe(RELEASE_RESERVATION_CLASS);
      expect(result.entry).toEqual(newEntry);
    });

    test('refuses unknown acceptance class', async () => {
      const { readTree, readBlob } = makeTrees(baseContent + 'foo');
      await expect(validateAdminDelta({
        acceptanceClass: 'unknown-class',
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/Unknown or unsupported administrative acceptance class/);
    });

    test('refuses rewrite of base ledger prefix', async () => {
      const newEntry = {
        version: '1.1.0',
        revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Deployer'
      };
      const candContent = 'tampered prefix\n' + formatLedgerEntry(newEntry) + '\n';
      const { readTree, readBlob } = makeTrees(candContent);

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/modified existing ledger history/);
    });

    test('refuses blank extra lines in appended content', async () => {
      const newEntry = {
        version: '1.1.0',
        revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Deployer'
      };
      const candContent = baseContent + '\n' + formatLedgerEntry(newEntry) + '\n';
      const { readTree, readBlob } = makeTrees(candContent);

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/Appended ledger content must contain exactly one/);
    });

    test('refuses duplicate entries appended at once', async () => {
      const e1 = { version: '1.1.0', revision: anchorRevision, reserved_at: '2026-02-01T00:00:00Z', reserved_by: 'A' };
      const e2 = { version: '1.2.0', revision: anchorRevision, reserved_at: '2026-02-01T00:00:00Z', reserved_by: 'A' };
      const candContent = baseContent + formatLedgerEntry(e1) + '\n' + formatLedgerEntry(e2) + '\n';
      const { readTree, readBlob } = makeTrees(candContent);

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/Appended ledger content must contain exactly one/);
    });

    test('refuses duplicate JSON keys in new entry', async () => {
      const rawEntry = `{"version":"1.1.0","version":"1.2.0","revision":"${anchorRevision}","reserved_at":"2026-02-01T00:00:00Z","reserved_by":"A"}`;
      const candContent = baseContent + rawEntry + '\n';
      const { readTree, readBlob } = makeTrees(candContent);

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/noncanonical or duplicate-key entry/);
    });

    test('refuses extra JSON text after the reservation object', async () => {
      const line = formatLedgerEntry({ version: '1.1.0', revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z', reserved_by: 'A' });
      const { readTree, readBlob } = makeTrees(`${baseContent}${line} trailing\n`);

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS, baseTree: 'base', candidateTree: 'cand',
        anchorRevision, readTree, readBlob
      })).rejects.toThrow(/not valid JSON/);
    });

    test('refuses revision mismatch with anchor', async () => {
      const wrongRev = '2'.repeat(40);
      const newEntry = {
        version: '1.1.0',
        revision: wrongRev,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Deployer'
      };
      const candContent = baseContent + formatLedgerEntry(newEntry) + '\n';
      const { readTree, readBlob } = makeTrees(candContent);

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/Reservation revision must equal the verified post-squash anchor commit/);
    });

    test('refuses duplicate version already in base ledger', async () => {
      const newEntry = {
        version: '1.0.0', // already in base
        revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Deployer'
      };
      const candContent = baseContent + formatLedgerEntry(newEntry) + '\n';
      const { readTree, readBlob } = makeTrees(candContent);

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/duplicate versions/);
    });

    test('rejects appending to a base ledger without its final newline delimiter', async () => {
      const baseWithoutNewline = baseContent.slice(0, -1);
      const entry = { version: '1.1.0', revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z', reserved_by: 'Deployer' };
      const { readTree, readBlob } = makeTrees(baseWithoutNewline + formatLedgerEntry(entry) + '\n', {
        baseBlob: baseWithoutNewline
      });

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS, baseTree: 'base', candidateTree: 'cand',
        anchorRevision, readTree, readBlob
      })).rejects.toThrow(/must end at a newline before appending/);
    });

    test('rejects a quarantined release version', async () => {
      const entry = { version: '2.1.0', revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z', reserved_by: 'Deployer' };
      const { readTree, readBlob } = makeTrees(baseContent + formatLedgerEntry(entry) + '\n');

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS, baseTree: 'base', candidateTree: 'cand',
        anchorRevision, readTree, readBlob
      })).rejects.toThrow(/quarantined/);
    });

    test('refuses mode change or symlink on release-ledger.jsonl', async () => {
      const newEntry = {
        version: '1.1.0',
        revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Deployer'
      };
      const candContent = baseContent + formatLedgerEntry(newEntry) + '\n';
      const { readTree, readBlob } = makeTrees(candContent, { candMode: '120000' });

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/must have mode 100644/);
    });

    test('refuses extra changed paths (no implicit union)', async () => {
      const newEntry = {
        version: '1.1.0',
        revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Deployer'
      };
      const candContent = baseContent + formatLedgerEntry(newEntry) + '\n';
      const { readTree, readBlob } = makeTrees(candContent, { extraChangedPath: 'docs/projects/README.md' });

      await expect(validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        anchorRevision,
        readTree,
        readBlob
      })).rejects.toThrow(/Release reservation may only modify release-ledger\.jsonl/);
    });
  });

  describe('project-closeout-v1', () => {
    const baseTracker = [
      '---',
      'project: "Test Project"',
      'description: "A test project description"',
      'status: active',
      'current: "Working on milestone 1"',
      'next: "Closeout milestone"',
      'updated: "2026-03-01"',
      'availability: "current"',
      'availability_note: "Available in production"',
      '---',
      '# Test Project',
      '',
      'Initial body content.'
    ].join('\n');

    const baseReadmeFraming = [
      '# Projects',
      '',
      '<!-- project-index:start -->',
      '<!-- project-index:end -->',
      '',
      'Retained framing bytes.'
    ].join('\n');
    const baseReadme = expectedIndex(baseReadmeFraming, [{
      ...parseProjectMetadata(baseTracker, 'project-test.md'),
      fileName: 'project-test.md'
    }]);

    function makeProjectTrees({
      candTracker,
      candReadme = null,
      extraPath = null,
      candMode = '100644'
    }) {
      const baseTreeEntries = [
        { mode: '100644', type: 'blob', oid: '1'.repeat(40), path: 'docs/projects/project-test.md' },
        { mode: '100644', type: 'blob', oid: '3'.repeat(40), path: 'docs/projects/README.md' },
        { mode: '100644', type: 'blob', oid: '5'.repeat(40), path: 'package.json' }
      ];

      const candTreeEntries = [
        { mode: candMode, type: 'blob', oid: '2'.repeat(40), path: 'docs/projects/project-test.md' },
        {
          mode: '100644',
          type: 'blob',
          oid: candReadme ? '4'.repeat(40) : '3'.repeat(40),
          path: 'docs/projects/README.md'
        },
        { mode: '100644', type: 'blob', oid: '5'.repeat(40), path: 'package.json' }
      ];

      if (extraPath) {
        baseTreeEntries.push({
          mode: '100644',
          type: 'blob',
          oid: '7'.repeat(40),
          path: extraPath
        });
        candTreeEntries.push({
          mode: '100644',
          type: 'blob',
          oid: '6'.repeat(40),
          path: extraPath
        });
      }

      const blobs = {
        ['1'.repeat(40)]: baseTracker,
        ['2'.repeat(40)]: candTracker,
        ['3'.repeat(40)]: baseReadme,
        ['4'.repeat(40)]: candReadme || baseReadme,
        ['5'.repeat(40)]: '{"name":"app"}',
        ['6'.repeat(40)]: 'candidate ledger',
        ['7'.repeat(40)]: 'base ledger'
      };

      const readTree = async (treeOid) => (treeOid === 'base' ? baseTreeEntries : candTreeEntries);
      const readBlob = async (oid) => blobs[oid] || '';

      return { readTree, readBlob };
    }

    test('admits valid tracker closeout and matching index update', async () => {
      const candTracker = [
        '---',
        'project: "Test Project"',
        'description: "A test project description"',
        'status: complete',
        'current: "Finished closeout"',
        'next: "None"',
        'updated: "2026-03-02"',
        'availability: "current"',
        'availability_note: "Available in production"',
        '---',
        '# Test Project',
        '',
        'Initial body content.',
        '',
        '## Milestone Evidence',
        '- Completed final delivery successfully.'
      ].join('\n');

      const candReadme = expectedIndex(baseReadme, [{
        ...parseProjectMetadata(candTracker, 'project-test.md'),
        fileName: 'project-test.md'
      }]);

      const { readTree, readBlob } = makeProjectTrees({ candTracker, candReadme });

      const result = await validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      });

      expect(result.acceptanceClass).toBe(PROJECT_CLOSEOUT_CLASS);
      expect(result.trackerPath).toBe('docs/projects/project-test.md');
    });

    test('refuses new project tracker (not in base)', async () => {
      const baseTreeEntries = [
        { mode: '100644', type: 'blob', oid: '3'.repeat(40), path: 'docs/projects/README.md' }
      ];
      const candTreeEntries = [
        { mode: '100644', type: 'blob', oid: '1'.repeat(40), path: 'docs/projects/project-brandnew.md' },
        { mode: '100644', type: 'blob', oid: '3'.repeat(40), path: 'docs/projects/README.md' }
      ];
      const blobs = {
        ['3'.repeat(40)]: baseReadme,
        ['1'.repeat(40)]: baseTracker
      };

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree: async (oid) => (oid === 'base' ? baseTreeEntries : candTreeEntries),
        readBlob: async (oid) => blobs[oid] || ''
      })).rejects.toThrow(/Project closeout cannot add new paths/);
    });

    test('refuses mixed project-closeout and release-ledger changes', async () => {
      const candTracker = baseTracker.replace('status: active', 'status: complete') + '\nEvidence';
      const { readTree, readBlob } = makeProjectTrees({ candTracker, extraPath: 'release-ledger.jsonl' });

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      })).rejects.toThrow(/unauthorized paths/);
    });

    test('refuses changing project name or description', async () => {
      const candTracker = baseTracker.replace('project: "Test Project"', 'project: "Renamed Project"') + '\nEvidence';
      const { readTree, readBlob } = makeProjectTrees({ candTracker });

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      })).rejects.toThrow(/Project name must be preserved/);
    });

    test('refuses reopening completed project', async () => {
      const completedBase = baseTracker.replace('status: active', 'status: complete');
      const candTracker = completedBase.replace('status: complete', 'status: active') + '\nEvidence';

      const baseTreeEntries = [
        { mode: '100644', type: 'blob', oid: '1'.repeat(40), path: 'docs/projects/project-test.md' },
        { mode: '100644', type: 'blob', oid: '3'.repeat(40), path: 'docs/projects/README.md' }
      ];
      const candTreeEntries = [
        { mode: '100644', type: 'blob', oid: '2'.repeat(40), path: 'docs/projects/project-test.md' },
        { mode: '100644', type: 'blob', oid: '3'.repeat(40), path: 'docs/projects/README.md' }
      ];
      const blobs = {
        ['1'.repeat(40)]: completedBase,
        ['2'.repeat(40)]: candTracker,
        ['3'.repeat(40)]: baseReadme
      };

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree: async (oid) => (oid === 'base' ? baseTreeEntries : candTreeEntries),
        readBlob: async (oid) => blobs[oid] || ''
      })).rejects.toThrow(/Cannot reopen completed project/);
    });

    test('refuses resuming paused project', async () => {
      const pausedBase = baseTracker.replace('status: active', 'status: paused');
      const candTracker = pausedBase.replace('status: paused', 'status: active') + '\nEvidence';

      const baseTreeEntries = [
        { mode: '100644', type: 'blob', oid: '1'.repeat(40), path: 'docs/projects/project-test.md' },
        { mode: '100644', type: 'blob', oid: '3'.repeat(40), path: 'docs/projects/README.md' }
      ];
      const candTreeEntries = [
        { mode: '100644', type: 'blob', oid: '2'.repeat(40), path: 'docs/projects/project-test.md' },
        { mode: '100644', type: 'blob', oid: '3'.repeat(40), path: 'docs/projects/README.md' }
      ];
      const blobs = {
        ['1'.repeat(40)]: pausedBase,
        ['2'.repeat(40)]: candTracker,
        ['3'.repeat(40)]: baseReadme
      };

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree: async (oid) => (oid === 'base' ? baseTreeEntries : candTreeEntries),
        readBlob: async (oid) => blobs[oid] || ''
      })).rejects.toThrow(/Cannot resume paused project/);
    });

    test('refuses history rewrite of preexisting body', async () => {
      const candTracker = [
        '---',
        'project: "Test Project"',
        'description: "A test project description"',
        'status: complete',
        'current: "Done"',
        'next: "None"',
        'updated: "2026-03-02"',
        'availability: "current"',
        'availability_note: "Available in production"',
        '---',
        '# Test Project',
        '',
        'Rewritten body content.' // does not start with initial body
      ].join('\n');

      const { readTree, readBlob } = makeProjectTrees({ candTracker });

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      })).rejects.toThrow(/Preexisting project tracker body was modified or truncated/);
    });

    test('rejects CRLF rewrite of an existing body even when frontmatter parses', async () => {
      const candTracker = baseTracker
        .replace('status: active', 'status: complete')
        .replace('# Test Project\n\nInitial body content.', '# Test Project\r\n\r\nInitial body content.') + '\r\nEvidence';
      const { readTree, readBlob } = makeProjectTrees({ candTracker });

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      })).rejects.toThrow(/Preexisting project tracker body was modified or truncated/);
    });

    test('rejects formatting-only rewrite of immutable frontmatter', async () => {
      const candTracker = baseTracker
        .replace('description: "A test project description"', 'description:"A test project description"')
        .replace('status: active', 'status: complete') + '\nEvidence';
      const { readTree, readBlob } = makeProjectTrees({ candTracker });

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      })).rejects.toThrow(/changed immutable project frontmatter bytes/);
    });

    test('refuses empty appended milestone evidence', async () => {
      const candTracker = [
        '---',
        'project: "Test Project"',
        'description: "A test project description"',
        'status: complete',
        'current: "Done"',
        'next: "None"',
        'updated: "2026-03-02"',
        'availability: "current"',
        'availability_note: "Available in production"',
        '---',
        '# Test Project',
        '',
        'Initial body content.',
        '   \n\n' // only whitespace appended
      ].join('\n');

      const { readTree, readBlob } = makeProjectTrees({ candTracker });

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      })).rejects.toThrow(/must append nonempty milestone evidence/);
    });

    test('refuses index framing injection in candidate README', async () => {
      const candTracker = [
        '---',
        'project: "Test Project"',
        'description: "A test project description"',
        'status: complete',
        'current: "Done"',
        'next: "None"',
        'updated: "2026-03-02"',
        'availability: "current"',
        'availability_note: "Available in production"',
        '---',
        '# Test Project',
        '',
        'Initial body content.',
        '',
        '## Evidence',
        'Evidence here.'
      ].join('\n');

      const injectedReadme = expectedIndex(baseReadme, [{
        ...parseProjectMetadata(candTracker, 'project-test.md'),
        fileName: 'project-test.md'
      }]).replace('# Projects', '# Malicious Injected Header');

      const { readTree, readBlob } = makeProjectTrees({ candTracker, candReadme: injectedReadme });

      await expect(validateAdminDelta({
        acceptanceClass: PROJECT_CLOSEOUT_CLASS,
        baseTree: 'base',
        candidateTree: 'cand',
        readTree,
        readBlob
      })).rejects.toThrow(/docs\/projects\/README\.md does not match the generated index/);
    });
  });

  describe('real temporary Git repo integration', () => {
    test('validates trees directly from real git ls-tree and cat-file', async () => {
      const git = (args) => execFileSync('/usr/bin/git', args, { cwd: tmpDir, encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
          GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' }
      }).trim();
      git(['init', '-b', 'master']);

      const ledgerFile = path.join(tmpDir, 'release-ledger.jsonl');
      const baseEntry = {
        version: '1.0.0',
        revision: '0'.repeat(40),
        reserved_at: '2026-01-01T00:00:00Z',
        reserved_by: 'Author'
      };
      fs.writeFileSync(ledgerFile, formatLedgerEntry(baseEntry) + '\n');
      git(['add', 'release-ledger.jsonl']);
      git(['commit', '-m', 'initial']);
      const baseCommit = git(['rev-parse', 'HEAD']);
      const baseTree = git(['rev-parse', 'HEAD^{tree}']);

      const anchorRevision = 'f'.repeat(40);
      const newEntry = {
        version: '1.1.0',
        revision: anchorRevision,
        reserved_at: '2026-02-01T00:00:00Z',
        reserved_by: 'Tester'
      };
      fs.appendFileSync(ledgerFile, formatLedgerEntry(newEntry) + '\n');
      git(['add', 'release-ledger.jsonl']);
      git(['commit', '-m', 'reservation']);
      const candTree = git(['rev-parse', 'HEAD^{tree}']);

      const readTree = async (treeOid) => git(['ls-tree', '-r', '-z', treeOid]);
      const readBlob = async (blobOid) => execFileSync('git', ['cat-file', 'blob', blobOid], { cwd: tmpDir });

      const result = await validateAdminDelta({
        acceptanceClass: RELEASE_RESERVATION_CLASS,
        baseTree,
        candidateTree: candTree,
        anchorRevision,
        readTree,
        readBlob
      });

      expect(result.acceptanceClass).toBe(RELEASE_RESERVATION_CLASS);
      expect(result.entry.version).toBe('1.1.0');
    });
  });
});
