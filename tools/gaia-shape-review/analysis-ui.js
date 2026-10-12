/* Analysis and comparison presentation. Geometry stays in the frozen path-utils API. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./path-utils'));
  } else {
    root.GaiaAnalysisUI = factory(root.GaiaPathUtils);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (utils) {
  'use strict';

  const ns = 'http://www.w3.org/2000/svg';
  const annotationActions = ['ok', 'intentional', 'fix', 'delete', 'recolor', 'merge', 'other'];
  const findingNames = {
    duplicate_anchor: 'Duplicate anchor',
    zero_length_chord: 'Zero-length chord',
    self_crossing: 'Self-crossing',
    unsupported_command: 'Unsupported command',
    invalid_path: 'Path syntax advisory',
  };
  const escape = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Called only when a version loads, never from a render, zoom, or filter handler.
  function analyzeShapes(shapes) {
    return shapes.map(shape => {
      const parsed = utils.parsePath(shape.d);
      return { ...shape, parsed, metrics: utils.getPathMetrics(parsed), findings: utils.detectSuspectGeometry(parsed) };
    });
  }

  function analysisSummary(shapes) {
    const counts = new Map();
    let suspectPaths = 0, totalFindings = 0;
    for (const shape of shapes) {
      if (shape.findings.length) suspectPaths++;
      for (const finding of shape.findings) {
        totalFindings++;
        counts.set(finding.type, (counts.get(finding.type) || 0) + 1);
      }
    }
    return {
      totalPaths: shapes.length, suspectPaths, totalFindings,
      byType: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))),
    };
  }

  // DOM references, parsed caches and review timestamps do not belong in this payload.
  function analysisPayload(shapes) {
    return {
      schema: 'gaia-shape-analysis/v1',
      advisory: true,
      summary: analysisSummary(shapes),
      paths: shapes.map(shape => ({
        index: shape.index, id: shape.id || '', fill: shape.fill, transform: shape.transform || '',
        supported: shape.parsed.ok, metrics: shape.metrics, findings: shape.findings,
      })).sort((a, b) => a.index - b.index),
    };
  }

  function findingLocation(finding) {
    const indices = finding.sourceIndices;
    const source = indices.length ? 'Source segments ' + indices.join(', ') : 'Source segment index unavailable';
    const p = finding.coordinate;
    return source + (p ? ' · local (' + p.x + ', ' + p.y + ')' : ' · coordinate unavailable');
  }

  function detailMarkup(shape) {
    const m = shape.metrics;
    const metrics = shape.parsed.ok
      ? m.nodes + ' nodes · ' + m.cubics + ' cubics · ' + m.lines + ' lines · ' + m.closedSubpaths + '/' + m.subpaths + ' subpaths closed'
      : 'Metrics unavailable for unsupported or invalid syntax; no partial geometry is shown.';
    const findings = shape.findings.map(finding =>
      '<li><strong>' + escape(findingNames[finding.type] || finding.type) + '</strong>' +
      '<span>' + escape(findingLocation(finding)) + '</span><span>' + escape(finding.reason) + '</span></li>'
    ).join('');
    return '<section class="analysis-detail" aria-label="Advisory geometry analysis">' +
      '<h3>Geometry <span class="advisory-badge">advisory</span></h3>' +
      '<p class="metrics">' + metrics + '</p>' +
      (findings ? '<ul class="finding-list" tabindex="0" aria-label="Advisory finding details">' + findings + '</ul>' : '<p class="analysis-empty">No suspect geometry reported by these checks.</p>') +
      '<p class="hint">A suspect can be intentional. These checks guide review; they do not decide what to change.</p></section>';
  }

  function analysisMarkdown(shapes) {
    const summary = analysisSummary(shapes);
    const rows = [];
    for (const shape of shapes) {
      for (const finding of shape.findings) {
        const reason = (finding.reason || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
        rows.push('| #' + shape.index + ' | ' + finding.type + ' | ' + findingLocation(finding) + ' | ' + reason + ' |');
      }
    }
    return [
      '## Advisory analysis', '',
      '- Suspect paths: ' + summary.suspectPaths + ' / ' + summary.totalPaths,
      '- Advisory findings: ' + summary.totalFindings,
      '- Counts by type: ' + (Object.entries(summary.byType).map(([type, count]) => type + ' ' + count).join(', ') || 'none'),
      '- Advisory only; no automatic repair or approval.', '',
      '| Shape | advisory type | source / local coordinate | reason |',
      '| --- | --- | --- | --- |',
      ...(rows.length ? rows : ['| — | — | — | No suspect geometry reported by these checks. |']), '',
      '### Path metrics', '',
      '| Shape | nodes | cubics | lines | closed subpaths | supported |',
      '| --- | --- | --- | --- | --- | --- |',
      ...shapes.map(s => {
        const m = s.metrics;
        return '| #' + s.index + ' | ' + (s.parsed.ok ? [m.nodes, m.cubics, m.lines, m.closedSubpaths + '/' + m.subpaths].join(' | ') : '— | — | — | —') + ' | ' + s.parsed.ok + ' |';
      }), '',
    ].join('\n');
  }

  // Include ancestor transforms without including the outer CSS pan/zoom transform.
  function rootMatrix(shape) {
    const node = shape.el;
    try {
      const local = node.getCTM(), root = node.ownerSVGElement.getCTM();
      if (local && root) return root.inverse().multiply(local);
    } catch (_) { /* Detached/hidden artwork falls back to its transform attribute. */ }
    return null;
  }

  function rootTransform(shape) {
    const m = rootMatrix(shape);
    return m ? 'matrix(' + [m.a, m.b, m.c, m.d, m.e, m.f].join(' ') + ')' : shape.transform || '';
  }

  function localToRoot(shape, point) {
    const m = rootMatrix(shape);
    if (m) return { x: m.a * point.x + m.c * point.y + m.e, y: m.b * point.x + m.d * point.y + m.f };
    const t = /translate\(\s*([-\d.]+)[,\s]+([-\d.]+)\s*\)/.exec(shape.transform || '');
    return t ? { x: point.x + Number(t[1]), y: point.y + Number(t[2]) } : point;
  }

  function svgNode(layer, tag, attrs) {
    const node = layer.ownerDocument.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    layer.appendChild(node);
    return node;
  }

  function drawGeometry(layer, shape, scale, anchorsOn) {
    layer.replaceChildren();
    if (!shape || !shape.parsed.ok) return;
    const point = p => localToRoot(shape, p);
    if (anchorsOn) {
      for (const segment of shape.parsed.segments.filter(s => s.type === 'C')) {
        drawHandle(layer, point(segment.start), point(segment.cp1), scale);
        drawHandle(layer, point(segment.end), point(segment.cp2), scale);
      }
      shape.parsed.anchors.forEach((anchor, index) => {
        const p = point(anchor);
        svgNode(layer, 'circle', { cx: p.x, cy: p.y, r: 4 / scale, fill: '#45d0ff', stroke: '#00232e', 'stroke-width': 1 / scale });
        svgNode(layer, 'text', {
          x: p.x + 7 / scale, y: p.y - 6 / scale, 'font-size': 11 / scale, 'font-family': 'ui-monospace, monospace',
          fill: '#eafcff', stroke: '#00232e', 'stroke-width': 0.6 / scale, 'paint-order': 'stroke',
        }).textContent = String(index);
      });
    }
    // Coral diamonds and cross marks are advisory crossings, not anchors or human decisions.
    for (const finding of shape.findings.filter(f => f.type === 'self_crossing')) {
      const p = point(finding.coordinate), r = 7 / scale;
      const marker = svgNode(layer, 'path', {
        d: `M${p.x} ${p.y - r} l${r} ${r} l${-r} ${r} l${-r} ${-r} Z`,
        fill: '#321412', stroke: '#ff8f85', 'stroke-width': 1.6 / scale, 'data-finding': 'self_crossing',
      });
      const title = layer.ownerDocument.createElementNS(ns, 'title');
      title.textContent = 'Advisory self-crossing · ' + findingLocation(finding);
      marker.appendChild(title);
      const cross = 2.5 / scale;
      svgNode(layer, 'path', {
        d: `M${p.x - cross} ${p.y - cross} l${2 * cross} ${2 * cross} M${p.x - cross} ${p.y + cross} l${2 * cross} ${-2 * cross}`,
        stroke: '#ff8f85', 'stroke-width': 1.3 / scale, fill: 'none',
      });
    }
  }

  function drawHandle(layer, from, to, scale) {
    svgNode(layer, 'line', { x1: from.x, y1: from.y, x2: to.x, y2: to.y, stroke: '#ffb300', 'stroke-width': 0.9 / scale, 'stroke-opacity': 0.8 });
    svgNode(layer, 'circle', { cx: to.x, cy: to.y, r: 2.6 / scale, fill: '#ffb300', stroke: '#3a2b00', 'stroke-width': 0.9 / scale });
  }

  function buildAlignment(shapesA, shapesB) {
    const alignment = utils.alignShapes(shapesA, shapesB);
    return {
      ...alignment,
      byA: new Map(alignment.pairs.filter(p => p.aIndex !== null).map(p => [p.aIndex, p])),
      byB: new Map(alignment.pairs.filter(p => p.bIndex !== null).map(p => [p.bIndex, p])),
    };
  }

  function comparison(pair) {
    const geometry = utils.comparePathGeometry(pair.a && pair.a.parsed, pair.b && pair.b.parsed);
    const unsupported = [pair.a, pair.b].filter(shape => shape && !shape.parsed.ok);
    const supported = unsupported.length === 0;
    const reason = unsupported.length
      ? [geometry.reason, 'Geometry metrics unavailable: ' + unsupported.map(shape => [...shape.parsed.errors, ...shape.parsed.unsupported.map(cmd => 'Unsupported command ' + cmd)].join('; ')).join('; ')].filter(Boolean).join('. ')
      : geometry.reason;
    const deltas = Object.fromEntries(['nodes', 'cubics', 'lines'].map(key => [key,
      supported ? ((pair.b && pair.b.metrics[key]) || 0) - ((pair.a && pair.a.metrics[key]) || 0) : null,
    ]));
    return { ...geometry, reason, deltas };
  }

  function compareMarkup(pair, versionA, versionB) {
    const result = comparison(pair);
    const label = (version, index) => escape(version) + (index === null ? ' · not present' : ' #' + index);
    const delta = n => n === null ? 'unavailable' : (n > 0 ? '+' : '') + n;
    return '<div class="compare-result"><strong>A: ' + label(versionA, pair.aIndex) + ' ↔ B: ' + label(versionB, pair.bIndex) + '</strong>' +
      '<span class="compare-category">' + escape(result.category) + '</span>' +
      '<span>Δ B − A: nodes ' + delta(result.deltas.nodes) + ' · cubics ' + delta(result.deltas.cubics) + ' · lines ' + delta(result.deltas.lines) + '</span>' +
      (result.reason ? '<span>' + escape(result.reason) + '</span>' : '') + '</div>';
  }

  function defaultCompareIds(versions, currentId) {
    const current = versions.find(v => v.id === currentId) || versions[versions.length - 1];
    const base = current && versions.find(v => v.id === current.basedOn);
    return { a: (base || current || {}).id, b: (current || {}).id };
  }

  function validateAnnotationEntries(shapes, totalPaths) {
    if (!shapes || typeof shapes !== 'object' || Array.isArray(shapes)) throw new Error('Annotations must be a shapes object.');
    return Object.entries(shapes).map(([key, entry]) => {
      const index = Number(key);
      if (!/^(0|[1-9]\d*)$/.test(key) || !Number.isSafeInteger(index) || index >= totalPaths) throw new Error('Shape index ' + key + ' is outside this version.');
      if (!entry || typeof entry !== 'object' || !annotationActions.includes(entry.action)) throw new Error('Unsupported annotation action for shape #' + index + '.');
      if (entry.note !== undefined && typeof entry.note !== 'string') throw new Error('The note for shape #' + index + ' must be text.');
      return [index, { action: entry.action, note: entry.note || '' }];
    });
  }

  function validateAnnotationImport(imported, identity) {
    for (const field of ['source', 'sourceSha256', 'totalPaths']) {
      if (!imported || imported[field] !== identity[field]) throw new Error(field + ' does not match the active version. Choose its matching export; no annotations were changed.');
    }
    // Validate the whole batch before the caller mutates any annotation or autosave.
    return validateAnnotationEntries(imported.shapes, identity.totalPaths);
  }

  function swatchMarkup(fill) {
    // Restrict previews to plain colors. Never accept CSS declarations, functions or external URLs.
    const color = /^(#[\da-f]{3}|#[\da-f]{4}|#[\da-f]{6}|#[\da-f]{8}|black|white|transparent)$/i.test(fill) ? fill : '';
    return '<span class="sw" aria-hidden="true"' + (color ? ' style="background-color:' + escape(color) + '"' : ' title="Fill preview unavailable"') + '></span>';
  }

  // Keep the same artwork point at the center when viewport geometry changes. Independent
  // pre-blink views are raw snapshots so exit restores each exact scale/translation.
  function createCompareViews(cmp, panes, controls, draw, fit) {
    const sizes = new Map();
    let saved = null;
    const rect = pane => pane.viewport.getBoundingClientRect();
    const active = () => panes.find(pane => pane.key === cmp.activeKey) || panes[0];
    const initializedSource = () => active().viewInitialized ? active() : panes.find(pane => pane.viewInitialized);
    const visible = size => Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;
    const view = (pane, size = sizes.get(pane) || rect(pane)) => ({
      scale: pane.scale, tx: pane.tx, ty: pane.ty,
      x: (size.width / 2 - pane.tx) / pane.scale, y: (size.height / 2 - pane.ty) / pane.scale,
      initialized: pane.viewInitialized, size: { width: size.width, height: size.height },
    });
    const render = pane => {
      const size = rect(pane);
      if (!pane.viewInitialized || !visible(size)) return;
      sizes.set(pane, size); draw(pane);
    };
    const place = (pane, focal) => {
      const size = rect(pane);
      if (!visible(size)) return;
      pane.scale = focal.scale;
      pane.tx = size.width / 2 - focal.x * focal.scale;
      pane.ty = size.height / 2 - focal.y * focal.scale;
      pane.viewInitialized = true;
      render(pane);
    };
    const fitPending = pane => {
      if (pane.viewInitialized || pane.loadState !== 'ready' || !visible(rect(pane))) return;
      const previousKey = cmp.activeKey;
      fit(pane);
      cmp.activeKey = previousKey; // An automatic first camera is not a new user inspection.
    };
    function apply(pane) {
      if (!pane.viewInitialized || !visible(rect(pane))) return;
      cmp.activeKey = pane.key;
      const focal = view(pane, rect(pane));
      render(pane);
      if (cmp.link && cmp.ready) for (const other of panes) if (other !== pane) place(other, focal);
    }
    function resize() {
      if (cmp.link && cmp.ready) {
        const source = initializedSource();
        if (source) {
          const focal = view(source);
          for (const pane of panes) place(pane, focal);
        } else fitPending(panes.find(pane => pane.loadState === 'ready' && visible(rect(pane))) || panes[0]);
      } else for (const pane of panes) {
        if (pane.viewInitialized) place(pane, view(pane));
        else fitPending(pane);
      }
    }
    function updateBlink() {
      controls.grid.classList.toggle('manual-blink', cmp.blink);
      controls.grid.classList.toggle('blink-b', cmp.blinkSide === 'B');
      controls.toggle.setAttribute('aria-pressed', String(cmp.blink));
      controls.toggle.disabled = !cmp.ready;
      controls.switch.disabled = !cmp.blink || !cmp.ready;
      controls.switch.textContent = cmp.blinkSide === 'A' ? 'Show B' : 'Show A';
      const visible = panes.find(pane => pane.key === cmp.blinkSide);
      controls.status.textContent = cmp.blink ? 'Viewing ' + visible.key + ' · ' + (visible.versionId || 'loading…') : 'Side by side';
    }
    function setBlink(on) {
      if (on === cmp.blink) return;
      resize(); // Establish any pending cameras before capturing a blink inspection.
      const source = initializedSource();
      if (!source) return;
      const focal = view(source);
      if (on) {
        saved = new Map(panes.map(pane => [pane, view(pane)]));
        cmp.previousLink = cmp.link;
        cmp.blinkSide = source.key;
        cmp.link = true;
      } else cmp.link = cmp.previousLink;
      cmp.blink = on;
      controls.link.checked = cmp.link;
      controls.link.disabled = on;
      updateBlink(); // Measure the new layout only after switching the grid treatment.
      if (!on && !cmp.link) {
        for (const pane of panes) {
          const old = saved.get(pane);
          Object.assign(pane, { scale: old.scale, tx: old.tx, ty: old.ty, viewInitialized: old.initialized });
          if (old.initialized) sizes.set(pane, old.size); else sizes.delete(pane);
          fitPending(pane);
          render(pane);
        }
      } else for (const pane of panes) place(pane, focal);
      if (!on) saved = null;
    }
    return { apply, resize, updateBlink, setBlink };
  }

  return {
    analyzeShapes, analysisSummary, analysisPayload, detailMarkup, analysisMarkdown,
    drawGeometry, rootTransform, buildAlignment, comparison, compareMarkup, defaultCompareIds,
    annotationActions, validateAnnotationImport, validateAnnotationEntries, swatchMarkup, createCompareViews,
  };
});
