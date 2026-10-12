'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  tokenizePath,
  parsePath,
  canonicalizePath,
  getPathMetrics,
  normalizeFill,
  normalizeTransform,
  getShapeSignature,
  comparePathGeometry,
  canonicalGeometryEquals,
  alignShapes,
  flattenCubicSegment,
  flattenPath,
  detectSuspectGeometry,
  extractSvgPaths
} = require('../tools/gaia-shape-review/path-utils');

describe('Gaia Shape Review - Path Utilities & Detector (Phase 1)', () => {
  describe('Module environment compatibility', () => {
    test('exports CommonJS API and attaches to global/root in browser mode', () => {
      expect(typeof parsePath).toBe('function');
      expect(typeof alignShapes).toBe('function');
      expect(typeof detectSuspectGeometry).toBe('function');

      // Test browser attachment via factory simulation
      const mockGlobal = {};
      const code = fs.readFileSync(path.join(__dirname, '../tools/gaia-shape-review/path-utils.js'), 'utf8');
      // eslint-disable-next-line no-new-func
      const fn = new Function('module', 'globalThis', code);
      fn({}, mockGlobal);
      expect(mockGlobal.GaiaPathUtils).toBeDefined();
      expect(typeof mockGlobal.GaiaPathUtils.parsePath).toBe('function');
    });
  });

  describe('Path parsing, error handling, and command normalization', () => {
    test('relative parsing: converts relative m, l, c, z to absolute segments', () => {
      const d = 'm 10 20 l 30 40 c 5 5 10 10 15 15 z';
      const parsed = parsePath(d);

      expect(parsed.ok).toBe(true);
      expect(parsed.errors).toHaveLength(0);
      expect(parsed.segments).toHaveLength(4);

      // Initial m is treated as absolute (10, 20)
      expect(parsed.segments[0]).toMatchObject({
        type: 'M',
        start: { x: 10, y: 20 },
        end: { x: 10, y: 20 },
        sourceCmd: 'm'
      });

      // l 30 40 -> (10+30, 20+40) = (40, 60)
      expect(parsed.segments[1]).toMatchObject({
        type: 'L',
        start: { x: 10, y: 20 },
        end: { x: 40, y: 60 },
        sourceCmd: 'l'
      });

      // c 5 5 10 10 15 15 -> cp1 (45, 65), cp2 (50, 70), end (55, 75)
      expect(parsed.segments[2]).toMatchObject({
        type: 'C',
        start: { x: 40, y: 60 },
        cp1: { x: 45, y: 65 },
        cp2: { x: 50, y: 70 },
        end: { x: 55, y: 75 },
        sourceCmd: 'c'
      });

      // z closes back to (10, 20)
      expect(parsed.segments[3]).toMatchObject({
        type: 'Z',
        start: { x: 55, y: 75 },
        end: { x: 10, y: 20 }
      });
    });

    test('H/V: normalizes absolute and relative H/V commands to line segments', () => {
      const d = 'M 10 10 H 50 V 60 h 20 v -10 Z';
      const parsed = parsePath(d);

      expect(parsed.ok).toBe(true);
      expect(parsed.segments).toHaveLength(6);

      // H 50 -> (50, 10)
      expect(parsed.segments[1]).toMatchObject({
        type: 'L',
        start: { x: 10, y: 10 },
        end: { x: 50, y: 10 },
        sourceCmd: 'H'
      });

      // V 60 -> (50, 60)
      expect(parsed.segments[2]).toMatchObject({
        type: 'L',
        start: { x: 50, y: 10 },
        end: { x: 50, y: 60 },
        sourceCmd: 'V'
      });

      // h 20 -> (70, 60)
      expect(parsed.segments[3]).toMatchObject({
        type: 'L',
        start: { x: 50, y: 60 },
        end: { x: 70, y: 60 },
        sourceCmd: 'h'
      });

      // v -10 -> (70, 50)
      expect(parsed.segments[4]).toMatchObject({
        type: 'L',
        start: { x: 70, y: 60 },
        end: { x: 70, y: 50 },
        sourceCmd: 'v'
      });
    });

    test('repeats: handles repeated coordinate groups and implicit L after M', () => {
      // M x y followed by implicit pairs -> implicit L
      const d1 = 'M 0 0 10 10 20 20';
      const parsed1 = parsePath(d1);

      expect(parsed1.segments).toHaveLength(3);
      expect(parsed1.segments[0].type).toBe('M');
      expect(parsed1.segments[1]).toMatchObject({ type: 'L', end: { x: 10, y: 10 }, sourceCmd: 'L' });
      expect(parsed1.segments[2]).toMatchObject({ type: 'L', end: { x: 20, y: 20 }, sourceCmd: 'L' });

      // Repeated C arguments (12 coordinates = 2 cubic segments)
      const d2 = 'M 0 0 C 1 1 2 2 3 3  4 4 5 5 6 6';
      const parsed2 = parsePath(d2);

      expect(parsed2.segments).toHaveLength(3);
      expect(parsed2.segments[1]).toMatchObject({ type: 'C', end: { x: 3, y: 3 } });
      expect(parsed2.segments[2]).toMatchObject({ type: 'C', end: { x: 6, y: 6 } });
    });

    test('unsupported command: discloses S, Q, T, A without silent misparse or crashing', () => {
      const d = 'M 0 0 Q 50 50 100 0 A 10 10 0 0 0 20 20 Z';
      const parsed = parsePath(d);

      expect(parsed.ok).toBe(false);
      expect(parsed.unsupported).toContain('Q');
      expect(parsed.unsupported).toContain('A');
      expect(parsed.segments.some(s => s.type === 'unsupported')).toBe(true);

      const comparison = comparePathGeometry(d, 'M 0 0 L 100 0');
      expect(comparison.category).toBe('unsupported');
    });

    test('probe 1: parsePath("M 0 0 X 10 10") flags unrecognized character and does not parse orphaned coordinates as geometry', () => {
      const parsed = parsePath('M 0 0 X 10 10');
      expect(parsed.ok).toBe(false);
      expect(parsed.errors.length).toBeGreaterThan(0);
      expect(parsed.errors.some(e => e.includes('X'))).toBe(true);
      // Only the M 0 0 segment is created; subsequent numbers 10 10 are not treated as implicit L
      expect(parsed.segments).toHaveLength(1);
      expect(parsed.segments[0].type).toBe('M');
    });

    test('probe 2: parsePath("M 0 0 C 1 2 3") flags incomplete cubic coordinates without truncating', () => {
      const parsed = parsePath('M 0 0 C 1 2 3');
      expect(parsed.ok).toBe(false);
      expect(parsed.errors.length).toBeGreaterThan(0);
      expect(parsed.errors.some(e => e.includes('Command C requires at least 6 coordinates'))).toBe(true);
      // C segment was not partially constructed
      expect(parsed.segments).toHaveLength(1);
      expect(parsed.segments[0].type).toBe('M');
    });

    test('probe 3: parsePath("M") flags missing coordinate pair and produces no segments', () => {
      const parsed = parsePath('M');
      expect(parsed.ok).toBe(false);
      expect(parsed.errors.length).toBeGreaterThan(0);
      expect(parsed.errors.some(e => e.includes('Command M requires at least one coordinate pair'))).toBe(true);
      expect(parsed.segments).toHaveLength(0);
    });

    test('downstream behavior on invalid syntax: canonicalizePath, comparePathGeometry, detectSuspectGeometry', () => {
      const badPath = 'M 0 0 X 10 10';

      // canonicalizePath returns null on invalid syntax
      expect(canonicalizePath(badPath)).toBeNull();

      // comparePathGeometry discloses invalid syntax
      const comp = comparePathGeometry(badPath, 'M 0 0 L 10 10');
      expect(comp.category).toBe('unsupported');
      expect(comp.identical).toBe(false);
      expect(comp.reason).toMatch(/Path syntax is invalid/);

      // detectSuspectGeometry discloses invalid_path findings without operating on partial geometry
      const findings = detectSuspectGeometry(badPath);
      expect(findings.length).toBeGreaterThan(0);
      expect(findings.every(f => f.type === 'invalid_path')).toBe(true);
      expect(findings[0].severity).toBe('error');
    });
  });

  describe('Path metrics and canonicalization', () => {
    test('metrics: accurately tallies anchors, cubics, lines, and subpaths', () => {
      const d = 'M 0 0 L 10 10 H 20 C 25 25 30 30 40 40 Z M 50 50 L 60 60';
      const metrics = getPathMetrics(d);

      expect(metrics.anchors).toBe(6); // M, L, H, C, M, L
      expect(metrics.nodes).toBe(6);
      expect(metrics.cubics).toBe(1);
      expect(metrics.lines).toBe(3); // L, H, L
      expect(metrics.subpaths).toBe(2);
      expect(metrics.closedSubpaths).toBe(1);
      expect(metrics.closed).toBe(false); // only 1 of 2 subpaths closed
    });

    test('syntax-different geometry equality: verifies canonical identity across representations', () => {
      const d1 = 'm 10 10 h 20 v 20 h -20 z';
      const d2 = 'M 10 10 L 30 10 L 30 30 L 10 30 Z';

      const comp = comparePathGeometry(d1, d2);
      expect(comp.category).toBe('identical');
      expect(comp.identical).toBe(true);
      expect(canonicalGeometryEquals(d1, d2)).toBe(true);

      const c1 = canonicalizePath(d1);
      const c2 = canonicalizePath(d2);
      expect(c1).toBe(c2);
    });

    test('comparison categories: identical, changed same topology, changed node count, added, deleted', () => {
      // Changed same topology
      const pOrig = 'M 0 0 L 10 10 L 20 0 Z';
      const pShifted = 'M 0 0 L 10 15 L 20 0 Z';
      const resSameTopo = comparePathGeometry(pOrig, pShifted);
      expect(resSameTopo.category).toBe('changed same topology');

      // Changed node count
      const pExtraNode = 'M 0 0 L 5 5 L 10 10 L 20 0 Z';
      const resDiffCount = comparePathGeometry(pOrig, pExtraNode);
      expect(resDiffCount.category).toBe('changed node/segment count');

      // Added / deleted
      expect(comparePathGeometry(null, pOrig).category).toBe('added');
      expect(comparePathGeometry(pOrig, null).category).toBe('deleted');
    });
  });

  describe('Ordered A/B alignment and v8#124 deletion shift', () => {
    test('deletion shift: proves v8#124 deletion shift using v8 and v9 SVG fixtures', () => {
      const v8Path = path.join(__dirname, '../tools/gaia-shape-review/versions/v8-round-8.svg');
      const v9Path = path.join(__dirname, '../tools/gaia-shape-review/versions/v9-human-cleanup.svg');

      const v8Content = fs.readFileSync(v8Path, 'utf8');
      const v9Content = fs.readFileSync(v9Path, 'utf8');

      const shapes8 = extractSvgPaths(v8Content);
      const shapes9 = extractSvgPaths(v9Content);

      expect(shapes8).toHaveLength(153);
      expect(shapes9).toHaveLength(152);

      const alignment = alignShapes(shapes8, shapes9);

      // Total matched elements should equal 152
      expect(alignment.aligned).toHaveLength(152);

      // Exactly one deleted shape in A at true index 124
      expect(alignment.unmatchedA).toHaveLength(1);
      expect(alignment.unmatchedA[0].aIndex).toBe(124);
      expect(alignment.unmatchedA[0].signature).toBe('#9cbc95|translate(518,412)');

      // No added shapes in B
      expect(alignment.unmatchedB).toHaveLength(0);

      // Verify 1:1 identity for 0..123
      for (let idx = 0; idx < 124; idx++) {
        expect(alignment.aligned[idx].aIndex).toBe(idx);
        expect(alignment.aligned[idx].bIndex).toBe(idx);
      }

      // Verify index shift for 124..151: v8[idx + 1] matches v9[idx]
      expect(alignment.aligned[124].aIndex).toBe(125);
      expect(alignment.aligned[124].bIndex).toBe(124);

      for (let idx = 124; idx < 152; idx++) {
        expect(alignment.aligned[idx].aIndex).toBe(idx + 1);
        expect(alignment.aligned[idx].bIndex).toBe(idx);
      }
    });

    test('repeated signatures: resolves repeated signatures monotonically via sequence context', () => {
      const shapesA = [
        { index: 0, fill: '#336535', transform: 'translate(10,10)', d: 'M 0 0 L 10 10' },
        { index: 1, fill: '#336535', transform: 'translate(10,10)', d: 'M 10 10 L 20 20' },
        { index: 2, fill: '#336535', transform: 'translate(10,10)', d: 'M 20 20 L 30 30' }
      ];
      const shapesB = [
        { index: 0, fill: '#336535', transform: 'translate(10,10)', d: 'M 0 0 L 10 10' },
        { index: 1, fill: '#336535', transform: 'translate(10,10)', d: 'M 20 20 L 30 30' }
      ];

      const res = alignShapes(shapesA, shapesB);
      expect(res.aligned).toHaveLength(2);
      expect(res.aligned[0]).toMatchObject({ aIndex: 0, bIndex: 0 });
      expect(res.aligned[1]).toMatchObject({ aIndex: 2, bIndex: 1 });
      expect(res.unmatchedA).toHaveLength(1);
      expect(res.unmatchedA[0].aIndex).toBe(1);
    });

    test('unmatched paths: handles explicit additions and deletions', () => {
      const shapesA = [
        { index: 0, fill: '#111111', transform: '', d: 'M 0 0 L 10 10' },
        { index: 1, fill: '#222222', transform: '', d: 'M 10 10 L 20 20' }
      ];
      const shapesB = [
        { index: 0, fill: '#111111', transform: '', d: 'M 0 0 L 10 10' },
        { index: 1, fill: '#333333', transform: '', d: 'M 50 50 L 60 60' }
      ];

      const res = alignShapes(shapesA, shapesB);
      expect(res.aligned).toHaveLength(1);
      expect(res.unmatchedA).toHaveLength(1);
      expect(res.unmatchedA[0].aIndex).toBe(1);
      expect(res.unmatchedB).toHaveLength(1);
      expect(res.unmatchedB[0].bIndex).toBe(1);
    });
  });

  describe('Adaptive cubic flattening and suspect detector', () => {
    test('clean cubic: produces zero advisory findings for regular curves', () => {
      const d = 'M 0 0 C 10 20 30 20 40 0';
      const findings = detectSuspectGeometry(d);
      expect(findings).toHaveLength(0);
    });

    test('same-cubic loop: detects self-intersection loop within a single cubic curve', () => {
      // Loop: curve crosses over itself in the middle
      const d = 'M 0 0 C 100 150 -50 150 50 0';
      const findings = detectSuspectGeometry(d);

      const loops = findings.filter(f => f.type === 'self_crossing');
      expect(loops.length).toBeGreaterThanOrEqual(1);
      expect(loops[0].sourceIndices).toEqual([1, 1]);
      expect(loops[0].coordinate).toBeDefined();
      expect(typeof loops[0].coordinate.x).toBe('number');
      expect(typeof loops[0].coordinate.y).toBe('number');
    });

    test('multi-segment crossing: detects intersection between nonadjacent segments', () => {
      // Segment 1 (0,0)->(100,100) crosses Segment 3 (0,100)->(100,0) at (50, 50)
      const d = 'M 0 0 L 100 100 L 0 100 L 100 0';
      const findings = detectSuspectGeometry(d);

      const crossings = findings.filter(f => f.type === 'self_crossing');
      expect(crossings).toHaveLength(1);
      expect(crossings[0].sourceIndices).toEqual([1, 3]);
      expect(crossings[0].coordinate).toEqual({ x: 50, y: 50 });
    });

    test('closing loop: detects path crossing the closing segment back to subpath start', () => {
      // Segment from (100,100) to (0,100) is crossed by closing segment from (50,200) back to (50,0)
      const d = 'M 50 0 L 100 100 L 0 100 L 50 200 Z';
      const findings = detectSuspectGeometry(d);

      const closingCrossings = findings.filter(f => f.type === 'self_crossing');
      expect(closingCrossings.length).toBeGreaterThanOrEqual(1);
      expect(closingCrossings[0].coordinate).toEqual({ x: 50, y: 100 });
    });

    test('shared endpoint: excludes touching endpoints from high-confidence self-crossings', () => {
      // Figure-8 touching at origin (50, 50)
      const d = 'M 50 50 L 100 100 L 0 100 L 50 50 L 100 0 L 0 0 Z';
      const findings = detectSuspectGeometry(d);

      const crossings = findings.filter(f => f.type === 'self_crossing');
      expect(crossings).toHaveLength(0);
    });

    test('tangency: excludes tangential touch from self-crossings', () => {
      // A segment that touches another line at a single point without crossing across
      const d = 'M 0 0 L 10 0 M 5 0 L 5 10';
      const findings = detectSuspectGeometry(d);

      const crossings = findings.filter(f => f.type === 'self_crossing');
      expect(crossings).toHaveLength(0);
    });

    test('duplicate anchors: detects consecutive duplicate anchors', () => {
      const d = 'M 0 0 L 50 50 L 50 50 Z';
      const findings = detectSuspectGeometry(d);

      const dups = findings.filter(f => f.type === 'duplicate_anchor');
      expect(dups.length).toBeGreaterThanOrEqual(1);
      expect(dups[0].sourceIndices).toEqual([1, 2]);
      expect(dups[0].coordinate).toEqual({ x: 50, y: 50 });
    });

    test('zero chord: detects zero-length lines and chords', () => {
      const d = 'M 0 0 L 50 50 v 0 Z';
      const findings = detectSuspectGeometry(d);

      const zeroChords = findings.filter(f => f.type === 'zero_length_chord');
      expect(zeroChords.length).toBeGreaterThanOrEqual(1);
      expect(zeroChords[0].sourceIndices).toEqual([2]);
      expect(zeroChords[0].coordinate).toEqual({ x: 50, y: 50 });
    });

    test('probe 4: detectSuspectGeometry on loop with start=end reports both duplicate_anchor and zero_length_chord', () => {
      const d = 'M 0 0 C 10 10 -10 10 0 0';
      const findings = detectSuspectGeometry(d);

      const dup = findings.find(f => f.type === 'duplicate_anchor');
      const zero = findings.find(f => f.type === 'zero_length_chord');

      expect(dup).toBeDefined();
      expect(dup.sourceIndices).toEqual([0, 1]);
      expect(dup.coordinate).toEqual({ x: 0, y: 0 });

      expect(zero).toBeDefined();
      expect(zero.sourceIndices).toEqual([1]);
      expect(zero.coordinate).toEqual({ x: 0, y: 0 });
    });

    test('multi-subpath closure negative control: disjoint closed subpaths produce no false crossings', () => {
      // Two clean disjoint closed boxes
      const d = 'M 0 0 L 10 0 L 10 10 L 0 10 Z M 50 50 L 60 50 L 60 60 L 50 60 Z';
      const findings = detectSuspectGeometry(d);
      expect(findings).toHaveLength(0);
    });

    test('flattenPath retains command indices and t intervals', () => {
      const d = 'M 0 0 L 10 10 C 20 20 30 30 40 40 Z';
      const spans = flattenPath(d, { tolerance: 0.5 });

      expect(spans.length).toBeGreaterThan(0);
      for (const span of spans) {
        expect(span.sourceCmdIndex).toBeDefined();
        expect(span.tStart).toBeGreaterThanOrEqual(0);
        expect(span.tEnd).toBeLessThanOrEqual(1);
        expect(span.p1).toBeDefined();
        expect(span.p2).toBeDefined();
      }
    });

    test('cubic tangency is not misreported as a transverse crossing', () => {
      const d = 'M0 1.5625 C8 -.9375 16 -.4375 24 3.0625 L24 12.25 C16 -1.75 8 -3.75 0 6.25 Z';
      expect(detectSuspectGeometry(d).filter(f => f.type === 'self_crossing')).toHaveLength(0);
      const compressed = 'M0 1.5625 C.8 -.9375 1.6 -.4375 2.4 3.0625 L2.4 12.25 C1.6 -1.75 .8 -3.75 0 6.25 Z';
      expect(detectSuspectGeometry(compressed).filter(f => f.type === 'self_crossing')).toHaveLength(0);
    });

    test('crossing at an internal cubic subdivision vertex remains detectable', () => {
      const d = 'M0 0 C0 0 10 10 10 10 L0 10 L10 0';
      const crossings = detectSuspectGeometry(d).filter(f => f.type === 'self_crossing');
      expect(crossings).toHaveLength(1);
      expect(crossings[0].sourceIndices).toEqual([1, 3]);
      expect(crossings[0].coordinate).toEqual({ x: 5, y: 5 });
    });

    test('finite-chord flatness preserves collinear cubic excursions and crossings', () => {
      const d = 'M0 0 C100 0 -100 0 10 0 L20 -10 L20 10';
      const cubicSpans = flattenPath(d).filter(span => span.sourceCmdIndex === 1);
      const xs = cubicSpans.flatMap(span => [span.p1.x, span.p2.x]);
      expect(Math.max(...xs)).toBeGreaterThan(20);
      expect(Math.min(...xs)).toBeLessThan(0);
      const crossings = detectSuspectGeometry(d).filter(f => f.type === 'self_crossing');
      expect(crossings.some(f => Math.abs(f.coordinate.x - 20) < 1e-3 && Math.abs(f.coordinate.y) < 1e-3)).toBe(true);
    });
  });

  describe('Oracle correctness counterexamples', () => {
    test('rejects drawing before initial moveto', () => {
      const d = 'L100 100 L0 100 L100 0';
      expect(parsePath(d).ok).toBe(false);
      expect(detectSuspectGeometry(d).every(f => f.type === 'invalid_path')).toBe(true);
    });

    test('drawing after closepath starts a new open subpath', () => {
      const parsed = parsePath('M0 0 L10 0 Z L20 20');
      expect(parsed.ok).toBe(true);
      expect(parsed.segments.at(-1).subpathIndex).toBe(1);
      expect(getPathMetrics(parsed)).toMatchObject({ subpaths: 2, closedSubpaths: 1, closed: false });
    });

    test('repeated closepath does not make a later open continuation closed', () => {
      const parsed = parsePath('M0 0 L10 0 Z Z L20 20');
      expect(parsed.ok).toBe(true);
      expect(parsed.subpaths.at(-1).closed).toBe(false);
      expect(getPathMetrics(parsed)).toMatchObject({ subpaths: 2, closedSubpaths: 1, closed: false });
    });

    test('supports trailing-dot numbers and rejects invalid commas and non-finite coordinates', () => {
      expect(canonicalizePath('M0. 0. L10. 20.')).toBe(canonicalizePath('M0 0 L10 20'));
      for (const d of ['M,,0,,0', 'M1e999 0 L10 10', 'M1e308 0 l1e308 0']) {
        expect(parsePath(d).ok).toBe(false);
        expect(canonicalizePath(d)).toBeNull();
        expect(detectSuspectGeometry(d).every(f => f.type === 'invalid_path')).toBe(true);
      }
    });

    test('signature cardinality dominates geometry tie-break bonuses', () => {
      const R = k => ({ fill: '#fff', transform: '', d: `M0 0 L${k} 1` });
      const U = k => ({ fill: '#111', transform: '', d: `M0 0 L${k} 1` });
      const A = [R(1), R(2), R(3), U(99), R(4), R(5), R(6)];
      const B = [R(2), R(3), R(4), U(100), R(5), R(6), R(7)];
      const alignment = alignShapes(A, B);
      expect(alignment.aligned).toHaveLength(7);
      expect(alignment.unmatchedA).toHaveLength(0);
      expect(alignment.unmatchedB).toHaveLength(0);
      expect(alignment.aligned[3]).toMatchObject({ aIndex: 3, bIndex: 3 });
    });

    test('public flattening refuses unsupported or invalid partial geometry', () => {
      expect(flattenPath('M0 0 Q5 5 10 0 L10 10')).toEqual([]);
      expect(flattenPath('M0 0 X10 10')).toEqual([]);
    });
  });

  describe('Shape review version manifest integrity', () => {
    test('verifies every version file matches declared bytes, SHA-256, and path count', () => {
      const manifestPath = path.join(__dirname, '../tools/gaia-shape-review/versions/manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const versionsDir = path.dirname(manifestPath);

      expect(manifest.versions.length).toBeGreaterThan(0);
      for (const entry of manifest.versions) {
        const filePath = path.join(versionsDir, entry.file);
        expect(fs.existsSync(filePath)).toBe(true);

        const content = fs.readFileSync(filePath);
        expect(content.length).toBe(entry.bytes);

        const sha = crypto.createHash('sha256').update(content).digest('hex');
        expect(sha).toBe(entry.sha256);

        const paths = (content.toString('utf8').match(/<path\b/gi) || []).length;
        expect(paths).toBe(entry.paths);
      }
    });

    test('pins byte-exact historical canonical snapshot families', () => {
      const snapshots = {
        v6: {
          paths: 155,
          full: [56919, 'b44c8b5f32b147cc3633872c10dde2638fc6f89d335e5af0c7ba02ac3d6983ae'],
          compact: [56927, 'bbb541f97f3e22d3562e885f6758adb866259b708a14967e0e818df6a5f4e2fa'],
          micro: [56925, '33d1c63e5dff3fca9d2dc77d8999a88864854ae48a22d0c02ebd22b198007650'],
        },
        calico: {
          paths: 153,
          full: [56449, 'ae76aa430f299e52f463d964f7d87db9637eb92f88aa20ccf24317b6c88b4fa0'],
          compact: [56457, '4e019e2f7cf351a586812cc9cb396269d5657ba23f73247f17478d2dd941c75e'],
          micro: [56455, 'af35af3c744ce664681d725164f6701e4e126eb93628e43cbce149839be195a6'],
        },
      };
      for (const [family, contract] of Object.entries(snapshots)) {
        for (const variant of ['full', 'compact', 'micro']) {
          const bytes = fs.readFileSync(path.join(__dirname, `../brand/snapshots/${family}/${variant}.svg`));
          expect(bytes.length).toBe(contract[variant][0]);
          expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(contract[variant][1]);
          expect((bytes.toString('utf8').match(/<path\b/gi) || []).length).toBe(contract.paths);
        }
      }
    });
  });
});
