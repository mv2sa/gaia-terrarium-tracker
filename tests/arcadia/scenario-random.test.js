'use strict';

// Focused coverage for lib/arcadia/scenario-random.js's own edge branches: the mulberry32
// zero-state safeguard (a hash collision that would otherwise permanently "stick" a PRNG at
// state 0) and randomFloat's default `decimals` parameter, which every current production caller
// overrides explicitly.

const { scopedRandom, randomInt, randomChoice, randomFloat } = require('../../lib/arcadia/scenario-random');

// This exact 3-character seed's FNV-1a hash (the same 32-bit hash createSeededRandom uses to seed
// mulberry32) is exactly 0, found by inverting the hash algorithm offline. It exists purely to
// exercise the `if (state === 0) state = 0x9e3779b9;` recovery branch in scenario-random.js,
// which real production seed strings essentially never hit.
const ZERO_HASH_SEED = String.fromCharCode(0, 20241, 27658);

describe('scenario-random scopedRandom / createSeededRandom', () => {
  test('recovers from a seed whose hash collides with the zero PRNG state', () => {
    const random = scopedRandom(ZERO_HASH_SEED);
    const values = [random(), random(), random()];
    for (const value of values) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
    // A PRNG that stayed stuck at state 0 would emit the exact same value forever.
    expect(new Set(values).size).toBeGreaterThan(1);
  });

  test('is deterministic for a given seed and scope, and different across scopes', () => {
    const a = scopedRandom('seed-x', 'scope-a')();
    const b = scopedRandom('seed-x', 'scope-a')();
    const c = scopedRandom('seed-x', 'scope-b')();
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('scenario-random randomInt / randomChoice', () => {
  test('randomInt stays within the inclusive [min, max] range', () => {
    const random = scopedRandom('int-range-seed');
    for (let i = 0; i < 50; i++) {
      const value = randomInt(random, 3, 5);
      expect(value).toBeGreaterThanOrEqual(3);
      expect(value).toBeLessThanOrEqual(5);
    }
  });

  test('randomChoice only ever returns an item from the provided list', () => {
    const random = scopedRandom('choice-seed');
    const items = ['a', 'b', 'c'];
    for (let i = 0; i < 20; i++) {
      expect(items).toContain(randomChoice(random, items));
    }
  });
});

describe('scenario-random randomFloat', () => {
  test('rounds to the requested number of decimals when explicitly provided', () => {
    const random = () => 0.5;
    expect(randomFloat(random, 0, 10, 2)).toBe(5);
    expect(randomFloat(random, 0, 1, 3)).toBe(0.5);
  });

  test('defaults to 1 decimal place when decimals is omitted', () => {
    const random = () => 0.5;
    expect(randomFloat(random, 0, 1)).toBe(0.5);
    // A value that would otherwise show more than 1 decimal place proves the default rounding.
    const almostRandom = () => 0.36;
    expect(randomFloat(almostRandom, 0, 1)).toBe(0.4);
  });
});
