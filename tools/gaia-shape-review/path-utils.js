/**
 * Pure dependency-free SVG path geometry, alignment, and detector utilities for Gaia shape review.
 * Compatible with Node (CommonJS) and browser environments.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.GaiaPathUtils = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ------------------------------------------------------------- tokenizer */

  /**
   * Tokenize SVG path data into commands and numbers.
   * Tracks all characters; unexpected non-separator characters are grouped as 'error' tokens.
   * @param {string} d
   * @returns {Array<{ type: 'cmd'|'num'|'error', value: string|number, raw?: string, index: number }>}
   */
  function tokenizePath(d) {
    if (typeof d !== 'string') return [];
    const tokens = [];
    let i = 0;
    let lastType = 'start';
    const numberPattern = /^[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?/;
    while (i < d.length) {
      const ch = d[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === ',') {
        let next = i + 1;
        while (next < d.length && /\s/.test(d[next])) next++;
        if (lastType !== 'num' || !numberPattern.test(d.slice(next))) {
          tokens.push({ type: 'error', value: ',', index: i });
        }
        lastType = 'comma';
        i++;
        continue;
      }
      if (/[MmLlHhVvCcZzSsQqTtAa]/.test(ch)) {
        tokens.push({ type: 'cmd', value: ch, index: i });
        lastType = 'cmd';
        i++;
        continue;
      }
      const match = numberPattern.exec(d.slice(i));
      if (match) {
        const value = Number(match[0]);
        tokens.push(Number.isFinite(value)
          ? { type: 'num', value, raw: match[0], index: i }
          : { type: 'error', value: `non-finite number ${match[0]}`, index: i });
        lastType = Number.isFinite(value) ? 'num' : 'error';
        i += match[0].length;
        continue;
      }
      tokens.push({ type: 'error', value: ch, index: i });
      lastType = 'error';
      i++;
    }

    return tokens;
  }

  /* ---------------------------------------------------------------- parser */

  /**
   * Parse SVG path commands into normalized absolute segments.
   * Supports absolute and relative M, L, H, V, C, Z.
   * Discloses unsupported commands (S, s, Q, q, T, t, A, a).
   * Reports deterministic errors for missing arguments, truncated coordinate groups, and unrecognized tokens.
   *
   * @param {string} d
   * @returns {{
   *   segments: Array<object>,
   *   anchors: Array<object>,
   *   subpaths: Array<object>,
   *   unsupported: string[],
   *   unsupportedCommands: string[],
   *   errors: string[],
   *   ok: boolean
   * }}
   */
  function parsePath(d) {
    const tokens = tokenizePath(d);
    const segments = [];
    const anchors = [];
    const unsupported = [];
    const errors = [];
    const subpaths = [];

    let i = 0;
    let cur = { x: 0, y: 0 };
    let subpathStart = { x: 0, y: 0 };
    let cmdIndex = 0;
    let subpathIndex = -1;
    let afterClose = false;

    const takeNumbers = () => {
      const nums = [];
      while (i < tokens.length && tokens[i].type === 'num') nums.push(tokens[i++].value);
      return nums;
    };
    const finite = (...values) => values.every(Number.isFinite);
    const beginContinuation = () => {
      if (subpaths.length === 0) return false;
      if (afterClose) {
        subpathIndex = subpaths.length;
        subpathStart = { ...cur };
        subpaths.push({ start: { ...cur }, segments: [], closed: false, implicit: true });
        afterClose = false;
      }
      return true;
    };
    const addDrawSegment = (type, end, sourceCmd, extra = {}) => {
      if (!finite(cur.x, cur.y, end.x, end.y, ...Object.values(extra).flatMap(p => [p.x, p.y]))) {
        errors.push(`Command ${sourceCmd} produced non-finite coordinates`);
        return false;
      }
      const seg = { type, start: { ...cur }, ...extra, end, sourceCmd, sourceIndex: cmdIndex++, subpathIndex };
      cur = { ...end };
      segments.push(seg);
      subpaths[subpathIndex].segments.push(seg);
      anchors.push({ x: end.x, y: end.y, cmd: sourceCmd, segmentIndex: segments.length - 1, sourceIndex: seg.sourceIndex, subpathIndex });
      return true;
    };

    if (tokens.length === 0) {
      return {
        segments,
        anchors,
        subpaths,
        unsupported,
        unsupportedCommands: unsupported,
        errors,
        ok: true
      };
    }

    while (i < tokens.length) {
      const token = tokens[i];

      // Handle unrecognized tokens from tokenizer
      if (token.type === 'error') {
        errors.push(`Unrecognized token or character: ${token.value} at position ${token.index}`);
        i++;
        continue;
      }

      // Numbers without preceding command
      if (token.type !== 'cmd') {
        errors.push(`Unexpected numeric value without command at position ${token.index}`);
        i++;
        continue;
      }

      const currentCmd = token.value;
      const cmdPos = token.index;
      i++;

      // Check for known unsupported commands (S, s, Q, q, T, t, A, a)
      if (/[SsQqTtAa]/.test(currentCmd)) {
        if (!unsupported.includes(currentCmd)) {
          unsupported.push(currentCmd);
        }
        segments.push({
          type: 'unsupported',
          cmd: currentCmd,
          sourceCmd: currentCmd,
          sourceIndex: cmdIndex++,
          subpathIndex
        });
        takeNumbers();
        continue;
      }

      // M / m
      if (currentCmd === 'M' || currentCmd === 'm') {
        const isRelative = currentCmd === 'm';
        const nums = takeNumbers();

        if (nums.length === 0) {
          errors.push(`Command ${currentCmd} requires at least one coordinate pair at position ${cmdPos}`);
          continue;
        }
        if (nums.length % 2 !== 0) {
          errors.push(`Command ${currentCmd} has incomplete coordinate pair (${nums.length} numbers) at position ${cmdPos}`);
        }

        const validPairs = Math.floor(nums.length / 2);
        for (let p = 0; p < validPairs; p++) {
          const xVal = nums[p * 2];
          const yVal = nums[p * 2 + 1];

          let x, y;
          if (p === 0) {
            if (isRelative) {
              if (segments.length === 0) {
                x = xVal;
                y = yVal;
              } else {
                x = cur.x + xVal;
                y = cur.y + yVal;
              }
            } else {
              x = xVal;
              y = yVal;
            }

            if (!finite(x, y)) {
              errors.push(`Command ${currentCmd} produced non-finite coordinates at position ${cmdPos}`);
              continue;
            }
            cur = { x, y };
            subpathStart = { x, y };
            subpathIndex = subpaths.length;
            subpaths.push({ start: { x, y }, segments: [], closed: false });
            afterClose = false;

            const seg = {
              type: 'M',
              start: { x, y },
              end: { x, y },
              sourceCmd: currentCmd,
              sourceIndex: cmdIndex++,
              subpathIndex
            };
            segments.push(seg);
            subpaths[subpathIndex].segments.push(seg);
            anchors.push({
              x,
              y,
              cmd: currentCmd,
              segmentIndex: segments.length - 1,
              sourceIndex: seg.sourceIndex,
              subpathIndex
            });
          } else {
            if (isRelative) {
              x = cur.x + xVal;
              y = cur.y + yVal;
            } else {
              x = xVal;
              y = yVal;
            }

            const end = { x, y };
            addDrawSegment('L', end, isRelative ? 'l' : 'L');
          }
        }
        continue;
      }

      // L / l
      if (currentCmd === 'L' || currentCmd === 'l') {
        const isRelative = currentCmd === 'l';
        const nums = takeNumbers();

        if (nums.length === 0) {
          errors.push(`Command ${currentCmd} requires at least one coordinate pair at position ${cmdPos}`);
          continue;
        }
        if (nums.length % 2 !== 0) {
          errors.push(`Command ${currentCmd} has incomplete coordinate pair (${nums.length} numbers) at position ${cmdPos}`);
        }

        if (!beginContinuation()) {
          errors.push(`Path must begin with M or m before command ${currentCmd} at position ${cmdPos}`);
          continue;
        }
        const validPairs = Math.floor(nums.length / 2);
        for (let p = 0; p < validPairs; p++) {
          const xVal = nums[p * 2];
          const yVal = nums[p * 2 + 1];

          const end = isRelative
            ? { x: cur.x + xVal, y: cur.y + yVal }
            : { x: xVal, y: yVal };
          addDrawSegment('L', end, currentCmd);
        }
        continue;
      }

      // H / h
      if (currentCmd === 'H' || currentCmd === 'h') {
        const isRelative = currentCmd === 'h';
        const nums = takeNumbers();

        if (nums.length === 0) {
          errors.push(`Command ${currentCmd} requires at least one coordinate at position ${cmdPos}`);
          continue;
        }

        if (!beginContinuation()) {
          errors.push(`Path must begin with M or m before command ${currentCmd} at position ${cmdPos}`);
          continue;
        }
        for (let p = 0; p < nums.length; p++) {
          const xVal = nums[p];
          const end = {
            x: isRelative ? cur.x + xVal : xVal,
            y: cur.y
          };
          addDrawSegment('L', end, currentCmd);
        }
        continue;
      }

      // V / v
      if (currentCmd === 'V' || currentCmd === 'v') {
        const isRelative = currentCmd === 'v';
        const nums = takeNumbers();

        if (nums.length === 0) {
          errors.push(`Command ${currentCmd} requires at least one coordinate at position ${cmdPos}`);
          continue;
        }

        if (!beginContinuation()) {
          errors.push(`Path must begin with M or m before command ${currentCmd} at position ${cmdPos}`);
          continue;
        }
        for (let p = 0; p < nums.length; p++) {
          const yVal = nums[p];
          const end = {
            x: cur.x,
            y: isRelative ? cur.y + yVal : yVal
          };
          addDrawSegment('L', end, currentCmd);
        }
        continue;
      }

      // C / c
      if (currentCmd === 'C' || currentCmd === 'c') {
        const isRelative = currentCmd === 'c';
        const nums = takeNumbers();

        if (nums.length < 6) {
          errors.push(`Command ${currentCmd} requires at least 6 coordinates (found ${nums.length}) at position ${cmdPos}`);
          continue;
        }
        if (nums.length % 6 !== 0) {
          errors.push(`Command ${currentCmd} has incomplete coordinate group (${nums.length} numbers, expected multiple of 6) at position ${cmdPos}`);
        }

        if (!beginContinuation()) {
          errors.push(`Path must begin with M or m before command ${currentCmd} at position ${cmdPos}`);
          continue;
        }
        const validGroups = Math.floor(nums.length / 6);
        for (let g = 0; g < validGroups; g++) {
          const base = g * 6;
          const x1 = nums[base], y1 = nums[base + 1];
          const x2 = nums[base + 2], y2 = nums[base + 3];
          const x = nums[base + 4], y = nums[base + 5];

          const cp1 = isRelative ? { x: cur.x + x1, y: cur.y + y1 } : { x: x1, y: y1 };
          const cp2 = isRelative ? { x: cur.x + x2, y: cur.y + y2 } : { x: x2, y: y2 };
          const end = isRelative ? { x: cur.x + x, y: cur.y + y } : { x, y };
          addDrawSegment('C', end, currentCmd, { cp1, cp2 });
        }
        continue;
      }

      // Z / z
      if (currentCmd === 'Z' || currentCmd === 'z') {
        let unexpectedNums = 0;
        while (i < tokens.length && tokens[i].type === 'num') {
          unexpectedNums++;
          i++;
        }
        if (unexpectedNums > 0) {
          errors.push(`Command ${currentCmd} takes no arguments, found ${unexpectedNums} unexpected numbers at position ${cmdPos}`);
        }

        if (subpaths.length === 0) {
          errors.push(`Path must begin with M or m before command ${currentCmd} at position ${cmdPos}`);
          continue;
        }
        const start = { ...cur };
        const end = { ...subpathStart };
        cur = { ...subpathStart };

        const seg = {
          type: 'Z',
          start,
          end,
          sourceCmd: currentCmd,
          sourceIndex: cmdIndex++,
          subpathIndex
        };
        segments.push(seg);
        if (subpaths[subpathIndex]) {
          subpaths[subpathIndex].segments.push(seg);
          subpaths[subpathIndex].closed = true;
        }
        afterClose = true;
        continue;
      }
    }

    const ok = unsupported.length === 0 && errors.length === 0;

    return {
      segments,
      anchors,
      subpaths,
      unsupported,
      unsupportedCommands: unsupported,
      errors,
      ok
    };
  }

  function isUsablePath(parsed) {
    return Boolean(parsed && parsed.ok && parsed.unsupported.length === 0 && parsed.errors.length === 0);
  }

  /* ------------------------------------------------------------- canonical */

  /**
   * Serialize parsed segments or path string into canonical absolute path data.
   * Returns null if path is invalid or contains unsupported commands.
   * @param {string|object} dOrParsed
   * @param {object} [options]
   * @returns {string|null}
   */
  function canonicalizePath(dOrParsed, options = {}) {
    const parsed = typeof dOrParsed === 'string' ? parsePath(dOrParsed) : dOrParsed;
    if (!isUsablePath(parsed)) return null;

    const precision = options.precision !== undefined ? options.precision : 4;
    const fmt = (n) => {
      if (typeof n !== 'number' || isNaN(n)) return '0';
      const rounded = Number(n.toFixed(precision));
      return rounded.toString();
    };

    const parts = [];
    for (const seg of parsed.segments) {
      if (seg.type === 'M') {
        parts.push(`M ${fmt(seg.end.x)} ${fmt(seg.end.y)}`);
      } else if (seg.type === 'L') {
        parts.push(`L ${fmt(seg.end.x)} ${fmt(seg.end.y)}`);
      } else if (seg.type === 'C') {
        parts.push(`C ${fmt(seg.cp1.x)} ${fmt(seg.cp1.y)} ${fmt(seg.cp2.x)} ${fmt(seg.cp2.y)} ${fmt(seg.end.x)} ${fmt(seg.end.y)}`);
      } else if (seg.type === 'Z') {
        parts.push('Z');
      }
    }
    return parts.join(' ');
  }

  /* --------------------------------------------------------------- metrics */

  /**
   * Compute path metrics: anchors, cubics, lines, closed/subpath counts.
   * @param {string|object} dOrParsed
   * @returns {{
   *   anchors: number,
   *   nodes: number,
   *   cubics: number,
   *   lines: number,
   *   closed: boolean,
   *   closedSubpaths: number,
   *   closedCount: number,
   *   subpaths: number,
   *   subpathCount: number
   * }}
   */
  function getPathMetrics(dOrParsed) {
    const parsed = typeof dOrParsed === 'string' ? parsePath(dOrParsed) : dOrParsed;
    if (!parsed) {
      return {
        anchors: 0,
        nodes: 0,
        cubics: 0,
        lines: 0,
        closed: false,
        closedSubpaths: 0,
        closedCount: 0,
        subpaths: 0,
        subpathCount: 0
      };
    }

    let cubics = 0;
    let lines = 0;
    const closedCount = parsed.subpaths.filter(subpath => subpath.closed).length;

    for (const seg of parsed.segments) {
      if (seg.type === 'C') cubics++;
      else if (seg.type === 'L') lines++;
    }

    const subpathCount = parsed.subpaths.length || (parsed.segments.some(s => s.type === 'M') ? 1 : 0);
    const isClosed = subpathCount > 0 && closedCount === subpathCount;

    return {
      anchors: parsed.anchors.length,
      nodes: parsed.anchors.length,
      cubics,
      lines,
      closed: isClosed,
      closedSubpaths: closedCount,
      closedCount,
      subpaths: subpathCount,
      subpathCount
    };
  }

  /* ------------------------------------------------------------ signatures */

  /**
   * Normalize a fill color (e.g. lowercase #rrggbb).
   * @param {string} fill
   * @returns {string}
   */
  function normalizeFill(fill) {
    if (!fill) return '';
    let s = fill.trim().toLowerCase();
    if (s.startsWith('#') && s.length === 4) {
      s = '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    }
    return s;
  }

  /**
   * Normalize an SVG transform string (e.g. translate(x, y) with numbers rounded).
   * @param {string} transform
   * @returns {string}
   */
  function normalizeTransform(transform) {
    if (!transform) return '';
    const mTranslate = /translate\(\s*([-\d.eE]+)(?:[,\s]+([-\d.eE]+))?\s*\)/i.exec(transform);
    if (mTranslate) {
      const x = Math.round(Number(mTranslate[1]) * 100) / 100;
      const y = Math.round(Number(mTranslate[2] || 0) * 100) / 100;
      return `translate(${x},${y})`;
    }
    const mMatrix = /matrix\(\s*([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)[,\s]+([-\d.eE]+)\s*\)/i.exec(transform);
    if (mMatrix) {
      const nums = mMatrix.slice(1, 7).map(v => Math.round(Number(v) * 100) / 100);
      return `matrix(${nums.join(',')})`;
    }
    return transform.replace(/\s+/g, '').toLowerCase();
  }

  /**
   * Compute normalized fill+transform shape signature.
   * @param {object|string} shape
   * @returns {string}
   */
  function getShapeSignature(shape) {
    if (!shape) return '';
    if (typeof shape === 'string') {
      const fillMatch = /\bfill="([^"]+)"/i.exec(shape);
      const transMatch = /\btransform="([^"]+)"/i.exec(shape);
      const fill = fillMatch ? fillMatch[1] : '';
      const trans = transMatch ? transMatch[1] : '';
      return `${normalizeFill(fill)}|${normalizeTransform(trans)}`;
    }
    const fill = shape.fill || (typeof shape.getAttribute === 'function' ? shape.getAttribute('fill') : '') || '';
    const trans = shape.transform || (typeof shape.getAttribute === 'function' ? shape.getAttribute('transform') : '') || '';
    return `${normalizeFill(fill)}|${normalizeTransform(trans)}`;
  }

  /* --------------------------------------------------- geometry comparison */

  function pointEquals(p1, p2, eps) {
    return Math.abs(p1.x - p2.x) <= eps && Math.abs(p1.y - p2.y) <= eps;
  }

  /**
   * Canonical geometry comparison with numeric epsilon.
   * Discloses unsupported and invalid path syntax without partial evaluation.
   *
   * Returned categories:
   * - 'identical'
   * - 'changed same topology'
   * - 'changed node/segment count'
   * - 'added'
   * - 'deleted'
   * - 'unsupported'
   *
   * @param {string|object} d1
   * @param {string|object} d2
   * @param {object} [options]
   * @returns {{
   *   status: string,
   *   category: string,
   *   identical: boolean,
   *   reason?: string
   * }}
   */
  function comparePathGeometry(d1, d2, options = {}) {
    const eps = options.epsilon !== undefined ? options.epsilon : 1e-4;

    const has1 = Boolean(d1 && (typeof d1 === 'string' ? d1.trim() : true));
    const has2 = Boolean(d2 && (typeof d2 === 'string' ? d2.trim() : true));

    if (!has1 && !has2) {
      return { status: 'identical', category: 'identical', identical: true };
    }
    if (!has1 && has2) {
      return { status: 'added', category: 'added', identical: false, reason: 'Shape added' };
    }
    if (has1 && !has2) {
      return { status: 'deleted', category: 'deleted', identical: false, reason: 'Shape deleted' };
    }

    const p1 = typeof d1 === 'string' ? parsePath(d1) : d1;
    const p2 = typeof d2 === 'string' ? parsePath(d2) : d2;

    if (!isUsablePath(p1) || !isUsablePath(p2)) {
      const err = (p1.errors && p1.errors[0]) || (p2.errors && p2.errors[0]);
      return {
        status: 'unsupported',
        category: 'unsupported',
        identical: false,
        reason: err ? `Path syntax is invalid: ${err}` : 'Path contains unsupported commands'
      };
    }

    if (p1.segments.length !== p2.segments.length) {
      return {
        status: 'changed_node_count',
        category: 'changed node/segment count',
        identical: false,
        reason: `Segment count mismatch (${p1.segments.length} vs ${p2.segments.length})`
      };
    }

    for (let k = 0; k < p1.segments.length; k++) {
      if (p1.segments[k].type !== p2.segments[k].type) {
        return {
          status: 'changed_node_count',
          category: 'changed node/segment count',
          identical: false,
          reason: `Segment type mismatch at ${k} (${p1.segments[k].type} vs ${p2.segments[k].type})`
        };
      }
    }

    let allCoordsMatch = true;
    for (let k = 0; k < p1.segments.length; k++) {
      const s1 = p1.segments[k];
      const s2 = p2.segments[k];

      if (!pointEquals(s1.start, s2.start, eps) || !pointEquals(s1.end, s2.end, eps)) {
        allCoordsMatch = false;
        break;
      }
      if (s1.type === 'C') {
        if (!pointEquals(s1.cp1, s2.cp1, eps) || !pointEquals(s1.cp2, s2.cp2, eps)) {
          allCoordsMatch = false;
          break;
        }
      }
    }

    if (allCoordsMatch) {
      return { status: 'identical', category: 'identical', identical: true };
    }

    return {
      status: 'changed_same_topology',
      category: 'changed same topology',
      identical: false,
      reason: 'Coordinates differ beyond epsilon'
    };
  }

  /**
   * Check whether two paths have identical canonical geometry.
   * @param {string|object} d1
   * @param {string|object} d2
   * @param {number} [epsilon=1e-4]
   * @returns {boolean}
   */
  function canonicalGeometryEquals(d1, d2, epsilon = 1e-4) {
    return comparePathGeometry(d1, d2, { epsilon }).identical;
  }

  /* ------------------------------------------------------------- alignment */

  /**
   * Ordered A/B alignment using LCS/dynamic programming on normalized shape signatures.
   * Handles sequence context and repeated signatures.
   *
   * @param {Array<object>} shapesA
   * @param {Array<object>} shapesB
   * @param {object} [options]
   * @returns {{
   *   pairs: Array<object>,
   *   aligned: Array<object>,
   *   matches: Array<object>,
   *   unmatchedA: Array<object>,
   *   deletions: Array<object>,
   *   unmatchedB: Array<object>,
   *   additions: Array<object>
   * }}
   */
  function alignShapes(shapesA, shapesB, options = {}) {
    const n = shapesA.length;
    const m = shapesB.length;
    const sigA = shapesA.map(getShapeSignature);
    const sigB = shapesB.map(getShapeSignature);
    const useGeometryBonus = options.useGeometryBonus !== false;
    const eps = options.epsilon || 1e-4;

    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    const quality = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    const dir = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 1=diag, 2=up, 3=left

    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        let bestCount = dp[i - 1][j];
        let bestQuality = quality[i - 1][j];
        let bestDir = 2;
        if (dp[i][j - 1] > bestCount || (dp[i][j - 1] === bestCount && quality[i][j - 1] > bestQuality)) {
          bestCount = dp[i][j - 1];
          bestQuality = quality[i][j - 1];
          bestDir = 3;
        }
        if (sigA[i - 1] === sigB[j - 1]) {
          let geoBonus = 0;
          if (useGeometryBonus && shapesA[i - 1]?.d && shapesB[j - 1]?.d) {
            if (canonicalGeometryEquals(shapesA[i - 1].d, shapesB[j - 1].d, eps)) {
              geoBonus = 0.5;
            }
          }
          const seqBonus = (1 / (1 + Math.abs((i - 1) - (j - 1)))) * 0.01;
          const matchCount = dp[i - 1][j - 1] + 1;
          const matchQuality = quality[i - 1][j - 1] + geoBonus + seqBonus;
          if (matchCount > bestCount || (matchCount === bestCount && matchQuality >= bestQuality)) {
            bestCount = matchCount;
            bestQuality = matchQuality;
            bestDir = 1;
          }
        }
        dp[i][j] = bestCount;
        quality[i][j] = bestQuality;
        dir[i][j] = bestDir;
      }
    }

    let i = n, j = m;
    const pairs = [];
    const aligned = [];
    const unmatchedA = [];
    const unmatchedB = [];

    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && dir[i][j] === 1) {
        const item = {
          aIndex: shapesA[i - 1].index !== undefined ? shapesA[i - 1].index : i - 1,
          bIndex: shapesB[j - 1].index !== undefined ? shapesB[j - 1].index : j - 1,
          status: 'matched',
          a: shapesA[i - 1],
          b: shapesB[j - 1],
          signature: sigA[i - 1]
        };
        pairs.unshift(item);
        aligned.unshift(item);
        i--;
        j--;
      } else if (i > 0 && (j === 0 || dir[i][j] === 2)) {
        const item = {
          aIndex: shapesA[i - 1].index !== undefined ? shapesA[i - 1].index : i - 1,
          bIndex: null,
          status: 'deleted',
          a: shapesA[i - 1],
          b: null,
          signature: sigA[i - 1]
        };
        pairs.unshift(item);
        unmatchedA.unshift(item);
        i--;
      } else {
        const item = {
          aIndex: null,
          bIndex: shapesB[j - 1].index !== undefined ? shapesB[j - 1].index : j - 1,
          status: 'added',
          a: null,
          b: shapesB[j - 1],
          signature: sigB[j - 1]
        };
        pairs.unshift(item);
        unmatchedB.unshift(item);
        j--;
      }
    }

    return {
      pairs,
      aligned,
      matches: aligned,
      unmatchedA,
      deletions: unmatchedA,
      unmatchedB,
      additions: unmatchedB
    };
  }

  /* ------------------------------------------- adaptive cubic flattening */

  function dist(p1, p2) {
    return Math.hypot(p2.x - p1.x, p2.y - p1.y);
  }

  function distToChord(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const lengthSquared = dx * dx + dy * dy;
    if (lengthSquared < 1e-18) return dist(p, a);
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared));
    return dist(p, { x: a.x + t * dx, y: a.y + t * dy });
  }

  /**
   * Flatten a single cubic segment adaptively retaining source command and t spans.
   * @param {object} seg
   * @param {object} [options]
   * @returns {Array<object>}
   */
  function flattenCubicSegment(seg, options = {}) {
    const tol = options.tolerance || 0.25;
    const maxDepth = options.maxDepth || 10;
    const spans = [];

    function recurse(p0, p1, p2, p3, t0, t1, depth) {
      const d1 = distToChord(p1, p0, p3);
      const d2 = distToChord(p2, p0, p3);
      if (Math.max(d1, d2) <= tol || depth >= maxDepth) {
        spans.push({
          p1: p0,
          p2: p3,
          tStart: t0,
          tEnd: t1,
          sourceCmd: seg.sourceCmd,
          sourceCmdIndex: seg.sourceIndex,
          subpathIndex: seg.subpathIndex,
          isClosing: false
        });
        return;
      }
      const p01 = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
      const p12 = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const p23 = { x: (p2.x + p3.x) / 2, y: (p2.y + p3.y) / 2 };
      const p012 = { x: (p01.x + p12.x) / 2, y: (p01.y + p12.y) / 2 };
      const p123 = { x: (p12.x + p23.x) / 2, y: (p12.y + p23.y) / 2 };
      const p0123 = { x: (p012.x + p123.x) / 2, y: (p012.y + p123.y) / 2 };
      const tMid = (t0 + t1) / 2;
      recurse(p0, p01, p012, p0123, t0, tMid, depth + 1);
      recurse(p0123, p123, p23, p3, tMid, t1, depth + 1);
    }

    recurse(seg.start, seg.cp1, seg.cp2, seg.end, 0, 1, 0);
    return spans;
  }

  /**
   * Flatten an entire path into linear spans retaining source command and t spans.
   * @param {string|object} dOrParsed
   * @param {object} [options]
   * @returns {Array<object>}
   */
  function flattenPath(dOrParsed, options = {}) {
    const parsed = typeof dOrParsed === 'string' ? parsePath(dOrParsed) : dOrParsed;
    if (!isUsablePath(parsed)) return [];
    const spans = [];
    let spanIndex = 0;

    for (const seg of parsed.segments) {
      if (seg.type === 'L') {
        spans.push({
          p1: seg.start,
          p2: seg.end,
          tStart: 0,
          tEnd: 1,
          sourceCmd: seg.sourceCmd,
          sourceCmdIndex: seg.sourceIndex,
          subpathIndex: seg.subpathIndex,
          spanIndex: spanIndex++,
          isClosing: false
        });
      } else if (seg.type === 'C') {
        const cubicSpans = flattenCubicSegment(seg, options);
        for (const cs of cubicSpans) {
          cs.spanIndex = spanIndex++;
          spans.push(cs);
        }
      } else if (seg.type === 'Z') {
        if (dist(seg.start, seg.end) > 1e-5) {
          spans.push({
            p1: seg.start,
            p2: seg.end,
            tStart: 0,
            tEnd: 1,
            sourceCmd: seg.sourceCmd,
            sourceCmdIndex: seg.sourceIndex,
            subpathIndex: seg.subpathIndex,
            spanIndex: spanIndex++,
            isClosing: true
          });
        }
      }
    }

    return spans;
  }

  /* ------------------------------------------------------------- detection */

  function crossProduct(o, a, b) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }

  function spanIntersection(s1, s2) {
    const A = s1.p1, B = s1.p2, C = s2.p1, D = s2.p2;
    const minX1 = Math.min(A.x, B.x), maxX1 = Math.max(A.x, B.x);
    const minY1 = Math.min(A.y, B.y), maxY1 = Math.max(A.y, B.y);
    const minX2 = Math.min(C.x, D.x), maxX2 = Math.max(C.x, D.x);
    const minY2 = Math.min(C.y, D.y), maxY2 = Math.max(C.y, D.y);
    if (minX1 - 1e-6 > maxX2 || minX2 - 1e-6 > maxX1 || minY1 - 1e-6 > maxY2 || minY2 - 1e-6 > maxY1) return null;
    const dx1 = B.x - A.x, dy1 = B.y - A.y;
    const dx2 = D.x - C.x, dy2 = D.y - C.y;
    const denominator = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(denominator) < 1e-9) return null;
    const u = ((C.x - A.x) * dy2 - (C.y - A.y) * dx2) / denominator;
    const v = ((C.x - A.x) * dy1 - (C.y - A.y) * dx1) / denominator;
    if (u < -1e-7 || u > 1 + 1e-7 || v < -1e-7 || v > 1 + 1e-7) return null;
    return { u: Math.max(0, Math.min(1, u)), v: Math.max(0, Math.min(1, v)) };
  }

  function curvePoint(seg, t) {
    if (seg.type !== 'C') return { x: seg.start.x + t * (seg.end.x - seg.start.x), y: seg.start.y + t * (seg.end.y - seg.start.y) };
    const s = 1 - t;
    return {
      x: s ** 3 * seg.start.x + 3 * s * s * t * seg.cp1.x + 3 * s * t * t * seg.cp2.x + t ** 3 * seg.end.x,
      y: s ** 3 * seg.start.y + 3 * s * s * t * seg.cp1.y + 3 * s * t * t * seg.cp2.y + t ** 3 * seg.end.y
    };
  }

  function curveDerivative(seg, t) {
    if (seg.type !== 'C') return { x: seg.end.x - seg.start.x, y: seg.end.y - seg.start.y };
    const s = 1 - t;
    return {
      x: 3 * s * s * (seg.cp1.x - seg.start.x) + 6 * s * t * (seg.cp2.x - seg.cp1.x) + 3 * t * t * (seg.end.x - seg.cp2.x),
      y: 3 * s * s * (seg.cp1.y - seg.start.y) + 6 * s * t * (seg.cp2.y - seg.cp1.y) + 3 * t * t * (seg.end.y - seg.cp2.y)
    };
  }

  function verifyCrossing(seg1, seg2, span1, span2, candidate) {
    let t = span1.tStart + candidate.u * (span1.tEnd - span1.tStart);
    let u = span2.tStart + candidate.v * (span2.tEnd - span2.tStart);
    let converged = false;
    for (let iteration = 0; iteration < 12; iteration++) {
      const p = curvePoint(seg1, t), q = curvePoint(seg2, u);
      const f = { x: p.x - q.x, y: p.y - q.y };
      const dt = curveDerivative(seg1, t), du = curveDerivative(seg2, u);
      const denominator = dt.x * du.y - dt.y * du.x;
      if (Math.abs(denominator) < 1e-10) return null;
      const stepT = (f.x * du.y - f.y * du.x) / denominator;
      const stepU = (f.x * dt.y - f.y * dt.x) / denominator;
      t -= stepT;
      u -= stepU;
      if (t < -1e-4 || t > 1 + 1e-4 || u < -1e-4 || u > 1 + 1e-4) return null;
      t = Math.max(0, Math.min(1, t));
      u = Math.max(0, Math.min(1, u));
      if (Math.hypot(f.x, f.y) < 1e-10 && Math.max(Math.abs(stepT), Math.abs(stepU)) < 1e-9) {
        converged = true;
        break;
      }
    }
    if (!converged) return null;
    const p = curvePoint(seg1, t), q = curvePoint(seg2, u);
    if (dist(p, q) > 1e-4 || t <= 1e-5 || t >= 1 - 1e-5 || u <= 1e-5 || u >= 1 - 1e-5) return null;
    if (seg1.sourceIndex === seg2.sourceIndex && Math.abs(t - u) < 1e-4) return null;
    const dt = curveDerivative(seg1, t), du = curveDerivative(seg2, u);
    const lengths = Math.hypot(dt.x, dt.y) * Math.hypot(du.x, du.y);
    if (lengths < 1e-12 || Math.abs(dt.x * du.y - dt.y * du.x) / lengths < 1e-3) return null;
    return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
  }

  /**
   * Deterministic advisory suspect detection:
   * - duplicate anchors
   * - zero-length chords (for line and cubic start=end regardless of handles)
   * - self-crossings (nonadjacent spans, same-cubic loops, closing loops)
   * Discloses invalid path syntax or unsupported commands without partial evaluation.
   * Excludes shared endpoints, tangencies, and collinear overlap.
   *
   * @param {string|object} dOrParsed
   * @param {object} [options]
   * @returns {Array<object>}
   */
  function detectSuspectGeometry(dOrParsed, options = {}) {
    const parsed = typeof dOrParsed === 'string' ? parsePath(dOrParsed) : dOrParsed;
    const findings = [];
    const eps = options.epsilon || 1e-4;

    // Disclose unsupported / invalid rather than operating on partial geometry
    if (!parsed || !parsed.ok) {
      if (parsed?.errors && parsed.errors.length > 0) {
        for (const err of parsed.errors) {
          findings.push({
            type: 'invalid_path',
            severity: 'error',
            sourceIndices: [],
            reason: err
          });
        }
      }
      if (parsed?.unsupported && parsed.unsupported.length > 0) {
        for (const cmd of parsed.unsupported) {
          findings.push({
            type: 'unsupported_command',
            severity: 'warning',
            sourceIndices: [],
            reason: `Unsupported SVG path command: ${cmd}`
          });
        }
      }
      return findings;
    }

    // 1. Duplicate anchors
    for (let k = 0; k < parsed.anchors.length - 1; k++) {
      const a1 = parsed.anchors[k];
      const a2 = parsed.anchors[k + 1];
      if (dist(a1, a2) < eps) {
        findings.push({
          type: 'duplicate_anchor',
          severity: 'warning',
          sourceIndices: [a1.sourceIndex, a2.sourceIndex],
          coordinate: {
            x: Math.round(a1.x * 1000) / 1000,
            y: Math.round(a1.y * 1000) / 1000
          },
          reason: `Consecutive duplicate anchor at (${a1.x}, ${a1.y})`
        });
      }
    }

    // 2. Zero-length chords: flag on line/cubic start=end regardless of handle lengths
    for (const seg of parsed.segments) {
      if (seg.type === 'L' || seg.type === 'C') {
        if (dist(seg.start, seg.end) < eps) {
          findings.push({
            type: 'zero_length_chord',
            severity: 'warning',
            sourceIndices: [seg.sourceIndex],
            coordinate: {
              x: Math.round(seg.start.x * 1000) / 1000,
              y: Math.round(seg.start.y * 1000) / 1000
            },
            reason: `Zero-length chord on ${seg.sourceCmd} at (${seg.start.x}, ${seg.start.y})`
          });
        }
      }
    }

    // 3. Proper self-crossings
    const spans = flattenPath(parsed, options);
    const sourceSegments = new Map(parsed.segments.map(seg => [seg.sourceIndex, seg]));
    const rawCrossings = [];

    for (let i = 0; i < spans.length; i++) {
      const s1 = spans[i];
      for (let j = i + 1; j < spans.length; j++) {
        const s2 = spans[j];

        const candidate = spanIntersection(s1, s2);
        if (candidate) {
          const seg1 = sourceSegments.get(s1.sourceCmdIndex);
          const seg2 = sourceSegments.get(s2.sourceCmdIndex);
          const point = seg1 && seg2 ? verifyCrossing(seg1, seg2, s1, s2, candidate) : null;
          if (!point) continue;
          rawCrossings.push({
            s1,
            s2,
            pt: point,
            sourceIndices: [s1.sourceCmdIndex, s2.sourceCmdIndex].sort((a, b) => a - b)
          });
        }
      }
    }

    // Deduplicate crossings in close spatial proximity
    const dedupedCrossings = [];
    for (const rc of rawCrossings) {
      const existing = dedupedCrossings.find(c =>
        c.sourceIndices[0] === rc.sourceIndices[0] &&
        c.sourceIndices[1] === rc.sourceIndices[1] &&
        dist(c.coordinate, rc.pt) < 1.0
      );
      if (!existing) {
        dedupedCrossings.push({
          type: 'self_crossing',
          severity: 'warning',
          sourceIndices: rc.sourceIndices,
          coordinate: {
            x: Math.round(rc.pt.x * 1000) / 1000,
            y: Math.round(rc.pt.y * 1000) / 1000
          },
          reason: `Self-crossing between segment ${rc.sourceIndices[0]} and segment ${rc.sourceIndices[1]}`
        });
      }
    }

    findings.push(...dedupedCrossings);

    // Deduplicate identical findings
    const uniqueFindings = [];
    const seen = new Set();
    for (const f of findings) {
      const key = `${f.type}|${(f.sourceIndices || []).join(',')}|${f.coordinate?.x ?? ''},${f.coordinate?.y ?? ''}|${f.reason}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueFindings.push(f);
      }
    }

    // Deterministic sorting
    uniqueFindings.sort((a, b) => {
      if (a.type !== b.type) return a.type.localeCompare(b.type);
      const a0 = a.sourceIndices[0] !== undefined ? a.sourceIndices[0] : -1;
      const b0 = b.sourceIndices[0] !== undefined ? b.sourceIndices[0] : -1;
      if (a0 !== b0) return a0 - b0;
      const a1 = a.sourceIndices[1] !== undefined ? a.sourceIndices[1] : -1;
      const b1 = b.sourceIndices[1] !== undefined ? b.sourceIndices[1] : -1;
      if (a1 !== b1) return a1 - b1;
      const cx = (a.coordinate?.x || 0) - (b.coordinate?.x || 0);
      if (Math.abs(cx) > 1e-4) return cx;
      return (a.coordinate?.y || 0) - (b.coordinate?.y || 0);
    });

    return uniqueFindings;
  }

  /* ------------------------------------------------------------- utilities */

  /**
   * Helper to extract SVG path objects from an SVG text document.
   * @param {string} svgText
   * @returns {Array<{ index: number, id: string|null, fill: string|null, transform: string|null, d: string|null }>}
   */
  function extractSvgPaths(svgText) {
    if (typeof svgText !== 'string') return [];
    const matches = [...svgText.matchAll(/<path\b([^>]*)\/?>/gi)];
    return matches.map((m, idx) => {
      const raw = m[0];
      const fillMatch = /\bfill="([^"]+)"/i.exec(raw);
      const transMatch = /\btransform="([^"]+)"/i.exec(raw);
      const dMatch = /\bd="([^"]+)"/i.exec(raw);
      const idMatch = /\bid="([^"]+)"/i.exec(raw);
      return {
        index: idx,
        id: idMatch ? idMatch[1] : null,
        fill: fillMatch ? fillMatch[1] : null,
        transform: transMatch ? transMatch[1] : null,
        d: dMatch ? dMatch[1] : null
      };
    });
  }

  return {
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
  };
});
