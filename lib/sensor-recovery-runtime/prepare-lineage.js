'use strict';

const { ERROR_CODES, createR1Error } = require('./errors');

function hasRetainedScopeLineage(r1, node, scope) {
  const row = r1.prepare(`
    SELECT 1
      FROM sensor_producers p
      JOIN sensor_generations g
        ON g.producer_id = p.producer_id
       AND g.terrarium_id = p.terrarium_id
       AND g.label = p.label
      JOIN sensor_generation_revisions gr
        ON gr.producer_id = g.producer_id AND gr.generation_id = g.generation_id
      JOIN sensor_config_revisions cr
        ON cr.revision_id = gr.config_revision_id
       AND cr.terrarium_id = g.terrarium_id AND cr.label = g.label
      JOIN sensor_calibration_revisions ar
        ON ar.revision_id = gr.calibration_revision_id
       AND ar.terrarium_id = g.terrarium_id AND ar.label = g.label
     WHERE p.node_id = ? AND p.terrarium_id = ? AND p.label = ?
       AND cr.revision_id = ? AND ar.revision_id = ?
     LIMIT 1
  `).get(node.node_id, scope.terrarium_id, scope.label,
    scope.config_revision.id, scope.calibration_revision.id);
  return Boolean(row);
}

function assertOwnerScopesHaveLineage(r1, ownerInput) {
  for (const node of ownerInput.nodes) {
    for (const scope of node.scopes) {
      if (!hasRetainedScopeLineage(r1, node, scope)) {
        throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID,
          `Owner-approved scope ${node.node_id}/${scope.terrarium_id}/${scope.label} has no matching retained DLA lineage.`, 403);
      }
    }
  }
}

module.exports = { assertOwnerScopesHaveLineage };
