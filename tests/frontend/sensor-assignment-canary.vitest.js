import { describe, expect, it, vi } from 'vitest';
import {
  buildSensorScanSnapshot,
  selectAssignmentRows,
  describeMissingSensors,
  sensorFaultBannerHtml,
  terrariumOptionsHtml,
  sensorProbeRowHtml,
  sensorAssignmentBodyHtml,
  collectAssignedProbes,
  computeHistoryReuseConflicts,
  formatHistoryConflictsList,
  isV8SensorMapResponse,
  isValidCanaryNodeMap,
  selectValidCanaryNodeMaps,
  findCanaryUnresolvedNodeMap,
  resolveCanaryNodeSelection,
  canaryScanDetectionByChannel,
  canaryNodeSafeScanChannels,
  canaryPendingView,
  describeCanaryPhase,
  generateCanaryOperationId,
  buildCanaryViewModel,
  terrariumDisplayName,
  canaryAssignmentBodyHtml,
  // V8 assignment-parity editor (BW-07 Phase E)
  splitHeaterProbes
} from '../../public/app/domain/sensor-assignment.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const escapeHtml = str => String(str ?? '').replace(/[&<>'"]/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
}[ch]));


  describe('V8 Owner canary (BW-07 PR5b)', () => {
    const escapeHtml = str => String(str ?? '').replace(/[&<>'"]/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    }[ch]));

    describe('isV8SensorMapResponse', () => {
      it('is true only for the array (V8) shape', () => {
        expect(isV8SensorMapResponse([])).toBe(true);
        expect(isV8SensorMapResponse([{ node_id: 'node' }])).toBe(true);
      });

      it('is false for the legacy/V7 { probes } object shape and other values', () => {
        expect(isV8SensorMapResponse({ probes: [] })).toBe(false);
        expect(isV8SensorMapResponse(null)).toBe(false);
        expect(isV8SensorMapResponse(undefined)).toBe(false);
        expect(isV8SensorMapResponse('probes')).toBe(false);
      });
    });

    describe('isValidCanaryNodeMap / selectValidCanaryNodeMaps', () => {
      it('accepts a well-formed node map and rejects malformed ones', () => {
        expect(isValidCanaryNodeMap({ node_id: 'node', node_version: 'a'.repeat(64), probes: [] })).toBe(true);
        expect(isValidCanaryNodeMap(null)).toBe(false);
        expect(isValidCanaryNodeMap({})).toBe(false);
        expect(isValidCanaryNodeMap({ node_id: 'node' })).toBe(false); // missing node_version/probes
        expect(isValidCanaryNodeMap({ node_version: 'a'.repeat(64), probes: [] })).toBe(false); // missing node_id
        expect(isValidCanaryNodeMap({ node_id: 'node', node_version: 'a'.repeat(64), probes: 'nope' })).toBe(false);
      });

      it('keeps every well-formed entry (never just the first) and drops malformed ones, in server order', () => {
        const maps = [
          { node_id: 'node-1', node_version: 'a'.repeat(64), probes: [] },
          { node_id: 'node', probes: [] }, // malformed: missing node_version
          { node_id: 'node-2', node_version: 'b'.repeat(64), probes: [] }
        ];
        expect(selectValidCanaryNodeMaps(maps)).toEqual([maps[0], maps[2]]);
      });

      it('defaults to an empty array for a non-array or empty input', () => {
        expect(selectValidCanaryNodeMaps(null)).toEqual([]);
        expect(selectValidCanaryNodeMaps([])).toEqual([]);
        expect(selectValidCanaryNodeMaps({})).toEqual([]);
      });
    });

    describe('findCanaryUnresolvedNodeMap / resolveCanaryNodeSelection', () => {
      const idleA = { node_id: 'node-a', node_version: 'a'.repeat(64), probes: [], unresolved_operation: null };
      const idleB = { node_id: 'node-b', node_version: 'b'.repeat(64), probes: [], unresolved_operation: null };
      const unresolvedC = { node_id: 'node-c', node_version: 'c'.repeat(64), probes: [], unresolved_operation: { operation_id: 'op-1', phase: 'requested', blocked_code: null } };

      it('finds the (at most one) node carrying an unresolved operation', () => {
        expect(findCanaryUnresolvedNodeMap([idleA, unresolvedC, idleB])).toBe(unresolvedC);
        expect(findCanaryUnresolvedNodeMap([idleA, idleB])).toBeNull();
        expect(findCanaryUnresolvedNodeMap()).toBeNull();
      });

      it('auto-selects the sole valid node when exactly one exists — nothing to choose', () => {
        expect(resolveCanaryNodeSelection([idleA])).toMatchObject({ selectedMap: idleA, needsSelection: false, multipleIdle: false });
      });

      it('never silently picks the first node when multiple valid, idle nodes exist and none is selected yet', () => {
        const resolution = resolveCanaryNodeSelection([idleA, idleB], '');
        expect(resolution.selectedMap).toBeNull();
        expect(resolution.needsSelection).toBe(true);
        expect(resolution.multipleIdle).toBe(true);
        expect(resolution.validMaps).toEqual([idleA, idleB]);
      });

      it('resolves to the Owner\u2019s explicit node choice among multiple valid, idle nodes', () => {
        const resolution = resolveCanaryNodeSelection([idleA, idleB], 'node-b');
        expect(resolution.selectedMap).toBe(idleB);
        expect(resolution.needsSelection).toBe(false);
        expect(resolution.multipleIdle).toBe(true);
      });

      it('requires re-selection (does not fall back to a first node) when the selected id no longer names a valid node', () => {
        const resolution = resolveCanaryNodeSelection([idleA, idleB], 'gone');
        expect(resolution.selectedMap).toBeNull();
        expect(resolution.needsSelection).toBe(true);
      });

      it('an unresolved operation anywhere always wins node resolution, ignoring any other selectedNodeId', () => {
        const resolution = resolveCanaryNodeSelection([idleA, unresolvedC, idleB], 'node-b');
        expect(resolution.selectedMap).toBe(unresolvedC);
        expect(resolution.needsSelection).toBe(false);
        expect(resolution.multipleIdle).toBe(false); // no picker while a node is pinned by an unresolved op
      });

      it('resolves to null with no selection needed when there are zero valid nodes', () => {
        expect(resolveCanaryNodeSelection([])).toMatchObject({ selectedMap: null, needsSelection: false, multipleIdle: false, validMaps: [] });
        expect(resolveCanaryNodeSelection(null)).toMatchObject({ selectedMap: null, needsSelection: false, multipleIdle: false });
      });
    });

    describe('canaryScanDetectionByChannel', () => {
      it('reads only channel and detected, ignoring a scan entry\u2019s own terrarium/label claims', () => {
        const malicious = [
          { channel: 0, detected: true, terrarium: 'attacker-terrarium', label: 'attacker-label' },
          { channel: 1, detected: false, terrarium: 'ambient', label: 'heater' }
        ];
        expect(canaryScanDetectionByChannel(malicious)).toEqual({ 0: true, 1: false });
      });

      it('ignores malformed entries and non-array input', () => {
        expect(canaryScanDetectionByChannel([null, { channel: 'not-a-number', detected: true }, {}])).toEqual({});
        expect(canaryScanDetectionByChannel(null)).toEqual({});
        expect(canaryScanDetectionByChannel(undefined)).toEqual({});
      });

      it('treats a malformed (non-boolean) `detected` value as unknown, never as a "not detected" claim', () => {
        // `detected: 'yes'` is not a real report either way — it must be omitted (unknown
        // downstream), not silently read as `false`, which would present a false "Not detected"
        // fault for a probe whose real status was never actually reported.
        expect(canaryScanDetectionByChannel([{ channel: 2, detected: 'yes' }])).toEqual({});
        expect(canaryScanDetectionByChannel([{ channel: 3, detected: null }])).toEqual({});
        expect(canaryScanDetectionByChannel([{ channel: 4, detected: undefined }])).toEqual({});
        expect(canaryScanDetectionByChannel([{ channel: 5, detected: 1 }])).toEqual({});
      });

      it('reads a genuine boolean false as a confirmed "not detected"', () => {
        expect(canaryScanDetectionByChannel([{ channel: 0, detected: false }])).toEqual({ 0: false });
      });
    });

    describe('canaryNodeSafeScanChannels', () => {
      // GET /api/sensors/scan (routes/sensors.js) has no node_id in real deployments — a bare
      // channel number is only safe to trust for THIS node when it is the only valid node.
      it('passes every entry through unfiltered when it is the sole valid node', () => {
        const entries = [{ channel: 0, detected: true }, { channel: 1, detected: false }];
        expect(canaryNodeSafeScanChannels(entries, { nodeId: 'node-1', singleNode: true })).toEqual(entries);
      });

      it('never keys a multi-node scan by channel alone: drops every entry with no matching node_id', () => {
        const entries = [{ channel: 0, detected: true }, { channel: 0, detected: true, node_id: 'node-2' }];
        expect(canaryNodeSafeScanChannels(entries, { nodeId: 'node-1', singleNode: false })).toEqual([]);
      });

      it('trusts only an entry that explicitly names this exact node_id when multiple nodes exist', () => {
        const entries = [
          { channel: 0, detected: true, node_id: 'node-1' },
          { channel: 0, detected: false, node_id: 'node-2' }
        ];
        expect(canaryNodeSafeScanChannels(entries, { nodeId: 'node-1', singleNode: false })).toEqual([entries[0]]);
      });

      it('defaults to an empty array for non-array input', () => {
        expect(canaryNodeSafeScanChannels(null, { nodeId: 'node-1', singleNode: true })).toEqual([]);
        expect(canaryNodeSafeScanChannels(undefined, { nodeId: 'node-1', singleNode: false })).toEqual([]);
      });
    });

    // A serialized (terrarium,label) scope key (`canaryScopeKey`/`parseCanaryScopeKey`) no longer
    // exists: Phase E's editor identifies each row by data attributes on its own DOM row instead
    // of a value picked from a single global scope <select> (see the domain module's "V8
    // assignment-parity editor" section comment). Scope-uniqueness coverage for the current
    // (terrarium,label) identity model lives in `validateDraftRows`/`classifyCompleteMapDiff`,
    // exercised in tests/frontend/sensor-assignment-editor.vitest.js.

    describe('splitHeaterProbes', () => {
      it('omits the exact label "heater" from editableProbes but keeps it in heaterProbes', () => {
        const probes = [
          { channel: 2, terrarium: 'primary', label: 'Cool Side' },
          { channel: 0, terrarium: 'ambient', label: 'heater' },
          { channel: 1, terrarium: 'primary', label: 'Warm Side' }
        ];
        expect(splitHeaterProbes(probes)).toEqual({
          heaterProbes: [{ channel: 0, terrarium: 'ambient', label: 'heater' }],
          editableProbes: [
            { channel: 2, terrarium: 'primary', label: 'Cool Side' },
            { channel: 1, terrarium: 'primary', label: 'Warm Side' }
          ]
        });
      });

      it('does not treat a label that merely contains "heater" as the heater scope (exact match only)', () => {
        const probes = [{ channel: 0, terrarium: 'primary', label: 'Sub-heater mat' }];
        expect(splitHeaterProbes(probes)).toEqual({ heaterProbes: [], editableProbes: probes });
      });

      it('defaults to empty arrays for missing/non-array input', () => {
        expect(splitHeaterProbes()).toEqual({ heaterProbes: [], editableProbes: [] });
        expect(splitHeaterProbes(null)).toEqual({ heaterProbes: [], editableProbes: [] });
      });
    });


    describe('terrariumDisplayName', () => {
      const registry = [{ id: 'primary', name: 'Primary Enclosure', role: 'enclosure' }];

      it('retains the canonical id alongside the friendly name for a registered terrarium', () => {
        expect(terrariumDisplayName('primary', registry, escapeHtml)).toBe('Primary Enclosure (primary)');
      });

      it('retains the canonical "ambient" id for the Room Reference scope', () => {
        expect(terrariumDisplayName('ambient', registry, escapeHtml)).toBe('\u{1F321}\uFE0F Room Reference (ambient)');
      });

      it('shows the raw id once (not duplicated) when there is no registry match', () => {
        expect(terrariumDisplayName('unregistered-zone', registry, escapeHtml)).toBe('unregistered-zone');
      });

      it('never replaces the canonical id even when the friendly name is escaped', () => {
        const dirtyRegistry = [{ id: 't&<1', name: '<script>x</script>', role: 'enclosure' }];
        const html = terrariumDisplayName('t&<1', dirtyRegistry, escapeHtml);
        expect(html).toContain('t&amp;&lt;1');
        expect(html).not.toContain('<script>x</script>');
      });
    });

    describe('canaryPendingView', () => {
      it('returns null when there is no unresolved operation', () => {
        expect(canaryPendingView(null)).toBeNull();
        expect(canaryPendingView(undefined)).toBeNull();
      });

      it('is cancellable only when requested and not blocked', () => {
        const view = canaryPendingView({ operation_id: 'op-1', intent: 'start_fresh', phase: 'requested', blocked_code: null, desired_probes: [] });
        expect(view).toMatchObject({ operationId: 'op-1', phase: 'requested', blocked: false, cancellable: true });
      });

      it('is never cancellable once blocked, even from the requested phase', () => {
        const view = canaryPendingView({ operation_id: 'op-1', phase: 'requested', blocked_code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', desired_probes: [] });
        expect(view).toMatchObject({ blocked: true, cancellable: false });
      });

      it.each(['published', 'acknowledged', 'switched'])('is read-only (not cancellable) once %s, even when not blocked', phase => {
        const view = canaryPendingView({ operation_id: 'op-1', phase, blocked_code: null, desired_probes: [] });
        expect(view.cancellable).toBe(false);
        expect(view.blocked).toBe(false);
      });

      it('defaults desiredProbes to an empty array when missing/malformed', () => {
        expect(canaryPendingView({ operation_id: 'op-1', phase: 'requested', blocked_code: null }).desiredProbes).toEqual([]);
        expect(canaryPendingView({ operation_id: 'op-1', phase: 'requested', blocked_code: null, desired_probes: 'nope' }).desiredProbes).toEqual([]);
      });
    });

    describe('describeCanaryPhase', () => {
      it('describes every real unblocked phase in grounded, plain language, proving only what the phase itself proves', () => {
        // `requested` must not claim automatic sending — GET exposes no publication flag, so this
        // states only what is provably true: saved, and cancellable before it is sent. Derived
        // from the full pending view (not phase alone) so a blocked `requested` never reaches
        // this branch (see below).
        expect(describeCanaryPhase({ phase: 'requested', blocked: false })).toMatch(/saved for review/i);
        expect(describeCanaryPhase({ phase: 'requested', blocked: false })).toMatch(/cancel this before it is sent/i);
        expect(describeCanaryPhase({ phase: 'requested', blocked: false })).not.toMatch(/waiting to send/i);
        expect(describeCanaryPhase({ phase: 'published', blocked: false })).toMatch(/sent to the sensor hub/i);
        expect(describeCanaryPhase({ phase: 'acknowledged', blocked: false })).toMatch(/confirmed by the hub/i);
        expect(describeCanaryPhase({ phase: 'switched', blocked: false })).toMatch(/switched on the hub/i);
      });

      it('falls back to a generic message for an unknown phase', () => {
        expect(describeCanaryPhase({ phase: 'committed', blocked: false })).toBe('In progress.');
        expect(describeCanaryPhase({ phase: undefined, blocked: false })).toBe('In progress.');
        expect(describeCanaryPhase(undefined)).toBe('In progress.');
      });

      // ora-6: a blocked `requested` must never say "you can cancel" (canaryPendingView already
      // makes `cancellable` false while blocked; this proves the COPY agrees) or imply the
      // operation is quietly moving forward on its own.
      it('never claims cancellability or forward movement while blocked, for every phase it can block from', () => {
        for (const phase of ['requested', 'published', 'acknowledged', 'switched']) {
          const text = describeCanaryPhase({ phase, blocked: true });
          expect(text).toMatch(new RegExp(`Blocked at ${phase}`));
          expect(text).not.toMatch(/you can cancel/i);
          expect(text).not.toMatch(/waiting to send/i);
          expect(text).not.toMatch(/switching to the fresh series/i);
        }
      });
    });

    // `canaryPreviewRows` (single-scope "starting fresh" flag on a flat preview list) no longer
    // exists: Phase E's review step is a full complete-map diff (unchanged/channel-changed/
    // removed/relabeled/added), not a single flagged row. See `classifyCompleteMapDiff`,
    // `deriveRelabelPairs`, and `buildAssignmentReviewModel`, covered in
    // tests/frontend/sensor-assignment-editor.vitest.js.


    describe('generateCanaryOperationId', () => {
      it('generates a lowercase UUID v4 via crypto.randomUUID when available', () => {
        expect(typeof crypto.randomUUID).toBe('function');
        const id = generateCanaryOperationId();
        expect(id).toMatch(UUID_V4);
        expect(id).toBe(id.toLowerCase());
      });

      it('prefers native crypto.randomUUID when available and does not invoke getRandomValues or Math.random', () => {
        const mathSpy = vi.spyOn(Math, 'random');
        const getRandomValuesSpy = vi.fn();
        const randomUUIDSpy = vi.fn(() => '01234567-89ab-4000-8000-0123456789ab');
        vi.stubGlobal('crypto', {
          randomUUID: randomUUIDSpy,
          getRandomValues: getRandomValuesSpy
        });
        try {
          const id = generateCanaryOperationId();
          expect(id).toBe('01234567-89ab-4000-8000-0123456789ab');
          expect(randomUUIDSpy).toHaveBeenCalledTimes(1);
          expect(getRandomValuesSpy).not.toHaveBeenCalled();
          expect(mathSpy).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllGlobals();
          mathSpy.mockRestore();
        }
      });

      it('generates a deterministic lowercase UUID v4 from getRandomValues fixed bytes, calling getRandomValues exactly once and never Math.random', () => {
        const mathSpy = vi.spyOn(Math, 'random');
        const fixedBytes = new Uint8Array([
          0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef,
          0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10
        ]);
        const getRandomValues = vi.fn(buffer => {
          buffer.set(fixedBytes);
          return buffer;
        });
        vi.stubGlobal('crypto', { getRandomValues });
        try {
          const id = generateCanaryOperationId();
          // byte[6]: 0xcd -> (0xcd & 0x0f) | 0x40 = 0x4d
          // byte[8]: 0xfe -> (0xfe & 0x3f) | 0x80 = 0xbe
          expect(id).toBe('01234567-89ab-4def-bedc-ba9876543210');
          expect(id).toMatch(UUID_V4);
          expect(id).toBe(id.toLowerCase());
          expect(getRandomValues).toHaveBeenCalledTimes(1);
          expect(getRandomValues.mock.calls[0][0]).toBeInstanceOf(Uint8Array);
          expect(getRandomValues.mock.calls[0][0]).toHaveLength(16);
          expect(mathSpy).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllGlobals();
          mathSpy.mockRestore();
        }
      });

      it('correctly sets UUID v4 version (4) and RFC variant bits on all-zero and all-0xff boundary buffers', () => {
        const zeros = vi.fn(buffer => {
          buffer.fill(0x00);
          return buffer;
        });
        vi.stubGlobal('crypto', { getRandomValues: zeros });
        try {
          const zeroId = generateCanaryOperationId();
          expect(zeroId).toBe('00000000-0000-4000-8000-000000000000');
          expect(zeroId).toMatch(UUID_V4);
        } finally {
          vi.unstubAllGlobals();
        }

        const ffs = vi.fn(buffer => {
          buffer.fill(0xff);
          return buffer;
        });
        vi.stubGlobal('crypto', { getRandomValues: ffs });
        try {
          const ffId = generateCanaryOperationId();
          // 0xff: byte[6] -> (0xff & 0x0f) | 0x40 = 0x4f; byte[8] -> (0xff & 0x3f) | 0x80 = 0xbf
          expect(ffId).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
          expect(ffId).toMatch(UUID_V4);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('fails closed with actionable typed error when crypto is undefined — never a weak Math.random fallback', () => {
        // jsdom (and browsers) expose randomUUID on Crypto.prototype, not as an own property of
        // the `crypto` instance, so deleting `crypto.randomUUID` is a no-op — remove the whole
        // global instead to genuinely exercise the unavailable case.
        vi.stubGlobal('crypto', undefined);
        try {
          expect(() => generateCanaryOperationId()).toThrow();
          try {
            generateCanaryOperationId();
            expect.unreachable();
          } catch (err) {
            expect(err.code).toBe('SENSOR_ASSIGNMENT_CANARY_NO_SECURE_RANDOM');
            expect(err.message).toMatch(/[a-z]/i); // a real, actionable message — not blank
          }
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('fails closed when crypto exists but provides neither randomUUID nor getRandomValues', () => {
        vi.stubGlobal('crypto', {});
        try {
          expect(() => generateCanaryOperationId()).toThrow();
          try {
            generateCanaryOperationId();
            expect.unreachable();
          } catch (err) {
            expect(err.code).toBe('SENSOR_ASSIGNMENT_CANARY_NO_SECURE_RANDOM');
            expect(err.message).toMatch(/secure/i);
          }
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it('generates unique-looking ids across repeated calls with native randomUUID', () => {
        const ids = new Set(Array.from({ length: 20 }, () => generateCanaryOperationId()));
        expect(ids.size).toBe(20);
        for (const id of ids) {
          expect(id).toMatch(UUID_V4);
          expect(id).toBe(id.toLowerCase());
        }
      });

      it('generates unique-looking ids across repeated calls with getRandomValues fallback', () => {
        const realGetRandomValues = crypto.getRandomValues.bind(crypto);
        vi.stubGlobal('crypto', { getRandomValues: realGetRandomValues });
        try {
          const ids = new Set(Array.from({ length: 20 }, () => generateCanaryOperationId()));
          expect(ids.size).toBe(20);
          for (const id of ids) {
            expect(id).toMatch(UUID_V4);
            expect(id).toBe(id.toLowerCase());
          }
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    describe('buildCanaryViewModel', () => {
      const probes = [
        { channel: 0, terrarium: 'primary', label: 'Warm Side' },
        { channel: 1, terrarium: 'ambient', label: 'heater' }
      ];

      it('is unavailable with no node selection needed for a null/malformed/empty maps list', () => {
        expect(buildCanaryViewModel({ maps: null })).toEqual({ available: false, needsNodeSelection: false, nodeOptions: [], validMaps: [] });
        expect(buildCanaryViewModel({ maps: [{ node_id: 'node' }] })).toEqual({ available: false, needsNodeSelection: false, nodeOptions: [], validMaps: [] });
        expect(buildCanaryViewModel({ maps: [] })).toEqual({ available: false, needsNodeSelection: false, nodeOptions: [], validMaps: [] });
      });

      it('annotates probe rows with scan detection by channel only, defaulting to null (unknown) when scan is silent', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes, unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map], scanChannels: [{ channel: 0, detected: true, terrarium: 'wrong', label: 'wrong' }] });
        expect(viewModel.probeRows).toEqual([
          { channel: 0, terrarium: 'primary', label: 'Warm Side', detected: true },
          { channel: 1, terrarium: 'ambient', label: 'heater', detected: null }
        ]);
      });

      // Phase E: there is no single "eligible scope"/"selectedScope" anymore — the view model
      // instead splits the frozen active map into the immutable `heaterProbes` and the editable
      // `editableProbes` the editor renders as one row each (see `splitHeaterProbes`).
      it('splits the heater scope into heaterProbes while keeping every probe in probeRows', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes, unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        expect(viewModel.probeRows).toHaveLength(2);
        expect(viewModel.editableProbes).toEqual([{ channel: 0, terrarium: 'primary', label: 'Warm Side' }]);
        expect(viewModel.heaterProbes).toEqual([{ channel: 1, terrarium: 'ambient', label: 'heater' }]);
      });

      it('carries through the pending view built from unresolved_operation', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes, unresolved_operation: { operation_id: 'op-1', phase: 'requested', blocked_code: null, desired_probes: [] } };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        expect(viewModel.pending).toMatchObject({ operationId: 'op-1', cancellable: true });
      });

      it('has an empty editableProbes (only heaterProbes) when every active probe is the heater', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes: [{ channel: 0, terrarium: 'ambient', label: 'heater' }], unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        expect(viewModel.editableProbes).toEqual([]);
        expect(viewModel.heaterProbes).toEqual([{ channel: 0, terrarium: 'ambient', label: 'heater' }]);
      });


      // Multi-node selection (BW-07 PR5b hardening): node choices come only from the GET
      // authority response, never a hard-coded id and never a silent maps[0].
      describe('multi-node selection', () => {
        const nodeA = { node_id: 'node-a', node_version: 'a'.repeat(64), probes, unresolved_operation: null };
        const nodeB = { node_id: 'node-b', node_version: 'b'.repeat(64), probes: [{ channel: 0, terrarium: 'secondary', label: 'Cool Side' }], unresolved_operation: null };

        it('auto-selects the sole valid node and reports no node options (nothing to pick)', () => {
          const viewModel = buildCanaryViewModel({ maps: [nodeA] });
          expect(viewModel.available).toBe(true);
          expect(viewModel.nodeId).toBe('node-a');
          expect(viewModel.selectedNodeId).toBe('node-a');
          expect(viewModel.nodeOptions).toEqual([]);
        });

        it('requires explicit Owner selection among multiple valid, idle nodes — no silent first-node choice', () => {
          const viewModel = buildCanaryViewModel({ maps: [nodeA, nodeB] });
          expect(viewModel.available).toBe(false);
          expect(viewModel.needsNodeSelection).toBe(true);
          expect(viewModel.nodeOptions).toEqual([{ nodeId: 'node-a' }, { nodeId: 'node-b' }]);
        });

        it('resolves to the exact node named by selectedNodeId once the Owner picks one', () => {
          const viewModel = buildCanaryViewModel({ maps: [nodeA, nodeB], selectedNodeId: 'node-b' });
          expect(viewModel.available).toBe(true);
          expect(viewModel.nodeId).toBe('node-b');
          expect(viewModel.nodeVersion).toBe('b'.repeat(64));
          expect(viewModel.editableProbes).toEqual([{ channel: 0, terrarium: 'secondary', label: 'Cool Side' }]);
          // The picker itself is still offered (switching nodes stays possible).
          expect(viewModel.nodeOptions).toEqual([{ nodeId: 'node-a' }, { nodeId: 'node-b' }]);
        });

        it('an unresolved operation on a non-first node still renders deterministically, without a node picker or any bypass', () => {
          const unresolvedB = { ...nodeB, unresolved_operation: { operation_id: 'op-9', phase: 'requested', blocked_code: null, desired_probes: nodeB.probes } };
          // Even though the Owner's session state points at node-a, the unresolved operation on
          // node-b must win — the UI can never let a re-selection hide a global unresolved block.
          const viewModel = buildCanaryViewModel({ maps: [nodeA, unresolvedB], selectedNodeId: 'node-a' });
          expect(viewModel.available).toBe(true);
          expect(viewModel.nodeId).toBe('node-b');
          expect(viewModel.pending).toMatchObject({ operationId: 'op-9' });
          expect(viewModel.nodeOptions).toEqual([]); // no picker while a node is pinned
        });

        it('freezes node_id/node_version/probes from exactly the selected GET map object', () => {
          const viewModel = buildCanaryViewModel({ maps: [nodeA, nodeB], selectedNodeId: 'node-b' });
          expect(viewModel.probeRows.map(r => ({ channel: r.channel, terrarium: r.terrarium, label: r.label }))).toEqual(nodeB.probes);
        });

        // ora-6: GET /api/sensors/scan has no node_id in real deployments, so a duplicate channel
        // number across two different valid nodes must never be cross-annotated.
        it('never cross-annotates a duplicate channel number across multiple valid nodes (scan lacks node_id)', () => {
          const dupChannelA = { node_id: 'node-a', node_version: 'a'.repeat(64), probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }], unresolved_operation: null };
          const dupChannelB = { node_id: 'node-b', node_version: 'b'.repeat(64), probes: [{ channel: 0, terrarium: 'secondary', label: 'Cool Side' }], unresolved_operation: null };
          const scanChannels = [{ channel: 0, detected: true }]; // no node_id at all — genuinely ambiguous
          const viewOnA = buildCanaryViewModel({ maps: [dupChannelA, dupChannelB], scanChannels, selectedNodeId: 'node-a' });
          const viewOnB = buildCanaryViewModel({ maps: [dupChannelA, dupChannelB], scanChannels, selectedNodeId: 'node-b' });
          expect(viewOnA.probeRows).toEqual([{ channel: 0, terrarium: 'primary', label: 'Warm Side', detected: null }]);
          expect(viewOnB.probeRows).toEqual([{ channel: 0, terrarium: 'secondary', label: 'Cool Side', detected: null }]);
        });

        it('trusts a multi-node scan entry only when it explicitly names the selected node_id', () => {
          const dupChannelA = { node_id: 'node-a', node_version: 'a'.repeat(64), probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }], unresolved_operation: null };
          const dupChannelB = { node_id: 'node-b', node_version: 'b'.repeat(64), probes: [{ channel: 0, terrarium: 'secondary', label: 'Cool Side' }], unresolved_operation: null };
          const scanChannels = [
            { channel: 0, detected: true, node_id: 'node-a' },
            { channel: 0, detected: false, node_id: 'node-b' }
          ];
          const viewOnA = buildCanaryViewModel({ maps: [dupChannelA, dupChannelB], scanChannels, selectedNodeId: 'node-a' });
          const viewOnB = buildCanaryViewModel({ maps: [dupChannelA, dupChannelB], scanChannels, selectedNodeId: 'node-b' });
          expect(viewOnA.probeRows[0].detected).toBe(true);
          expect(viewOnB.probeRows[0].detected).toBe(false);
        });
      });
    });

    describe('canaryAssignmentBodyHtml', () => {
      const probes = [
        { channel: 0, terrarium: 'primary', label: 'Warm Side' },
        { channel: 1, terrarium: 'ambient', label: 'heater' }
      ];
      const registry = [{ id: 'primary', name: 'Primary Enclosure' }];

      it('renders a not-available message when the view model is unavailable', () => {
        const html = canaryAssignmentBodyHtml({ available: false }, { escapeHtml });
        expect(html).toMatch(/not available/i);
      });

      it('renders a node picker (and no map/CTA) when multiple valid, idle nodes need explicit selection', () => {
        const viewModel = buildCanaryViewModel({
          maps: [
            { node_id: 'node-a', node_version: 'a'.repeat(64), probes, unresolved_operation: null },
            { node_id: 'node-b', node_version: 'b'.repeat(64), probes, unresolved_operation: null }
          ]
        });
        const html = canaryAssignmentBodyHtml(viewModel, { terrariumsRegistry: registry, escapeHtml });
        expect(html).toMatch(/choose/i);
        expect(html).toContain('data-canary-role="node-select"');
        expect(html).toContain('node-a');
        expect(html).toContain('node-b');
        expect(html).not.toContain('data-canary-action="start-fresh"');
        expect(html).not.toContain('Warm Side'); // no map shown until a node is chosen
      });

      it('renders the idle editor with the node id, one editable row per non-heater probe, a read-only heater row, and one primary CTA', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes, unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        const html = canaryAssignmentBodyHtml(viewModel, { terrariumsRegistry: registry, escapeHtml });
        expect(html).toContain('node-1');
        expect(html).toContain('value="Warm Side"'); // the editable row's real <input> value...
        expect(html).not.toMatch(/<option[^>]*>[^<]*heater/i); // ...never offered as an editable terrarium option
        expect(html).toContain('sensor-assignment-heater-row'); // heater shown read-only...
        expect(html).not.toMatch(/data-assignment-field="label"[^>]*value="heater"/); // ...never as an editable row
        expect((html.match(/class="btn primary"/g) || []).length).toBe(1);
        expect(html).not.toContain('data-canary-action="cancel"');
        // A single valid node offers no node picker — there is nothing to choose between.
        expect(html).not.toContain('data-canary-role="node-select"');
        expect(html).toContain('Logical sensor series');
      });

      it('offers a node picker for switching when multiple valid, idle nodes exist even after one is selected', () => {
        const viewModel = buildCanaryViewModel({
          maps: [
            { node_id: 'node-a', node_version: 'a'.repeat(64), probes, unresolved_operation: null },
            { node_id: 'node-b', node_version: 'b'.repeat(64), probes, unresolved_operation: null }
          ],
          selectedNodeId: 'node-a'
        });
        const html = canaryAssignmentBodyHtml(viewModel, { terrariumsRegistry: registry, escapeHtml });
        expect(html).toContain('data-canary-role="node-select"');
        expect(html).toContain('value="node-a" selected');
      });

      // Detection badges only ever annotate EDITABLE rows — the heater row is always system-managed
      // read-only and never shows a Live/Not-detected badge at all (see `assignmentHeaterRowHtml`).
      it('renders a Live/Not detected badge on editable rows when scan reports detection, and no badge when scan is silent (unknown)', () => {
        const twoEditableProbes = [
          { channel: 0, terrarium: 'primary', label: 'Warm Side' },
          { channel: 2, terrarium: 'primary', label: 'Cool Side' }
        ];
        const map = { node_id: 'node-1', node_version: 'v1', probes: twoEditableProbes, unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map], scanChannels: [{ channel: 0, detected: true }, { channel: 2, detected: false }] });
        const html = canaryAssignmentBodyHtml(viewModel, { escapeHtml });
        expect(html).toContain('setup-check-badge ok">Live');
        expect(html).toContain('setup-check-badge warning">Not detected');

        const unknownViewModel = buildCanaryViewModel({ maps: [map] });
        const unknownHtml = canaryAssignmentBodyHtml(unknownViewModel, { escapeHtml });
        expect(unknownHtml).not.toContain('setup-check-badge ok">Live');
        expect(unknownHtml).not.toContain('Not detected');
      });

      it('falls back to an empty terrarium registry when explicitly given null (not just omitted)', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes, unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        const html = canaryAssignmentBodyHtml(viewModel, { terrariumsRegistry: null, escapeHtml });
        expect(html).toContain('primary'); // falls back to the raw id when no registry entry exists
      });

      // Phase E: there is no single global scope <select> anymore — each editable row owns its
      // own independent channel/terrarium <select>, and each marks only ITS OWN current value
      // selected (never another row's).
      it('marks only each row\u2019s own current channel/terrarium as selected across multiple editable rows', () => {
        const twoScopeProbes = [
          { channel: 0, terrarium: 'primary', label: 'Warm Side' },
          { channel: 2, terrarium: 'primary', label: 'Cool Side' }
        ];
        const map = { node_id: 'node-1', node_version: 'v1', probes: twoScopeProbes, unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        const html = canaryAssignmentBodyHtml(viewModel, { terrariumsRegistry: registry, escapeHtml });
        // One selected channel option per row (two rows = two selected channel options): 0 and 2.
        expect(html).toContain('<option value="0" selected>Channel 0</option>');
        expect(html).toContain('<option value="2" selected>Channel 2</option>');
        expect(html).not.toContain('<option value="1" selected>Channel 1</option>');
        // Existing-series terrariums are immutable private values, not editable relabel controls.
        expect((html.match(/data-assignment-field="terrarium" value="primary"/g) || []).length).toBe(2);
      });

      it('escapes an untrusted label/terrarium name', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes: [{ channel: 0, terrarium: 't&<1', label: '<script>x</script>' }], unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        const html = canaryAssignmentBodyHtml(viewModel, { escapeHtml });
        expect(html).not.toContain('<script>x</script>');        expect(html).toContain('&lt;script&gt;');
        expect(html).toContain('t&amp;&lt;1');
      });

      // Phase E: a heater-only node is no longer a dead end (the old canary's "no probe is
      // eligible" empty state) — the Owner can still add a brand-new probe row via the always-
      // present focused Assign action. There is just nothing to Move yet.
      it('renders zero existing-series rows (only the read-only heater row and focused Assign entry) when every active probe is the heater', () => {
        const map = { node_id: 'node-1', node_version: 'v1', probes: [{ channel: 0, terrarium: 'ambient', label: 'heater' }], unresolved_operation: null };
        const viewModel = buildCanaryViewModel({ maps: [map] });
        const html = canaryAssignmentBodyHtml(viewModel, { escapeHtml });
        expect(html).toContain('sensor-assignment-heater-row');
        expect(html).toContain('<div id="sensor-assignment-rows"></div>');
        expect(html).toContain('data-assignment-action="assign-probe"');
        expect(html).not.toContain('data-canary-action="start-fresh"');
      });

    });
  });
