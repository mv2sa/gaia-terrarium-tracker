'use strict';

const {
  FILE_SOFT_CAP,
  FILE_HARD_CAP,
  FUNCTION_MAX_SELF_LINES,
  FUNCTION_MAX_PARAMS,
  collectFileHotspots,
  collectFunctionHotspots,
  collectBundleHotspots,
  collectDocHotspots,
  compileHotspots,
  collectNearBudget,
  formatMarkdown,
  formatSummary,
  main
} = require('../scripts/audit-near-budget');

describe('audit-near-budget', () => {
  describe('file-size hotspots classification', () => {
    it('ignores files safely below the soft line cap (<800 lines)', () => {
      const result = collectFileHotspots({
        files: ['lib/small.js'],
        readFile: () => 'line\n'.repeat(500),
        fileSizeBaseline: { files: {} }
      });
      expect(result).toHaveLength(0);
    });

    it('classifies a file at or above soft cap (>=800 lines) as medium risk', () => {
      const result = collectFileHotspots({
        files: ['lib/medium.js'],
        readFile: () => 'line\n'.repeat(850),
        fileSizeBaseline: { files: {} }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/medium.js',
        measured: 850,
        ceiling: FILE_HARD_CAP,
        headroom: 350,
        softCap: FILE_SOFT_CAP,
        hardCap: FILE_HARD_CAP,
        baseline: null,
        risk: 'medium'
      });
      expect(result[0].reason).toContain('at/above soft cap');
    });

    it('classifies a file within 15% of hard cap (>=1020 lines) as high risk', () => {
      const result = collectFileHotspots({
        files: ['lib/near-hard.js'],
        readFile: () => 'line\n'.repeat(1050),
        fileSizeBaseline: { files: {} }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/near-hard.js',
        measured: 1050,
        ceiling: FILE_HARD_CAP,
        headroom: 150,
        risk: 'high'
      });
      expect(result[0].reason).toContain('within 15% of hard cap');
    });

    it('classifies a file at the 1200-line hard cap as critical risk with 0 headroom', () => {
      const result = collectFileHotspots({
        files: ['tests/cap.test.js'],
        readFile: () => 'line\n'.repeat(1200),
        fileSizeBaseline: { files: {} }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'tests/cap.test.js',
        measured: 1200,
        ceiling: FILE_HARD_CAP,
        headroom: 0,
        risk: 'critical'
      });
      expect(result[0].reason).toContain('at hard cap');
    });

    it('includes grandfathered baseline entry and measures headroom against baseline', () => {
      const result = collectFileHotspots({
        files: ['lib/grandfathered.js'],
        readFile: () => 'line\n'.repeat(1250),
        fileSizeBaseline: { files: { 'lib/grandfathered.js': 1300 } }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/grandfathered.js',
        measured: 1250,
        ceiling: 1300,
        headroom: 50,
        baseline: 1300,
        risk: 'critical'
      });
      expect(result[0].reason).toContain('grandfathered at cap');
    });

    it('classifies a file breaching its baseline limit as critical over-cap', () => {
      const result = collectFileHotspots({
        files: ['lib/breach.js'],
        readFile: () => 'line\n'.repeat(1350),
        fileSizeBaseline: { files: { 'lib/breach.js': 1300 } }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/breach.js',
        measured: 1350,
        ceiling: 1300,
        headroom: -50,
        risk: 'critical'
      });
      expect(result[0].reason).toContain('over-cap');
    });

    it('ignores non-code files such as markdown, lockfiles, and minified bundles', () => {
      const result = collectFileHotspots({
        files: ['docs/README.md', 'package-lock.json', 'public/vendor/chart.umd.min.js'],
        readFile: () => 'line\n'.repeat(900),
        fileSizeBaseline: { files: {} }
      });
      expect(result).toHaveLength(0);
    });

    it('surfaces unreadable tracked files as hotspots with status unreadable and logs a warning', () => {
      const warnSpy = jest.fn();
      const result = collectFileHotspots({
        files: ['lib/broken.js'],
        readFile: () => {
          throw new Error('EACCES: permission denied');
        },
        fileSizeBaseline: { files: {} },
        logger: { warn: warnSpy }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/broken.js',
        target: 'lib/broken.js',
        category: 'file',
        measured: null,
        ceiling: FILE_HARD_CAP,
        headroom: null,
        risk: 'high',
        status: 'unreadable'
      });
      expect(result[0].reason).toContain('unreadable file: EACCES: permission denied');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("unable to read tracked file 'lib/broken.js'")
      );
    });
  });

  describe('function complexity hotspots classification', () => {
    it('ignores named functions safely below 102 lines and with <=8 params', () => {
      const code = 'function safeFn(a, b) {\n' + '  const x = 1;\n'.repeat(50) + '}\n';
      const result = collectFunctionHotspots({
        complexityFiles: ['lib/sample.js'],
        readFile: () => code,
        complexityBaseline: { functions: {} }
      });
      expect(result).toHaveLength(0);
    });

    it('classifies a named function with length >= 102 lines as high risk', () => {
      const code = 'function nearCapFn(a) {\n' + '  console.log("x");\n'.repeat(105) + '}\n';
      const result = collectFunctionHotspots({
        complexityFiles: ['lib/near.js'],
        readFile: () => code,
        complexityBaseline: { functions: {} }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/near.js',
        name: 'nearCapFn',
        target: 'lib/near.js::nearCapFn',
        category: 'function',
        measured: 107,
        ceiling: FUNCTION_MAX_SELF_LINES,
        headroom: 13,
        risk: 'high'
      });
      expect(result[0].reason).toContain('within 15% of length cap');
    });

    it('classifies a named function with >8 params as high risk even if short', () => {
      const code = 'function manyParams(p1, p2, p3, p4, p5, p6, p7, p8, p9) {\n  return p1;\n}\n';
      const result = collectFunctionHotspots({
        complexityFiles: ['lib/params.js'],
        readFile: () => code,
        complexityBaseline: { functions: {} }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/params.js',
        name: 'manyParams',
        params: 9,
        risk: 'high'
      });
      expect(result[0].reason).toContain('excess params');
    });

    it('classifies a function at standard cap 120 lines as critical with 0 headroom', () => {
      // 1 line declaration + 118 statements + 1 closing brace = 120 lines
      const code = 'function atCap() {\n' + '  stmt();\n'.repeat(118) + '}\n';
      const result = collectFunctionHotspots({
        complexityFiles: ['lib/at-cap.js'],
        readFile: () => code,
        complexityBaseline: { functions: {} }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        name: 'atCap',
        measured: 120,
        ceiling: 120,
        headroom: 0,
        risk: 'critical'
      });
    });

    it('includes grandfathered functions from baseline even when under 102 lines', () => {
      const code = 'function legacyFn() {\n' + '  stmt();\n'.repeat(70) + '}\n';
      const result = collectFunctionHotspots({
        complexityFiles: ['lib/legacy.js'],
        readFile: () => code,
        complexityBaseline: { functions: { 'lib/legacy.js::legacyFn': 140 } }
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'lib/legacy.js',
        name: 'legacyFn',
        measured: 72,
        ceiling: 140,
        headroom: 68,
        baseline: 140,
        risk: 'medium'
      });
      expect(result[0].reason).toContain('grandfathered function');
    });

    it('ignores anonymous callbacks without a derived name', () => {
      const code = 'const items = [1, 2].map(function(x) {\n' + '  return x + 1;\n'.repeat(110) + '});\n';
      const result = collectFunctionHotspots({
        complexityFiles: ['lib/anon.js'],
        readFile: () => code,
        complexityBaseline: { functions: {} }
      });
      expect(result).toHaveLength(0);
    });

    it('ignores files not in scanned source paths (e.g. tests/)', () => {
      const code = 'function testHelper() {\n' + '  stmt();\n'.repeat(110) + '}\n';
      const result = collectFunctionHotspots({
        complexityFiles: ['tests/helper.test.js'],
        readFile: () => code,
        complexityBaseline: { functions: {} }
      });
      expect(result).toHaveLength(0);
    });
  });

  describe('bundle artifact hotspots classification', () => {
    it('reports bundle artifacts as not-built when dist/frontend is missing without failing', () => {
      const result = collectBundleHotspots({
        bundleBudgets: [
          { label: 'main app JS chunk', glob: 'assets/app-*.js', maxBytes: 433200 },
          { label: 'bundled CSS', glob: 'index.css', maxBytes: 176800 }
        ],
        distBuiltImpl: () => false
      });
      expect(result).toHaveLength(2);
      expect(result.find(r => r.label === 'main app JS chunk')).toMatchObject({
        label: 'main app JS chunk',
        category: 'bundle',
        status: 'not-built',
        risk: 'not-built',
        measured: null,
        headroom: null
      });
      expect(result.find(r => r.label === 'bundled CSS')).toMatchObject({
        label: 'bundled CSS',
        status: 'not-built',
        risk: 'not-built'
      });
    });

    it('ignores bundle artifacts with >= 10% headroom', () => {
      const result = collectBundleHotspots({
        bundleBudgets: [
          { label: 'ample bundle', glob: 'assets/ample-*.js', maxBytes: 100000 }
        ],
        distBuiltImpl: () => true,
        sizeOfGlobImpl: () => ({ bytes: 85000, matched: 1 }) // 15% headroom
      });
      expect(result).toHaveLength(0);
    });

    it('enforces exact 10% measured-relative boundary (measured 100,000 with ceiling 110,000 is not flagged, while sub-10% is flagged)', () => {
      const atBoundary = collectBundleHotspots({
        bundleBudgets: [{ label: 'boundary', glob: 'boundary.js', maxBytes: 110000 }],
        distBuiltImpl: () => true,
        sizeOfGlobImpl: () => ({ bytes: 100000, matched: 1 })
      });
      expect(atBoundary).toHaveLength(0);

      const subBoundaryMeasured = collectBundleHotspots({
        bundleBudgets: [{ label: 'sub-boundary', glob: 'boundary.js', maxBytes: 110000 }],
        distBuiltImpl: () => true,
        sizeOfGlobImpl: () => ({ bytes: 100001, matched: 1 })
      });
      expect(subBoundaryMeasured).toHaveLength(1);

      const subBoundaryCeiling = collectBundleHotspots({
        bundleBudgets: [{ label: 'tight-ceiling', glob: 'boundary.js', maxBytes: 109999 }],
        distBuiltImpl: () => true,
        sizeOfGlobImpl: () => ({ bytes: 100000, matched: 1 })
      });
      expect(subBoundaryCeiling).toHaveLength(1);
    });

    it('includes bundle artifacts with < 10% headroom as high risk', () => {
      const result = collectBundleHotspots({
        bundleBudgets: [
          { label: 'tight bundle', glob: 'assets/tight-*.js', maxBytes: 100000 }
        ],
        distBuiltImpl: () => true,
        sizeOfGlobImpl: () => ({ bytes: 92000, matched: 1 }) // 8.7% of measured headroom
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        label: 'tight bundle',
        category: 'bundle',
        measured: 92000,
        ceiling: 100000,
        headroom: 8000,
        headroomPct: '8.7%',
        status: 'near-budget',
        risk: 'high'
      });
    });

    it('includes bundle artifacts over budget as critical risk', () => {
      const result = collectBundleHotspots({
        bundleBudgets: [
          { label: 'blown bundle', glob: 'assets/blown-*.js', maxBytes: 100000 }
        ],
        distBuiltImpl: () => true,
        sizeOfGlobImpl: () => ({ bytes: 105000, matched: 1 }) // -5000 bytes headroom
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        label: 'blown bundle',
        measured: 105000,
        ceiling: 100000,
        headroom: -5000,
        status: 'over-budget',
        risk: 'critical'
      });
      expect(result[0].reason).toContain('over-budget by 5000 bytes');
    });

    it('reports built budget with no matched file as high risk missing match', () => {
      const result = collectBundleHotspots({
        bundleBudgets: [
          { label: 'missing match', glob: 'assets/missing-*.js', maxBytes: 100000 }
        ],
        distBuiltImpl: () => true,
        sizeOfGlobImpl: () => ({ bytes: 0, matched: 0 })
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        label: 'missing match',
        status: 'not-matched',
        risk: 'high'
      });
      expect(result[0].reason).toContain('no built file matched');
    });
  });

  describe('docs context-budget hotspots classification', () => {
    it('Tier 1: ignores docs with >=10 lines of headroom', () => {
      const result = collectDocHotspots({
        docsBudgets: { 'AGENTS.md': 120 },
        docsRatcheted: [],
        docsSizes: { 'AGENTS.md': 105 } // 15 lines headroom
      });
      expect(result).toHaveLength(0);
    });

    it('Tier 1: includes docs with <10 lines of headroom as high risk', () => {
      const result = collectDocHotspots({
        docsBudgets: { 'AGENTS.md': 120 },
        docsRatcheted: [],
        docsSizes: { 'AGENTS.md': 115 } // 5 lines headroom
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'AGENTS.md',
        category: 'doc',
        tier: 1,
        measured: 115,
        ceiling: 120,
        headroom: 5,
        risk: 'high'
      });
      expect(result[0].reason).toContain('headroom < 10 lines');
    });

    it('Tier 1: includes docs exceeding budget as critical risk', () => {
      const result = collectDocHotspots({
        docsBudgets: { 'AGENTS.md': 120 },
        docsRatcheted: [],
        docsSizes: { 'AGENTS.md': 122 } // -2 lines headroom
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'AGENTS.md',
        tier: 1,
        measured: 122,
        ceiling: 120,
        headroom: -2,
        risk: 'critical'
      });
    });

    it('Tier 2: ignores ratcheted docs that have shrunk below baseline', () => {
      const result = collectDocHotspots({
        docsBudgets: {},
        docsRatcheted: ['DESIGN.md'],
        docsBaseline: { files: { 'DESIGN.md': 400 } },
        docsSizes: { 'DESIGN.md': 380 } // shrunk, 20 lines headroom
      });
      expect(result).toHaveLength(0);
    });

    it('Tier 2: includes ratcheted docs at baseline (0 headroom) as high risk', () => {
      const result = collectDocHotspots({
        docsBudgets: {},
        docsRatcheted: ['DESIGN.md'],
        docsBaseline: { files: { 'DESIGN.md': 400 } },
        docsSizes: { 'DESIGN.md': 400 } // exactly at baseline
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'DESIGN.md',
        category: 'doc',
        tier: 2,
        measured: 400,
        ceiling: 400,
        headroom: 0,
        baseline: 400,
        risk: 'high'
      });
      expect(result[0].reason).toContain('0 headroom');
    });

    it('Tier 2: includes ratcheted docs exceeding baseline as critical risk', () => {
      const result = collectDocHotspots({
        docsBudgets: {},
        docsRatcheted: ['DESIGN.md'],
        docsBaseline: { files: { 'DESIGN.md': 400 } },
        docsSizes: { 'DESIGN.md': 405 } // grew beyond baseline
      });
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        file: 'DESIGN.md',
        tier: 2,
        measured: 405,
        ceiling: 400,
        headroom: -5,
        risk: 'critical'
      });
    });
  });

  describe('unified ranking and tie-breaking', () => {
    it('ranks hotspots by risk/headroom ratio ascending, tie-breaking by target path', () => {
      const files = [
        { file: 'lib/b.js', target: 'lib/b.js', category: 'file', measured: 1190, ceiling: 1200, headroom: 10, headroomRatio: 10 / 1200, risk: 'high' },
        { file: 'lib/a.js', target: 'lib/a.js', category: 'file', measured: 1200, ceiling: 1200, headroom: 0, headroomRatio: 0, risk: 'critical' }
      ];
      const functions = [
        { file: 'server.js', target: 'server.js::zeroFn', category: 'function', measured: 120, ceiling: 120, headroom: 0, headroomRatio: 0, risk: 'critical' },
        { file: 'server.js', target: 'server.js::nearFn', category: 'function', measured: 115, ceiling: 120, headroom: 5, headroomRatio: 5 / 120, risk: 'high' }
      ];
      const docs = [
        { file: 'DESIGN.md', target: 'DESIGN.md', category: 'doc', measured: 400, ceiling: 400, headroom: 0, headroomRatio: 0, risk: 'high' }
      ];
      const bundles = [
        { label: 'bundle-app', target: 'bundle-app', category: 'bundle', measured: 95000, ceiling: 100000, headroom: 5000, headroomRatio: 0.05, risk: 'high' },
        { label: 'bundle-unbuilt', target: 'bundle-unbuilt', category: 'bundle', measured: null, ceiling: 100000, headroom: null, headroomRatio: null, risk: 'not-built' }
      ];

      const ranked = compileHotspots({ files, functions, bundles, docs });

      // Check that all 0-headroom items come before positive headroom items
      expect(ranked[0].headroomRatio).toBe(0);
      expect(ranked[1].headroomRatio).toBe(0);
      expect(ranked[2].headroomRatio).toBe(0);

      // Ties sorted alphabetically by target:
      // 'DESIGN.md' < 'lib/a.js' < 'server.js::zeroFn'
      expect(ranked[0].target).toBe('DESIGN.md');
      expect(ranked[1].target).toBe('lib/a.js');
      expect(ranked[2].target).toBe('server.js::zeroFn');

      // Next is lib/b.js (10/1200 = 0.00833) < server.js::nearFn (5/120 = 0.0416) < bundle-app (0.05)
      expect(ranked[3].target).toBe('lib/b.js');
      expect(ranked[4].target).toBe('server.js::nearFn');
      expect(ranked[5].target).toBe('bundle-app');

      // Not-built bundle artifact is at the end
      expect(ranked[6].target).toBe('bundle-unbuilt');
      expect(ranked[6].risk).toBe('not-built');
    });
  });

  describe('collectNearBudget() composite integration', () => {
    it('returns a structured object with generatedFrom, files, functions, bundles, docs, and hotspots', () => {
      const inventory = collectNearBudget({
        generatedFrom: 'abc1234',
        files: ['lib/over.js', 'lib/under.js'],
        readFile: f => {
          if (f.endsWith('over.js')) return 'const x = 1;\n'.repeat(900);
          if (f.endsWith('under.js')) return 'const x = 1;\n'.repeat(300);
          return '';
        },
        fileSizeBaseline: { files: {} },
        complexityFiles: [],
        bundleBudgets: [],
        docsBudgets: {},
        docsRatcheted: []
      });

      expect(inventory).toMatchObject({
        generatedFrom: 'abc1234',
        files: expect.any(Array),
        functions: expect.any(Array),
        bundles: expect.any(Array),
        docs: expect.any(Array),
        hotspots: expect.any(Array),
        summary: expect.any(Object)
      });
      expect(inventory.files).toHaveLength(1);
      expect(inventory.files[0].file).toBe('lib/over.js');
      expect(inventory.hotspots).toHaveLength(1);
      expect(inventory.summary.totalCount).toBe(1);
    });
  });

  describe('output formats and CLI behavior', () => {
    const sampleData = {
      generatedFrom: 'commit-hash',
      files: [
        { file: 'lib/app.js', target: 'lib/app.js', category: 'file', measured: 1100, ceiling: 1200, headroom: 100, headroomRatio: 100 / 1200, risk: 'high', reason: 'within 15% of hard cap' }
      ],
      functions: [
        { file: 'lib/app.js', name: 'bigFn', target: 'lib/app.js::bigFn', category: 'function', measured: 110, ceiling: 120, headroom: 10, headroomRatio: 10 / 120, risk: 'high', reason: 'within 15% of length cap' }
      ],
      bundles: [
        { label: 'app-bundle', glob: 'app-*.js', target: 'app-bundle', category: 'bundle', measured: 95000, ceiling: 100000, headroom: 5000, headroomRatio: 0.05, headroomPct: '5.0%', risk: 'high', reason: 'headroom < 10%' }
      ],
      docs: [
        { file: 'DESIGN.md', target: 'DESIGN.md', category: 'doc', tier: 2, measured: 400, ceiling: 400, headroom: 0, headroomRatio: 0, baseline: 400, risk: 'high', reason: 'Tier-2 at ratcheted baseline (0 headroom)' }
      ]
    };
    sampleData.hotspots = compileHotspots(sampleData);

    it('formatMarkdown outputs a markdown table with header and columns', () => {
      const md = formatMarkdown(sampleData);
      expect(md).toContain('# Near-Budget Hotspot Inventory');
      expect(md).toContain('Generated from: `commit-hash`');
      expect(md).toContain('| Rank | Risk | Category | Target | Measured | Ceiling | Headroom | Notes |');
      expect(md).toContain('`DESIGN.md`');
      expect(md).toContain('`lib/app.js`');
      expect(md).toContain('`lib/app.js::bigFn`');
      expect(md).toContain('`app-bundle`');
    });

    it('formatMarkdown and formatSummary handle unreadable files gracefully', () => {
      const unreadableData = {
        generatedFrom: 'test',
        files: [{
          file: 'lib/unreadable.js',
          target: 'lib/unreadable.js',
          category: 'file',
          measured: null,
          ceiling: 1200,
          headroom: null,
          headroomRatio: null,
          risk: 'high',
          reason: 'unreadable file: EACCES',
          status: 'unreadable'
        }],
        functions: [],
        bundles: [],
        docs: []
      };
      unreadableData.hotspots = compileHotspots(unreadableData);
      const md = formatMarkdown(unreadableData);
      expect(md).toContain('| `lib/unreadable.js` | unreadable | 1200 lines | N/A |');
      const summary = formatSummary(unreadableData);
      expect(summary).toContain('lib/unreadable.js — unreadable/1200 (unreadable)');
    });

    it('formatMarkdown handles 0 hotspots gracefully', () => {
      const md = formatMarkdown({ generatedFrom: 'clean', files: [], functions: [], bundles: [], docs: [], hotspots: [] });
      expect(md).toContain('No near-budget hotspots detected.');
    });

    it('formatSummary outputs concise human text', () => {
      const summary = formatSummary(sampleData);
      expect(summary).toContain('Near-budget inventory:');
      expect(summary).toContain('- Files: 1 hotspot(s)');
      expect(summary).toContain('- Functions: 1 hotspot(s)');
      expect(summary).toContain('- Bundles: 1 hotspot(s)');
      expect(summary).toContain('- Docs: 1 hotspot(s)');
      expect(summary).toContain('Total: 4 hotspot(s)');
    });

    it('main() with --json outputs valid JSON matching the required schema', () => {
      const logs = [];
      const exits = [];
      main({
        argv: ['--json'],
        logger: { log: msg => logs.push(msg), error: msg => logs.push(msg) },
        exit: code => exits.push(code),
        generatedFrom: 'mock-sha',
        files: [],
        complexityFiles: [],
        bundleBudgets: [],
        docsBudgets: {},
        docsRatcheted: []
      });

      expect(exits).toEqual([0]);
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]);
      expect(parsed).toMatchObject({
        generatedFrom: 'mock-sha',
        files: [],
        functions: [],
        bundles: [],
        docs: []
      });
    });

    it('main() with --fail exits 1 when hotspots exist and 0 when none exist', () => {
      const exitsWithHotspots = [];
      main({
        argv: ['--fail'],
        logger: { log: () => {}, error: () => {} },
        exit: code => exitsWithHotspots.push(code),
        files: ['lib/big.js'],
        readFile: () => 'line\n'.repeat(900),
        fileSizeBaseline: { files: {} },
        complexityFiles: [],
        bundleBudgets: [],
        docsBudgets: {},
        docsRatcheted: []
      });
      expect(exitsWithHotspots).toEqual([1]);

      const exitsWithoutHotspots = [];
      main({
        argv: ['--fail'],
        logger: { log: () => {}, error: () => {} },
        exit: code => exitsWithoutHotspots.push(code),
        files: ['lib/tiny.js'],
        readFile: () => 'line\n'.repeat(50),
        fileSizeBaseline: { files: {} },
        complexityFiles: [],
        bundleBudgets: [],
        docsBudgets: {},
        docsRatcheted: []
      });
      expect(exitsWithoutHotspots).toEqual([0]);
    });

    it('main() without --fail exits 0 even when hotspots exist', () => {
      const exits = [];
      main({
        argv: ['--markdown'],
        logger: { log: () => {}, error: () => {} },
        exit: code => exits.push(code),
        files: ['lib/big.js'],
        readFile: () => 'line\n'.repeat(900),
        fileSizeBaseline: { files: {} },
        complexityFiles: [],
        bundleBudgets: [],
        docsBudgets: {},
        docsRatcheted: []
      });
      expect(exits).toEqual([0]);
    });
  });
});
