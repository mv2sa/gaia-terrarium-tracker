'use strict';

const { expectedIndex, parseProjectMetadata } = require('../scripts/check-project-docs');
const { classifyProjectCloseoutV2, classifyProjectCloseoutV2Sync, PROJECT_CLOSEOUT_V2_CLASS } =
  require('../scripts/delivery/project-closeout-policy');

const baseTracker = [
  '---',
  'project: "Policy Fixture"',
  'description: "Synthetic classifier fixture"',
  'status: active',
  'current: "Initial milestone"',
  'next: "Close out fixture"',
  'updated: "2026-11-06"',
  'availability: "optional"',
  'availability_note: "Synthetic fixture only"',
  '---',
  '# Policy Fixture',
  '',
  'Original tracker body.'
].join('\n');

const candidateTracker = [
  '---',
  'project: "Policy Fixture"',
  'description: "Synthetic classifier fixture"',
  'status: complete',
  'current: "Closeout completed"',
  'next: "None"',
  'updated: "2026-11-06"',
  'availability: "optional"',
  'availability_note: "Synthetic fixture only"',
  '---',
  '# Policy Fixture',
  '',
  'Original tracker body.',
  '',
  '## Milestone evidence',
  '- Candidate and generated index were validated.'
].join('\n');

const baseFraming = '# Projects\n\n<!-- project-index:start -->\n<!-- project-index:end -->\n\nFixed framing bytes.\n';
const baseIndex = expectedIndex(baseFraming, [{
  ...parseProjectMetadata(baseTracker, 'project-policy-fixture.md'), fileName: 'project-policy-fixture.md'
}]);

function treeEntry(oid, file, mode = '100644') { return { mode, type: 'blob', oid: oid.repeat(40), path: file }; }

function makeTrees({
  tracker = candidateTracker,
  readme,
  extraPath,
  addedPath,
  readmeMode = '100644',
  trackerMode = '100644'
} = {}) {
  const generated = expectedIndex(baseIndex, [{
    ...parseProjectMetadata(tracker, 'project-policy-fixture.md'), fileName: 'project-policy-fixture.md'
  }]);
  const baseEntries = [
    treeEntry('1', 'docs/projects/README.md'),
    treeEntry('2', 'docs/projects/project-policy-fixture.md'),
    treeEntry('3', 'package.json')
  ];
  const candidateEntries = [
    treeEntry('4', 'docs/projects/README.md', readmeMode),
    treeEntry('5', 'docs/projects/project-policy-fixture.md', trackerMode),
    treeEntry('3', 'package.json')
  ];
  const blobs = {
    ['1'.repeat(40)]: baseIndex,
    ['2'.repeat(40)]: baseTracker,
    ['3'.repeat(40)]: '{"name":"fixture"}\n',
    ['4'.repeat(40)]: readme === undefined ? generated : readme,
    ['5'.repeat(40)]: tracker
  };
  if (extraPath) {
    baseEntries.push(treeEntry('6', extraPath));
    candidateEntries.push(treeEntry('7', extraPath));
    blobs['6'.repeat(40)] = 'base bytes';
    blobs['7'.repeat(40)] = 'changed bytes';
  }
  if (addedPath) {
    candidateEntries.push(treeEntry('8', addedPath));
    blobs['8'.repeat(40)] = 'new path bytes';
  }
  return {
    readTree: tree => tree === 'base' ? baseEntries : candidateEntries,
    readBlob: oid => blobs[oid] || ''
  };
}

describe('project-closeout-v2 structural policy', () => {
  test('admits only one existing append-only tracker and the exact base-framed index', async () => {
    const trees = makeTrees();
    const result = await classifyProjectCloseoutV2({
      baseTree: 'base', candidateTree: 'candidate',
      ...trees
    });
    const synchronous = classifyProjectCloseoutV2Sync({ baseTree: 'base', candidateTree: 'candidate', ...trees });
    expect(result).toMatchObject({
      acceptanceClass: PROJECT_CLOSEOUT_V2_CLASS,
      trackerPath: 'docs/projects/project-policy-fixture.md',
      changedPaths: ['docs/projects/README.md', 'docs/projects/project-policy-fixture.md']
    });
    expect(synchronous).toEqual(result);
  });

  test.each([
    ['mixed source change', { extraPath: 'scripts/delivery/project-closeout-acceptance.js' }],
    ['release ledger change', { extraPath: 'release-ledger.jsonl' }],
    ['index framing injection', { readme: `Injected framing\n${expectedIndex(baseIndex, [{
      ...parseProjectMetadata(candidateTracker, 'project-policy-fixture.md'), fileName: 'project-policy-fixture.md'
    }])}` }],
    ['unsafe tracker mode', { trackerMode: '100755' }],
    ['symlink index mode', { readmeMode: '120000' }],
    ['tracker rewrite', { tracker: candidateTracker.replace('Original tracker body.', 'Rewritten earlier history.') }]
  ])('refuses %s before it can be treated as documentation-only', async (_label, options) => {
    await expect(classifyProjectCloseoutV2({
      baseTree: 'base', candidateTree: 'candidate',
      ...makeTrees(options)
    })).rejects.toThrow();
  });

  test('does not admit new tracker paths or empty appended milestone evidence', async () => {
    const changed = candidateTracker.replace(
      '\n\n## Milestone evidence\n- Candidate and generated index were validated.', '\n   \n'
    );
    await expect(classifyProjectCloseoutV2({
      baseTree: 'base', candidateTree: 'candidate', ...makeTrees({ tracker: changed })
    })).rejects.toThrow(/nonempty milestone evidence/);
    await expect(classifyProjectCloseoutV2({
      baseTree: 'base', candidateTree: 'candidate', ...makeTrees({ addedPath: 'docs/projects/project-new.md' })
    })).rejects.toThrow(/cannot add new paths/);
  });
});
