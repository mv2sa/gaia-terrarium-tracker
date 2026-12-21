'use strict';

const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { buildEnvironmentTargetsMarkdown } = require('../lib/report-context');

function loadBaselineTargetFormatter() {
  const oldModule = { exports: {} };
  const filename = path.resolve('lib/report-context.js');
  const source = execFileSync(
    'git',
    ['cat-file', 'blob', 'b7ff3a168a6d4c7183be73a8deb1b68b4d4f0e29'],
    { encoding: 'utf8' }
  );
  vm.runInNewContext(source, {
    module: oldModule,
    exports: oldModule.exports,
    require: name => require(path.resolve(path.dirname(filename), name))
  });
  return oldModule.exports.buildEnvironmentTargetsMarkdown;
}

describe('buildEnvironmentTargetsMarkdown (Bug DD04 UI/Markdown partial parity)', () => {
  let legacyFormatter;

  beforeAll(() => {
    legacyFormatter = loadBaselineTargetFormatter();
  });

  describe('Structured partial target rendering', () => {
    test('renders partial Night humidity with known min and missing max as Not configured', () => {
      const data = {
        environment_targets: {
          humidity_night: { min_pct: 60, max_pct: null }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true });
      expect(md).toContain('- Night humidity: Minimum 60% RH; maximum Not configured');
    });

    test('renders partial Night humidity with missing min and known max', () => {
      const data = {
        environment_targets: {
          humidity_night: { min_pct: null, max_pct: 70 }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true });
      expect(md).toContain('- Night humidity: Minimum Not configured; maximum 70% RH');
    });

    test('renders partial Basking temperature with known min in Fahrenheit', () => {
      const data = {
        environment_targets: {
          temperature_basking: { min_c: 30, max_c: null }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'f' });
      expect(md).toContain('- Basking temperature: Minimum 86 °F; maximum Not configured');
    });

    test('renders partial Day temperature with known min in Celsius', () => {
      const data = {
        environment_targets: {
          temperature_day: { min_c: 22.22, max_c: null }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'c' });
      expect(md).toContain('- Day temperature: Minimum 22.2 °C; maximum Not configured');
    });

    test('renders partial Day temperature with missing min and known max in Celsius', () => {
      const data = {
        environment_targets: {
          temperature_day: { min_c: null, max_c: 25.0 }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'c' });
      expect(md).toContain('- Day temperature: Minimum Not configured; maximum 25 °C');
    });

    test('treats 0 °C as a valid finite recorded temperature bound, not missing or 32', () => {
      const data = {
        environment_targets: {
          temperature_night: { min_c: 0, max_c: null }
        }
      };
      const mdC = buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'c' });
      expect(mdC).toContain('- Night temperature: Minimum 0 °C; maximum Not configured');

      const mdF = buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'f' });
      expect(mdF).toContain('- Night temperature: Minimum 32 °F; maximum Not configured');
    });

    test('treats NaN as not recorded and renders the valid bound as partial', () => {
      const data = {
        environment_targets: {
          temperature_day: { min_c: NaN, max_c: 25.0 }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'c' });
      expect(md).toContain('- Day temperature: Minimum Not configured; maximum 25 °C');
    });

    test.each([['Day', 'Night'], ['Night', 'Day']])('omits a cleared %s humidity period despite a complete alias', (cleared, saved) => {
      const range = { min_pct: 0, max_pct: 75 };
      const data = { environment_targets: { humidity: range, [`humidity_${cleared.toLowerCase()}`]: null,
        [`humidity_${saved.toLowerCase()}`]: range } };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true });
      expect(md).not.toContain(`${cleared} humidity:`);
      expect(md).toContain(`${saved} humidity: 0–75% RH`);
    });

    test('does not fall back to legacy humidity when modern partial humidity_night is present', () => {
      const data = {
        environment_targets: {
          humidity: { min_pct: 50, max_pct: 75 },
          humidity_night: { min_pct: 60, max_pct: null }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true });
      expect(md).toContain('- Day humidity: 50–75% RH');
      expect(md).toContain('- Night humidity: Minimum 60% RH; maximum Not configured');
      expect(md).not.toContain('- Night humidity: 50–75% RH');
    });

    test('omits line when modern explicit band is empty object or both bounds are missing', () => {
      const data = {
        environment_targets: {
          humidity: { min_pct: 50, max_pct: 75 },
          humidity_night: {},
          temperature_basking: { min_c: null, max_c: null }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true });
      expect(md).toContain('- Day humidity: 50–75% RH');
      expect(md).not.toContain('Night humidity');
      expect(md).not.toContain('Basking temperature');

      const allEmpty = {
        environment_targets: {
          humidity_night: {},
          temperature_basking: { min_c: null, max_c: null }
        }
      };
      expect(buildEnvironmentTargetsMarkdown(allEmpty, { structured: true })).toBe('');
    });

    test('retains current formatted line bytes for complete finite bounds in structured mode', () => {
      const data = {
        environment_targets: {
          temperature_day: { min_c: 22.22, max_c: 25.0 },
          humidity_day: { min_pct: 50, max_pct: 75 }
        }
      };
      const md = buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'c' });
      expect(md).toContain('- Day temperature: 22.2–25 °C');
      expect(md).toContain('- Day humidity: 50–75% RH');
    });

    test('preserves source data JSON byte identity without mutation', () => {
      const data = {
        environment_targets: {
          temperature_day: { min_c: 22.22, max_c: null },
          humidity_night: { min_pct: 60, max_pct: null }
        }
      };
      const before = JSON.stringify(data);
      buildEnvironmentTargetsMarkdown(data, { structured: true, temperatureUnit: 'f' });
      expect(JSON.stringify(data)).toBe(before);
    });
  });

  describe('Legacy default compatibility (structured: false or options omitted)', () => {
    test('output is byte-identical to 356312f3 baseline on complete targets', () => {
      const data = {
        environment_targets: {
          temperature_day: { min_c: 22.0, max_c: 26.0 },
          temperature_night: { min_c: 18.0, max_c: 22.0 },
          temperature_basking: { min_c: 30.0, max_c: 34.0 },
          humidity_day: { min_pct: 50, max_pct: 70 },
          humidity_night: { min_pct: 60, max_pct: 80 }
        }
      };
      for (const unit of ['c', 'f']) {
        const legacyOutput = legacyFormatter(data, { temperatureUnit: unit });
        const currentOutput = buildEnvironmentTargetsMarkdown(data, { temperatureUnit: unit });
        expect(currentOutput).toBe(legacyOutput);
      }
      expect(buildEnvironmentTargetsMarkdown(data)).toBe(legacyFormatter(data));
    });

    test('omits partial targets when structured is false, matching legacy baseline behavior', () => {
      const data = {
        environment_targets: {
          temperature_day: { min_c: 22.0, max_c: null },
          humidity_night: { min_pct: 60, max_pct: null }
        }
      };
      const legacyOutput = legacyFormatter(data, { temperatureUnit: 'c' });
      const currentOutput = buildEnvironmentTargetsMarkdown(data, { temperatureUnit: 'c', structured: false });
      expect(currentOutput).toBe(legacyOutput);
      expect(currentOutput).toBe('');
    });
  });
});
