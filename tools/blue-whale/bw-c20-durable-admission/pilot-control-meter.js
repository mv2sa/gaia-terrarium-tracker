'use strict';

const VALID_PHASES = Object.freeze([
  'legacy-view-materialization',
  'control-full-history-hash',
  'transport-readback',
  'namespace-setup-extract-fold',
  'source-oracle-materialization',
  'legacy-oracle-compare'
]);

class PilotControlMeter {
  constructor({ underlyingMeter = null } = {}) {
    this.underlyingMeter = underlyingMeter;
    this.activePhase = null;
    this.phases = [];
  }

  startPhase(name, { metadata = {} } = {}) {
    if (!VALID_PHASES.includes(name)) {
      throw new Error(`Invalid pilot control meter phase: ${name}`);
    }
    if (this.activePhase !== null) {
      throw new Error(`OVERLAPPING_PHASE_FORBIDDEN: Phase "${this.activePhase.name}" is already active`);
    }

    const defaultMetadata = {
      physical: 'NOT_MEASURED',
      runtimeIo: 'NOT_MEASURED',
      namespacechildCPU: 'NOT_MEASURED',
      ...metadata
    };

    const startHrtime = process.hrtime.bigint();
    const startTime = Date.now();

    const phase = {
      name,
      startHrtime,
      startTime,
      metadata: defaultMetadata
    };

    if (this.underlyingMeter && typeof this.underlyingMeter.startPhase === 'function') {
      // Fail-closed: an underlying meter error must abort the phase before any
      // local phase becomes active, never swallowed into a fabricated measurement.
      this.underlyingMeter.startPhase(name, { metadata: defaultMetadata });
    }

    this.activePhase = phase;

    return phase;
  }

  endPhase(name, { metadata = {} } = {}) {
    if (!this.activePhase) {
      throw new Error(`No active phase to end (expected "${name}")`);
    }
    if (this.activePhase.name !== name) {
      throw new Error(`Phase mismatch: active phase is "${this.activePhase.name}", cannot end "${name}"`);
    }

    const endHrtime = process.hrtime.bigint();
    const durationMs = Number(endHrtime - this.activePhase.startHrtime) / 1e6;

    const record = {
      name,
      complete: true,
      startTime: this.activePhase.startTime,
      durationMs,
      metadata: {
        ...this.activePhase.metadata,
        ...metadata
      }
    };

    if (this.underlyingMeter && typeof this.underlyingMeter.endPhase === 'function') {
      // Fail-closed: propagate underlying meter failures BEFORE inserting a
      // successful phase record, so a failed measurement can never masquerade as
      // COMPLETE. The active phase is cleared so no overlapping phase is left behind.
      try {
        this.underlyingMeter.endPhase(name, { metadata });
      } finally {
        this.activePhase = null;
      }
    } else {
      this.activePhase = null;
    }

    this.phases.push(record);

    return record;
  }

  getRecords() {
    return [...this.phases];
  }
}

function createPilotControlMeter(options = {}) {
  return new PilotControlMeter(options);
}

module.exports = {
  VALID_PHASES,
  PilotControlMeter,
  createPilotControlMeter
};
