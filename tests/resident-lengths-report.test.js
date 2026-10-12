'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { residentLengthsMarkdown, formatMeasurement, escapeReportTableCell } = require('../lib/resident-length-report');
const { createResidentLengthsService } = require('../lib/services/resident-lengths');

function lintReportMarkdownWithAst(markdownContent, tempDir, filePrefix = 'report') {
  const bin = path.join(path.dirname(require.resolve('markdownlint-cli2')), 'markdownlint-cli2-bin.mjs');
  const configBasename = '.markdownlint-cli2.cjs';
  const configPath = path.join(tempDir, configBasename);

  if (!fs.existsSync(configPath)) {
    const configSource = `
const fs = require('fs');
const path = require('path');

const literalReportCellsRule = {
  names: ['literal-report-cells'],
  description: 'Ensure table cells contain only literal plain text without active markdown or HTML tokens',
  tags: ['security'],
  parser: 'markdownit',
  function(params, onError) {
    const tokens = params.parsers?.markdownit?.tokens || params.tokens || [];
    let inCell = false;
    const capturedCells = [];
    const rejectedTypes = [
      'image',
      'link_open',
      'code_inline',
      'em_open',
      'strong_open',
      'html_inline',
      's_open'
    ];

    for (const token of tokens) {
      if (token.type === 'html_block') {
        onError({
          lineNumber: token.lineNumber || 1,
          detail: 'Active html_block rejected: ' + String(token.content || '').trim()
        });
      } else if (token.type === 'th_open' || token.type === 'td_open') {
        inCell = true;
      } else if (token.type === 'th_close' || token.type === 'td_close') {
        inCell = false;
      } else if (inCell && token.type === 'inline') {
        if (token.children) {
          for (const child of token.children) {
            if (rejectedTypes.includes(child.type)) {
              onError({
                lineNumber: child.lineNumber || token.lineNumber || 1,
                detail: 'Active cell token rejected: ' + child.type
              });
            }
          }
          const cellText = token.children
            .filter(child => child.type === 'text')
            .map(child => child.content)
            .join('');
          capturedCells.push(cellText);
        }
      }
    }

    const evidencePath = path.join(
      path.dirname(params.name),
      path.basename(params.name, path.extname(params.name)) + '-cells.json'
    );
    fs.writeFileSync(evidencePath, JSON.stringify({ cells: capturedCells }, null, 2), 'utf8');
  }
};

module.exports = {
  config: {
    default: false,
    'literal-report-cells': true
  },
  customRules: [literalReportCellsRule],
  noBanner: true,
  noProgress: true,
  markdownItPlugins: [
    [md => md.set({ linkify: true })]
  ]
};
`;
    fs.writeFileSync(configPath, configSource, 'utf8');
  }

  const mdFilename = filePrefix.endsWith('.md') ? filePrefix : `${filePrefix}.md`;
  const mdPath = path.join(tempDir, mdFilename);
  fs.writeFileSync(mdPath, markdownContent, 'utf8');

  const res = spawnSync(process.execPath, [bin, '--config', configBasename, mdFilename], {
    cwd: tempDir,
    env: { CI: '1', TZ: 'Etc/UTC', HOME: tempDir, PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    timeout: 10000
  });

  const evidencePath = path.join(tempDir, `${path.basename(mdFilename, path.extname(mdFilename))}-cells.json`);
  let cells = [];
  if (fs.existsSync(evidencePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
      cells = parsed.cells || [];
    } catch {
      cells = [];
    }
  }

  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    cells
  };
}

describe('Resident length report rendering', () => {
  let tempDir;
  let careDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'length-report-test-'));
    careDir = path.join(tempDir, 'care');
    fs.mkdirSync(careDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('formatMeasurement returns clean labels for standard and custom types', () => {
    expect(formatMeasurement({ measurement_type: 'svl', measurement_label: null })).toBe('SVL');
    expect(formatMeasurement({ measurement_type: 'total', measurement_label: null })).toBe('Total length');
    expect(formatMeasurement({ measurement_type: 'other', measurement_label: 'Carapace' })).toBe('Carapace');
    expect(formatMeasurement({ measurement_type: 'other', measurement_label: null })).toBe('Other');
    expect(formatMeasurement({ measurement_type: 'custom' })).toBe('custom');
    expect(formatMeasurement({})).toBe('Unknown');
  });

  test('returns honest empty notice when file does not exist', () => {
    const md = residentLengthsMarkdown(path.join(tempDir, 'nonexistent'), 'primary', {
      startDate: '2026-06-01',
      endDate: '2026-06-30'
    }, { fs });
    expect(md).toContain('## 📏 Resident Length History');
    expect(md).toContain('*No length measurements recorded within the selected local dates.*');
  });

  test('returns honest empty notice when events are out of period range', () => {
    const event = {
      version: 1,
      type: 'resident_length',
      record_id: crypto.randomUUID(),
      corrects: null,
      terrarium_id: 'primary',
      resident_id: 'resident',
      context_epoch: 'a'.repeat(64),
      measurement_type: 'svl',
      measurement_label: null,
      series_key: 'svl',
      source_value: '100.0',
      source_unit: 'mm',
      millimetres: '100',
      measured_date: '2026-05-01',
      entered_at: '2026-05-01T12:00:00.000Z',
      note: 'May measurement',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: 'b'.repeat(64)
    };
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), JSON.stringify(event) + '\n');

    const md = residentLengthsMarkdown(careDir, 'primary', {
      startDate: '2026-06-01',
      endDate: '2026-06-30'
    }, { fs });
    expect(md).toContain('*No length measurements recorded within the selected local dates.*');
  });

  test('renders multi-series table with exact values and chain status (Recorded, Correction, Superseded)', () => {
    const id1 = crypto.randomUUID();
    const id2 = crypto.randomUUID();
    const id3 = crypto.randomUUID();
    const epoch = 'c'.repeat(64);

    // Event 1: Original SVL measurement on 2026-06-10 (will be superseded by id2)
    const event1 = {
      version: 1,
      type: 'resident_length',
      record_id: id1,
      corrects: null,
      terrarium_id: 'primary',
      resident_id: 'godofredo',
      context_epoch: epoch,
      measurement_type: 'svl',
      measurement_label: null,
      series_key: 'svl',
      source_value: '115.0',
      source_unit: 'mm',
      millimetres: '115',
      measured_date: '2026-06-10',
      entered_at: '2026-06-10T10:00:00.000Z',
      note: 'Initial SVL',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: '1'.repeat(64)
    };

    // Event 2: Correction of Event 1 (changes value to 118.0)
    const event2 = {
      version: 1,
      type: 'resident_length',
      record_id: id2,
      corrects: id1,
      terrarium_id: 'primary',
      resident_id: 'godofredo',
      context_epoch: epoch,
      measurement_type: 'svl',
      measurement_label: null,
      series_key: 'svl',
      source_value: '118.0',
      source_unit: 'mm',
      millimetres: '118',
      measured_date: '2026-06-10',
      entered_at: '2026-06-10T11:00:00.000Z',
      note: 'Corrected SVL on calm gecko',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: '2'.repeat(64)
    };

    // Event 3: Custom "Tail" measurement on 2026-06-15 (Recorded)
    const event3 = {
      version: 1,
      type: 'resident_length',
      record_id: id3,
      corrects: null,
      terrarium_id: 'primary',
      resident_id: 'godofredo',
      context_epoch: epoch,
      measurement_type: 'other',
      measurement_label: 'Tail',
      series_key: 'other:Tail',
      source_value: '95.50',
      source_unit: 'mm',
      millimetres: '95.5',
      measured_date: '2026-06-15',
      entered_at: '2026-06-15T14:00:00.000Z',
      note: 'Clean tail tip | verified',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: '3'.repeat(64)
    };

    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), [
      JSON.stringify(event1),
      JSON.stringify(event2),
      JSON.stringify(event3)
    ].join('\n') + '\n');

    const md = residentLengthsMarkdown(careDir, 'primary', {
      startDate: '2026-06-01',
      endDate: '2026-06-30'
    }, { fs });

    expect(md).toContain('## 📏 Resident Length History');
    expect(md).toContain('| Date | Resident | Measurement | Entered | Millimetres | Note | Status |');
    // Event 3 (2026-06-15): Tail, Recorded
    expect(md).toContain('| 2026-06-15 | godofredo | Tail | 95.50 mm | 95.5 mm | Clean tail tip \\| verified | Recorded |');
    // Event 2 (2026-06-10): SVL, Correction
    expect(md).toContain('| 2026-06-10 | godofredo | SVL | 118.0 mm | 118 mm | Corrected SVL on calm gecko | Correction |');
    // Event 1 (2026-06-10): SVL, Superseded
    expect(md).toContain('| 2026-06-10 | godofredo | SVL | 115.0 mm | 115 mm | Initial SVL | Superseded |');
  });

  test('reports explicit unavailable state when lengths file is corrupt', () => {
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), '{"type":"resident_length","version":1,"invalid":"data"}\n');

    const mockLogger = { error: jest.fn() };
    const md = residentLengthsMarkdown(careDir, 'primary', {
      startDate: '2026-06-01',
      endDate: '2026-06-30'
    }, { fs, logger: mockLogger });

    expect(md).toContain('## 📏 Resident Length History');
    expect(md).toContain('*Resident lengths could not be loaded.*');
    expect(mockLogger.error).toHaveBeenCalled();
  });

  test('EACCES or ENOTDIR errors do not report empty absence, but report unavailable', () => {
    const mockLogger = { error: jest.fn() };
    const customFs = {
      ...fs,
      realpathSync: (p) => fs.realpathSync(p),
      lstatSync: (p) => {
        if (p.endsWith('resident-lengths.jsonl')) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      },
      openSync: (...args) => {
        if (typeof args[0] === 'string' && args[0].endsWith('resident-lengths.jsonl')) {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.openSync(...args);
      }
    };

    const md = residentLengthsMarkdown(careDir, 'primary', {
      startDate: '2026-06-01',
      endDate: '2026-06-30'
    }, { fs: customFs, logger: mockLogger });

    expect(md).toContain('*Resident lengths could not be loaded.*');
    expect(md).not.toContain('*No length measurements recorded');
    expect(mockLogger.error).toHaveBeenCalled();
  });

  test('rejects symlink care directory, symlink ledger, and hardlinked ledger', () => {
    const mockLogger = { error: jest.fn() };
    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
    const extFile = path.join(extDir, 'ext.jsonl');
    fs.writeFileSync(extFile, '{"version":1}\n');

    // 1. Symlink file
    fs.symlinkSync(extFile, path.join(careDir, 'resident-lengths.jsonl'));
    let md = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs, logger: mockLogger });
    expect(md).toContain('*Resident lengths could not be loaded.*');

    fs.unlinkSync(path.join(careDir, 'resident-lengths.jsonl'));

    // 2. Hardlinked file (nlink > 1)
    const realLedger = path.join(careDir, 'resident-lengths.jsonl');
    fs.writeFileSync(realLedger, '{"version":1}\n');
    const hardlink = path.join(careDir, 'hardlink.jsonl');
    fs.linkSync(realLedger, hardlink);
    md = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs, logger: mockLogger });
    expect(md).toContain('*Resident lengths could not be loaded.*');

    fs.unlinkSync(hardlink);
    fs.unlinkSync(realLedger);
    fs.rmSync(extDir, { recursive: true, force: true });
  });

  test('rejects oversized ledger before allocating', () => {
    const mockLogger = { error: jest.fn() };
    const customFs = {
      ...fs,
      constants: fs.constants,
      realpathSync: (p) => fs.realpathSync(p),
      lstatSync: (target) => {
        if (target.endsWith('care')) {
          return { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, nlink: 1 };
        }
        return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, nlink: 1 };
      },
      openSync: () => 10,
      fstatSync: () => ({ isFile: () => true, nlink: 1, size: 51 * 1024 * 1024 }),
      closeSync: jest.fn()
    };

    const md = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs: customFs, logger: mockLogger });
    expect(md).toContain('*Resident lengths could not be loaded.*');
    expect(customFs.closeSync).toHaveBeenCalled();
  });

  test('validates whole ledger: cross-terrarium records reject report even if selected resident is fine', () => {
    const mockLogger = { error: jest.fn() };
    const event1 = {
      version: 1,
      type: 'resident_length',
      record_id: crypto.randomUUID(),
      corrects: null,
      terrarium_id: 'primary',
      resident_id: 'resident',
      context_epoch: 'a'.repeat(64),
      measurement_type: 'svl',
      measurement_label: null,
      series_key: 'svl',
      source_value: '100.0',
      source_unit: 'mm',
      millimetres: '100',
      measured_date: '2026-06-01',
      entered_at: '2026-06-01T12:00:00.000Z',
      note: '',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: '1'.repeat(64)
    };
    // Cross-terrarium event in same file
    const event2 = {
      ...event1,
      record_id: crypto.randomUUID(),
      terrarium_id: 'other-terrarium',
      request_hash: '2'.repeat(64)
    };
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), [JSON.stringify(event1), JSON.stringify(event2)].join('\n') + '\n');

    const md = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs, logger: mockLogger });
    expect(md).toContain('*Resident lengths could not be loaded.*');
  });

  test('validates whole ledger: forked or unresolved correction chain rejects report', () => {
    const mockLogger = { error: jest.fn() };
    // Event correcting non-existent parent
    const forkedEvent = {
      version: 1,
      type: 'resident_length',
      record_id: crypto.randomUUID(),
      corrects: crypto.randomUUID(),
      terrarium_id: 'primary',
      resident_id: 'resident',
      context_epoch: 'a'.repeat(64),
      measurement_type: 'svl',
      measurement_label: null,
      series_key: 'svl',
      source_value: '100.0',
      source_unit: 'mm',
      millimetres: '100',
      measured_date: '2026-06-01',
      entered_at: '2026-06-01T12:00:00.000Z',
      note: '',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: '1'.repeat(64)
    };
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), JSON.stringify(forkedEvent) + '\n');

    const md = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs, logger: mockLogger });
    expect(md).toContain('*Resident lengths could not be loaded.*');
  });

  test('all-skipped lines discloses skipped count and does not falsely report no measurements recorded', () => {
    const rawContent = 'not a json\n{invalid json}\n\n';
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), rawContent);

    const md = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(md).toContain('## 📏 Resident Length History');
    expect(md).toContain('2 unparseable lines were skipped in the length ledger, with no valid measurements recorded.');
    expect(md).not.toContain('*No length measurements recorded within the selected local dates.*');
  });

  test('mixed skipped lines and valid events discloses skipped count along with table', () => {
    const validEvent = {
      version: 1,
      type: 'resident_length',
      record_id: crypto.randomUUID(),
      corrects: null,
      terrarium_id: 'primary',
      resident_id: 'resident',
      context_epoch: 'a'.repeat(64),
      measurement_type: 'svl',
      measurement_label: null,
      series_key: 'svl',
      source_value: '100.0',
      source_unit: 'mm',
      millimetres: '100',
      measured_date: '2026-06-01',
      entered_at: '2026-06-01T12:00:00.000Z',
      note: 'Valid entry',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: '1'.repeat(64)
    };
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), 'corrupted line\n' + JSON.stringify(validEvent) + '\n');

    const md = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(md).toContain('| 2026-06-01 | resident | SVL | 100.0 mm | 100 mm | Valid entry | Recorded |');
    expect(md).toContain('*1 unparseable line was skipped in the length ledger.*');

    // Test with 2 skipped lines and empty note
    const validEventNoNote = { ...validEvent, record_id: crypto.randomUUID(), note: '', request_hash: '2'.repeat(64) };
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), 'corrupted line 1\ncorrupted line 2\n' + JSON.stringify(validEventNoNote) + '\n');
    const md2 = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(md2).toContain('| 2026-06-01 | resident | SVL | 100.0 mm | 100 mm | — | Recorded |');
    expect(md2).toContain('*2 unparseable lines were skipped in the length ledger.*');
  });

  test('covers all-blank file and skipped lines with zero in-range events', () => {
    // 1. File with only whitespace / blank lines: events=0, skippedLines=0
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), '\n   \n\t\n');
    const mdBlank = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(mdBlank).toContain('*No length measurements recorded within the selected local dates.*');

    // 2. events=0, skippedLines=1
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), 'single bad line\n');
    const mdSingleSkip = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(mdSingleSkip).toContain('*1 unparseable line was skipped in the length ledger, with no valid measurements recorded.*');

    // 3. Out of range event with 1 skipped line
    const outOfRangeEvent = {
      version: 1,
      type: 'resident_length',
      record_id: crypto.randomUUID(),
      corrects: null,
      terrarium_id: 'primary',
      resident_id: 'resident',
      context_epoch: 'a'.repeat(64),
      measurement_type: 'svl',
      measurement_label: null,
      series_key: 'svl',
      source_value: '100.0',
      source_unit: 'mm',
      millimetres: '100',
      measured_date: '2026-05-01',
      entered_at: '2026-05-01T12:00:00.000Z',
      note: '',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: '3'.repeat(64)
    };
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), 'bad line\n' + JSON.stringify(outOfRangeEvent) + '\n');
    const mdOutOfRange1 = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(mdOutOfRange1).toContain('*No length measurements recorded within the selected local dates (1 unparseable line was skipped).*');

    // 4. Out of range event with 2 skipped lines
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), 'bad 1\nbad 2\n' + JSON.stringify(outOfRangeEvent) + '\n');
    const mdOutOfRange2 = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(mdOutOfRange2).toContain('*No length measurements recorded within the selected local dates (2 unparseable lines were skipped).*');
  });

  test('handles omitted options and missing logger on errors', () => {
    // 1. Omitted options (calls with 3 args)
    const mdNoOpts = residentLengthsMarkdown(path.join(tempDir, 'nonexistent'), 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' });
    expect(mdNoOpts).toContain('*No length measurements recorded within the selected local dates.*');

    // 2. Read error without logger
    const customFsReadError = {
      ...fs,
      realpathSync: (p) => fs.realpathSync(p),
      lstatSync: (p) => {
        if (p.endsWith('resident-lengths.jsonl')) {
          const err = new Error('denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.lstatSync(p);
      },
      openSync: (...args) => {
        if (typeof args[0] === 'string' && args[0].endsWith('resident-lengths.jsonl')) {
          const err = new Error('denied');
          err.code = 'EACCES';
          throw err;
        }
        return fs.openSync(...args);
      }
    };
    const mdNoLoggerReadErr = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs: customFsReadError });
    expect(mdNoLoggerReadErr).toContain('*Resident lengths could not be loaded.*');

    // 3. Parse error without logger
    fs.writeFileSync(path.join(careDir, 'resident-lengths.jsonl'), '{"type":"resident_length","version":1}\n');
    const mdNoLoggerParseErr = residentLengthsMarkdown(careDir, 'primary', { startDate: '2026-06-01', endDate: '2026-06-30' }, { fs });
    expect(mdNoLoggerParseErr).toContain('*Resident lengths could not be loaded.*');
  });

  test('escapeReportTableCell escapes markdown syntax and HTML, leaving numeric and date strings clean without formula quotes', () => {
    // null and undefined
    expect(escapeReportTableCell(null)).toBe('');
    expect(escapeReportTableCell(undefined)).toBe('');

    // Clean numeric and date strings without formula quotes
    expect(escapeReportTableCell('2026-10-02')).toBe('2026-10-02');
    expect(escapeReportTableCell('120.50 mm')).toBe('120.50 mm');
    expect(escapeReportTableCell('120.5 mm')).toBe('120.5 mm');

    // Backslashes
    expect(escapeReportTableCell('path\\to\\dir')).toBe('path\\\\to\\\\dir');

    // Delimiters
    expect(escapeReportTableCell('foo | bar')).toBe('foo \\| bar');

    // Image and link syntax
    expect(escapeReportTableCell('![alt](https://example.com/pic.png)')).toBe('\\!\\[alt\\]\\(https\\://example.com/pic.png\\)');
    expect(escapeReportTableCell('[link text](https://example.com)')).toBe('\\[link text\\]\\(https\\://example.com\\)');

    // Protocol colons before //
    expect(escapeReportTableCell('http://example.com and https://example.org')).toBe('http\\://example.com and https\\://example.org');

    // Code spans
    expect(escapeReportTableCell('`code block`')).toBe('\\`code block\\`');

    // Emphasis / formatting
    expect(escapeReportTableCell('*bold* _italic_ ~strike~')).toBe('\\*bold\\* \\_italic\\_ \\~strike\\~');

    // HTML tags & entities
    expect(escapeReportTableCell('<script>alert("xss")</script><img src=x>')).toBe('\\<script\\>alert\\("xss"\\)\\</script\\>\\<img src=x\\>');
    expect(escapeReportTableCell('AT&T &amp; test')).toBe('AT\\&T \\&amp; test');

    // Headings
    expect(escapeReportTableCell('# Heading')).toBe('\\# Heading');

    // Whitespace and newlines
    expect(escapeReportTableCell('line 1\r\nline 2   extra spaces')).toBe('line 1 line 2 extra spaces');
  });

  test('API accepts Other label with Markdown image syntax and note with HTML/links; DataReport renders escaped literal text with no active tags or requests', async () => {
    const p = {
      terrariumId: 'primary',
      notesDir: tempDir,
      baselineJsonFile: path.join(tempDir, 'enclosure_baseline.json')
    };
    const authority = {
      schema_version: 1,
      installation_timezone: 'UTC',
      residents: [{ id: 'resident', name: 'Resident', species: 'Example', active: true }],
      primary_resident_id: 'resident',
      periods: [{ resident_id: 'resident', start_at: '2026-01-01T00:00:00.000Z', end_at: null }],
      provenance: { source: 'test' },
      context_epoch: 'd'.repeat(64)
    };
    fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));

    const service = createResidentLengthsService({
      fs,
      path,
      crypto,
      now: () => new Date('2026-10-02T12:00:00.000Z'),
      loadAuthority: () => authority,
      assertRepairClearLocked: async () => {},
      resolveScope: () => p,
      authorize: () => ({ kind: 'local', label: 'Local keeper' }),
      restoreBlocked: () => false,
      installationTimezone: 'UTC'
    });

    const otherLabel = '![tracker](https://example.invalid/x)';
    const complexNote = 'Check [phish](https://evil.invalid), <script>alert(1)</script>, <img src=x onerror=alert(2)>, *bold*, _italic_, `code`, & entities, and | delimiter';

    // 1. API accepts valid 1-40 codepoint label and note
    const recordResult = await service.record({
      query: { terrarium: 'primary', resident_id: 'resident' },
      body: {
        operation_id: crypto.randomUUID(),
        context_epoch: authority.context_epoch,
        measurement_type: 'other',
        measurement_label: otherLabel,
        source_value: '110.0',
        source_unit: 'mm',
        measured_date: '2026-10-01',
        note: complexNote
      }
    });
    expect(recordResult.replayed).toBe(false);

    // 2. Persisted JSONL on disk contains unchanged raw strings
    const rawLedgerBefore = fs.readFileSync(path.join(careDir, 'resident-lengths.jsonl'));
    expect(rawLedgerBefore.toString('utf8')).toContain(otherLabel);
    expect(rawLedgerBefore.toString('utf8')).toContain(complexNote);

    // 3. DataReport renders escaped literal text
    const md = residentLengthsMarkdown(careDir, 'primary', {
      startDate: '2026-10-01',
      endDate: '2026-10-02'
    }, { fs });

    // 4. Source JSONL file is byte-identical before and after report generation (no disk rewriting)
    const rawLedgerAfter = fs.readFileSync(path.join(careDir, 'resident-lengths.jsonl'));
    expect(rawLedgerAfter).toEqual(rawLedgerBefore);

    // Markdown table contains escaped representations
    expect(md).toContain('\\!\\[tracker\\]\\(https\\://example.invalid/x\\)');
    expect(md).toContain('\\[phish\\]\\(https\\://evil.invalid\\)');
    expect(md).toContain('\\<script\\>alert\\(1\\)\\</script\\>');
    expect(md).toContain('\\<img src=x onerror=alert\\(2\\)\\>');
    expect(md).toContain('\\*bold\\*');
    expect(md).toContain('\\_italic\\_');
    expect(md).toContain('\\`code\\`');
    expect(md).toContain('\\& entities');
    expect(md).toContain('\\| delimiter');

    // 5. AST validation via declared markdownlint-cli2 CLI facility and custom rule:
    // Negative control: unescaped raw table containing active image/link/html/emphasis/code/html_block tokens
    // MUST exit 1, report expected active tokens, and capture parsed cell tokens.
    const rawControlMd = [
      '<div>html block</div>',
      '',
      '| Measurement | Note |',
      '|---|---|',
      `| ${otherLabel} | ${complexNote} |`
    ].join('\n') + '\n';

    const negativeControl = lintReportMarkdownWithAst(rawControlMd, tempDir, 'negative-control');
    expect(negativeControl.status).toBe(1);
    expect(negativeControl.stderr).toContain('literal-report-cells');
    expect(negativeControl.stderr).toContain('Active html_block rejected');
    expect(negativeControl.stderr).toContain('Active cell token rejected: image');
    expect(negativeControl.stderr).toContain('Active cell token rejected: link_open');
    expect(negativeControl.stderr).toContain('Active cell token rejected: html_inline');
    expect(negativeControl.stderr).toContain('Active cell token rejected: em_open');
    expect(negativeControl.stderr).toContain('Active cell token rejected: code_inline');
    expect(negativeControl.cells.length).toBeGreaterThan(0);

    // Escaped report validation: markdownlint-cli2 MUST exit 0, report no errors,
    // and preserve all cell content as pure literal text (no active tags/remote requests).
    // Legitimate generated heading (## ...) and em status outside cells (*...*) remain allowed.
    const reportLint = lintReportMarkdownWithAst(md, tempDir, 'report');
    expect(reportLint.status).toBe(0);
    expect(reportLint.stderr).toBe('');
    expect(reportLint.cells.length).toBeGreaterThan(0);

    // Exact literal characters are preserved verbatim in cell text without HTML/Markdown execution
    expect(reportLint.cells).toContain(otherLabel);
    const foundNoteCell = reportLint.cells.find(c => c.includes('Check [phish](https://evil.invalid)'));
    expect(foundNoteCell).toBeDefined();
    expect(foundNoteCell).toBe(complexNote);
    expect(foundNoteCell).toContain('[phish](https://evil.invalid)');
    expect(foundNoteCell).toContain('<script>alert(1)</script>');
    expect(foundNoteCell).toContain('<img src=x onerror=alert(2)>');
    expect(foundNoteCell).toContain('*bold*');
    expect(foundNoteCell).toContain('_italic_');
    expect(foundNoteCell).toContain('`code`');
    expect(foundNoteCell).toContain('& entities');
    expect(foundNoteCell).toContain('| delimiter');

    // Verify legitimate em status outside cells is allowed
    const reportWithStatusMd = md + '*1 unparseable line was skipped in the length ledger.*\n\n';
    const reportWithStatusLint = lintReportMarkdownWithAst(reportWithStatusMd, tempDir, 'report-with-status');
    expect(reportWithStatusLint.status).toBe(0);
    expect(reportWithStatusLint.stderr).toBe('');

    // 6. JSON and CSV exports retain exact raw strings
    const jsonExp = await service.exportHistory({
      query: { terrarium: 'primary', resident_id: 'resident', format: 'json' }
    });
    expect(jsonExp.body.items[0].measurement_label).toBe(otherLabel);
    expect(jsonExp.body.items[0].note).toBe(complexNote);

    const csvExp = await service.exportHistory({
      query: { terrarium: 'primary', resident_id: 'resident', format: 'csv' }
    });
    expect(csvExp.body).toContain(otherLabel);
  });

  test('safely escapes long 4000 UTF-8 bytes note containing formatting characters, emojis, and links', () => {
    // Construct a ~4000 byte note with multi-byte UTF-8, punctuation, markdown syntax
    const chunk = '🦎 [Link](https://example.com/test) <tag> *bold* `code` | & ';
    const repetitions = Math.floor(3900 / Buffer.byteLength(chunk));
    let longNote = chunk.repeat(repetitions);
    while (Buffer.byteLength(longNote) < 4000) {
      longNote += 'a';
    }
    expect(Buffer.byteLength(longNote)).toBe(4000);

    const escaped = escapeReportTableCell(longNote);
    expect(escaped).not.toContain('<tag>');
    expect(escaped).toContain('\\<tag\\>');
    expect(escaped).toContain('\\[Link\\]\\(https\\://example.com/test\\)');

    // Negative control: unescaped raw table containing active link/tag/bold/code tokens fails AST linting
    const rawControlMd = `| Note |\n| --- |\n| ${longNote} |\n`;
    const negControl = lintReportMarkdownWithAst(rawControlMd, tempDir, 'neg-4000');
    expect(negControl.status).toBe(1);
    expect(negControl.stderr).toContain('literal-report-cells');
    expect(negControl.stderr).toContain('Active cell token rejected:');
    expect(negControl.cells.length).toBeGreaterThan(0);

    // Escaped report table passes AST linting: status 0, zero active tokens, literal text preserved
    const escapedTableMd = `| Note |\n| --- |\n| ${escaped} |\n`;
    const result = lintReportMarkdownWithAst(escapedTableMd, tempDir, 'report-4000');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.cells.length).toBe(2);
    expect(result.cells[1]).toContain('[Link](https://example.com/test)');
    expect(result.cells[1]).toContain('<tag>');
    expect(result.cells[1]).toContain('*bold*');
    expect(result.cells[1]).toContain('`code`');
    expect(result.cells[1]).toContain('|');
    expect(result.cells[1]).toContain('&');
    expect(result.cells[1]).toContain('🦎');
  });
});
