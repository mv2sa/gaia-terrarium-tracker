'use strict';

const {
  compareProjectNames,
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
      '| Project | Description | Status | Current | Next | Updated | Canonical tracker |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| Zeta | Later project. | Paused | Waiting | Decide | 2026-07-12 | [Project Zeta](project-zeta.md) |',
      '',
      '## Completed archive',
      '',
      '| Project | Description | Updated | Canonical tracker |',
      '| --- | --- | --- | --- |',
      '| Åland | Earlier project. | 2026-07-11 | [Project Åland](project-aland.md) |',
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
});
