'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createBuzzAcquisition } = require('../lib/buzz-acquisition');
const { readBuzzDeliveryWatermarks } = require('../lib/buzz-delivery');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { initSensorAuthorityStoreV10, openSensorAuthorityRequestV10 } = require('../lib/sensor-authority-store-v10');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { at, canopy, buzzFixture } = require('./helpers/buzz-store');

const authHash = (producer, generation, fence) =>
  crypto.createHash('sha256').update(JSON.stringify([producer, generation, fence])).digest('hex');

const CANOPY_AUTH = authHash('prod-1', 'gen-1', 1);
const FLOOR_AUTH = authHash('prod-2', 'gen-2', 1);

const floor = (minute, overrides = {}) => canopy(minute, {
  terrarium: 'Cloud Room', label: 'Floor', identity: 'floor-series', authorityIdentity: FLOOR_AUTH, ...overrides
});
const canopyAuth = (minute, overrides = {}) => canopy(minute, { authorityIdentity: CANOPY_AUTH, ...overrides });

function serverRow(terrarium, label, authorityIdentity, deliveredThrough, latestReceivedAt,
  { readingSeq = deliveredThrough, readingAt = latestReceivedAt } = {}) {
  return {
    terrarium, label, authorityIdentity, deliveredThrough, latestReceivedAt,
    latestReadingSequence: readingSeq, latestReadingReceivedAt: readingAt
  };
}

describe('Buzz Track 3: server sensor-history delivery', () => {
  let f;
  beforeEach(() => { f = buzzFixture(); f.store.setMonitoring(true); });
  afterEach(() => f.close());

  test('unconfigured server authority and disabled Pi sender stay unconfigured and retire open delivery episodes', () => {
    const uncfg = f.check(0, 'ok', [canopyAuth(0, { sequence: 1 })], {
      senderEnabled: true, delivery: { status: 'unconfigured', assignments: [] }
    });
    expect(uncfg.domains).toEqual({ sensors: 'available', historyDelivery: 'unconfigured', cameras: 'unconfigured' });
    expect(uncfg.coverage).toBe('available');
    expect(uncfg.episodes).toEqual([]);

    // Now enable delivery and trigger a genuine stall (>30m).
    const lag = minute => f.check(minute, 'ok', [canopyAuth(minute, { sequence: 10 + minute })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10, at(5))] }
    });
    f.check(5, 'ok', [canopyAuth(5, { sequence: 10 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10, at(5))] }
    });
    for (let m = 10; m <= 40; m += 5) expect(lag(m).episodes).toEqual([]);
    const [episode] = lag(45).episodes;
    expect(episode).toMatchObject({ kind: 'history_delivery', source: 'Sensor hub', openedAt: at(45), recoveredAt: null, retiredAt: null });

    // Disabling sender on Pi retires the open delivery episode cleanly without alerting again.
    const disabled = f.check(50, 'ok', [canopyAuth(50, { sequence: 60 })], {
      senderEnabled: false, delivery: { status: 'ok', assignments: [] }
    });
    expect(disabled.domains.historyDelivery).toBe('unconfigured');
    expect(disabled.episodes[0]).toMatchObject({ id: episode.id, retiredAt: at(50), recoveredAt: null, historyOnly: true });
  });

  test('whole-hub delivery stall groups all lagging probes into one episode and recovers only on post-opening ingest', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 5 }), floor(0, { sequence: 8 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 5, at(0)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 8, at(0))
        ]
      }
    });
    for (let m = 5; m <= 35; m += 5) {
      const snap = f.check(m, 'ok', [canopyAuth(m, { sequence: 5 + m }), floor(m, { sequence: 8 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 5, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 8, at(0))
          ]
        }
      });
      expect(snap.episodes).toEqual([]);
    }
    const opened = f.check(40, 'ok', [canopyAuth(40, { sequence: 45 }), floor(40, { sequence: 48 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 5, at(0)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 8, at(0))
        ]
      }
    });
    expect(opened.episodes).toHaveLength(1);
    expect(opened.episodes[0]).toMatchObject({
      kind: 'history_delivery', source: 'Sensor hub', openedAt: at(40), alertEligible: true,
      affected: [{ terrarium: 'Fern House', label: 'Canopy' }, { terrarium: 'Cloud Room', label: 'Floor' }]
    });
    expect(opened.episodes[0].events.map(ev => ev.at)).toEqual([at(0), at(5), at(40)]);

    // Partial recovery (only Canopy caught up) cannot close the hub delivery episode.
    const partialRec = f.check(45, 'ok', [canopyAuth(45, { sequence: 50 }), floor(45, { sequence: 53 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 50, at(45)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 8, at(0))
        ]
      }
    });
    expect(partialRec.episodes[0].recoveredAt).toBeNull();

    // Old receivedAt (pre-opening) cannot recover even if sequence matches.
    const staleRec = f.check(50, 'ok', [canopyAuth(50, { sequence: 55 }), floor(50, { sequence: 58 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 55, at(39)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 58, at(39))
        ]
      }
    });
    expect(staleRec.episodes[0].recoveredAt).toBeNull();

    // Fresh post-opening server ingest across all matched probes confirms recovery.
    const recovered = f.check(55, 'ok', [canopyAuth(55, { sequence: 60 }), floor(55, { sequence: 63 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 60, at(54)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 63, at(55))
        ]
      }
    });
    expect(recovered.episodes[0]).toMatchObject({ id: opened.episodes[0].id, recoveredAt: at(55), revision: 2 });
  });

  test('single-probe terminal fault opens for only that probe while healthy siblings continue delivering', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 1 }), floor(0, { sequence: 1 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1, at(0))
        ]
      }
    });
    for (let m = 5; m <= 40; m += 5) {
      f.check(m, 'ok', [canopyAuth(m, { sequence: 1 + m }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1 + m, at(m))
          ]
        }
      });
    }
    const [episode] = f.store.snapshot().episodes;
    expect(episode).toMatchObject({
      kind: 'history_delivery',
      affected: [{ terrarium: 'Fern House', label: 'Canopy' }]
    });

    // Regression: Canopy now stops sampling on Pi while healthy sibling Floor delivers post-opening readings.
    // Floor alone MUST NOT recover Canopy's open delivery incident.
    for (let m = 45; m <= 85; m += 5) {
      const snap = f.check(m, 'ok', [canopyAuth(40, { sequence: 41 }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1 + m, at(m))
          ]
        }
      });
      const deliveryEp = snap.episodes.find(e => e.kind === 'history_delivery');
      expect(deliveryEp.recoveredAt).toBeNull();
      expect(deliveryEp.retiredAt).toBeNull();
    }
    expect(f.store.snapshot().episodes.some(e => e.kind === 'probe')).toBe(true);

    // Gap-only batch received after openedAt covering Canopy's sequence MUST NOT recover without an actual reading.
    const gapOnly = f.check(90, 'ok', [canopyAuth(90, { sequence: 95 }), floor(90, { sequence: 91 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 95, at(89), { readingSeq: 1, readingAt: at(0) }),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 91, at(90))
        ]
      }
    });
    expect(gapOnly.episodes.find(e => e.kind === 'history_delivery').recoveredAt).toBeNull();

    // Actual post-opening reading for Canopy confirms recovery.
    const recovered = f.check(95, 'ok', [canopyAuth(95, { sequence: 96 }), floor(95, { sequence: 96 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 96, at(95), { readingSeq: 96, readingAt: at(95) }),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 96, at(95))
        ]
      }
    });
    expect(recovered.episodes.find(e => e.kind === 'history_delivery').recoveredAt).toBe(at(95));
  });

  test('an open delivery incident recovers when its stopped probe delivers its backlog while the probe incident stays open', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 1 }), floor(0, { sequence: 1 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1, at(0))
        ]
      }
    });
    // Canopy stalls delivery through minute 40 (seq=41), opening history_delivery.
    for (let m = 5; m <= 40; m += 5) {
      f.check(m, 'ok', [canopyAuth(m, { sequence: 1 + m }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1 + m, at(m))
          ]
        }
      });
    }
    // Canopy now stops sampling locally (stays at minute 40, seq=41) -> probe incident opens at minute 75.
    for (let m = 45; m <= 80; m += 5) {
      f.check(m, 'ok', [canopyAuth(40, { sequence: 41 }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1 + m, at(m))
          ]
        }
      });
    }
    expect(f.store.snapshot().episodes.map(e => [e.kind, e.recoveredAt])).toEqual([
      ['probe', null],
      ['history_delivery', null]
    ]);
    // Outbox drains Canopy's backlog reading seq=41 at minute 85 while Canopy STILL isn't sampling locally!
    // history_delivery recovers cleanly while Canopy's independent probe incident remains open.
    const backlogDelivered = f.check(85, 'ok', [canopyAuth(40, { sequence: 41 }), floor(85, { sequence: 86 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 41, at(85), { readingSeq: 41, readingAt: at(85) }),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 86, at(85))
        ]
      }
    });
    expect(backlogDelivered.episodes.find(e => e.kind === 'history_delivery').recoveredAt).toBe(at(85));
    expect(backlogDelivered.episodes.find(e => e.kind === 'probe').recoveredAt).toBeNull();
  });

  test('newly stalled probes are added to an active delivery episode with updated evidence and revision', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 1 }), floor(0, { sequence: 1 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1, at(0))
        ]
      }
    });
    // Canopy stalls -> opens delivery episode at minute 40 with affected=[Canopy], revision=1.
    for (let m = 5; m <= 40; m += 5) {
      f.check(m, 'ok', [canopyAuth(m, { sequence: 1 + m }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1 + m, at(m))
          ]
        }
      });
    }
    const opened = f.store.snapshot().episodes[0];
    expect(opened).toMatchObject({ revision: 1, affected: [{ terrarium: 'Fern House', label: 'Canopy' }] });
    // Keeper reviews the initial Canopy-only delivery incident before Floor stalls.
    const reviewed = f.store.review({ id: opened.id, revision: opened.revision }, 'Keeper');
    expect(reviewed.episodes[0]).toMatchObject({ reviewedAt: at(40), reviewedBy: 'Keeper', alertEligible: false });

    // Canopy catches up at minute 45 while Floor stalls starting at minute 45 (stuck at seq=41) through minute 80 (>30m).
    for (let m = 45; m <= 80; m += 5) {
      f.check(m, 'ok', [canopyAuth(m, { sequence: 1 + m }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1 + m, at(m)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 41, at(40))
          ]
        }
      });
    }
    const expanded = f.store.snapshot().episodes[0];
    expect(expanded.id).toBe(opened.id);
    expect(expanded.revision).toBe(2);
    expect(expanded.recoveredAt).toBeNull();
    // Adding Floor clears prior review state so the expanded incident returns to Needs Review,
    // while keeping the original review event in the timeline audit trail.
    expect(expanded.reviewedAt).toBeNull();
    expect(expanded.reviewedBy).toBeNull();
    expect(expanded.alertEligible).toBe(true);
    expect(expanded.affected).toEqual([
      { terrarium: 'Fern House', label: 'Canopy' },
      { terrarium: 'Cloud Room', label: 'Floor' }
    ]);
    expect(expanded.events.some(ev => ev.text === 'Reviewed by Keeper.')).toBe(true);
    expect(expanded.events.at(-1).text).toContain('Cloud Room / Floor');
    // Keeper can mark the expanded incident reviewed at revision 2.
    const reReviewed = f.store.review({ id: expanded.id, revision: 2 }, 'Owner');
    expect(reReviewed.episodes[0]).toMatchObject({ reviewedAt: at(80), reviewedBy: 'Owner' });
    // Muting a delivery rule keeps alertEligible false even if another probe later stalls.
    f.store.mute({ id: expanded.id }, 'Owner');
    expect(f.store.snapshot().episodes[0].alertEligible).toBe(false);
    // Recovery waits until Floor delivers a post-opening reading.
    const healed = f.check(85, 'ok', [canopyAuth(85, { sequence: 86 }), floor(85, { sequence: 86 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 86, at(85)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 86, at(85))
        ]
      }
    });
    expect(healed.episodes[0].recoveredAt).toBe(at(85));
  });

  test('replacement probe generation at the same (terrarium, label) retires ended delivery incident instead of recovering it', () => {
    const CANOPY_GEN2 = authHash('prod-1', 'gen-2', 1);
    f.check(0, 'ok', [canopyAuth(0, { sequence: 1 }), floor(0, { sequence: 1 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1, at(0))
        ]
      }
    });
    // Canopy (gen-1) stalls and opens a delivery incident at minute 40.
    for (let m = 5; m <= 40; m += 5) {
      f.check(m, 'ok', [canopyAuth(m, { sequence: 1 + m }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1 + m, at(m))
          ]
        }
      });
    }
    const opened = f.store.snapshot().episodes[0];
    expect(opened).toMatchObject({ kind: 'history_delivery', recoveredAt: null, retiredAt: null });

    // Canopy is replaced by gen-2 (same terrarium+label, new identity/authorityIdentity) and delivers gen-2 seq 1 immediately.
    // The gen-1 delivery incident MUST be retired (not falsely recovered by gen-2's reading!).
    const replaced = f.check(45, 'ok', [
      canopy(45, { identity: CANOPY_GEN2, authorityIdentity: CANOPY_GEN2, sequence: 1 }),
      floor(45, { sequence: 46 })
    ], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_GEN2, 1, at(45)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 46, at(45))
        ]
      }
    });
    const settled = replaced.episodes.find(e => e.id === opened.id);
    expect(settled.recoveredAt).toBeNull();
    expect(settled.retiredAt).toBe(at(45));
    expect(settled.historyOnly).toBe(true);
    expect(f.openStore().snapshot().episodes.find(e => e.id === opened.id).retiredAt).toBe(at(45));
  });

  test('explicitly removing the affected stalled assignment retires the delivery incident instead of claiming recovery', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 1 }), floor(0, { sequence: 1 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [
          serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
          serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1, at(0))
        ]
      }
    });
    for (let m = 5; m <= 40; m += 5) {
      f.check(m, 'ok', [canopyAuth(m, { sequence: 1 + m }), floor(m, { sequence: 1 + m })], {
        senderEnabled: true,
        delivery: {
          status: 'ok',
          assignments: [
            serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, at(0)),
            serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 1 + m, at(m))
          ]
        }
      });
    }
    const opened = f.store.snapshot().episodes[0];
    expect(opened.kind).toBe('history_delivery');
    // Remove Canopy from complete inventory while Floor keeps delivering.
    const removed = f.check(45, 'ok', [floor(45, { sequence: 46 })], {
      senderEnabled: true,
      delivery: {
        status: 'ok',
        assignments: [serverRow('Cloud Room', 'Floor', FLOOR_AUTH, 46, at(45))]
      }
    });
    const settled = removed.episodes.find(e => e.id === opened.id);
    expect(settled).toMatchObject({ retiredAt: at(45), recoveredAt: null, historyOnly: true });
  });

  test('active backfill progress, server maintenance lock, and restart downtime never fabricate a stall', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 100 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10, at(0))] }
    });
    // Server watermark advances every check during backfill -> never opens even across 60 minutes.
    for (let m = 5; m <= 60; m += 5) {
      const snap = f.check(m, 'ok', [canopyAuth(m, { sequence: 100 + m })], {
        senderEnabled: true,
        delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10 + m, at(m))] }
      });
      expect(snap.episodes).toEqual([]);
      expect(snap.domains.historyDelivery).toBe('available');
    }
    // Maintenance lock resets any pending lag and reports partial.
    f.check(65, 'ok', [canopyAuth(65, { sequence: 170 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 70, at(60))] }
    });
    const maint = f.check(70, 'ok', [canopyAuth(70, { sequence: 175 })], {
      senderEnabled: true,
      delivery: { status: 'maintenance', reason: 'server_delivery_maintenance', assignments: [] }
    });
    expect(maint.domains.historyDelivery).toBe('partial');
    expect(maint.episodes).toEqual([]);

    // Restart downtime resets pending lag and requires a fresh >30m continuous window.
    f.store.interrupt();
    for (let m = 200; m <= 235; m += 5) {
      const snap = f.check(m, 'ok', [canopyAuth(m, { sequence: 300 + m })], {
        senderEnabled: true,
        delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 70, at(60))] }
      });
      expect(snap.episodes).toEqual([]);
    }
    const afterRestart = f.check(240, 'ok', [canopyAuth(240, { sequence: 540 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 70, at(60))] }
    });
    expect(afterRestart.episodes).toHaveLength(1);
    expect(afterRestart.episodes[0].events.map(e => e.at)).toEqual([at(60), at(205), at(240)]);
  });

  test('hub outage groups an active delivery episode and unverified lineage or invalid watermarks fail closed', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 1 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, null)] }
    });
    for (let m = 5; m <= 40; m += 5) {
      f.check(m, 'ok', [canopyAuth(m, { sequence: 2 + m })], {
        senderEnabled: true,
        delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 1, null)] }
      });
    }
    expect(f.store.snapshot().episodes).toHaveLength(1);
    // Hub outage opens -> delivery episode becomes grouped.
    f.check(45, 'timeout', [], { senderEnabled: true, delivery: { status: 'ok', assignments: [] } });
    const duringHubOut = f.check(50, 'timeout', [], { senderEnabled: true, delivery: { status: 'ok', assignments: [] } });
    expect(duringHubOut.episodes.map(e => [e.kind, e.grouped, e.alertEligible])).toEqual([
      ['hub', false, true],
      ['history_delivery', true, false]
    ]);

    // Unverified lineage fails closed as partial without opening/closing.
    const mismatched = f.check(55, 'ok', [canopyAuth(55, { sequence: 60 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', FLOOR_AUTH, 60, at(55))] }
    });
    expect(mismatched.domains.historyDelivery).toBe('partial');
    expect(mismatched.episodes.find(e => e.kind === 'history_delivery').recoveredAt).toBeNull();

    // Future receivedAt or duplicate server rows fail closed as unknown.
    const futureSrv = f.check(60, 'ok', [canopyAuth(60, { sequence: 65 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 65, at(70))] }
    });
    expect(futureSrv.domains.historyDelivery).toBe('unknown');

    // Unavailable delivery status fails closed as unknown.
    const unavail = f.check(65, 'ok', [canopyAuth(65, { sequence: 70 })], {
      senderEnabled: true,
      delivery: { status: 'unavailable', assignments: [] }
    });
    expect(unavail.domains.historyDelivery).toBe('unknown');

    // Mute and unmute work on history_delivery episodes across store reopen.
    const deliveryEp = f.store.snapshot().episodes.find(e => e.kind === 'history_delivery');
    f.store.mute({ id: deliveryEp.id }, 'Owner');
    expect(f.openStore().snapshot().mutes).toHaveLength(1);
    expect(f.openStore().unmute({ rule: deliveryEp.rule }, 'Owner').mutes).toEqual([]);
  });

  test('when all probes stop sampling locally, probe detector owns the fault instead of history_delivery', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 10 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10, at(0))] }
    });
    // Pi captures seq=11 at minute 1 and then stops sampling; seq=11 is never delivered.
    for (let m = 5; m <= 40; m += 5) {
      f.check(m, 'ok', [canopyAuth(1, { sequence: 11 })], {
        senderEnabled: true,
        delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10, at(0))] }
      });
    }
    const kinds = f.store.snapshot().episodes.map(e => e.kind);
    expect(kinds).toEqual(['probe']);
  });

  test('fails closed on partial Pi inventory, unknown hub replies, duplicate/malformed server watermarks, and zero probes', () => {
    f.check(0, 'ok', [canopyAuth(0, { sequence: 10 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10, at(0))] }
    });
    // Partial Pi inventory -> delivery partial.
    const partialPi = f.check(5, 'ok', [], {
      partial: true, reason: 'pi_transition_pending', senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 10, at(0))] }
    });
    expect(partialPi.domains.historyDelivery).toBe('partial');

    // Unknown hub status with delivery present -> delivery unknown.
    const unknownHub = f.check(10, 'unknown', [], {
      senderEnabled: true, delivery: { status: 'ok', assignments: [] }
    });
    expect(unknownHub.domains.historyDelivery).toBe('unknown');

    // Re-establish and test timeout without delivery payload (legacy observation while delivery tracked).
    f.check(15, 'ok', [canopyAuth(15, { sequence: 15 })], {
      senderEnabled: true,
      delivery: { status: 'ok', assignments: [serverRow('Fern House', 'Canopy', CANOPY_AUTH, 15, at(15))] }
    });
    const timeoutLegacy = f.check(20, 'timeout');
    expect(timeoutLegacy.domains.historyDelivery).toBe('partial');

    // Duplicate server rows and non-array assignments fail closed to unknown.
    const dupRow = serverRow('Fern House', 'Canopy', CANOPY_AUTH, 20, at(25));
    expect(f.check(25, 'ok', [canopyAuth(25, { sequence: 20 })], {
      senderEnabled: true, delivery: { status: 'ok', assignments: [dupRow, dupRow] }
    }).domains.historyDelivery).toBe('unknown');
    expect(f.check(30, 'ok', [canopyAuth(30, { sequence: 25 })], {
      senderEnabled: true, delivery: { status: 'ok', assignments: 'bad' }
    }).domains.historyDelivery).toBe('unknown');

    // Removing all probes retires delivery cleanly to unconfigured.
    const emptyProbes = f.check(35, 'ok', [], {
      senderEnabled: true, delivery: { status: 'ok', assignments: [] }
    });
    expect(emptyProbes.domains.historyDelivery).toBe('unconfigured');
  });
});

describe('readBuzzDeliveryWatermarks (SQLite v10)', () => {
  let root, dbPath, config, service;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-buzz-sa-'));
    const authorityDir = path.join(root, 'authority');
    fs.mkdirSync(authorityDir, { mode: 0o700 });
    dbPath = path.join(authorityDir, 'sensor-authority.db');
    initSensorAuthorityStoreV10({ dbPath, fs, Database }).close();
    config = { enabled: true, authorityDir, dbPath, runtimeSchema: 'v10' };
    service = createSensorAuthorityService({
      config,
      openStore: () => openSensorAuthorityRequestV10({ dbPath, fs, Database }),
      hashPayload: hashSensorPayload,
      validateTerrarium: id => id === 'fern',
      now: () => at(10)
    });
  });
  afterEach(() => {
    service?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('returns O(log N) latest watermark including gap markers, and respects disabled/maintenance states', () => {
    const read = nodeId => readBuzzDeliveryWatermarks({ config, open: service.open, nodeId });
    expect(readBuzzDeliveryWatermarks({
      config: { enabled: false },
      open: () => { throw new Error('must not open'); },
      nodeId: 'pi-1'
    })).toEqual({ status: 'unconfigured', assignments: [] });
    expect(readBuzzDeliveryWatermarks({ config, open: () => null, nodeId: 'pi-1' })).toEqual({ status: 'unconfigured', assignments: [] });
    expect(read('bad node id!')).toEqual({ status: 'unavailable', assignments: [] });

    const db = service.open();
    db.prepare("INSERT INTO sensor_producers(producer_id,node_id,terrarium_id,label,created_at_ms) VALUES ('prod-1','pi-1','fern','Canopy',1000)").run();
    db.prepare("INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES ('prod-1','gen-1','fern','Canopy',2,'active','capture',1000)").run();
    db.prepare("INSERT INTO sensor_config_revisions VALUES ('cfg-1','fern','Canopy','{}',?,1000)").run('a'.repeat(64));
    db.prepare("INSERT INTO sensor_calibration_revisions VALUES ('cal-1','fern','Canopy','{}',?,1000)").run('b'.repeat(64));

    // Empty assignment -> deliveredThrough = 0, latestReadingSequence = 0, receipt timestamps null.
    expect(read('pi-1')).toEqual({
      status: 'ok',
      assignments: [{
        terrarium: 'fern',
        label: 'Canopy',
        authorityIdentity: authHash('prod-1', 'gen-1', 2),
        deliveredThrough: 0,
        latestReceivedAt: null,
        latestReadingSequence: 0,
        latestReadingReceivedAt: null
      }]
    });

    // Insert reading seq 4 (received at minute 8) and later gap marker covering 5..9 (received at minute 9).
    // Reading watermark stays pinned to seq 4 / minute 8 while deliveredThrough advances to 9.
    const readingReceivedIso = new Date(at(8)).toISOString();
    const gapReceivedIso = new Date(at(9)).toISOString();
    db.prepare("INSERT INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit) VALUES ('prod-1','gen-1',4,?,'reading','fern','Canopy','cfg-1','cal-1',?,'2026-01-01T00:08:00','Etc/UTC',?,21,'C',21,'C')").run('c'.repeat(64), readingReceivedIso, readingReceivedIso);
    db.prepare("INSERT INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc) VALUES ('prod-1','gen-1',5,?,'gap_marker','fern','Canopy','cfg-1','cal-1',?,'2026-01-01T00:09:00','Etc/UTC',?)").run('d'.repeat(64), gapReceivedIso, gapReceivedIso);
    db.prepare("INSERT INTO sensor_gap_markers VALUES ('prod-1','gen-1',5,9,'outbox_quota')").run();

    expect(read('pi-1')).toEqual({
      status: 'ok',
      assignments: [{
        terrarium: 'fern',
        label: 'Canopy',
        authorityIdentity: authHash('prod-1', 'gen-1', 2),
        deliveredThrough: 9,
        latestReceivedAt: at(9),
        latestReadingSequence: 4,
        latestReadingReceivedAt: at(8)
      }]
    });

    // Verify O(log N) exact expected-reading lookup even behind >8 trailing non-reading events.
    for (let seq = 10; seq <= 25; seq += 1) {
      db.prepare("INSERT INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,heater_state,heater_reason) VALUES ('prod-1','gen-1',?,?,'heater_marker','fern','Canopy','cfg-1','cal-1',?,'2026-01-01T00:09:30','Etc/UTC',?,'on','dry_down')").run(seq, 'e'.repeat(64), gapReceivedIso, gapReceivedIso);
    }
    const expected = new Map([[JSON.stringify(['fern', 'Canopy']), 4]]);
    expect(readBuzzDeliveryWatermarks({ config, open: service.open, nodeId: 'pi-1', expectedSequences: expected })).toEqual({
      status: 'ok',
      assignments: [{
        terrarium: 'fern',
        label: 'Canopy',
        authorityIdentity: authHash('prod-1', 'gen-1', 2),
        deliveredThrough: 25,
        latestReceivedAt: at(9),
        latestReadingSequence: 4,
        latestReadingReceivedAt: at(8)
      }]
    });
    // Without expectedSequences, bounded tail stops after 8 non-reading rows (never full-scanning).
    expect(read('pi-1').assignments[0]).toMatchObject({
      deliveredThrough: 25, latestReadingSequence: 0, latestReadingReceivedAt: null
    });
    // A newer reading within the bounded tail takes precedence over an older expectedSequence.
    const racedIso = new Date(at(10)).toISOString();
    db.prepare("INSERT INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit) VALUES ('prod-1','gen-1',26,?,'reading','fern','Canopy','cfg-1','cal-1',?,'2026-01-01T00:10:00','Etc/UTC',?,25,'C',25,'C')").run('f'.repeat(64), racedIso, racedIso);
    db.prepare("INSERT INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,heater_state,heater_reason) VALUES ('prod-1','gen-1',27,?,'heater_marker','fern','Canopy','cfg-1','cal-1',?,'2026-01-01T00:10:01','Etc/UTC',?,'off','done')").run('0'.repeat(64), racedIso, racedIso);
    expect(readBuzzDeliveryWatermarks({ config, open: service.open, nodeId: 'pi-1', expectedSequences: expected }).assignments[0]).toMatchObject({
      deliveredThrough: 27, latestReadingSequence: 26, latestReadingReceivedAt: at(10)
    });
    // Verify SQLite plans every sensor_events query via PRIMARY KEY (O(log N), no full scan).
    for (const sql of [
      'SELECT e.sequence,e.event_type,e.received_at_utc,COALESCE(g.range_end,e.sequence) AS range_end FROM sensor_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence) WHERE e.producer_id=? AND e.generation_id=? ORDER BY e.sequence DESC LIMIT 1',
      "SELECT sequence,received_at_utc FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence=? AND event_type='reading'",
      'SELECT sequence,event_type,received_at_utc FROM sensor_events WHERE producer_id=? AND generation_id=? ORDER BY sequence DESC LIMIT 8'
    ]) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('prod-1', 'gen-1', ...(sql.includes('sequence=?') ? [4] : []));
      expect(plan.some(row => /SEARCH .*USING INDEX sqlite_autoindex_sensor_events_1/i.test(row.detail))).toBe(true);
      expect(plan.some(row => /SCAN|TEMP B-TREE/i.test(row.detail))).toBe(false);
    }

    // Maintenance lock pauses delivery checks cleanly.
    service.beginMaintenance({ operationId: 'op-1', owner: 'test', type: 'restore', scope: 'all' });
    expect(read('pi-1')).toEqual({ status: 'maintenance', assignments: [] });
    service.releaseMaintenance('op-1');
  });

  test('createBuzzAcquisition wires readServerDelivery safely and fails closed on restore or reader error', async () => {
    const scope = {
      terrarium_id: 'fern', label: 'Canopy', channel: 1,
      assignment_identity: CANOPY_AUTH, authority_identity: CANOPY_AUTH,
      latest_sample_timestamp: new Date(at(10)).toISOString(), latest_sample_sequence: 4
    };
    const reply = (url, overrides = {}) => ({
      buzz_check: new URL(url, 'http://fixture').searchParams.get('check'),
      node_id: 'pi-1', config_source: 'pi', config_sync_enabled: false, sender_enabled: true,
      transition: { available: true, unresolved_count: 0 }, active_scopes: [scope], ...overrides
    });
    const readServerDelivery = jest.fn(() => ({ status: 'ok', assignments: [] }));
    const acquire = createBuzzAcquisition({
      piClient: { baseUrl: 'http://pi.invalid', getJson: async url => reply(url) },
      hubFor: () => null, now: () => at(10), readServerDelivery
    });
    const ok = await acquire(new AbortController().signal);
    expect(readServerDelivery).toHaveBeenCalledWith('pi-1', new Map([[JSON.stringify(['fern', 'Canopy']), 4]]));
    expect(ok).toMatchObject({ senderEnabled: true, delivery: { status: 'ok', assignments: [] } });
    expect(ok.probes[0].authorityIdentity).toBe(CANOPY_AUTH);
    expect(JSON.stringify(ok)).not.toContain('pi-1');

    // Restore active returns maintenance without touching DB.
    readServerDelivery.mockClear();
    const restoring = createBuzzAcquisition({
      piClient: { baseUrl: 'http://pi.invalid', getJson: async url => reply(url) },
      hubFor: () => null, now: () => at(10), readServerDelivery, restoreBlocked: () => true
    });
    expect((await restoring(new AbortController().signal)).delivery).toEqual({
      status: 'maintenance', reason: 'restore_in_progress', assignments: []
    });
    expect(readServerDelivery).not.toHaveBeenCalled();

    // Throwing or null-returning reader fails closed to unavailable.
    const broken = createBuzzAcquisition({
      piClient: { baseUrl: 'http://pi.invalid', getJson: async url => reply(url) },
      hubFor: () => null, now: () => at(10), readServerDelivery: () => { throw new Error('db locked'); }
    });
    expect((await broken(new AbortController().signal)).delivery).toEqual({ status: 'unavailable', assignments: [] });
    const nullReader = createBuzzAcquisition({
      piClient: { baseUrl: 'http://pi.invalid', getJson: async url => reply(url) },
      hubFor: () => null, now: () => at(10), readServerDelivery: () => null
    });
    expect((await nullReader(new AbortController().signal)).delivery).toEqual({ status: 'unavailable', assignments: [] });

    // Disabled sender on Pi returns unconfigured without invoking server reader.
    readServerDelivery.mockClear();
    const senderOff = createBuzzAcquisition({
      piClient: { baseUrl: 'http://pi.invalid', getJson: async url => reply(url, { sender_enabled: false }) },
      hubFor: () => null, now: () => at(10), readServerDelivery
    });
    expect((await senderOff(new AbortController().signal)).delivery).toEqual({ status: 'unconfigured', assignments: [] });
    expect(readServerDelivery).not.toHaveBeenCalled();

    // Failing camera acquisition is caught to unknown camera_archive_unavailable without throwing.
    const brokenCam = createBuzzAcquisition({
      hubFor: () => null, now: () => at(10),
      acquireCameras: async () => { throw new Error('boom'); }
    });
    expect((await brokenCam(new AbortController().signal)).cameras).toMatchObject({
      status: 'unknown', reason: 'camera_archive_unavailable'
    });
  });
});
