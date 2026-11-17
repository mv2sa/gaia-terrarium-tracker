'use strict';

const {
  AVAILABILITY_LABELS,
  compareProjectNames,
  displayAvailability,
  displayAvailabilityNote,
  displayStatus,
  escapeTableCell,
  expectedIndex,
  loadProjects,
  parseProjectMetadata,
  parseScalar,
  renderProjectTable,
  replaceProjectTable,
  run,
  STATUS_SUMMARY_MAX_LENGTH,
  stagedContext,
  trackerFileNames
} = require('../scripts/check-project-docs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const validTracker = `---
project: "Mind Eye"
description: "Generic, data-safe computer-vision foundation."
status: active
current: "ME-00 complete"
next: "ME-01"
updated: "2026-07-12"
---
# Project Mind Eye
`;

describe('project documentation index', () => {
  test('parses strict project metadata', () => {
    expect(parseProjectMetadata(validTracker.replace(/\n/g, '\r\n'), 'project-mind-eye.md'))
      .toEqual({
        project: 'Mind Eye',
        description: 'Generic, data-safe computer-vision foundation.',
        status: 'active',
        current: 'ME-00 complete',
        next: 'ME-01',
        updated: '2026-07-12'
      });
    expect(parseScalar('complete', 'status', 'tracker.md')).toBe('complete');
    expect(() => parseScalar('', 'status', 'tracker.md')).toThrow('must not be empty');
    expect(() => parseScalar('"broken', 'project', 'tracker.md')).toThrow(
      'must be a valid quoted string'
    );
    expect(() => parseScalar('Mind Eye', 'project', 'tracker.md')).toThrow('must be quoted');
  });

  test.each([
    ['missing project metadata', '# Project'],
    ['invalid metadata line', '---\ninvalid\n---\n'],
    ['unsupported metadata field', validTracker.replace('project:', 'name:')],
    ['duplicate metadata field', validTracker.replace('status: active', 'status: active\nstatus: paused')],
    ['missing metadata fields', '---\nproject: "Example"\n---\n'],
    ['invalid project status', validTracker.replace('status: active', 'status: retired')],
    [
      'description must be 100 characters or fewer',
      validTracker.replace(
        'Generic, data-safe computer-vision foundation.',
        'A'.repeat(101)
      )
    ],
    ['updated must use YYYY-MM-DD', validTracker.replace('2026-07-12', 'July 12')],
    ['updated is not a valid date', validTracker.replace('2026-07-12', '2026-02-30')],
    [
      'current must be 160 characters or fewer',
      validTracker.replace('ME-00 complete', 'A'.repeat(STATUS_SUMMARY_MAX_LENGTH + 1))
    ],
    [
      'next must be 160 characters or fewer',
      validTracker.replace('ME-01', 'A'.repeat(STATUS_SUMMARY_MAX_LENGTH + 1))
    ],
    [
      'availability and availability_note must be provided together',
      validTracker.replace('status: active', 'status: active\navailability: "current"')
    ],
    [
      'availability and availability_note must be provided together',
      validTracker.replace('status: active', 'status: active\navailability_note: "Core engine active."')
    ],
    [
      'invalid availability: unknown',
      validTracker.replace(
        'status: active',
        'status: active\navailability: "unknown"\navailability_note: "Unknown status."'
      )
    ],
    [
      'availability must be quoted',
      validTracker.replace(
        'status: active',
        'status: active\navailability: current\navailability_note: "Unquoted availability."'
      )
    ],
    [
      'availability_note must be quoted',
      validTracker.replace(
        'status: active',
        'status: active\navailability: "current"\navailability_note: unquoted'
      )
    ],
    [
      'availability_note must not be empty',
      validTracker.replace(
        'status: active',
        'status: active\navailability: "current"\navailability_note: ""'
      )
    ],
    [
      'availability_note must not be empty',
      validTracker.replace(
        'status: active',
        'status: active\navailability: "current"\navailability_note: "   "'
      )
    ],
    [
      'availability_note must be a single line',
      validTracker.replace(
        'status: active',
        'status: active\navailability: "current"\navailability_note: "first line\\nsecond line"'
      )
    ],
    [
      'availability_note must be a single line',
      validTracker.replace(
        'status: active',
        'status: active\navailability: "current"\navailability_note: "first line\\rsecond line"'
      )
    ],
    [
      'availability_note must be 160 characters or fewer',
      validTracker.replace(
        'status: active',
        'status: active\navailability: "current"\navailability_note: "' + 'A'.repeat(STATUS_SUMMARY_MAX_LENGTH + 1) + '"'
      )
    ]
  ])('rejects %s', (message, tracker) => {
    expect(() => parseProjectMetadata(tracker, 'tracker.md')).toThrow(message);
  });

  test('discovers, sorts, and loads tracker files', () => {
    expect(trackerFileNames([
      'README.md',
      'project-zeta.md',
      'project-alpha.md',
      'project-BAD.md',
      'notes.txt'
    ])).toEqual(['project-alpha.md', 'project-zeta.md']);

    const projects = loadProjects({
      projectDir: '/projects',
      readdirSync: () => ['project-mind-eye.md'],
      readFileSync: filePath => {
        expect(filePath).toBe('/projects/project-mind-eye.md');
        return validTracker;
      }
    });
    expect(projects).toEqual([{
      project: 'Mind Eye',
      description: 'Generic, data-safe computer-vision foundation.',
      status: 'active',
      current: 'ME-00 complete',
      next: 'ME-01',
      updated: '2026-07-12',
      fileName: 'project-mind-eye.md'
    }]);
  });

  test('reads project metadata from the staged Git tree', () => {
    const execImpl = jest.fn()
      .mockReturnValueOnce(
        'docs/projects/project-mind-eye.md\ndocs/projects/project-oracle.md\n'
      )
      .mockReturnValueOnce(validTracker);
    const context = stagedContext(execImpl);

    expect(context.readdirSync()).toEqual([
      'project-mind-eye.md',
      'project-oracle.md'
    ]);
    expect(context.readFileSync('/repo/docs/projects/project-mind-eye.md')).toBe(validTracker);
    expect(execImpl.mock.calls[1][1][0]).toBe('show');
    expect(execImpl.mock.calls[1][1][1]).toContain(':');
  });

  test('renders deterministic escaped project rows', () => {
    expect(compareProjectNames({ project: 'Alpha' }, { project: 'Alpha' })).toBe(0);
    expect(compareProjectNames({ project: 'Alpha' }, { project: 'Zulu' })).toBe(-1);
    expect(compareProjectNames({ project: 'Zulu' }, { project: 'Alpha' })).toBe(1);
    expect(displayStatus('active')).toBe('Active');
    expect(escapeTableCell('ME-01 | ME-13')).toBe('ME-01 \\| ME-13');
    const rendered = renderProjectTable([
      {
        project: 'Zeta',
        description: 'Later project.',
        status: 'paused',
        current: 'Waiting',
        next: 'Decide',
        updated: '2026-07-12',
        fileName: 'project-zeta.md'
      },
      {
        project: 'Åland',
        description: 'Earlier project.',
        status: 'complete',
        current: 'Done',
        next: 'None',
        updated: '2026-07-11',
        fileName: 'project-aland.md'
      }
    ]);
    expect(rendered).toBe([
      '<!-- project-index:start -->',
      '## In progress',
      '',
      '| Project | Description | Status | Availability | Availability note | Current | Next | Updated | Canonical tracker |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| Zeta | Later project. | Paused | Not assessed | — | Waiting | Decide | 2026-07-12 | [Project Zeta](project-zeta.md) |',
      '',
      '## Completed archive',
      '',
      '| Project | Description | Availability | Availability note | Updated | Canonical tracker |',
      '| --- | --- | --- | --- | --- | --- |',
      '| Åland | Earlier project. | Not assessed | — | 2026-07-11 | [Project Åland](project-aland.md) |',
      '<!-- project-index:end -->'
    ].join('\n'));
  });

  test('replaces only the generated index region', () => {
    const index = `Before
<!-- project-index:start -->
old
<!-- project-index:end -->
After
`;
    const table = '<!-- project-index:start -->\nnew\n<!-- project-index:end -->';
    expect(replaceProjectTable(index, table)).toBe(`Before
${table}
After
`);
    expect(expectedIndex(index, [])).toContain('## In progress');
    expect(() => replaceProjectTable('no markers', table)).toThrow('missing project index markers');
    expect(() => replaceProjectTable(
      '<!-- project-index:end --><!-- project-index:start -->',
      table
    )).toThrow('missing project index markers');
  });

  test('checks, writes, and reports stale indexes', () => {
    const currentTable = renderProjectTable([{
      ...parseProjectMetadata(validTracker, 'project-mind-eye.md'),
      fileName: 'project-mind-eye.md'
    }]);
    const loadProjectsImpl = () => [{
      ...parseProjectMetadata(validTracker, 'project-mind-eye.md'),
      fileName: 'project-mind-eye.md'
    }];
    const currentIndex = `Intro\n${currentTable}\n`;
    const reads = filePath => filePath.endsWith('README.md') ? currentIndex : validTracker;
    const logger = { log: jest.fn(), error: jest.fn() };

    expect(run({ readFileSync: reads, loadProjectsImpl, logger })).toBe(true);
    expect(logger.log).toHaveBeenCalledWith('Project index is current (1 trackers).');

    const staleReads = filePath => filePath.endsWith('README.md')
      ? currentIndex.replace('ME-00 complete', 'stale')
      : validTracker;
    expect(run({ readFileSync: staleReads, loadProjectsImpl, logger })).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'Project index is stale. Run: npm run update:project-index'
    );

    const writeFileSync = jest.fn();
    expect(run({
      write: true,
      readFileSync: staleReads,
      writeFileSync,
      loadProjectsImpl,
      logger
    })).toBe(true);
    expect(writeFileSync).toHaveBeenCalled();
  });

  test('parses paired availability and availability_note for all enums', () => {
    const enumExpectations = [
      ['current', 'Current'],
      ['optional', 'Optional / gated'],
      ['partial', 'Partially retained'],
      ['retired', 'Retired'],
      ['unimplemented', 'Not implemented'],
      ['not-applicable', 'Not a product feature']
    ];

    expect(Object.keys(AVAILABILITY_LABELS)).toEqual(enumExpectations.map(([key]) => key));

    for (const [key, label] of enumExpectations) {
      expect(displayAvailability(key)).toBe(label);

      const tracker = validTracker.replace(
        'status: active',
        `status: active\navailability: "${key}"\navailability_note: "Note for ${key}."`
      );
      const parsed = parseProjectMetadata(tracker, `project-${key}.md`);
      expect(parsed.availability).toBe(key);
      expect(parsed.availability_note).toBe(`Note for ${key}.`);
    }

    expect(displayAvailability()).toBe('Not assessed');
    expect(displayAvailability(null)).toBe('Not assessed');
    expect(displayAvailability(undefined)).toBe('Not assessed');
    expect(displayAvailabilityNote('Production ready.')).toBe('Production ready.');
    expect(displayAvailabilityNote()).toBe('—');
    expect(displayAvailabilityNote(null)).toBe('—');
  });

  test('renders complete-but-retired project with visible availability and note', () => {
    const rendered = renderProjectTable([
      {
        project: 'Legacy Auth',
        description: 'Original homelab credentials system.',
        status: 'complete',
        availability: 'retired',
        availability_note: 'Superseded by WebAuthn passkeys in Amora 2.0.',
        current: 'Delivered',
        next: 'None',
        updated: '2026-06-01',
        fileName: 'project-legacy-auth.md'
      },
      {
        project: 'Licensing Audit',
        description: 'GPL compliance audit and header normalization.',
        status: 'complete',
        availability: 'not-applicable',
        availability_note: 'Governance and documentation audit; no code deliverable.',
        current: 'Audit finished',
        next: 'None',
        updated: '2026-07-01',
        fileName: 'project-licensing.md'
      }
    ]);

    expect(rendered).toContain(
      '| Legacy Auth | Original homelab credentials system. | Retired | Superseded by WebAuthn passkeys in Amora 2.0. | 2026-06-01 | [Project Legacy Auth](project-legacy-auth.md) |'
    );
    expect(rendered).toContain(
      '| Licensing Audit | GPL compliance audit and header normalization. | Not a product feature | Governance and documentation audit; no code deliverable. | 2026-07-01 | [Project Licensing Audit](project-licensing.md) |'
    );
  });

  test('renders mixed partial, optional, and unimplemented in-progress projects', () => {
    const rendered = renderProjectTable([
      {
        project: 'Sensor Hub',
        description: 'Multi-enclosure telemetry and outlet control.',
        status: 'active',
        availability: 'partial',
        availability_note: 'Telemetry streaming live; remote plug control still bench testing.',
        current: 'Bench test',
        next: 'Field pilot',
        updated: '2026-10-25',
        fileName: 'project-sensor-hub.md'
      },
      {
        project: 'Vision Models',
        description: 'Optional on-demand vision review with local fallback.',
        status: 'paused',
        availability: 'optional',
        availability_note: 'Disabled by default; requires explicit Owner API consent.',
        current: 'Review gate',
        next: 'Owner sign-off',
        updated: '2026-10-20',
        fileName: 'project-vision-models.md'
      },
      {
        project: 'Auto Mist',
        description: 'Automated humidity-triggered solenoid misting.',
        status: 'proposed',
        availability: 'unimplemented',
        availability_note: 'Requirements draft under review; hardware not acquired.',
        current: 'Specification',
        next: 'Hardware selection',
        updated: '2026-10-15',
        fileName: 'project-auto-mist.md'
      }
    ]);

    expect(rendered).toContain(
      '| Sensor Hub | Multi-enclosure telemetry and outlet control. | Active | Partially retained | Telemetry streaming live; remote plug control still bench testing. | Bench test | Field pilot | 2026-10-25 | [Project Sensor Hub](project-sensor-hub.md) |'
    );
    expect(rendered).toContain(
      '| Vision Models | Optional on-demand vision review with local fallback. | Paused | Optional / gated | Disabled by default; requires explicit Owner API consent. | Review gate | Owner sign-off | 2026-10-20 | [Project Vision Models](project-vision-models.md) |'
    );
    expect(rendered).toContain(
      '| Auto Mist | Automated humidity-triggered solenoid misting. | Proposed | Not implemented | Requirements draft under review; hardware not acquired. | Specification | Hardware selection | 2026-10-15 | [Project Auto Mist](project-auto-mist.md) |'
    );
  });

  test('escapes table cells including availability notes with pipe characters', () => {
    const rendered = renderProjectTable([
      {
        project: 'Multi-Arch | Core',
        description: 'AMD64 | ARM64 build matrix.',
        status: 'active',
        availability: 'current',
        availability_note: 'Verified on Pi 4 | Pi 5 | x86_64 host.',
        current: 'Matrix green',
        next: 'CI optimization',
        updated: '2026-10-27',
        fileName: 'project-multi-arch.md'
      }
    ]);

    expect(rendered).toContain(
      '| Multi-Arch \\| Core | AMD64 \\| ARM64 build matrix. | Active | Current | Verified on Pi 4 \\| Pi 5 \\| x86_64 host. | Matrix green | CI optimization | 2026-10-27 | [Project Multi-Arch \\| Core](project-multi-arch.md) |'
    );
  });

  test('reads project metadata with availability from staged Git tree', () => {
    const stagedTracker = `---
project: "Staged Feature"
description: "Demonstrating staged availability parsing."
status: active
availability: "current"
availability_note: "Live in container deployment."
current: "Staged pass"
next: "Production cutover"
updated: "2026-10-27"
---
# Staged Feature
`;
    const execImpl = jest.fn()
      .mockReturnValueOnce('docs/projects/project-staged.md\n')
      .mockReturnValueOnce(stagedTracker);
    const context = stagedContext(execImpl);

    const projects = loadProjects(context);
    expect(projects).toEqual([{
      project: 'Staged Feature',
      description: 'Demonstrating staged availability parsing.',
      status: 'active',
      availability: 'current',
      availability_note: 'Live in container deployment.',
      current: 'Staged pass',
      next: 'Production cutover',
      updated: '2026-10-27',
      fileName: 'project-staged.md'
    }]);
  });

  test('reads large staged tracker blobs with a finite buffer and never substitutes worktree data', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'project-docs-staged-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: directory });
      fs.mkdirSync(path.join(directory, 'docs/projects'), { recursive: true });
      const file = path.join(directory, 'docs/projects/project-large.md');
      const staged = validTracker.replace('Mind Eye', 'Staged Project') + `\n${'x'.repeat(1024 * 1024 + 1)}`;
      fs.writeFileSync(file, staged);
      execFileSync('git', ['add', 'docs/projects/project-large.md'], { cwd: directory });
      fs.writeFileSync(file, validTracker.replace('Mind Eye', 'Worktree Project'));

      const execImpl = (command, args, options) => {
        const gitArgs = args[0] === 'show'
          ? ['show', ':docs/projects/project-large.md']
          : args;
        return execFileSync(command, gitArgs, { ...options, cwd: directory });
      };
      const context = stagedContext(execImpl);
      const projects = loadProjects(context);
      expect(projects[0].project).toBe('Staged Project');
      expect(context.readFileSync(file)).toContain('x'.repeat(1024));

      const calls = [];
      const oversized = stagedContext((...args) => {
        calls.push(args);
        if (args[1][0] === 'ls-files') return 'docs/projects/project-large.md\n';
        return execImpl(...args);
      });
      expect(loadProjects(oversized)[0].project).toBe('Staged Project');
      expect(calls[1][2].maxBuffer).toBe(16 * 1024 * 1024);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('bounds staged Git output failures and propagates other Git errors', () => {
    const overflow = Object.assign(new Error('x'.repeat(100000)), { code: 'ENOBUFS' });
    let boundedError;
    try {
      stagedContext(() => { throw overflow; });
    } catch (error) {
      boundedError = error;
    }
    expect(boundedError.message).toBe(
      `git ls-files output exceeds ${16 * 1024 * 1024} byte limit`
    );
    expect(boundedError.message.length).toBeLessThan(100);
    expect(boundedError.message).not.toContain('xxxxx');
    const failure = Object.assign(new Error('git unavailable'), { code: 'ENOENT' });
    expect(() => stagedContext(() => { throw failure; })).toThrow(failure);
  });
});
