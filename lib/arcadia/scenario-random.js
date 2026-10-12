'use strict';

// Deterministic seeded pseudo-random helpers. Every Arcadia generator function must derive its
// randomness from the scenario seed (never Math.random()/Date.now()) so the same
// (anchorDate, seed, profile, overrides) always produces byte-identical output. Callers should
// create one scoped generator per concern (e.g. "sensors", a specific date) via `scopedRandom` so
// adding/removing an unrelated beat cannot ripple into every other day's numbers.

// FNV-1a: small, fast, dependency-free string hash used to turn an arbitrary seed string into a
// 32-bit integer PRNG state.
function hashSeedString(...parts) {
  const text = parts.map(part => String(part)).join('|');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// mulberry32: small, fast, good-enough statistical quality for deterministic content generation
// (not cryptographic). Returns a zero-argument function producing floats in [0, 1).
function createSeededRandom(seedText) {
  let state = hashSeedString(seedText) >>> 0;
  if (state === 0) state = 0x9e3779b9;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function scopedRandom(seedText, ...scopeParts) {
  return createSeededRandom([String(seedText), ...scopeParts.map(String)].join('::'));
}

function randomInt(random, min, max) {
  return min + Math.floor(random() * (max - min + 1));
}

function randomChoice(random, items) {
  return items[randomInt(random, 0, items.length - 1)];
}

function randomFloat(random, min, max, decimals = 1) {
  const value = min + random() * (max - min);
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

module.exports = {
  scopedRandom,
  randomInt,
  randomChoice,
  randomFloat
};
