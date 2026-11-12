'use strict';

const path = require('path');
const { createCoverageMap } = require('istanbul-lib-coverage');
const { evaluateCoverage, COVERAGE_POLICY, GLUE_POLICY, isGlue } = require('../scripts/local-ci/node-coverage');
const guard = require('../scripts/check-coverage-ignores');
const design = require('../scripts/check-design-drift');

const root = path.resolve('/synthetic-checkout');
const loc = line => ({ start: { line, column: 0 }, end: { line, column: 10 } });

function fileCoverage(name, hits = 1, count = 1) {
  const data = { path: path.join(root, name), s: {}, f: {}, b: {}, statementMap: {}, fnMap: {}, branchMap: {} };
  for (let i = 0; i < count; i++) {
    data.s[i] = hits;
    data.f[i] = hits;
    data.b[i] = [hits, hits];
    data.statementMap[i] = loc(i + 1);
    data.fnMap[i] = { name: `f${i}`, decl: loc(i + 1), loc: loc(i + 1) };
    data.branchMap[i] = { type: 'if', loc: loc(i + 1), locations: [loc(i + 1), loc(i + 1)] };
  }
  return data;
}

function evaluate(entries, expectedFiles = Object.keys(entries), policy = {}) {
  return evaluateCoverage({
    coverageMap: entries,
    expectedFiles,
    policy: { ...COVERAGE_POLICY, rootDir: root, ...policy }
  });
}

describe('Gandalf GD-04 Two-Tier Risk-Based Coverage and Governance', () => {
  describe('glue classification and critical boundary rules', () => {
    it('classifies pure composition/mount wiring files as glue', () => {
      const pureGlue = ['lib/runtime-context.js'];
      for (const f of pureGlue) {
        expect(isGlue(f)).toBe(true);
      }
    });

    it('strictly excludes auth/security wiring from glue tier', () => {
      const securityWiring = [
        'lib/create-app.js',
        'lib/server-app-runtime.js',
        'lib/server-route-wiring.js',
        'lib/route-wiring/protected-resident-profile-routes.js',
        'lib/route-wiring/machine-routes.js',
        'lib/route-wiring/passkey-auth-routes.js',
        'lib/route-wiring/passkey-signin-wiring.js',
        'lib/route-wiring/passkey-registration-wiring.js',
        'lib/route-wiring/passkey-reauth-wiring.js',
        'lib/server-wiring/sensor-authority-group.js',
        'lib/server-wiring/restored-installation-group.js'
      ];
      for (const f of securityWiring) {
        expect(isGlue(f)).toBe(false);
        const data = fileCoverage(f, 1, 100);
        for (let i = 0; i < 6; i++) data.s[i] = 0;
        expect(evaluate({ [f]: data }).groups.backend.pass).toBe(false);
      }
    });

    it('unknown future wiring is core even when its filename suggests mechanical glue', () => {
      for (const file of ['lib/server-wiring/future-glue.js', 'lib/route-wiring/future-mount.js']) {
        expect(isGlue(file)).toBe(false);
        const data = fileCoverage(file, 1, 100);
        for (let i = 0; i < 6; i++) data.s[i] = 0;
        expect(evaluate({ [file]: data }).groups.backend.pass).toBe(false);
      }
    });

    it('enforces that route filenames alone NEVER become glue (routes remain backend)', () => {
      const routes = [
        'routes/auth.js',
        'routes/sensors.js',
        'routes/backup.js',
        'routes/wiring.js',
        'routes/api/v1/status.js'
      ];
      for (const r of routes) {
        expect(isGlue(r)).toBe(false);
      }
    });

    it('keeps core lib modules in the backend tier rather than classifying them as glue', () => {
      const coreLib = [
        'lib/authorization.js',
        'lib/services/auth.js',
        'lib/services/backup.js',
        'lib/restore-apply.js',
        'lib/sensor-authority-store-v10.js'
      ];
      for (const f of coreLib) {
        expect(isGlue(f)).toBe(false);
      }
    });
  });

  describe('two-tier coverage policy enforcement', () => {
    it('requires 95% for backend core while permitting 98/95/98/98 for glue', () => {
      expect(COVERAGE_POLICY.backend).toEqual({ statements: 95, branches: 95, functions: 95, lines: 95 });
      expect(COVERAGE_POLICY.glue).toEqual({ statements: 98, branches: 95, functions: 98, lines: 98 });
      expect(GLUE_POLICY).toEqual({ statements: 98, branches: 95, functions: 98, lines: 98 });
      expect(COVERAGE_POLICY.expanded).toEqual({ statements: 90, branches: 85, functions: 90, lines: 90 });

      // Core file at 100% passes
      const coreData = fileCoverage('lib/services/auth.js', 1, 100);
      // Glue file with 99/100 statements (99%), 96/100 branches (96%) -> passes glue (98/95)
      const glueData = fileCoverage('lib/runtime-context.js', 1, 100);
      glueData.s[0] = 0; // 99% statements
      glueData.b[0][0] = 0; // 199/200 branches = 99.5%

      const map = {
        'lib/services/auth.js': coreData,
        'lib/runtime-context.js': glueData
      };
      const result = evaluate(map);
      expect(result.pass).toBe(true);
      expect(result.groups.backend.pass).toBe(true);
      expect(result.groups.glue.pass).toBe(true);
      expect(result.groups.backend.files).toBe(1);
      expect(result.groups.glue.files).toBe(1);
    });

    it('rejects a core backend file below 95% coverage', () => {
      const coreData = fileCoverage('lib/services/auth.js', 1, 100);
      for (let i = 0; i < 6; i++) coreData.b[i] = [0, 0]; // 188/200 branches = 94%
      const glueData = fileCoverage('lib/runtime-context.js', 1, 100);

      const result = evaluate({
        'lib/services/auth.js': coreData,
        'lib/runtime-context.js': glueData
      });
      expect(result.pass).toBe(false);
      expect(result.groups.backend.pass).toBe(false);
      expect(result.groups.glue.pass).toBe(true);
      expect(result.errors).toContainEqual(expect.stringContaining('COVERAGE_THRESHOLD: backend.branches'));
    });

    it('rejects security wiring below 95% because it is core backend, not glue', () => {
      // Machine routes is excluded from glue
      const machineWiring = fileCoverage('lib/route-wiring/machine-routes.js', 1, 100);
      for (let i = 0; i < 6; i++) machineWiring.s[i] = 0; // 94% statements
      const result = evaluate({
        'lib/route-wiring/machine-routes.js': machineWiring
      });
      expect(result.pass).toBe(false);
      expect(result.groups.backend.pass).toBe(false);
      expect(result.groups.backend.files).toBe(1);
      expect(result.groups.glue.files).toBe(0);
      expect(result.errors).toContainEqual(expect.stringContaining('COVERAGE_THRESHOLD: backend.statements 94 < 95'));
    });

    it('rejects glue file falling below glue policy thresholds', () => {
      const coreData = fileCoverage('lib/services/auth.js', 1, 100);
      const glueData = fileCoverage('lib/runtime-context.js', 1, 100);
      // Drop branch coverage below 95% (e.g. 15 branches uncovered -> 170/200 = 85% < 95%)
      for (let i = 0; i < 15; i++) {
        glueData.b[i][0] = 0;
        glueData.b[i][1] = 0;
      }

      const result = evaluate({
        'lib/services/auth.js': coreData,
        'lib/runtime-context.js': glueData
      });
      expect(result.pass).toBe(false);
      expect(result.groups.backend.pass).toBe(true);
      expect(result.groups.glue.pass).toBe(false);
      expect(result.errors).toContainEqual(expect.stringContaining('COVERAGE_THRESHOLD: glue.branches'));
    });

    it('enforces MISSING_COVERAGE_SOURCE for any expected file whether core or glue', () => {
      const result = evaluate(
        { 'lib/services/auth.js': fileCoverage('lib/services/auth.js') },
        ['lib/services/auth.js', 'lib/route-wiring/media-care-routes.js']
      );
      expect(result.pass).toBe(false);
      expect(result.errors).toContain('MISSING_COVERAGE_SOURCE: lib/route-wiring/media-care-routes.js');
    });

    it('ratchets expanded coverage threshold to 90/85/90/90', () => {
      // Core backend 100%, scripts at 80% bringing expanded total to ~89% statements (< 90%)
      const core = fileCoverage('lib/a.js', 1, 10);
      const script = fileCoverage('scripts/tool.js', 0, 10);
      const result = evaluate({ 'lib/a.js': core, 'scripts/tool.js': script });
      expect(result.pass).toBe(false);
      expect(result.groups.backend.pass).toBe(true);
      expect(result.groups.expanded.pass).toBe(false);
      expect(result.errors).toContainEqual(expect.stringContaining('COVERAGE_THRESHOLD: expanded.statements 50 < 90'));
    });
  });

  describe('coverage-ignores hardening', () => {
    it('flags an ignore immediately before an arrow function assignment', () => {
      const arrowSnippet = '/* istanbul ignore next -- reason */\nconst handler = (req, res) => res.send();';
      const v = guard.findFileViolations('lib/route-wiring/test.js', arrowSnippet);
      expect(v.length).toBeGreaterThan(0);
      expect(v[0].message).toContain('precedes a function/class declaration');
    });

    it('flags an ignore before an async arrow function assignment', () => {
      const asyncArrow = '/* istanbul ignore next -- reason */\nconst processData = async ({ a, b }) => a + b;';
      const v = guard.findFileViolations('lib/route-wiring/test.js', asyncArrow);
      expect(v.length).toBeGreaterThan(0);
      expect(v[0].message).toContain('precedes a function/class declaration');
    });

    it('permits narrow default-parameter ignores embedded inside arrow function parameter lists', () => {
      const narrowParam = 'const calc = (a, /* istanbul ignore next -- defensive default */ b = 1) => a + b;';
      const v = guard.findFileViolations('lib/route-wiring/test.js', narrowParam);
      expect(v).toEqual([]);
    });

    it('caps total justified JS coverage ignores at 125', () => {
      expect(guard.MAX_JUSTIFIED_IGNORES).toBe(125);
      let content = '';
      for (let i = 0; i < 126; i++) {
        content += `/* istanbul ignore next -- reason ${i} */\nconst x${i} = 1;\n`;
      }
      const r = guard.checkCoverageIgnores({ files: ['lib/test.js'], readFile: () => content });
      expect(r.ok).toBe(false);
      expect(r.violations.some(v => v.message.includes('exceeds ratcheted ceiling (125)'))).toBe(true);
    });

    it('scans Python pragmas, rejects bare pragmas and whole-function pragmas, and admits justified import fallbacks', () => {
      expect(guard.MAX_PYTHON_PRAGMAS).toBe(10);

      // Bare pragma rejected
      const barePy = 'if not ready:  # pragma: no cover\n  sys.exit(1)\n';
      const r1 = guard.checkCoverageIgnores({ files: ['sensors/test.py'], readFile: () => barePy });
      expect(r1.ok).toBe(false);
      expect(r1.violations.some(v => v.message.includes('has no justification'))).toBe(true);

      // Whole function pragma rejected
      const defPy = 'def dead_code():  # pragma: no cover -- unused\n  pass\n';
      const r2 = guard.checkCoverageIgnores({ files: ['sensors/test.py'], readFile: () => defPy });
      expect(r2.ok).toBe(false);
      expect(r2.violations.some(v => v.message.includes('whole-function ignore'))).toBe(true);

      // Justified inline reason accepted
      const justifiedPy = 'if False:  # pragma: no cover -- unreachable hardware mock\n  pass\n';
      const r3 = guard.checkCoverageIgnores({ files: ['sensors/test.py'], readFile: () => justifiedPy });
      expect(r3.ok).toBe(true);

      // Standard import fallback accepted
      const importFallback = 'try:\n  import x\nexcept ImportError:  # pragma: no cover\n  import y\n';
      const r4 = guard.checkCoverageIgnores({ files: ['sensors/test.py'], readFile: () => importFallback });
      expect(r4.ok).toBe(true);
    });

    it('passes on all checked-in repository files', () => {
      const realResult = guard.checkCoverageIgnores({ files: guard.defaultTrackedFiles() });
      expect(realResult.ok).toBe(true);
      expect(realResult.violations).toEqual([]);
    });
  });

  describe('design-drift trigger calibration', () => {
    it('does NOT treat non-visual test runner or governance configs as design surfaces', () => {
      const nonVisual = [
        'AGENTS.md',
        '.github/copilot-instructions.md',
        'vitest.config.js',
        'vitest.config.mjs',
        'vitest.config.cjs'
      ];
      expect(design.designFilesFor(nonVisual)).toEqual([]);
    });

    it('preserves all genuine visual and UI surfaces', () => {
      const visualSurfaces = [
        'public/index.html',
        'public/index.css',
        'public/app.js',
        'public/app/features/trends/chart.js',
        'lib/services/auth.js',
        'vite.config.mjs',
        'vite.config.js',
        'tests/visual/login-layout.spec.js',
        'playwright.config.js',
        'DESIGN.md'
      ];
      expect(design.designFilesFor(visualSurfaces)).toEqual(visualSurfaces);
    });
  });
});
