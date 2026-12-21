'use strict';

// Older baselines have only `humidity`. Once a period has its own field,
// even a null or incomplete range must take precedence over that alias.
function humidityPeriod(targets, key) {
  return Object.hasOwn(targets ?? {}, key) ? targets[key] : targets?.humidity;
}

module.exports = { humidityPeriod };
