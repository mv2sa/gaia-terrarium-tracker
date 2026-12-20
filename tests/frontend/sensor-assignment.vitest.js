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

describe('domain/sensor-assignment', () => {
  describe('buildSensorScanSnapshot', () => {
    it('keys the snapshot by channel, defaulting missing terrarium/label to empty strings', () => {
      expect(buildSensorScanSnapshot([
        { channel: 0, terrarium: 'primary', label: 'Warm Side' },
        { channel: 1 }
      ])).toEqual({
        0: { terrarium: 'primary', label: 'Warm Side' },
        1: { terrarium: '', label: '' }
      });
    });

    it('defaults to an empty snapshot when channels is missing', () => {
      expect(buildSensorScanSnapshot()).toEqual({});
    });
  });

  describe('selectAssignmentRows', () => {
    it('keeps channels that are detected OR have a saved assignment', () => {
      const channels = [
        { channel: 0, detected: true, terrarium: '' },
        { channel: 1, detected: false, terrarium: 'primary' }, // missing/failed but assigned
        { channel: 2, detected: false, terrarium: '' } // never assigned, not detected: drop
      ];
      expect(selectAssignmentRows(channels)).toEqual([channels[0], channels[1]]);
    });

    it('defaults to an empty array when channels is missing', () => {
      expect(selectAssignmentRows()).toEqual([]);
    });
  });

  describe('describeMissingSensors', () => {
    it('counts undetected rows and reports plurality', () => {
      const rows = [{ detected: true }, { detected: false }, { detected: false }];
      expect(describeMissingSensors(rows)).toEqual({ missing: [rows[1], rows[2]], count: 2, plural: true });
    });

    it('reports singular for exactly one missing sensor', () => {
      const rows = [{ detected: false }];
      expect(describeMissingSensors(rows)).toEqual({ missing: rows, count: 1, plural: false });
    });

    it('reports zero missing when all rows are detected', () => {
      expect(describeMissingSensors([{ detected: true }])).toEqual({ missing: [], count: 0, plural: false });
    });
  });

  describe('sensorFaultBannerHtml', () => {
    it('returns an empty string when nothing is missing', () => {
      expect(sensorFaultBannerHtml([{ detected: true }])).toBe('');
    });

    it('renders singular copy for exactly one missing sensor', () => {
      const html = sensorFaultBannerHtml([{ detected: false }]);
      expect(html).toContain('1 sensor missing or failed');
      expect(html).toContain('This probe was');
      expect(html).toContain('is no longer responding');
      expect(html).toContain('restore it automatically');
    });

    it('renders plural copy for more than one missing sensor', () => {
      const html = sensorFaultBannerHtml([{ detected: false }, { detected: false }]);
      expect(html).toContain('2 sensors missing or failed');
      expect(html).toContain('These probes were');
      expect(html).toContain('are no longer responding');
      expect(html).toContain('restore them automatically');
    });
  });

  describe('terrariumOptionsHtml', () => {
    const registry = [
      { id: 'primary', name: 'Primary Enclosure', role: 'enclosure' },
      { id: 'ambient-zone', name: 'Ambient Zone', role: 'reference' }
    ];

    it('excludes reference-role terrariums and appends a Room Reference option', () => {
      const html = terrariumOptionsHtml(registry, '', escapeHtml);
      expect(html).toContain('Primary Enclosure');
      expect(html).not.toContain('Ambient Zone');
      expect(html).toContain('value="ambient"');
      expect(html).toContain('Room Reference (ambient)');
    });

    it('marks the assigned terrarium option as selected', () => {
      const html = terrariumOptionsHtml(registry, 'primary', escapeHtml);
      expect(html).toContain('value="primary" selected');
    });

    it('marks the ambient reference option as selected when assigned to ambient', () => {
      const html = terrariumOptionsHtml(registry, 'ambient', escapeHtml);
      expect(html).toContain('value="ambient" selected');
    });

    it('falls back to the terrarium id when no name is set, and escapes untrusted values', () => {
      const html = terrariumOptionsHtml([{ id: 't&<1', name: '', role: 'enclosure' }], '', escapeHtml);
      expect(html).toContain('t&amp;&lt;1');
    });
  });

  describe('sensorProbeRowHtml', () => {
    const registry = [{ id: 'primary', name: 'Primary', role: 'enclosure' }];

    it('renders a detected probe row without fault controls', () => {
      const html = sensorProbeRowHtml({ channel: 3, terrarium: 'primary', label: 'Basking', detected: true }, registry, escapeHtml);
      expect(html).toContain('data-channel="3"');
      expect(html).toContain('Channel 3');
      expect(html).not.toContain('sensor-probe-row missing');
      expect(html).not.toContain('Missing / failed');
      expect(html).not.toContain('removeSensorProbe');
      expect(html).toContain('value="Basking"');
    });

    it('renders fault controls with a Remove action for a missing/failed probe', () => {
      const html = sensorProbeRowHtml({ channel: 5, terrarium: 'primary', label: '', detected: false }, registry, escapeHtml);
      expect(html).toContain('sensor-probe-row missing');
      expect(html).toContain('Missing / failed');
      expect(html).toContain('removeSensorProbe(5)');
    });

    it.each([null, '', -1, 2.5, 'unknown'])('never offers removal on an unverified channel %p', channel => {
      const html = sensorProbeRowHtml({ channel, terrarium: 'primary', label: 'Upper', detected: false }, registry, escapeHtml);
      expect(html).not.toContain('removeSensorProbe');
    });

    it('escapes label values to prevent HTML injection', () => {
      const html = sensorProbeRowHtml({ channel: 1, terrarium: '', label: '<script>x</script>', detected: true }, registry, escapeHtml);
      expect(html).not.toContain('<script>x</script>');
      expect(html).toContain('&lt;script&gt;');
    });
  });

  describe('sensorAssignmentBodyHtml', () => {
    const registry = [{ id: 'primary', name: 'Primary', role: 'enclosure' }];

    it('returns null when there are no rows to show (empty state handled by the caller)', () => {
      expect(sensorAssignmentBodyHtml([], registry, escapeHtml)).toBeNull();
      expect(sensorAssignmentBodyHtml([{ channel: 0, detected: false, terrarium: '' }], registry, escapeHtml)).toBeNull();
    });

    it('combines the fault banner and probe rows for a mixed detected/missing scan', () => {
      const channels = [
        { channel: 0, detected: true, terrarium: 'primary', label: 'Warm' },
        { channel: 1, detected: false, terrarium: 'primary', label: 'Cool' }
      ];
      const html = sensorAssignmentBodyHtml(channels, registry, escapeHtml);
      expect(html).toContain('sensor-fault-banner');
      expect(html).toContain('data-channel="0"');
      expect(html).toContain('data-channel="1"');
    });

    it('omits the banner when nothing is missing', () => {
      const channels = [{ channel: 0, detected: true, terrarium: 'primary', label: 'Warm' }];
      const html = sensorAssignmentBodyHtml(channels, registry, escapeHtml);
      expect(html).not.toContain('sensor-fault-banner');
    });
  });

  describe('collectAssignedProbes', () => {
    it('drops rows with no terrarium assigned and trims labels', () => {
      expect(collectAssignedProbes([
        { channel: '0', terrarium: 'primary', label: '  Warm Side  ' },
        { channel: '1', terrarium: '', label: 'Unassigned' }
      ])).toEqual([
        { channel: 0, terrarium: 'primary', label: 'Warm Side' }
      ]);
    });

    it('defaults to an empty array when rowsData is missing', () => {
      expect(collectAssignedProbes()).toEqual([]);
    });

    it('coerces channel to a number', () => {
      expect(collectAssignedProbes([{ channel: '4', terrarium: 'ambient', label: '' }])).toEqual([
        { channel: 4, terrarium: 'ambient', label: '' }
      ]);
    });
  });

  // PR4 frontend history-reuse contract: the server-authoritative existence check
  // (lib/services/sensors.js checkHistoryPresence / lib/services/sensor-authority.js
  // historyPresence) reports each normalized probe with a `has_history` boolean plus an optional
  // `last` timestamp — never a reading count. The (terrarium,label) identity on each normalized
  // probe is exactly what the Pi's map-normalize preview would persist (including
  // auto-disambiguated "<label> (chN)" suffixes), so conflict detection must compare against that
  // identity unchanged.
  describe('computeHistoryReuseConflicts', () => {
    it('ignores probes with no reported history', () => {
      const result = computeHistoryReuseConflicts([{ channel: 0, terrarium: 'primary', label: 'Warm', has_history: false }], {});
      expect(result).toEqual([]);
    });

    it('ignores an unchanged (terrarium,label) pair for the same channel — unchanged normalized identity never warns', () => {
      const snapshot = { 0: { terrarium: 'primary', label: 'Warm' } };
      const result = computeHistoryReuseConflicts(
        [{ channel: 0, terrarium: 'primary', label: 'Warm', has_history: true }],
        snapshot
      );
      expect(result).toEqual([]);
    });

    it('flags a new/changed assignment whose normalised label already has history', () => {
      const snapshot = { 0: { terrarium: 'primary', label: 'Cool' } };
      const changed = { channel: 0, terrarium: 'primary', label: 'Warm', has_history: true };
      expect(computeHistoryReuseConflicts([changed], snapshot)).toEqual([changed]);
    });

    it('flags an auto-disambiguated label the Pi preview reports for this channel — a normalized identity change always warns', () => {
      // The channel previously held the plain label "Warm"; the Pi's normalize preview now
      // reports this channel as "Warm (ch1)" because another channel also wants "Warm". That is a
      // different (terrarium,label) identity than the prior snapshot, so it must warn even though
      // the visible label the keeper typed didn't change.
      const snapshot = { 1: { terrarium: 'primary', label: 'Warm' } };
      const disambiguated = { channel: 1, terrarium: 'primary', label: 'Warm (ch1)', has_history: true };
      expect(computeHistoryReuseConflicts([disambiguated], snapshot)).toEqual([disambiguated]);
    });

    it('flags a channel with no prior snapshot entry (brand-new assignment reusing an old label)', () => {
      const reused = { channel: 2, terrarium: 'primary', label: 'Warm', has_history: true };
      expect(computeHistoryReuseConflicts([reused], {})).toEqual([reused]);
    });
  });

  describe('formatHistoryConflictsList', () => {
    it('reports existing history without claiming a reading count, and without a last-seen suffix when last is absent', () => {
      const list = formatHistoryConflictsList([{ label: 'Warm', terrarium: 'primary', has_history: true }]);
      expect(list).toBe('\u2022 \u201CWarm\u201D in primary \u2014 existing history');
      expect(list).not.toMatch(/\d+ reading/i);
    });

    it('includes an accessible, locale-formatted last-seen time when last is present, with no reading count', () => {
      const list = formatHistoryConflictsList([
        { label: 'Warm', terrarium: 'primary', has_history: true, last: '2024-01-01T00:00:00.000Z' }
      ]);
      expect(list).toContain('existing history, last reading ');
      expect(list).not.toMatch(/\d+ reading(s)? /);
      expect(list).toContain(new Date('2024-01-01T00:00:00.000Z').toLocaleString());
    });

    it('joins multiple conflicts with newlines', () => {
      const list = formatHistoryConflictsList([
        { label: 'Warm', terrarium: 'primary', has_history: true },
        { label: 'Cool', terrarium: 'primary', has_history: true }
      ]);
      expect(list.split('\n')).toHaveLength(2);
    });

    it('defaults to an empty string when conflicts is missing', () => {
      expect(formatHistoryConflictsList()).toBe('');
    });
  });

  // BW-07 PR5b: minimal V8 Owner canary. GET /api/sensors/map is the sole authority for node
  // identity, node_version, and the complete active probe map; scan is fetched independently and
  // may only annotate channel detection. These pure functions are what makes that split provable
  // without any DOM/network — see tests/frontend/settings-sensor-assignment-canary.vitest.js for
  // the fetch/DOM orchestration layer.
});
