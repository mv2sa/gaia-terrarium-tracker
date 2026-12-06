'use strict';

const { containsSlotProcess } = require('./slot-containment');
const { portMapForSlot } = require('./ports');

// These identities are never serialized or taken from Dagu, environment, or argv.
// A binding still needs a live native master lease at acquisition and every use.
const slots = new WeakMap();

function createSlotRegistry(master) {
  const active = new Map();
  return {
    bind({ slot, cwd, scratchParent, leasePath, containment }) {
      if (active.has(slot)) throw new Error('AE05_SLOT_OCCUPIED');
      const slotPorts = portMapForSlot(slot);
      const binding = Object.freeze({});
      slots.set(binding, { master, active, slot, cwd, scratchParent, leasePath, containment, slotPorts });
      active.set(slot, binding);
      return binding;
    },
    settled(binding) {
      const current = readSlot(binding);
      if (current.active !== active) throw new Error('AE05_SLOT_UNRECOGNIZED');
      active.delete(current.slot);
      slots.delete(binding);
    },
  };
}

function readSlot(binding) {
  const data = slots.get(binding);
  if (!data || data.active.get(data.slot) !== binding) throw new Error('AE05_SLOT_UNRECOGNIZED');
  return data;
}

function containsPeer(binding, pid) {
  const { active } = readSlot(binding);
  for (const peer of active.values()) {
    if (containsSlotProcess(readSlot(peer).containment, pid)) return true;
  }
  return false;
}

module.exports = { createSlotRegistry, readSlot, containsPeer };
