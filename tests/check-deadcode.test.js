const deadcodeGate = require('../scripts/check-deadcode');

function knipReport(issues) {
  return JSON.stringify({ issues });
}

function baseline(findings) {
  return JSON.stringify({ findings });
}

function fixtureReader(fixtures) {
  return (filePath) => {
    const normalized = filePath.replace(/\\/g, '/').replace(/^\/repo\//, '');
    if (!Object.prototype.hasOwnProperty.call(fixtures, normalized)) {
      throw new Error(`missing fixture for ${normalized}`);
    }
    return fixtures[normalized];
  };
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn() };
}

describe('knip dead-code ratchet gate', () => {
  it('derives line-independent keys for array-shaped findings (duplicates/cycles)', () => {
    // knip pushes duplicates/cycles as an array of {name,line,col,pos} symbol objects.
    const keyAtLine = (line, pos) => deadcodeGate.parseKnipOutput(knipReport([
      {
        file: 'lib/dup.js',
        duplicates: [[
          { name: 'foo', line, col: 3, pos },
          { name: 'bar', line: line + 2, col: 5, pos: pos + 30 }
        ]]
      }
    ]));

    const early = keyAtLine(10, 100);
    const shifted = keyAtLine(120, 900);
    expect(early).toEqual(shifted);
    expect(early[0]).toContain('lib/dup.js::duplicates::');
    // No positional data should leak into the key.
    expect(early[0]).not.toMatch(/line|col|pos/);
  });

  it('flattens knip issue types into stable finding keys', () => {
    const findings = deadcodeGate.parseKnipOutput(knipReport([
      {
        file: 'lib/example.js',
        exports: [{ name: 'unusedExport', line: 10, col: 3 }],
        types: [{ name: 'UnusedType' }],
        enumMembers: [{ name: 'UnusedMember' }],
        duplicates: [{ name: 'duplicatePackage' }],
        dependencies: [{ name: 'unused-dep' }]
      },
      {
        files: ['public/unused.js']
      }
    ]));

    expect(findings).toEqual([
      'lib/example.js::dependencies::unused-dep',
      'lib/example.js::duplicates::duplicatePackage',
      'lib/example.js::enumMembers::UnusedMember',
      'lib/example.js::exports::unusedExport',
      'lib/example.js::types::UnusedType',
      'public/unused.js::files::public/unused.js'
    ]);
  });

  it('exits non-zero when knip reports a new finding outside the baseline', () => {
    const logger = quietLogger();
    const exit = jest.fn();

    deadcodeGate.main({
      cwd: '/repo',
      execImpl: jest.fn(() => knipReport([
        { file: 'lib/example.js', exports: [{ name: 'grandfathered' }, { name: 'newDeadCode' }] }
      ])),
      readFileSyncImpl: fixtureReader({
        '.knip-baseline.json': baseline(['lib/example.js::exports::grandfathered'])
      }),
      logger,
      exit
    });

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('New knip finding'));
    expect(logger.error).toHaveBeenCalledWith('- lib/example.js [exports] newDeadCode');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('exits zero when current findings are a subset of the baseline', () => {
    const logger = quietLogger();
    const exit = jest.fn();

    deadcodeGate.main({
      cwd: '/repo',
      execImpl: jest.fn(() => knipReport([
        { file: 'lib/example.js', exports: [{ name: 'grandfathered' }] }
      ])),
      readFileSyncImpl: fixtureReader({
        '.knip-baseline.json': baseline(['lib/example.js::exports::grandfathered'])
      }),
      logger,
      exit
    });

    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('Knip dead-code ratchet passed'));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('prints a cleanup note for baseline entries that are no longer reported', () => {
    const logger = quietLogger();
    const result = deadcodeGate.checkDeadcode(['lib/example.js::exports::stillReported'], {
      findings: ['lib/example.js::exports::stillReported', 'lib/example.js::exports::resolved']
    });

    deadcodeGate.printResult(result, { logger });

    expect(result.ok).toBe(true);
    expect(result.resolvedFindings).toEqual(['lib/example.js::exports::resolved']);
    expect(logger.log).toHaveBeenCalledWith('\nBaseline cleanup opportunities:');
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('resolved'));
  });

  it('exits non-zero when the baseline cannot be parsed', () => {
    const logger = quietLogger();
    const exit = jest.fn();

    deadcodeGate.main({
      cwd: '/repo',
      execImpl: jest.fn(() => knipReport([])),
      readFileSyncImpl: fixtureReader({ '.knip-baseline.json': '{' }),
      logger,
      exit
    });

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Knip dead-code ratchet failed to run'));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('uses stdout from a knip findings exit and rejects malformed baseline entries', () => {
    const err = new Error('knip found issues');
    err.stdout = Buffer.from(knipReport([]));
    expect(deadcodeGate.runKnip({ cwd: '/repo', execImpl: () => { throw err; } })).toBe(knipReport([]));

    expect(() => deadcodeGate.parseBaseline('{"findings":[42]}')).toThrow(/must be a string/);
    expect(() => deadcodeGate.parseBaseline('{"findings":["missing separators"]}')).toThrow(/Invalid baseline/);
  });
});
