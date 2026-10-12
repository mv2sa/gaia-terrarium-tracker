'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createExportRestoreMaterialization } = require('../helpers/bw07-two-server-dla');
const { verifyAttestationAgainstR1Maps } = require('../../lib/sensor-recovery-runtime/attest');
const { recordTailSeals } = require('../../lib/sensor-recovery-runtime/activate');

describe('R1 coverage: archived ownership and seal-scope binding', () => {
  let root;
  let chain;
  let pointer;
  let nodeId;
  let highWater;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-owned-pointers-'));
    fs.chmodSync(root, 0o700);
    chain = await createExportRestoreMaterialization(root);
    chain.materialize();
    const generation = chain.dla.prepare(`
      SELECT g.producer_id,g.generation_id,g.terrarium_id,g.label,g.fence,p.node_id,
             gr.config_revision_id,gr.calibration_revision_id
        FROM sensor_generations g
        JOIN sensor_producers p ON p.producer_id=g.producer_id
        JOIN sensor_generation_revisions gr ON gr.producer_id=g.producer_id AND gr.generation_id=g.generation_id
       WHERE p.node_id='node-a' AND EXISTS (
         SELECT 1 FROM sensor_events e WHERE e.producer_id=g.producer_id AND e.generation_id=g.generation_id
       )
       ORDER BY g.created_at_ms,g.generation_id LIMIT 1
    `).get();
    expect(generation).toBeDefined();
    nodeId = generation.node_id;
    const cfg = chain.dla.prepare('SELECT revision_id,payload_json,payload_hash FROM sensor_config_revisions WHERE revision_id=?')
      .get(generation.config_revision_id);
    const cal = chain.dla.prepare('SELECT revision_id,payload_json,payload_hash FROM sensor_calibration_revisions WHERE revision_id=?')
      .get(generation.calibration_revision_id);
    pointer = {
      terrarium_id: generation.terrarium_id, label: generation.label,
      producer_id: generation.producer_id, generation_id: generation.generation_id, fence: generation.fence,
      config_revision: { id: cfg.revision_id, sha256: cfg.payload_hash, payload_hex: Buffer.from(cfg.payload_json).toString('hex') },
      calibration_revision: { id: cal.revision_id, sha256: cal.payload_hash, payload_hex: Buffer.from(cal.payload_json).toString('hex') }
    };
    const event = chain.dla.prepare('SELECT COALESCE(MAX(sequence),0) AS n FROM sensor_events WHERE producer_id=? AND generation_id=?')
      .get(pointer.producer_id, pointer.generation_id).n;
    const gap = chain.dla.prepare('SELECT COALESCE(MAX(range_end),0) AS n FROM sensor_gap_markers WHERE producer_id=? AND generation_id=?')
      .get(pointer.producer_id, pointer.generation_id).n;
    highWater = Math.max(event, gap);
  }, 120000);

  afterAll(() => {
    if (chain) chain.close();
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  function verify(node = nodeId, currentPointer = pointer, counter = highWater, historical = []) {
    return verifyAttestationAgainstR1Maps(chain.r1, {
      node_id: node,
      historical_seals: historical,
      active_assignments: [{ pointer: currentPointer, counter_at_attestation: counter }]
    }, chain.dla);
  }

  test('active and historical pointers must belong to the attesting node', () => {
    expect(() => verify('node-unrelated')).toThrow(/is not owned by the attesting node/);
    expect(() => verify('node-unrelated', pointer, highWater,
      [{ pointer, final_sequence: highWater }])).toThrow(/is not owned by the attesting node/);
  });

  test('active pointer cannot relabel the archive producer scope', () => {
    expect(() => verify(nodeId, { ...pointer, terrarium_id: 'terra-unrelated' }))
      .toThrow(/does not match the archived producer scope/);
    expect(() => verify(nodeId, pointer, highWater,
      [{ pointer: { ...pointer, label: 'unrelated-label' }, final_sequence: highWater }]))
      .toThrow(/does not match the archived producer scope/);
  });

  test('active pointer requires its exact archived generation, fence, and revisions', () => {
    expect(() => verify(nodeId, { ...pointer, generation_id: 'generation-not-in-archive' }))
      .toThrow(/was not found in R1 historical generations/);
    expect(() => verify(nodeId, { ...pointer, fence: pointer.fence + 1 }))
      .toThrow(/does not match the archived generation scope and fence/);
    expect(() => verify(nodeId, { ...pointer,
      config_revision: { ...pointer.config_revision, id: 'revision-not-linked' } }))
      .toThrow(/does not match the archived revision identities/);
  });

  test('attested active counter cannot precede retained event or gap-range high water', () => {
    expect(highWater).toBeGreaterThan(0);
    expect(() => verify(nodeId, pointer, highWater - 1))
      .toThrow(/is below the sequences R1 already retains/);
  });

  test('Pi seal scope cannot replace the archived generation scope', () => {
    const wrong = { ...pointer, terrarium_id: 'terra-unrelated' };
    expect(() => recordTailSeals(chain.r1, [{ pointer: wrong, final_sequence: highWater }],
      { historical_seals: [] }, 1000, chain.dla))
      .toThrow(/Receipt seal scope does not match the archived generation/);
    expect(chain.r1.prepare('SELECT count(*) c FROM sensor_recovery_tail_seals').get().c).toBe(0);

    recordTailSeals(chain.r1, [{ pointer, final_sequence: highWater }], { historical_seals: [] }, 1000, chain.dla);
    const stored = chain.r1.prepare('SELECT terrarium_id,label,final_sequence FROM sensor_recovery_tail_seals').get();
    expect(stored).toEqual({ terrarium_id: pointer.terrarium_id, label: pointer.label, final_sequence: highWater });
  });
});
